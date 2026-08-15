import { Database } from "bun:sqlite";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
import type { PendingRecord, PendingState, TaskRecord, TaskStatus } from "../types";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id           TEXT PRIMARY KEY,
  chat_id      INTEGER NOT NULL,
  user_id      INTEGER NOT NULL,
  project_slug TEXT NOT NULL,
  status       TEXT NOT NULL,
  spec         TEXT NOT NULL,
  branch       TEXT,
  worktree     TEXT,
  pr_url       TEXT,
  error        TEXT,
  created_at   INTEGER NOT NULL,
  started_at   INTEGER,
  finished_at  INTEGER
);

CREATE TABLE IF NOT EXISTS pending (
  id           TEXT PRIMARY KEY,
  chat_id      INTEGER NOT NULL,
  user_id      INTEGER NOT NULL,
  message_id   INTEGER,
  state        TEXT NOT NULL,
  request_json TEXT NOT NULL,
  triage_json  TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_user ON rate_events (user_id, at);
CREATE INDEX IF NOT EXISTS idx_pending_chat ON pending (chat_id, state);
`;

export class Store {
  private readonly db: Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ---- offset de long polling ----

  getOffset(): number {
    const row = this.db
      .query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?")
      .get("update_offset");
    return row ? Number(row.value) : 0;
  }

  setOffset(offset: number): void {
    this.db.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [
      "update_offset",
      String(offset),
    ]);
  }

  // ---- rate limit ----

  /** Cuenta los pedidos del usuario en la última hora y registra el actual. */
  recordAndCountHourly(userId: number, now: number): number {
    this.db.run("DELETE FROM rate_events WHERE at < ?", [now - 3_600_000]);
    this.db.run("INSERT INTO rate_events (user_id, at) VALUES (?, ?)", [userId, now]);
    const row = this.db
      .query<{ n: number }, [number, number]>(
        "SELECT COUNT(*) AS n FROM rate_events WHERE user_id = ? AND at >= ?",
      )
      .get(userId, now - 3_600_000);
    return row?.n ?? 0;
  }

  // ---- tareas ----

  createTask(task: TaskRecord): void {
    this.db.run(
      `INSERT INTO tasks (id, chat_id, user_id, project_slug, status, spec, branch, worktree, pr_url, error, created_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        task.id,
        task.chat_id,
        task.user_id,
        task.project_slug,
        task.status,
        task.spec,
        task.branch,
        task.worktree,
        task.pr_url,
        task.error,
        task.created_at,
        task.started_at,
        task.finished_at,
      ],
    );
  }

  updateTask(
    id: string,
    patch: Partial<Pick<TaskRecord, "status" | "branch" | "worktree" | "pr_url" | "error" | "started_at" | "finished_at">>,
  ): void {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (entries.length === 0) return;
    const sql = `UPDATE tasks SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`;
    this.db.run(sql, [...entries.map(([, value]) => value as string | number | null), id]);
  }

  getTask(id: string): TaskRecord | null {
    return (
      this.db.query<TaskRecord, [string]>("SELECT * FROM tasks WHERE id = ?").get(id) ?? null
    );
  }

  countByStatus(status: TaskStatus): number {
    const row = this.db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM tasks WHERE status = ?")
      .get(status);
    return row?.n ?? 0;
  }

  /** Al arrancar, cualquier tarea que quedó en vuelo murió con el proceso anterior. */
  markInterruptedTasks(now: number): number {
    const result = this.db.run(
      "UPDATE tasks SET status = 'failed', error = 'el proceso de mandado se reinició', finished_at = ? WHERE status IN ('running', 'queued')",
      [now],
    );
    return result.changes;
  }

  // ---- pedidos pendientes de confirmación ----

  createPending(record: PendingRecord): void {
    this.db.run(
      `INSERT INTO pending (id, chat_id, user_id, message_id, state, request_json, triage_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.chat_id,
        record.user_id,
        record.message_id,
        record.state,
        record.request_json,
        record.triage_json,
        record.created_at,
      ],
    );
  }

  getPending(id: string): PendingRecord | null {
    return (
      this.db.query<PendingRecord, [string]>("SELECT * FROM pending WHERE id = ?").get(id) ?? null
    );
  }

  /** El pendiente más reciente de ese chat esperando una corrección por texto. */
  findAwaitingCorrection(chatId: number): PendingRecord | null {
    return (
      this.db
        .query<PendingRecord, [number]>(
          "SELECT * FROM pending WHERE chat_id = ? AND state = 'awaiting_correction' ORDER BY created_at DESC LIMIT 1",
        )
        .get(chatId) ?? null
    );
  }

  setPendingState(id: string, state: PendingState): void {
    this.db.run("UPDATE pending SET state = ? WHERE id = ?", [state, id]);
  }

  deletePending(id: string): void {
    this.db.run("DELETE FROM pending WHERE id = ?", [id]);
  }

  purgeStalePending(olderThan: number): void {
    this.db.run("DELETE FROM pending WHERE created_at < ?", [olderThan]);
  }
}
