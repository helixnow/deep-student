import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useGenerateHandout } from '../useGenerateHandout';
import type { RunHandoutInput, RunHandoutResult } from '../pipeline';

const { notify, run } = vi.hoisted(() => ({
  notify: vi.fn(),
  run: vi.fn<(input: RunHandoutInput) => Promise<RunHandoutResult>>(),
}));
vi.mock('../pipeline', async (original) => ({
  ...await original<typeof import('../pipeline')>(), runHandout: run,
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));

const note = (id: string): RunHandoutResult => ({
  noteId: id, title: id, sectionCount: 1, figureCount: 0, framesDegraded: false,
});
const useLecture = (id: string) => useGenerateHandout({
  resourceId: id, kind: 'audio', src: 'blob:' + id, fileName: id + '.wav',
});

beforeEach(() => {
  run.mockReset();
  notify.mockClear();
});

it('starts B immediately and ignores late completion, progress and cleanup from A', async () => {
  let finishA!: (result: RunHandoutResult) => void;
  let finishB!: (result: RunHandoutResult) => void;
  run.mockImplementationOnce(() => new Promise(resolve => { finishA = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishB = resolve; }));
  const { result, rerender } = renderHook(useLecture, { initialProps: 'A' });
  act(() => result.current.start());
  const first = run.mock.calls[0][0];
  rerender('B');
  expect(first.signal?.aborted).toBe(true);
  act(() => result.current.start());
  expect(run).toHaveBeenCalledTimes(2);
  await act(async () => {
    first.onProgress?.({ phase: 'writing', done: 1, total: 2 });
    finishA(note('A'));
  });
  expect(result.current).toMatchObject({ running: true, result: null, progress: { phase: 'transcript' } });
  expect(notify).not.toHaveBeenCalled();
  await act(async () => finishB(note('B')));
  expect(result.current.result?.noteId).toBe('B');
  expect(notify).toHaveBeenCalledTimes(1);
  rerender('C');
  expect(result.current.result).toBeNull();
});

it('ignores an old request error on unmount and does not show a failure toast', async () => {
  let reject!: (error: Error) => void;
  run.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  const { result, unmount } = renderHook(useLecture, { initialProps: 'A' });
  act(() => result.current.start());
  unmount();
  await act(async () => reject(new Error('old request')));
  expect(notify).not.toHaveBeenCalled();
});
