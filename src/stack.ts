/**
 * Assembly: wires the catalog, policy, ledger, one-time signing authorization and the
 * official x402 SVM scheme into a PaymentEngine, for both the live stack
 * (real wallet, real API) and the mock stack (worthless test key, in-process
 * transport — used by the demo and the tests; never moves real money).
 */
import { readFileSync } from "node:fs";
import {
  createKeyPairSignerFromBytes,
  getBase64EncodedWireTransaction,
  type TransactionSigner,
} from "@solana/kit";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import type { PaymentRequirements } from "@x402/core/types";
import { Keypair } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit } from "solana-agent-kit";
import { getUsdcBalanceAtomic, verifySettlementBinding } from "./chain.js";
import { defaultFetch } from "./catalog.js";
import { Ledger } from "./ledger.js";
import { buildPaymentTransaction, createTestKeypairSigner, createMockTransport, type MockSettleBehavior, type MockSignerStats } from "./mock.js";
import { PaymentEngine, type PayloadFactory } from "./payment.js";
import { DEFAULT_BUDGET, type BudgetConfig } from "./policy.js";
import { deriveAta, payloadInfoFromWire, SigningAuthorizer, verifySignedWireTransaction, type ExpectedPayment, type GuardStats } from "./txguard.js";
import { TOKEN_PROGRAM, USDC_DECIMALS, USDC_MINT } from "./trust.js";
import type { Plugin } from "solana-agent-kit";

/** Load a Solana keypair signer from a wallet file (JSON byte array, the
 *  Solana CLI / Phantom export shape, or raw 32/64 bytes). The bytes are
 *  used in-process only and never logged or persisted by this code. */
export async function loadKeypairSigner(walletFile: string): Promise<TransactionSigner> {
  const raw = readFileSync(walletFile);
  const text = raw.toString("utf8").trim();
  let bytes: Uint8Array;
  if (text.startsWith("[")) {
    const arr = JSON.parse(text);
    if (!Array.isArray(arr) || !arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      throw new Error("wallet file: JSON array must contain byte values");
    }
    bytes = Uint8Array.from(arr as number[]);
  } else {
    bytes = new Uint8Array(raw);
  }
  if (bytes.length !== 64 && bytes.length !== 32) {
    throw new Error(`wallet file: expected 32 or 64 key bytes, got ${bytes.length}`);
  }
  return createKeyPairSignerFromBytes(bytes);
}

async function expectedFor(req: PaymentRequirements, payer: string): Promise<ExpectedPayment & { payerAta: string; payToAta: string }> {
  const mint = String(req.asset);
  const payTo = String(req.payTo);
  return {
    feePayer: String((req.extra as any)?.feePayer ?? ""),
    payer,
    mint,
    tokenProgram: TOKEN_PROGRAM,
    payTo,
    amountAtomic: BigInt(String(req.amount)),
    decimals: USDC_DECIMALS,
    payerAta: await deriveAta(payer, mint, TOKEN_PROGRAM),
    payToAta: await deriveAta(payTo, mint, TOKEN_PROGRAM),
  };
}

export interface LiveStack {
  engine: PaymentEngine;
  payerAddress: string;
  guardStats: GuardStats;
  ledger: Ledger;
}

/** Production stack: official ExactSvmScheme + one-time signing authorization + binding chain checks. */
export async function createLiveStack(opts: {
  walletFile: string;
  rpcUrl: string;
  ledgerPath: string;
  budget?: BudgetConfig;
}): Promise<LiveStack> {
  const signer = await loadKeypairSigner(opts.walletFile);
  const payerAddress = signer.address as string;
  const guardStats: GuardStats = { presented: 0, rejected: 0, signed: 0 };
  // One-time signing authorization: each payload creation arms exactly
  // one session, and the session's approval is consumed by the first
  // (and only) signature it produces.
  const authorizer = new SigningAuthorizer(signer, guardStats);
  const scheme = new ExactSvmScheme(authorizer.signer, { rpcUrl: opts.rpcUrl });
  const payloadFactory: PayloadFactory = {
    async createPayload(req) {
      const exp = await expectedFor(req, payerAddress);
      const session = authorizer.begin(exp);
      try {
        const out = await scheme.createPaymentPayload(2, req);
        const transactionB64 = (out.payload as any).transaction as string;
        // Post-sign wire binding: the exact wire bytes that will be
        // sent must hash to the message approved at signing time, carry
        // a valid payer signature, and re-pass every guard conclusion.
        const check = verifySignedWireTransaction(transactionB64, {
          ...exp,
          approvedMessageHash: session.approvedMessageHash,
        });
        if (!check.ok) {
          throw new Error(`txguard: post-sign wire verification failed (${check.code}): ${check.reason}`);
        }
        guardStats.reverified = (guardStats.reverified ?? 0) + 1;
        return { ...payloadInfoFromWire(transactionB64), payerAta: exp.payerAta };
      } finally {
        authorizer.end(session);
      }
    },
  };
  const ledger = new Ledger(opts.ledgerPath, "live");
  const payerAta = await deriveAta(payerAddress, USDC_MINT, TOKEN_PROGRAM);
  const engine = new PaymentEngine({
    fetchFn: defaultFetch,
    ledger,
    budget: opts.budget ?? DEFAULT_BUDGET,
    payloadFactory,
    balanceOf: () => getUsdcBalanceAtomic(opts.rpcUrl, payerAddress),
    verifyOnChain: async (sig, binding) =>
      verifySettlementBinding(opts.rpcUrl, sig, {
        payer: payerAddress,
        payerAta,
        payTo: binding.payTo,
        payToAta: await deriveAta(binding.payTo, binding.mint, TOKEN_PROGRAM),
        mint: binding.mint,
        amountAtomic: binding.amountAtomic,
        feePayer: binding.feePayer ?? "",
        messageHash: binding.messageHash,
      }),
  });
  return { engine, payerAddress, guardStats, ledger };
}

export interface MockStack {
  engine: PaymentEngine;
  payerAddress: string;
  guardStats: GuardStats;
  signerStats: MockSignerStats;
  ledger: Ledger;
  paidAttempts: () => number;
  payloadFactory: PayloadFactory;
}

/** Mock stack: real (worthless) test-key signer + real guard +
 *  in-process mock API. Zero money. The payer is fixed to the built-in
 *  test key so post-sign signature verification runs against genuine
 *  ed25519 signatures. */
export function createMockStack(opts: {
  ledgerPath: string;
  behavior?: MockSettleBehavior;
  budget?: BudgetConfig;
  payerAddress?: string;
}): MockStack {
  const signerStats: MockSignerStats = { signCalls: 0 };
  const testSigner = createTestKeypairSigner(signerStats);
  const payerAddress = testSigner.address;
  if (opts.payerAddress && opts.payerAddress !== payerAddress) {
    throw new Error(
      "mock stack: the payer is fixed to the built-in worthless test key (it must be able to really sign)",
    );
  }
  const guardStats: GuardStats = { presented: 0, rejected: 0, signed: 0 };
  const authorizer = new SigningAuthorizer(testSigner, guardStats);
  const signable = authorizer.signer as unknown as {
    signTransactions(txs: readonly unknown[]): Promise<readonly unknown[]>;
  };
  const payloadFactory: PayloadFactory = {
    async createPayload(req) {
      const exp = await expectedFor(req, payerAddress);
      const session = authorizer.begin(exp);
      try {
        const tx = await buildPaymentTransaction(authorizer.signer, {
          amount: BigInt(String(req.amount)),
          payTo: String(req.payTo),
          mint: String(req.asset),
          feePayer: String((req.extra as any)?.feePayer ?? ""),
        });
        const [signed] = await signable.signTransactions([tx]);
        const transactionB64 = getBase64EncodedWireTransaction(signed as any);
        // Same post-sign wire binding as the live stack.
        const check = verifySignedWireTransaction(transactionB64, {
          ...exp,
          approvedMessageHash: session.approvedMessageHash,
        });
        if (!check.ok) {
          throw new Error(`txguard: post-sign wire verification failed (${check.code}): ${check.reason}`);
        }
        guardStats.reverified = (guardStats.reverified ?? 0) + 1;
        return { ...payloadInfoFromWire(transactionB64), payerAta: exp.payerAta };
      } finally {
        authorizer.end(session);
      }
    },
  };
  const transport = createMockTransport(opts.behavior ?? "settle");
  const ledger = new Ledger(opts.ledgerPath, "mock");
  const engine = new PaymentEngine({
    fetchFn: transport.fetchFn,
    ledger,
    budget: opts.budget ?? DEFAULT_BUDGET,
    payloadFactory,
  });
  return { engine, payerAddress, guardStats, signerStats, ledger, paidAttempts: transport.paidAttempts, payloadFactory };
}

/** Build a real SolanaAgentKit instance with a plugin registered, using a
 *  web3.js KeypairWallet (SAK's wallet interface). Used to prove the
 *  plugin registers and executes through the genuine kit. */
export function createSakAgent(keypairBytes: Uint8Array, rpcUrl: string, plugin: Plugin) {
  const wallet = new KeypairWallet(Keypair.fromSecretKey(keypairBytes), rpcUrl);
  const agent = new SolanaAgentKit(wallet, rpcUrl, {});
  return agent.use(plugin);
}

export { USDC_MINT };
