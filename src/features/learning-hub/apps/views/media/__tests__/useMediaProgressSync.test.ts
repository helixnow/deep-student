import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MediaCommandError, mediaTranscriptApi, type MediaPlaybackProgress } from '../mediaTranscriptApi';
import { useMediaProgressSync } from '../useMediaProgressSync';

it.each(['finished', 'loading', 'first-open'] as const)('preserves progress on an untouched visit (%s)', async state => {
  const read = vi.spyOn(mediaTranscriptApi, 'getProgress').mockImplementation(async () => {
    if (state === 'loading') return new Promise<never>(() => {});
    if (state === 'first-open') return null;
    return { lastPositionMs: 78000, durationMs: 78000, watchedMs: 5000, finished: true };
  });
  const write = vi.spyOn(mediaTranscriptApi, 'setProgress').mockResolvedValue(undefined);
  try {
    const { result, unmount } = renderHook(() => useMediaProgressSync({
      resourceId: 'file_video', enabled: true, handleRef: { current: null }, hasExternalSeek: () => false,
    }));
    await act(async () => result.current.onStatus({ currentTime: 0, duration: 78, isPlaying: false, isReady: true }));
    unmount();
    expect(read).toHaveBeenCalledWith('file_video');
    if (state === 'first-open') {
      // A concurrent visit may already have saved a real position since the initial null read.
      expect(write).toHaveBeenCalledWith('file_video', { durationMs: 78000 });
    } else {
      expect(write).not.toHaveBeenCalled();
    }
  } finally {
    read.mockRestore();
    write.mockRestore();
  }
});

it('refreshes the library only after the last player duration and seek position have been written', async () => {
  let finishWrite!: () => void;
  const saved = vi.spyOn(mediaTranscriptApi, 'setProgress')
    .mockImplementationOnce(() => new Promise<void>(resolve => { finishWrite = resolve; }));
  const refresh = vi.fn();
  try {
    const { result, unmount } = renderHook(() => useMediaProgressSync({
      resourceId: 'file_sample', enabled: true, handleRef: { current: null },
      hasExternalSeek: () => true, onProgressSettled: refresh,
    }));
    act(() => result.current.onStatus({ currentTime: 58.5, duration: 78, isPlaying: false, isReady: true }));
    unmount();
    expect(saved).toHaveBeenCalledWith('file_sample', {
      positionMs: 58500, durationMs: 78000, watchedDeltaMs: 0, finished: false,
    });
    expect(refresh).not.toHaveBeenCalled();
    finishWrite();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  } finally {
    saved.mockRestore();
  }
});

const ready = (currentTime: number, isPlaying = false) => ({
  currentTime, isPlaying, isReady: true, duration: 1800,
});
const savedProgress = (seconds: number) => ({
  lastPositionMs: seconds * 1000, durationMs: 1800000, watchedMs: 15000, finished: false,
});

function player(resourceId = 'file_a', onProgressSettled?: () => void) {
  const element = document.createElement('video');
  const handle = { getElement: () => element, seekTo: vi.fn(), play: vi.fn(), pause: vi.fn() };
  const handleRef = { current: handle };
  const view = renderHook(({ id, enabled }) => useMediaProgressSync({
    resourceId: id, enabled, handleRef, hasExternalSeek: () => false, onProgressSettled,
  }), { initialProps: { id: resourceId, enabled: true } });
  const report = (seconds: number, playing = false) => act(async () => {
    view.result.current.onStatus(ready(seconds, playing));
  });
  return { ...view, report, handle };
}

describe('media progress lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(mediaTranscriptApi, 'getProgress').mockResolvedValue(null);
    vi.spyOn(mediaTranscriptApi, 'setProgress').mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('counts partial playing intervals up to pause and visibility changes, without hidden time', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const view = player();
    await view.report(0);
    vi.advanceTimersByTime(900);
    await view.report(0, true);
    vi.advanceTimersByTime(450);
    await view.report(0.9);
    expect(mediaTranscriptApi.setProgress).toHaveBeenLastCalledWith('file_a', expect.objectContaining({
      watchedDeltaMs: 450, positionMs: 900,
    }));

    await view.report(0.9, true);
    vi.advanceTimersByTime(125);
    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => { vi.advanceTimersByTime(60_000); });
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(325);
    await view.report(121.8);
    view.unmount();
    expect(vi.mocked(mediaTranscriptApi.setProgress).mock.calls.map(([, u]) => u.watchedDeltaMs))
      .toEqual([450, 125, 325]);
  });

  it('does not let an old paused or untouched window rewind another player on close', async () => {
    const idle = player();
    const old = player();
    const current = player();
    await idle.report(0);
    await old.report(15, true);
    await old.report(20);
    await current.report(120, true);
    await current.report(123);
    old.unmount();
    idle.unmount();
    current.unmount();
    await act(async () => {});
    const positions = vi.mocked(mediaTranscriptApi.setProgress).mock.calls
      .map(([, update]) => update.positionMs).filter(pos => pos != null);
    expect(positions).toEqual([20000, 123000]);
  });

  it('orders pause, final seek, library refresh and a quick reopen after an in-flight write', async () => {
    let release!: () => void;
    const history: string[] = [];
    const writer = vi.mocked(mediaTranscriptApi.setProgress);
    writer.mockImplementationOnce(() => new Promise<void>(resolve => {
      release = () => { history.push('pause'); resolve(); };
    })).mockImplementation(async (_, update) => { history.push(String(update.positionMs)); });
    const first = player('file_a', () => history.push('refresh'));
    await first.report(10, true);
    await first.report(11);
    await first.report(55);
    first.unmount();
    vi.mocked(mediaTranscriptApi.getProgress).mockImplementation(async () => {
      history.push('read');
      return savedProgress(55);
    });
    const second = player();
    await second.report(0);
    expect(history).toEqual([]);
    await act(async () => release());
    expect(history).toEqual(['pause', '55000', 'refresh', 'read']);
    expect(second.handle.seekTo).toHaveBeenCalledWith(55);
    second.unmount();
  });

  it('ignores reads from a previous visit even when A → B → A has the same id again', async () => {
    let resolveFirst!: (progress: MediaPlaybackProgress) => void;
    vi.mocked(mediaTranscriptApi.getProgress)
      .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(savedProgress(40));
    const view = player();
    await view.report(0);
    view.rerender({ id: 'file_b', enabled: true });
    view.rerender({ id: 'file_a', enabled: true });
    await view.report(0);
    await act(async () => resolveFirst(savedProgress(10)));
    expect(view.handle.seekTo.mock.calls).toEqual([[40]]);
    view.unmount();
    expect(mediaTranscriptApi.setProgress).not.toHaveBeenCalled();
  });

  it('keeps rejected deltas with their resource while another file is already playing', async () => {
    let fail!: () => void;
    vi.mocked(mediaTranscriptApi.setProgress).mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new MediaCommandError('database-failed', 'busy'));
    }));
    const view = player();
    await view.report(10, true);
    vi.advanceTimersByTime(3000);
    await view.report(13);
    view.rerender({ id: 'file_b', enabled: true });
    await view.report(20, true);
    await act(async () => fail());
    vi.advanceTimersByTime(1000);
    await view.report(21);
    view.unmount();
    const writes = vi.mocked(mediaTranscriptApi.setProgress).mock.calls;
    expect(writes.map(([id, update]) => [id, update.watchedDeltaMs]))
      .toEqual([['file_a', 3000], ['file_a', 3000], ['file_b', 1000]]);
  });

  it('does not re-add an unconfirmed increment after transport disconnect', async () => {
    vi.mocked(mediaTranscriptApi.setProgress).mockRejectedValueOnce(new MediaCommandError('unknown', 'disconnected'));
    const view = player();
    await view.report(10, true);
    vi.advanceTimersByTime(3000);
    await view.report(13);
    await view.report(13, true);
    vi.advanceTimersByTime(2000);
    await view.report(15);
    view.unmount();
    expect(vi.mocked(mediaTranscriptApi.setProgress).mock.calls.map(([, u]) => u.watchedDeltaMs))
      .toEqual([3000, 2000]);
  });

  it('recovers a rolled-back delta without restoring the old window over a newer visit to the same file', async () => {
    const old = player();
    const current = player();
    const writer = vi.mocked(mediaTranscriptApi.setProgress);
    writer.mockRejectedValueOnce(new MediaCommandError('database-failed', 'busy'));
    await old.report(10, true);
    vi.advanceTimersByTime(3000);
    await old.report(13);
    await current.report(100, true);
    vi.advanceTimersByTime(500);
    await current.report(100.5);
    old.unmount();
    current.unmount();
    await act(async () => {});
    expect(writer.mock.calls.slice(1).map(([, u]) => [u.positionMs, u.watchedDeltaMs]))
      .toEqual([[100500, 3500]]);
  });

  it('saves the last paused seek on the next tick, without repeatedly writing an idle position', async () => {
    const view = player();
    await view.report(0);
    await view.report(12);
    await view.report(44);
    await view.report(58.5);
    await act(async () => { vi.advanceTimersByTime(20000); });
    expect(mediaTranscriptApi.setProgress).toHaveBeenCalledTimes(1);
    expect(mediaTranscriptApi.setProgress).toHaveBeenCalledWith('file_a', expect.objectContaining({
      positionMs: 58500, watchedDeltaMs: 0,
    }));
    view.unmount();
  });

  it('caps a sleep gap and excludes time while a replacement player is not ready', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    const view = player();
    await view.report(5, true);
    now.mockReturnValue(3600000);
    act(() => view.result.current.onStatus({ ...ready(0), isReady: false }));
    now.mockReturnValue(3610000);
    await view.report(7, true);
    now.mockReturnValue(3610500);
    await view.report(7.5);
    view.unmount();
    expect(vi.mocked(mediaTranscriptApi.setProgress).mock.calls.map(([, u]) => u.watchedDeltaMs))
      .toEqual([2000, 500]);
  });

  it('limits each recovered write to the IPC cap after prolonged database contention', async () => {
    const writer = vi.mocked(mediaTranscriptApi.setProgress).mockRejectedValue(new MediaCommandError('database-failed', 'busy'));
    const view = player();
    await view.report(0, true);
    for (let interval = 1; interval <= 8; interval++) {
      await act(async () => { vi.advanceTimersByTime(15000); });
    }
    expect(writer).toHaveBeenCalledTimes(8);
    writer.mockResolvedValue(undefined);
    vi.advanceTimersByTime(4500);
    await view.report(124.5);
    view.unmount();
    expect(writer.mock.calls.slice(8).map(([, u]) => [u.positionMs, u.watchedDeltaMs]))
      .toEqual([[124500, 120000], [124500, 4500]]);
  });

  it('never marks the start of a two-second clip finished when replaying', async () => {
    const view = player();
    await act(async () => view.result.current.onStatus({ ...ready(0, true), duration: 2 }));
    await act(async () => view.result.current.onStatus({ ...ready(0.1), duration: 2 }));
    expect(mediaTranscriptApi.setProgress).toHaveBeenLastCalledWith('file_a', expect.objectContaining({
      positionMs: 100, finished: false,
    }));
    view.unmount();
  });

  it('does not restore over a pending citation or read or write progress for an external player', async () => {
    vi.mocked(mediaTranscriptApi.getProgress).mockResolvedValue(savedProgress(40));
    const el = document.createElement('audio');
    const handle = { getElement: () => el, seekTo: vi.fn(), play: vi.fn(), pause: vi.fn() };
    const refresh = vi.fn();
    const view = renderHook(({ enabled }) => useMediaProgressSync({
      resourceId: 'file_lecture', enabled, handleRef: { current: handle },
      hasExternalSeek: () => true, onProgressSettled: refresh,
    }), { initialProps: { enabled: true } });
    await act(async () => view.result.current.onStatus(ready(0)));
    expect(handle.seekTo).not.toHaveBeenCalled();
    view.rerender({ enabled: false });
    await act(async () => view.result.current.onStatus(ready(55, true)));
    vi.advanceTimersByTime(20000);
    view.unmount();
    await act(async () => {});
    expect(mediaTranscriptApi.getProgress).toHaveBeenCalledTimes(1);
    expect(mediaTranscriptApi.setProgress).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('does not report a failed duration correction as a successful save or hide a subsequent progress error', async () => {
    const onProgressError = vi.fn();
    vi.mocked(mediaTranscriptApi.setProgress).mockRejectedValue(new MediaCommandError('database-failed', 'busy'));
    const view = renderHook(() => useMediaProgressSync({
      resourceId: 'file_duration', enabled: true, handleRef: { current: null },
      hasExternalSeek: () => false, onProgressError,
    }));
    await act(async () => view.result.current.onStatus(ready(0)));
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(onProgressError).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('pageshow'));
    await act(async () => view.result.current.onStatus(ready(30, true)));
    await act(async () => view.result.current.onStatus(ready(31)));
    expect(onProgressError).toHaveBeenCalledWith('write', 31);
    view.unmount();
  });
});
