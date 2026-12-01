/**
 * Pure payment policy. No I/O, no signing, no network.
 *
 * `validateQuote` decides whether a parsed x402 payment requirement may be
 * signed for, given the pinned trust root and a budget snapshot. Every
 * denial is final for that request: callers must not "fix up" a challenge
 * and retry signing.
 */
import {
  BIQ_FEE_PAYER,
  BIQ_PAY_TO,
  DEFAULT_DAILY_CAP_ATOMIC,
  DEFAULT_PER_CALL_CAP_ATOMIC,
  DEFAULT_SIGNABLE_RESOURCES,
  DEFAULT_TOTAL_CAP_ATOMIC,
  RESOURCES,
  SOLANA_NETWORK,
  USDC_MINT,
} from "./trust.js";

/** A payment requirement selected from a 402 challenge (x402 v2 shape). */
export interface PaymentQuote {
  scheme: string;
  network: string;
  asset: string;
  /** Atomic amount as a decimal string, exactly as quoted. */
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  feePayer?: string;
}

export interface BudgetConfig {
  /** Max amount for a single call, atomic USDC. */
  perCallCapAtomic: bigint;
  /** Max spent+reserved per UTC day, atomic USDC. */
  dailyCapAtomic: bigint;
  /** Max spent+reserved across the whole ledger, atomic USDC. */
  totalCapAtomic: bigint;
  /** Resource ids that may be signed for. Others are quote-only. */
  signableResources: readonly string[];
}

export const DEFAULT_BUDGET: BudgetConfig = {
  perCallCapAtomic: DEFAULT_PER_CALL_CAP_ATOMIC,
  dailyCapAtomic: DEFAULT_DAILY_CAP_ATOMIC,
  totalCapAtomic: DEFAULT_TOTAL_CAP_ATOMIC,
  signableResources: DEFAULT_SIGNABLE_RESOURCES,
};

/** Committed funds snapshot, computed from the ledger. */
export interface BudgetSnapshot {
  /** Confirmed spent in the current UTC day. */
  spentTodayAtomic: bigint;
  /** Reserved (in-flight or unknown) in the current UTC day. */
  reservedTodayAtomic: bigint;
  /** Confirmed spent across all time in this ledger namespace. */
  spentTotalAtomic: bigint;
  /** Reserved across all time in this ledger namespace. */
  reservedTotalAtomic: bigint;
}

export type PolicyResult =
  | { ok: true; amountAtomic: bigint }
  | { ok: false; code: string; reason: string };

function deny(code: string, reason: string): PolicyResult {
  return { ok: false, code, reason };
}

/**
 * Parse an atomic amount string. Only canonical non-negative decimal
 * integers are accepted: no sign, no decimal point, no exponent, no
 * whitespace, no leading `+`. Returns null for anything else. Floats are
 * never involved in a security decision here.
 */
export function parseAtomicAmount(raw: unknown): bigint | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) return null;
  try {
    const v = BigInt(raw);
    if (v < 0n || v > 9_007_199_254_740_991n) return null;
    return v;
  } catch {
    return null;
  }
}

/**
 * Validate a quote against the trust root and budget.
 *
 * Checks, in order: resource known, resource signable, scheme, network,
 * asset mint, recipient, fee payer, amount well-formed, amount equals the
 * pinned catalog price (a price change in either direction is denied —
 * the operator re-pins deliberately, never mid-flight), timeout sane,
 * per-call cap, daily cap, lifetime cap.
 */
export function validateQuote(
  resourceId: string,
  quote: PaymentQuote,
  budget: BudgetConfig,
  snapshot: BudgetSnapshot,
): PolicyResult {
  const resource = RESOURCES[resourceId];
  if (!resource) return deny("unknown_resource", `unknown resource: ${resourceId}`);
  if (!budget.signableResources.includes(resourceId)) {
    return deny(
      "resource_locked",
      `resource ${resourceId} is quote-only under the current budget authorization`,
    );
  }
  if (quote.scheme !== "exact") {
    return deny("unsupported_scheme", `scheme must be "exact", got "${quote.scheme}"`);
  }
  if (quote.network !== SOLANA_NETWORK) {
    return deny("wrong_network", `network must be ${SOLANA_NETWORK}, got "${quote.network}"`);
  }
  if (quote.asset !== USDC_MINT) {
    return deny("wrong_asset", `asset must be the official USDC mint ${USDC_MINT}`);
  }
  if (quote.payTo !== BIQ_PAY_TO) {
    return deny("wrong_recipient", `payTo must be the pinned Blockchain IQ wallet`);
  }
  if (quote.feePayer !== BIQ_FEE_PAYER) {
    return deny("wrong_fee_payer", `feePayer must be the pinned x402 facilitator`);
  }
  const amount = parseAtomicAmount(quote.amount);
  if (amount === null) {
    return deny("bad_amount", `amount is not a canonical atomic integer: ${String(quote.amount)}`);
  }
  if (amount !== resource.priceAtomic) {
    return deny(
      "price_changed",
      `quoted ${amount} atomic but the pinned catalog price for ${resourceId} is ${resource.priceAtomic}; refusing to sign at a changed price`,
    );
  }
  if (
    !Number.isInteger(quote.maxTimeoutSeconds) ||
    quote.maxTimeoutSeconds <= 0 ||
    quote.maxTimeoutSeconds > 3600
  ) {
    return deny("bad_timeout", `maxTimeoutSeconds out of sane range: ${quote.maxTimeoutSeconds}`);
  }
  if (amount > budget.perCallCapAtomic) {
    return deny("over_per_call_cap", `amount ${amount} exceeds per-call cap ${budget.perCallCapAtomic}`);
  }
  if (snapshot.spentTodayAtomic + snapshot.reservedTodayAtomic + amount > budget.dailyCapAtomic) {
    return deny("over_daily_cap", `amount ${amount} would exceed the daily cap ${budget.dailyCapAtomic}`);
  }
  if (snapshot.spentTotalAtomic + snapshot.reservedTotalAtomic + amount > budget.totalCapAtomic) {
    return deny("over_total_cap", `amount ${amount} would exceed the lifetime cap ${budget.totalCapAtomic}`);
  }
  return { ok: true, amountAtomic: amount };
}

/** Format atomic USDC for display only. Never used for decisions. */
export function formatUsdc(atomic: bigint): string {
  const whole = atomic / 1_000_000n;
  const frac = (atomic % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}
