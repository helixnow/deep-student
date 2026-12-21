import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { SendContextRef } from '../../resources/types';
import { filterStagedPathMap, prepareRetainedAttachmentsAndCommit } from '../attachmentMaterialization';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const invokeMock = vi.mocked(invoke);

const ref = (resourceId: string): SendContextRef => ({
  resourceId,
  hash: `${resourceId}-hash`,
  typeId: 'image',
  displayName: resourceId,
  formattedBlocks: [],
});

const objectHandle = {
  schemaVersion: 1,
  handleId: 'handle-keep',
  kind: 'file' as const,
  displayName: 'keep.png',
  locator: { rootId: 'temp', relativePath: 'attachments/keep.png' },
  capabilities: {
    readable: true,
    materializable: true,
    writable: false,
    shareable: false,
    sendable: false,
    deletable: false,
  },
  provenance: { source: 'chat_context_ref', observedAt: '2026-07-19T00:00:00Z' },
};

describe('attachment send ordering contract', () => {
  beforeEach(() => invokeMock.mockReset());

  it('retries same-name files by identity, keeping only retained paths and committing once', async () => {
    const refs = [ref('first'), ref('second')];
    const candidates = ['first', 'omitted', 'second'].map(resourceId => ({
      resourceId, sourceId: 'file_' + resourceId, displayName: 'same.png',
    }));
    const staged = candidates.map(item => ({
      ...item, rootId: 'temp', relativePath: 'attachments/' + item.sourceId + '.png',
      sha256: 'b'.repeat(64), sizeBytes: 1, reused: false, objectHandle,
    }));
    const counts = { expectedItems: 2, observedItems: 2, coverageComplete: true, truncated: false };
    invokeMock.mockResolvedValueOnce({
      ...counts, attachments: [staged[0]], failures: [{ ...candidates[2], error: 'offline' }],
    }).mockResolvedValueOnce({
      ...counts, attachments: [staged[2], staged[0]], failures: [],
    });
    const commit = vi.fn(async () => undefined);
    const prepare = () => prepareRetainedAttachmentsAndCommit('sess-retry', refs, candidates, { omitted: '/old' }, commit);
    await expect(prepare()).rejects.toThrow(/same.png.*offline/);
    expect(commit).not.toHaveBeenCalled();
    expect(refs.map(item => item.formattedBlocks)).toEqual([[], []]);
    const paths = filterStagedPathMap(await prepare(), new Set(refs.map(item => item.resourceId)));
    expect(commit).toHaveBeenCalledOnce();
    expect(Object.keys(paths).sort()).toEqual([
      '__staged_attachment__:first:file_first', '__staged_attachment__:second:file_second', 'first', 'second',
    ]);
    for (const item of refs) {
      expect(paths[item.resourceId]).toBe('temp:attachments/file_' + item.resourceId + '.png');
      expect(item.formattedBlocks).toEqual([
        { type: 'text', text: expect.stringContaining('"sourceId":"file_' + item.resourceId + '"') },
      ]);
    }
  });

  it('stages only token-retained refs before committing the local turn', async () => {
    const retained = ref('keep');
    const commit = vi.fn(async () => undefined);
    invokeMock.mockResolvedValue({
      expectedItems: 1,
      observedItems: 1,
      coverageComplete: true,
      truncated: false,
      attachments: [{
        resourceId: 'keep',
        sourceId: 'keep-source',
        rootId: 'temp',
        relativePath: 'attachments/keep.png',
        sizeBytes: 4,
        sha256: 'a'.repeat(64),
        reused: false,
        mediaType: 'image/png',
        objectHandle,
      }],
      failures: [],
    });

    const pathMap = await prepareRetainedAttachmentsAndCommit(
      'sess-1',
      [retained],
      [
        { resourceId: 'keep', sourceId: 'keep-source', displayName: 'keep.png' },
        { resourceId: 'drop', sourceId: 'drop-source', displayName: 'drop.png' },
      ],
      { keep: '/source/keep', drop: '/source/drop' },
      commit,
    );

    expect(invokeMock).toHaveBeenCalledWith('chat_v2_stage_context_attachments', {
      sessionId: 'sess-1',
      items: [{ resourceId: 'keep', sourceId: 'keep-source', displayName: 'keep.png' }],
    });
    expect(commit).toHaveBeenCalledOnce();
    expect(retained.formattedBlocks.at(-1)).toMatchObject({ type: 'text' });
    expect(pathMap).toHaveProperty('__staged_attachment__:keep:keep-source');
    expect(pathMap).not.toHaveProperty('__staged_attachment__:drop:drop-source');
  });

  it('does not commit or clear the local turn when staging fails', async () => {
    const commit = vi.fn(async () => undefined);
    invokeMock.mockResolvedValue({
      expectedItems: 1,
      observedItems: 1,
      coverageComplete: true,
      truncated: false,
      attachments: [],
      failures: [{ resourceId: 'keep', sourceId: 'keep-source', error: 'staging unavailable' }],
    });

    await expect(prepareRetainedAttachmentsAndCommit(
      'sess-1',
      [ref('keep')],
      [{ resourceId: 'keep', sourceId: 'keep-source', displayName: 'keep.png' }],
      {},
      commit,
    )).rejects.toThrow('staging unavailable');
    expect(commit).not.toHaveBeenCalled();
  });
});
