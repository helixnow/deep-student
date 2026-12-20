import { expect, it } from 'vitest';
import { orderedChangesForApply } from '../repository/apply-order.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { snapshotUploadBatches } from '../src/snapshot-batches.ts';

function row(table_name: string, record_id: string, fields: Record<string, string> = {}): EngineChange {
  return { database_name: 'vfs', table_name, record_id, operation: 'Insert',
    changed_at: '2025-06-10', data: { id: record_id, ...fields } };
}

it.each(['folders', 'questions', 'todo_items'])('orders a deep child-first %s tree across shards and during replay', table => {
  const rows = Array.from({ length: 5000 }, (_, i) =>
    row(table, String(i), i === 4999 ? {} : { parent_id: String(i + 1) }));
  const batches = snapshotUploadBatches(rows, 1000);
  expect(batches.map(batch => batch.length)).toEqual([1000, 1000, 1000, 1000, 1000]);
  const expected = rows.map(item => item.record_id).reverse();
  expect(batches.flat().map(item => item.record_id)).toEqual(expected);
  expect(orderedChangesForApply(rows).map(item => item.record_id)).toEqual(expected);
});

it('publishes the question group and blob before a peer can see their dependent records', () => {
  const group = row('qbank_groups', 'group', { exam_id: 'exam' });
  const question = row('questions', 'q', { exam_id: 'exam', group_id: 'group' });
  const exam = row('exam_sheets', 'exam');
  expect(snapshotUploadBatches([exam, question, group], 2)).toEqual([[exam, group], [question]]);
  const blob = row('blobs', 'blob');
  const body = row('resources', 'body');
  const file = row('files', 'file', { resource_id: 'body', blob_hash: 'blob' });
  expect(snapshotUploadBatches([file, body, blob], 2)).toEqual([[body, blob], [file]]);
});

it('keeps current insight text and evidence together without joining cards via shared bodies or relations', () => {
  const group = (id: string) => [
    row('insights', id, { current_revision_id: 'r-' + id }),
    row('insight_revisions', 'r-' + id, { insight_id: id, resource_id: 'body' }),
    row('insight_evidence', 'e-' + id, { insight_id: id, revision_id: 'r-' + id }),
  ];
  const body = row('resources', 'body');
  const relation = row('insight_relations', 'link', { from_id: 'a', to_id: 'b' });
  const a = group('a'), b = group('b');
  expect(snapshotUploadBatches([body, ...a, ...b, relation], 3)).toEqual([[body], a, b, [relation]]);
});
