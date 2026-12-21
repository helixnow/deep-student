import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

import { invoke } from '@tauri-apps/api/core';
import {
  getBatchPdfProcessingStatus,
  getPdfProcessingStatus,
} from '@/api/vfsPdfProcessingApi';

const invokeMock = vi.mocked(invoke);

describe('vfsPdfProcessingApi normalization', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it('normalizes backend batch HashMap payload into { statuses } shape', async () => {
    invokeMock.mockResolvedValueOnce({
      att_1: {
        fileId: 'att_1',
        stage: 'ocr_processing',
        progress: {
          stage: 'ocr_processing',
          currentPage: 2,
          totalPages: 5,
          percent: 45,
          readyModes: ['text'],
          mediaType: 'pdf',
        },
      },
    });

    const result = await getBatchPdfProcessingStatus(['att_1']);

    expect(result.statuses.att_1).toEqual({
      stage: 'ocr_processing',
      currentPage: 2,
      totalPages: 5,
      percent: 45,
      readyModes: ['text'],
      mediaType: 'pdf',
    });
  });

  it('normalizes single status payload with nested progress', async () => {
    invokeMock.mockResolvedValueOnce({
      fileId: 'att_2',
      stage: 'vector_indexing',
      progress: {
        stage: 'vector_indexing',
        percent: 90,
        readyModes: ['text', 'image'],
      },
      error: null,
    });

    const result = await getPdfProcessingStatus('att_2');

    expect(result).toEqual({
      stage: 'vector_indexing',
      percent: 90,
      readyModes: ['text', 'image'],
    });
  });
});

it('drops the last run’s error during retry, including when its nested stage is still pending', async () => {
  invokeMock.mockResolvedValueOnce({
    stage: 'ocr_processing', progress: { stage: 'pending', percent: 0, readyModes: [] },
    error: 'ocr_processing: previous failure', completedAt: 4,
  });
  const status = await getPdfProcessingStatus('file_scan');
  expect(status.stage).toBe('ocr_processing');
  expect(status.error).toBeUndefined();
});

it('preserves issue details and terminal percent in legacy and wrapped batches', async () => {
  invokeMock.mockResolvedValueOnce({ statuses: {
    file_scan: {
      stage: 'completed_with_issues',
      progress: { stage: 'pending', percent: 0, ready_modes: ['ocr'], total_pages: 3,
        failed_stages: [{ stage: 'ocr_processing', message: '1 page failed', retriable: true }] },
    },
  } });
  const { statuses } = await getBatchPdfProcessingStatus(['file_scan']);
  expect(statuses.file_scan).toMatchObject({
    stage: 'completed_with_issues', percent: 100, readyModes: ['ocr'], totalPages: 3,
    error: 'ocr_processing: 1 page failed',
  });
});
