/**
 * Child-process helper for the two-process ledger race test in
 * review2.test.ts. Runs one mock paid call against a shared ledger path
 * and prints the outcome as one JSON line on stdout. Zero real money:
 * mock transport + fake signer only.
 */
import { createMockStack } from "../src/stack.js";

const ledgerPath = process.argv[2];
if (!ledgerPath) throw new Error("usage: concurrency-child <ledgerPath>");
const stack = createMockStack({ ledgerPath });
const r = await stack.engine.executePaidCall("brief");
console.log(
  JSON.stringify({
    outcome: r.outcome,
    errorCode: r.errorCode ?? null,
    signCalls: stack.signerStats.signCalls,
  }),
);
