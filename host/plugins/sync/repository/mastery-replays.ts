import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { dbJsonEquals, isJsonObject, parseJsonLossless } from '../../../platform/util/lossless-json.ts';
import { removed, type EngineChange } from '../src/change-payload.ts';
import type { LearnerProfileMerger } from '../src/field-merge.ts';
import { keyOf } from './apply-shared.ts';
import { markConflictResolved } from './conflicts.ts';
import { tableHasColumn } from './sqlite-values.ts';

const profile = '__learner_profile__';
const history = '__learner_profile_history__';

/** A concurrent review can update both reserved notes on each device.
 * Require both original documents on both branches, written by the mastery
 * service, before letting the merged event ledger refresh the local pair. */
export function prepareMasteryReplay(db: SqlExecutor, changes: readonly EngineChange[],
  validate: LearnerProfileMerger['isAutomaticProfileHistory']) {
  if (!validate || !changes.some(row => row.table_name === 'mastery_events' && !removed(row))) return;
  const notes = changes.filter(row => row.table_name === 'notes' && isJsonObject(row.data)
    && (row.data.title === profile || row.data.title === history));
  const first = notes[0];
  if (notes.length !== 2 || !first?.source_device_id || !first.source_seq) return;
  const sameBatch = (row: EngineChange) => row.source_device_id === first.source_device_id && row.source_seq === first.source_seq;
  const ids = notes.map(row => row.record_id);
  if (notes.some(row => row.operation !== 'Update' || !sameBatch(row))
      || changes.some(row => row.table_name === 'notes' && ids.includes(row.record_id) && removed(row))) return;
  if (!tableHasColumn(db, 'note_document_revisions', 'restored_from_version_id')
      || !tableHasColumn(db, 'note_history_retention', 'max_edit_versions')
      || !tableHasColumn(db, 'notes', 'props') || !tableHasColumn(db, 'folders', 'parent_id')
      || !tableHasColumn(db, 'folder_items', 'deleted_at')) return;

  const heads = db.all<{ id: string; title: string; folder: string; revision: string }>(`
    SELECT n.id,n.title,f.id AS folder,
      (SELECT version_id FROM note_document_revisions WHERE note_id=n.id ORDER BY seq DESC LIMIT 1) AS revision
    FROM notes n JOIN folder_items i ON i.item_id=n.id AND i.item_type='note' AND i.deleted_at IS NULL
    JOIN folders f ON f.id=i.folder_id AND f.deleted_at IS NULL AND f.title='__system__'
    JOIN folders root ON root.id=f.parent_id AND root.deleted_at IS NULL AND root.parent_id IS NULL
    WHERE n.id IN (?1,?2) AND n.deleted_at IS NULL AND n.tags='["_system"]' AND n.props IS NULL`, ids);
  if (heads.length !== 2 || heads[0]!.folder !== heads[1]!.folder || !heads.some(row => row.title === profile)
      || !heads.some(row => row.title === history) || heads.some(row => !row.revision)) return;

  const resolve = (afterId: bigint, applied: ReadonlySet<string>): boolean => {
    if (!changes.some(row => row.table_name === 'mastery_events' && sameBatch(row) && !removed(row)
          && applied.has(keyOf(row.table_name, row.record_id)))
        || db.pluck("SELECT 1 FROM __sync_conflicts WHERE table_name='mastery_events' AND resolved_at IS NULL LIMIT 1")) return false;
    const rows = db.all<{ id: number; record_id: string; side: string; data_json: string }>(
      `SELECT id,record_id,side,data_json FROM __sync_conflicts WHERE table_name='notes'
        AND record_id IN (?1,?2) AND resolved_at IS NULL`, ids);
    // Never consume an older decision, a third writer or a partial pair.
    if (rows.length !== 4 || rows.some(row => BigInt(row.id) <= afterId)) return false;
    const local = new Map<string, string>(), cloud = new Map<string, string>();
    for (const head of heads) {
      const body = (side: string) => {
        const row = rows.find(r => r.record_id === head.id && r.side === side);
        const value = row && parseJsonLossless(row.data_json);
        if (!isJsonObject(value) || value.id !== head.id || value.title !== head.title
            || value.deleted_at != null || typeof value.content_md !== 'string') return;
        const { content_md, resource_id, updated_at, local_version, ...metadata } = value;
        return { content: content_md, metadata };
      };
      const left = body('local'), right = body('cloud');
      if (!left || !right || !dbJsonEquals(left.metadata, right.metadata)) return false;
      const remote = changes.find(row => row.table_name === 'note_document_revisions' && sameBatch(row)
          && !removed(row) && isJsonObject(row.data) && row.data.version_id === row.record_id
          && row.data.note_id === head.id && row.data.source === 'mastery' && row.data.content_md === right.content);
      if (!remote || left.content === right.content) return false;
      // Require immutable siblings. The next automatic refresh must also fit
      // in the user's history budget without evicting either original.
      if (!db.pluck(`
        SELECT 1 FROM note_document_revisions l
        JOIN note_document_revisions r ON r.note_id=l.note_id AND r.title=l.title
          AND r.parent_version_id=l.parent_version_id
        JOIN note_document_revisions base ON base.version_id=l.parent_version_id AND base.note_id=l.note_id
        JOIN note_history_retention policy ON policy.id=1
        WHERE l.note_id=?1 AND l.title=?2 AND l.version_id=?3 AND r.version_id=?4
          AND l.source='mastery' AND r.source='mastery' AND l.content_md=?5 AND r.content_md=?6
          AND l.restored_from_version_id IS NULL AND r.restored_from_version_id IS NULL
          AND (policy.max_edit_versions IS NULL OR policy.max_edit_versions > (
            SELECT COUNT(*) FROM note_document_revisions
            WHERE note_id=l.note_id AND seq>=MIN(l.seq,r.seq) AND source IN ('edit','mastery') AND pinned=0))`,
        [head.id, head.title, head.revision, remote.record_id, left.content, right.content])) return false;
      local.set(head.title, left.content);
      cloud.set(head.title, right.content);
    }
    if (!validate(local.get(profile)!, local.get(history)!) || !validate(cloud.get(profile)!, cloud.get(history)!)) return false;
    const now = new Date().toISOString();
    for (const row of rows) markConflictResolved(db, BigInt(row.id), 'notes', row.record_id, now, 'archived_remote_revision');
    return true;
  };
  return { ids, resolve };
}
