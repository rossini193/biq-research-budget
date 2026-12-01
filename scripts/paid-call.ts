/**
 * The one real paid call. Deliberately hard to fire by accident:
 *
 *   npm run paid-call -- --wallet <file> --confirm [--max-usdc 0.01]
 *
 * - resource is locked to `brief` in this build;
 * - --max-usdc may not exceed 0.01 (the shipped authorization);
 * - without --confirm it prints the live quote and exits without signing;
 * - the engine's policy + transaction guard still apply on top.
 *
 * Exit codes: 0 data validated · 2 denied · 3 settlement unknown ·
 * 4 failed before send · 5 paid but data invalid · 64 usage error.
 */
import { resolve } from "node:path";
import { rpcUrlFromEnv } from "../src/chain.js";
import { formatUsdc } from "../src/policy.js";
import { createLiveStack } from "../src/stack.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const has = (name: string) => process.argv.includes(`--${name}`);

const walletFile = arg("wallet") ?? process.env.BIQ_WALLET_FILE;
const resource = arg("resource") ?? "brief";
const maxUsdc = arg("max-usdc") ?? "0.01";
const ledgerPath = arg("ledger") ?? resolve(process.cwd(), "data/ledger.jsonl");

if (resource !== "brief") {
  console.error(`paid-call: resource is locked to "brief" in this build (got "${resource}")`);
  process.exit(64);
}
{
  const parsed = Number(maxUsdc);
  const atomic = Math.round(parsed * 1_000_000);
  if (!Number.isFinite(parsed) || atomic <= 0 || atomic > 10_000) {
    console.error(`paid-call: --max-usdc must be a positive amount ≤ 0.01 in this build (got "${maxUsdc}")`);
    process.exit(64);
  }
}
if (!walletFile) {
  console.error("paid-call: --wallet <file> (or BIQ_WALLET_FILE) is required");
  process.exit(64);
}

const rpcUrl = rpcUrlFromEnv();
const stack = await createLiveStack({ walletFile, rpcUrl, ledgerPath });
console.log(`payer: ${stack.payerAddress}`);
console.log(`ledger: ${ledgerPath}`);

if (!has("confirm")) {
  const q = await stack.engine.quoteOnly("brief");
  console.log(JSON.stringify({ mode: "dry-run (no --confirm)", quote: q.quote, signable: q.policyOk, policyReason: q.policyReason ?? null }, null, 2));
  console.log("Nothing was signed or paid. Re-run with --confirm to pay $0.01.");
  process.exit(0);
}

const result = await stack.engine.executePaidCall("brief");
console.log(
  JSON.stringify(
    {
      outcome: result.outcome,
      requestId: result.requestId,
      resource: result.resourceId,
      amountUsdc: result.amountAtomic ? formatUsdc(result.amountAtomic) : null,
      txSignature: result.txSignature ?? null,
      solscan: result.txSignature ? `https://solscan.io/tx/${result.txSignature}` : null,
      responseHash: result.responseHash ?? null,
      errorCode: result.errorCode ?? null,
      errorMessage: result.errorMessage ?? null,
      guard: stack.guardStats,
    },
    null,
    2,
  ),
);
if (result.data) {
  console.log("\n-- brief data --");
  console.log(JSON.stringify(result.data, null, 2));
}
process.exit(
  result.outcome === "DATA_VALIDATED"
    ? 0
    : result.outcome === "DENIED"
      ? 2
      : result.outcome === "SETTLEMENT_UNKNOWN"
        ? 3
        : result.outcome === "PAID_DATA_ERROR"
          ? 5
          : 4,
);
