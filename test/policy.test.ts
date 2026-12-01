import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseAtomicAmount,
  validateQuote,
  DEFAULT_BUDGET,
  type BudgetSnapshot,
  type PaymentQuote,
} from "../src/policy.js";
import { BIQ_FEE_PAYER, BIQ_PAY_TO, SOLANA_NETWORK, USDC_MINT } from "../src/trust.js";

const EMPTY: BudgetSnapshot = {
  spentTodayAtomic: 0n,
  reservedTodayAtomic: 0n,
  spentTotalAtomic: 0n,
  reservedTotalAtomic: 0n,
};

function quote(overrides: Partial<PaymentQuote> = {}): PaymentQuote {
  return {
    scheme: "exact",
    network: SOLANA_NETWORK,
    asset: USDC_MINT,
    payTo: BIQ_PAY_TO,
    feePayer: BIQ_FEE_PAYER,
    amount: "10000",
    maxTimeoutSeconds: 300,
    ...overrides,
  };
}

const check = (q: PaymentQuote, budget = DEFAULT_BUDGET, snap = EMPTY, resourceId = "brief") =>
  validateQuote(resourceId, q, budget, snap);

test("parseAtomicAmount accepts canonical integers only", () => {
  assert.equal(parseAtomicAmount("10000"), 10000n);
  assert.equal(parseAtomicAmount("0"), 0n);
  for (const bad of ["", " ", " 100", "100 ", "1.5", "-1", "+1", "1e4", "0x10", "10_000", "010000", "١٠٠"]) {
    assert.equal(parseAtomicAmount(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
  assert.equal(parseAtomicAmount("9".repeat(40)), null); // beyond safe integer
  assert.equal(parseAtomicAmount(10000), null); // non-string
});

test("valid brief quote passes", () => {
  assert.equal(check(quote()).ok, true);
});

test("price change is rejected (no silent repricing)", () => {
  const v = check(quote({ amount: "10001" }));
  assert.equal(v.ok === false && v.code, "price_changed");
});

test("wrong network is rejected", () => {
  const v = check(quote({ network: "base" }));
  assert.equal(v.ok === false && v.code, "wrong_network");
});

test("fake mint is rejected", () => {
  const v = check(quote({ asset: "J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf" }));
  assert.equal(v.ok === false && v.code, "wrong_asset");
});

test("stranger recipient is rejected", () => {
  const v = check(quote({ payTo: "J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf" }));
  assert.equal(v.ok === false && v.code, "wrong_recipient");
});

test("wrong fee payer is rejected", () => {
  const v = check(quote({ feePayer: "J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf" }));
  assert.equal(v.ok === false && v.code, "wrong_fee_payer");
});

test("non-exact scheme is rejected", () => {
  const v = check(quote({ scheme: "upto" }));
  assert.equal(v.ok === false && v.code, "unsupported_scheme");
});

test("locked resources are rejected under the default budget", () => {
  const v = check(quote({ amount: "50000" }), DEFAULT_BUDGET, EMPTY, "event-risk");
  assert.equal(v.ok === false && v.code, "resource_locked");
});

test("unknown resource is rejected", () => {
  const v = check(quote(), DEFAULT_BUDGET, EMPTY, "nope");
  assert.equal(v.ok === false && v.code, "unknown_resource");
});

test("per-call cap is enforced independently of the pinned price", () => {
  const budget = { ...DEFAULT_BUDGET, perCallCapAtomic: 5_000n };
  const v = check(quote(), budget);
  assert.equal(v.ok === false && v.code, "over_per_call_cap");
});

test("daily cap counts spent + reserved", () => {
  const snap: BudgetSnapshot = { spentTodayAtomic: 6_000n, reservedTodayAtomic: 4_000n, spentTotalAtomic: 6_000n, reservedTotalAtomic: 4_000n };
  const v = check(quote(), DEFAULT_BUDGET, snap);
  assert.equal(v.ok === false && v.code, "over_daily_cap");
});

test("total cap blocks a second purchase", () => {
  const snap: BudgetSnapshot = { spentTodayAtomic: 0n, reservedTodayAtomic: 0n, spentTotalAtomic: 10_000n, reservedTotalAtomic: 0n }; // spent on an earlier day
  const v = check(quote(), DEFAULT_BUDGET, snap);
  assert.equal(v.ok === false && v.code, "over_total_cap");
});

test("absurd timeout is rejected", () => {
  const v = check(quote({ maxTimeoutSeconds: 999_999 }));
  assert.equal(v.ok === false && v.code, "bad_timeout");
});

test("malformed amount is rejected", () => {
  const v = check(quote({ amount: "10.00" }));
  assert.equal(v.ok === false && v.code, "bad_amount");
});
