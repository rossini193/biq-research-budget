# BIQ Research Budget

**Buy only the data you need, know what it cost, keep the receipt.**

A Solana Agent Kit plugin that buys [Blockchain IQ](https://www.blockchainiq.co) market data through x402 micropayments — under a hard budget that is enforced locally, before any signature exists: a hostile server cannot exceed it, and the agent's own payment path cannot either. (Scope, stated plainly: the caps bind every flow that uses this project's ledger file, on one machine, for one wallet — see *Final review round* below.)

Most agent payment demos hand an LLM a wallet and hope. This one treats every 402 challenge as untrusted input:

- **Pinned trust root.** Chain, official USDC mint, recipient, facilitator fee payer and per-resource prices are compiled into the code. A challenge that quotes a different price, a different recipient, a fake mint or the wrong chain is denied *before any signer exists in the call path*.
- **Transaction guard + one-time signing authorization.** The official x402 SVM scheme builds the payment transaction, but signing runs under a one-time authorization: a payment context arms exactly one session, the session accepts exactly one transaction, and the approval is consumed *before* the real signer runs — the same approval can never produce a second signature. Before that, the compiled transaction is inspected against a narrow whitelist: exactly one `TransferChecked` of the approved amount to the approved recipient (with the right account permissions), at most one bounded compute-unit limit and price, at most one account-less bounded memo — anything else (extra transfer, approve, heap frame, unknown program, lookup tables, a third signer, a non-v0 message) is rejected and the inner signer is never invoked.
- **Budget ledger.** An append-only JSONL ledger reserves funds *before* signing and drives a strict state machine (`CREATED → QUOTED → RESERVED → SIGNED → SENT → SETTLED → DATA_VALIDATED`, plus `DENIED / FAILED_BEFORE_SEND / SETTLEMENT_UNKNOWN / PAID_DATA_ERROR`). Any ambiguity after sending — timeout, 5xx, a second 402, a missing receipt, a failed on-chain check — becomes `SETTLEMENT_UNKNOWN`, and that state is **frozen**: no code path releases it. The engine **never re-signs and never re-pays automatically**. Every operation runs under a cross-process lockfile (owner-tokened, never stolen by age; a bounded wait, then the operation refuses) with an fsync'd append; the reserve step re-checks the budget and all in-flight duplicates against a freshly reloaded snapshot inside the lock, so two processes sharing one ledger file on one machine cannot race past the caps; illegal state transitions are rejected, and a corrupt ledger fails closed rather than silently skipping history.
- **Post-sign wire binding.** After signing, the exact wire bytes that will be sent must hash to the message approved at signing time, carry a cryptographically valid payer signature over those bytes, and re-pass every guard conclusion — a scheme or transport bug that swapped the message after the pre-sign check cannot smuggle a different payment out. Settlement is likewise bound to *this* payment on-chain (message hash, both balance deltas, the exact transfer instruction, `finalized` only) before the spend is booked.
- **Shipped authorization: exactly one $0.01 call.** The defaults in `src/trust.ts` encode the project owner's approval: only the `brief` resource may be signed for, and the per-call / daily / lifetime caps are all 10000 atomic USDC. The $0.05 and $0.03 tiers are quote-only and return the vendor's published samples. Raising a cap is an explicit operator configuration change — a 402 challenge can never raise it.

On top of the payment core sits a **research-budget decision flow**: give it an asset, a horizon and a budget, and it quotes every tier for free, buys exactly one $0.01 brief if the budget covers it, and emits a structured research card that separates *observed facts* from *open questions* — each open question carrying the exact price of the data that would close it, and why. If the budget can't cover the cheapest tier, it says so and invents nothing.

## Proof: one real payment

The plugin made exactly one real payment during development — a $0.01 `/brief` call on Solana mainnet, verified independently on-chain:

- **Transaction:** [`5xPrGHv4DwekkLrfz4Ea5hEavJBXBiRkBct6jhPJzD9zjJ9JYexkpJiBvZGgLshG1o9bYv3hYmwr6J1NNvKxtXQq`](https://solscan.io/tx/5xPrGHv4DwekkLrfz4Ea5hEavJBXBiRkBct6jhPJzD9zjJ9JYexkpJiBvZGgLshG1o9bYv3hYmwr6J1NNvKxtXQq)
- Payer `F1YQVxsoVPoUGT2cccWKTKx22uQk35uYLwMDkWeDm6NE` → Blockchain IQ `473o2o4QaubXvvAFr9jikTCEirA6xhpzMSBxJpbTocLf`, 10000 atomic USDC (official mint `EPjFWdd5…Dt1v`), settled 2026-12-01T07:46:12Z, slot 476086458. Full story — including a first attempt that stranded in `SETTLEMENT_UNKNOWN` and was resolved by chain evidence, not by blind retry — in [docs/EVIDENCE.md](docs/EVIDENCE.md).

## Quickstart (30 seconds, no wallet, no money)

```bash
npm ci
npm test          # 99 tests: policy, ledger, transaction guard, engine, plugin, research, review-2 + final-round hardening
npm run demo      # full flow against an in-process mock API with a fake signer
npm run quote     # live quotes from the real API — signs nothing, pays nothing
```

The demo registers the plugin on a real `SolanaAgentKit`, buys a mock brief, shows the $0.05 tier being denied with the signer untouched, and renders a sample research card. Everything in the demo is labeled mock/sample; no network call in it can move money.

## The paid call (locked down)

```bash
npm run paid-call -- --wallet /path/to/keypair.json            # dry run: live quote only
npm run paid-call -- --wallet /path/to/keypair.json --confirm  # pays exactly $0.01 for /brief
```

- Resource is locked to `brief`; `--max-usdc` may not exceed `0.01`.
- Without `--confirm` nothing is signed. With it, the policy gate, the balance precheck, the transaction guard and on-chain settlement verification all still apply.
- Exit codes: `0` data validated · `2` denied · `3` settlement unknown · `4` failed before send · `5` paid but data invalid · `64` usage error.
- The ledger defaults to `./data/ledger.jsonl` (gitignored, mode 0600). It stores no keys, no signed payloads, no authorization headers — only public payment facts.

## Actions (Solana Agent Kit)

| Action | Input (strict schema, nothing else accepted) | Behaviour |
| --- | --- | --- |
| `biq_brief` | `{ confirm?: boolean }` | Quote-only without `confirm`; pays $0.01 with it, if policy allows |
| `biq_event_risk` | `{ days?: 1–90, minImportance?: 1–3, confirm?: boolean }` | Live quote + published sample; confirm surfaces the policy denial, signer untouched |
| `biq_chain_activity` | `{ chain: <catalog slug>, confirm?: boolean }` | Live quote + published sample; same locking |

Programmatic methods: `biqQuote`, `biqBuyBrief`, `biqResearchCard`, `biqCatalogPrices`.

## Architecture

```
src/trust.ts    pinned origin, network, mint, recipient, fee payer, prices, budget defaults
src/catalog.ts  URL building from pinned templates (whitelisted params), bounded no-redirect GETs, data validation
src/policy.ts   pure quote validation: trust root + budget caps (no I/O, no signing)
src/txguard.ts  pre-signature inspection of the compiled transaction, one-time signing authorization, post-sign wire hash + signature binding
src/payment.ts  the engine: quote → policy → reserve → sign → send → verify → validate
src/ledger.ts   append-only JSONL ledger: owner-tokened cross-process lockfile (never stolen), fsync'd appends, legal-transition enforcement, fail-closed load, crash recovery (in-flight ⇒ SETTLEMENT_UNKNOWN, which is frozen)
src/chain.ts    read-only balance precheck + on-chain settlement binding verification (finalized, message-bound)
src/research.ts the research-budget decision flow + deterministic card rendering
src/plugin.ts   the Solana Agent Kit plugin (3 actions, strict zod schemas)
src/stack.ts    live assembly (official @x402/svm scheme + one-time signing authorization) and mock assembly
src/mock.ts     in-process mock x402 API + transaction builder (demo/tests)
scripts/        demo, quote, paid-call, example-card
test/           node:test suites (see test matrix below)
```

Payments use the official stack — `solana-agent-kit` 2.0.10, `@x402/svm` 2.32.0 (exact scheme), `@solana/kit` 8.6.0 — with versions pinned in `package.json` and `package-lock.json`. No cryptography is hand-rolled; the custom code is policy, guarding, bookkeeping and product logic.

## Test matrix (99 tests, all offline)

- **Policy:** malformed amounts, price changes, wrong network/mint/recipient/fee payer/scheme, locked resources, per-call/daily/total caps.
- **Ledger:** reservation accounting, duplicate request ids, crash recovery (in-flight entries stay reserved as `SETTLEMENT_UNKNOWN`), namespace isolation, no secret-shaped fields.
- **Transaction guard:** canonical scheme transaction passes; amount tampering, extra transfer, approve instruction, wrong recipient and wrong fee payer are all rejected; unarmed guard signs nothing; hostile transactions are rejected *before* the inner signer runs (asserted call count 0).
- **Engine (mock API):** happy path; second purchase denied without signing; duplicate `request_id` never pays twice; concurrent calls race for one reservation; second 402 / 5xx / transport drop / missing receipt after sending ⇒ `SETTLEMENT_UNKNOWN`; settled-but-malformed data ⇒ `PAID_DATA_ERROR` with the spend kept on the books; tampered challenges (recipient, price, network) denied with the payload factory never invoked; redirects refused.
- **Plugin:** all three actions register on a real `SolanaAgentKit`; strict schemas reject non-whitelisted fields before the handler runs; locked-tier confirm attempts are denied with the signer untouched.
- **Research:** insufficient budget buys nothing and invents nothing; a $0.01 budget buys the brief, prices the gaps and buys nothing else; horizon > 48h adds the event-risk gap at its exact price.
- **Review-2 hardening:** two OS processes racing one ledger — the $0.01 total cap admits exactly one (asserted: exactly one signature across both processes); crash recovery at every stage (RESERVED stays reserved, SIGNED/SENT ⇒ `SETTLEMENT_UNKNOWN`, SETTLED stays spent); ledger corruption anywhere — mid-file or a torn final line — fails closed (never silently skipped, never auto-truncated); illegal transitions are rejected at append time and on load; `attempt_id` is recorded and the (request_id, attempt_id, fingerprint) identity cannot be rewritten — reusing a request_id for a different request is refused with `fingerprint_mismatch`; post-sign wire re-verification accepts the exact signed transaction and catches swapped amounts/recipients.
- **Final-round hardening:** the lockfile is never stolen by age (45-second and 10-minute-old foreign locks still block, intact; only the owner token releases a lock, and an orphaned lock is an operator's manual removal); one-time signing authorization (multi-transaction calls, second calls, and concurrent contexts are refused; the approval is consumed even when the inner signer throws); post-sign wire binding (a replaced message — same amount, same recipient — fails the message-hash check; corrupted or zeroed payer signatures are rejected); the narrowed whitelist (non-v0 versions, duplicate compute-budget/memo instructions, heap frame, memo with accounts, wrong account permissions); settlement binding (an old receipt or another payer's equal transfer is a mismatch, confirmed-but-not-finalized is only provisional, RPC silence is unknown, the candidate txid is on disk before the chain check runs, one transaction cannot settle two requests); idempotency across a FAILED → UNKNOWN history (a third identical call signs nothing); `SETTLEMENT_UNKNOWN` frozen at append time and on load, its reservation kept across restarts.

## Second review round

An external code review (plus a line-by-line self-audit against it) found the payment core sound but the ledger's cross-process story unproven. Round 2 fixed the four confirmed gaps — cross-process locking with an in-lock budget re-check at reserve time, fsync'd appends, fail-closed corruption handling with legal-transition enforcement, and post-sign wire re-verification — and recorded `attempt_id` alongside request_id/fingerprint. One evidence gap from the first live attempt cannot be repaired retroactively and is disclosed, not hidden: the original blockhash / lastValidBlockHeight / finalized-height values were never persisted (by design the signed payload is not stored), so they cannot be reconstructed; the non-settlement conclusion instead rests on the payer token account's complete signature history (8 entries, no gap), re-checked in round 2 — see [docs/EVIDENCE.md](docs/EVIDENCE.md).

## Final review round

A second external review of the round-2 tree (verdict: P0_FIX_REQUIRED) found the remaining authorization, settlement and idempotency gaps; the final round closed them with targeted changes, no architecture rewrite, and no new payments: **(A)** the ledger lock is never stolen by age — owner-tokened, bounded wait, fail-safe refusal, orphaned locks are an operator's manual removal; **(B)** signing runs under a one-time authorization (one session, one transaction, consumed before the signer runs), the post-sign check binds the wire bytes to the approved message hash and a valid payer signature, and the instruction whitelist was narrowed; **(C)** settlement verification binds the on-chain transaction to this exact payment (fee payer, message hash, both balance deltas, the exact transfer instruction; `finalized` only — `confirmed` is provisional), with the candidate txid persisted before any chain query and duplicate txids refused; **(D)** duplicate detection scans all fingerprint matches atomically inside the reserve lock, and `SETTLEMENT_UNKNOWN` is frozen — no outgoing transitions, no manual release path in this version; **(E)** the evidence wording was aligned with its limits: the first attempt's reconciliation is labeled **HISTORICAL_RECONCILIATION_LIMITED** in [docs/EVIDENCE.md](docs/EVIDENCE.md), and the trust boundary is stated plainly — this ledger is a single-machine, single-wallet safeguard whose caps bind flows that use the same ledger file; pointing the same wallet at a different ledger file is an operator action outside its control, and it is a local bookkeeping control, not an on-chain enforcement. Mock and sample material is labeled as such; the only real transaction is the $0.01 payment documented in the evidence file. Versions of record: `c13df6c` (the paid version) · `f88f6c9` (evidence docs) · `aa2c0a3` (review-2 fixes) · `80c9b29` (this round).

## Clean-room reproduction

```bash
git clone <this repo> biq-clean && cd biq-clean
npm ci && npm test && npm run build && npm run demo   # all pass, no keys required
```

## License

MIT — see [LICENSE](LICENSE).
