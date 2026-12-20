import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { mediaTranscriptApi } from '../mediaTranscriptApi';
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
      expect(write).toHaveBeenCalledWith('file_video', {
        positionMs: 0, durationMs: 78000, watchedDeltaMs: 0, finished: false,
      });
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
