/**
 * Live quote: fetches the real 402 challenges for the three resources and
 * reports the quotes plus the policy verdict. Signs nothing, pays nothing,
 * needs no wallet.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultFetch } from "../src/catalog.js";
import { Ledger } from "../src/ledger.js";
import { PaymentEngine } from "../src/payment.js";
import { DEFAULT_BUDGET, formatUsdc } from "../src/policy.js";

const dir = mkdtempSync(join(tmpdir(), "biq-quote-"));
const engine = new PaymentEngine({
  fetchFn: defaultFetch,
  ledger: new Ledger(join(dir, "ledger.jsonl"), "live"),
  budget: DEFAULT_BUDGET,
  payloadFactory: {
    async createPayload() {
      throw new Error("quote script never creates payloads");
    },
  },
});

for (const [id, params] of [
  ["brief", {}],
  ["event-risk", { days: 7, minImportance: 2 }],
  ["chain-activity", { chain: "solana-network" }],
] as const) {
  const q = await engine.quoteOnly(id, params);
  console.log(
    JSON.stringify(
      {
        resource: id,
        url: q.url,
        quote: q.quote
          ? {
              amountAtomic: q.quote.amount,
              amountUsdc: formatUsdc(BigInt(q.quote.amount)),
              network: q.quote.network,
              asset: q.quote.asset,
              payTo: q.quote.payTo,
              feePayer: q.quote.feePayer,
            }
          : null,
        signableUnderDefaultPolicy: q.policyOk,
        policyCode: q.policyCode ?? null,
        policyReason: q.policyReason ?? null,
        error: q.errorMessage ?? null,
      },
      null,
      2,
    ),
  );
}
console.log("\nQuote only — nothing was signed or paid.");
