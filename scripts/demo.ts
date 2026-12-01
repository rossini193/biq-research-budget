/**
 * Zero-payment demo: runs the full plugin + payment flow against the
 * in-process mock API with a worthless built-in test key. No network, no real wallet, no real
 * money — mock settlements live in the `mock` ledger namespace and are
 * labeled as such everywhere.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { executeAction } from "solana-agent-kit";
import { createBiqPlugin } from "../src/plugin.js";
import { renderResearchCardMarkdown, runResearch } from "../src/research.js";
import { createMockStack, createSakAgent } from "../src/stack.js";

const dir = mkdtempSync(join(tmpdir(), "biq-demo-"));
const stack = createMockStack({ ledgerPath: join(dir, "ledger.jsonl") });
const plugin = createBiqPlugin(stack.engine);

// A throwaway in-process keypair, never persisted: SAK needs a wallet
// object to construct the agent; the demo's payments use the mock signer.
const throwaway = Keypair.generate();
const agent = createSakAgent(
  throwaway.secretKey,
  "https://api.mainnet-beta.solana.com",
  plugin,
);

console.log("== BIQ Research Budget — mock demo (no real payment) ==\n");
console.log("Registered SAK actions:", agent.actions.map((a) => a.name).join(", "));

const briefAction = agent.actions.find((a) => a.name === "biq_brief")!;
console.log("\n-- biq_brief without confirm (quote only) --");
console.log(JSON.stringify(await executeAction(briefAction, agent as any, {}), null, 2));

console.log("\n-- biq_brief with confirm=true (mock payment) --");
const paid = await executeAction(briefAction, agent as any, { confirm: true });
console.log(JSON.stringify(paid, null, 2));

console.log("\n-- event-risk purchase attempt (must be denied by policy, signer untouched) --");
const before = stack.signerStats.signCalls;
const denied = await stack.engine.executePaidCall("event-risk", { days: 7 });
console.log(
  JSON.stringify(
    {
      outcome: denied.outcome,
      errorCode: denied.errorCode,
      signerCallsDelta: stack.signerStats.signCalls - before,
    },
    null,
    2,
  ),
);

console.log("\n-- research card: BTC, 48h, budget $0.01 (mock brief, fresh ledger) --");
console.log("(a fresh mock stack: the demo above already spent this ledger's single $0.01 authorization)");
const stack2 = createMockStack({ ledgerPath: join(dir, "ledger-research.jsonl") });
const card = await runResearch(stack2.engine, {
  asset: "BTC",
  chain: "solana-network",
  horizonHours: 48,
  budgetAtomic: 10_000n,
});
console.log(renderResearchCardMarkdown(card));

console.log("-- guard/signer stats --");
console.log(
  JSON.stringify(
    {
      guard: stack.guardStats,
      innerSignerCalls: stack.signerStats.signCalls,
      paidAttemptsSeenByMockApi: stack.paidAttempts(),
      ledgerEntries: stack.ledger.all().map((e) => `${e.resource_id}:${e.status}:${e.spent_atomic}`),
    },
    null,
    2,
  ),
);
console.log("\nDemo complete. All settlements above are MOCK (worthless test key, in-process API).");
