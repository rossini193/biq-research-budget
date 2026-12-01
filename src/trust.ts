/**
 * Pinned trust root for Blockchain IQ x402 payments.
 *
 * Every value here was verified against the live catalog
 * (GET https://www.blockchainiq.co/api/x402/v1) and a real 402 challenge
 * on 2026-12-01. The payment policy NEVER trusts values that arrive in a
 * 402 challenge unless they match this file: a challenge is a request,
 * not an authority. Dynamic catalog data may lower a price quote for
 * display, but it can never raise a cap or change the recipient here.
 */

export const BIQ_ORIGIN = "https://www.blockchainiq.co";
export const CATALOG_URL = `${BIQ_ORIGIN}/api/x402/v1`;

/** CAIP-2 network id for Solana mainnet as used by x402 v2. */
export const SOLANA_NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

/** Official USDC mint on Solana mainnet (Circle). */
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDC_DECIMALS = 6;

/** Blockchain IQ receiving wallet on Solana (from the live 402 challenge). */
export const BIQ_PAY_TO = "473o2o4QaubXvvAFr9jikTCEirA6xhpzMSBxJpbTocLf";

/** x402 facilitator fee payer for the Solana rail (from the live challenge,
 *  re-verified stable across repeated challenges on 2026-12-01; an earlier
 *  transcription of this address was wrong and the policy layer correctly
 *  refused to sign against it — see docs/EVIDENCE.md). */
export const BIQ_FEE_PAYER = "BENrLoUbndxoNMUS5JXApGMtNykLjFXXixMtpDwDR9SP";

/** Programs that may appear in a payment transaction. Anything else is denied. */
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

/** Guard bounds for compute-budget instructions (the facilitator pays fees,
 *  but a hostile challenge must not be able to inflate them without limit). */
export const MAX_COMPUTE_UNIT_LIMIT = 400_000;
export const MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS = 5_000_000n;
export const MAX_MEMO_BYTES = 256;

export interface ResourceDef {
  id: string;
  /** Path template on BIQ_ORIGIN. `{chain}` is the only placeholder. */
  pathTemplate: string;
  /** Pinned catalog price in USDC atomic units (6 decimals). */
  priceAtomic: bigint;
  title: string;
}

/** The three resources this plugin knows about. Prices pinned from the
 *  live catalog on 2026-12-01; a challenge quoting anything else is denied. */
export const RESOURCES: Record<string, ResourceDef> = {
  brief: {
    id: "brief",
    pathTemplate: "/api/x402/v1/brief",
    priceAtomic: 10_000n, // $0.01
    title: "Market brief",
  },
  "event-risk": {
    id: "event-risk",
    pathTemplate: "/api/x402/v1/event-risk",
    priceAtomic: 50_000n, // $0.05
    title: "Event risk",
  },
  "chain-activity": {
    id: "chain-activity",
    pathTemplate: "/api/x402/v1/network/{chain}",
    priceAtomic: 30_000n, // $0.03
    title: "Network activity",
  },
};

/** Chain slugs accepted by the chain-activity resource (catalog enum). */
export const CHAIN_SLUGS = [
  "aptos-network",
  "arbitrum-network",
  "avalanche-network",
  "bitcoin-network",
  "bnb-network",
  "cronos-network",
  "ethereum-network",
  "fantom-network",
  "injective-network",
  "mantle-network",
  "near-network",
  "optimism-network",
  "polygon-network",
  "provenance-network",
  "solana-network",
  "stellar-network",
  "sui-network",
  "tezos-network",
  "ton-network",
  "tron-network",
  "xrp-ledger",
] as const;

export type ChainSlug = (typeof CHAIN_SLUGS)[number];

/**
 * Default budget authorization shipped with this repository.
 *
 * The project owner approved exactly one real payment: a single $0.01
 * /brief call. These defaults encode that approval and nothing more:
 *  - only `brief` may be signed for;
 *  - per-call cap, per-UTC-day cap and lifetime cap are all 10000 atomic
 *    (one $0.01 call, ever, against a fresh ledger);
 *  - event-risk and chain-activity are quote-only.
 *
 * Anyone running this in their own environment can raise the caps via
 * explicit configuration (see BudgetConfig), but the code never raises
 * them on its own, and a 402 challenge can never raise them at all.
 */
export const DEFAULT_PER_CALL_CAP_ATOMIC = 10_000n;
export const DEFAULT_DAILY_CAP_ATOMIC = 10_000n;
export const DEFAULT_TOTAL_CAP_ATOMIC = 10_000n;
export const DEFAULT_SIGNABLE_RESOURCES: readonly string[] = ["brief"];
