import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { Ledger } from "../src/ledger.js";
import { tmpLedgerPath } from "./helpers.js";

const NOW = new Date();

function create(ledger: Ledger, id: string) {
  return ledger.create({
    request_id: id,
    request_fingerprint: `fp-${id}`,
    resource_id: "brief",
    cap_atomic: 10_000n,
    now: NOW,
  });
}

test("snapshot sums spent and reserved by status", () => {
  const ledger = new Ledger(tmpLedgerPath(), "mock");
  create(ledger, "a");
  ledger.transition("a", "QUOTED", {}, NOW);
  ledger.transition("a", "RESERVED", { reserved_atomic: "10000" }, NOW);
  create(ledger, "b");
  ledger.transition("b", "QUOTED", {}, NOW);
  ledger.transition("b", "RESERVED", { reserved_atomic: "10000" }, NOW);
  ledger.transition("b", "SIGNED", {}, NOW);
  ledger.transition("b", "SENT", {}, NOW);
  ledger.transition("b", "SETTLED", { spent_atomic: "10000", reserved_atomic: "0" }, NOW);
  ledger.transition("b", "DATA_VALIDATED", {}, NOW);
  create(ledger, "c");
  ledger.transition("c", "DENIED", { error_code: "x" }, NOW);
  const snap = ledger.snapshot(NOW);
  assert.equal(snap.reservedTotalAtomic, 10_000n);
  assert.equal(snap.spentTotalAtomic, 10_000n);
  assert.equal(snap.spentTodayAtomic, 10_000n);
});

test("duplicate request_id cannot be created twice", () => {
  const ledger = new Ledger(tmpLedgerPath(), "mock");
  create(ledger, "dup");
  assert.throws(() => create(ledger, "dup"), /duplicate request_id/);
});

test("crash recovery: SENT becomes SETTLEMENT_UNKNOWN and stays reserved", () => {
  const path = tmpLedgerPath();
  const first = new Ledger(path, "mock");
  create(first, "r1");
  first.transition("r1", "QUOTED", {}, NOW);
  first.transition("r1", "RESERVED", { reserved_atomic: "10000" }, NOW);
  first.transition("r1", "SIGNED", {}, NOW);
  first.transition("r1", "SENT", {}, NOW);
  const recovered = new Ledger(path, "mock");
  const e = recovered.get("r1");
  assert.equal(e?.status, "SETTLEMENT_UNKNOWN");
  assert.equal(recovered.snapshot(NOW).reservedTotalAtomic, 10_000n); // never auto-released
});

test("terminal failure releases the reservation", () => {
  const ledger = new Ledger(tmpLedgerPath(), "mock");
  create(ledger, "r1");
  ledger.transition("r1", "QUOTED", {}, NOW);
  ledger.transition("r1", "RESERVED", { reserved_atomic: "10000" }, NOW);
  ledger.transition("r1", "FAILED_BEFORE_SEND", { reserved_atomic: "0", error_code: "boom" }, NOW);
  assert.equal(ledger.snapshot(NOW).reservedTotalAtomic, 0n);
});

test("ledger file stores no secret-shaped material", () => {
  const path = tmpLedgerPath();
  const ledger = new Ledger(path, "mock");
  create(ledger, "r1");
  ledger.transition("r1", "QUOTED", {}, NOW);
  ledger.transition("r1", "RESERVED", { reserved_atomic: "10000" }, NOW);
  ledger.transition("r1", "SIGNED", {}, NOW);
  ledger.transition("r1", "SENT", {}, NOW);
  ledger.transition("r1", "SETTLED", { spent_atomic: "10000", reserved_atomic: "0", tx_signature: "mocktx" }, NOW);
  ledger.transition("r1", "DATA_VALIDATED", {}, NOW);
  const raw = readFileSync(path, "utf8");
  assert.ok(!/private|secret|seed|authorization|signature-header/i.test(raw.replace(/tx_signature/g, "")));
});

test("namespaces are isolated in a shared file", () => {
  const path = tmpLedgerPath();
  const live = new Ledger(path, "live");
  create(live, "live-1");
  const mock = new Ledger(path, "mock");
  assert.equal(mock.get("live-1"), undefined);
  assert.equal(mock.all().length, 0);
});
