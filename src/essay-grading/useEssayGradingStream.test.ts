import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEssayGradingStream, type GradingRequest } from './useEssayGradingStream';

type StreamListener = (event: { payload: Record<string, unknown> }) => void;

const { listeners } = vi.hoisted(() => ({
  listeners: new Map<string, StreamListener>(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (key: string, listener: StreamListener) => {
    listeners.set(key, listener);
    return () => listeners.delete(key);
  }),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (name: string) => name === 'essay_grading_stream' ? new Promise(() => {}) : null),
}));

const request: GradingRequest = {
  session_id: 'essay', stream_session_id: 'original', round_number: 1,
  input_text: 'Text', essay_type: 'other', grade_level: 'high_school',
};

describe('essay grading stream isolation', () => {
  beforeEach(() => { listeners.clear(); });
  afterEach(cleanup);

  it('ignores queued data and completion from a cancelled stream even after a restart', async () => {
    const { result } = renderHook(useEssayGradingStream);
    let first!: Promise<string>;
    await act(async () => { first = result.current.startGrading(request); });
    const late = listeners.get('essay_grading_stream_original')!;
    await act(async () => { await result.current.cancelGrading(); });
    expect(await first).toBe('cancelled');
    let second!: Promise<string>;
    await act(async () => {
      second = result.current.startGrading({ ...request, stream_session_id: 'new' });
    });
    const active = listeners.get('essay_grading_stream_new')!;
    act(() => {
      active({ payload: { type: 'data', chunk: 'New feedback' } });
      late({ payload: { type: 'data', chunk: 'stale' } });
      late({ payload: { type: 'complete', grading_result: 'Old feedback' } });
    });
    expect(result.current).toMatchObject({ isGrading: true, gradingResult: 'New feedback' });
    expect(listeners.has('essay_grading_stream_new')).toBe(true);
    act(() => active({ payload: { type: 'complete', grading_result: 'New feedback' } }));
    expect(await second).toBe('completed');
  });

  it('clears the failure, retry action and partial state when loading a saved round', async () => {
    const { result } = renderHook(useEssayGradingStream);
    let run!: Promise<string>;
    await act(async () => { run = result.current.startGrading(request); });
    const emit = listeners.get('essay_grading_stream_original')!;
    act(() => {
      emit({ payload: { type: 'data', chunk: 'Partial' } });
      emit({ payload: { type: 'error', message: 'Network interrupted' } });
    });
    await expect(run).rejects.toThrow('Network interrupted');
    expect(result.current).toMatchObject({ canRetry: true, isPartialResult: true });
    act(() => result.current.setGradingResult('Previous feedback'));
    expect(result.current).toMatchObject({
      gradingResult: 'Previous feedback', error: null, errorKind: null,
      errorRetryable: null, canRetry: false, isPartialResult: false,
    });
  });
});
