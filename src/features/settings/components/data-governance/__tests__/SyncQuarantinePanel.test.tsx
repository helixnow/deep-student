import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SyncQuarantinePanel } from '../SyncQuarantinePanel';

const mockDiscardQuarantine = vi.hoisted(() => vi.fn());
const mockRetryQuarantine = vi.hoisted(() => vi.fn());
const mockListQuarantine = vi.hoisted(() => vi.fn());
vi.mock('@/api/dataGovernance', () => ({
  listQuarantine: mockListQuarantine,
  discardQuarantine: mockDiscardQuarantine,
  retryQuarantine: mockRetryQuarantine,
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isSmallScreen: true }) }));
vi.mock('@/hooks/useRefreshOnReturn', () => ({ useRefreshOnReturn: vi.fn() }));
vi.mock('../../settingsTabPrimitives', () => ({ GroupTitle: ({ actions }: { actions: React.ReactNode }) => actions }));
vi.mock('react-i18next', () => {
  const t = (key: string, opts?: { count?: number }) => opts?.count ? `${key}:${opts.count}` : key;
  return { useTranslation: () => ({ t }), initReactI18next: { type: '3rdParty', init: () => {} } };
});

// Exercise the batch controls and real confirmation dialog without mounting 1,000 individual buttons.
vi.mock('@/components/ui/DsButton', () => ({
  DsButton: ({ className, children, onClick, disabled }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    className?.includes('h-7') ? null : <button onClick={onClick} disabled={disabled}>{children}</button>,
}));

describe('SyncQuarantinePanel mobile', () => {
  it('never presents a failed read as empty and reloads without repeating a completed batch', async () => {
    const records = [1, 2, 3].map(id => ({ database_name: 'vfs', id, record_id: 'r-' + id }));
    mockListQuarantine.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(records)
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
    mockRetryQuarantine.mockResolvedValue(true);
    render(<SyncQuarantinePanel />);
    const reload = 'data:governance.quarantine_reload';
    const empty = 'data:governance.quarantine_empty';
    const retryAll = 'data:governance.quarantine_retry_all';
    const button = await screen.findByText(reload);
    expect(screen.queryByText(empty)).toBeNull();
    fireEvent.click(button);
    fireEvent.click(await screen.findByText(retryAll));
    fireEvent.click(await screen.findByText('common:actions.retry'));
    const after = await screen.findByText(reload);
    expect(screen.queryByText(retryAll)).toBeNull();
    expect(screen.queryByText(empty)).toBeNull();
    expect(screen.queryByText('r-1')).toBeNull();
    fireEvent.click(after);
    expect(await screen.findByText(empty)).toBeTruthy();
    expect(mockRetryQuarantine).toHaveBeenCalledTimes(3);
    mockRetryQuarantine.mockClear();
  });

  it('only retries confirmed database/ID pairs and requires a new confirmation after refresh', async () => {
    const records = Array.from({ length: 501 }, (_, i) => ({
      database_name: i === 500 ? 'vfs' : 'chat_v2',
      id: (i % 500) + 1,
    }));
    mockListQuarantine.mockImplementation(async (limit, offset) => records.slice(offset, offset + limit));
    mockRetryQuarantine.mockResolvedValue(true);
    const view = render(<SyncQuarantinePanel refreshSignal={1} />);
    fireEvent.click(await screen.findByText('data:governance.quarantine_retry_page'));
    expect(await screen.findByText('data:governance.quarantine_retry_all_confirm_desc:500')).toBeTruthy();
    view.rerender(<SyncQuarantinePanel refreshSignal={2} />);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(mockRetryQuarantine).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('data:governance.quarantine_retry_all'));
    expect(await screen.findByText('data:governance.quarantine_retry_all_confirm_desc:501')).toBeTruthy();
    records.push({ database_name: 'vfs', id: 2 });
    fireEvent.click(screen.getByText('common:actions.retry'));
    await waitFor(() => expect(mockRetryQuarantine).toHaveBeenCalledTimes(501));
    expect(mockRetryQuarantine).toHaveBeenCalledWith('chat_v2', 1);
    expect(mockRetryQuarantine).toHaveBeenCalledWith('vfs', 1);
    expect(mockRetryQuarantine).not.toHaveBeenCalledWith('vfs', 2);
  }, 15000);

  it('confirms a page or the full quarantine and excludes new records from the confirmed batch', async () => {
    const records = Array.from({ length: 501 }, (_, i) => ({
      database_name: i === 500 ? 'vfs' : 'chat_v2',
      id: (i % 500) + 1,
    }));
    mockListQuarantine.mockImplementation(async (limit, offset) => records.slice(offset, offset + limit));
    mockDiscardQuarantine.mockResolvedValue(true);
    render(<SyncQuarantinePanel />);
    const page = await screen.findByText('data:governance.quarantine_discard_page');
    fireEvent.click(page);
    expect(await screen.findByText('data:governance.quarantine_discard_all_confirm_desc:500')).toBeTruthy();
    fireEvent.click(screen.getByText('common:actions.cancel'));
    expect(mockDiscardQuarantine).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('data:governance.quarantine_discard_all'));
    expect(await screen.findByText('data:governance.quarantine_discard_all_confirm_desc:501')).toBeTruthy();
    records.push({ database_name: 'vfs', id: 2 });
    fireEvent.click(screen.getByText('data:governance.quarantine_discard_all_confirm'));
    await waitFor(() => expect(mockDiscardQuarantine).toHaveBeenCalledTimes(501));
    expect(mockDiscardQuarantine).toHaveBeenCalledWith('chat_v2', 1);
    expect(mockDiscardQuarantine).toHaveBeenCalledWith('vfs', 1);
    expect(mockDiscardQuarantine).not.toHaveBeenCalledWith('vfs', 2);
  }, 15000);
});
