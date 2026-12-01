/**
 * Mock x402 transport + transaction builder, shared by the demo and the
 * test suite. Everything here is local and free: the mock facilitator
 * "settles" with deterministic fake signatures in the `mock` namespace,
 * which must never be presented as real payments.
 */
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign } from "node:crypto";
import {
  appendTransactionMessageInstructions,
  compileTransactionMessage,
  createTransactionMessage,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Transaction,
  type TransactionSigner,
} from "@solana/kit";
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import { findAssociatedTokenPda, getTransferCheckedInstruction } from "@solana-program/token-2022";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import type { FetchFn } from "./catalog.js";
import {
  BIQ_FEE_PAYER,
  BIQ_ORIGIN,
  BIQ_PAY_TO,
  RESOURCES,
  SOLANA_NETWORK,
  TOKEN_PROGRAM,
  USDC_DECIMALS,
  USDC_MINT,
} from "./trust.js";
import { SAMPLE_OUTPUTS } from "./samples.js";

export const MOCK_BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";

export interface MockSignerStats {
  signCalls: number;
}

/** A TransactionSigner that never touches a real key: fills a dummy signature. */
export function createFakeSigner(address: string, stats: MockSignerStats): TransactionSigner {
  return {
    address: address as Address,
    async signTransactions(transactions: readonly Transaction[]) {
      stats.signCalls += transactions.length;
      return transactions.map((tx) => ({
        ...tx,
        signatures: {
          ...tx.signatures,
          [address]: new Uint8Array(64).fill(7),
        },
      }));
    },
  } as unknown as TransactionSigner;
}

/**
 * A REAL ed25519 signer for the mock stack and the wire-binding tests,
 * derived from a fixed, publicly known test seed. The key is worthless
 * by construction (anyone can regenerate it from this source) and must
 * never hold funds; it exists so post-sign signature verification runs
 * against genuine signatures instead of dummy bytes. Signing uses
 * Node's built-in ed25519 — no hand-rolled cryptography.
 */
export function createTestKeypairSigner(
  stats: MockSignerStats,
): TransactionSigner & { address: string } {
  const seed = createHash("sha256").update("BIQ TEST ONLY — worthless mock key, never fund").digest();
  // ed25519 PKCS8 wrapping of the raw seed, to derive the public key.
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const priv = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const spki = createPublicKey(priv).export({ format: "der", type: "spki" });
  const pubRaw = new Uint8Array(spki.subarray(spki.length - 32));
  const address = getBase58Decoder().decode(pubRaw) as string;
  return {
    address,
    async signTransactions(transactions: readonly Transaction[]) {
      stats.signCalls += transactions.length;
      return transactions.map((tx) => {
        const sig = cryptoSign(null, Buffer.from(tx.messageBytes as unknown as Uint8Array), priv);
        return {
          ...tx,
          signatures: { ...tx.signatures, [address]: new Uint8Array(sig) },
        };
      });
    },
  } as unknown as TransactionSigner & { address: string };
}

export interface BuildTxOverrides {
  amount?: bigint;
  payTo?: string;
  mint?: string;
  feePayer?: string;
  extraTransferTo?: string;
  addApprove?: boolean;
  omitMemo?: boolean;
}

/** Build a payment transaction exactly the way the official SVM scheme does
 *  (compute budget + TransferChecked + memo nonce), with optional hostile
 *  mutations for guard tests. Returns the compiled (unsigned) transaction. */
export async function buildPaymentTransaction(
  signer: TransactionSigner,
  overrides: BuildTxOverrides = {},
): Promise<Transaction> {
  const mint = (overrides.mint ?? USDC_MINT) as Address;
  const payTo = (overrides.payTo ?? BIQ_PAY_TO) as Address;
  const feePayer = (overrides.feePayer ?? BIQ_FEE_PAYER) as Address;
  const amount = overrides.amount ?? 10_000n;
  const [sourceAta] = await findAssociatedTokenPda({
    mint,
    owner: signer.address,
    tokenProgram: TOKEN_PROGRAM as Address,
  });
  const [destAta] = await findAssociatedTokenPda({
    mint,
    owner: payTo,
    tokenProgram: TOKEN_PROGRAM as Address,
  });
  const transferIx = getTransferCheckedInstruction(
    {
      source: sourceAta,
      mint,
      destination: destAta,
      authority: signer,
      amount,
      decimals: USDC_DECIMALS,
    },
    { programAddress: TOKEN_PROGRAM as Address },
  );
  const instructions: any[] = [
    getSetComputeUnitLimitInstruction({ units: 20_000 }),
    getSetComputeUnitPriceInstruction({ microLamports: 1n }),
    transferIx,
  ];
  if (overrides.extraTransferTo) {
    const [extraDest] = await findAssociatedTokenPda({
      mint,
      owner: overrides.extraTransferTo as Address,
      tokenProgram: TOKEN_PROGRAM as Address,
    });
    instructions.push(
      getTransferCheckedInstruction(
        {
          source: sourceAta,
          mint,
          destination: extraDest,
          authority: signer,
          amount: 1n,
          decimals: USDC_DECIMALS,
        },
        { programAddress: TOKEN_PROGRAM as Address },
      ),
    );
  }
  if (overrides.addApprove) {
    // SPL Token Approve discriminator = 4: [4, amount u64 LE]
    const data = new Uint8Array(9);
    data[0] = 4;
    new DataView(data.buffer).setBigUint64(1, 10_000n, true);
    instructions.push({
      programAddress: TOKEN_PROGRAM as Address,
      accounts: [
        { address: sourceAta, role: 1 },
        { address: destAta, role: 0 },
        { address: signer.address, role: 3 },
      ],
      data,
    });
  }
  if (!overrides.omitMemo) {
    instructions.push({
      programAddress: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as Address,
      accounts: [],
      data: new TextEncoder().encode("0123456789abcdef0123456789abcdef"),
    });
  }
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (tx) => setTransactionMessageFeePayer(feePayer, tx),
    (tx) => appendTransactionMessageInstructions(instructions, tx),
    (tx) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: MOCK_BLOCKHASH as any, lastValidBlockHeight: 1_000n },
        tx,
      ),
  );
  const compiled = compileTransactionMessage(message);
  const messageBytes = getCompiledTransactionMessageEncoder().encode(compiled);
  // Pre-fill a null signature slot for every signer account, exactly as
  // the real scheme's transaction carries them: the wire encoder aligns
  // signatures to signer accounts by this map, and a signer that fills
  // only its own entry must not shift the others.
  const decoded = getCompiledTransactionMessageDecoder().decode(messageBytes);
  const signatures: Record<string, null> = {};
  for (let i = 0; i < decoded.header.numSignerAccounts; i++) {
    signatures[decoded.staticAccounts[i]] = null;
  }
  return { messageBytes, signatures } as unknown as Transaction;
}

export type MockSettleBehavior =
  | "settle" // normal: 200 + receipt + sample data
  | "second_402" // answer the paid retry with another 402
  | "error_500" // answer the paid retry with a 500
  | "drop" // throw a transport error on the paid retry
  | "bad_data" // settle but return malformed data
  | "no_receipt"; // 200 + data but no PAYMENT-RESPONSE header

export interface MockTransport {
  fetchFn: FetchFn;
  /** Number of times a PAYMENT-SIGNATURE header was presented. */
  paidAttempts: () => number;
}

function challengeFor(resourceId: string): string {
  const def = RESOURCES[resourceId];
  return encodePaymentRequiredHeader({
    x402Version: 2,
    error: "Payment required",
    resource: { url: `${BIQ_ORIGIN}${def.pathTemplate}`, mimeType: "application/json" } as any,
    accepts: [
      {
        scheme: "exact",
        network: SOLANA_NETWORK,
        amount: def.priceAtomic.toString(),
        asset: USDC_MINT,
        payTo: BIQ_PAY_TO,
        maxTimeoutSeconds: 300,
        extra: { feePayer: BIQ_FEE_PAYER },
      },
    ],
  } as any);
}

function fakeSignature(seed: string): string {
  // Deterministic, clearly-fake settlement signature for the mock namespace.
  let h1 = 0;
  for (let i = 0; i < seed.length; i++) h1 = (h1 * 31 + seed.charCodeAt(i)) >>> 0;
  return `mock${h1.toString(16).padStart(8, "0")}${"x".repeat(80)}`;
}

/** In-process mock of the Blockchain IQ x402 API. */
export function createMockTransport(behavior: MockSettleBehavior = "settle"): MockTransport {
  let paid = 0;
  const fetchFn: FetchFn = async (url, init) => {
    const headers = init.headers ?? {};
    const hasPayment = Boolean(headers["PAYMENT-SIGNATURE"] || headers["payment-signature"]);
    const respond = (status: number, body: unknown, extraHeaders: Record<string, string> = {}) => ({
      status,
      headers: {
        get: (name: string) => extraHeaders[name.toLowerCase()] ?? null,
      },
      text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    });
    if (url.endsWith("/api/x402/v1")) {
      return respond(200, {
        source: "Blockchain IQ (mock)",
        data: Object.values(RESOURCES).map((r) => ({
          id: r.id,
          path: r.pathTemplate,
          price: `$${(Number(r.priceAtomic) / 1e6).toFixed(2)}`,
          title: r.title,
          discovery: { output: { example: SAMPLE_OUTPUTS[r.id] } },
        })),
      });
    }
    const resourceId = Object.keys(RESOURCES).find((id) => {
      const tpl = RESOURCES[id].pathTemplate;
      if (tpl.includes("{chain}")) {
        const prefix = tpl.split("{chain}")[0];
        return url.startsWith(`${BIQ_ORIGIN}${prefix}`);
      }
      return url.startsWith(`${BIQ_ORIGIN}${tpl}`);
    });
    if (!resourceId) return respond(404, { error: "not found" });
    if (!hasPayment) {
      return respond(
        402,
        { error: "Payment required", price: "mock" },
        { "payment-required": challengeFor(resourceId) },
      );
    }
    paid++;
    switch (behavior) {
      case "second_402":
        return respond(402, { error: "Payment required again" }, { "payment-required": challengeFor(resourceId) });
      case "error_500":
        return respond(500, { error: "internal" });
      case "drop":
        throw new Error("socket hang up");
      case "bad_data":
        return respond(
          200,
          { data: { unexpected: true } },
          {
            "payment-response": encodePaymentResponseHeader({
              success: true,
              transaction: fakeSignature(url + paid),
              network: SOLANA_NETWORK as any,
              payer: "mockPayer",
            }),
          },
        );
      case "no_receipt":
        return respond(200, SAMPLE_OUTPUTS[resourceId]);
      default:
        return respond(200, SAMPLE_OUTPUTS[resourceId], {
          "payment-response": encodePaymentResponseHeader({
            success: true,
            transaction: fakeSignature(url + paid),
            network: SOLANA_NETWORK as any,
            payer: "mockPayer",
          }),
        });
    }
  };
  return { fetchFn, paidAttempts: () => paid };
}
