import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SyncQuarantineRow } from '@/api/dataGovernance';
import { SyncQuarantinePanel, sortQuarantineRetryTargets } from '../SyncQuarantinePanel';

const mockDiscardQuarantine = vi.hoisted(() => vi.fn());
const mockRetryQuarantine = vi.hoisted(() => vi.fn());
const mockListQuarantine = vi.hoisted(() => vi.fn());
const mockNotify = vi.hoisted(() => vi.fn());

vi.mock('@/api/dataGovernance', () => ({
  listQuarantine: mockListQuarantine,
  discardQuarantine: mockDiscardQuarantine,
  retryQuarantine: mockRetryQuarantine,
}));
vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: mockNotify,
}));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isSmallScreen: false }) }));
vi.mock('@/hooks/useRefreshOnReturn', () => ({ useRefreshOnReturn: vi.fn() }));
vi.mock('../../settingsTabPrimitives', () => ({
  GroupTitle: ({ actions }: { actions: React.ReactNode }) => <div>{actions}</div>,
}));
vi.mock('react-i18next', () => {
  const t = (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}:${JSON.stringify(opts)}` : key;
  return { useTranslation: () => ({ t }), initReactI18next: { type: '3rdParty', init: () => {} } };
});
vi.mock('@/components/ui/DsButton', () => ({
  DsButton: ({ className, children, onClick, disabled }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    className?.includes('h-7') ? null : <button onClick={onClick} disabled={disabled}>{children}</button>,
}));

function makeRow(
  overrides: Partial<SyncQuarantineRow> & Pick<SyncQuarantineRow, 'id' | 'table_name' | 'operation'>,
): SyncQuarantineRow {
  return {
    database_name: 'vfs',
    source_device_id: 'dev_remote',
    source_seq: Number(overrides.id),
    record_id: `rec_${overrides.id}`,
    error: 'FOREIGN KEY constraint failed',
    attempts: 1,
    first_seen: '2026-12-25T10:00:00Z',
    last_attempt: '2026-12-25T10:00:00Z',
    ...overrides,
  };
}

describe('SyncQuarantinePanel dependency-safe Retry All', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('clears DESC [2:resources Delete, 1:exam_sheets Delete] in a single Retry All click without hitting resources FK first', async () => {
    // listQuarantine returns DESC display order: 2:resources appears BEFORE 1:exam_sheets.
    let remaining: SyncQuarantineRow[] = [
      makeRow({ id: 2, table_name: 'resources', operation: 'Delete', record_id: 'exam_1' }),
      makeRow({ id: 1, table_name: 'exam_sheets', operation: 'Delete', record_id: 'exam_1' }),
    ];
    let examSheetDeleted = false;
    const callOrder: Array<[string, number | string]> = [];

    mockListQuarantine.mockImplementation(async () => [...remaining]);
    mockRetryQuarantine.mockImplementation(async (dbName: string, id: number | string) => {
      callOrder.push([dbName, id]);
      if (id === 1) {
        examSheetDeleted = true;
        remaining = remaining.filter((r) => r.id !== 1);
        return true;
      }
      if (id === 2) {
        // Simulates real SQLite FK: resources delete fails if exam_sheets has not been deleted first.
        if (!examSheetDeleted) return false;
        remaining = remaining.filter((r) => r.id !== 2);
        return true;
      }
      return false;
    });

    render(<SyncQuarantinePanel />);

    fireEvent.click(await screen.findByText('data:governance.quarantine_retry_all'));
    fireEvent.click(await screen.findByText('common:actions.retry'));

    await waitFor(() => {
      expect(screen.getByText('data:governance.quarantine_empty')).toBeTruthy();
    });

    // Must retry 1:exam_sheets BEFORE 2:resources on the first pass.
    expect(callOrder).toEqual([
      ['vfs', 1],
      ['vfs', 2],
    ]);
    expect(mockNotify).toHaveBeenCalledWith(
      'success',
      'data:governance.quarantine_retry_all_success:{"success":2,"failed":0}',
    );
  });

  it('also clears cross-bundle out-of-order deletes (id=1 resources, id=2 exam_sheets, id=3 questions) in one pass', async () => {
    let remaining: SyncQuarantineRow[] = [
      makeRow({ id: 3, table_name: 'questions', operation: 'Delete', record_id: 'q_1' }),
      makeRow({ id: 2, table_name: 'exam_sheets', operation: 'Delete', record_id: 'exam_1' }),
      makeRow({ id: 1, table_name: 'resources', operation: 'Delete', record_id: 'exam_1' }),
    ];
    let questionDeleted = false;
    let examSheetDeleted = false;
    const callOrder: Array<number | string> = [];

    mockListQuarantine.mockImplementation(async () => [...remaining]);
    mockRetryQuarantine.mockImplementation(async (_db: string, id: number | string) => {
      callOrder.push(id);
      if (id === 3) {
        questionDeleted = true;
        remaining = remaining.filter((r) => r.id !== 3);
        return true;
      }
      if (id === 2) {
        if (!questionDeleted) return false;
        examSheetDeleted = true;
        remaining = remaining.filter((r) => r.id !== 2);
        return true;
      }
      if (id === 1) {
        if (!examSheetDeleted) return false;
        remaining = remaining.filter((r) => r.id !== 1);
        return true;
      }
      return false;
    });

    render(<SyncQuarantinePanel />);

    fireEvent.click(await screen.findByText('data:governance.quarantine_retry_all'));
    fireEvent.click(await screen.findByText('common:actions.retry'));

    await waitFor(() => {
      expect(screen.getByText('data:governance.quarantine_empty')).toBeTruthy();
    });

    expect(callOrder).toEqual([3, 2, 1]);
  });

  it('sorts upserts parent-first, deletes child-first, and tie-breaks same-rank rows by id ASC', () => {
    const descUpserts = [
      makeRow({ id: 30, table_name: 'answer_submissions', operation: 'Insert' }),
      makeRow({ id: 20, table_name: 'questions', operation: 'Insert' }),
      makeRow({ id: 10, table_name: 'exam_sheets', operation: 'Insert' }),
      makeRow({ id: 5, table_name: 'resources', operation: 'Insert' }),
    ];
    expect(sortQuarantineRetryTargets(descUpserts).map((r) => `${r.id}:${r.table_name}`)).toEqual([
      '5:resources',
      '10:exam_sheets',
      '20:questions',
      '30:answer_submissions',
    ]);

    const sameTableDesc = [
      makeRow({ id: 12, table_name: 'notes', operation: 'Update' }),
      makeRow({ id: 3, table_name: 'notes', operation: 'Update' }),
      makeRow({ id: 9, table_name: 'notes', operation: 'Update' }),
    ];
    expect(sortQuarantineRetryTargets(sameTableDesc).map((r) => r.id)).toEqual([3, 9, 12]);
  });
});
