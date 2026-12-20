import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';
import { recordDeletionState, removed, reviewOwner, type EngineChange } from '../src/change-payload.ts';
import { checkPendingRecordDecisions } from './conflicts.ts';
import { concurrentReviews, isReviewRow } from './review-conflicts.ts';
import { localHasUnsyncedChange } from './conflict-resolver.ts';
import { getRecordData } from './record-data.ts';
import { upsertBlockedByDeleteVersion } from './apply-record.ts';
import { tableHasColumn } from './sqlite-values.ts';
import { hasPendingCascadeEdit } from './cascade-guard.ts';

/** A transfer contains pending changes only. It cannot reconstruct a
 * missing parent or prove that historical reviews were included. */
export function checkOfflineImport(db: SqlExecutor, changes: readonly EngineChange[], deviceId: string) {
  checkPendingRecordDecisions(db, changes);
  if (hasPendingCascadeEdit(db, changes)) {
    throw new Error('[E_SYNC_IMPORT_DELETE_CONFLICT] 导入文件与本机的删除操作可能使下级记录丢失。请先分别备份，在保有新内容的设备核对并另存后再处理。');
  }
  const review = changes.filter(isReviewRow);
  if (review.length && tableHasColumn(db, 'fsrs_card_states', 'anki_card_id')) {
    const { purged, active } = concurrentReviews(db, review);
    if (purged.size || active.size) {
      throw new Error('[E_SYNC_REVIEW_HISTORY_REQUIRED] 离线文件无法确认卡片及其复习历史。请先在两端分别创建完整备份。');
    }
    const incomplete = () => new Error('[E_SYNC_IMPORT_MISSING_PARENT] 缺少配套制卡任务、卡片或复习记录。请先导入包含原始记录的较早文件，再重试本次导入。');
    const cards = new Map<string, EngineChange>(), states = new Map<string, EngineChange>(), logs = new Map<string, EngineChange>();
    const tasks = new Map<string, EngineChange>();
    for (const row of changes) if (row.table_name === 'document_tasks') tasks.set(row.record_id, row);
    for (const row of review) {
      if (row.table_name === 'anki_cards') cards.set(row.record_id, row);
      if (row.table_name === 'fsrs_card_states') states.set(row.record_id, row);
      if (row.table_name === 'fsrs_review_logs') logs.set(row.record_id, row);
    }
    const available = (table: string, id: string, incoming: EngineChange | undefined) => {
      if (incoming && (removed(incoming) || upsertBlockedByDeleteVersion(db, incoming, 'id', deviceId))) return null;
      return incoming ? incoming.data : getRecordData(db, table, id, 'id');
    };
    for (const change of review) {
      if (removed(change) || !isJsonObject(change.data)) continue;
      if (change.table_name === 'anki_cards' && typeof change.data.task_id === 'string') {
        const id = change.data.task_id;
        const task = available('document_tasks', id, tasks.get(id));
        if (!isJsonObject(task) || task.id !== id || task.deleted_at != null) throw incomplete();
      }
      const owner = reviewOwner(change);
      if (owner) {
        const card = available('anki_cards', owner, cards.get(owner));
        if (!isJsonObject(card) || card.id !== owner || card.deleted_at != null) throw incomplete();
      }
      if (change.table_name === 'fsrs_review_logs' && typeof change.data.card_state_id === 'string') {
        const id = change.data.card_state_id;
        const state = available('fsrs_card_states', id, states.get(id));
        if (!isJsonObject(state) || state.anki_card_id !== owner || state.deleted_at != null) throw incomplete();
      }
      if (change.table_name === 'fsrs7_log_memory') {
        const log = logs.get(change.record_id);
        if (log?.operation === 'Delete' || (!log && !getRecordData(db, 'fsrs_review_logs', change.record_id, 'id'))) throw incomplete();
      }
    }
  }
  const inspectEdits = new Set(['notes', 'resources', 'anki_cards', 'todo_lists', 'todo_items',
    'chat_v2_sessions', 'document_tasks']);
  for (const row of changes) {
    const incoming = recordDeletionState(row);
    const protectedEdit = inspectEdits.has(row.table_name);
    if (!protectedEdit && (incoming === 'active' || !tableHasColumn(db, row.table_name, 'deleted_at'))) continue;
    if (!localHasUnsyncedChange(db, row.table_name, row.record_id)) continue;
    const local = getRecordData(db, row.table_name, row.record_id, 'id');
    const current = local === null ? 'purged' : recordDeletionState({ ...row, operation: 'Update', data: local });
    // Never infer agreement to a permanent purge from another device
    // moving the same retained record into its trash.
    if (current !== incoming && (protectedEdit || current !== 'active')) {
      throw new Error('[E_SYNC_IMPORT_DELETE_CONFLICT] 离线文件与本机存在编辑、删除冲突。请先分别创建完整备份，核对原设备上的内容和删除记录。');
    }
  }
}
