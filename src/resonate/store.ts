import { parentOf } from "./id.js";

export type PromiseState = "pending" | "resolved" | "rejected" | "rejected_canceled" | "rejected_timedout";
export type SettledState = Exclude<PromiseState, "pending">;
export type TaskState = "pending" | "acquired" | "suspended" | "halted" | "fulfilled";

export interface TaskRecord {
  state: TaskState;
  retries: number;
  retryLimit: number;
  retryTimeoutAt?: number;
  leaseTimeoutAt?: number;
  lastError?: string;
}

export type SpanKind = "workflow" | "run" | "sleep" | "promise" | "rpc";

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  peerSpanId?: string;
  peerBinding?: string;
  operation: string;
  kind: SpanKind;
  state: PromiseState;
  startTime: number;
  finishTime?: number;
  param?: unknown;
  value?: unknown;
  tags: Record<string, string>;
  attempts?: number;
  lastError?: string;
}

export interface PromiseRecord {
  id: string;
  state: PromiseState;
  param?: unknown;
  value?: unknown;
  tags: Record<string, string>;
  timeoutAt: number;
  createdAt: number;
  settledAt?: number;
  attempts?: number;
  nextAttemptAt?: number;
  lastError?: string;
}

type OutboxKind = "create" | "registerCallback" | "execute";

export interface OutboxEntry {
  key: string;
  kind: OutboxKind;
  address: string;
  payload: unknown;
  exhausted: boolean;
}

export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] };
}

interface PromiseRow {
  id: string;
  state: PromiseState;
  param: string | null;
  value: string | null;
  tags: string;
  timeout_at: number;
  created_at: number;
  settled_at: number | null;
  attempts?: number;
  next_attempt_at?: number | null;
  last_error?: string | null;
}

interface OutboxRow {
  key: string;
  kind: OutboxKind;
  address: string;
  payload: string;
  attempts: number;
}

interface TaskRow {
  state: TaskState;
  retries: number;
  retry_limit: number;
  retry_timeout_at: number | null;
  lease_timeout_at: number | null;
  last_error: string | null;
}

const TASK_COLS = "state, retries, retry_limit, retry_timeout_at, lease_timeout_at, last_error";

const PROMISE_COLS = `
  id         TEXT    PRIMARY KEY,
  state      TEXT    NOT NULL DEFAULT 'pending'
             CHECK (state IN ('pending','resolved','rejected','rejected_canceled','rejected_timedout')),
  param      TEXT,
  value      TEXT,
  tags       TEXT    NOT NULL DEFAULT '{}',
  timeout_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  settled_at INTEGER
`;

const PROMISE_CHECKS = `
  CHECK ((state <> 'pending') = (settled_at IS NOT NULL)),
  CHECK (state <> 'pending' OR value IS NULL)
`;

export const MIGRATION = `
CREATE TABLE IF NOT EXISTS __resonate_v1_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1), version TEXT NOT NULL, hash TEXT NOT NULL, image BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS __resonate_v1_promise_internal (
  ${PROMISE_COLS},
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at INTEGER,
  last_error      TEXT,
  ${PROMISE_CHECKS},
  CHECK (state = 'pending' OR next_attempt_at IS NULL)
);
CREATE INDEX IF NOT EXISTS __resonate_v1_internal_timeout
  ON __resonate_v1_promise_internal (timeout_at) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS __resonate_v1_internal_retry
  ON __resonate_v1_promise_internal (next_attempt_at) WHERE state = 'pending' AND next_attempt_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS __resonate_v1_promise_external (
  ${PROMISE_COLS},
  ${PROMISE_CHECKS}
);

CREATE TABLE IF NOT EXISTS __resonate_v1_callback_internal (
  awaited_id TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS __resonate_v1_callback_external (
  awaited_id TEXT NOT NULL,
  address    TEXT NOT NULL,
  PRIMARY KEY (awaited_id, address)
);

CREATE TABLE IF NOT EXISTS __resonate_v1_outbox (
  key             TEXT    PRIMARY KEY,
  kind            TEXT    NOT NULL CHECK (kind IN ('create','registerCallback','execute')),
  address         TEXT    NOT NULL,
  payload         TEXT    NOT NULL,
  state           INTEGER NOT NULL DEFAULT 1 CHECK (state IN (1, 2)),
  next_attempt_at INTEGER,
  attempts        INTEGER NOT NULL DEFAULT 0,
  CHECK (state = 1 OR next_attempt_at IS NULL)
);
CREATE INDEX IF NOT EXISTS __resonate_v1_outbox_due
  ON __resonate_v1_outbox (next_attempt_at) WHERE state = 1 AND next_attempt_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS __resonate_v1_task (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  state            TEXT    NOT NULL CHECK (state IN ('pending','acquired','suspended','halted','fulfilled')),
  retries          INTEGER NOT NULL DEFAULT 0 CHECK (retries >= 0),
  retry_limit      INTEGER NOT NULL DEFAULT 5 CHECK (retry_limit > 0),
  retry_timeout_at INTEGER,
  lease_timeout_at INTEGER,
  last_error       TEXT,
  CHECK (state = 'acquired' OR lease_timeout_at IS NULL),
  CHECK (state <> 'acquired' OR lease_timeout_at IS NOT NULL),
  CHECK (retry_timeout_at IS NULL OR state = 'pending'),
  CHECK (state NOT IN ('suspended','fulfilled') OR retries = 0),
  CHECK (state NOT IN ('pending','acquired') OR retries < retry_limit)
);
`;

const OUTBOX_READY = `
  state = 1 AND next_attempt_at IS NOT NULL
  AND NOT (
    kind = 'registerCallback'
    AND EXISTS (
      SELECT 1 FROM __resonate_v1_outbox c
      WHERE c.key = 'create:' || substr(__resonate_v1_outbox.key, 10) AND c.state = 1
    )
  )
`;

function toJson(v: unknown): string | null {
  return v === undefined ? null : (JSON.stringify(v) ?? null);
}

function timeoutState(tags: Record<string, string>): SettledState {
  return tags["resonate:timer"] === "true" ? "resolved" : "rejected_timedout";
}

function recordOf(r: PromiseRow): PromiseRecord {
  const rec: PromiseRecord = {
    id: r.id,
    state: r.state,
    tags: JSON.parse(r.tags),
    timeoutAt: r.timeout_at,
    createdAt: r.created_at,
  };
  if (r.param !== null) rec.param = JSON.parse(r.param);
  if (r.value !== null) rec.value = JSON.parse(r.value);
  if (r.settled_at !== null) rec.settledAt = r.settled_at;
  if (r.attempts) rec.attempts = r.attempts;
  if (r.next_attempt_at != null) rec.nextAttemptAt = r.next_attempt_at;
  if (r.last_error != null) rec.lastError = r.last_error;
  return rec;
}

function taskOf(r: TaskRow): TaskRecord {
  const t: TaskRecord = { state: r.state, retries: r.retries, retryLimit: r.retry_limit };
  if (r.retry_timeout_at !== null) t.retryTimeoutAt = r.retry_timeout_at;
  if (r.lease_timeout_at !== null) t.leaseTimeoutAt = r.lease_timeout_at;
  if (r.last_error !== null) t.lastError = r.last_error;
  return t;
}

export function backoffMs(attempts: number): number {
  return 1_000 * Math.min(2 ** Math.max(0, attempts), 60);
}

export class Store {
  private inTxn = false;

  constructor(
    private sql: SqlLike,
    readonly origin: string,
    private txn: <T>(fn: () => T) => T = (fn) => fn(),
    private retentionMs = 86_400_000,
    private maxOutboxAttempts = 12,
    private retryLimit = 5,
  ) {}

  static migrate(sql: SqlLike): void {
    sql.exec(MIGRATION);
  }

  snapshot(version: string) {
    const row = this.first<{ hash: string; image: ArrayBuffer | Uint8Array }>(
      "SELECT hash, image FROM __resonate_v1_snapshot WHERE version = ?", version);
    if (row) return { hash: row.hash, bytes: new Uint8Array(row.image) };
  }

  saveSnapshot(image: { version: string; hash: string; bytes: Uint8Array } | undefined) {
    if (!image) return;
    try {
      this.sql.exec(`INSERT OR REPLACE INTO __resonate_v1_snapshot
        SELECT 1, ?, ?, ? WHERE EXISTS (SELECT 1 FROM __resonate_v1_promise_internal WHERE id = ? AND state = 'pending')`,
        image.version, image.hash, image.bytes, this.origin);
    } catch { /* Cache writes are optional; the promise journal remains authoritative. */ }
  }

  private tx<T>(fn: () => T): T {
    if (this.inTxn) return fn();
    this.inTxn = true;
    try {
      return this.txn(fn);
    } finally {
      this.inTxn = false;
    }
  }

  createPromiseInternal(
    id: string,
    param: unknown,
    tags: Record<string, string>,
    timeoutAt: number,
    now: number,
  ): { promise: PromiseRecord; created: boolean } {
    return this.tx(() => {
      const expired = timeoutAt <= now;
      const state: PromiseState = expired ? timeoutState(tags) : "pending";
      const row = this.first<PromiseRow>(
        `INSERT OR IGNORE INTO __resonate_v1_promise_internal (id, state, param, value, tags, timeout_at, created_at, settled_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?)
         RETURNING *`,
        id,
        state,
        toJson(param),
        JSON.stringify(tags),
        timeoutAt,
        Math.min(timeoutAt, now),
        expired ? timeoutAt : null,
      );
      if (!row) return { promise: this.getInternal(id)!, created: false };
      const hasFunc = param !== null && typeof param === "object" && typeof (param as { func?: unknown }).func === "string";
      if (id === this.origin && hasFunc) {
        this.sql.exec(
          `INSERT OR IGNORE INTO __resonate_v1_task (id, state, retries, retry_limit, retry_timeout_at, lease_timeout_at, last_error)
           VALUES (1, ?, 0, ?, ?, NULL, NULL)`,
          state === "pending" ? "pending" : "fulfilled",
          this.retryLimit,
          state === "pending" ? now : null,
        );
      }
      return { promise: recordOf(row), created: true };
    });
  }

  createPromiseExternal(
    id: string,
    param: unknown,
    tags: Record<string, string>,
    timeoutAt: number,
    now: number,
    address: string,
  ): PromiseRecord {
    return this.tx(() => {
      const row = this.first<PromiseRow>(
        `INSERT OR IGNORE INTO __resonate_v1_promise_external (id, state, param, value, tags, timeout_at, created_at, settled_at)
         VALUES (?, 'pending', ?, NULL, ?, ?, ?, NULL)
         RETURNING *`,
        id,
        toJson(param),
        JSON.stringify(tags),
        timeoutAt,
        now,
      );
      if (!row) return this.getExternal(id)!;
      this.enqueueOutbox(`create:${id}`, "create", address, { id, param, tags, timeoutAt }, now);
      return recordOf(row);
    });
  }

  settlePromiseInternal(
    id: string,
    state: SettledState,
    value: unknown,
    now: number,
  ): { promise: PromiseRecord | undefined; transitioned: boolean; wake: boolean } {
    return this.tx(() => {
      const current = this.getInternal(id);
      if (current?.state !== "pending") return { promise: current, transitioned: false, wake: false };
      const expired = current.timeoutAt <= now;
      const row = this.first<PromiseRow>(
        `UPDATE __resonate_v1_promise_internal
         SET state = ?2, value = ?3, settled_at = ?4, next_attempt_at = NULL
         WHERE id = ?1 AND state = 'pending'
         RETURNING *`,
        id,
        expired ? timeoutState(current.tags) : state,
        expired ? null : toJson(value),
        expired ? current.timeoutAt : now,
      );
      const promise = recordOf(row!);
      if (id === this.origin) this.fulfillTask();
      this.enqueueCallbacksExternal(promise, now);
      const consumed = this.consumeCallbackInternal(id);
      if (consumed) this.resumeTask(now);
      return { promise, transitioned: true, wake: consumed && this.getTask()?.state !== "halted" };
    });
  }

  settlePromiseExternal(id: string, state: SettledState, value: unknown, settledAt: number, now = settledAt): boolean {
    return this.tx(() => {
      const row = this.first<PromiseRow>(
        `UPDATE __resonate_v1_promise_external
         SET state = ?2, value = ?3, settled_at = ?4
         WHERE id = ?1 AND state = 'pending'
         RETURNING *`,
        id,
        state,
        toJson(value),
        settledAt,
      );
      this.confirmOutbox(`create:${id}`);
      this.confirmOutbox(`register:${id}`);
      if (!row) return false;
      const consumed = this.consumeCallbackInternal(id);
      if (consumed) this.resumeTask(now);
      return consumed && this.getTask()?.state !== "halted";
    });
  }

  registerCallbackExternal(awaitedId: string, address: string): PromiseRecord | undefined {
    return this.tx(() => {
      const promise = this.getInternal(awaitedId);
      if (!promise) return undefined;
      if (promise.state === "pending") {
        this.sql.exec("INSERT OR IGNORE INTO __resonate_v1_callback_external (awaited_id, address) VALUES (?, ?)", awaitedId, address);
      }
      return promise;
    });
  }

  registerCallbackInternal(awaitedId: string): void {
    this.tx(() => this.sql.exec("INSERT OR IGNORE INTO __resonate_v1_callback_internal (awaited_id) VALUES (?)", awaitedId));
  }

  awaitExternal(awaitedId: string, targetAddress: string, selfAddress: string, now: number): void {
    this.tx(() => {
      this.registerCallbackInternal(awaitedId);
      this.enqueueOutbox(`register:${awaitedId}`, "registerCallback", targetAddress, { id: awaitedId, address: selfAddress }, now);
    });
  }

  clearCallbacksInternal(): void {
    this.tx(() => this.sql.exec("DELETE FROM __resonate_v1_callback_internal"));
  }

  getInternal(id: string): PromiseRecord | undefined {
    const r = this.first<PromiseRow>("SELECT * FROM __resonate_v1_promise_internal WHERE id = ?", id);
    return r ? recordOf(r) : undefined;
  }

  getExternal(id: string): PromiseRecord | undefined {
    const r = this.first<PromiseRow>("SELECT * FROM __resonate_v1_promise_external WHERE id = ?", id);
    return r ? recordOf(r) : undefined;
  }

  getTask(): TaskRecord | undefined {
    const r = this.first<TaskRow>(`SELECT ${TASK_COLS} FROM __resonate_v1_task WHERE id = 1`);
    return r ? taskOf(r) : undefined;
  }

  acquireTask(now: number, leaseMs: number): boolean {
    return this.tx(
      () =>
        this.first(
          `UPDATE __resonate_v1_task
           SET state = 'acquired', retry_timeout_at = NULL, lease_timeout_at = ?
           WHERE id = 1 AND state = 'pending' AND retries < retry_limit
           RETURNING 1`,
          now + leaseMs,
        ) !== undefined,
    );
  }

  heartbeatTask(now: number, leaseMs: number): boolean {
    return this.tx(
      () =>
        this.first(
          `UPDATE __resonate_v1_task
           SET lease_timeout_at = ?
           WHERE id = 1 AND state = 'acquired'
           RETURNING 1`,
          now + leaseMs,
        ) !== undefined,
    );
  }

  suspendTask(): void {
    this.tx(() =>
      this.sql.exec(
        `UPDATE __resonate_v1_task
         SET state = 'suspended', retries = 0, retry_timeout_at = NULL, lease_timeout_at = NULL, last_error = NULL
         WHERE id = 1 AND state = 'acquired'`,
      ),
    );
  }

  resumeTask(now: number): boolean {
    return this.tx(
      () =>
        this.first(
          `UPDATE __resonate_v1_task
           SET state = 'pending', retry_timeout_at = ?
           WHERE id = 1 AND state = 'suspended'
           RETURNING 1`,
          now,
        ) !== undefined,
    );
  }

  releaseTask(now: number, reason: string): TaskRecord | undefined {
    return this.tx(() => {
      const cur = this.getTask();
      if (!cur || cur.state === "fulfilled" || cur.state === "halted") return cur;
      const nextRetries = cur.retries + 1;
      const exhausted = nextRetries >= cur.retryLimit;
      const row = this.first<TaskRow>(
        `UPDATE __resonate_v1_task
         SET state = ?1, retries = ?2, retry_timeout_at = ?3, lease_timeout_at = NULL, last_error = ?4
         WHERE id = 1 AND state NOT IN ('fulfilled', 'halted')
         RETURNING ${TASK_COLS}`,
        exhausted ? "halted" : "pending",
        nextRetries,
        exhausted ? null : now + backoffMs(cur.retries),
        reason,
      );
      return row ? taskOf(row) : this.getTask();
    });
  }

  haltTask(reason?: string): { halted: boolean; task?: TaskRecord } {
    return this.tx(() => {
      const row = this.first<TaskRow>(
        `UPDATE __resonate_v1_task
         SET state = 'halted', retry_timeout_at = NULL, lease_timeout_at = NULL, last_error = COALESCE(?, last_error)
         WHERE id = 1 AND state NOT IN ('fulfilled', 'halted')
         RETURNING ${TASK_COLS}`,
        reason ?? null,
      );
      return row ? { halted: true, task: taskOf(row) } : { halted: false, task: this.getTask() };
    });
  }

  continueTask(now: number): { continued: boolean; task?: TaskRecord } {
    return this.tx(() => {
      const root = this.getInternal(this.origin);
      if (!root || root.state !== "pending") return { continued: false, task: this.getTask() };
      const row = this.first<TaskRow>(
        `UPDATE __resonate_v1_task
         SET state = 'pending', retries = 0, retry_timeout_at = ?, lease_timeout_at = NULL, last_error = NULL
         WHERE id = 1 AND state = 'halted'
         RETURNING ${TASK_COLS}`,
        now,
      );
      if (!row) return { continued: false, task: this.getTask() };
      this.sql.exec("UPDATE __resonate_v1_promise_internal SET attempts = 0, next_attempt_at = NULL, last_error = NULL WHERE state = 'pending'");
      return { continued: true, task: taskOf(row) };
    });
  }

  scheduleRetry(id: string, nextAttemptAt: number | null, lastError: string): void {
    this.tx(() =>
      this.sql.exec(
        "UPDATE __resonate_v1_promise_internal SET attempts = attempts + 1, next_attempt_at = ?2, last_error = ?3 WHERE id = ?1 AND state = 'pending'",
        id,
        nextAttemptAt,
        lastError,
      ),
    );
  }

  claimOutbox(now: number): { entries: OutboxEntry[]; wake: boolean } {
    return this.tx(() => {
      const rows = this.all<OutboxRow>(
        `SELECT key, kind, address, payload, attempts FROM __resonate_v1_outbox
         WHERE ${OUTBOX_READY} AND next_attempt_at <= ?
         ORDER BY next_attempt_at ASC, key ASC`,
        now,
      );
      const entries: OutboxEntry[] = [];
      let wake = false;
      for (const r of rows) {
        const payload = JSON.parse(r.payload) as { id?: string };
        if (r.attempts >= this.maxOutboxAttempts) {
          this.confirmOutbox(r.key);
          if (payload.id && (r.kind === "create" || r.kind === "registerCallback")) {
            if (this.settlePromiseExternal(payload.id, "rejected", "Outbox delivery exhausted", now)) wake = true;
          }
          continue;
        }
        const nextAttempts = r.attempts + 1;
        const nextAt = now + backoffMs(r.attempts);
        this.sql.exec("UPDATE __resonate_v1_outbox SET attempts = ?, next_attempt_at = ? WHERE key = ?", nextAttempts, nextAt, r.key);
        entries.push({ key: r.key, kind: r.kind, address: r.address, payload, exhausted: nextAttempts >= this.maxOutboxAttempts });
      }
      return { entries, wake };
    });
  }

  confirmOutbox(key: string): void {
    this.tx(() => this.sql.exec("UPDATE __resonate_v1_outbox SET state = 2, next_attempt_at = NULL WHERE key = ?", key));
  }

  expire(now: number) {
    return this.tx(() => {
      const due = this.all<{ id: string }>(
        "SELECT id FROM __resonate_v1_promise_internal WHERE state = 'pending' AND timeout_at <= ?",
        now,
      );
      const settled: PromiseRecord[] = [];
      let wake = false;
      for (const { id } of due) {
        const result = this.settlePromiseInternal(id, "rejected_timedout", undefined, now);
        settled.push(result.promise!);
        if (result.wake) wake = true;
      }
      return { settled, wake };
    });
  }

  sweep(now: number, canCollect = true) {
    return this.tx(() => {
      const expiry = this.expire(now);
      let wake = expiry.wake;
      let taskChanged = wake || expiry.settled.some((p) => p.id === this.origin);
      const dueRetries = this.all<{ id: string }>(
        `UPDATE __resonate_v1_promise_internal
         SET next_attempt_at = NULL
         WHERE state = 'pending' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?
         RETURNING id`,
        now,
      );
      for (const r of dueRetries) {
        this.consumeCallbackInternal(r.id);
        if (this.resumeTask(now)) taskChanged = true;
        if (this.getTask()?.state !== "halted") wake = true;
      }

      const task = this.getTask();
      if (task) {
        if (task.state === "acquired" && task.leaseTimeoutAt !== undefined && task.leaseTimeoutAt <= now) {
          this.releaseTask(now, "Task lease expired");
          taskChanged = true;
        } else if (task.state === "pending" && task.retryTimeoutAt !== undefined && task.retryTimeoutAt <= now) {
          wake = true;
        }
      }

      let collected = false;
      const root = canCollect ? this.getInternal(this.origin) : undefined;
      if (
        root &&
        root.state !== "pending" &&
        root.settledAt !== undefined &&
        root.settledAt + this.retentionMs <= now &&
        this.first(`SELECT 1 FROM __resonate_v1_outbox WHERE ${OUTBOX_READY} LIMIT 1`) === undefined
      ) {
        for (const t of ["promise_internal", "promise_external", "callback_internal", "callback_external", "outbox", "task"]) {
          this.sql.exec(`DELETE FROM __resonate_v1_${t}`);
        }
        collected = true;
      }
      return { settled: expiry.settled, wake, collected, taskChanged };
    });
  }

  nextAlarm(): number | undefined {
    const r = this.first<Record<string, number | null>>(
      `SELECT
         (SELECT MIN(timeout_at) FROM __resonate_v1_promise_internal WHERE state = 'pending') AS a,
         (SELECT MIN(next_attempt_at) FROM __resonate_v1_promise_internal WHERE state = 'pending' AND next_attempt_at IS NOT NULL) AS b,
         (SELECT MIN(next_attempt_at) FROM __resonate_v1_outbox WHERE ${OUTBOX_READY}) AS c,
         (SELECT retry_timeout_at FROM __resonate_v1_task WHERE state = 'pending' AND retry_timeout_at IS NOT NULL) AS d,
         (SELECT lease_timeout_at FROM __resonate_v1_task WHERE state = 'acquired' AND lease_timeout_at IS NOT NULL) AS e,
         (SELECT settled_at + ?2 FROM __resonate_v1_promise_internal
          WHERE id = ?1 AND state <> 'pending' AND settled_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM __resonate_v1_outbox WHERE ${OUTBOX_READY})) AS f`,
      this.origin,
      this.retentionMs,
    );
    if (!r) return undefined;
    const vals = Object.values(r).filter((v): v is number => v !== null);
    return vals.length ? Math.min(...vals) : undefined;
  }

  spans(): { traceId: string; spans: Span[] } {
    const internal = this.all<PromiseRow>("SELECT * FROM __resonate_v1_promise_internal ORDER BY created_at ASC, id ASC").map(recordOf);
    const external = this.all<PromiseRow>("SELECT * FROM __resonate_v1_promise_external ORDER BY created_at ASC, id ASC").map(recordOf);
    const root = internal.find((p) => p.id === this.origin);
    const traceId = root?.tags["resonate:trace"] ?? this.origin;
    const spans: Span[] = [];

    for (const p of internal) {
      const isRoot = p.id === this.origin;
      const func = (p.param as { func?: string } | undefined)?.func;
      const kind: SpanKind =
        p.tags["resonate:timer"] === "true"
          ? "sleep"
          : p.tags["resonate:external"] === "true"
            ? "promise"
            : isRoot && func
              ? "workflow"
              : "run";
      spans.push({
        traceId,
        spanId: p.id,
        parentSpanId: isRoot ? p.tags["resonate:parent"] : parentOf(p.id),
        operation: kind === "workflow" ? (func ?? "workflow") : kind,
        kind,
        state: p.state,
        startTime: p.createdAt,
        finishTime: p.settledAt,
        param: p.param,
        value: p.value,
        tags: p.tags,
        attempts: p.attempts,
        lastError: p.lastError,
      });
    }

    for (const p of external) {
      const func = (p.param as { func?: string } | undefined)?.func;
      const target = p.tags["resonate:target"];
      const peerBinding = target?.startsWith("do://") ? target.slice(5) : undefined;
      spans.push({
        traceId: p.tags["resonate:trace"] ?? traceId,
        spanId: `${this.origin}->${p.id}`,
        parentSpanId: p.tags["resonate:parent"] ?? this.origin,
        peerSpanId: p.id,
        peerBinding,
        operation: func ?? "rpc",
        kind: "rpc",
        state: p.state,
        startTime: p.createdAt,
        finishTime: p.settledAt,
        param: p.param,
        value: p.value,
        tags: p.tags,
      });
    }

    spans.sort((a, b) => a.startTime - b.startTime || a.spanId.localeCompare(b.spanId));
    return { traceId, spans };
  }

  private all<T>(q: string, ...args: unknown[]): T[] {
    return this.sql.exec(q, ...args).toArray() as T[];
  }

  private first<T>(q: string, ...args: unknown[]): T | undefined {
    return this.all<T>(q, ...args)[0];
  }

  private fulfillTask(): void {
    this.sql.exec("DELETE FROM __resonate_v1_snapshot");
    this.sql.exec(
      `UPDATE __resonate_v1_task
       SET state = 'fulfilled', retries = 0, retry_timeout_at = NULL, lease_timeout_at = NULL
       WHERE id = 1 AND state <> 'fulfilled'`,
    );
  }

  private consumeCallbackInternal(awaitedId: string): boolean {
    return this.first("DELETE FROM __resonate_v1_callback_internal WHERE awaited_id = ? RETURNING 1", awaitedId) !== undefined;
  }

  private enqueueCallbacksExternal(promise: PromiseRecord, now: number): void {
    const cbs = this.all<{ address: string }>("DELETE FROM __resonate_v1_callback_external WHERE awaited_id = ? RETURNING address", promise.id);
    for (const cb of cbs) {
      this.enqueueOutbox(`execute:${promise.id}:${cb.address}`, "execute", cb.address, { promise }, now);
    }
  }

  private enqueueOutbox(key: string, kind: OutboxKind, address: string, payload: unknown, now: number): void {
    this.sql.exec(
      `INSERT OR IGNORE INTO __resonate_v1_outbox (key, kind, address, payload, state, next_attempt_at, attempts)
       VALUES (?, ?, ?, ?, 1, ?, 0)`,
      key,
      kind,
      address,
      JSON.stringify(payload),
      now,
    );
  }
}
