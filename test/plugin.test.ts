import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { executeAction } from "solana-agent-kit";
import { createBiqPlugin } from "../src/plugin.js";
import { createMockStack, createSakAgent } from "../src/stack.js";
import { tmpLedgerPath } from "./helpers.js";

function setup() {
  const stack = createMockStack({ ledgerPath: tmpLedgerPath() });
  const plugin = createBiqPlugin(stack.engine);
  const agent = createSakAgent(
    Keypair.generate().secretKey,
    "https://api.mainnet-beta.solana.com",
    plugin,
  );
  const action = (name: string) => {
    const a = agent.actions.find((x) => x.name === name);
    assert.ok(a, `action ${name} registered`);
    return a!;
  };
  return { stack, agent, action };
}

test("plugin registers the three BIQ actions on a real SolanaAgentKit", () => {
  const { agent } = setup();
  const names = agent.actions.map((a) => a.name);
  for (const n of ["biq_brief", "biq_event_risk", "biq_chain_activity"]) {
    assert.ok(names.includes(n), `missing ${n}`);
  }
});

test("biq_brief without confirm only quotes (signer untouched)", async () => {
  const { stack, agent, action } = setup();
  const out: any = await executeAction(action("biq_brief"), agent as any, {});
  assert.equal(out.action, "quote_only");
  assert.equal(out.quotedAmountAtomic, "10000");
  assert.equal(stack.signerStats.signCalls, 0);
});

test("biq_brief with confirm pays the mock brief exactly once", async () => {
  const { stack, agent, action } = setup();
  const out: any = await executeAction(action("biq_brief"), agent as any, { confirm: true });
  assert.equal(out.action, "paid");
  assert.equal(out.outcome, "DATA_VALIDATED");
  assert.equal(stack.signerStats.signCalls, 1);
});

test("biq_event_risk confirm attempt is denied by policy (signer untouched)", async () => {
  const { stack, agent, action } = setup();
  const out: any = await executeAction(action("biq_event_risk"), agent as any, { days: 7, confirm: true });
  assert.equal(out.outcome, "DENIED");
  assert.equal(out.errorCode, "resource_locked");
  assert.equal(stack.signerStats.signCalls, 0);
});

test("biq_chain_activity returns quote + labeled sample", async () => {
  const { stack, agent, action } = setup();
  const out: any = await executeAction(action("biq_chain_activity"), agent as any, { chain: "solana-network" });
  assert.equal(out.action, "quote_only");
  assert.equal(out.quotedAmountAtomic, "30000");
  assert.ok(out.sample);
  assert.match(out.sampleNote, /sample/i);
  assert.equal(stack.signerStats.signCalls, 0);
});

test("action schemas reject non-whitelisted input fields (handler never runs)", async () => {
  const { stack, agent, action } = setup();
  // SAK's executeAction converts zod failures into a VALIDATION_ERROR
  // result instead of throwing; the handler — and therefore the signer —
  // is never reached.
  const r1: any = await executeAction(action("biq_brief"), agent as any, { confirm: true, url: "https://evil.example" } as any);
  assert.equal(r1.status, "error");
  assert.equal(r1.code, "VALIDATION_ERROR");
  const r2: any = await executeAction(action("biq_chain_activity"), agent as any, { chain: "not-a-chain" } as any);
  assert.equal(r2.status, "error");
  assert.equal(r2.code, "VALIDATION_ERROR");
  assert.equal(stack.signerStats.signCalls, 0);
  assert.equal(stack.paidAttempts(), 0);
});

test("plugin methods expose catalog prices", () => {
  const { agent } = setup();
  const prices = (agent as any).methods.biqCatalogPrices();
  assert.equal(prices.length, 3);
  assert.equal(prices.find((p: any) => p.id === "brief").priceAtomic, "10000");
});
