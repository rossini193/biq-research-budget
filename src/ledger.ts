/**
 * Append-only JSONL payment ledger.
 *
 * One line per state transition (a full snapshot of the entry). Appends are
 * synchronous and fsync'd, so a crash cannot lose a transition that already
 * happened — in particular a SIGNED/SENT snapshot is durable before the
 * payment request leaves the process. On load, the last snapshot per
 * request_id wins. Entries stuck in SIGNED/SENT are recovered as
 * SETTLEMENT_UNKNOWN: their reservation stays locked until a human (or a
 * chain check) resolves them. A restart never resets the budget.
 *
 * Concurrency (review round 2, hardened in the final round): every
 * public operation runs under an exclusive cross-process lockfile and
 * re-reads the file first, so two processes sharing one ledger file
 * cannot both pass the budget check on stale snapshots. The RESERVED
 * transition additionally accepts a guard that is re-evaluated against
 * the freshly reloaded snapshot *inside* the lock, which makes
 * check-and-reserve atomic across processes.
 *
 * Lock safety (final review round): the lock is NEVER stolen by age. A
 * holder that is merely slow or paused keeps its lock; a contender waits
 * a bounded time and then refuses the operation. The lockfile carries a
 * unique owner token and only the instance holding that token may
 * release it. A lock genuinely orphaned by a crashed process is removed
 * by an operator, by hand, after confirming the writer is gone — there
 * is no automatic takeover path.
 *
 * SETTLEMENT_UNKNOWN is frozen (final review round): an entry whose
 * payment may have settled but cannot be proven either way keeps its
 * reservation forever in this version. There is no code path — manual
 * or automatic — that releases it; resolution tooling is deliberately
 * deferred rather than shipped as an arbitrary unfreeze.
 *
 * Trust boundary: this ledger is a single-machine, single-wallet
 * safeguard. Its caps bind only flows that use THIS ledger file for
 * THIS wallet; pointing the same wallet at a different ledger file is
 * an operator action outside the ledger's control (see README). It is
 * a local bookkeeping control, not an on-chain enforcement.
 *
 * Fail-closed loading (review round 2): any corrupt line — mid-file or a
 * torn final line left by a crash mid-append — an unknown status, or an
 * illegal state transition in the recorded history aborts the load with
 * an error. A silently skipped SETTLED line would understate money
 * already spent, and an automatically truncated tail would rewrite
 * history, so the ledger refuses to continue until an operator inspects
 * and repairs the file by hand.
 *
 * The ledger stores only public, non-secret fields: no private keys, no
 * signed payment payloads, no payment headers.
 */
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { BudgetSnapshot } from "./policy.js";

export type LedgerStatus =
  | "CREATED"
  | "QUOTED"
  | "RESERVED"
  | "SIGNED"
  | "SENT"
  | "SETTLED"
  | "DATA_VALIDATED"
  | "DENIED"
  | "FAILED_BEFORE_SEND"
  | "SETTLEMENT_UNKNOWN"
  | "PAID_DATA_ERROR";

export interface LedgerEntry {
  schema_version: 1;
  request_id: string;
  /**
   * Attempt identifier. The engine's rule is one attempt per request_id
   * (a SETTLEMENT_UNKNOWN is resolved out of band and any new payment uses
   * a new request_id), so attempt_id currently equals request_id. The
   * field exists so the (request_id, attempt_id, fingerprint) triple is
   * recorded and consistency-checked: a transition that tries to change
   * any of them is rejected.
   */
  attempt_id: string;
  request_fingerprint: string;
  namespace: "live" | "mock";
  created_at_utc: string;
  resource_id: string;
  network: string | null;
  token_mint: string | null;
  recipient: string | null;
  quote_amount_atomic: string;
  cap_atomic: string;
  reserved_atomic: string;
  spent_atomic: string;
  status: LedgerStatus;
  tx_signature: string | null;
  /** Settlement candidate reported by the server's receipt, persisted
   *  BEFORE any chain query runs (final review round). It becomes
   *  `tx_signature` only after the binding chain verification passes;
   *  until then it is an unverified claim. */
  candidate_txid: string | null;
  /** SHA-256 of the exact signed message bytes (public, non-replayable:
   *  a hash alone cannot be re-sent as a payment). Persisted at SIGNED
   *  time so the settlement check can bind the on-chain transaction to
   *  this specific payment. */
  message_hash: string | null;
  /** Blockhash the signed message is bound to (its lifetime token). */
  blockhash: string | null;
  /** lastValidBlockHeight when obtainable; the wire bytes do not carry
   *  it, so this is null unless a future transport provides it. Never
   *  reconstructed after the fact. */
  last_valid_block_height: string | null;
  /** The payer's USDC token account the payment debits. */
  payer_ata: string | null;
  settled_at: string | null;
  response_hash: string | null;
  error_code: string | null;
  source_timestamp: string | null;
  updated_at: string;
}

const ALL_STATUSES: ReadonlySet<string> = new Set([
  "CREATED",
  "QUOTED",
  "RESERVED",
  "SIGNED",
  "SENT",
  "SETTLED",
  "DATA_VALIDATED",
  "DENIED",
  "FAILED_BEFORE_SEND",
  "SETTLEMENT_UNKNOWN",
  "PAID_DATA_ERROR",
]);

/**
 * Legal state transitions. Anything else — a terminal state moving again,
 * a jump backwards — is rejected both when appended and when the recorded
 * history is loaded. SETTLEMENT_UNKNOWN has no outgoing transitions in
 * this version: it is frozen (see the header note). A same-status append
 * is not a transition but an annotation (see `annotate`) and is allowed
 * for recording evidence such as the settlement candidate.
 */
const TRANSITIONS: Readonly<Record<LedgerStatus, readonly LedgerStatus[]>> = {
  CREATED: ["QUOTED", "DENIED", "FAILED_BEFORE_SEND", "DATA_VALIDATED"],
  QUOTED: ["RESERVED", "DENIED", "FAILED_BEFORE_SEND"],
  RESERVED: ["SIGNED", "FAILED_BEFORE_SEND", "SETTLEMENT_UNKNOWN"],
  SIGNED: ["SENT", "FAILED_BEFORE_SEND", "SETTLEMENT_UNKNOWN"],
  SENT: ["SETTLED", "SETTLEMENT_UNKNOWN"],
  SETTLED: ["DATA_VALIDATED", "PAID_DATA_ERROR"],
  SETTLEMENT_UNKNOWN: [],
  DATA_VALIDATED: [],
  DENIED: [],
  FAILED_BEFORE_SEND: [],
  PAID_DATA_ERROR: [],
};

/** Statuses in which the reservation is still held (funds committed). */
const RESERVED_STATUSES: ReadonlySet<LedgerStatus> = new Set([
  "RESERVED",
  "SIGNED",
  "SENT",
  "SETTLEMENT_UNKNOWN",
]);

/** Statuses in which the money is confirmed spent. */
const SPENT_STATUSES: ReadonlySet<LedgerStatus> = new Set([
  "SETTLED",
  "DATA_VALIDATED",
  "PAID_DATA_ERROR",
]);

/** Thrown when a transition guard (evaluated under the lock, against the
 *  freshly reloaded snapshot) rejects the transition. Carries the policy
 *  verdict so the caller can surface it as a normal denial. */
export class LedgerPreconditionError extends Error {
  readonly code: string;
  readonly reason: string;
  constructor(code: string, reason: string) {
    super(`ledger precondition failed (${code}): ${reason}`);
    this.name = "LedgerPreconditionError";
    this.code = code;
    this.reason = reason;
  }
}

export type TransitionGuard = (
  snapshot: BudgetSnapshot,
  entries: readonly LedgerEntry[],
) => { code: string; reason: string } | null;

const LOCK_TIMEOUT_MS = 15_000;

function sleepSync(ms: number): void {
  // Synchronous sleep for the lock retry loop (Node main thread allows it).
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class Ledger {
  private entries = new Map<string, LedgerEntry>();
  /** request_ids this process instance has itself driven into SIGNED/SENT
   *  and not yet resolved. Reloads do not apply the crash-recovery rewrite
   *  to these: they are legitimately in flight *here*, not crashed. */
  private inflight = new Set<string>();
  private readonly lockTimeoutMs: number;
  readonly path: string;
  readonly namespace: "live" | "mock";

  constructor(
    path: string,
    namespace: "live" | "mock",
    opts: { lockTimeoutMs?: number } = {},
  ) {
    this.path = path;
    this.namespace = namespace;
    this.lockTimeoutMs = opts.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
    this.reload();
  }

  // ---- cross-process lock -------------------------------------------------

  private lockPath(): string {
    return `${this.path}.lock`;
  }

  /** Acquire the exclusive lockfile. The lock is NEVER stolen: a holder
   *  that is slow, paused or stuck keeps it, and a contender that cannot
   *  acquire within the timeout fails the operation (fail-safe: no
   *  payment flow proceeds without the lock). The lockfile carries a
   *  unique owner token; only the instance holding that token releases
   *  it. A lock orphaned by a crashed holder is removed manually by an
   *  operator who has confirmed the writer is gone. */
  private acquireLock(): { fd: number; token: string } {
    mkdirSync(dirname(this.path), { recursive: true });
    const token = `${process.pid}:${randomUUID()}`;
    const deadline = Date.now() + this.lockTimeoutMs;
    for (;;) {
      try {
        const fd = openSync(this.lockPath(), "wx", 0o600);
        try {
          writeFileSync(fd, `${token} ${new Date().toISOString()}\n`);
          fsyncSync(fd);
        } catch {
          /* the lock is held either way; the stamp is diagnostic only */
        }
        return { fd, token };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `ledger: could not acquire lock ${this.lockPath()} within ${this.lockTimeoutMs}ms; another process is holding it (locks are never stolen — if the holder has crashed, an operator removes the lockfile by hand)`,
        );
      }
      sleepSync(5 + Math.floor(Math.random() * 10));
    }
  }

  private releaseLock(lock: { fd: number; token: string }): void {
    try {
      closeSync(lock.fd);
    } catch {
      /* already closed */
    }
    try {
      // Only the instance that owns the token may release the lock. If
      // the file now carries someone else's token (or is gone), leave it
      // alone — deleting another holder's lock would break exclusion.
      const current = readFileSync(this.lockPath(), "utf8").trim().split(/\s+/)[0];
      if (current === lock.token) unlinkSync(this.lockPath());
    } catch {
      /* already gone — nothing to do */
    }
  }

  private withLock<T>(fn: () => T): T {
    const lock = this.acquireLock();
    try {
      return fn();
    } finally {
      this.releaseLock(lock);
    }
  }

  // ---- loading (fail-closed) ----------------------------------------------

  private reload(): void {
    this.entries.clear();
    if (!existsSync(this.path)) return;
    const lines = readFileSync(this.path, "utf8").split("\n");
    const lastStatus = new Map<string, LedgerStatus>();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      let parsed: LedgerEntry;
      try {
        parsed = JSON.parse(line) as LedgerEntry;
      } catch {
        // Any unparseable line — mid-file corruption or a torn final
        // line from a crash mid-append — fails closed. The line is never
        // silently skipped and never auto-truncated: an operator must
        // inspect the file and repair it by hand.
        throw new Error(
          `ledger: corrupt line ${i + 1} in ${this.path}; refusing to continue (fail-closed)`,
        );
      }
      if (parsed.namespace !== this.namespace) continue;
      if (
        typeof parsed.request_id !== "string" ||
        !parsed.request_id ||
        typeof parsed.status !== "string" ||
        !ALL_STATUSES.has(parsed.status)
      ) {
        throw new Error(
          `ledger: malformed entry at line ${i + 1} in ${this.path}; refusing to continue (fail-closed)`,
        );
      }
      // History must itself obey the state machine. A consecutive
      // same-status snapshot is an annotation (evidence recorded without
      // a state change), not a transition, and is allowed.
      const prevStatus = lastStatus.get(parsed.request_id);
      if (prevStatus === undefined) {
        if (parsed.status !== "CREATED") {
          throw new Error(
            `ledger: first recorded state for ${parsed.request_id} is ${parsed.status}, not CREATED (line ${i + 1}); refusing to continue (fail-closed)`,
          );
        }
      } else if (parsed.status !== prevStatus && !TRANSITIONS[prevStatus].includes(parsed.status)) {
        throw new Error(
          `ledger: illegal transition ${prevStatus} -> ${parsed.status} for ${parsed.request_id} at line ${i + 1}; refusing to continue (fail-closed)`,
        );
      }
      lastStatus.set(parsed.request_id, parsed.status);
      // Entries written before attempt_id existed: it was implicitly the
      // request_id under the one-attempt-per-request rule. Entries
      // written before the final round lack the evidence fields; they
      // are null, not reconstructed.
      if (typeof parsed.attempt_id !== "string" || !parsed.attempt_id) {
        parsed = { ...parsed, attempt_id: parsed.request_id };
      }
      parsed = {
        ...parsed,
        candidate_txid: parsed.candidate_txid ?? null,
        message_hash: parsed.message_hash ?? null,
        blockhash: parsed.blockhash ?? null,
        last_valid_block_height: parsed.last_valid_block_height ?? null,
        payer_ata: parsed.payer_ata ?? null,
      };
      // Crash recovery: a payment that was signed or sent but never
      // resolved is UNKNOWN, never quietly released. Entries this very
      // process has in flight are exempt — they are not crashed.
      if (
        (parsed.status === "SIGNED" || parsed.status === "SENT") &&
        !this.inflight.has(parsed.request_id)
      ) {
        parsed = { ...parsed, status: "SETTLEMENT_UNKNOWN" };
      }
      this.entries.set(parsed.request_id, parsed);
    }
  }

  // ---- persistence (fsync'd append; caller holds the lock) -----------------

  private persist(entry: LedgerEntry): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const fd = openSync(this.path, "a", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(entry) + "\n", "utf8");
      fsyncSync(fd); // durable before the engine acts on this state
    } finally {
      closeSync(fd);
    }
    try {
      chmodSync(this.path, 0o600);
    } catch {
      /* best effort */
    }
    this.entries.set(entry.request_id, entry);
    if (entry.status === "SIGNED" || entry.status === "SENT") {
      this.inflight.add(entry.request_id);
    } else {
      this.inflight.delete(entry.request_id);
    }
  }

  // ---- public API (each operation: lock + reload + mutate) -----------------

  create(input: {
    request_id: string;
    request_fingerprint: string;
    resource_id: string;
    cap_atomic: bigint;
    now: Date;
    attempt_id?: string;
  }): LedgerEntry {
    return this.withLock(() => {
      this.reload();
      if (this.entries.has(input.request_id)) {
        throw new Error(`ledger: duplicate request_id ${input.request_id}`);
      }
      const entry: LedgerEntry = {
        schema_version: 1,
        request_id: input.request_id,
        attempt_id: input.attempt_id ?? input.request_id,
        request_fingerprint: input.request_fingerprint,
        namespace: this.namespace,
        created_at_utc: input.now.toISOString(),
        resource_id: input.resource_id,
        network: null,
        token_mint: null,
        recipient: null,
        quote_amount_atomic: "0",
        cap_atomic: input.cap_atomic.toString(),
        reserved_atomic: "0",
        spent_atomic: "0",
        status: "CREATED",
        tx_signature: null,
        candidate_txid: null,
        message_hash: null,
        blockhash: null,
        last_valid_block_height: null,
        payer_ata: null,
        settled_at: null,
        response_hash: null,
        error_code: null,
        source_timestamp: null,
        updated_at: input.now.toISOString(),
      };
      this.persist(entry);
      return entry;
    });
  }

  /**
   * Append a state transition. The jump must be legal (see TRANSITIONS)
   * and the patch may not rewrite the entry's identity fields
   * (request_fingerprint / attempt_id). An optional guard is evaluated
   * under the lock against the freshly reloaded budget snapshot; if it
   * returns a verdict, a LedgerPreconditionError is thrown and nothing is
   * persisted.
   */
  transition(
    requestId: string,
    status: LedgerStatus,
    patch: Partial<LedgerEntry>,
    now: Date,
    opts: { guard?: TransitionGuard } = {},
  ): LedgerEntry {
    return this.withLock(() => {
      this.reload();
      const prev = this.entries.get(requestId);
      if (!prev) throw new Error(`ledger: unknown request_id ${requestId}`);
      if (
        patch.request_fingerprint !== undefined &&
        patch.request_fingerprint !== prev.request_fingerprint
      ) {
        throw new Error(
          `ledger: transition for ${requestId} tries to change request_fingerprint; refusing`,
        );
      }
      if (patch.attempt_id !== undefined && patch.attempt_id !== prev.attempt_id) {
        throw new Error(
          `ledger: transition for ${requestId} tries to change attempt_id; refusing`,
        );
      }
      if (!TRANSITIONS[prev.status].includes(status)) {
        throw new Error(
          `ledger: illegal transition ${prev.status} -> ${status} for ${requestId}; refusing`,
        );
      }
      if (opts.guard) {
        const verdict = opts.guard(this.snapshotLocked(now), [...this.entries.values()]);
        if (verdict) throw new LedgerPreconditionError(verdict.code, verdict.reason);
      }
      const next: LedgerEntry = {
        ...prev,
        ...patch,
        status,
        request_id: prev.request_id,
        attempt_id: prev.attempt_id,
        request_fingerprint: prev.request_fingerprint,
        namespace: prev.namespace,
        updated_at: now.toISOString(),
      };
      this.persist(next);
      return next;
    });
  }

  get(requestId: string): LedgerEntry | undefined {
    return this.withLock(() => {
      this.reload();
      return this.entries.get(requestId);
    });
  }

  findByFingerprint(fingerprint: string): LedgerEntry | undefined {
    return this.withLock(() => {
      this.reload();
      for (const e of this.entries.values()) {
        if (e.request_fingerprint === fingerprint) return e;
      }
      return undefined;
    });
  }

  /** ALL entries carrying a fingerprint (final review round): idempotency
   *  decisions must consider every in-flight match, not just the first —
   *  a settled or failed first entry must not mask an UNKNOWN second one. */
  findAllByFingerprint(fingerprint: string): LedgerEntry[] {
    return this.withLock(() => {
      this.reload();
      return [...this.entries.values()].filter((e) => e.request_fingerprint === fingerprint);
    });
  }

  /**
   * Record evidence on an entry WITHOUT changing its status (a
   * same-status snapshot; used to persist the settlement candidate the
   * moment a receipt arrives, before any chain query runs). Identity
   * fields cannot be rewritten, exactly as with transitions.
   */
  annotate(requestId: string, patch: Partial<LedgerEntry>, now: Date): LedgerEntry {
    return this.withLock(() => {
      this.reload();
      const prev = this.entries.get(requestId);
      if (!prev) throw new Error(`ledger: unknown request_id ${requestId}`);
      if (
        patch.request_fingerprint !== undefined &&
        patch.request_fingerprint !== prev.request_fingerprint
      ) {
        throw new Error(`ledger: annotation for ${requestId} tries to change request_fingerprint; refusing`);
      }
      if (patch.attempt_id !== undefined && patch.attempt_id !== prev.attempt_id) {
        throw new Error(`ledger: annotation for ${requestId} tries to change attempt_id; refusing`);
      }
      const next: LedgerEntry = {
        ...prev,
        ...patch,
        status: prev.status,
        request_id: prev.request_id,
        attempt_id: prev.attempt_id,
        request_fingerprint: prev.request_fingerprint,
        namespace: prev.namespace,
        updated_at: now.toISOString(),
      };
      this.persist(next);
      return next;
    });
  }

  all(): LedgerEntry[] {
    return this.withLock(() => {
      this.reload();
      return [...this.entries.values()];
    });
  }

  /** Committed-funds snapshot for the policy checks (freshly reloaded,
   *  under the lock, so it cannot be a stale cross-process view). */
  snapshot(now: Date): BudgetSnapshot {
    return this.withLock(() => {
      this.reload();
      return this.snapshotLocked(now);
    });
  }

  private snapshotLocked(now: Date): BudgetSnapshot {
    const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    let spentToday = 0n;
    let reservedToday = 0n;
    let spentTotal = 0n;
    let reservedTotal = 0n;
    for (const e of this.entries.values()) {
      const created = Date.parse(e.created_at_utc);
      const inToday = created >= dayStart;
      if (SPENT_STATUSES.has(e.status)) {
        const v = BigInt(e.spent_atomic);
        spentTotal += v;
        if (inToday) spentToday += v;
      } else if (RESERVED_STATUSES.has(e.status)) {
        const v = BigInt(e.reserved_atomic);
        reservedTotal += v;
        if (inToday) reservedToday += v;
      }
    }
    return {
      spentTodayAtomic: spentToday,
      reservedTodayAtomic: reservedToday,
      spentTotalAtomic: spentTotal,
      reservedTotalAtomic: reservedTotal,
    };
  }
}
