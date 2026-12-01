/**
 * Payment engine: orchestrates one x402 paid call through the full state
 * machine, with the ledger as the source of truth.
 *
 *   quote (402) → policy → reserve → sign (guarded) → send →
 *   settle receipt → on-chain verify → data validate
 *
 * The cardinal rule: once a signed payload has been sent, ANY ambiguity
 * (timeout, 5xx, a second 402, a missing receipt, a failed chain check)
 * becomes SETTLEMENT_UNKNOWN. The engine never re-signs and never re-pays
 * automatically; the reservation stays locked until resolved out of band.
 */
import { createHash, randomUUID } from "node:crypto";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentRequirements } from "@x402/core/types";
import {
  buildResourceUrl,
  httpGet,
  HttpError,
  validateResourceData,
  type FetchFn,
  type ResourceParams,
} from "./catalog.js";
import { Ledger, LedgerPreconditionError } from "./ledger.js";
import type { SettlementVerdict } from "./chain.js";
import { validateQuote, type BudgetConfig, type PaymentQuote } from "./policy.js";
import { SOLANA_NETWORK } from "./trust.js";

/** What a payload factory returns: the signed wire transaction plus the
 *  public evidence recorded in the ledger at SIGNED time (message hash,
 *  blockhash). A message hash is not replayable material. */
export interface PayloadInfo {
  transactionB64: string;
  messageHash: string;
  blockhash: string | null;
  lastValidBlockHeight: string | null;
  /** The payer token account the signed transaction debits. */
  payerAta: string | null;
}

export interface PayloadFactory {
  /** Build (and internally sign, under the one-time signing authorization) a payment payload
   *  for an already policy-approved requirement. Returns the base64 wire
   *  transaction. Must throw a `txguard:`-prefixed error when the guard
   *  rejects the transaction. */
  createPayload(req: PaymentRequirements): Promise<PayloadInfo>;
}

/** The binding facts the settlement verifier must match on-chain
 *  (final review round): the settled transaction must be THIS payment —
 *  payer, mint, amount, fee payer and the exact signed message — not
 *  merely an equal payment to the same recipient. The stack layer
 *  extends this with the derived token accounts. */
export interface SettlementCheckBinding {
  amountAtomic: bigint;
  payTo: string;
  mint: string;
  feePayer?: string;
  messageHash: string | null;
}

export interface PaymentEngineDeps {
  fetchFn: FetchFn;
  ledger: Ledger;
  budget: BudgetConfig;
  payloadFactory: PayloadFactory;
  /** Optional payer USDC balance precheck (atomic). Null skips the check. */
  balanceOf?: () => Promise<bigint | null>;
  /** Optional on-chain settlement binding verification. Only a
   *  `verified` verdict lets the entry settle; `provisional` (confirmed
   *  but not finalized), `mismatch` and `unknown` all keep the
   *  reservation frozen as SETTLEMENT_UNKNOWN — never an automatic
   *  re-payment. */
  verifyOnChain?: (txSignature: string, binding: SettlementCheckBinding) => Promise<SettlementVerdict>;
  now?: () => Date;
}

export type PaidOutcome =
  | "DATA_VALIDATED"
  | "DENIED"
  | "FAILED_BEFORE_SEND"
  | "SETTLEMENT_UNKNOWN"
  | "PAID_DATA_ERROR";

export interface PaidCallResult {
  outcome: PaidOutcome;
  requestId: string;
  resourceId: string;
  quote?: PaymentQuote;
  amountAtomic?: bigint;
  txSignature?: string | null;
  data?: unknown;
  responseHash?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface QuoteResult {
  resourceId: string;
  url: string;
  quote: PaymentQuote | null;
  policyOk: boolean;
  policyCode?: string;
  policyReason?: string;
  errorCode?: string;
  errorMessage?: string;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export class PaymentEngine {
  private deps: PaymentEngineDeps;
  constructor(deps: PaymentEngineDeps) {
    this.deps = deps;
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  /** Fetch a live quote for a resource without signing or writing the ledger. */
  async quoteOnly(resourceId: string, params: ResourceParams = {}): Promise<QuoteResult> {
    const url = buildResourceUrl(resourceId, params);
    let first;
    try {
      first = await httpGet(this.deps.fetchFn, url);
    } catch (err) {
      return {
        resourceId,
        url,
        quote: null,
        policyOk: false,
        errorCode: err instanceof HttpError ? err.code : "network",
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
    if (first.status === 200) {
      return { resourceId, url, quote: null, policyOk: true, errorCode: "free_response", errorMessage: "resource answered without payment" };
    }
    if (first.status !== 402) {
      return {
        resourceId,
        url,
        quote: null,
        policyOk: false,
        errorCode: `unexpected_status_${first.status}`,
        errorMessage: `expected 402, got HTTP ${first.status}`,
      };
    }
    const sel = this.selectRequirement(first.headers.get("payment-required"), first.text);
    if (!sel.ok) {
      return { resourceId, url, quote: null, policyOk: false, errorCode: sel.code, errorMessage: sel.reason };
    }
    const verdict = validateQuote(resourceId, sel.quote, this.deps.budget, this.deps.ledger.snapshot(this.now()));
    return {
      resourceId,
      url,
      quote: sel.quote,
      policyOk: verdict.ok,
      policyCode: verdict.ok ? undefined : verdict.code,
      policyReason: verdict.ok ? undefined : verdict.reason,
    };
  }

  private selectRequirement(
    headerValue: string | null,
    bodyText: string,
  ): { ok: true; quote: PaymentQuote; requirements: PaymentRequirements; resource?: unknown } | { ok: false; code: string; reason: string } {
    let required: any = null;
    if (headerValue) {
      try {
        required = decodePaymentRequiredHeader(headerValue);
      } catch {
        return { ok: false, code: "bad_challenge", reason: "PAYMENT-REQUIRED header is not decodable" };
      }
    }
    if (!required) {
      try {
        required = JSON.parse(bodyText);
      } catch {
        return { ok: false, code: "bad_challenge", reason: "402 response carries no decodable challenge" };
      }
    }
    if (required?.x402Version !== 2) {
      return { ok: false, code: "unsupported_version", reason: `x402Version must be 2, got ${required?.x402Version}` };
    }
    const accepts: any[] = Array.isArray(required.accepts) ? required.accepts : [];
    const svm = accepts.find((a) => a?.scheme === "exact" && a?.network === SOLANA_NETWORK);
    if (!svm) {
      return { ok: false, code: "no_solana_exact_option", reason: "challenge offers no Solana exact option" };
    }
    const quote: PaymentQuote = {
      scheme: String(svm.scheme),
      network: String(svm.network),
      asset: String(svm.asset),
      amount: String(svm.amount),
      payTo: String(svm.payTo),
      maxTimeoutSeconds: Number(svm.maxTimeoutSeconds),
      feePayer: typeof svm.extra?.feePayer === "string" ? svm.extra.feePayer : undefined,
    };
    return { ok: true, quote, requirements: svm as PaymentRequirements, resource: required.resource };
  }

  /** Execute one paid call end to end. Never pays twice for one request_id. */
  async executePaidCall(
    resourceId: string,
    params: ResourceParams = {},
    opts: { requestId?: string } = {},
  ): Promise<PaidCallResult> {
    const { ledger, budget } = this.deps;
    const now = this.now();
    const url = buildResourceUrl(resourceId, params);
    const requestId = opts.requestId ?? randomUUID();

    const fingerprint = sha256(`GET\n${url}\n${resourceId}`);
    const existing = ledger.get(requestId);
    if (existing) {
      // Same id, different request: the (request_id, fingerprint) pair is
      // inconsistent — refuse explicitly rather than silently returning
      // the other request's result.
      if (existing.request_fingerprint !== fingerprint) {
        return {
          outcome: "DENIED",
          requestId,
          resourceId,
          errorCode: "fingerprint_mismatch",
          errorMessage: `request_id ${requestId} already exists for a different request (fingerprint mismatch); refusing`,
        };
      }
      return {
        outcome: (existing.status === "DATA_VALIDATED" ? "DATA_VALIDATED" : existing.status) as PaidOutcome,
        requestId,
        resourceId,
        txSignature: existing.tx_signature,
        errorCode: existing.error_code ?? "duplicate_request_id",
        errorMessage: `request_id ${requestId} already exists with status ${existing.status}; not paying again`,
      };
    }
    // Idempotency considers EVERY entry with this fingerprint, not just
    // the first: a settled/failed first entry must not mask an in-flight
    // or frozen-UNKNOWN second one (final review round).
    const inflight = ledger
      .findAllByFingerprint(fingerprint)
      .find((e) => ["RESERVED", "SIGNED", "SENT", "SETTLEMENT_UNKNOWN"].includes(e.status));
    if (inflight) {
      return {
        outcome: "SETTLEMENT_UNKNOWN",
        requestId: inflight.request_id,
        resourceId,
        txSignature: inflight.tx_signature ?? inflight.candidate_txid,
        errorCode: "inflight_duplicate",
        errorMessage: `an identical request (${inflight.request_id}) is in state ${inflight.status}; refusing to pay twice`,
      };
    }

    const entry = ledger.create({
      request_id: requestId,
      request_fingerprint: fingerprint,
      resource_id: resourceId,
      cap_atomic: budget.perCallCapAtomic,
      now,
    });
    const fail = (status: "DENIED" | "FAILED_BEFORE_SEND", code: string, message: string, release = true): PaidCallResult => {
      ledger.transition(requestId, status, {
        error_code: code,
        reserved_atomic: release ? "0" : entry.reserved_atomic,
      }, this.now());
      return { outcome: status, requestId, resourceId, errorCode: code, errorMessage: message };
    };
    const unknown = (code: string, message: string): PaidCallResult => {
      const cur = ledger.transition(requestId, "SETTLEMENT_UNKNOWN", { error_code: code }, this.now());
      return {
        outcome: "SETTLEMENT_UNKNOWN",
        requestId,
        resourceId,
        txSignature: cur.tx_signature ?? cur.candidate_txid,
        errorCode: code,
        errorMessage: message,
      };
    };

    // 1) Unpaid request → expect a 402 challenge.
    let first;
    try {
      first = await httpGet(this.deps.fetchFn, url);
    } catch (err) {
      return fail("FAILED_BEFORE_SEND", err instanceof HttpError ? err.code : "network", err instanceof Error ? err.message : String(err));
    }
    if (first.status >= 300 && first.status < 400) {
      return fail("FAILED_BEFORE_SEND", "redirect_not_followed", `resource returned HTTP ${first.status}; redirects are never followed on a payment path`);
    }
    if (first.status === 200) {
      const v = validateResourceData(resourceId, first.text);
      ledger.transition(requestId, v.ok ? "DATA_VALIDATED" : "FAILED_BEFORE_SEND", {
        quote_amount_atomic: "0",
        response_hash: sha256(first.text),
        source_timestamp: v.sourceTimestamp,
        error_code: v.ok ? null : "free_data_invalid",
      }, this.now());
      return {
        outcome: v.ok ? "DATA_VALIDATED" : "FAILED_BEFORE_SEND",
        requestId,
        resourceId,
        data: v.ok ? safeParse(first.text)?.data : undefined,
        responseHash: sha256(first.text),
        errorMessage: v.ok ? undefined : `free response failed validation: ${v.reason}`,
      };
    }
    if (first.status !== 402) {
      return fail("FAILED_BEFORE_SEND", `unexpected_status_${first.status}`, `expected 402, got HTTP ${first.status}`);
    }

    // 2) Parse + select the Solana exact requirement.
    const sel = this.selectRequirement(first.headers.get("payment-required"), first.text);
    if (!sel.ok) return fail("DENIED", sel.code, sel.reason);
    const { quote, requirements } = sel;
    ledger.transition(requestId, "QUOTED", {
      network: quote.network,
      token_mint: quote.asset,
      recipient: quote.payTo,
      quote_amount_atomic: quote.amount,
    }, this.now());

    // 3) Policy gate. A denial here means the signer is never touched.
    const verdict = validateQuote(resourceId, quote, budget, ledger.snapshot(this.now()));
    if (!verdict.ok) {
      return { ...fail("DENIED", verdict.code, verdict.reason), quote };
    }
    const amount = verdict.amountAtomic;

    // 4) Reserve the budget (durable before any signature exists). The
    // policy verdict is re-checked inside the ledger lock against a
    // freshly reloaded snapshot, so a second process that reserved first
    // cannot be raced past the caps between our check and our reserve.
    try {
      ledger.transition(requestId, "RESERVED", { reserved_atomic: amount.toString() }, this.now(), {
        guard: (snap, entries) => {
          const recheck = validateQuote(resourceId, quote, budget, snap);
          if (!recheck.ok) return { code: recheck.code, reason: recheck.reason };
          // Atomic with the reserve, inside the same lock: no OTHER
          // entry with this fingerprint may be in flight or frozen
          // unknown. (The early check above is only a fast path; two
          // processes can both pass it, so the decision is made here.)
          const dup = entries.find(
            (e) =>
              e.request_id !== requestId &&
              e.request_fingerprint === fingerprint &&
              ["RESERVED", "SIGNED", "SENT", "SETTLEMENT_UNKNOWN"].includes(e.status),
          );
          return dup
            ? {
                code: "inflight_duplicate",
                reason: `an identical request (${dup.request_id}) is in state ${dup.status}; refusing to pay twice`,
              }
            : null;
        },
      });
    } catch (err) {
      if (err instanceof LedgerPreconditionError) {
        if (err.code === "inflight_duplicate") {
          // Our own entry is denied (nothing was reserved or signed),
          // but the caller-visible outcome mirrors the early check: the
          // original request's fate is unknown, not "denied".
          ledger.transition(requestId, "DENIED", { error_code: "inflight_duplicate", reserved_atomic: "0" }, this.now());
          const other = ledger
            .findAllByFingerprint(fingerprint)
            .find((e) => e.request_id !== requestId);
          return {
            outcome: "SETTLEMENT_UNKNOWN",
            requestId: other?.request_id ?? requestId,
            resourceId,
            txSignature: other?.tx_signature ?? other?.candidate_txid ?? null,
            errorCode: "inflight_duplicate",
            errorMessage: err.reason,
            quote,
          };
        }
        return { ...fail("DENIED", err.code, err.reason), quote };
      }
      throw err;
    }

    // 5) Optional balance precheck.
    if (this.deps.balanceOf) {
      let bal: bigint | null = null;
      try {
        bal = await this.deps.balanceOf();
      } catch {
        bal = null; // precheck is advisory; the chain is the final arbiter
      }
      if (bal !== null && bal < amount) {
        return { ...fail("FAILED_BEFORE_SEND", "insufficient_balance", `payer USDC balance ${bal} < required ${amount}`), quote, amountAtomic: amount };
      }
    }

    // 6) Build + sign the payload under the one-time signing authorization. The
    // signing evidence (message hash, blockhash, payer token account)
    // is persisted with the SIGNED transition — before anything is
    // sent — so the later settlement check can bind the on-chain
    // transaction to exactly this payment.
    let payload: PayloadInfo;
    try {
      payload = await this.deps.payloadFactory.createPayload(requirements);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = msg.startsWith("txguard:") ? "tx_guard_rejected" : "payload_creation_failed";
      return { ...fail("FAILED_BEFORE_SEND", code, msg), quote, amountAtomic: amount };
    }
    const transactionB64 = payload.transactionB64;
    ledger.transition(requestId, "SIGNED", {
      message_hash: payload.messageHash,
      blockhash: payload.blockhash,
      last_valid_block_height: payload.lastValidBlockHeight,
      payer_ata: payload.payerAta,
    }, this.now());

    // 7) Send the signed payload. From here on, ambiguity = UNKNOWN.
    const headerValue = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: sel.resource as any,
      accepted: requirements,
      payload: { transaction: transactionB64 },
    });
    ledger.transition(requestId, "SENT", {}, this.now());
    let second;
    try {
      // The paid request makes the facilitator settle on-chain before it
      // responds; that routinely takes longer than a plain GET. A short
      // timeout here strands the payment in SETTLEMENT_UNKNOWN even when
      // nothing is wrong (observed live on 2026-12-01 — see EVIDENCE.md).
      second = await httpGet(this.deps.fetchFn, url, {
        headers: { "PAYMENT-SIGNATURE": headerValue },
        timeoutMs: 90_000,
      });
    } catch (err) {
      return unknown("transport_after_send", `payment sent but the response was lost: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (second.status === 402) return unknown("second_402", "server answered a second 402 after payment was sent");
    if (second.status >= 500) return unknown("server_5xx", `server returned HTTP ${second.status} after payment was sent`);
    if (second.status !== 200) return unknown(`unexpected_status_${second.status}`, `server returned HTTP ${second.status} after payment was sent`);

    // 8) Settlement receipt.
    const settleHeader = second.headers.get("payment-response") ?? second.headers.get("x-payment-response");
    let settle: any = null;
    if (settleHeader) {
      try {
        settle = decodePaymentResponseHeader(settleHeader);
      } catch {
        settle = null;
      }
    }
    if (!settle || settle.success !== true || typeof settle.transaction !== "string" || !settle.transaction) {
      return unknown("missing_settle_receipt", "HTTP 200 but no valid settlement receipt; not treating this as paid-and-verified");
    }
    const txSignature: string = settle.transaction;

    // 8b) Persist the settlement candidate BEFORE any chain query runs
    // (final review round): if the process dies between the receipt and
    // the verification, the candidate survives in the ledger as an
    // unverified claim instead of being lost.
    ledger.annotate(requestId, { candidate_txid: txSignature }, this.now());

    // 8c) One transaction settles at most one request: a receipt that
    // re-uses a transaction already settled for another request is not
    // evidence for this one.
    const dupTx = ledger
      .all()
      .find(
        (e) =>
          e.request_id !== requestId &&
          e.tx_signature === txSignature &&
          ["SETTLED", "DATA_VALIDATED", "PAID_DATA_ERROR"].includes(e.status),
      );
    if (dupTx) {
      return unknown(
        "duplicate_txid",
        `settlement transaction ${txSignature} was already settled for request ${dupTx.request_id}; refusing to count it twice`,
      );
    }

    // 9) On-chain binding verification (when configured). Only a
    // `verified` verdict (finalized + bound to this exact payment)
    // settles the entry; every other verdict keeps the reservation
    // frozen as SETTLEMENT_UNKNOWN.
    if (this.deps.verifyOnChain) {
      let verdict: SettlementVerdict;
      try {
        verdict = await this.deps.verifyOnChain(txSignature, {
          amountAtomic: amount,
          payTo: quote.payTo,
          mint: quote.asset,
          feePayer: quote.feePayer,
          messageHash: payload.messageHash,
        });
      } catch (err) {
        verdict = {
          status: "unknown",
          reason: `settlement verification errored: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (verdict.status === "mismatch") {
        return unknown("chain_verification_failed", `settlement transaction ${txSignature} does not bind to this payment: ${verdict.reason}`);
      }
      if (verdict.status === "provisional") {
        return unknown("settlement_provisional", `settlement transaction ${txSignature} is not final yet: ${verdict.reason}`);
      }
      if (verdict.status === "unknown") {
        return unknown("chain_verification_unknown", `could not confirm settlement transaction ${txSignature} on-chain: ${verdict.reason}`);
      }
    }

    // 10) Mark settled, then validate the data we bought.
    ledger.transition(requestId, "SETTLED", {
      tx_signature: txSignature,
      settled_at: this.now().toISOString(),
      spent_atomic: amount.toString(),
      reserved_atomic: "0",
    }, this.now());
    const v = validateResourceData(resourceId, second.text);
    const responseHash = sha256(second.text);
    if (!v.ok) {
      ledger.transition(requestId, "PAID_DATA_ERROR", {
        response_hash: responseHash,
        error_code: "paid_data_invalid",
        source_timestamp: v.sourceTimestamp,
      }, this.now());
      return {
        outcome: "PAID_DATA_ERROR",
        requestId,
        resourceId,
        quote,
        amountAtomic: amount,
        txSignature,
        responseHash,
        errorCode: "paid_data_invalid",
        errorMessage: `payment settled (${txSignature}) but the data failed validation: ${v.reason}. The spend stands; not paying again to fix it.`,
      };
    }
    ledger.transition(requestId, "DATA_VALIDATED", {
      response_hash: responseHash,
      source_timestamp: v.sourceTimestamp,
    }, this.now());
    return {
      outcome: "DATA_VALIDATED",
      requestId,
      resourceId,
      quote,
      amountAtomic: amount,
      txSignature,
      data: safeParse(second.text)?.data,
      responseHash,
    };
  }
}

function safeParse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
