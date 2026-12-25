import type { SqlExecutor } from '../storage/api.ts';

export interface BatchDiagnostic {
  key: string;
  code: string;
  attempts: number;
}

/** Only deterministic item errors may be isolated. Never persist an exception message or payload. */
export class BatchItemError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

interface Cursor {
  last_key: string | null;
  pending_key: string | null;
  attempts: number;
  completed: number;
  isolated: number;
}

interface BatchOptions {
  conn: SqlExecutor;
  /** Stable identity of one immutable input snapshot and operation. */
  job: string;
  maxAttempts?: number;
  onCommitted?: (key: string, processed: number) => void;
}

interface KeyedBatch<T> extends BatchOptions {
  /** Return the strict successor in a stable order. Read keys only. */
  next: (after: string | null) => string | undefined;
  /** May await I/O. Called only after the attempt is durable. */
  read: (key: string) => T | Promise<T>;
  /** Synchronous writes on this connection only. They commit together with the cursor. */
  apply: (item: T, key: string) => void;
}

function ensureTables(conn: SqlExecutor): void {
  conn.exec(`CREATE TABLE IF NOT EXISTS __batch_cursors (
    job TEXT PRIMARY KEY, last_key TEXT, pending_key TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 0, isolated INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS __batch_diagnostics (
    job TEXT NOT NULL, item_key TEXT NOT NULL, code TEXT NOT NULL, attempts INTEGER NOT NULL,
    PRIMARY KEY (job, item_key)
  )`);
}

export function batchDiagnostics(conn: SqlExecutor, job: string): BatchDiagnostic[] {
  return conn.all<BatchDiagnostic>(
    'SELECT item_key AS key, code, attempts FROM __batch_diagnostics WHERE job=?1 ORDER BY item_key', [job]);
}

export function recordBatchDiagnostic(conn: SqlExecutor, job: string, diagnostic: BatchDiagnostic): void {
  conn.run(`INSERT INTO __batch_diagnostics(job,item_key,code,attempts) VALUES(?1,?2,?3,?4)
    ON CONFLICT(job,item_key) DO UPDATE SET code=excluded.code, attempts=excluded.attempts`,
  [job, diagnostic.key, diagnostic.code, diagnostic.attempts]);
}

export function forgetBatch(conn: SqlExecutor, job: string): void {
  conn.run('DELETE FROM __batch_cursors WHERE job=?1', [job]);
  conn.run('DELETE FROM __batch_diagnostics WHERE job=?1', [job]);
}

function atomic(conn: SqlExecutor, write: () => void): void {
  if (conn.inTransaction) throw new Error('Batch requires an idle connection');
  conn.exec('BEGIN IMMEDIATE');
  try {
    write();
    conn.exec('COMMIT');
  } catch (error) {
    if (conn.inTransaction !== false) conn.exec('ROLLBACK');
    throw error;
  }
}

// A second caller must not count a live reader waiting for I/O as a crash.
const running = new WeakMap<SqlExecutor, Set<string>>();

/** Single writer per database. Restart with the same job to retry the interrupted item. */
export async function runKeyedBatch<T>(batch: KeyedBatch<T>): Promise<Cursor> {
  const { conn, job, maxAttempts = 3 } = batch;
  if (!job || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error('Invalid batch options');
  if (conn.inTransaction) throw new Error('Batch requires an idle connection');
  const jobs = running.get(conn) ?? new Set<string>();
  if (jobs.has(job)) throw new Error('Batch already running');
  running.set(conn, jobs);
  jobs.add(job);
  try {
    ensureTables(conn);
    conn.run('INSERT OR IGNORE INTO __batch_cursors(job) VALUES(?1)', [job]);
    for (;;) {
      const cursor = conn.one<Cursor>(
        'SELECT last_key,pending_key,attempts,completed,isolated FROM __batch_cursors WHERE job=?1', [job]);
      const key = cursor.pending_key ?? batch.next(cursor.last_key);
      if (key === undefined) return cursor;
      if (key === cursor.last_key) throw new Error('Batch key did not advance');
      const exhausted = cursor.attempts >= maxAttempts;
      const attempts = cursor.attempts + (exhausted ? 0 : 1);
      if (!exhausted) {
        conn.run('UPDATE __batch_cursors SET pending_key=?2,attempts=?3 WHERE job=?1', [job, key, attempts]);
      }
      const finish = (code?: string) => {
        if (code !== undefined) recordBatchDiagnostic(conn, job, { key, code, attempts });
        const result = conn.run(`UPDATE __batch_cursors SET last_key=?2,pending_key=NULL,attempts=0,
          completed=completed+?4,isolated=isolated+?5 WHERE job=?1 AND pending_key=?2 AND attempts=?3`,
        [job, key, attempts, code === undefined ? 1 : 0, code === undefined ? 0 : 1]);
        if (result.changes !== 1) throw new Error('Batch attempt superseded');
      };
      if (exhausted) {
        atomic(conn, () => finish('interrupted'));
      } else {
        try {
          const item = await batch.read(key);
          atomic(conn, () => {
            const result: unknown = batch.apply(item, key);
            if (result instanceof Promise) throw new Error('Batch writes must be synchronous');
            finish();
          });
        } catch (error) {
          if (error instanceof BatchItemError) {
            atomic(conn, () => finish(error.code));
          } else {
            // A reported operational failure is retryable. Only abrupt exits consume the crash budget.
            conn.run(`UPDATE __batch_cursors SET attempts=attempts-1
              WHERE job=?1 AND pending_key=?2 AND attempts=?3`, [job, key, attempts]);
            throw error;
          }
        }
      }
      batch.onCommitted?.(key, cursor.completed + cursor.isolated + 1);
    }
  } finally {
    jobs.delete(job);
  }
}

interface TextBatch extends BatchOptions {
  table: string;
  /** Unique, indexed, non-null TEXT key. */
  keyColumn: string;
  bodyColumn: string;
  /** Optional discriminator for mixed text/JSON inputs. Defaults to JSON. */
  kindColumn?: string;
  apply: (value: unknown, key: string, original: string) => void;
}

function identifier(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('Invalid batch identifier');
  return `"${name}"`;
}

/** Keyset pagination projects only the key. No JSON functions or large values in the sort. */
export function runTextBatch(batch: TextBatch): Promise<Cursor> {
  const { conn } = batch;
  const table = identifier(batch.table);
  const key = identifier(batch.keyColumn);
  const body = identifier(batch.bodyColumn);
  const kind = batch.kindColumn ? identifier(batch.kindColumn) : "'json'";
  return runKeyedBatch({
    ...batch,
    next: after => after === null
      ? conn.pluck<string>(`SELECT ${key} FROM ${table} ORDER BY ${key} LIMIT 1`)
      : conn.pluck<string>(`SELECT ${key} FROM ${table} WHERE ${key}>?1 ORDER BY ${key} LIMIT 1`, [after]),
    read(id) {
      const row = conn.get<{ raw: string; kind: string }>(
        `SELECT ${body} AS raw,${kind} AS kind FROM ${table} WHERE ${key}=?1`, [id]);
      if (typeof row?.raw !== 'string') throw new BatchItemError('missing_text');
      const { raw } = row;
      if (row.kind === 'text') return { value: raw, raw };
      if (row.kind !== 'json') throw new BatchItemError('unknown_kind');
      try {
        return { value: JSON.parse(raw) as unknown, raw };
      } catch (error) {
        if (error instanceof SyntaxError) throw new BatchItemError('invalid_json');
        throw error;
      }
    },
    apply: ({ value, raw }, id) => batch.apply(value, id, raw),
  });
}
