import { startTodayReview } from '../useSprintPreview';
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

  it('awaits the current request even after its predecessor rejects', async () => {
    const ready = { ...createEmptyExamReadiness('new'), selectedSprintCount: 1 };
    let rejectOld!: (error: Error) => void;
    let finish!: (result: typeof ready) => void;
    vi.mocked(fetchExamReadiness)
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const old = refreshSprintReadiness({ spaceId: 'old' });
    const counts = vi.fn();
    const launch = startTodayReview(counts);
    const current = refreshSprintReadiness({ spaceId: 'new' });
    rejectOld(new Error('old request'));
    await old;
    expect(getSprintLauncherSnapshot()).toMatchObject({ loadingReadiness: true, readinessError: false });
    finish(ready);
    await current;
    expect(await launch).toMatchObject({ kind: 'start-active-sprint' });
    expect(getSprintLauncherSnapshot().launchOptions?.spaceId).toBe('new');
    expect(fetchExamReadiness).toHaveBeenCalledTimes(2);
    expect(counts).not.toHaveBeenCalled();
  });

  it('uses a newer success when the refresh it awaited fails late', async () => {
    let reject!: (error: Error) => void;
    vi.mocked(fetchExamReadiness)
      .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
      .mockResolvedValueOnce({ ...createEmptyExamReadiness('new'), selectedSprintCount: 1 });
    const launch = startTodayReview(vi.fn());
    await refreshSprintReadiness({ spaceId: 'new' });
    reject(new Error('superseded'));
    expect(await launch).toMatchObject({ kind: 'start-active-sprint' });
    expect(getSprintLauncherSnapshot().launchOptions?.spaceId).toBe('new');
  });

  it('does not launch from stale readiness or fall through to counts on a same-space failure', async () => {
    const ready = { ...createEmptyExamReadiness('space'), selectedSprintCount: 1 };
    vi.mocked(fetchExamReadiness).mockResolvedValueOnce(ready)
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(ready);
    await refreshSprintReadiness({ spaceId: 'space' });
    const readCounts = vi.fn();
    expect(await startTodayReview(readCounts)).toEqual({ kind: 'none', reason: 'unavailable' });
    expect(getSprintLauncherSnapshot()).toMatchObject({ readinessError: true, readiness: null, isOpen: false });
    expect(readCounts).not.toHaveBeenCalled();
    expect(await startTodayReview(readCounts)).toMatchObject({ kind: 'start-active-sprint' });
    expect(getSprintLauncherSnapshot()).toMatchObject({ readinessError: false, isOpen: true });
  });

  it('rechecks launch ownership after reading global counts', async () => {
    vi.mocked(fetchExamReadiness).mockResolvedValueOnce(createEmptyExamReadiness(null));
    const decision = await startTodayReview(async () => {
      openDailySprint({ spaceId: 'other' });
      return { cards: 2, mistakes: 0, notes: 0 };
    });
    expect(decision).toEqual({ kind: 'none', reason: 'open' });
    expect(getSprintLauncherSnapshot().launchOptions?.spaceId).toBe('other');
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
