import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyExamReadiness,
  fetchExamHorizonConfig,
  fetchExamReadiness,
  saveExamHorizonConfig,
} from '../sprintBridge';
import {
  closeDailySprint,
  getSprintLauncherSnapshot,
  openDailySprint,
  useSprintLauncherSnapshot,
  refreshSprintReadiness,
  resetSprintLauncherStoreForTest,
  updateSprintHorizonSettings,
} from '../sprintLauncherStore';

vi.mock('../sprintBridge', async (original) => ({
  ...await original<typeof import('../sprintBridge')>(),
  fetchExamReadiness: vi.fn(),
  fetchExamHorizonConfig: vi.fn(),
  saveExamHorizonConfig: vi.fn(),
}));

const config = (spaceId: string) => ({
  spaceId, rootFolderId: null, defaultDeckId: null, examDate: null,
  sprintBudgetMinutes: 15, baseTargetRetention: 0.88, dayRolloverHour: 4,
});

describe('sprint readiness races', () => {
  beforeEach(() => {
    resetSprintLauncherStoreForTest();
    vi.clearAllMocks();
    vi.mocked(fetchExamHorizonConfig).mockImplementation(async (id) => config(id!));
  });

  it('tracks launches and scope without polling the library when only the player is mounted', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchExamReadiness).mockImplementation(async ({ spaceId }) => createEmptyExamReadiness(spaceId));
    const player = renderHook(() => useSprintLauncherSnapshot({ readiness: false }));
    try {
      const scope = { spaceId: 'science', rootFolderId: 'folder', defaultDeckId: 'Physics' };
      await act(async () => {
        window.dispatchEvent(new CustomEvent('study-space:changed', { detail: scope }));
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(250);
        openDailySprint();
      });
      expect(fetchExamReadiness).not.toHaveBeenCalled();
      expect(fetchExamHorizonConfig).not.toHaveBeenCalled();
      expect(player.result.current.launchOptions).toMatchObject({
        spaceId: 'science', rootFolderId: 'folder', defaultDeckIdOverride: 'Physics',
      });
      const hud = renderHook(() => useSprintLauncherSnapshot());
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(fetchExamReadiness).toHaveBeenCalledTimes(1);
      expect(hud.result.current.readiness?.spaceId).toBe('science');
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(fetchExamReadiness).toHaveBeenCalledTimes(1);
      await act(async () => { closeDailySprint(); });
      expect(fetchExamReadiness).toHaveBeenCalledTimes(2);
      act(() => { window.dispatchEvent(new Event('focus')); });
      hud.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(fetchExamReadiness).toHaveBeenCalledTimes(2);
      act(() => { openDailySprint(); closeDailySprint(); });
      expect(fetchExamReadiness).toHaveBeenCalledTimes(2);
    } finally {
      player.unmount();
      vi.useRealTimers();
    }
  });

  it('clears the previous space while loading and ignores its late response', async () => {
    let release!: (value: ReturnType<typeof createEmptyExamReadiness>) => void;
    vi.mocked(fetchExamReadiness)
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
      .mockResolvedValue(createEmptyExamReadiness('new'));
    const old = refreshSprintReadiness({ spaceId: 'old' });
    await refreshSprintReadiness({ spaceId: 'new' });
    release(createEmptyExamReadiness('old'));
    await old;
    expect(getSprintLauncherSnapshot().readiness?.spaceId).toBe('new');
    let finish!: (value: ReturnType<typeof createEmptyExamReadiness>) => void;
    vi.mocked(fetchExamReadiness).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const loading = refreshSprintReadiness({ spaceId: 'third' });
    expect(getSprintLauncherSnapshot().readiness).toBeNull();
    expect(getSprintLauncherSnapshot().config).toBeNull();
    finish(createEmptyExamReadiness('third'));
    await loading;
  });

  it('does not navigate back to the old space when an outstanding config save completes', async () => {
    vi.mocked(fetchExamReadiness).mockImplementation(async ({ spaceId }) => createEmptyExamReadiness(spaceId));
    await refreshSprintReadiness({ spaceId: 'old' });
    let release!: (value: ReturnType<typeof config>) => void;
    vi.mocked(saveExamHorizonConfig).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const saving = updateSprintHorizonSettings({ sprintBudgetMinutes: 30 });
    await refreshSprintReadiness({ spaceId: 'new' });
    release(config('old'));
    await saving;
    expect(getSprintLauncherSnapshot().spaceId).toBe('new');
    expect(getSprintLauncherSnapshot().config?.spaceId).toBe('new');
  });
});
