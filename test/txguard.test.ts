import assert from "node:assert/strict";
import { test } from "node:test";
import type { Transaction } from "@solana/kit";
import { buildPaymentTransaction, createFakeSigner, type MockSignerStats } from "../src/mock.js";
import {
  decodeMessage,
  deriveAta,
  SigningAuthorizer,
  validateCompiledMessage,
  type ExpectedPayment,
} from "../src/txguard.js";
import { BIQ_FEE_PAYER, BIQ_PAY_TO, TOKEN_PROGRAM, USDC_MINT } from "../src/trust.js";

const PAYER = "GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB";

type SignCapable = {
  signTransactions(txs: readonly Transaction[]): Promise<readonly Transaction[]>;
};

async function expected(overrides: Partial<ExpectedPayment> = {}): Promise<ExpectedPayment & { payerAta: string; payToAta: string }> {
  return {
    feePayer: BIQ_FEE_PAYER,
    payer: PAYER,
    mint: USDC_MINT,
    tokenProgram: TOKEN_PROGRAM,
    payTo: BIQ_PAY_TO,
    amountAtomic: 10_000n,
    decimals: 6,
    payerAta: await deriveAta(PAYER, USDC_MINT, TOKEN_PROGRAM),
    payToAta: await deriveAta(BIQ_PAY_TO, USDC_MINT, TOKEN_PROGRAM),
    ...overrides,
  };
}

async function validate(overrides: Parameters<typeof buildPaymentTransaction>[1], exp?: ExpectedPayment & { payerAta: string; payToAta: string }) {
  const stats: MockSignerStats = { signCalls: 0 };
  const signer = createFakeSigner(PAYER, stats);
  const tx = await buildPaymentTransaction(signer, overrides);
  return validateCompiledMessage(decodeMessage(tx.messageBytes as unknown as Uint8Array), exp ?? (await expected()));
}

test("a canonical scheme-shaped transaction passes the guard", async () => {
  const v = await validate({});
  assert.equal(v.ok, true, v.ok ? "" : v.reason);
});

test("amount tampering is rejected", async () => {
  const v = await validate({ amount: 10_001n });
  assert.equal(v.ok, false);
});

test("an extra transfer instruction is rejected", async () => {
  const v = await validate({ extraTransferTo: "J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf" });
  assert.equal(v.ok, false);
});

test("an approve instruction is rejected", async () => {
  const v = await validate({ addApprove: true });
  assert.equal(v.ok, false);
});

test("a different recipient is rejected", async () => {
  const v = await validate({ payTo: "J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf" });
  assert.equal(v.ok, false);
});

test("a different fee payer is rejected", async () => {
  const v = await validate({ feePayer: "J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf" });
  assert.equal(v.ok, false);
});

test("signing authorizer: no armed session signs nothing", async () => {
  const stats: MockSignerStats = { signCalls: 0 };
  const inner = createFakeSigner(PAYER, stats);
  const guardStats = { presented: 0, rejected: 0, signed: 0 };
  const authorizer = new SigningAuthorizer(inner, guardStats);
  const guarded = authorizer.signer as unknown as SignCapable;
  const tx = await buildPaymentTransaction(inner);
  await assert.rejects(() => guarded.signTransactions([tx]));
  assert.equal(stats.signCalls, 0);
  assert.equal(guardStats.rejected, 1);
});

test("signing authorizer: an armed session signs a valid tx exactly once", async () => {
  const stats: MockSignerStats = { signCalls: 0 };
  const inner = createFakeSigner(PAYER, stats);
  const guardStats = { presented: 0, rejected: 0, signed: 0 };
  const exp = await expected();
  const authorizer = new SigningAuthorizer(inner, guardStats);
  const guarded = authorizer.signer as unknown as SignCapable;
  const session = authorizer.begin(exp);
  const tx = await buildPaymentTransaction(inner);
  const [signed] = await guarded.signTransactions([tx]);
  assert.equal(stats.signCalls, 1);
  assert.equal(guardStats.signed, 1);
  assert.ok((signed as any).signatures[PAYER]);
  assert.ok(session.approvedMessageHash, "the approved message hash is recorded at signing time");
  assert.equal(session.consumed, true);
  authorizer.end(session);
});

test("signing authorizer: hostile tx is rejected before the inner signer runs", async () => {
  const stats: MockSignerStats = { signCalls: 0 };
  const inner = createFakeSigner(PAYER, stats);
  const guardStats = { presented: 0, rejected: 0, signed: 0 };
  const exp = await expected();
  const authorizer = new SigningAuthorizer(inner, guardStats);
  const guarded = authorizer.signer as unknown as SignCapable;
  const session = authorizer.begin(exp);
  const tx = await buildPaymentTransaction(inner, { amount: 999_999n });
  await assert.rejects(() => guarded.signTransactions([tx]), /txguard: refusing to sign/);
  assert.equal(stats.signCalls, 0);
  authorizer.end(session);
});
