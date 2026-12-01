import assert from "node:assert/strict";
import { test } from "node:test";
import { renderResearchCardMarkdown, runResearch } from "../src/research.js";
import { createMockStack } from "../src/stack.js";
import { tmpLedgerPath } from "./helpers.js";

test("budget below the brief price: no purchase, no invented data", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  const card = await runResearch(stack.engine, {
    asset: "BTC",
    chain: "solana-network",
    horizonHours: 48,
    budgetAtomic: 5_000n,
  });
  assert.equal(card.decision, "BUDGET_INSUFFICIENT");
  assert.equal(card.receipt, null);
  assert.equal(card.observedFacts.length, 0);
  assert.equal(stack.signerStats.signCalls, 0);
  assert.equal(stack.paidAttempts(), 0);
});

test("budget exactly $0.01: buys the brief, prices the gaps, buys nothing else", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  const card = await runResearch(stack.engine, {
    asset: "BTC",
    chain: "solana-network",
    horizonHours: 48,
    budgetAtomic: 10_000n,
  });
  assert.equal(card.spentAtomic, "10000");
  assert.equal(card.remainingAtomic, "0");
  assert.ok(card.receipt?.txSignature?.startsWith("mock"));
  assert.ok(card.observedFacts.some((f) => f.includes("BTC price")));
  assert.equal(card.decision, "NEEDS_MORE_BUDGET"); // chain-activity gap costs $0.03 > $0 remaining
  const gap = card.needsVerification.find((g) => g.resourceId === "chain-activity");
  assert.ok(gap);
  assert.equal(gap.priceAtomic, "30000");
  assert.equal(stack.signerStats.signCalls, 1); // exactly the brief
  assert.equal(stack.paidAttempts(), 1);
});

test("horizon beyond 48h adds the event-risk gap at its exact price", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  const card = await runResearch(stack.engine, {
    asset: "BTC",
    chain: "solana-network",
    horizonHours: 120,
    budgetAtomic: 100_000n, // stated budget is generous; the engine cap still only allows the brief
  });
  const gap = card.needsVerification.find((g) => g.resourceId === "event-risk");
  assert.ok(gap);
  assert.equal(gap.priceAtomic, "50000");
  assert.match(gap.reason, /48h/);
});

test("markdown rendering is deterministic and complete", async () => {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  const card = await runResearch(stack.engine, {
    asset: "BTC",
    chain: "solana-network",
    horizonHours: 48,
    budgetAtomic: 10_000n,
  });
  const md = renderResearchCardMarkdown(card);
  assert.match(md, /# Research card — BTC \/ next 48h/);
  assert.match(md, /## Observed facts/);
  assert.match(md, /## Needs verification/);
  assert.match(md, /Payment receipt/);
});
