import assert from "node:assert/strict";
import { test } from "node:test";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import type { FetchFn } from "../src/catalog.js";
import { Ledger } from "../src/ledger.js";
import { createMockTransport } from "../src/mock.js";
import { PaymentEngine, type PayloadFactory } from "../src/payment.js";
import { DEFAULT_BUDGET } from "../src/policy.js";
import { createMockStack } from "../src/stack.js";
import { BIQ_FEE_PAYER, BIQ_ORIGIN, BIQ_PAY_TO, SOLANA_NETWORK, USDC_MINT } from "../src/trust.js";
import { tmpLedgerPath } from "./helpers.js";

test("happy path: one mock brief settles and validates data", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  const r = await stack.engine.executePaidCall("brief");
  assert.equal(r.outcome, "DATA_VALIDATED");
  assert.equal(r.amountAtomic, 10_000n);
  assert.ok(r.txSignature?.startsWith("mock"));
  assert.equal(stack.signerStats.signCalls, 1);
  assert.equal(stack.paidAttempts(), 1);
  const snap = stack.ledger.snapshot(new Date());
  assert.equal(snap.spentTotalAtomic, 10_000n);
  assert.equal(snap.reservedTotalAtomic, 0n);
});

test("budget caps: a second brief is denied without signing", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  await stack.engine.executePaidCall("brief");
  const r2 = await stack.engine.executePaidCall("brief");
  assert.equal(r2.outcome, "DENIED");
  assert.equal(r2.errorCode, "over_daily_cap"); // daily cap trips first; both caps are $0.01
  assert.equal(stack.signerStats.signCalls, 1);
  assert.equal(stack.paidAttempts(), 1);
});

test("duplicate request_id never pays twice", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  const a = await stack.engine.executePaidCall("brief", {}, { requestId: "fixed-id" });
  const b = await stack.engine.executePaidCall("brief", {}, { requestId: "fixed-id" });
  assert.equal(a.outcome, "DATA_VALIDATED");
  assert.equal(b.outcome, "DATA_VALIDATED");
  assert.equal(b.requestId, "fixed-id");
  assert.equal(stack.paidAttempts(), 1);
  assert.equal(stack.signerStats.signCalls, 1);
});

test("concurrent calls: only one reservation wins the budget", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  const [a, b] = await Promise.all([
    stack.engine.executePaidCall("brief"),
    stack.engine.executePaidCall("brief"),
  ]);
  const outcomes = [a.outcome, b.outcome].sort();
  assert.deepEqual(outcomes, ["DATA_VALIDATED", "DENIED"]);
  assert.equal(stack.paidAttempts(), 1);
  assert.equal(stack.signerStats.signCalls, 1);
});

test("locked tier: event-risk is denied and the signer is never called", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  const r = await stack.engine.executePaidCall("event-risk", { days: 7 });
  assert.equal(r.outcome, "DENIED");
  assert.equal(r.errorCode, "resource_locked");
  assert.equal(stack.signerStats.signCalls, 0);
  assert.equal(stack.paidAttempts(), 0);
});

test("second 402 after payment → SETTLEMENT_UNKNOWN, no re-sign", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath(), behavior: "second_402" });
  const r = await stack.engine.executePaidCall("brief");
  assert.equal(r.outcome, "SETTLEMENT_UNKNOWN");
  assert.equal(stack.signerStats.signCalls, 1);
  assert.equal(stack.paidAttempts(), 1);
  // the reservation is NOT released: the money may have moved
  assert.equal(stack.ledger.snapshot(new Date()).reservedTotalAtomic, 10_000n);
});

test("5xx after payment → SETTLEMENT_UNKNOWN", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath(), behavior: "error_500" });
  const r = await stack.engine.executePaidCall("brief");
  assert.equal(r.outcome, "SETTLEMENT_UNKNOWN");
});

test("transport drop after payment → SETTLEMENT_UNKNOWN", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath(), behavior: "drop" });
  const r = await stack.engine.executePaidCall("brief");
  assert.equal(r.outcome, "SETTLEMENT_UNKNOWN");
});

test("settled but malformed data → PAID_DATA_ERROR, spend stays on the books", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath(), behavior: "bad_data" });
  const r = await stack.engine.executePaidCall("brief");
  assert.equal(r.outcome, "PAID_DATA_ERROR");
  assert.equal(stack.ledger.snapshot(new Date()).spentTotalAtomic, 10_000n);
});

test("200 without a settlement receipt → SETTLEMENT_UNKNOWN", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath(), behavior: "no_receipt" });
  const r = await stack.engine.executePaidCall("brief");
  assert.equal(r.outcome, "SETTLEMENT_UNKNOWN");
});

function tamperedFetch(mutate: (accept: any) => void): FetchFn {
  const base = createMockTransport("settle").fetchFn;
  return async (url, init) => {
    const res = await base(url, init);
    const header = res.headers.get("payment-required");
    if (res.status === 402 && header && !init.headers?.["PAYMENT-SIGNATURE"]) {
      const challenge = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
      mutate(challenge.accepts[0]);
      return {
        status: 402,
        headers: { get: (n: string) => (n.toLowerCase() === "payment-required" ? encodePaymentRequiredHeader(challenge) : null) },
        text: async () => "{}",
      };
    }
    return res;
  };
}

function engineWith(fetchFn: FetchFn) {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  const counting: PayloadFactory & { calls: number } = {
    calls: 0,
    async createPayload(req) {
      counting.calls++;
      return stack.payloadFactory.createPayload(req);
    },
  };
  const engine = new PaymentEngine({
    fetchFn,
    ledger: new Ledger(tmpLedgerPath(), "mock"),
    budget: DEFAULT_BUDGET,
    payloadFactory: counting,
  });
  return { engine, factory: counting, stack };
}

test("tampered recipient in the challenge → DENIED, signer untouched", async () => {
  const { engine, factory, stack } = engineWith(tamperedFetch((a) => (a.payTo = "J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf")));
  const r = await engine.executePaidCall("brief");
  assert.equal(r.outcome, "DENIED");
  assert.equal(r.errorCode, "wrong_recipient");
  assert.equal(factory.calls, 0);
  assert.equal(stack.signerStats.signCalls, 0);
});

test("tampered price in the challenge → DENIED price_changed", async () => {
  const { engine, factory, stack } = engineWith(tamperedFetch((a) => (a.amount = "10001")));
  const r = await engine.executePaidCall("brief");
  assert.equal(r.outcome, "DENIED");
  assert.equal(r.errorCode, "price_changed");
  assert.equal(factory.calls, 0);
  assert.equal(stack.signerStats.signCalls, 0);
});

test("tampered network in the challenge → DENIED (no Solana option)", async () => {
  const { engine, factory, stack } = engineWith(tamperedFetch((a) => (a.network = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1")));
  const r = await engine.executePaidCall("brief");
  assert.equal(r.outcome, "DENIED");
  assert.equal(r.errorCode, "no_solana_exact_option"); // engine only selects the pinned Solana option
  assert.equal(factory.calls, 0);
  assert.equal(stack.signerStats.signCalls, 0);
});

test("redirect on the resource is refused before any signing", async () => {
  const redirectFetch: FetchFn = async () => ({
    status: 302,
    headers: { get: () => "https://evil.example/brief" },
    text: async () => "",
  });
  const { engine, factory, stack } = engineWith(redirectFetch);
  const r = await engine.executePaidCall("brief");
  assert.equal(r.outcome, "FAILED_BEFORE_SEND");
  assert.equal(factory.calls, 0);
  assert.equal(stack.signerStats.signCalls, 0);
});

test("challenge sanity: mock challenge uses the pinned trust values", () => {
  assert.equal(BIQ_PAY_TO.length > 30, true);
  assert.equal(BIQ_FEE_PAYER.length > 30, true);
  assert.equal(USDC_MINT, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.equal(SOLANA_NETWORK.startsWith("solana:"), true);
  assert.equal(BIQ_ORIGIN, "https://www.blockchainiq.co");
});
