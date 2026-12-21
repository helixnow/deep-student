import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { usePdfProcessingProgress } from '../usePdfProcessingProgress';
import { usePdfProcessingStore } from '@/features/pdf/stores/pdfProcessingStore';
import { invalidateResourceCache } from '@/features/chat/context/vfsRefApiEnhancements';

const callbacks = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, callback: (event: { payload: unknown }) => void) => {
    callbacks.set(name, callback);
    return () => callbacks.delete(name);
  }),
}));
vi.mock('@/features/chat/context/vfsRefApiEnhancements', () => ({ invalidateResourceCache: vi.fn() }));

const fileId = 'file_scan';
const store = () => usePdfProcessingStore.getState();
const issue = 'ocr_processing: 有 1 页 OCR 失败，可重试。已识别的页面会保留';
const partial = { fileId, stage: 'completed_with_issues', readyModes: ['image', 'ocr'], mediaType: 'pdf' };
const persisted = { ...partial, error: issue, progress: { ...partial, totalPages: 3, percent: 100 } };
function emit(name: string, payload: unknown) {
  callbacks.get(name)!({ payload });
}

beforeEach(() => {
  store().clear();
  vi.mocked(invoke).mockReset();
  vi.mocked(invalidateResourceCache).mockClear();
});
afterEach(() => { callbacks.clear(); });

it('reads the missing details once for a pair of real PDF completion events', async () => {
  vi.mocked(invoke).mockResolvedValue(persisted);
  const view = renderHook(usePdfProcessingProgress);
  await act(async () => {
    emit('media-processing-completed', partial);
    emit('pdf-processing-completed', partial);
  });
  expect(store().get(fileId)).toMatchObject({ stage: partial.stage, readyModes: partial.readyModes, totalPages: 3, error: issue });
  expect(invoke).toHaveBeenCalledExactlyOnceWith('vfs_get_pdf_processing_status', { fileId });
  expect(invalidateResourceCache).toHaveBeenCalledExactlyOnceWith(fileId);
  view.unmount();
  expect(callbacks.size).toBe(0);
});

it('rejects a late detail lookup after retry and stale failures after success', async () => {
  const old = Promise.withResolvers<unknown>();
  vi.mocked(invoke).mockReturnValueOnce(old.promise);
  renderHook(usePdfProcessingProgress);
  act(() => emit('media-processing-completed', partial));
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  const pending = { stage: 'pending' as const, percent: 0, readyModes: ['image' as const] };
  store().setFullStatus(fileId, pending);
  await act(async () => { old.resolve(persisted); });
  expect(store().get(fileId)).toBe(pending);

  vi.mocked(invoke).mockResolvedValue({ ...persisted, stage: 'completed', error: undefined });
  await act(async () => emit('media-processing-completed', { ...partial, stage: 'completed' }));
  await act(async () => emit('pdf-processing-error', { fileId, stage: 'ocr_processing', error: 'old' }));
  expect(store().get(fileId)).toMatchObject({ stage: 'completed', readyModes: partial.readyModes });
  expect(store().get(fileId)?.error).toBeUndefined();
});

it('keeps usable modes and a retryable terminal state when the status lookup is offline', async () => {
  vi.mocked(invoke).mockRejectedValue(new Error('offline'));
  renderHook(usePdfProcessingProgress);
  await act(async () => emit('pdf-processing-completed', partial));
  expect(store().get(fileId)).toMatchObject({ stage: partial.stage, readyModes: partial.readyModes, mediaType: 'pdf' });
});

it('does not commit a stale message when the host is already processing the retry', async () => {
  vi.mocked(invoke).mockResolvedValue({
    fileId, stage: 'ocr_processing', progress: { stage: 'pending', percent: 0, readyModes: [] }, error: issue,
  });
  renderHook(usePdfProcessingProgress);
  store().setFullStatus(fileId, { stage: 'pending', readyModes: ['image'], percent: 0 });
  await act(async () => emit('pdf-processing-completed', partial));
  expect(store().get(fileId)).toMatchObject({ stage: 'ocr_processing', readyModes: ['image'], percent: 0 });
  expect(store().get(fileId)?.error).toBeUndefined();
});

it('does not lose a completion to a delayed progress packet during the detail read', async () => {
  const read = Promise.withResolvers<unknown>();
  vi.mocked(invoke).mockReturnValueOnce(read.promise);
  const composer = renderHook(() => usePdfProcessingProgress());
  const reader = renderHook(() => usePdfProcessingProgress());
  await act(async () => {});
  composer.unmount();
  act(() => {
    emit('media-processing-completed', partial);
    emit('pdf-processing-progress', {
      fileId, status: { stage: 'ocr_processing', percent: 45, currentPage: 2, readyModes: ['image'] },
    });
  });
  await act(async () => { read.resolve(persisted); });
  expect(store().get(fileId)).toMatchObject({ stage: partial.stage, error: issue, readyModes: partial.readyModes });
  reader.unmount();
  expect(callbacks.size).toBe(0);
});
