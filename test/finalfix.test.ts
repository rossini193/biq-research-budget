/**
 * Final review round regression tests (all offline, zero real payments):
 *   A. the ledger lock is never stolen by age; only its owner releases it;
 *   B. one-time signing authorization + post-sign wire hash/signature
 *      binding + the narrowed instruction whitelist;
 *   C. settlement verification binds the on-chain transaction to THIS
 *      payment (message hash, both balance deltas, exact instruction),
 *      finalized-only, candidate persisted before any chain query;
 *   D. idempotency scans ALL fingerprint matches, and SETTLEMENT_UNKNOWN
 *      is frozen — no transition out, at append time or on load.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFileSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { getBase64EncodedWireTransaction, type Transaction } from "@solana/kit";
import {
  checkSettlementBinding,
  verifySettlementWithFetcher,
  type SettlementBinding,
} from "../src/chain.js";
import { Ledger } from "../src/ledger.js";
import {
  buildPaymentTransaction,
  createMockTransport,
  createTestKeypairSigner,
  type MockSignerStats,
} from "../src/mock.js";
import { PaymentEngine } from "../src/payment.js";
import { DEFAULT_BUDGET, type BudgetConfig } from "../src/policy.js";
import { createMockStack } from "../src/stack.js";
import {
  decodeMessage,
  deriveAta,
  parseWireTransaction,
  SigningAuthorizer,
  validateCompiledMessage,
  verifySignedWireTransaction,
  type ExpectedPayment,
} from "../src/txguard.js";
import { BIQ_FEE_PAYER, BIQ_PAY_TO, TOKEN_PROGRAM, USDC_MINT } from "../src/trust.js";
import { tmpLedgerPath } from "./helpers.js";

const NOW = new Date();
const TEST_SIGNER = createTestKeypairSigner({ signCalls: 0 });
const PAYER = TEST_SIGNER.address;
const BIG_BUDGET: BudgetConfig = {
  perCallCapAtomic: 10_000n,
  dailyCapAtomic: 1_000_000n,
  totalCapAtomic: 1_000_000n,
  signableResources: DEFAULT_BUDGET.signableResources,
};

async function expected(
  overrides: Partial<ExpectedPayment & { payerAta: string; payToAta: string }> = {},
): Promise<ExpectedPayment & { payerAta: string; payToAta: string }> {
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

type SignCapable = {
  signTransactions(txs: readonly Transaction[]): Promise<readonly Transaction[]>;
};

async function signViaSession(overrides: Parameters<typeof buildPaymentTransaction>[1] = {}) {
  const stats: MockSignerStats = { signCalls: 0 };
  const signer = createTestKeypairSigner(stats);
  const guardStats = { presented: 0, rejected: 0, signed: 0 };
  const authorizer = new SigningAuthorizer(signer, guardStats);
  const exp = await expected({ payer: signer.address });
  const session = authorizer.begin(exp);
  const tx = await buildPaymentTransaction(signer, overrides);
  const [signed] = await (authorizer.signer as unknown as SignCapable).signTransactions([tx]);
  const wire = getBase64EncodedWireTransaction(signed as never);
  authorizer.end(session);
  return { wire, exp, session, stats };
}

// ---- A. lock safety ---------------------------------------------------------

test("lock: a lock aged past the old 30s steal threshold still blocks a second writer", () => {
  const path = tmpLedgerPath();
  writeFileSync(`${path}.lock`, "424242:someone-elses-token\n");
  const past = new Date(Date.now() - 45_000);
  utimesSync(`${path}.lock`, past, past);
  const ledger = new Ledger(path, "mock", { lockTimeoutMs: 300 });
  assert.throws(
    () =>
      ledger.create({
        request_id: "blocked",
        request_fingerprint: "fp-blocked",
        resource_id: "brief",
        cap_atomic: 10_000n,
        now: NOW,
      }),
    /could not acquire lock/,
  );
  assert.equal(readFileSync(`${path}.lock`, "utf8").includes("someone-elses-token"), true);
});

// ---- B. one-time signing authorization --------------------------------------

test("authorizer: a multi-transaction signing call is refused", async () => {
  const stats: MockSignerStats = { signCalls: 0 };
  const signer = createTestKeypairSigner(stats);
  const authorizer = new SigningAuthorizer(signer, { presented: 0, rejected: 0, signed: 0 });
  const session = authorizer.begin(await expected({ payer: signer.address }));
  const tx = await buildPaymentTransaction(signer);
  await assert.rejects(
    () => (authorizer.signer as unknown as SignCapable).signTransactions([tx, tx]),
    /exactly one transaction/,
  );
  assert.equal(stats.signCalls, 0);
  authorizer.end(session);
});

test("authorizer: the same authorization cannot sign twice", async () => {
  const stats: MockSignerStats = { signCalls: 0 };
  const signer = createTestKeypairSigner(stats);
  const authorizer = new SigningAuthorizer(signer, { presented: 0, rejected: 0, signed: 0 });
  const session = authorizer.begin(await expected({ payer: signer.address }));
  const tx = await buildPaymentTransaction(signer);
  await (authorizer.signer as unknown as SignCapable).signTransactions([tx]);
  await assert.rejects(
    () => (authorizer.signer as unknown as SignCapable).signTransactions([tx]),
    /already consumed/,
  );
  assert.equal(stats.signCalls, 1);
  authorizer.end(session);
});

test("authorizer: a second concurrent session cannot be armed", async () => {
  const signer = createTestKeypairSigner({ signCalls: 0 });
  const authorizer = new SigningAuthorizer(signer, { presented: 0, rejected: 0, signed: 0 });
  const exp = await expected({ payer: signer.address });
  const session = authorizer.begin(exp);
  assert.throws(() => authorizer.begin(exp), /already active/);
  authorizer.end(session);
  // After a clean end, a fresh session may be armed.
  const again = authorizer.begin(exp);
  authorizer.end(again);
});

test("authorizer: the authorization is consumed even if the inner signer throws", async () => {
  const throwing = {
    address: PAYER,
    async signTransactions(): Promise<never> {
      throw new Error("inner signer exploded");
    },
  };
  const authorizer = new SigningAuthorizer(throwing as never, { presented: 0, rejected: 0, signed: 0 });
  const session = authorizer.begin(await expected());
  const tx = await buildPaymentTransaction(TEST_SIGNER);
  await assert.rejects(
    () => (authorizer.signer as unknown as SignCapable).signTransactions([tx]),
    /inner signer exploded/,
  );
  assert.equal(session.consumed, true);
  await assert.rejects(
    () => (authorizer.signer as unknown as SignCapable).signTransactions([tx]),
    /already consumed/,
  );
  authorizer.end(session);
});

// ---- B. wire binding ---------------------------------------------------------

test("wire binding: the exact approved message verifies; a replaced message does not", async () => {
  const a = await signViaSession();
  const ok = verifySignedWireTransaction(a.wire, {
    ...a.exp,
    approvedMessageHash: a.session.approvedMessageHash,
  });
  assert.equal(ok.ok, true, ok.ok ? "" : ok.reason);

  // Same amount, same recipient, different message (memo omitted): the
  // shape checks pass, but it is not the message that was approved.
  const b = await signViaSession({ omitMemo: true });
  const shapeOnly = verifySignedWireTransaction(b.wire, { ...b.exp });
  assert.equal(shapeOnly.ok, true, shapeOnly.ok ? "" : shapeOnly.reason);
  const bound = verifySignedWireTransaction(b.wire, {
    ...b.exp,
    approvedMessageHash: a.session.approvedMessageHash,
  });
  assert.equal(bound.ok, false);
  if (!bound.ok) assert.equal(bound.code, "message_hash_mismatch");
});

test("wire binding: a corrupted payer signature is rejected", async () => {
  const { wire, exp, session } = await signViaSession();
  const parsed = parseWireTransaction(wire)!;
  const payerIdx = parsed.message.staticAccounts.indexOf(exp.payer);
  assert.ok(payerIdx >= 0);
  const bytes = Buffer.from(wire, "base64");
  bytes[1 + payerIdx * 64 + 10] ^= 0xff; // inside the payer's signature
  const v = verifySignedWireTransaction(bytes.toString("base64"), {
    ...exp,
    approvedMessageHash: session.approvedMessageHash,
  });
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.code, "bad_payer_signature");
});

test("wire binding: a zeroed payer signature is rejected as missing", async () => {
  const { wire, exp, session } = await signViaSession();
  const parsed = parseWireTransaction(wire)!;
  const payerIdx = parsed.message.staticAccounts.indexOf(exp.payer);
  const bytes = Buffer.from(wire, "base64");
  bytes.fill(0, 1 + payerIdx * 64, 1 + (payerIdx + 1) * 64);
  const v = verifySignedWireTransaction(bytes.toString("base64"), {
    ...exp,
    approvedMessageHash: session.approvedMessageHash,
  });
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.code, "missing_payer_signature");
});

// ---- B. narrowed whitelist ----------------------------------------------------

test("whitelist: non-v0 message versions are rejected", async () => {
  const tx = await buildPaymentTransaction(TEST_SIGNER);
  const msg = decodeMessage(tx.messageBytes as unknown as Uint8Array);
  const exp = await expected();
  const legacy = validateCompiledMessage({ ...msg, version: "legacy" } as never, exp);
  assert.equal(legacy.ok, false);
  if (!legacy.ok) assert.equal(legacy.code, "unsupported_version");
  const v1 = validateCompiledMessage({ ...msg, version: 1 } as never, exp);
  assert.equal(v1.ok, false);
});

test("whitelist: duplicate compute-budget and memo instructions are rejected", async () => {
  const tx = await buildPaymentTransaction(TEST_SIGNER);
  const msg = decodeMessage(tx.messageBytes as unknown as Uint8Array);
  const exp = await expected();
  const accounts = msg.staticAccounts;
  const cbIdx = msg.instructions.findIndex(
    (ix) => accounts[ix.programAddressIndex] === "ComputeBudget111111111111111111111111111111",
  );
  const memoIdx = msg.instructions.findIndex(
    (ix) => accounts[ix.programAddressIndex] === "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  );
  assert.ok(cbIdx >= 0 && memoIdx >= 0);
  const dupCb = validateCompiledMessage(
    { ...msg, instructions: [...msg.instructions, msg.instructions[cbIdx]] } as never,
    exp,
  );
  assert.equal(dupCb.ok, false);
  const dupMemo = validateCompiledMessage(
    { ...msg, instructions: [...msg.instructions, msg.instructions[memoIdx]] } as never,
    exp,
  );
  assert.equal(dupMemo.ok, false);
  if (!dupMemo.ok) assert.equal(dupMemo.code, "memo_count");
});

test("whitelist: a heap-frame instruction is rejected (not in the narrow whitelist)", async () => {
  const tx = await buildPaymentTransaction(TEST_SIGNER);
  const msg = decodeMessage(tx.messageBytes as unknown as Uint8Array);
  const exp = await expected();
  const accounts = msg.staticAccounts;
  const cbIdx = msg.instructions.findIndex(
    (ix) => accounts[ix.programAddressIndex] === "ComputeBudget111111111111111111111111111111",
  );
  const heapData = new Uint8Array(msg.instructions[cbIdx].data ?? []);
  heapData[0] = 1; // RequestHeapFrame kind byte
  const instructions = msg.instructions.map((ix, i) =>
    i === cbIdx ? { ...ix, data: heapData } : ix,
  );
  const v = validateCompiledMessage({ ...msg, instructions } as never, exp);
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.code, "compute_budget");
});

test("whitelist: a memo carrying accounts is rejected", async () => {
  const tx = await buildPaymentTransaction(TEST_SIGNER);
  const msg = decodeMessage(tx.messageBytes as unknown as Uint8Array);
  const exp = await expected();
  const accounts = msg.staticAccounts;
  const memoIdx = msg.instructions.findIndex(
    (ix) => accounts[ix.programAddressIndex] === "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  );
  const instructions = msg.instructions.map((ix, i) =>
    i === memoIdx ? { ...ix, accountIndices: [0] } : ix,
  );
  const v = validateCompiledMessage({ ...msg, instructions } as never, exp);
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.code, "memo_accounts");
});

test("whitelist: transfer accounts with wrong permissions are rejected", async () => {
  const tx = await buildPaymentTransaction(TEST_SIGNER);
  const msg = decodeMessage(tx.messageBytes as unknown as Uint8Array);
  const exp = await expected();
  const sourceIdx = msg.staticAccounts.indexOf(exp.payerAta);
  assert.ok(sourceIdx >= 0);
  // Mark everything from the source ATA onward readonly: the debit
  // account is no longer writable, so this is not the approved shape.
  const v = validateCompiledMessage(
    {
      ...msg,
      header: {
        ...msg.header,
        numReadonlyNonSignerAccounts: msg.staticAccounts.length - sourceIdx,
      },
    } as never,
    exp,
  );
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.code, "transfer_permissions");
});

// ---- C. settlement binding -----------------------------------------------------

async function bindingFixture() {
  const { wire, exp, session } = await signViaSession();
  const binding: SettlementBinding = {
    payer: exp.payer,
    payerAta: exp.payerAta,
    payTo: exp.payTo,
    payToAta: exp.payToAta,
    mint: exp.mint,
    amountAtomic: exp.amountAtomic,
    feePayer: exp.feePayer,
    messageHash: session.approvedMessageHash,
  };
  return { wire, exp, binding };
}

function fakeTxJson(
  b: SettlementBinding,
  over: {
    feePayer?: string;
    payerOwner?: string;
    err?: unknown;
    omitTransfer?: boolean;
  } = {},
) {
  return {
    transaction: {
      message: {
        accountKeys: [{ pubkey: over.feePayer ?? b.feePayer }, { pubkey: b.payer }],
        instructions: over.omitTransfer
          ? []
          : [
              {
                program: "spl-token",
                programId: TOKEN_PROGRAM,
                parsed: {
                  type: "transferChecked",
                  info: {
                    mint: b.mint,
                    source: b.payerAta,
                    destination: b.payToAta,
                    authority: b.payer,
                    tokenAmount: { amount: b.amountAtomic.toString(), decimals: 6 },
                  },
                },
              },
            ],
      },
    },
    meta: {
      err: over.err ?? null,
      preTokenBalances: [
        { accountIndex: 5, mint: b.mint, owner: over.payerOwner ?? b.payer, uiTokenAmount: { amount: "10000" } },
        { accountIndex: 6, mint: b.mint, owner: b.payTo, uiTokenAmount: { amount: "0" } },
      ],
      postTokenBalances: [
        { accountIndex: 5, mint: b.mint, owner: over.payerOwner ?? b.payer, uiTokenAmount: { amount: "0" } },
        { accountIndex: 6, mint: b.mint, owner: b.payTo, uiTokenAmount: { amount: "10000" } },
      ],
      innerInstructions: [],
    },
  };
}

test("chain binding: a finalized, exactly-bound transaction verifies", async () => {
  const { wire, binding } = await bindingFixture();
  const json = fakeTxJson(binding);
  const verdict = await verifySettlementWithFetcher(
    async (_sig, commitment) => (commitment === "finalized" ? { json, wireB64: wire } : null),
    "sig",
    binding,
    { attempts: 1 },
  );
  assert.equal(verdict.status, "verified");
});

test("chain binding: confirmed-but-not-finalized is provisional, never verified", async () => {
  const { wire, binding } = await bindingFixture();
  const json = fakeTxJson(binding);
  const verdict = await verifySettlementWithFetcher(
    async (_sig, commitment) => (commitment === "confirmed" ? { json, wireB64: wire } : null),
    "sig",
    binding,
    { attempts: 1 },
  );
  assert.equal(verdict.status, "provisional");
});

test("chain binding: an old receipt for a different message is a mismatch", async () => {
  const { binding } = await bindingFixture();
  const other = await signViaSession({ omitMemo: true });
  const json = fakeTxJson(binding);
  const verdict = await verifySettlementWithFetcher(
    async () => ({ json, wireB64: other.wire }),
    "sig",
    binding,
    { attempts: 1 },
  );
  assert.equal(verdict.status, "mismatch");
});

test("chain binding: someone else's equal payment to the recipient is a mismatch", async () => {
  const { wire, binding } = await bindingFixture();
  const json = fakeTxJson(binding, { payerOwner: "J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf" });
  const c = checkSettlementBinding(json, wire, binding);
  assert.equal(c.ok, false);
});

test("chain binding: wrong fee payer or a missing transfer instruction is a mismatch", async () => {
  const { wire, binding } = await bindingFixture();
  const wrongFee = checkSettlementBinding(
    fakeTxJson(binding, { feePayer: "J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf" }),
    wire,
    binding,
  );
  assert.equal(wrongFee.ok, false);
  const noTransfer = checkSettlementBinding(fakeTxJson(binding, { omitTransfer: true }), wire, binding);
  assert.equal(noTransfer.ok, false);
});

test("chain binding: RPC silence or RPC errors are unknown, never a verdict", async () => {
  const { binding } = await bindingFixture();
  const silent = await verifySettlementWithFetcher(async () => null, "sig", binding, {
    attempts: 2,
    delayMs: 1,
  });
  assert.equal(silent.status, "unknown");
  const erroring = await verifySettlementWithFetcher(
    async () => {
      throw new Error("rpc down");
    },
    "sig",
    binding,
    { attempts: 2, delayMs: 1 },
  );
  assert.equal(erroring.status, "unknown");
});

test("engine: the candidate txid is persisted before the chain check runs", async () => {
  const path = tmpLedgerPath();
  const stack = createMockStack({ ledgerPath: path, budget: BIG_BUDGET });
  const transport = createMockTransport("settle");
  const observed: { candidate?: string | null; messageHash?: string | null; blockhash?: string | null } = {};
  const engine = new PaymentEngine({
    fetchFn: transport.fetchFn,
    ledger: stack.ledger,
    budget: BIG_BUDGET,
    payloadFactory: stack.payloadFactory,
    verifyOnChain: async (sig, binding) => {
      const entry = new Ledger(path, "mock").get("cand-1");
      observed.candidate = entry?.candidate_txid;
      observed.messageHash = entry?.message_hash;
      observed.blockhash = entry?.blockhash;
      assert.equal(observed.candidate, sig);
      assert.equal(observed.messageHash, binding.messageHash);
      return { status: "verified" };
    },
  });
  const r = await engine.executePaidCall("brief", {}, { requestId: "cand-1" });
  assert.equal(r.outcome, "DATA_VALIDATED");
  assert.ok(observed.candidate, "candidate was readable from disk during verification");
  assert.ok(observed.blockhash, "blockhash evidence was recorded at SIGNED time");
  const final = stack.ledger.get("cand-1");
  assert.equal(final?.tx_signature, observed.candidate);
  assert.equal(final?.candidate_txid, observed.candidate);
});

test("engine: a provisional verdict keeps the reservation frozen as UNKNOWN", async () => {
  const path = tmpLedgerPath();
  const stack = createMockStack({ ledgerPath: path, budget: BIG_BUDGET });
  const transport = createMockTransport("settle");
  const engine = new PaymentEngine({
    fetchFn: transport.fetchFn,
    ledger: stack.ledger,
    budget: BIG_BUDGET,
    payloadFactory: stack.payloadFactory,
    verifyOnChain: async () => ({ status: "provisional", reason: "not finalized in test" }),
  });
  const r = await engine.executePaidCall("brief");
  assert.equal(r.outcome, "SETTLEMENT_UNKNOWN");
  assert.equal(r.errorCode, "settlement_provisional");
  const entry = stack.ledger.get(r.requestId);
  assert.equal(entry?.status, "SETTLEMENT_UNKNOWN");
  assert.ok(entry?.candidate_txid, "the candidate survives for later reconciliation");
  assert.equal(stack.ledger.snapshot(new Date()).reservedTotalAtomic, 10_000n);
});

test("engine: one transaction cannot settle two requests (duplicate txid)", async () => {
  const path = tmpLedgerPath();
  const s1 = createMockStack({ ledgerPath: path, budget: BIG_BUDGET });
  const first = await s1.engine.executePaidCall("brief");
  assert.equal(first.outcome, "DATA_VALIDATED");
  // A second, independent stack (its own transport) produces the same
  // deterministic mock receipt for the same resource: the receipt must
  // not be counted twice.
  const s2 = createMockStack({ ledgerPath: path, budget: BIG_BUDGET });
  const second = await s2.engine.executePaidCall("brief");
  assert.equal(second.outcome, "SETTLEMENT_UNKNOWN");
  assert.equal(second.errorCode, "duplicate_txid");
});

// ---- D. idempotency + frozen UNKNOWN -------------------------------------------

test("idempotency: first FAILED, second UNKNOWN — a third identical call never signs", async () => {
  const path = tmpLedgerPath();
  // Attempt 1: the guard refuses before send → FAILED_BEFORE_SEND.
  const failing = new PaymentEngine({
    fetchFn: createMockTransport("settle").fetchFn,
    ledger: new Ledger(path, "mock"),
    budget: BIG_BUDGET,
    payloadFactory: {
      async createPayload(): Promise<never> {
        throw new Error("txguard: refusing to sign (test)");
      },
    },
  });
  const r1 = await failing.executePaidCall("brief");
  assert.equal(r1.outcome, "FAILED_BEFORE_SEND");
  // Attempt 2: pays, server 5xx after send → SETTLEMENT_UNKNOWN.
  const s2 = createMockStack({ ledgerPath: path, behavior: "error_500", budget: BIG_BUDGET });
  const r2 = await s2.engine.executePaidCall("brief");
  assert.equal(r2.outcome, "SETTLEMENT_UNKNOWN");
  assert.equal(s2.signerStats.signCalls, 1);
  // Attempt 3: the FAILED first entry must not mask the UNKNOWN second
  // one — the call is refused as a duplicate of the UNKNOWN request and
  // nothing is signed or sent.
  const s3 = createMockStack({ ledgerPath: path, budget: BIG_BUDGET });
  const r3 = await s3.engine.executePaidCall("brief");
  assert.equal(r3.outcome, "SETTLEMENT_UNKNOWN");
  assert.equal(r3.errorCode, "inflight_duplicate");
  assert.equal(r3.requestId, r2.requestId);
  assert.equal(s3.signerStats.signCalls, 0);
  assert.equal(s3.paidAttempts(), 0);
  // findAllByFingerprint sees every recorded match (the third call was
  // refused before creating an entry of its own, so exactly the FAILED
  // and UNKNOWN entries exist — and both were considered).
  const fp = s3.ledger.all().find((e) => e.request_id === r2.requestId)!.request_fingerprint;
  assert.equal(s3.ledger.findAllByFingerprint(fp).length, 2);
});

test("UNKNOWN is frozen: no transition out at append time or on load", () => {
  const path = tmpLedgerPath();
  const ledger = new Ledger(path, "mock");
  ledger.create({
    request_id: "u1",
    request_fingerprint: "fp-u1",
    resource_id: "brief",
    cap_atomic: 10_000n,
    now: NOW,
  });
  ledger.transition("u1", "QUOTED", {}, NOW);
  ledger.transition("u1", "RESERVED", { reserved_atomic: "10000" }, NOW);
  ledger.transition("u1", "SETTLEMENT_UNKNOWN", { error_code: "transport_after_send" }, NOW);
  assert.throws(() => ledger.transition("u1", "FAILED_BEFORE_SEND", {}, NOW), /illegal transition/);
  assert.throws(() => ledger.transition("u1", "SETTLED", {}, NOW), /illegal transition/);
  // A forged release line in the file is likewise refused on load.
  const entry = ledger.get("u1")!;
  appendFileSync(path, JSON.stringify({ ...entry, status: "FAILED_BEFORE_SEND" }) + "\n");
  assert.throws(() => new Ledger(path, "mock"), /illegal transition/);
});

test("frozen UNKNOWN keeps its reservation across restarts (caps never reset)", () => {
  const path = tmpLedgerPath();
  const ledger = new Ledger(path, "mock");
  ledger.create({
    request_id: "u2",
    request_fingerprint: "fp-u2",
    resource_id: "brief",
    cap_atomic: 10_000n,
    now: NOW,
  });
  ledger.transition("u2", "QUOTED", {}, NOW);
  ledger.transition("u2", "RESERVED", { reserved_atomic: "10000" }, NOW);
  ledger.transition("u2", "SETTLEMENT_UNKNOWN", { error_code: "second_402" }, NOW);
  const reopened = new Ledger(path, "mock");
  assert.equal(reopened.get("u2")?.status, "SETTLEMENT_UNKNOWN");
  assert.equal(reopened.snapshot(NOW).reservedTotalAtomic, 10_000n);
  assert.equal(reopened.snapshot(NOW).spentTotalAtomic, 0n);
});
