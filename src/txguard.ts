/**
 * Transaction guard: the last line of defense before a signature exists.
 *
 * The official x402 SVM scheme builds the payment transaction and asks the
 * signer to sign it. This module wraps the real signer: every transaction
 * is decoded and validated against the exact payment that policy approved
 * (fee payer, payer, mint, recipient token account, amount, decimals)
 * before the inner signer is allowed to run. Only the instructions the
 * x402 exact scheme is specified to produce are allowed (narrow whitelist,
 * final review round):
 *
 *   - ComputeBudget set-limit and/or set-price (bounded, at most one each;
 *     heap-frame and every other compute-budget kind are rejected),
 *   - exactly one SPL Token TransferChecked of the approved amount,
 *   - at most one Memo instruction (the scheme's replay nonce), with no
 *     accounts and bounded length.
 *
 * Anything else — an extra transfer, an approve/delegate, a close-account,
 * an unknown program, an address lookup table, a third signer, a non-v0
 * message — is rejected and the inner signer is never invoked.
 *
 * Signing runs under a one-time authorization (SigningAuthorizer): a
 * payment context arms exactly one session, the session accepts exactly
 * one transaction, and the authorization is consumed *before* the real
 * signer runs, so the same approval can never produce a second signature.
 * The SHA-256 of the approved message bytes is recorded at signing time;
 * the post-sign wire check requires the final wire transaction to carry
 * exactly those bytes and a valid payer signature over them.
 */
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import {
  getAddressEncoder,
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  type Address,
  type Transaction,
  type TransactionSigner,
} from "@solana/kit";
import {
  COMPUTE_BUDGET_PROGRAM,
  MAX_COMPUTE_UNIT_LIMIT,
  MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS,
  MAX_MEMO_BYTES,
  MEMO_PROGRAM,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
} from "./trust.js";

export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

export interface ExpectedPayment {
  feePayer: string;
  payer: string;
  mint: string;
  /** Token program that owns the mint (classic SPL Token for USDC). */
  tokenProgram: string;
  payTo: string;
  amountAtomic: bigint;
  decimals: number;
}

export type GuardResult = { ok: true } | { ok: false; code: string; reason: string };

function deny(code: string, reason: string): GuardResult {
  return { ok: false, code, reason };
}

/** Derive an associated token account address (seeds: owner, program, mint). */
export async function deriveAta(owner: string, mint: string, tokenProgram: string): Promise<string> {
  const enc = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({
    programAddress: ATA_PROGRAM as Address,
    seeds: [
      enc.encode(owner as Address),
      enc.encode(tokenProgram as Address),
      enc.encode(mint as Address),
    ],
  });
  return pda as string;
}

interface CompiledInstructionLike {
  programAddressIndex: number;
  accountIndices?: readonly number[];
  data?: Uint8Array;
}

interface CompiledMessageLike {
  /** 0 for versioned (v0) messages, "legacy" for legacy ones. */
  version?: number | string;
  header: {
    numSignerAccounts: number;
    numReadonlySignerAccounts: number;
    numReadonlyNonSignerAccounts: number;
  };
  staticAccounts: readonly string[];
  instructions: readonly CompiledInstructionLike[];
  addressTableLookups?: readonly unknown[];
  /** Blockhash for blockhash-lifetime messages (kit decoder field). */
  lifetimeToken?: string;
}

export function decodeMessage(messageBytes: Uint8Array): CompiledMessageLike {
  const decoded = getCompiledTransactionMessageDecoder().decode(messageBytes);
  return decoded as unknown as CompiledMessageLike;
}

function readU64LE(data: Uint8Array, offset: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(data[offset + i]);
  return v;
}
function readU32LE(data: Uint8Array, offset: number): number {
  return (
    data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16) | (data[offset + 3] << 24)
  ) >>> 0;
}

/**
 * Validate a compiled transaction message against the approved payment.
 * Pure function of (message, expected): unit-testable without any signer.
 */
export function validateCompiledMessage(
  msg: CompiledMessageLike,
  expected: ExpectedPayment & { payerAta: string; payToAta: string },
): GuardResult {
  if (msg.version !== undefined && msg.version !== 0) {
    return deny("unsupported_version", `only v0 transaction messages are allowed, got version ${String(msg.version)}`);
  }
  if (msg.addressTableLookups && msg.addressTableLookups.length > 0) {
    return deny("alt_not_allowed", "address lookup tables are not allowed in a payment transaction");
  }
  const accounts = msg.staticAccounts;
  if (accounts.length === 0 || accounts[0] !== expected.feePayer) {
    return deny("wrong_fee_payer", "first account (fee payer) is not the pinned facilitator");
  }
  if (msg.header.numSignerAccounts !== 2) {
    return deny(
      "wrong_signer_count",
      `expected exactly 2 signers (fee payer + payer), got ${msg.header.numSignerAccounts}`,
    );
  }
  const payerIndex = accounts.indexOf(expected.payer);
  if (payerIndex < 0 || payerIndex >= msg.header.numSignerAccounts) {
    return deny("payer_not_signer", "the payer is not a signer of this transaction");
  }
  // Account-permission ranges in a compiled message: writable non-signers
  // sit between the signer block and the trailing readonly non-signers.
  const writableNonSignerStart = msg.header.numSignerAccounts;
  const readonlyNonSignerStart = accounts.length - msg.header.numReadonlyNonSignerAccounts;
  const isWritableNonSigner = (idx: number) =>
    idx >= writableNonSignerStart && idx < readonlyNonSignerStart;
  const isReadonly = (idx: number) =>
    idx >= readonlyNonSignerStart ||
    (idx >= msg.header.numSignerAccounts - msg.header.numReadonlySignerAccounts &&
      idx < msg.header.numSignerAccounts);

  let transfers = 0;
  let cbLimitCount = 0;
  let cbPriceCount = 0;
  let memoCount = 0;
  for (const ix of msg.instructions) {
    const program = accounts[ix.programAddressIndex];
    const data = ix.data ?? new Uint8Array();
    if (program === COMPUTE_BUDGET_PROGRAM) {
      const kind = data[0];
      if (kind === 2) {
        // SetComputeUnitLimit { u32 }
        if (++cbLimitCount > 1) return deny("compute_budget", "more than one SetComputeUnitLimit instruction");
        if (data.length !== 5 || readU32LE(data, 1) > MAX_COMPUTE_UNIT_LIMIT) {
          return deny("compute_limit", "compute unit limit missing or above the guard bound");
        }
      } else if (kind === 3) {
        // SetComputeUnitPrice { u64 microlamports }
        if (++cbPriceCount > 1) return deny("compute_budget", "more than one SetComputeUnitPrice instruction");
        if (data.length !== 9 || readU64LE(data, 1) > MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS) {
          return deny("compute_price", "compute unit price missing or above the guard bound");
        }
      } else {
        // Narrow whitelist: heap-frame (kind 1) and every other compute
        // budget kind are not part of the approved payment shape.
        return deny("compute_budget", `compute budget instruction kind ${kind} is not in the narrow whitelist`);
      }
      continue;
    }
    if (program === MEMO_PROGRAM) {
      if (++memoCount > 1) return deny("memo_count", "more than one memo instruction");
      if ((ix.accountIndices ?? []).length !== 0) {
        return deny("memo_accounts", "the memo instruction must not reference any account");
      }
      if (data.length > MAX_MEMO_BYTES) return deny("memo", "memo exceeds the guard bound");
      continue;
    }
    if (program === TOKEN_PROGRAM || program === TOKEN_2022_PROGRAM) {
      if (program !== expected.tokenProgram) {
        return deny("wrong_token_program", `transfer uses ${program}, expected ${expected.tokenProgram}`);
      }
      // TransferChecked layout: [12, amount u64 LE, decimals u8], accounts:
      // [source, mint, destination, authority]
      if (data.length !== 10 || data[0] !== 12) {
        return deny("not_transfer_checked", "the only allowed token instruction is TransferChecked");
      }
      const amount = readU64LE(data, 1);
      if (amount !== expected.amountAtomic) {
        return deny("wrong_amount", `transfer amount ${amount} != approved ${expected.amountAtomic}`);
      }
      if (data[9] !== expected.decimals) {
        return deny("wrong_decimals", `transfer decimals ${data[9]} != ${expected.decimals}`);
      }
      const idx = ix.accountIndices ?? [];
      if (idx.length !== 4) return deny("transfer_accounts", "TransferChecked must have exactly 4 accounts");
      const [source, mint, destination, authority] = idx.map((i) => accounts[i]);
      if (source !== expected.payerAta) return deny("wrong_source", "transfer source is not the payer's token account");
      if (mint !== expected.mint) return deny("wrong_mint", "transfer mint is not the approved mint");
      if (destination !== expected.payToAta) return deny("wrong_destination", "transfer destination is not the recipient's token account");
      if (authority !== expected.payer) return deny("wrong_authority", "transfer authority is not the payer");
      // Account permissions: the token accounts being debited/credited
      // must be writable; the mint must be readonly. A compiled message
      // that marks the source readonly (or the mint writable) is not the
      // approved payment shape even if every address matches.
      if (!isWritableNonSigner(idx[0]) || !isWritableNonSigner(idx[2])) {
        return deny("transfer_permissions", "transfer source and destination must be writable accounts");
      }
      if (!isReadonly(idx[1])) {
        return deny("transfer_permissions", "the mint account must be readonly");
      }
      transfers++;
      continue;
    }
    return deny("unknown_program", `instruction calls a program that is not allowlisted: ${program}`);
  }
  if (transfers !== 1) {
    return deny("transfer_count", `expected exactly 1 TransferChecked, found ${transfers}`);
  }
  return { ok: true };
}

export interface GuardStats {
  /** Times the guard was asked to sign (== payloads presented). */
  presented: number;
  /** Times the guard rejected before the inner signer ran. */
  rejected: number;
  /** Times the inner signer actually signed. */
  signed: number;
  /** Times a signed wire transaction passed post-sign re-verification. */
  reverified?: number;
}

/** SHA-256 hex digest of raw bytes (message binding, ledger evidence). */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface ParsedWireTransaction {
  signatures: Uint8Array[];
  messageBytes: Uint8Array;
  message: CompiledMessageLike;
}

/** Parse a base64 wire transaction into signatures + message. Wire
 *  format: shortvec signature count, that many 64-byte signatures, then
 *  the compiled message bytes. Returns null on any malformation. */
export function parseWireTransaction(transactionB64: string): ParsedWireTransaction | null {
  let wire: Uint8Array;
  try {
    wire = Uint8Array.from(Buffer.from(transactionB64, "base64"));
  } catch {
    return null;
  }
  let offset = 0;
  let sigCount = 0;
  let shift = 0;
  for (;;) {
    if (offset >= wire.length) return null;
    const b = wire[offset++];
    sigCount |= (b & 0x7f) << shift;
    shift += 7;
    if ((b & 0x80) === 0) break;
    if (shift > 21) return null;
  }
  if (sigCount === 0) return null;
  const messageStart = offset + sigCount * 64;
  if (messageStart >= wire.length) return null;
  const messageBytes = wire.subarray(messageStart);
  let message: CompiledMessageLike;
  try {
    message = decodeMessage(messageBytes);
  } catch {
    return null;
  }
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < sigCount; i++) {
    signatures.push(wire.subarray(offset + i * 64, offset + (i + 1) * 64));
  }
  return { signatures, messageBytes, message };
}

/** Verify an ed25519 signature (Solana account addresses are raw
 *  ed25519 public keys) using Node's built-in crypto — no hand-rolled
 *  cryptography, just the standard SPKI wrapping of the raw key. */
export function verifyEd25519(address: string, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    const raw = getBase58Encoder().encode(address as Address);
    if (raw.length !== 32 || signature.length !== 64) return false;
    const key = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(raw)]),
      format: "der",
      type: "spki",
    });
    return cryptoVerify(null, Buffer.from(message), key, Buffer.from(signature));
  } catch {
    return false;
  }
}

export type WireExpected = ExpectedPayment & {
  payerAta: string;
  payToAta: string;
  /** SHA-256 of the exact message bytes approved at signing time. When
   *  provided, the wire transaction must carry those exact bytes — a
   *  different message that merely satisfies the same amount/recipient
   *  checks is not the authorized transaction. */
  approvedMessageHash?: string | null;
};

/**
 * Post-sign wire binding (final review round): decode the final wire
 * transaction — the exact base64 that will be sent — and prove it is the
 * transaction the signing session approved:
 *   1. the full guard validation re-runs on its message;
 *   2. its message bytes hash to the approved message hash recorded
 *      before signing (when one is provided);
 *   3. the payer's signature over those exact bytes is present and
 *      cryptographically valid.
 * Any failure is a rejection: the caller must not send the transaction.
 */
export function verifySignedWireTransaction(
  transactionB64: string,
  expected: WireExpected,
): GuardResult {
  const parsed = parseWireTransaction(transactionB64);
  if (!parsed) return deny("wire_decode", "signed payload is not a decodable wire transaction");
  const res = validateCompiledMessage(parsed.message, expected);
  if (!res.ok) return res;
  if (expected.approvedMessageHash) {
    if (sha256Hex(parsed.messageBytes) !== expected.approvedMessageHash) {
      return deny(
        "message_hash_mismatch",
        "the wire transaction's message is not the exact message approved at signing time",
      );
    }
  }
  const payerIndex = parsed.message.staticAccounts.indexOf(expected.payer);
  const sig = payerIndex >= 0 ? parsed.signatures[payerIndex] : undefined;
  if (!sig || sig.every((b) => b === 0)) {
    return deny("missing_payer_signature", "the wire transaction carries no payer signature");
  }
  if (!verifyEd25519(expected.payer, parsed.messageBytes, sig)) {
    return deny("bad_payer_signature", "the payer signature over the wire message is invalid");
  }
  return { ok: true };
}

/** Public payment facts about a signed wire transaction, for the
 *  ledger: the message hash that binds the later settlement check, and
 *  the blockhash the message is bound to (its lifetime token). The
 *  lastValidBlockHeight is not carried in the wire bytes and is
 *  therefore reported as null rather than reconstructed. */
export function payloadInfoFromWire(transactionB64: string): {
  transactionB64: string;
  messageHash: string;
  blockhash: string | null;
  lastValidBlockHeight: string | null;
} {
  const parsed = parseWireTransaction(transactionB64);
  if (!parsed) throw new Error("txguard: cannot extract payload info from an undecodable wire transaction");
  return {
    transactionB64,
    messageHash: sha256Hex(parsed.messageBytes),
    blockhash: typeof parsed.message.lifetimeToken === "string" ? parsed.message.lifetimeToken : null,
    lastValidBlockHeight: null,
  };
}

export interface SigningSession {
  readonly expected: ExpectedPayment & { payerAta: string; payToAta: string };
  /** SHA-256 of the approved message bytes, recorded at signing time. */
  approvedMessageHash: string | null;
  /** True once the one-time authorization has been spent. */
  consumed: boolean;
}

/**
 * One-time signing authorization (final review round).
 *
 * A payment flow calls `begin(expected)` to arm exactly one session,
 * hands `authorizer.signer` to the official scheme, and calls `end()`
 * when payload creation finishes. The guarded signer:
 *   - refuses to sign with no active session;
 *   - refuses a second `begin` while a session is active (concurrent
 *     payment contexts cannot overwrite each other's approval);
 *   - accepts exactly one transaction per call (`transactions.length`
 *     must be 1);
 *   - records the approved message hash and consumes the authorization
 *     *before* the real signer runs, so one approval can never yield a
 *     second signature — not even if the signer call itself throws.
 */
export class SigningAuthorizer {
  private session: SigningSession | null = null;
  readonly signer: TransactionSigner;

  constructor(
    private inner: TransactionSigner,
    private stats: GuardStats,
  ) {
    const self = this;
    this.signer = {
      address: inner.address,
      async signTransactions(transactions: readonly Transaction[]) {
        return self.sign(transactions);
      },
    } as TransactionSigner;
  }

  begin(expected: ExpectedPayment & { payerAta: string; payToAta: string }): SigningSession {
    if (this.session) {
      throw new Error(
        "txguard: a signing session is already active; concurrent payment contexts are refused",
      );
    }
    const session: SigningSession = { expected, approvedMessageHash: null, consumed: false };
    this.session = session;
    return session;
  }

  end(session: SigningSession): void {
    if (this.session === session) this.session = null;
  }

  private async sign(transactions: readonly Transaction[]): Promise<readonly unknown[]> {
    const session = this.session;
    if (!session) {
      this.stats.rejected++;
      throw new Error("txguard: no signing session is armed; refusing to sign");
    }
    if (session.consumed) {
      this.stats.rejected++;
      throw new Error(
        "txguard: this signing authorization was already consumed; a second signature is refused",
      );
    }
    if (transactions.length !== 1) {
      this.stats.rejected++;
      throw new Error(
        `txguard: a payment context signs exactly one transaction, got ${transactions.length}`,
      );
    }
    const tx = transactions[0];
    this.stats.presented++;
    const messageBytes = tx.messageBytes as unknown as Uint8Array;
    const res = validateCompiledMessage(decodeMessage(messageBytes), session.expected);
    if (!res.ok) {
      this.stats.rejected++;
      throw new Error(`txguard: refusing to sign (${res.code}): ${res.reason}`);
    }
    // Record the approved bytes and spend the authorization BEFORE the
    // real signer runs: after this line there is no path to a second
    // signature under this approval, whatever happens next.
    session.approvedMessageHash = sha256Hex(messageBytes);
    session.consumed = true;
    const signable = this.inner as unknown as {
      signTransactions(txs: readonly Transaction[]): Promise<readonly unknown[]>;
    };
    const signed = await signable.signTransactions(transactions);
    this.stats.signed += 1;
    return signed;
  }
}
