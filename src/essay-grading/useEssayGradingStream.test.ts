import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEssayGradingStream, type GradingRequest } from './useEssayGradingStream';

type StreamListener = (event: { payload: Record<string, unknown> }) => void;

const transport = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, StreamListener>(),
  unlisten: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (key: string, listener: StreamListener) => {
    transport.listeners.set(key, listener);
    return () => {
      transport.listeners.delete(key);
      transport.unlisten(key);
    };
  },
}));

const request: GradingRequest = {
  session_id: 'essay-A', stream_session_id: 'run-1', round_number: 2,
  input_text: '新的作文正文', essay_type: 'other', grade_level: 'high_school',
};

function listener(id: string): StreamListener {
  return transport.listeners.get(`essay_grading_stream_${id}`)!;
}

describe('useEssayGradingStream run isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transport.listeners.clear();
    transport.invoke.mockImplementation((name: string) =>
      name === 'essay_grading_stream' ? new Promise(() => {}) : Promise.resolve(null),
    );
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it.each([
    { initial: '', fresh: 'New feedback', stale: 'Old feedback' },
    { initial: '断开前', fresh: '新结果', stale: '旧结果' },
  ])('ignores queued data and completion after restarting with "$fresh"', async ({ initial, fresh, stale }) => {
    const { result } = renderHook(useEssayGradingStream);
    let first!: Promise<string>;
    await act(async () => { first = result.current.startGrading(request); });
    // A callback already queued before unlisten can still arrive after a restart.
    const late = listener('run-1');
    if (initial) act(() => late({ payload: { type: 'data', chunk: initial, char_count: initial.length } }));
    await act(async () => { await result.current.cancelGrading(); });
    await expect(first).resolves.toBe('cancelled');
    expect(result.current.isPartialResult).toBe(Boolean(initial));
    expect(transport.invoke).toHaveBeenCalledWith('cancel_stream', { streamEventName: 'essay_grading_stream_run-1' });

    let second!: Promise<string>;
    await act(async () => {
      second = result.current.startGrading({ ...request, stream_session_id: 'run-2' });
    });
    const active = listener('run-2');
    act(() => {
      active({ payload: { type: 'data', chunk: fresh, char_count: initial ? fresh.length : undefined } });
      late({ payload: { type: 'data', chunk: stale, char_count: initial ? initial.length + stale.length : undefined } });
      late({ payload: { type: 'complete', grading_result: stale, round_id: 'stale' } });
    });
    expect(result.current).toMatchObject({ isGrading: true, gradingResult: fresh, streamSessionId: 'run-2' });
    expect(transport.unlisten).toHaveBeenCalledTimes(1);
    expect(transport.listeners.has('essay_grading_stream_run-2')).toBe(true);
    act(() => active({ payload: { type: 'complete', grading_result: fresh, round_id: 'current' } }));
    await expect(second).resolves.toBe('completed');
    expect(result.current.currentRoundId).toBe('current');
    expect(transport.unlisten).toHaveBeenCalledTimes(2);
  });

  it.each([
    { partial: 'Partial', error: 'Network interrupted', saved: 'Previous feedback', charCount: 17 },
    { partial: '未完成', error: 'Network error', saved: '已保存的第一轮', charCount: 7 },
  ])('clears failure, retry and partial state when opening "$saved"', async ({ partial, error, saved, charCount }) => {
    const { result } = renderHook(useEssayGradingStream);
    let grading!: Promise<string>;
    await act(async () => { grading = result.current.startGrading(request); });
    const emit = listener('run-1');
    act(() => {
      emit({ payload: { type: 'data', chunk: partial, char_count: partial.length } });
      emit({ payload: { type: 'error', message: error } });
    });
    await expect(grading).rejects.toThrow(error);
    expect(result.current).toMatchObject({ canRetry: true, isPartialResult: true });
    act(() => result.current.setGradingResult(saved));
    expect(result.current).toMatchObject({
      gradingResult: saved, canRetry: false, error: null, errorRetryable: null,
      isPartialResult: false, errorKind: null, charCount,
    });
  });

  it('extends the idle timeout on backend progress, then cancels a stalled stream once', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(useEssayGradingStream);
    let outcome!: Promise<unknown>;
    await act(async () => { outcome = result.current.startGrading(request).catch(error => error); });
    act(() => {
      vi.advanceTimersByTime(100_000);
      listener('run-1')({ payload: { type: 'progress', stage: 'preparing', char_count: 0 } });
      vi.advanceTimersByTime(30_000);
    });
    expect(result.current.isGrading).toBe(true);
    act(() => { vi.advanceTimersByTime(90_000); });
    await expect(outcome).resolves.toBeInstanceOf(Error);
    expect(result.current).toMatchObject({ errorKind: 'timeout', canRetry: true, isGrading: false });
    expect(transport.unlisten).toHaveBeenCalledTimes(1);
    expect(transport.invoke).toHaveBeenCalledWith('cancel_stream', { streamEventName: 'essay_grading_stream_run-1' });
    expect(transport.invoke).toHaveBeenCalledTimes(2);
  });
});
