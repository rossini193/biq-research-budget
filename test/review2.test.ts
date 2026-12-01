/**
 * Review round 2 regression tests (all offline, zero real payments):
 * cross-process ledger locking, fsync-era crash recovery at every stage,
 * fail-closed corruption handling, legal-transition enforcement,
 * (request_id, attempt_id, fingerprint) consistency, and post-sign wire
 * re-verification.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { appendFileSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getBase64EncodedWireTransaction, type Transaction } from "@solana/kit";
import { Ledger } from "../src/ledger.js";
import { buildPaymentTransaction, createTestKeypairSigner, type MockSignerStats } from "../src/mock.js";
import { createMockStack } from "../src/stack.js";
import {
  deriveAta,
  verifySignedWireTransaction,
  type ExpectedPayment,
} from "../src/txguard.js";
import { BIQ_FEE_PAYER, BIQ_PAY_TO, TOKEN_PROGRAM, USDC_MINT } from "../src/trust.js";
import { tmpLedgerPath } from "./helpers.js";

const NOW = new Date();
// The wire tests need genuine signatures (the post-sign check now
// verifies the payer signature cryptographically), so the payer is the
// built-in worthless test key.
const TEST_SIGNER = createTestKeypairSigner({ signCalls: 0 });
const PAYER = TEST_SIGNER.address;

function create(ledger: Ledger, id: string) {
  return ledger.create({
    request_id: id,
    request_fingerprint: `fp-${id}`,
    resource_id: "brief",
    cap_atomic: 10_000n,
    now: NOW,
  });
}

function walkTo(ledger: Ledger, id: string, target: string) {
  const path = ["QUOTED", "RESERVED", "SIGNED", "SENT", "SETTLED"];
  for (const s of path) {
    const patch =
      s === "RESERVED"
        ? { reserved_atomic: "10000" }
        : s === "SETTLED"
          ? { spent_atomic: "10000", reserved_atomic: "0" }
          : {};
    ledger.transition(id, s as never, patch, NOW);
    if (s === target) return;
  }
}

// ---- cross-process locking ------------------------------------------------

test("two processes racing one ledger: the $0.01 total cap admits exactly one", async () => {
  const path = tmpLedgerPath();
  const child = fileURLToPath(new URL("./concurrency-child.js", import.meta.url));
  const run = () =>
    new Promise<{ outcome: string; errorCode: string | null; signCalls: number }>(
      (resolve, reject) => {
        execFile(process.execPath, [child, path], { timeout: 120_000 }, (err, stdout) => {
          if (err) reject(err);
          else resolve(JSON.parse(stdout.trim().split("\n").pop()!));
        });
      },
    );
  const [a, b] = await Promise.all([run(), run()]);
  const winner = [a, b].find((r) => r.outcome === "DATA_VALIDATED");
  const loser = [a, b].find((r) => r.outcome !== "DATA_VALIDATED");
  assert.ok(winner, "exactly one process must win the budget");
  assert.ok(loser, "the other process must not also succeed");
  // The loser's exact outcome depends on where it meets the winner:
  // before the winner reserves it is denied by the policy re-check inside
  // the reserve lock; while the winner is in flight, the identical
  // fingerprint makes it an inflight duplicate (SETTLEMENT_UNKNOWN, never
  // a second payment). Both are correct refusals — what matters is that
  // it never signs and never pays.
  assert.ok(
    loser.outcome === "DENIED" ||
      (loser.outcome === "SETTLEMENT_UNKNOWN" && loser.errorCode === "inflight_duplicate"),
    `unexpected loser outcome ${loser.outcome}/${loser.errorCode}`,
  );
  assert.equal(a.signCalls + b.signCalls, 1, "exactly one process may ever sign");
  const ledger = new Ledger(path, "mock");
  const snap = ledger.snapshot(new Date());
  assert.equal(snap.spentTotalAtomic, 10_000n);
  assert.equal(snap.reservedTotalAtomic, 0n);
});

test("a lock is never stolen by age: a stale foreign lock blocks until an operator removes it", () => {
  const path = tmpLedgerPath();
  // Simulate a crashed holder: a lock file last touched 10 minutes ago,
  // carrying another instance's owner token. Age alone must NOT free it
  // (final review round): the previous behavior stole such locks, which
  // breaks exclusion when the holder is merely paused.
  writeFileSync(`${path}.lock`, "999999:deadbeef-token crashed\n");
  const past = new Date(Date.now() - 10 * 60_000);
  utimesSync(`${path}.lock`, past, past);
  const ledger = new Ledger(path, "mock", { lockTimeoutMs: 300 });
  assert.throws(() => create(ledger, "blocked"), /could not acquire lock/);
  // The foreign lock is untouched: not stolen, not deleted, not replaced.
  assert.equal(readFileSync(`${path}.lock`, "utf8").includes("deadbeef-token"), true);
  // Operator recovery path: remove the orphaned lock by hand.
  unlinkSync(`${path}.lock`);
  const e = create(ledger, "after-manual-recovery");
  assert.equal(e.status, "CREATED");
});

// ---- crash recovery at every stage -----------------------------------------

test("crash recovery: RESERVED stays reserved (not unknown, not released)", () => {
  const path = tmpLedgerPath();
  const first = new Ledger(path, "mock");
  create(first, "r1");
  walkTo(first, "r1", "RESERVED");
  const recovered = new Ledger(path, "mock");
  assert.equal(recovered.get("r1")?.status, "RESERVED");
  assert.equal(recovered.snapshot(NOW).reservedTotalAtomic, 10_000n);
});

test("crash recovery: SIGNED becomes SETTLEMENT_UNKNOWN and stays reserved", () => {
  const path = tmpLedgerPath();
  const first = new Ledger(path, "mock");
  create(first, "r1");
  walkTo(first, "r1", "SIGNED");
  const recovered = new Ledger(path, "mock");
  assert.equal(recovered.get("r1")?.status, "SETTLEMENT_UNKNOWN");
  assert.equal(recovered.snapshot(NOW).reservedTotalAtomic, 10_000n);
});

test("crash recovery: SETTLED stays settled and spent", () => {
  const path = tmpLedgerPath();
  const first = new Ledger(path, "mock");
  create(first, "r1");
  walkTo(first, "r1", "SETTLED");
  const recovered = new Ledger(path, "mock");
  assert.equal(recovered.get("r1")?.status, "SETTLED");
  assert.equal(recovered.snapshot(NOW).spentTotalAtomic, 10_000n);
  assert.equal(recovered.snapshot(NOW).reservedTotalAtomic, 0n);
});

// ---- fail-closed corruption -------------------------------------------------

test("mid-file corruption fails closed instead of silently skipping", () => {
  const path = tmpLedgerPath();
  const ledger = new Ledger(path, "mock");
  create(ledger, "a");
  ledger.transition("a", "QUOTED", {}, NOW);
  create(ledger, "b");
  const lines = readFileSync(path, "utf8").split("\n");
  lines[1] = "{not json";
  writeFileSync(path, lines.join("\n"));
  assert.throws(() => new Ledger(path, "mock"), /fail-closed/);
});

test("a torn final line (crash mid-append) also fails closed", () => {
  const path = tmpLedgerPath();
  const ledger = new Ledger(path, "mock");
  create(ledger, "r1");
  appendFileSync(path, '{"request_id":"r2","sta');
  // Never silently skipped, never auto-truncated: an operator repairs it.
  assert.throws(() => new Ledger(path, "mock"), /fail-closed/);
});

test("an illegal transition recorded in the file fails closed on load", () => {
  const path = tmpLedgerPath();
  const ledger = new Ledger(path, "mock");
  create(ledger, "r1");
  walkTo(ledger, "r1", "SETTLED");
  const settled = ledger.get("r1")!;
  appendFileSync(path, JSON.stringify({ ...settled, status: "RESERVED" }) + "\n");
  assert.throws(() => new Ledger(path, "mock"), /illegal transition/);
});

// ---- transition legality + identity consistency ------------------------------

test("illegal transitions are rejected at append time", () => {
  const ledger = new Ledger(tmpLedgerPath(), "mock");
  create(ledger, "r1");
  assert.throws(() => ledger.transition("r1", "RESERVED", {}, NOW), /illegal transition/);
  assert.throws(() => ledger.transition("r1", "SETTLED", {}, NOW), /illegal transition/);
  ledger.transition("r1", "QUOTED", {}, NOW);
  ledger.transition("r1", "RESERVED", { reserved_atomic: "10000" }, NOW);
  assert.throws(() => ledger.transition("r1", "QUOTED", {}, NOW), /illegal transition/);
});

test("attempt_id is recorded and identity fields cannot be rewritten", () => {
  const ledger = new Ledger(tmpLedgerPath(), "mock");
  const e = create(ledger, "r1");
  assert.equal(e.attempt_id, "r1");
  assert.throws(
    () => ledger.transition("r1", "QUOTED", { request_fingerprint: "fp-other" }, NOW),
    /request_fingerprint/,
  );
  assert.throws(
    () => ledger.transition("r1", "QUOTED", { attempt_id: "att-2" }, NOW),
    /attempt_id/,
  );
});

test("same request_id with a different fingerprint is refused explicitly", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  const a = await stack.engine.executePaidCall("brief", {}, { requestId: "shared-id" });
  assert.equal(a.outcome, "DATA_VALIDATED");
  const b = await stack.engine.executePaidCall(
    "chain-activity",
    { chain: "solana-network" },
    { requestId: "shared-id" },
  );
  assert.equal(b.outcome, "DENIED");
  assert.equal(b.errorCode, "fingerprint_mismatch");
  assert.equal(stack.paidAttempts(), 1);
  assert.equal(stack.signerStats.signCalls, 1);
});

// ---- post-sign wire re-verification ------------------------------------------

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

async function signedWireB64(): Promise<string> {
  const tx = await buildPaymentTransaction(TEST_SIGNER);
  const signable = TEST_SIGNER as unknown as {
    signTransactions(txs: readonly Transaction[]): Promise<readonly Transaction[]>;
  };
  const [signed] = await signable.signTransactions([tx]);
  return getBase64EncodedWireTransaction(signed as never);
}

test("post-sign wire verification accepts the exact signed transaction", async () => {
  const v = verifySignedWireTransaction(await signedWireB64(), await expected());
  assert.equal(v.ok, true, v.ok ? "" : v.reason);
});

test("post-sign wire verification catches a swapped amount", async () => {
  const v = verifySignedWireTransaction(
    await signedWireB64(),
    await expected({ amountAtomic: 9_999n }),
  );
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.code, "wrong_amount");
});

test("post-sign wire verification catches a swapped recipient", async () => {
  const other = "J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf";
  const v = verifySignedWireTransaction(
    await signedWireB64(),
    await expected({
      payTo: other,
      payToAta: await deriveAta(other, USDC_MINT, TOKEN_PROGRAM),
    }),
  );
  assert.equal(v.ok, false);
});

test("post-sign wire verification rejects garbage input", async () => {
  const exp = await expected();
  assert.equal(verifySignedWireTransaction("%%%", exp).ok, false);
  assert.equal(verifySignedWireTransaction("", exp).ok, false);
});

test("the mock stack re-verifies the wire transaction on the happy path", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  const r = await stack.engine.executePaidCall("brief");
  assert.equal(r.outcome, "DATA_VALIDATED");
  assert.equal(stack.guardStats.reverified, 1);
});
