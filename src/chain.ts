/**
 * Read-only Solana chain access: USDC balance precheck and settlement
 * verification. This module never signs and never sends a transaction.
 */
import { createSolanaRpc, type Address } from "@solana/kit";
import { deriveAta, parseWireTransaction, sha256Hex } from "./txguard.js";
import { TOKEN_PROGRAM, USDC_MINT } from "./trust.js";

export const DEFAULT_RPC_URL = "https://api.mainnet-beta.solana.com";

export function rpcUrlFromEnv(): string {
  return process.env.SOLANA_RPC_URL?.trim() || DEFAULT_RPC_URL;
}

/** Payer's USDC balance in atomic units (0 if the token account doesn't exist). */
export async function getUsdcBalanceAtomic(rpcUrl: string, owner: string): Promise<bigint> {
  const rpc = createSolanaRpc(rpcUrl);
  const ata = await deriveAta(owner, USDC_MINT, TOKEN_PROGRAM);
  try {
    const res: any = await rpc.getTokenAccountBalance(ata as Address).send();
    return BigInt(res.value.amount);
  } catch {
    return 0n; // account not found → no balance
  }
}

/**
 * Verify a settlement on-chain: the transaction must be confirmed,
 * successful, and move exactly `amountAtomic` of the official USDC mint
 * to the pinned recipient. Returns true/false, or null when the
 * transaction cannot be found yet (caller decides how long to wait;
 * this function polls briefly because facilitators settle just before
 * responding).
 */
export async function verifySettlementOnChain(
  rpcUrl: string,
  signature: string,
  expected: { payTo: string; amountAtomic: bigint },
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<boolean | null> {
  const rpc = createSolanaRpc(rpcUrl);
  const attempts = opts.attempts ?? 10;
  const delayMs = opts.delayMs ?? 2_000;
  for (let i = 0; i < attempts; i++) {
    let tx: any = null;
    try {
      tx = await rpc
        .getTransaction(signature as any, {
          commitment: "confirmed",
          maxSupportedTransactionVersion: 1,
          encoding: "jsonParsed",
        } as any)
        .send();
    } catch {
      tx = null;
    }
    if (tx) {
      if (tx.meta?.err) return false;
      const pre: any[] = tx.meta?.preTokenBalances ?? [];
      const post: any[] = tx.meta?.postTokenBalances ?? [];
      for (const p of post) {
        if (p.mint !== USDC_MINT || p.owner !== expected.payTo) continue;
        const before = pre.find((b) => b.accountIndex === p.accountIndex);
        const delta =
          BigInt(p.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount?.amount ?? "0");
        return delta === expected.amountAtomic;
      }
      return false; // tx exists but no matching credit to the recipient
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs));
  }
  return null;
}

// ---------------------------------------------------------------------------
// Settlement binding verification (final review round).
//
// The check above proves *some* payment of the right size reached the
// recipient. That is not enough: a receipt could point at an old
// transaction, or someone else's equal payment. The binding verifier
// proves the settled transaction IS this request's payment:
//   - the transaction succeeded and its fee payer matches the pinned
//     facilitator;
//   - its raw message hashes to the exact message hash recorded when
//     this request signed (when the raw bytes can be fetched);
//   - the payer's token balance fell by exactly the amount and the
//     recipient's rose by exactly the amount, for the official mint;
//   - it contains the exact TransferChecked instruction (source,
//     destination, mint, amount, authority) of this payment.
// Only a `finalized` transaction counts as verified. A transaction that
// is merely `confirmed` and otherwise binds perfectly is `provisional`:
// the caller keeps the reservation and treats the outcome as unknown
// rather than settled.
// ---------------------------------------------------------------------------

export type SettlementVerdict =
  | { status: "verified" }
  | { status: "provisional"; reason: string }
  | { status: "mismatch"; reason: string }
  | { status: "unknown"; reason: string };

export interface SettlementBinding {
  payer: string;
  payerAta: string;
  payTo: string;
  payToAta: string;
  mint: string;
  amountAtomic: bigint;
  feePayer: string;
  /** SHA-256 of the signed message bytes, recorded at SIGNED time. */
  messageHash: string | null;
}

function accountKeyPubkey(key: unknown): string {
  if (typeof key === "string") return key;
  return String((key as { pubkey?: unknown })?.pubkey ?? "");
}

/** Pure binding check over a fetched transaction (jsonParsed shape) and
 *  its raw wire bytes. Exported for tests. */
export function checkSettlementBinding(
  tx: unknown,
  wireB64: string | null,
  binding: SettlementBinding,
): { ok: true } | { ok: false; reason: string } {
  const t = tx as any;
  if (!t || typeof t !== "object") return { ok: false, reason: "transaction payload is not an object" };
  if (t.meta?.err) return { ok: false, reason: "the transaction failed on-chain" };
  const keys: unknown[] = t.transaction?.message?.accountKeys ?? [];
  if (keys.length === 0) return { ok: false, reason: "transaction has no account keys" };
  if (accountKeyPubkey(keys[0]) !== binding.feePayer) {
    return { ok: false, reason: "the transaction's fee payer is not the pinned facilitator" };
  }
  if (binding.messageHash) {
    if (!wireB64) {
      return { ok: false, reason: "raw transaction bytes unavailable; the message binding cannot be proven" };
    }
    const parsed = parseWireTransaction(wireB64);
    if (!parsed) return { ok: false, reason: "raw transaction bytes do not decode" };
    if (sha256Hex(parsed.messageBytes) !== binding.messageHash) {
      return { ok: false, reason: "the settled transaction's message is not the message this request signed" };
    }
  }
  const pre: any[] = t.meta?.preTokenBalances ?? [];
  const post: any[] = t.meta?.postTokenBalances ?? [];
  const deltaFor = (owner: string): bigint | null => {
    const p = post.find((x) => x.mint === binding.mint && x.owner === owner);
    if (!p) return null;
    const b = pre.find((x) => x.accountIndex === p.accountIndex);
    return BigInt(p.uiTokenAmount.amount) - BigInt(b?.uiTokenAmount?.amount ?? "0");
  };
  const payerDelta = deltaFor(binding.payer);
  if (payerDelta === null) return { ok: false, reason: "no token balance entry for the payer" };
  if (payerDelta !== -binding.amountAtomic) {
    return { ok: false, reason: "the payer's balance did not fall by exactly the payment amount" };
  }
  const payToDelta = deltaFor(binding.payTo);
  if (payToDelta === null) return { ok: false, reason: "no token balance entry for the recipient" };
  if (payToDelta !== binding.amountAtomic) {
    return { ok: false, reason: "the recipient's balance did not rise by exactly the payment amount" };
  }
  const instructions: any[] = [
    ...(t.transaction?.message?.instructions ?? []),
    ...((t.meta?.innerInstructions ?? []) as any[]).flatMap((g) => g.instructions ?? []),
  ];
  const found = instructions.some((ix) => {
    const info = ix?.parsed?.info;
    return (
      ix?.program === "spl-token" &&
      ix?.parsed?.type === "transferChecked" &&
      info?.mint === binding.mint &&
      info?.source === binding.payerAta &&
      info?.destination === binding.payToAta &&
      info?.authority === binding.payer &&
      String(info?.tokenAmount?.amount ?? "") === binding.amountAtomic.toString()
    );
  });
  if (!found) {
    return { ok: false, reason: "no exact TransferChecked instruction for this payment in the transaction" };
  }
  return { ok: true };
}

export interface FetchedTx {
  json: unknown;
  wireB64: string | null;
}

export type TxFetcher = (
  signature: string,
  commitment: "finalized" | "confirmed",
) => Promise<FetchedTx | null>;

/** Binding verification over an injectable fetcher (tests use a fake;
 *  production wraps the RPC client below). */
export async function verifySettlementWithFetcher(
  fetchTx: TxFetcher,
  signature: string,
  binding: SettlementBinding,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<SettlementVerdict> {
  const attempts = opts.attempts ?? 6;
  const delayMs = opts.delayMs ?? 2000;
  for (let i = 0; i < attempts; i++) {
    let fin: FetchedTx | null = null;
    try {
      fin = await fetchTx(signature, "finalized");
    } catch {
      fin = null; // RPC trouble is "unknown", never a verdict
    }
    if (fin) {
      const c = checkSettlementBinding(fin.json, fin.wireB64, binding);
      return c.ok ? { status: "verified" } : { status: "mismatch", reason: c.reason };
    }
    let conf: FetchedTx | null = null;
    try {
      conf = await fetchTx(signature, "confirmed");
    } catch {
      conf = null;
    }
    if (conf) {
      const c = checkSettlementBinding(conf.json, conf.wireB64, binding);
      if (!c.ok) return { status: "mismatch", reason: c.reason };
      return {
        status: "provisional",
        reason: "transaction is confirmed and binds to this payment, but is not finalized yet",
      };
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs));
  }
  return { status: "unknown", reason: "transaction not found at finalized or confirmed commitment" };
}

/** Production binding verification over the configured RPC endpoint. */
export async function verifySettlementBinding(
  rpcUrl: string,
  signature: string,
  binding: SettlementBinding,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<SettlementVerdict> {
  const rpc = createSolanaRpc(rpcUrl);
  const fetchTx: TxFetcher = async (sig, commitment) => {
    const json: any = await rpc
      .getTransaction(sig as never, {
        commitment,
        maxSupportedTransactionVersion: 1,
        encoding: "jsonParsed",
      } as never)
      .send();
    if (!json) return null;
    let wireB64: string | null = null;
    try {
      const raw: any = await rpc
        .getTransaction(sig as never, {
          commitment,
          maxSupportedTransactionVersion: 1,
          encoding: "base64",
        } as never)
        .send();
      wireB64 = typeof raw?.transaction?.[0] === "string" ? raw.transaction[0] : null;
    } catch {
      wireB64 = null;
    }
    return { json, wireB64 };
  };
  return verifySettlementWithFetcher(fetchTx, signature, binding, opts);
}
