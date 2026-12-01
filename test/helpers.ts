import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function tmpLedgerPath(): string {
  return join(mkdtempSync(join(tmpdir(), "biq-test-")), "ledger.jsonl");
}
