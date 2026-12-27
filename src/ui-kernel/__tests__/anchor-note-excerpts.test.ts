import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCtInvokeCalls, invoke, resetCtInvokeHandlers, setCtInvokeHandlers } from '../../../tests/ct/mocks/tauri-core-mock';
import { createHostUiKernel } from '../bootstrap';
import { buildAnchorEdgeRecord, type AnchorEdgeRecord, type SemanticAnchor } from '../contracts/interop';
import { AnchorRegistry, type AnchorEdgesAdapter } from '../services/anchors';

const listen = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/event', () => ({ listen }));

const pdf = { kind: 'pdf', resourceId: 'file_a', aliasResourceId: 'res_a', page: 3 } as const;
const video = { kind: 'media', resourceId: 'file_b', aliasResourceId: 'res_b', startMs: 1500 } as const;
const primary = { targetResourceIds: ['file_a'], targetKind: 'pdf' };
const alias = { targetResourceIds: ['res_a'], targetKind: 'pdf' };
const media = { targetResourceIds: ['res_b'], targetKind: 'media' };

function link(targetAnchor: SemanticAnchor, sourceResourceId = 'note_1') {
  return {
    sourceKind: 'note' as const,
    sourceAnchor: { kind: 'note' as const, resourceId: sourceResourceId, blockId: 'b1' },
    sourceResourceId, sourceSubId: 'b1', targetAnchor,
  };
}

function excerpt(target: SemanticAnchor, note?: string): AnchorEdgeRecord {
  const row = buildAnchorEdgeRecord(link(target, note), 100)!;
  return { ...row, edgeId: row.edgeId.replace(/^edge_/, 'edge_note_excerpt_') };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const queryByTarget = vi.fn<AnchorEdgesAdapter['queryByTarget']>().mockResolvedValue([]);
  const deleteBySource = vi.fn().mockResolvedValue(undefined);
  const registry = new AnchorRegistry({ anchorEdges: { queryByTarget, deleteBySource, upsert: vi.fn() } });
  return { registry, queryByTarget, deleteBySource };
}

afterEach(() => {
  listen.mockReset();
  resetCtInvokeHandlers();
});

describe('persisted note excerpts', () => {
  it('replaces derived rows even when a history restore rolls the timestamp back', async () => {
    const { registry, queryByTarget, deleteBySource } = setup();
    const row = excerpt(pdf);
    const restored = { ...row, updatedAt: 50, sourceLabel: 'earlier title' };
    queryByTarget.mockResolvedValueOnce([row]).mockResolvedValueOnce([restored]);
    expect(await registry.queryAnchorEdgesByTarget(primary)).toEqual([row]);
    expect(await registry.queryAnchorEdgesByTarget(alias)).toEqual([restored]);
    expect(await registry.queryAnchorEdgesByTarget(primary)).toEqual([]);
    queryByTarget.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([row]);
    expect(await registry.queryAnchorEdgesByTarget(alias)).toEqual([]);
    expect(await registry.queryAnchorEdgesByTarget(alias)).toEqual([row]);
    expect(deleteBySource).not.toHaveBeenCalled();
  });

  it('keeps manual, scoped, temporary and other source links when excerpts disappear', async () => {
    const { registry, queryByTarget, deleteBySource } = setup();
    const manual = [
      { ...excerpt(pdf), edgeId: 'edge_note_excerpt_0000000000000000' },
      { ...excerpt(pdf, 'note_scoped'), studySpaceId: 'space' },
      { ...excerpt(pdf, 'note_map'), sourceKind: 'mindmap' as const },
      buildAnchorEdgeRecord(link(pdf, 'note_manual'), 100)!,
    ];
    const local = link(pdf, 'note_temporary');
    const temporary = await registry.upsertAnchorEdges([{ ...local, edgeId: excerpt(pdf, 'note_temporary').edgeId }]);
    const derived = excerpt(pdf);
    queryByTarget.mockResolvedValueOnce([...manual, derived]);
    expect(await registry.queryAnchorEdgesByTarget(alias)).toContainEqual(derived);
    expect(await registry.queryAnchorEdgesByTarget(alias)).toEqual([...manual, ...temporary.edges]);
    expect(deleteBySource).not.toHaveBeenCalled();

    // An explicit source prune, unlike cache refresh, must block late storage rows.
    await registry.pruneAnchorEdgesBySource({ sourceKind: 'note', sourceResourceId: 'note_manual' });
    queryByTarget.mockResolvedValueOnce(manual);
    expect(await registry.queryAnchorEdgesByTarget(primary)).not.toContainEqual(manual[3]);
  });

  it('forgets an old alias on a persisted retarget and scopes removals by target kind', async () => {
    const { registry, queryByTarget } = setup();
    const old = buildAnchorEdgeRecord({ ...link(pdf), edgeId: 'manual' }, 100)!;
    const next = buildAnchorEdgeRecord({ ...link({ ...pdf, aliasResourceId: undefined }), edgeId: 'manual' }, 200)!;
    const clip = excerpt({ ...video, resourceId: pdf.resourceId });
    queryByTarget.mockResolvedValueOnce([old, clip, excerpt(pdf)]).mockResolvedValueOnce([next]);
    await registry.queryAnchorEdgesByTarget({ targetResourceIds: ['file_a'] });
    expect(await registry.queryAnchorEdgesByTarget(primary)).toEqual([next]);
    expect(await registry.queryAnchorEdgesByTarget(alias)).toEqual([]);
    queryByTarget.mockRejectedValueOnce(new Error('offline'));
    expect(await registry.queryAnchorEdgesByTarget(media)).toEqual([clip]);
  });

  it('ignores late rows only where a newer alias read succeeded', async () => {
    const { registry, queryByTarget } = setup();
    const slow = deferred<AnchorEdgeRecord[]>();
    queryByTarget.mockReturnValueOnce(slow.promise);
    const pending = registry.queryAnchorEdgesByTarget({ targetResourceIds: ['file_a', 'file_b'] });
    expect(await registry.queryAnchorEdgesByTarget(alias)).toEqual([]);
    slow.resolve([excerpt(pdf), excerpt(video)]);
    expect(await pending).toEqual([excerpt(video)]);

    const staleEmpty = deferred<AnchorEdgeRecord[]>();
    queryByTarget.mockReturnValueOnce(staleEmpty.promise).mockResolvedValueOnce([excerpt(pdf)]);
    const older = registry.queryAnchorEdgesByTarget(alias);
    await registry.queryAnchorEdgesByTarget(primary);
    staleEmpty.resolve([]);
    expect(await older).toEqual([excerpt(pdf)]);
  });

  it('does not turn failed or malformed host reads into successful deletions', async () => {
    const kernel = createHostUiKernel({}, {});
    try {
      const row = excerpt(pdf);
      for (const result of [[row], null, [{ edge_id: 'broken' }], new Error('offline'), []]) {
        setCtInvokeHandlers({ vfs_anchor_edges_query_by_target: () => {
          if (result instanceof Error) throw result;
          return result;
        } });
        const expected = Array.isArray(result) && !result.length ? [] : [row];
        expect(await kernel.anchors.queryAnchorEdgesByTarget(primary)).toEqual(expected);
      }
    } finally {
      await kernel.dispose();
    }
  });
});

describe('host note changes in open readers', () => {
  it('refreshes PDF and video sources on commit and agrees with fresh readers after conflict resolution', async () => {
    const off = vi.fn();
    listen.mockResolvedValue(off);
    const original = [excerpt(pdf), excerpt(video)];
    const copy = [excerpt(pdf, 'note_copy'), excerpt(video, 'note_copy')];
    let saved = original;
    setCtInvokeHandlers({
      vfs_anchor_edges_query_by_target: (_, args) => saved.filter(row => row.targetKind === args?.targetKind),
      dstu_update: () => { throw new Error('CONFLICT(notes.conflict)'); },
    });
    const kernel = createHostUiKernel({}, {});
    const targets = [alias, media];
    // The mounted readers load first, subscribe synchronously, and requery on wildcard invalidation.
    const readers = targets.map(target => {
      let pending = kernel.anchors.queryAnchorEdgesByTarget(target);
      const stop = kernel.anchors.subscribeAnchorEdgesChanged(({ targetResourceIds }) => {
        if (!targetResourceIds.length) pending = kernel.anchors.queryAnchorEdgesByTarget(target);
      });
      return { stop, current: () => pending };
    });
    const check = async (sourceIds: string[]) => {
      const reopened = createHostUiKernel({}, {});
      try {
        for (const [index, reader] of readers.entries()) {
          const current = await reader.current();
          expect(current.map(row => row.sourceResourceId)).toEqual(sourceIds);
          expect(await reopened.anchors.queryAnchorEdgesByTarget(targets[index])).toEqual(current);
        }
      } finally {
        await reopened.dispose();
      }
    };
    try {
      await check(['note_1']);
      expect(listen).toHaveBeenCalledExactlyOnceWith('dstu:change', expect.any(Function));
      const emit = (payload: unknown) => listen.mock.calls[0][1]({ payload });
      const note = { type: 'note', id: 'note_1' };
      const initial = getCtInvokeCalls().length;
      emit({ type: 'updated', node: { type: 'file' }, path: '/note_1' });
      emit({ type: 'moved', node: note });
      emit({ type: 'deleted', path: '/file_a' });
      await vi.dynamicImportSettled();
      expect(getCtInvokeCalls()).toHaveLength(initial);

      // Restoring the previous version removes both links. A rejected stale offline
      // write emits no commit and must not optimistically recreate either link.
      saved = [];
      emit({ type: 'updated', node: note });
      await check([]);
      await expect(invoke('dstu_update', { path: '/note_1', expectedUpdatedAt: 1 })).rejects.toThrow('CONFLICT');
      await check([]);

      saved = copy;
      emit({ type: 'created', node: { type: 'note', id: 'note_copy' } });
      await check(['note_copy']);
      saved = [];
      emit({ type: 'deleted', path: '/note_copy' });
      await check([]);
      saved = copy;
      emit({ type: 'restored', path: '/_trash/note_copy' });
      await check(['note_copy']);
      saved = [];
      emit({ type: 'purged', path: '/_trash' });
      await check([]);
      const writes = getCtInvokeCalls().filter(call => call.command !== 'vfs_anchor_edges_query_by_target');
      expect(writes.map(call => call.command)).toEqual(['dstu_update']);
      readers[0].stop();
      expect(off).not.toHaveBeenCalled();
      readers[1].stop();
      expect(off).toHaveBeenCalledTimes(1);
    } finally {
      await kernel.dispose();
    }
  });

  it('does not apply a pre-commit snapshot if the refresh fails or the kernel is disposed', async () => {
    const kernel = createHostUiKernel({}, {});
    listen.mockResolvedValue(vi.fn());
    const onChange = vi.fn();
    kernel.anchors.subscribeAnchorEdgesChanged(onChange);
    const stale = deferred<AnchorEdgeRecord[]>();
    const started = deferred<void>();
    setCtInvokeHandlers({ vfs_anchor_edges_query_by_target: () => { started.resolve(); return stale.promise; } });
    const beforeChange = kernel.anchors.queryAnchorEdgesByTarget(primary);
    await started.promise;
    listen.mock.calls[0][1]({ payload: { type: 'deleted', path: '/notes/id' } });
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ targetResourceIds: [] });
    setCtInvokeHandlers({ vfs_anchor_edges_query_by_target: () => { throw new Error('offline'); } });
    expect(await kernel.anchors.queryAnchorEdgesByTarget(primary)).toEqual([]);
    stale.resolve([excerpt(pdf)]);
    expect(await beforeChange).toEqual([]);

    const last = deferred<AnchorEdgeRecord[]>();
    const loading = deferred<void>();
    setCtInvokeHandlers({ vfs_anchor_edges_query_by_target: () => { loading.resolve(); return last.promise; } });
    const late = kernel.anchors.queryAnchorEdgesByTarget(primary);
    await loading.promise;
    await kernel.dispose();
    last.resolve([excerpt(pdf)]);
    expect(await late).toEqual([]);
  });

  it('disposes a delayed listener and allows reads if the host event transport is unavailable', async () => {
    const ready = deferred<() => void>();
    const off = vi.fn();
    listen.mockReturnValueOnce(ready.promise).mockRejectedValueOnce(new Error('no transport'));
    const kernel = createHostUiKernel({}, {});
    const changed = vi.fn();
    const stop = kernel.anchors.subscribeAnchorEdgesChanged(changed);
    await vi.dynamicImportSettled();
    stop();
    ready.resolve(off);
    kernel.anchors.subscribeAnchorEdgesChanged(changed);
    listen.mock.calls[0][1]({ payload: { type: 'created', node: { type: 'note' } } });
    setCtInvokeHandlers({ vfs_anchor_edges_query_by_target: () => [excerpt(pdf)] });
    expect(await kernel.anchors.queryAnchorEdgesByTarget(primary)).toEqual([excerpt(pdf)]);
    expect(off).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalled();
    await kernel.dispose();
  });
});
