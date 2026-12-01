# Evidence — the one real payment

This project was authorized to make **exactly one real payment**: a single
$0.01 `/brief` call on the Solana rail. This file records what actually
happened, including the failure that preceded the success.

## The settled payment

| Field | Value |
| --- | --- |
| Transaction | `5xPrGHv4DwekkLrfz4Ea5hEavJBXBiRkBct6jhPJzD9zjJ9JYexkpJiBvZGgLshG1o9bYv3hYmwr6J1NNvKxtXQq` |
| Explorer | https://solscan.io/tx/5xPrGHv4DwekkLrfz4Ea5hEavJBXBiRkBct6jhPJzD9zjJ9JYexkpJiBvZGgLshG1o9bYv3hYmwr6J1NNvKxtXQq |
| Slot / time | 476086458 · 2026-12-01T07:46:12Z |
| Payer | `F1YQVxsoVPoUGT2cccWKTKx22uQk35uYLwMDkWeDm6NE` |
| Recipient | `473o2o4QaubXvvAFr9jikTCEirA6xhpzMSBxJpbTocLf` (Blockchain IQ, pinned) |
| Asset | USDC, official mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| Amount | 10000 atomic ($0.01) — recipient balance delta +10000, payer −10000, tx error: null |
| Payer balance | 1.00 USDC before → 0.99 USDC after (independently re-read via RPC) |
| Data received | Live brief, source timestamp 2026-12-01T07:46:11.359Z (BTC/ETH/SOL/XRP prices, JOLTS + MSCI events) — validated by the engine and recorded `DATA_VALIDATED` in the live ledger |
| Code | git commit `c13df6c` (payment executed with this tree; ledger in `data/ledger.jsonl`, gitignored) |

The engine's own on-chain verification passed before the data was accepted;
the figures above were additionally re-checked with independent read-only
RPC calls (`getTransaction` token-balance deltas, `getTokenAccountBalance`).

## The first attempt: SETTLEMENT_UNKNOWN, resolved by evidence

> **HISTORICAL_RECONCILIATION_LIMITED** — this section's reconciliation
> is explicitly limited (see the final review round at the end of this
> file): the checks below *support* the conclusion that the first
> attempt never settled; they were not, and are not claimed to be, a
> strict at-the-time proof. The raw blockhash / lastValidBlockHeight /
> finalized-height values were never persisted and are not
> reconstructed here.

The first attempt (ledger request `404e5067…`) was signed (guard: 1
presented, 1 signed, 0 rejected) and sent — but the HTTP response was lost
when the client's 15-second fetch timeout aborted. The engine recorded
`SETTLEMENT_UNKNOWN` and kept the $0.01 reservation locked, exactly as
designed. **It did not retry.**

Resolution was done with read-only chain evidence:

- payer USDC balance unchanged (1.00) minutes after the attempt;
- no new transactions on the payer account, the payer's USDC token
  account, or the recipient's USDC token account after the attempt;
- the signed transaction's blockhash had long expired, so it could never
  settle later.

Only then was the ledger entry transitioned to `FAILED_BEFORE_SEND` with
error code `resolved_not_settled_chain_verified` and the reservation
released (the append-only history preserves the whole story). Root cause:
a facilitator settles on-chain *before* responding, which routinely takes
longer than 15 s — the paid-send timeout was raised to 90 s
(`src/payment.ts`), and the retry above settled in ~20 s. Note: the
manual release used for this historical entry is **no longer possible**
in the current code — `SETTLEMENT_UNKNOWN` is frozen (final review
round, below).

**Total real spend across both attempts: exactly $0.01.** No other payment
or transfer was made; the $0.05 and $0.03 tiers were only ever quoted or
exercised against the mock transport and the vendor's published samples.

## Two other times the guards earned their keep

1. **Fee-payer pin caught a bad constant.** The first live quote run
   denied `brief` with `wrong_fee_payer`: the fee-payer address pinned in
   `src/trust.ts` had been transcribed incorrectly during development.
   The live challenge value was re-fetched three times (stable) and the
   pin corrected. The policy layer refused to sign against an unverified
   value — the intended behaviour.
2. **Locked tiers stay locked.** `event-risk` ($0.05) and `chain-activity`
   ($0.03) quote fine against the live API, but any purchase attempt is
   denied with `resource_locked` before the payload factory or the signer
   is invoked (asserted in tests, visible in `npm run demo`).

## Versions

Node v24.22.1 · solana-agent-kit 2.0.10 · @x402/core 2.32.0 ·
@x402/svm 2.32.0 · @solana/kit 8.6.0 · @solana/web3.js 1.99.0 ·
zod ^3.25.76 · TypeScript 5.9.3. All pinned via `package-lock.json`.

## Second review round: disclosure and fixes (2026-12-01)

An external review of the payment core (verdict: CONDITIONAL RELEASE /
P0 SOURCE REVIEW REQUIRED) was followed by a line-by-line self-audit:
27 checks — 13 conforming, 4 partial, 10 gaps. The four fixable P0 code
gaps were fixed in a follow-up commit ("review2 fixes"), with zero real
payments (all regression tests run against the mock transport/signer):

1. **Cross-process ledger locking.** Every ledger operation now runs
   under an exclusive lockfile (stale locks — mtime older than 30 s —
   were stolen in this round; **superseded by the final round, where
   locks are never stolen**) and re-reads the file first; the RESERVED transition
   re-validates the budget against the freshly reloaded snapshot inside
   the lock, so check-and-reserve is atomic across processes. Proven by
   a test that races two OS processes on one ledger: the $0.01 total
   cap admits exactly one, and exactly one signature happens across
   both processes.
2. **fsync'd appends.** Each state snapshot is written and fsync'd
   before the engine acts on it (previously `appendFileSync` only —
   process-crash safe, not OS-crash safe).
3. **Fail-closed corruption handling + legal transitions.** A corrupt
   line anywhere — mid-file or a torn final line left by a crash
   mid-append — an unknown status, or an illegal state transition in
   the recorded history now aborts the load (a silently skipped SETTLED
   line would understate spent funds; a torn tail is never
   auto-truncated — an operator inspects and repairs it by hand).
   Transitions are validated against the state machine both at append
   time and on load; `attempt_id` is recorded next to request_id and
   fingerprint, identity fields cannot be rewritten by a transition,
   and reusing a request_id for a different request is refused with
   `fingerprint_mismatch`.
4. **Post-sign wire re-verification.** Both payload factories (live and
   mock) now decode the final signed wire transaction and re-run the
   full guard validation on it before anything is sent.

**Disclosed evidence gap (cannot be repaired retroactively).** For the
first, stranded attempt, the raw blockhash, its lastValidBlockHeight,
and the finalized chain height at check time were never persisted —
signed payloads are deliberately not stored — so those values cannot
be reconstructed and are not fabricated here. The non-settlement
conclusion for that attempt rests instead on the round-2 re-check of
the payer USDC token account's *complete* signature history
(`getSignaturesForAddress`, 8 entries returned in a single page, no
gap): no signature exists in the attempt window at all — the only
later signature is the known settled retry — and a settlement would
necessarily have debited that account. This is strong evidence, but it is not the
`getSignatureStatuses`-shaped record the reviewer asked for, and no
exactly-once claim is made on the basis of the first attempt.

## Final review round: targeted fixes (2026-12-01)

A second external review of the review-2 tree (verdict:
P0_FIX_REQUIRED) confirmed the direction but found remaining gaps in
lock safety, signing authorization, settlement binding and idempotency.
They were closed with minimal, targeted changes — no architecture
rewrite, and again **zero real payments** (all new tests run against
the mock transport and a worthless built-in test key):

1. **Lock safety (A).** The 30-second age-based lock stealing is
   removed. The lockfile carries a unique owner token; a contender
   waits a bounded time and then refuses the operation, and only the
   instance holding the token may release the lock. A lock orphaned by
   a crashed process is removed by an operator, by hand, after
   confirming the writer is gone. Tested: a lock aged 45 s and one aged
   10 minutes both still block a second writer, byte-for-byte intact.
2. **One-time signing authorization + wire binding (B).** Signing now
   runs under a `SigningAuthorizer`: a payment context arms exactly one
   session, the session accepts exactly one transaction, and the
   authorization is consumed *before* the real signer runs — a second
   signature under the same approval is impossible, and a concurrent
   `begin` is refused. The SHA-256 of the approved message bytes is
   recorded at signing time; the post-sign check now requires the final
   wire transaction to carry exactly those bytes **and** a
   cryptographically valid payer signature over them (verified with
   Node's built-in ed25519). The instruction whitelist was narrowed:
   at most one SetComputeUnitLimit and one SetComputeUnitPrice,
   heap-frame and all other compute-budget kinds rejected, at most one
   memo with no accounts, non-v0 messages rejected, and the transfer's
   account permissions (source/destination writable, mint readonly)
   are checked.
3. **Settlement binding (C).** The on-chain verifier no longer accepts
   "an equal payment reached the recipient". It binds the settled
   transaction to *this* payment: pinned fee payer, the raw message
   hash recorded at SIGNED time, the payer's balance falling and the
   recipient's rising by exactly the amount for the official mint, and
   the exact TransferChecked instruction (source, destination, mint,
   amount, authority). Only a `finalized` transaction verifies; a
   `confirmed` one is provisional and leaves the entry
   `SETTLEMENT_UNKNOWN`. The receipt's transaction id is persisted as
   `candidate_txid` **before** any chain query runs, and a transaction
   already settled for another request is refused (`duplicate_txid`).
   At SIGNED time the ledger records `message_hash`, `blockhash` and
   `payer_ata` (the lastValidBlockHeight is not carried in the wire
   bytes and is recorded as null rather than reconstructed).
4. **Idempotency + frozen UNKNOWN (D).** Duplicate detection scans
   *all* entries with the request fingerprint — inside the reserve
   lock, atomically with the reservation — so a FAILED first attempt
   can no longer mask an UNKNOWN second one (tested: first FAILED,
   second UNKNOWN, third identical call signs nothing).
   `SETTLEMENT_UNKNOWN` now has **no outgoing transitions**: it is
   frozen at append time and on load, its reservation is kept across
   restarts, and no manual release path exists in this version
   (resolution tooling is deliberately deferred). Budget caps are
   computed from the append-only history, so they never reset across
   days, processes or restarts.
5. **Evidence wording (E).** This file and the README were aligned
   with what the evidence actually shows: the first attempt's
   reconciliation is labeled **HISTORICAL_RECONCILIATION_LIMITED**
   (the payer token account's complete 8-entry signature history
   *supports* non-settlement; it is not presented as a strict
   at-the-time proof, and nothing was backfilled), and absolute
   security claims were scoped to their real boundary — the caps bind
   flows that use this ledger file, on one machine, for one wallet;
   the ledger is a local safeguard, not an on-chain enforcement.
   Mock/sample material is labeled as such throughout; the only real
   transaction is the one documented at the top of this file.

### Versions of record

| Commit | What it is |
| --- | --- |
| `c13df6c` | The version that made the one real $0.01 payment |
| `f88f6c9` | Evidence documentation for that payment |
| `aa2c0a3` | Review round 2 fixes (locking, fsync, fail-closed load, wire re-verification) |
| `80c9b29` | This final review round (A–E above) |

## Test summary

`npm test` — **99 tests, 99 pass, 0 fail** (the original 58, plus 16
review-2 tests, plus 25 final-round tests: lock never stolen at 45 s /
10 min, one-time authorization — multi-transaction, second call,
concurrent context, consumption on signer failure — wire message-hash
binding and signature corruption/missing cases, narrowed whitelist —
versions, compute-budget/memo counts, heap frame, memo accounts,
account permissions — chain binding: old receipt, another payer's
equal transfer, wrong fee payer, missing instruction, RPC silence;
candidate persisted before the chain check; provisional verdict keeps
the reservation; duplicate txid refused; the FAILED → UNKNOWN →
third-call idempotency chain; frozen UNKNOWN at append and on load).
Clean-room reproduction (`git clone` → `npm ci` → `npm test` →
`npm run build` → `npm run demo`) passes with no keys present; see the
build report archived with the contest submission notes.
