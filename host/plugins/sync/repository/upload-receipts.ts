import type { DatabaseHandle, StorageService } from '../../../platform/storage/api.ts';
import { assertNoUnconfirmedUploadInDatabase, hasUploadReceiptsInDatabase, uploadReceiptScope } from '../../../platform/storage/upload-receipts.ts';
import { errnoCode } from '../../../platform/paths/io-error.ts';
import { fs } from '../src/local-runtime.ts';
import { tableExists } from './sqlite-values.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';
import { unresolvedUploadKeyMatches, unresolvedUploadKeys } from './conflicts.ts';
import type { EngineChange } from '../src/change-payload.ts';

export function hasUploadReceipts(local: StorageService, device: string) {
  return hasUploadReceiptsInDatabase(local.database('sync_state'), device);
}

/** Replacing a slot invalidates every local writer, including an old or missing device identity. */
export function assertNoUnconfirmedUpload(local: StorageService): void {
  const path = local.pathOf('sync_state');
  let file;
  try { file = fs.lstatSync(path); }
  catch (error) {
    if (errnoCode(error) !== 'ENOENT') throw error;
    // The mobile SQLite pool is visible to existsSync, but not lstatSync.
    if (!fs.existsSync(path)) return;
  }
  if (file && (!file.isFile() || file.size === 0)) throw new Error('同步状态库异常，无法核实本机上传回执');
  const reader = local.openFile(path, { profile: { readonly: true }, mustExist: true, createParentDirs: false });
  try { assertNoUnconfirmedUploadInDatabase(reader); }
  finally { local.close(reader); }
}

export function uploadReceiptStore(local: StorageService, device: string) {
  const scope = uploadReceiptScope(device);
  const db = local.database('sync_state');
  const saved = tableExists(db, 'legacy_processed_key')
    ? db.all<{ object_key: string }>('SELECT object_key FROM legacy_processed_key WHERE instance_id=?', [scope])
    : [];
  const verified = new Map<string, Set<string>>();
  let recovered: readonly EngineChange[] | undefined;
  return {
    scope,
    saved,
    amend(original: string, amended: string) {
      return db.transaction(tx => {
        tx.run('UPDATE legacy_processed_key SET object_key=? WHERE instance_id=? AND object_key=?', [amended, scope, original]);
        return Boolean(tx.get('SELECT 1 FROM legacy_processed_key WHERE instance_id=? AND object_key=?', [scope, amended]));
      });
    },
    verified(raw: string, changes: readonly EngineChange[], exactSources = false) {
      if (exactSources) recovered = changes;
      verified.set(raw, new Set(changes.filter(row => row.change_log_id != null).map(uploadLogKey)));
    },
    /** Called after the current upload, manifest and first receipt pass succeeded.
     * A historical positive log alone cannot establish which instance saw the delete. */
    finishDeletedResource(uploaded: readonly EngineChange[]) {
      const sources = recovered;
      if (!sources || verified.size !== 2 || saved.length !== 1) return;
      const raw = saved[0]!.object_key;
      const settled = db.transaction(state => {
        // The first pass must have released every receipt except this original.
        if (!state.get(`SELECT 1 FROM legacy_processed_key WHERE instance_id=?1 AND object_key=?2
          AND (SELECT count(*) FROM legacy_processed_key)=1`, [scope, raw])) return false;
        return local.database('vfs').transaction(tx => {
          const pending: EngineChange[] = [];
          for (const source of sources) {
            const log = tx.get<{ sync_version: number | bigint }>(
              `SELECT sync_version FROM __change_log WHERE id=?1 AND table_name=?2 AND record_id=?3
               AND upper(operation)=?4 AND changed_at=?5`,
              [source.change_log_id!, source.table_name, source.record_id, source.operation.toUpperCase(), source.changed_at]);
            if (!log || log.sync_version < 0) return false;
            if (Number(log.sync_version) === 0) pending.push(source);
          }
          const [insert, update] = pending;
          if (pending.length !== 2 || insert?.operation !== 'Insert' || update?.operation !== 'Update'
            || insert.record_id !== update.record_id || !pending.every(row => row.table_name === 'resources'
              && isJsonObject(row.data) && row.data.id === row.record_id && row.data.deleted_at == null)) return false;
          const id = insert.record_id;
          const matches = uploaded.filter(row => row.database_name === 'vfs' && row.table_name === 'resources' && row.record_id === id);
          const deletion = matches[0];
          if (matches.length !== 1 || deletion?.operation !== 'Delete' || !deletion.hard_delete || deletion.change_log_id == null
            || ![...verified].some(([key, ids]) => key !== raw && ids.has(uploadLogKey(deletion)))) return false;
          if (!tableExists(tx, 'resources') || tx.get('SELECT 1 FROM resources WHERE id=?1', [id])
            || unresolvedUploadKeyMatches(unresolvedUploadKeys(tx), 'resources', id)) return false;
          const rows = tx.all<{ id: string; op: string; version: number | bigint }>(
            `SELECT CAST(id AS TEXT) AS id, upper(operation) AS op, sync_version AS version
             FROM __change_log WHERE table_name='resources' AND record_id=?1 AND (id>=?2 OR sync_version=0)
             ORDER BY id`, [id, insert.change_log_id!]);
          if (rows.length !== 3 || rows[0]!.id !== String(insert.change_log_id) || rows[1]!.id !== String(update.change_log_id)
            || rows[2]!.id !== String(deletion.change_log_id) || rows[2]!.op !== 'DELETE' || !(rows[2]!.version > 0)) return false;
          // These writes were superseded. Do not give them a new publication timestamp.
          const retired = tx.run('DELETE FROM __change_log WHERE id IN (?1, ?2) AND sync_version=0',
            [insert.change_log_id!, update.change_log_id!]);
          if (retired.changes !== 2) throw new Error('核销资源变更时日志已变化');
          return true;
        }, { behavior: 'immediate' });
      }, { behavior: 'immediate' });
      if (settled) this.finish();
    },
    /** A journal entry can expand into several rows, even across shards.
     * Preserve receipts for deferred or only partially acknowledged entries. */
    finish() {
      if (!verified.size) return;
      const pending = new Set<string>();
      for (const name of ['vfs', 'mistakes', 'chat_v2', 'llm_usage'] as const) {
        const ids = new Set<string>();
        for (const keys of verified.values()) {
          for (const key of keys) if (key.startsWith(name + '/')) ids.add(key.slice(name.length + 1));
        }
        if (ids.size) collectPending(local.database(name), name, [...ids], pending);
      }
      db.transaction(tx => {
        for (const [key, ids] of verified) {
          if ([...ids].some(id => pending.has(id))) continue;
          tx.run('DELETE FROM legacy_processed_key WHERE instance_id=? AND object_key=?', [scope, key]);
        }
      });
    },
  };
}

export function uploadLogKey(row: EngineChange) {
  return (row.database_name ?? 'vfs') + '/' + row.change_log_id;
}

function collectPending(db: DatabaseHandle, name: string, ids: string[], pending: Set<string>) {
  for (let start = 0; start < ids.length; start += 500) {
    const chunk = ids.slice(start, start + 500);
    const rows = db.all<{ id: string }>(
      `SELECT CAST(id AS TEXT) AS id FROM __change_log WHERE sync_version=0 AND id IN (${chunk.map(() => '?').join(',')})`, chunk);
    for (const row of rows) pending.add(name + '/' + row.id);
  }
}
