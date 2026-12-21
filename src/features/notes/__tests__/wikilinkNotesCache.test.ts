/**
 * wikilinkNotesCache 生命周期单测（B3/B4）：
 * - 分页拉取突破单页 2000 上限
 * - dstu.watch 事件驱动的重命名 / 删除同步
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/dstu/adapters/notesDstuAdapter', () => ({
  notesDstuAdapter: {
    listNotes: vi.fn(),
  },
}));

vi.mock('@/dstu', () => ({
  dstu: {
    watch: vi.fn(() => () => {}),
  },
}));

import { notesDstuAdapter } from '@/dstu/adapters/notesDstuAdapter';
import { dstu } from '@/dstu';
import { emitDstuFolderChange } from '@/dstu/folderEvents';
import { addTypedEventListener } from '@/events/registry';
import type { DstuWatchEvent } from '@/dstu/types';
import {
  buildWikilinkPluginHostConfig,
  getWikilinkNotesCache,
  isWikilinkNotesCacheTruncated,
  refreshWikilinkNotesCache,
  removeWikilinkNoteFromCache,
  resolveWikilinkTarget,
  resolveWikilinkTargetWithRefresh,
  upsertWikilinkNoteCache,
  WIKILINK_CACHE_TTL_MS,
} from '../wikilinkNotesCache';
import { buildAutocompleteItems } from '@/components/crepe/plugins/wikilink/autocomplete';
import { fuzzyMatchNotes } from '@/components/crepe/plugins/wikilink/fuzzy';

const PAGE_SIZE = 1000;

function makePage(offset: number, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `note_${offset + i}`,
    name: `Note ${offset + i}`,
    path: `/folder/note_${offset + i}`,
    type: 'note',
    updatedAt: offset + i,
  }));
}

async function flushMicrotasks(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

describe('refreshWikilinkNotesCache pagination', () => {
  beforeEach(() => {
    vi.mocked(notesDstuAdapter.listNotes).mockReset();
  });

  it('pages through listNotes until a partial page arrives (beyond 2000)', async () => {
    vi.mocked(notesDstuAdapter.listNotes).mockImplementation(async (options) => {
      const offset = options?.offset ?? 0;
      const count = offset < PAGE_SIZE * 2 ? PAGE_SIZE : 500;
      return { ok: true, value: makePage(offset, count) } as never;
    });

    await refreshWikilinkNotesCache();

    expect(notesDstuAdapter.listNotes).toHaveBeenCalledTimes(3);
    expect(notesDstuAdapter.listNotes).toHaveBeenNthCalledWith(1, { limit: PAGE_SIZE, offset: 0 });
    expect(notesDstuAdapter.listNotes).toHaveBeenNthCalledWith(2, { limit: PAGE_SIZE, offset: PAGE_SIZE });
    expect(notesDstuAdapter.listNotes).toHaveBeenNthCalledWith(3, { limit: PAGE_SIZE, offset: PAGE_SIZE * 2 });
    expect(getWikilinkNotesCache()).toHaveLength(2500);
    expect(isWikilinkNotesCacheTruncated()).toBe(false);
    // 第 2001+ 篇也可解析（旧实现固定 limit 2000 会漏掉）
    expect(resolveWikilinkTarget('Note 2400')).toEqual({
      resolved: true,
      noteId: 'note_2400',
    });
    expect(resolveWikilinkTarget('Note 2400.md')).toEqual({
      resolved: true,
      noteId: 'note_2400',
    });
    expect(resolveWikilinkTarget('folder/Note 2400')).toEqual({
      resolved: true,
      noteId: 'note_2400',
    });
    removeWikilinkNoteFromCache('note_2400');
    expect(resolveWikilinkTarget('Note 2400').resolved).toBe(false);
    await expect(resolveWikilinkTargetWithRefresh('Note 2400')).resolves.toEqual({
      resolved: true,
      noteId: 'note_2400',
    });
  });

  it('keeps the previous cache when the first page fails', async () => {
    vi.mocked(notesDstuAdapter.listNotes).mockResolvedValue({
      ok: false,
      error: { toUserMessage: () => 'boom' },
    } as never);

    const before = getWikilinkNotesCache();
    await refreshWikilinkNotesCache();
    expect(getWikilinkNotesCache()).toBe(before);
  });
});

describe('dstu.watch driven lifecycle', () => {
  function getWatchHandler(): (event: DstuWatchEvent) => void {
    const call = vi.mocked(dstu.watch).mock.calls[0];
    expect(call?.[0]).toBe('*');
    return call![1] as (event: DstuWatchEvent) => void;
  }

  it('starts a single global watcher on first refresh', async () => {
    vi.mocked(notesDstuAdapter.listNotes).mockResolvedValue({ ok: true, value: [] } as never);
    await refreshWikilinkNotesCache();
    await flushMicrotasks();
    await refreshWikilinkNotesCache();
    await flushMicrotasks();
    expect(vi.mocked(dstu.watch)).toHaveBeenCalledTimes(1);
  });

  it('upserts on rename (updated) events and removes on delete', async () => {
    vi.mocked(notesDstuAdapter.listNotes).mockResolvedValue({
      ok: true,
      value: [{ id: 'n1', name: 'Old title', path: '/n1', type: 'note', updatedAt: 1 }],
    } as never);
    await refreshWikilinkNotesCache();
    await flushMicrotasks();
    expect(resolveWikilinkTarget('Old title').noteId).toBe('n1');

    const handler = getWatchHandler();

    // 重命名：updated 事件携带新 name → 旧标题失效、新标题可解析
    handler({
      type: 'updated',
      path: '/n1',
      node: { id: 'n1', name: 'New title', path: '/n1', type: 'note', updatedAt: 2 } as never,
    });
    expect(resolveWikilinkTarget('New title').noteId).toBe('n1');
    expect(resolveWikilinkTarget('Old title').resolved).toBe(false);

    // 非笔记资源事件不进缓存
    handler({
      type: 'created',
      path: '/m1',
      node: { id: 'm1', name: 'Mindmap', path: '/m1', type: 'mindmap', updatedAt: 3 } as never,
    });
    expect(resolveWikilinkTarget('Mindmap').resolved).toBe(false);

    // 删除：按路径末段移除
    handler({ type: 'deleted', path: '/n1' });
    expect(resolveWikilinkTarget('New title').resolved).toBe(false);
  });

  it('removeWikilinkNoteFromCache is a no-op for unknown ids', () => {
    const before = getWikilinkNotesCache();
    removeWikilinkNoteFromCache('missing-id');
    expect(getWikilinkNotesCache()).toBe(before);
  });
});

describe('TTL guard, alias resolution, and precomputed autocomplete keys', () => {
  it('skips redundant full-library pagination within WIKILINK_CACHE_TTL_MS unless forced or expired', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const listMock = vi.fn(async () => ({
        ok: true,
        value: [
          {
            id: 'note_ttl',
            name: 'Linear Algebra',
            path: '/Math/note_ttl',
            type: 'note',
            updatedAt: 10,
            metadata: { props: { aliases: 'LA, 线代' } },
          },
        ],
      }));
      vi.mocked(notesDstuAdapter.listNotes).mockImplementation(listMock as never);

      await refreshWikilinkNotesCache();
      expect(listMock).toHaveBeenCalledTimes(1);
      expect(resolveWikilinkTarget('LA')).toEqual({ resolved: true, noteId: 'note_ttl' });
      expect(resolveWikilinkTarget('线代')).toEqual({ resolved: true, noteId: 'note_ttl' });

      // Tab switches within 10s TTL do not re-paginate 20,000 notes
      now += WIKILINK_CACHE_TTL_MS - 500;
      await refreshWikilinkNotesCache();
      await refreshWikilinkNotesCache();
      expect(listMock).toHaveBeenCalledTimes(1);

      // Advancing past TTL triggers a fresh pagination
      now += 1000;
      await refreshWikilinkNotesCache();
      expect(listMock).toHaveBeenCalledTimes(2);

      // Explicit force bypasses TTL
      await refreshWikilinkNotesCache({ force: true });
      expect(listMock).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('reuses precomputed lowerTitle and titleCounts without per-keystroke O(N) toLocaleLowerCase', async () => {
    vi.mocked(notesDstuAdapter.listNotes).mockResolvedValue({
      ok: true,
      value: [
        { id: 'dup_1', name: 'Shared Note', path: '/A/dup_1', type: 'note', updatedAt: 2 },
        { id: 'dup_2', name: 'Shared Note', path: '/B/dup_2', type: 'note', updatedAt: 1 },
        {
          id: 'alias_1',
          name: 'Quantum Mechanics',
          path: '/Phys/alias_1',
          type: 'note',
          updatedAt: 3,
          metadata: { props: { aliases: ['QM', '量子力学'] } },
        },
      ],
    } as never);

    await refreshWikilinkNotesCache({ force: true });
    upsertWikilinkNoteCache({ id: 'extra_1', title: 'Extra Topic', path: '/C/extra_1', updatedAt: 4 });

    const hostConfig = buildWikilinkPluginHostConfig('dup_1');
    const candidates = hostConfig.getNotes();

    const lowerSpy = vi.spyOn(String.prototype, 'toLocaleLowerCase');
    try {
      // Query itself uses 1 toLocaleLowerCase call; none of the cached note titles/aliases should re-run it!
      lowerSpy.mockClear();
      const items = buildAutocompleteItems(candidates, 'Shared', 8);
      expect(lowerSpy.mock.calls.length).toBeLessThanOrEqual(1);
      // Even though dup_1 was excluded as self, dup_2 still knows "Shared Note" is duplicated across the vault
      const dup2Item = items.find((item) => item.kind === 'note' && item.note.id === 'dup_2');
      expect(dup2Item?.insert).toEqual({ target: 'dup_2', label: 'Shared Note' });

      // Alias fuzzy matching finds Quantum Mechanics via "量子"
      expect(fuzzyMatchNotes(candidates, '量子', 8).map((n) => n.id)).toEqual(['alias_1']);
    } finally {
      lowerSpy.mockRestore();
    }
  });
});

describe('wikilink refresh races', () => {
  const old = {
    id: 'note_a', name: '代数', path: '/课程/note_a', type: 'note', updatedAt: 10,
    metadata: { props: { aliases: 'LA' } },
  } as const;
  const second = { ...old, id: 'note_b', name: '平面', path: '/课程/note_b', metadata: { props: {} } };
  const list = vi.mocked(notesDstuAdapter.listNotes);
  const watch = () => vi.mocked(dstu.watch).mock.calls[0]![1] as (event: DstuWatchEvent) => void;

  it('removes withdrawn aliases immediately and notifies mounted links while preserving sparse updates', async () => {
    list.mockResolvedValue({ ok: true, value: [old] } as never);
    await refreshWikilinkNotesCache({ force: true });
    await vi.waitFor(() => expect(dstu.watch).toHaveBeenCalled());
    const notify = vi.fn();
    const dispose = addTypedEventListener('notes:wikilink-index-updated', notify);
    try {
      const changed = { ...old, metadata: { props: {} }, updatedAt: 11 };
      watch()({ type: 'updated', path: old.path, node: changed as never });
      expect(resolveWikilinkTarget('LA').noteId).toBeNull();
      await flushMicrotasks();
      expect(notify).toHaveBeenCalled();
      watch()({ type: 'updated', path: old.path, node: {
        ...old, updatedAt: 12, metadata: { props: { Alias: '线代', aliases: 'Algebra' } },
      } as never });
      watch()({ type: 'updated', path: old.path, node: { ...old, updatedAt: 13, metadata: undefined } as never });
      expect(resolveWikilinkTarget('线代').noteId).toBe(old.id);
      expect(resolveWikilinkTarget('Algebra').noteId).toBe(old.id);
    } finally {
      dispose();
    }
  });

  it('keeps moves, deletions and creations received while an old list response is in flight', async () => {
    list.mockResolvedValue({ ok: true, value: [old, second] } as never);
    await refreshWikilinkNotesCache({ force: true });
    await vi.waitFor(() => expect(dstu.watch).toHaveBeenCalled());
    let finish!: () => void;
    list.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ ok: true, value: [old, second] } as never);
    }));
    const pending = refreshWikilinkNotesCache({ force: true });
    const moved = { ...old, path: '/新/note_a', updatedAt: 11, name: 'New name' };
    watch()({ type: 'moved', path: moved.path, oldPath: old.path, node: moved as never });
    watch()({ type: 'deleted', path: second.path });
    watch()({ type: 'created', path: '/note_c', node: {
      ...second, path: '/note_c', id: 'note_c', name: '新建',
    } as never });
    finish();
    await pending;
    expect(resolveWikilinkTarget('新/New name').noteId).toBe(old.id);
    expect(resolveWikilinkTarget('平面').noteId).toBeNull();
    expect(resolveWikilinkTarget('新建').noteId).toBe('note_c');
    expect(resolveWikilinkTarget('/New name').noteId).toBeNull();
  });

  it.each([false, true])('merges a bare-ID metadata save with a folder listing (explicit move: %s)', async (explicitMove) => {
    list.mockResolvedValue({ ok: true, value: [old] } as never);
    await refreshWikilinkNotesCache({ force: true });
    await vi.waitFor(() => expect(dstu.watch).toHaveBeenCalled());
    const moved = { ...old, path: '/新/note_a' };
    // A folder-only move is visible in the listing. An explicit move event
    // can arrive after the listing was taken, so that listing is stale.
    list.mockResolvedValueOnce({ ok: true, value: [explicitMove ? old : moved] } as never);
    const pending = refreshWikilinkNotesCache({ force: true });
    if (explicitMove) {
      watch()({ type: 'moved', path: moved.path, oldPath: old.path, node: moved as never });
    }
    watch()({ type: 'updated', path: '/note_a', node: {
      ...old, path: '/note_a', metadata: { props: { alias: '新别名' } }, updatedAt: 12,
    } as never });
    expect(resolveWikilinkTarget(explicitMove ? '新/代数' : '课程/代数').noteId).toBe(old.id);
    expect(resolveWikilinkTarget('新别名').noteId).toBe(old.id);
    await pending;
    expect(resolveWikilinkTarget('课程/代数').noteId).toBeNull();
    expect(resolveWikilinkTarget('新/代数').noteId).toBe(old.id);
    expect(resolveWikilinkTarget('LA').noteId).toBeNull();
    expect(resolveWikilinkTarget('新别名').noteId).toBe(old.id);
  });

  it('keeps the real folder on bare-ID saves and the title on sparse move events', async () => {
    list.mockResolvedValue({ ok: true, value: [old] } as never);
    await refreshWikilinkNotesCache({ force: true });
    await vi.waitFor(() => expect(dstu.watch).toHaveBeenCalled());
    const notify = vi.fn();
    const dispose = addTypedEventListener('notes:wikilink-index-updated', notify);
    try {
      watch()({ type: 'updated', path: '/note_a', node: { ...old, path: '/note_a', updatedAt: 11 } as never });
      expect(resolveWikilinkTarget('课程/代数').noteId).toBe(old.id);
      expect(notify).not.toHaveBeenCalled();
      watch()({ type: 'moved', path: '/新/note_a', node: {
        ...old, name: old.id, path: '/新/note_a', metadata: undefined,
      } as never });
      expect(resolveWikilinkTarget('新/代数').noteId).toBe(old.id);
      expect(resolveWikilinkTarget('课程/代数').noteId).toBeNull();
      expect(resolveWikilinkTarget('LA').noteId).toBe(old.id);
    } finally {
      dispose();
    }
  });

  it('coalesces folder table notifications and re-reads descendants after a stale listing', async () => {
    vi.useFakeTimers();
    try {
      list.mockResolvedValue({ ok: true, value: [old] } as never);
      await refreshWikilinkNotesCache({ force: true });
      let finish!: () => void;
      list.mockClear().mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({ ok: true, value: [old] } as never);
      })).mockResolvedValue({ ok: true, value: [{ ...old, path: '新/note_a' }] } as never);
      const pending = refreshWikilinkNotesCache({ force: true });
      emitDstuFolderChange({ kind: 'item-moved', itemType: 'note', itemId: old.id });
      emitDstuFolderChange({ kind: 'folder-renamed' });
      await vi.advanceTimersByTimeAsync(3100);
      finish();
      await pending;
      await flushMicrotasks();
      expect(list).toHaveBeenCalledTimes(2);
      expect(resolveWikilinkTarget('新/代数').noteId).toBe(old.id);
      emitDstuFolderChange({ kind: 'items-reordered' });
      emitDstuFolderChange({ kind: 'item-moved', itemType: 'file', itemId: 'file_one' });
      await vi.advanceTimersByTimeAsync(3100);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not commit a partial library when the next page fails', async () => {
    list.mockResolvedValueOnce({ ok: true, value: [second] } as never);
    await refreshWikilinkNotesCache({ force: true });
    list.mockResolvedValueOnce({ ok: true, value: makePage(0, PAGE_SIZE) } as never)
      .mockResolvedValueOnce({ ok: false, error: new Error('offline') } as never);
    await refreshWikilinkNotesCache({ force: true });
    expect(resolveWikilinkTarget('平面').noteId).toBe(second.id);
    expect(resolveWikilinkTarget('Note 1').resolved).toBe(false);
  });
});
