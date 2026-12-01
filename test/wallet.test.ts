import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { loadKeypairSigner } from "../src/stack.js";

test("wallet file (JSON byte array) loads into a signer with the right address", async () => {
  const kp = Keypair.generate();
  const dir = mkdtempSync(join(tmpdir(), "biq-wallet-"));
  const file = join(dir, "keypair.json");
  writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)));
  const signer = await loadKeypairSigner(file);
  assert.equal(signer.address as string, kp.publicKey.toBase58());
});

test("wallet file with a wrong length is rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "biq-wallet-"));
  const file = join(dir, "keypair.json");
  writeFileSync(file, JSON.stringify([1, 2, 3]));
  await assert.rejects(() => loadKeypairSigner(file), /32 or 64/);
});
