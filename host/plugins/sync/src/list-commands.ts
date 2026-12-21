import { CommandError } from '../../../kernel/api.ts';
import type { StorageService } from '../../../platform/storage/api.ts';
import type { RecordConflictRow as WireRecordConflictRow, SyncQuarantineRow } from '../api.ts';
import {
  listQuarantineRows,
  listUnresolvedConflictRows,
  type QuarantineRow, type RecordConflictRow,
} from '../repository/conflicts.ts';
import { forEachSyncDatabase, hasSyncTable } from '../repository/query-databases.ts';
import { tableExists } from '../repository/sqlite-values.ts';
import { projectAnswerDecisions } from '../repository/answer-decisions.ts';
import { compareUtf8 } from '../../../platform/util/portable.ts';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

function compareTextDescending(left: string, right: string): number {
  return compareUtf8(right, left);
}

/** commands_sync.rs:4168-4229. */
export function listQuarantine(storage: StorageService, limit?: number | null, offset?: number | null): SyncQuarantineRow[] {
  const cappedLimit = Math.min(limit ?? 200, 2000);
  const start = offset ?? 0;
  const out: Array<QuarantineRow & { database_name: string }> = [];
  forEachSyncDatabase(storage, (db, name) => {
    if (!tableExists(db, '__sync_quarantine')) return;
    // Rows awaiting an owner decision are hidden by the conflict table.
    hasSyncTable(db, '__sync_conflicts');
    try {
      for (const row of listQuarantineRows(db)) out.push({ ...row, database_name: name });
    } catch (error) {
      throw new CommandError(message(error));
    }
  });
  out.sort((left, right) => compareTextDescending(left.last_attempt, right.last_attempt) || compareIdDescending(left.id, right.id));
  return out.slice(start, start + cappedLimit).map(row => ({
    ...row, id: Number.isSafeInteger(Number(row.id)) ? Number(row.id) : String(row.id),
    source_seq: Number(row.source_seq), attempts: Number(row.attempts),
  }));
}

/** commands_sync.rs:4407-4501. Pagination counts (database, table, record) groups. */
export function listRecordConflicts(storage: StorageService, limit?: number | null, offset?: number | null): WireRecordConflictRow[] {
  const cappedLimit = Math.min(limit ?? 200, 2000);
  const start = offset ?? 0;
  const out: Array<RecordConflictRow & { database_name: string }> = [];
  forEachSyncDatabase(storage, (db, name) => {
    if (!hasSyncTable(db, '__sync_conflicts')) return;
    try {
      const rows = listUnresolvedConflictRows(db, { verify: true });
      const visible = name === 'vfs' ? projectAnswerDecisions(db, rows) : rows;
      for (const row of visible) out.push({ ...row, database_name: name });
    } catch (error) {
      throw new CommandError(message(error));
    }
  });
  out.sort((left, right) => compareTextDescending(left.detected_at, right.detected_at) || compareIdDescending(left.id, right.id));

  const groups = new Map<string, number>();
  return out.filter(row => {
    const key = JSON.stringify([row.database_name, row.table_name, row.record_id]);
    const index = groups.get(key) ?? groups.size;
    groups.set(key, index);
    return index >= start && index < start + cappedLimit;
  }).map(row => ({ ...row, id: Number(row.id) }));
}

function compareIdDescending(a: bigint, b: bigint): number { return a < b ? 1 : a > b ? -1 : 0; }

/** commands_sync.rs:1429-1460: the batch API is disabled before touching any database. */
export function resolveConflicts(strategy: string, cloudManifestJson: string, beforeStrategy?: () => void): never {
  if (strategy !== '' || cloudManifestJson !== '') {
    throw new CommandError(
      '批量清单级冲突接口已停用，因为它只生成记录 ID、不会提交数据库或云端变更。请使用 data_governance_list_record_conflicts 和 data_governance_resolve_record_conflict 逐条裁决。',
    );
  }
  beforeStrategy?.();
  throw new CommandError(`未知的合并策略: ${strategy}。可选值: keep_local, use_cloud, keep_latest, manual`);
}
