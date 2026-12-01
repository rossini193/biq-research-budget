/**
 * Generate the example research card under examples/ using the mock
 * stack (vendor sample data, clearly labeled). Deterministic output:
 * the mock settlement signature is a hash of the request, and the card
 * content comes from the catalog's published sample.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderResearchCardMarkdown, runResearch } from "../src/research.js";
import { createMockStack } from "../src/stack.js";

const dir = mkdtempSync(join(tmpdir(), "biq-example-"));
const stack = createMockStack({ ledgerPath: join(dir, "ledger.jsonl") });
const card = await runResearch(
  stack.engine,
  { asset: "BTC", chain: "solana-network", horizonHours: 48, budgetAtomic: 10_000n },
  { requestId: "example-card-0001" },
);
mkdirSync("examples", { recursive: true });
writeFileSync("examples/research-card.json", JSON.stringify(card, null, 2) + "\n");
writeFileSync(
  "examples/research-card.md",
  "<!-- Example generated with the zero-payment mock stack: data is the vendor's published catalog sample, the settlement is a mock. See docs/EVIDENCE.md for the real $0.01 payment. -->\n\n" +
    renderResearchCardMarkdown(card),
);
console.log("wrote examples/research-card.{md,json} — decision:", card.decision);
