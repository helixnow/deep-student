import { afterEach, describe, expect, it } from 'vitest';
import type { MemoryListItem, MemorySearchResult } from '../api.ts';
import type { MemoryServiceImpl } from '../src/service.ts';
import { sanitizeSpaceFolderLabel } from '../src/namespace-scope.ts';
import { setupMemoryHost, type MemoryHost } from './support.ts';

let current: MemoryHost | undefined;
afterEach(async () => { await current?.dispose(); current = undefined; });

async function setup() {
  current = await setupMemoryHost();
  const { host, db, notes } = current;
  const service = host.ctx.memory as unknown as MemoryServiceImpl;
  const root = await host.invoke('memory_create_root_folder', { title: '记忆' }) as string;
  const visible = service.ensureFolder(root, '课程/数学');
  const hidden = service.ensureFolder(root, '课程/__system__/历史');
  const add = (folderId: string, title: string, content: string, tags: string[] = []) =>
    notes.repository.createNoteInFolder({ title, content, tags }, folderId, db);
  const list = (limit: number, offset: number, folderPath?: string) =>
    host.invoke('memory_list', { limit, offset, folderPath }) as Promise<MemoryListItem[]>;
  return { host, db, service, root, visible, hidden, add, list };
}

describe('user memory commands', () => {
  it('preserves a legacy root profile even when tagged and formatted like a generated summary', async () => {
    const { host, service, root, add } = await setup();
    service.ensureFolder(root, '__system__');
    const content = '## 偏好\n- 习惯图解';
    add(root, '__user_profile__', content, ['_system']);
    expect(await host.invoke('memory_get_profile', {})).toEqual([{ category: '画像', content }]);
  });

  it('keeps scoped profiles in their namespace when a generated global summary exists', async () => {
    const { service, root, visible, add } = await setup();
    add(visible, '全局课程', '全局笔记', ['_type:study']);
    service.refreshProfileSummary();
    expect(service.getProfileSummary()).toContain('全局课程');
    expect(service.scoped({ spaceId: 'gone', memoryScope: 'space_isolated' }).getProfile()).toEqual([]);

    const space = service.ensureFolder(root, 'Spaces/A');
    add(space, '__user_profile__', '空间画像', ['_system']);
    const scoped = service.scoped({ spaceId: 'A', memoryScope: 'space_isolated', namespaceFolderId: space });
    expect(scoped.getProfile()).toEqual([{ category: '画像', content: '空间画像' }]);
  });

  it('displays free-form edits to a system profile', async () => {
    const { host, db, service, root, visible, add } = await setup();
    add(visible, '课程', '笔记', ['_type:study']);
    const system = service.ensureFolder(root, '__system__');
    const note = add(system, '__user_profile__', '## 课程\n- 课程', ['_system']);
    current!.notes.repository.updateNote(note.id, { content: '我想先复习几何' }, db);
    expect(await host.invoke('memory_get_profile', {})).toEqual([{ category: '画像', content: '我想先复习几何' }]);
  });

  it('reads the current study title after a Notes edit without rewriting saved profiles', async () => {
    const { host, db, service, visible, add } = await setup();
    const note = add(visible, '物理薄弱环节', '先画受力图', ['_type:study']);
    service.refreshProfileSummary();
    const saved = service.getProfileSummary();
    expect(saved).toContain('[学习记忆] 物理薄弱环节');

    current!.notes.repository.updateNote(note.id, { title: '物理已掌握', content: '可以独立作答' }, db);
    expect(await host.invoke('memory_get_profile', {})).toEqual([
      { category: '画像', content: '## 课程/数学\n- [学习记忆] 物理已掌握' },
    ]);
    expect(service.getProfileSummary()).toBe(saved);
    db.run("UPDATE notes SET deleted_at='2026-01-01' WHERE id=?1", [note.id]);
    expect(await host.invoke('memory_get_profile', {})).toEqual([]);
  });

  it('normalizes C0, DEL, C1 and separators without stripping visible multilingual labels', () => {
    for (let code = 0; code <= 0x9f; code++) {
      if (code >= 0x20 && code < 0x7f) continue;
      expect(sanitizeSpaceFolderLabel('中文' + String.fromCharCode(code) + 'Δ', 'grp_A')).toBe('中文 Δ');
    }
    expect(sanitizeSpaceFolderLabel('  中文/ \\\t 😄\u200dπ・é  ', 'grp_A')).toBe('中文 😄\u200dπ・é');
    expect(sanitizeSpaceFolderLabel('__system__', 'grp_A')).toBe('Space-grp_A');
    expect(sanitizeSpaceFolderLabel(String.fromCharCode(0, 127, 159), 'grp_A')).toBe('Space-grp_A');
    expect(sanitizeSpaceFolderLabel('😀'.repeat(81), 'grp_A')).toBe('😀'.repeat(80));
  });

  it('paginates visible notes in a stable order before and after removing page boundaries', async () => {
    const { host, db, root, service, hidden, add, list } = await setup();
    // The maintenance pass merges duplicates in folders with more than 20
    // active notes. Keep identical titles across multiple smaller folders.
    const folders = Array.from({ length: 26 }, (_, i) => service.ensureFolder(root, '课程/课时' + i));
    const ids: string[] = [];
    db.transaction(() => {
      for (let i = 0; i < 505; i++) {
        add(hidden, '同名', '内部' + i);
        ids.push(add(folders[i % folders.length]!, '同名', '微积分' + i).id);
      }
      const deleted = add(folders[0]!, '已删除', '已删除');
      db.run("UPDATE notes SET deleted_at='2026-01-01' WHERE id=?1", [deleted.id]);
      db.run("UPDATE notes SET updated_at='2026-01-01T00:00:00.000Z'");
    });
    ids.sort();
    const pageIds = async (limit: number, offset: number) => (await list(limit, offset)).map(item => item.id);
    expect(await pageIds(1, 0)).toEqual(ids.slice(0, 1));
    expect(await pageIds(600, 0)).toEqual(ids.slice(0, 500));
    expect(await pageIds(100, 500)).toEqual(ids.slice(500));
    expect(await pageIds(1, ids.length)).toEqual([]);
    expect(await pageIds(1, 4294967295)).toEqual([]);
    expect(await list(20, 0, '课程/__system__')).toEqual([]);
    const removed = [...ids.slice(0, 100), ...ids.slice(500)];
    expect(await host.invoke('memory_batch_delete', { noteIds: removed }))
      .toMatchObject({ succeeded: removed.length, failed: 0 });
    await service.spawnPostWriteMaintenance();
    const remaining: string[] = [];
    for (let offset = 0; offset < 400; offset += 100) remaining.push(...await pageIds(100, offset));
    expect(remaining).toEqual(ids.slice(100, 500));
    expect(await pageIds(100, 400)).toEqual([]);
  });

  it('only fills missing keyword hits from the current live root and treats wildcards literally', async () => {
    const { host, visible, hidden, add } = await setup();
    const first = add(visible, 'Résumé 文献', '精读' + 'π'.repeat(3000) + '蓝色 😀 100%_complete');
    const second = add(visible, '同名', '100zzcomplete');
    add(visible, 'Résumé 文献', '蓝色', ['_archived']);
    add(visible, 'Résumé 文献', '蓝色', ['_system']);
    add(hidden, 'Résumé 文献', '蓝色');
    const search = (query: string) => host.invoke('memory_search', { query, topK: 20 }) as Promise<MemorySearchResult[]>;
    for (const query of ['Résumé', '😀', '蓝', '100%_complete']) {
      const result = await search(query);
      expect(result.map(hit => hit.noteId)).toEqual([first.id]);
      expect(Array.from(result[0]!.chunkText).length).toBeLessThan(500);
      if (query !== 'Résumé') expect(result[0]!.chunkText).toContain(query);
    }
    expect((await search('同名')).map(hit => hit.noteId)).toEqual([second.id]);
    expect(await search('')).toEqual([]);
    expect(await search('absent')).toEqual([]);
    await host.invoke('memory_set_privacy_mode', { enabled: true });
    expect(await search('蓝')).toEqual([]);
  });

  it('reports an unavailable search route separately from a successful empty response', async () => {
    const { host, visible, add } = await setup();
    add(visible, '例题', '学习计划');
    current!.retrieval.responder = request => ({
      plan: { queryModality: 'text', topK: request.topK, routes: [], imageFallbackChain: [] },
      capabilitySnapshot: {} as never, queryDerivations: [],
      result: { hits: [], failures: [{
        routeId: 'fts', profileId: null, dimension: null, error: 'unavailable', timedOut: false,
      }] },
    });
    await expect(host.invoke('memory_search', { query: '复习' })).rejects.toThrow();
    current!.retrieval.responder = null;
    expect(await host.invoke('memory_search', { query: '复习' })).toEqual([]);
  });

  it('does not let a concurrently hidden literal match consume the only result slot', async () => {
    const { host, db, visible, add } = await setup();
    const kept = add(visible, '微积分', '复习 Euler');
    const hidden = add(visible, '微积分', '内部 Euler');
    db.run("UPDATE notes SET updated_at='2030-01-01' WHERE id=?1", [hidden.id]);
    current!.retrieval.responder = request => {
      db.run('UPDATE notes SET tags=?1 WHERE id=?2', [JSON.stringify(['_system']), hidden.id]);
      return {
        plan: { queryModality: 'text', topK: request.topK, routes: [], imageFallbackChain: [] },
        capabilitySnapshot: {} as never, queryDerivations: [], result: { hits: [], failures: [] },
      };
    };
    expect(await host.invoke('memory_search', { query: 'Euler', topK: 1 }))
      .toMatchObject([{ noteId: kept.id, chunkText: '复习 Euler' }]);
  });

  it('keeps internal names, paths, system tags and tombstones out of tree and detail commands', async () => {
    const { host, db, service, visible, hidden, add, list } = await setup();
    const kept = add(visible, '__init__.py', 'public', ['_archived']);
    const secret = [
      add(visible, ' # __user_profile__.md ', 'profile'),
      add(visible, '日程', 'profile', ['_system']),
      add(hidden, '历史', 'internal'),
      add(visible, '__daily_log_2026-01-01__', 'daily'),
      add(visible, '已删除', 'deleted'),
    ];
    db.run("UPDATE notes SET deleted_at='2026-01-01' WHERE id=?1", [secret.at(-1)!.id]);
    const tree = JSON.stringify(await host.invoke('memory_get_tree', {}));
    expect(tree).toContain(kept.id);
    for (const row of secret) {
      expect.soft(tree).not.toContain(row.id);
      expect.soft(await host.invoke('memory_read', { noteId: row.id })).toBeNull();
    }
    expect(await list(100, 0)).toMatchObject([{ id: kept.id, isArchived: true }]);
    expect(await host.invoke('memory_read', { noteId: kept.id })).toMatchObject({ content: 'public' });
    // Maintenance still needs access to its own notes via the private service.
    expect(service.read(secret[2]!.id)?.content).toBe('internal');
  });

  it('checks system tags again when retrieval finishes and ignores stale scope membership', async () => {
    const { service, root, visible, add, db } = await setup();
    const spaceB = service.ensureFolder(root, 'Spaces/B');
    const spaceA = service.ensureFolder(root, 'Spaces/A');
    const scoped = service.scoped({ spaceId: 'A', memoryScope: 'space_isolated', namespaceFolderId: spaceA });
    const changed = add(spaceA, '同名', 'private');
    const moved = add(spaceA, '同名', 'moved');
    const kept = add(spaceA, '同名', 'public');
    const hidden = add(service.ensureFolder(spaceA, '__system__'), '同名', 'hidden');
    const other = add(spaceB, '同名', 'other');
    const global = add(visible, '同名', 'global');
    current!.retrieval.responder = request => {
      db.run('UPDATE notes SET tags=?1 WHERE id=?2', [JSON.stringify(['_system']), changed.id]);
      db.run("UPDATE folder_items SET folder_id=?1 WHERE item_type='note' AND item_id=?2", [spaceB, moved.id]);
      return {
        plan: { queryModality: 'text', topK: request.topK, routes: [], imageFallbackChain: [] },
        capabilitySnapshot: {} as never, queryDerivations: [],
        result: {
          failures: [],
          hits: [changed, moved, hidden, other, global, kept].map(row => ({
            hit: {
              identity: { resourceId: row.resourceId, chunkIndex: 0, pageIndex: null },
              embeddingId: '', text: row.id, title: null, resourceType: 'note', sourceId: null,
              folderId: null, blobHash: null, imageUrl: null, rawScore: null, metadata: null,
            },
            rrfScore: 1, provenance: [],
          })),
        },
      };
    };
    const results: MemorySearchResult[] = await scoped.search('同名', 10);
    expect(current!.retrieval.requests[0]?.resourceIds?.sort())
      .toEqual([changed.resourceId, moved.resourceId, kept.resourceId].sort());
    expect(results.map(hit => hit.noteId)).toEqual([kept.id]);
    expect(scoped.list(null, 20, 0).map(row => row.id)).toEqual([kept.id]);
  });
});
