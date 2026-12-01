import type { DatabaseHandle, SqlExecutor, StorageService } from '../../../platform/storage/api.ts';
import { resolve } from '../../../platform/util/path.ts';
import { isJsonObject, parseJsonLossless, stringifyJsonLossless } from '../../../platform/util/lossless-json.ts';
import { parseSyncChange, type EngineChange } from '../src/change-payload.ts';
import { localRuntime } from '../src/local-runtime.ts';
import { conflictUploadKeys } from './conflicts.ts';
import { ambiguousLegacyEditId, logicalSyncRecordKey, resolveLegacyCompositeUpsertId, tableColumnNames, tableExists } from './sqlite-values.ts';

interface HeadCommit {
  keys: ReadonlySet<string>;
  finished: Promise<void>;
}

const byHandle = new WeakMap<DatabaseHandle, Set<HeadCommit>>();
const byPath = new Map<string, Set<HeadCommit>>();
type PendingRecords = Map<string, ReadonlySet<string>>;
let pendingByHandle = new WeakMap<DatabaseHandle, PendingRecords>();
const pendingByPath = new Map<string, PendingRecords>();

export function v5DatabasePath(path: string): string | undefined {
  if (!path || path === ':memory:') return undefined;
  try { return localRuntime().realpathSync?.(path) ?? resolve(path); }
  catch { return resolve(path); }
}

type RecordCandidate = Pick<EngineChange, 'table_name' | 'record_id' | 'data'> & { operation?: EngineChange['operation'] };

function recordKeys(change: RecordCandidate): string[] {
  const table = change.table_name;
  const id = change.operation === 'Delete' ? change.record_id
    : resolveLegacyCompositeUpsertId(table, change.record_id, change.data);
  const keys = [logicalSyncRecordKey(table, id), logicalSyncRecordKey(table, change.record_id)];
  const projection = ambiguousLegacyEditId(table, id);
  if (projection !== undefined) keys.push(logicalSyncRecordKey(table, projection));
  return keys;
}

function commitKeys(change: EngineChange): string[] {
  const keys = recordKeys(change);
  if (change.table_name === 'notes' && isJsonObject(change.data) && typeof change.data.resource_id === 'string') {
    keys.push(logicalSyncRecordKey('resources', change.data.resource_id));
  }
  return keys;
}

function hasHeadCommitTable(db: SqlExecutor): boolean {
  return Boolean(db.pluck("SELECT 1 FROM sqlite_master WHERE type='table' AND name='__sync_v5_unconfirmed_head_records'"));
}

export function syncV5HeadCommitRecords(
  db: DatabaseHandle, repoId: string, pending: ReadonlyMap<string, readonly EngineChange[]>, persist: boolean,
): void {
  const byHead = new Map([...pending].map(([head, changes]) => [head, new Set(changes.flatMap(commitKeys))]));
  const keys = new Set([...byHead.values()].flatMap(group => [...group]));
  const update = <K>(index: {
    get(key: K): PendingRecords | undefined;
    set(key: K, value: PendingRecords): unknown;
    delete(key: K): boolean;
  }, key: K) => {
    const repos = index.get(key) ?? new Map();
    if (keys.size) repos.set(repoId, keys);
    else repos.delete(repoId);
    if (repos.size) index.set(key, repos);
    else index.delete(key);
  };
  const path = v5DatabasePath(db.path);
  if (path === undefined) update(pendingByHandle, db);
  else update(pendingByPath, path);
  if (!persist || (!keys.size && !hasHeadCommitTable(db))) return;
  db.transaction(tx => {
    tx.exec(`CREATE TABLE IF NOT EXISTS __sync_v5_unconfirmed_head_records(
      record_key TEXT NOT NULL, head_key TEXT NOT NULL, PRIMARY KEY(record_key,head_key));`);
    for (const row of tx.all<{ record_key: string; head_key: string }>(
      'SELECT record_key,head_key FROM __sync_v5_unconfirmed_head_records WHERE substr(head_key,1,length(?1))=?1',
      [`sync-v5/${repoId}/heads/`],
    )) {
      if (!byHead.get(row.head_key)?.delete(row.record_key)) {
        tx.run('DELETE FROM __sync_v5_unconfirmed_head_records WHERE record_key=? AND head_key=?',
          [row.record_key, row.head_key]);
      }
    }
    for (const [head, missing] of byHead) {
      for (const key of missing) tx.run('INSERT INTO __sync_v5_unconfirmed_head_records VALUES(?,?)', [key, head]);
    }
  }, { behavior: 'immediate' });
}

export function guardV5HeadCommit(changesByDb: ReadonlyMap<DatabaseHandle, readonly EngineChange[]>): () => void {
  let finish!: () => void;
  const finished = new Promise<void>(resolveCommit => { finish = resolveCommit; });
  const releases: Array<() => void> = [];
  const register = <K extends DatabaseHandle | string>(
    index: { get(key: K): Set<HeadCommit> | undefined; set(key: K, value: Set<HeadCommit>): unknown; delete(key: K): boolean },
    key: K,
    commit: HeadCommit,
  ) => {
    const commits = index.get(key) ?? new Set<HeadCommit>();
    commits.add(commit);
    index.set(key, commits);
    releases.push(() => {
      commits.delete(commit);
      if (!commits.size) index.delete(key);
    });
  };
  for (const [db, changes] of changesByDb) {
    const path = v5DatabasePath(db.path);
    const commit = { keys: new Set(changes.flatMap(commitKeys)), finished };
    register(byHandle, db, commit);
    if (path !== undefined) register(byPath, path, commit);
  }
  return () => {
    for (const release of releases) release();
    finish();
  };
}

export function activeV5HeadCommit(database: string | DatabaseHandle): Promise<void> | undefined {
  const key = byPath.size ? v5DatabasePath(typeof database === 'string' ? database : database.path) : undefined;
  const commits = key === undefined
    ? typeof database === 'string' ? undefined : byHandle.get(database)
    : byPath.get(key);
  if (commits) return Promise.all([...commits].map(commit => commit.finished)).then(() => undefined);
}

export function v5HeadCommitHoldCheck(db: SqlExecutor, handle = db): (change: RecordCandidate) => boolean {
  const database = 'path' in handle ? handle as DatabaseHandle : undefined;
  const local = database && byHandle.get(database);
  const path = database && (byPath.size || pendingByPath.size) ? v5DatabasePath(database.path) : undefined;
  const file = path === undefined ? undefined : byPath.get(path);
  const pending = path === undefined ? database && pendingByHandle.get(database) : pendingByPath.get(path);
  const durable = hasHeadCommitTable(db) && Boolean(db.get('SELECT 1 FROM __sync_v5_unconfirmed_head_records LIMIT 1'));
  if (!local && !file && !pending && !durable) return () => false;
  const commits = [...new Set([...(local ?? []), ...(file ?? [])])];
  const pendingKeys = [...(pending?.values() ?? [])];
  const matches = (key: string) => commits.some(commit => commit.keys.has(key))
    || pendingKeys.some(keys => keys.has(key))
    || (durable && Boolean(db.get('SELECT 1 FROM __sync_v5_unconfirmed_head_records WHERE record_key=? LIMIT 1', [key])));
  return change => {
    if (recordKeys(change).some(matches)) return true;
    if (change.table_name !== 'notes' && change.table_name !== 'resources') return false;
    const related = conflictUploadKeys(db, [{ ...change, data_json: stringifyJsonLossless(change.data) }]);
    return [...related].some(matches);
  };
}

export function isRecordHeldByV5HeadCommit(db: SqlExecutor, change: RecordCandidate, handle = db): boolean {
  return v5HeadCommitHoldCheck(db, handle)(change);
}

export function resetV5HeadCommitMemoryForTests(): void {
  pendingByHandle = new WeakMap();
  pendingByPath.clear();
}

export function hydrateV5HeadCommitFromState(
  storage: Pick<StorageService, 'pathOf' | 'openFile' | 'close'> & Partial<Pick<StorageService, 'database'>>,
  databaseName: string,
  targetDb: DatabaseHandle,
): void {
  let stateDb: DatabaseHandle | undefined;
  let shouldClose = false;
  try { stateDb = storage.database?.('sync_state'); } catch { stateDb = undefined; }
  if (!stateDb) {
    let statePath: string | undefined;
    try { statePath = storage.pathOf('sync_state'); } catch { statePath = undefined; }
    if (!statePath || !localRuntime().existsSync?.(statePath)) return;
    try {
      stateDb = storage.openFile(statePath, { profile: 'plain' });
      shouldClose = true;
    } catch {
      return;
    }
  }
  try {
    if (!tableExists(stateDb, '__sync_v5_runtime_ops')) return;
    const cols = tableColumnNames(stateDb, '__sync_v5_runtime_ops');
    const attempted = new Set<string>();
    const rows: Array<{ repo: string; device: string; incarnation: string; seq: string; payload: string }> = [];
    if (cols.includes('head_attempted')) {
      for (const row of stateDb.all<{ repo: string; device: string; incarnation: string; seq: string; payload: string }>(
        'SELECT repo,device,incarnation,seq,payload FROM __sync_v5_runtime_ops WHERE published=0 AND head_attempted=1',
      )) {
        attempted.add(`${row.repo}\u001f${row.device}\u001f${row.incarnation}\u001f${row.seq}`);
        rows.push(row);
      }
    }
    for (const legacyTable of ['__sync_v5_unconfirmed_heads', '__sync_v5_head_intents']) {
      if (!tableExists(stateDb, legacyTable)) continue;
      for (const entry of stateDb.all<{ repo: string; device: string; commit_json: string }>(
        `SELECT repo,device,commit_json FROM ${legacyTable}`,
      )) {
        const parsed = JSON.parse(entry.commit_json) as { ops?: Array<{ incarnationId: string; seq: string }> };
        for (const op of parsed.ops ?? []) {
          const id = `${entry.repo}\u001f${entry.device}\u001f${op.incarnationId}\u001f${op.seq}`;
          if (attempted.has(id)) continue;
          const found = stateDb.get<{ payload: string }>(
            'SELECT payload FROM __sync_v5_runtime_ops WHERE repo=? AND device=? AND incarnation=? AND seq=? AND published=0',
            [entry.repo, entry.device, op.incarnationId, op.seq],
          );
          if (found) {
            attempted.add(id);
            rows.push({ repo: entry.repo, device: entry.device, incarnation: op.incarnationId, seq: op.seq, payload: found.payload });
          }
        }
      }
    }
    const headsByRepo = new Map<string, Map<string, EngineChange[]>>();
    if (tableExists(stateDb, '__sync_v5_runtime_state')) {
      for (const { repo } of stateDb.all<{ repo: string }>('SELECT DISTINCT repo FROM __sync_v5_runtime_state')) {
        headsByRepo.set(repo, new Map());
      }
    }
    for (const row of rows) {
      const parsed = parseJsonLossless(row.payload);
      if (!isJsonObject(parsed) || typeof parsed.change !== 'string') continue;
      const change = parseSyncChange(parsed.change);
      if ((change.database_name ?? 'vfs') !== databaseName) continue;
      const byHead = headsByRepo.get(row.repo) ?? new Map<string, EngineChange[]>();
      const headKey = `sync-v5/${row.repo}/heads/${row.device}_${row.incarnation}.json`;
      const batch = byHead.get(headKey) ?? [];
      batch.push(change);
      byHead.set(headKey, batch);
      headsByRepo.set(row.repo, byHead);
    }
    for (const [repo, byHead] of headsByRepo) {
      syncV5HeadCommitRecords(targetDb, repo, byHead, true);
    }
  } finally {
    if (shouldClose) storage.close(stateDb);
  }
}
