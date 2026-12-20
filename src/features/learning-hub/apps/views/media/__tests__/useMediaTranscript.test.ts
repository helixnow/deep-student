import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();
const listeners = new Map<string, (event: { payload: unknown }) => void>();
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(name, handler);
    return () => listeners.delete(name);
  },
}));

import { TRANSCRIPT_REFETCH_THROTTLE_MS, useMediaTranscript } from '../useMediaTranscript';

const segment = (idx: number, status: number) => ({ idx, startMs: idx * 1000, endMs: idx * 1000 + 900, text: `s${idx}`, status });

beforeEach(() => {
  invokeMock.mockReset();
  listeners.clear();
});
afterEach(() => vi.useRealTimers());

describe('useMediaTranscript', () => {
  it('loads the current transcript and degrades to "none" when the command is missing', async () => {
    invokeMock.mockRejectedValueOnce(new Error('command media_transcript_get not found'));
    const { result } = renderHook(() => useMediaTranscript({ resourceId: 'file_1' }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.transcript).toEqual({ status: 'none', segments: [], progress: null });
    expect(result.current.error).toContain('not found');
  });

  it('applies progress events for this resource and refetches segments (throttled)', async () => {
    invokeMock.mockResolvedValueOnce({ status: 'queued', segments: [] });
    const { result } = renderHook(() => useMediaTranscript({ resourceId: 'file_1', aliasIds: ['att_1'] }));
    await waitFor(() => expect(result.current.transcript?.status).toBe('queued'));
    await waitFor(() => expect(listeners.has('media-processing-progress')).toBe(true));

    vi.useFakeTimers();
    invokeMock.mockResolvedValue({ status: 'running', segments: [segment(0, 1)], progress: { stage: 'asr', completedSegments: 1, totalSegments: 4 } });
    act(() => {
      listeners.get('media-processing-progress')!({
        payload: { fileId: 'other', mediaType: 'audio', status: { stage: 'asr', completedSegments: 9, totalSegments: 9 } },
      });
      listeners.get('media-processing-progress')!({
        payload: { fileId: 'att_1', mediaType: 'audio', status: { stage: 'asr', completedSegments: 1, totalSegments: 4, percent: 25 } },
      });
    });
    expect(result.current.transcript?.status).toBe('running');
    expect(result.current.transcript?.progress).toMatchObject({ completedSegments: 1, totalSegments: 4 });

    await act(async () => {
      vi.advanceTimersByTime(TRANSCRIPT_REFETCH_THROTTLE_MS + 10);
    });
    vi.useRealTimers();
    await waitFor(() => expect(result.current.transcript?.segments).toHaveLength(1));
    expect(invokeMock).toHaveBeenCalledWith('media_transcript_get', { resourceId: 'file_1' });
  });

  it('estimate → start flows through the contract commands', async () => {
    invokeMock.mockResolvedValueOnce({ status: 'none', segments: [] });
    const { result } = renderHook(() => useMediaTranscript({ resourceId: 'file_2' }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    invokeMock.mockResolvedValueOnce({ durationMs: 60_000, plannedSegments: 8, asrModel: 'm', asrConfigured: true, exact: true });
    let estimate: Awaited<ReturnType<typeof result.current.requestEstimate>> | undefined;
    await act(async () => {
      estimate = await result.current.requestEstimate();
    });
    expect(estimate).toEqual({
      ok: true,
      value: { durationMs: 60_000, plannedSegments: 8, asrModel: 'm', asrConfigured: true, exact: true },
    });
    expect(result.current.estimate?.plannedSegments).toBe(8);

    invokeMock.mockResolvedValueOnce({});
    await act(async () => {
      await result.current.start();
    });
    expect(invokeMock).toHaveBeenCalledWith('media_transcribe_start', { resourceId: 'file_2' });
    expect(result.current.transcript?.status).toBe('queued');
    expect(result.current.estimate).toBeNull();
  });

  it('fetches the actual cues when a retry returns the completed status without segments', async () => {
    invokeMock.mockResolvedValueOnce({ status: 'partial', segments: [segment(0, 2)] })
      .mockResolvedValueOnce({ status: 'completed', progress: { completedSegments: 1, totalSegments: 1 } })
      .mockResolvedValueOnce({ status: 'completed', segments: [segment(0, 1)] });
    const { result } = renderHook(() => useMediaTranscript({ resourceId: 'file_retry' }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => { await result.current.start(); });
    expect(invokeMock).toHaveBeenLastCalledWith('media_transcript_get', { resourceId: 'file_retry' });
    expect(result.current.transcript?.segments[0].status).toBe('done');
  });

  it('keeps the most recent transcript when the first read returns after a refresh', async () => {
    let finish!: () => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ status: 'none', segments: [] });
    })).mockResolvedValueOnce({ status: 'completed', segments: [segment(0, 1)] });
    const { result } = renderHook(() => useMediaTranscript({ resourceId: 'file_refresh' }));
    await act(async () => { await result.current.refresh(); });
    await act(async () => { finish(); });
    expect(result.current.loading).toBe(false);
    expect(result.current.transcript?.segments[0].text).toBe('s0');
  });

  it('does not let an earlier read undo a successful retry while waiting for progress events', async () => {
    let finish!: () => void;
    invokeMock.mockResolvedValueOnce({ status: 'failed' })
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ status: 'failed' }); }))
      .mockResolvedValueOnce({ status: 'queued' });
    const { result } = renderHook(() => useMediaTranscript({ resourceId: 'file_retry' }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    let refresh!: Promise<void>;
    act(() => { refresh = result.current.refresh(); });
    await act(async () => { await result.current.start(); });
    await act(async () => { finish(); await refresh; });
    expect(result.current.loading).toBe(false);
    expect(result.current.transcript?.status).toBe('queued');
  });

  it.each(['start', 'requestEstimate', 'cancel'] as const)('ignores late %s results after switching media', async (action) => {
    let finish!: () => void;
    invokeMock.mockResolvedValueOnce({ status: 'failed' })
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ status: 'queued' }); }))
      .mockResolvedValueOnce({ status: 'completed', segments: [segment(0, 1)] });
    const { result, rerender } = renderHook(resourceId => useMediaTranscript({ resourceId }), { initialProps: 'A' });
    await waitFor(() => expect(result.current.loading).toBe(false));
    let pending!: Promise<unknown>;
    act(() => { pending = result.current[action](); });
    rerender('B');
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect([result.current.starting, result.current.estimating, result.current.cancelling]).toEqual([false, false, false]);
    await act(async () => { finish(); await pending; });
    expect(result.current.estimate).toBeNull();
    expect(result.current.transcript?.status).toBe('completed');
    expect(invokeMock).toHaveBeenCalledTimes(3);
  });

  it('rejects empty or non-subtitle paths in importFromPath before invoking backend', async () => {
    invokeMock.mockResolvedValueOnce({ status: 'done', segments: [segment(0, 1)] });
    const { result } = renderHook(() => useMediaTranscript({ resourceId: 'file_3' }));
    await waitFor(() => expect(result.current.transcript?.segments).toHaveLength(1));

    await expect(result.current.importFromPath('   ')).rejects.toThrow('Subtitle import path is required');
    await expect(result.current.importFromPath('/tmp/audio.mp3')).rejects.toThrow(
      'not a recognized subtitle format',
    );
    expect(invokeMock).not.toHaveBeenCalledWith('media_transcript_import', expect.anything());
    // Existing cues remain untouched
    expect(result.current.transcript?.segments).toHaveLength(1);
  });

  it('guards against silent data loss when backend import returns zero done segments', async () => {
    invokeMock.mockResolvedValueOnce({ status: 'done', segments: [segment(0, 1)] });
    const { result } = renderHook(() => useMediaTranscript({ resourceId: 'file_4' }));
    await waitFor(() => expect(result.current.transcript?.segments).toHaveLength(1));

    invokeMock.mockResolvedValueOnce({ status: 'none', segments: [] });
    invokeMock.mockResolvedValueOnce({ status: 'none', segments: [] });
    await expect(result.current.importFromPath('dstu-staged:upload-empty')).rejects.toThrow(
      'No subtitle cues were found',
    );
    expect(result.current.transcript?.segments).toHaveLength(1);
  });

  it.each(['success', 'failure'])('ignores a late read %s after importing on the same resource', async (outcome) => {
    const transcript = (text: string) => ({ status: 'done', segments: [{ ...segment(0, 1), text }] });
    let finish!: () => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'success' ? resolve(transcript('old subtitle')) : reject(new Error('stale error'));
    })).mockResolvedValueOnce(transcript('new text'));
    const { result } = renderHook(() => useMediaTranscript({ resourceId: 'video-X' }));
    expect(result.current.loading).toBe(true);
    await act(async () => { await result.current.importFromPath('new.srt'); });
    expect(result.current.loading).toBe(false);
    expect(result.current.transcript?.segments[0].text).toBe('new text');
    await act(async () => { finish(); });
    expect(result.current.error).toBeNull();
    expect(result.current.transcript?.segments[0].text).toBe('new text');
    invokeMock.mockResolvedValueOnce(transcript('later refresh'));
    await act(async () => { await result.current.refresh(); });
    expect(result.current.transcript?.segments[0].text).toBe('later refresh');
  });

  it('discards an import from a previous resource without cancelling the new read', async () => {
    const transcript = (text: string) => ({ status: 'completed', segments: [{ ...segment(0, 1), text }] });
    let finishImport!: () => void;
    let finishRead!: () => void;
    invokeMock.mockResolvedValueOnce(transcript('video A'))
      .mockImplementationOnce(() => new Promise(resolve => { finishImport = () => resolve(transcript('import A')); }))
      .mockImplementationOnce(() => new Promise(resolve => { finishRead = () => resolve(transcript('video B')); }));
    const { result, rerender } = renderHook((resourceId) => useMediaTranscript({ resourceId }), { initialProps: 'A' });
    await waitFor(() => expect(result.current.loading).toBe(false));
    const pending = result.current.importFromPath('new.srt');
    rerender('B');
    await act(async () => { finishImport(); await pending; });
    expect(result.current.transcript).toBeNull();
    expect(result.current.loading).toBe(true);
    await act(async () => { finishRead(); });
    expect(result.current.transcript?.segments[0].text).toBe('video B');
  });
});
