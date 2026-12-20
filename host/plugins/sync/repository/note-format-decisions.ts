import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { applySingleChange } from './apply-record.ts';
import { getDefaultNoteHistory } from './apply-shared.ts';
import { computeResolvedClock, ensurePendingChangeLog } from './conflict-copy.ts';
import { markConflictResolved, unresolvedSnapshots } from './conflicts.ts';
import { getRecordData, recordsSemanticallyEqualForSync } from './record-data.ts';
import { tableHasColumn } from './sqlite-values.ts';

const table = 'note_document_formats';
const knownColumns = ['note_id', 'content_format', 'format_version', 'serializer_version', 'baseline_version_id', 'updated_at'];
const mismatch = '[E_SYNC_NOTE_FORMAT_CONFLICT] 请先处理同一笔记的正文冲突，再选择与正文一致的格式。';

function readBody(tx: SqlExecutor, id: string) {
  return tx.get<{ resource_id: string; data: string | null }>(
    `SELECT n.resource_id, r.data FROM notes n JOIN resources r ON r.id=n.resource_id WHERE n.id=?1`, [id]);
}

/** A standalone format choice or an old rollback must also suit the live
 * body. Use the editor's parser, including explicitly enabled capabilities. */
export function validateNoteFormatDecision(tx: SqlExecutor, id: string, selected?: DbJson | null): void {
  const validate = getDefaultNoteHistory()?.validateBodyFormat;
  if (!validate || !tableHasColumn(tx, 'note_document_revisions', 'version_id')) return;
  if (selected !== undefined && pairedNoteFormat(tx, id, 'keep_local')) throw new Error(mismatch);
  const format = selected === undefined ? getRecordData(tx, table, id, 'note_id') : selected;
  if (format == null) return;
  const body = readBody(tx, id);
  if (!body) return;
  if (typeof body.data !== 'string') throw new Error(mismatch);
  try { validate(id, body.data, format); }
  catch { throw new Error(mismatch); }
}

/** Only bind the two derived formats when each one belongs to a known
 * conflict side. A later title/favorite change may repeat the same body. */
export function pairedNoteFormat(tx: SqlExecutor, id: string, resolution: string) {
  const matches = getDefaultNoteHistory()?.matchesInferredFormat;
  if (!matches || !['keep_local', 'keep_cloud', 'keep_both'].includes(resolution)
      || !tableHasColumn(tx, 'note_document_revisions', 'version_id')) return;
  const formats = unresolvedSnapshots(tx, table, id);
  if (formats.length !== 2) return;
  const notes = unresolvedSnapshots(tx, 'notes', id);
  const [pair] = formats;
  if (!pair?.winning_device_id || !pair.losing_device_id || pair.winning_device_id === pair.losing_device_id
      || formats.some(row => row.winning_device_id !== pair.winning_device_id || row.losing_device_id !== pair.losing_device_id)) return;
  const hasCloudPair = (other: string | null) => other != null && notes.some(row => row.side === 'cloud'
    && row.winning_device_id === pair.winning_device_id && row.losing_device_id === other);
  // The same local snapshot is deduplicated across comparisons. The first
  // writer to conflict on the title need not be the one to repeat the format.
  // Both comparisons must be present and all versions must agree below.
  if (!hasCloudPair(pair.losing_device_id) || !notes.some(row => row.side === 'local'
      && row.winning_device_id === pair.winning_device_id && hasCloudPair(row.losing_device_id))) return;
  const side = (name: 'local' | 'cloud') => {
    const source = formats.find(row => row.side === name);
    if (!source) return;
    const variants = notes.filter(row => row.side === name).map(row => parseJsonLossless(row.data_json));
    const note = variants[0];
    if (!isJsonObject(note) || typeof note.resource_id !== 'string' || typeof note.content_md !== 'string'
        || variants.some(row => !isJsonObject(row) || row.id !== id || row.deleted_at != null
          || row.resource_id !== note.resource_id || row.content_md !== note.content_md)) return;
    const format = parseJsonLossless(source.data_json);
    if (!isJsonObject(format) || Object.keys(format).some(key => !knownColumns.includes(key))) return;
    const baseline = format.baseline_version_id;
    if (baseline != null && (typeof baseline !== 'string' || !tx.pluck(
      'SELECT 1 FROM note_document_revisions WHERE note_id=?1 AND version_id=?2', [id, baseline]))) return;
    // A migration baseline belongs to its note; it is not a property of the
    // Markdown parser. Verify its owner above, and retain the actual pointer.
    try {
      if (!matches(id, note.content_md, { ...format, baseline_version_id: null })) return;
    } catch { return; }
    return { body: note.content_md, resource: note.resource_id, format };
  };
  const local = side('local');
  const cloud = side('cloud');
  if (!local || !cloud || local.format.content_format === cloud.format.content_format) return;
  const before = getRecordData(tx, table, id, 'note_id');
  const live = readBody(tx, id);
  if (!before || !recordsSemanticallyEqualForSync(before, local.format)
      || live?.resource_id !== local.resource || live.data !== local.body) return;

  const selected = resolution === 'keep_local' ? local : cloud;
  return {
    before,
    apply(now: string) {
      if (readBody(tx, id)?.data !== selected.body) throw new Error(mismatch);
      const clock = computeResolvedClock(tx, table, id, [before, local.format, cloud.format, { updated_at: now }]);
      if (!applySingleChange(tx, {
        operation: 'Update', changed_at: clock.now, database_name: 'vfs', table_name: table,
        record_id: id, data: { ...selected.format, updated_at: clock.now },
      }, 'note_id', true, false, { deviceId: '' }, true)) throw new Error(mismatch);
      ensurePendingChangeLog(tx, table, id, 'UPDATE', clock.now);
      for (const row of formats) {
        if (markConflictResolved(tx, row.id, table, id, now, resolution) !== 1) throw new Error(mismatch);
      }
    },
  };
}
