import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecordConflictRow } from '@/api/dataGovernance';

const mocks = vi.hoisted(() => ({
  listRecordConflicts: vi.fn(),
  countRecordConflicts: vi.fn(),
  resolveRecordConflict: vi.fn(),
  purgeResolvedConflicts: vi.fn(),
  listSyncSnapshotBatches: vi.fn(),
}));

vi.mock('@/api/dataGovernance', () => ({
  listRecordConflicts: mocks.listRecordConflicts,
  countRecordConflicts: mocks.countRecordConflicts,
  resolveRecordConflict: mocks.resolveRecordConflict,
  purgeResolvedConflicts: mocks.purgeResolvedConflicts,
  listSyncSnapshotBatches: mocks.listSyncSnapshotBatches,
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/utils/unifiedDialogs', () => ({
  unifiedConfirm: vi.fn(() => true),
}));

import { notifyLearningSync } from '@/events/learningSync';
import RecordConflictsPanel from '@/features/settings/components/data-governance/RecordConflictsPanel';

function makePair(recordId: string, baseId: number, titleLocal: string, titleCloud: string): RecordConflictRow[] {
  return [
    {
      id: baseId,
      database_name: 'vfs',
      table_name: 'todo_items',
      record_id: recordId,
      side: 'local',
      data_json: JSON.stringify({ id: recordId, title: titleLocal }),
      winning_device_id: 'dev-a',
      losing_device_id: null,
      detected_at: '2026-12-25 08:00:00',
      resolved_at: null,
      resolution: null,
    },
    {
      id: baseId + 1,
      database_name: 'vfs',
      table_name: 'todo_items',
      record_id: recordId,
      side: 'cloud',
      data_json: JSON.stringify({ id: recordId, title: titleCloud }),
      winning_device_id: 'dev-b',
      losing_device_id: null,
      detected_at: '2026-12-25 08:00:01',
      resolved_at: null,
      resolution: null,
    },
  ];
}

function findConflictCard(db: string, table: string, recordId: string): Element | null {
  const expectedKey = JSON.stringify([db, table, recordId]);
  return (
    Array.from(document.querySelectorAll('[data-conflict-key]')).find(
      (el) => el.getAttribute('data-conflict-key') === expectedKey,
    ) ?? null
  );
}

describe('RecordConflictsPanel learning-sync refresh (B12-08 §4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listSyncSnapshotBatches.mockResolvedValue([]);
    mocks.resolveRecordConflict.mockResolvedValue(undefined);
  });

  it('replaces card A with card B on same-count 1->1 external learning sync, transitions 1->0, coalesces bursts, and cleans up on unmount', async () => {
    let activeRows: RecordConflictRow[] = makePair('todo-A', 10, 'Task A Local', 'Task A Cloud');
    mocks.listRecordConflicts.mockImplementation(async () => activeRows);
    mocks.countRecordConflicts.mockImplementation(async () => ({
      per_database: activeRows.length ? { vfs: { groups: 1, rows: activeRows.length } } : {},
      total_groups: activeRows.length ? 1 : 0,
      total_rows: activeRows.length,
    }));

    const view = render(<RecordConflictsPanel refreshSignal={0} />);

    // Initial load shows card A.
    await waitFor(() => {
      expect(findConflictCard('vfs', 'todo_items', 'todo-A')).not.toBeNull();
    });

    // External swap 1 -> 1 (A resolved externally, B created) with unchanged refreshSignal=0.
    mocks.listRecordConflicts.mockClear();
    activeRows = makePair('todo-B', 20, 'Task B Local', 'Task B Cloud');
    await act(async () => {
      notifyLearningSync();
      notifyLearningSync('vfs');
    });

    await waitFor(() => {
      expect(findConflictCard('vfs', 'todo_items', 'todo-B')).not.toBeNull();
      expect(findConflictCard('vfs', 'todo_items', 'todo-A')).toBeNull();
    });
    // Same-tick burst coalesced to a single list reload.
    expect(mocks.listRecordConflicts).toHaveBeenCalledTimes(1);

    // Transition 1 -> 0 via external learning sync clears card B.
    activeRows = [];
    await act(async () => {
      notifyLearningSync('vfs');
    });
    await waitFor(() => {
      expect(findConflictCard('vfs', 'todo_items', 'todo-B')).toBeNull();
    });

    // Unmount stops listening to onLearningSync.
    view.unmount();
    mocks.listRecordConflicts.mockClear();
    await act(async () => {
      notifyLearningSync('vfs');
    });
    expect(mocks.listRecordConflicts).not.toHaveBeenCalled();
  });

  it('deduplicates its own resolution refreshAll() without firing a second refresh from its self-dispatched notifyLearningSync', async () => {
    let activeRows: RecordConflictRow[] = makePair('todo-self', 30, 'Self Local', 'Self Cloud');
    mocks.listRecordConflicts.mockImplementation(async () => activeRows);
    mocks.countRecordConflicts.mockImplementation(async () => ({
      per_database: activeRows.length ? { vfs: { groups: 1, rows: activeRows.length } } : {},
      total_groups: activeRows.length ? 1 : 0,
      total_rows: activeRows.length,
    }));
    mocks.resolveRecordConflict.mockImplementation(async () => {
      activeRows = [];
    });

    render(<RecordConflictsPanel refreshSignal={0} />);
    await waitFor(() => {
      expect(findConflictCard('vfs', 'todo_items', 'todo-self')).not.toBeNull();
    });

    mocks.listRecordConflicts.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '采用云端' }));

    await waitFor(() => {
      expect(mocks.resolveRecordConflict).toHaveBeenCalledTimes(1);
      expect(mocks.listRecordConflicts).toHaveBeenCalledTimes(1);
    });
    // Allow microtasks to drain and confirm no duplicate second refreshAll occurred.
    await act(async () => {});
    expect(mocks.listRecordConflicts).toHaveBeenCalledTimes(1);
  });
});
