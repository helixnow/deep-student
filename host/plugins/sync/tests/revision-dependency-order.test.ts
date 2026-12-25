import { expect, it } from 'vitest';
import { orderedByDependencies } from '../repository/apply-order.ts';
import type { EngineChange } from '../src/change-payload.ts';

function revision(id: string, parent: string | null, note = 'optics'): EngineChange {
  return {
    database_name: 'vfs',
    table_name: 'note_document_revisions',
    record_id: id,
    operation: 'Insert',
    changed_at: '2026-01-10T09:00:00Z',
    data: { version_id: id, note_id: note, parent_version_id: parent },
  };
}

// Actual parent links from a synthetic migrated note. IDs are independent of edit order.
const rootId = 'nrev_86d863ca57104cc6a8c1e6dc2af572b8';
const secondId = 'nrev_5501e250a54441fa9aa50087f5e5783f';
const thirdId = 'nrev_01a5834ee52d4936b9926484ac0a3f84';
const fourthId = 'nrev_265976037cda4fa989057b26b325509f';
const lastId = 'nrev_3023aad72fc0427fa6106749f578a80e';

it('orders a reversed chain and a mixed batch by ancestry regardless of revision IDs', () => {
  const root = revision(rootId, null);
  const second = revision(secondId, rootId);
  const third = revision(thirdId, secondId);
  const fourth = revision(fourthId, thirdId);
  const last = revision(lastId, fourthId);
  const chain = [root, second, third, fourth, last];
  const peerParent = revision('nrev_7a872581bae741a7ae477f1dfe5d4e30', null, 'waves');
  const peerChild = revision('nrev_3dbb4bb0602040f0b55c5e398eb64637', peerParent.record_id, 'waves');
  const reversed = orderedByDependencies([peerChild, last, fourth, third, second, root, peerParent]);
  const mixed = orderedByDependencies([fourth, root, second, third, last]);
  expect(reversed.filter(row => chain.some(item => item.record_id === row.record_id))).toEqual(chain);
  expect(reversed.filter(row => !chain.some(item => item.record_id === row.record_id))).toEqual([peerParent, peerChild]);
  expect(mixed).toEqual(chain);
});

it('ignores a parent ID that belongs to a different note', () => {
  const child = revision(lastId, thirdId);
  const unrelated = revision(thirdId, null, 'waves');
  expect(orderedByDependencies([child, unrelated])).toEqual([child, unrelated]);
});

it('terminates a revision cycle and emits each row exactly once', () => {
  const unrelated = revision(rootId, null);
  const rows = [unrelated, revision(secondId, thirdId), revision(thirdId, secondId)];
  const ordered = orderedByDependencies(rows);
  expect(ordered).toHaveLength(rows.length);
  expect(ordered[0]).toEqual(unrelated);
  expect(ordered).toEqual(expect.arrayContaining(rows));
});

it('ignores missing and deleted parents and keeps the delete after live revisions', () => {
  const child = revision(fourthId, thirdId);
  const deletion: EngineChange = { ...revision(thirdId, secondId), operation: 'Delete' };
  const orphan = revision(lastId, rootId);
  const unrelated = revision(secondId, null);
  expect(orderedByDependencies([orphan, deletion, child, unrelated]))
    .toEqual([orphan, child, unrelated, deletion]);
});

it('binds children to the parent insert while preserving a separately published pin update', () => {
  const parent = revision(rootId, null);
  const pin: EngineChange = {
    ...parent, operation: 'Update', data: { version_id: rootId, note_id: 'optics', parent_version_id: null, pinned: 1 },
  };
  const child = revision(secondId, rootId);
  expect(orderedByDependencies([child, pin, parent])).toEqual([parent, child, pin]);
  expect(orderedByDependencies([child, pin])).toEqual([pin, child]);
});

it('orders a restoration after its same-note source and current parent but ignores a cross-note copy', () => {
  const head = revision(secondId, rootId);
  const origin = revision(fourthId, rootId);
  const restored: EngineChange = {
    ...revision(thirdId, secondId),
    data: { version_id: thirdId, note_id: 'optics', parent_version_id: secondId, restored_from_version_id: fourthId },
  };
  expect(orderedByDependencies([restored, origin])).toEqual([origin, restored]);
  expect(orderedByDependencies([restored, head, origin])).toEqual([head, origin, restored]);
  const other = revision(fourthId, rootId, 'waves');
  expect(orderedByDependencies([restored, other])).toEqual([restored, other]);
});
