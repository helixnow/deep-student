import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useBackupJobListener } from '@/hooks/useBackupJobListener';
import type { BackupJobEvent } from '@/api/dataGovernance';

const api = vi.hoisted(() => ({ listenBackupProgress: vi.fn(), getBackupJob: vi.fn() }));
vi.mock('@/api/dataGovernance', () => ({
  DataGovernanceApi: api,
  isBackupJobTerminal: (status: string) => ['completed', 'failed', 'cancelled'].includes(status),
}));

const terminal = (id: string): BackupJobEvent => ({
  job_id: id, kind: 'import', status: 'completed', phase: 'completed',
  processed_items: 4, total_items: 4, progress: 100, cancellable: false,
  created_at: '2026-12-19T15:00:00Z', result: { success: true, requires_restart: true },
});

beforeEach(() => {
  api.listenBackupProgress.mockReset().mockResolvedValue(vi.fn());
  api.getBackupJob.mockReset().mockImplementation(async (id: string) => ({
    ...terminal(id), status: 'running', result: undefined,
  }));
});

it('recovers a missed restore completion on the verified connection exactly once', async () => {
  const onComplete = vi.fn();
  const unsubscribe = vi.fn();
  api.listenBackupProgress.mockResolvedValue(unsubscribe);
  const { result, unmount } = renderHook(() => useBackupJobListener({ onComplete }));
  await act(() => result.current.startListening('restore'));
  api.getBackupJob.mockResolvedValue(terminal('restore'));
  act(() => { window.dispatchEvent(new Event('ds-webui-reconnected')); });
  await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
  expect(onComplete.mock.calls[0]![0].result.requires_restart).toBe(true);
  act(() => {
    api.listenBackupProgress.mock.calls[0]![1](terminal('restore'));
    window.dispatchEvent(new Event('ds-webui-reconnected'));
  });
  expect(api.getBackupJob).toHaveBeenCalledTimes(2);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(onComplete).toHaveBeenCalledTimes(1);
  expect(result.current.isListening).toBe(false);
  unmount();
});

it('ignores the old query when the user starts watching a different job', async () => {
  const onComplete = vi.fn();
  const { result, unmount } = renderHook(() => useBackupJobListener({ onComplete }));
  await act(() => result.current.startListening('old'));
  let finish!: (event: BackupJobEvent) => void;
  api.getBackupJob.mockReturnValueOnce(new Promise<BackupJobEvent>(resolve => { finish = resolve; }));
  act(() => { window.dispatchEvent(new Event('ds-webui-reconnected')); });
  await act(() => result.current.startListening('next'));
  await act(async () => { finish(terminal('old')); });
  expect(onComplete).not.toHaveBeenCalled();
  expect(result.current.isListening).toBe(true);
  act(() => { api.listenBackupProgress.mock.calls[1]![1](terminal('next')); });
  expect(onComplete).toHaveBeenCalledTimes(1);
  expect(onComplete.mock.calls[0]![0].job_id).toBe('next');
  unmount();
});

it('reports an expired job without inventing a successful backup or staying busy', async () => {
  const onComplete = vi.fn(), onError = vi.fn();
  const { result, unmount } = renderHook(() => useBackupJobListener({ onComplete, onError }));
  await act(() => result.current.startListening('expired'));
  api.getBackupJob.mockResolvedValue(null);
  act(() => { window.dispatchEvent(new Event('ds-webui-reconnected')); });
  await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.objectContaining({
    job_id: 'expired', message: 'E_BACKUP_JOB_UNAVAILABLE',
  })));
  expect(onComplete).not.toHaveBeenCalled();
  expect(result.current.isListening).toBe(false);
  unmount();
});
