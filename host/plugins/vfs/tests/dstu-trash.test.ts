import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type { DstuNode } from '../api.ts';
import plugin from '../index.ts';
import { compactTrashWithConn } from '../repository/trash.ts';
import pathsPlugin from '../../../platform/paths/index.ts';
// boundary-allow cross-plugin-impl: 安装真实 L10 notes 插件，验证 notes 表只经其写入
import notesPlugin from '../../notes/index.ts';
// boundary-allow cross-plugin-impl: 安装真实 L11 vfs-repos 插件，验证 resources 只经其写入
import reposPlugin from '../../vfs-repos/index.ts';

describe('dstu trash commands', { timeout: 60_000 }, () => {
  let root: string;
  let storage: ReturnType<typeof createStorageService>;
  let host: TestHost;
  let conn: DatabaseHandle;
  let template: string;
  const vectorDeletes: Array<[string, string]> = [];
  let assertPurged = false;

  beforeAll(async () => {
    template = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-trash-schema-'));
    const source = createStorageService({ baseDir: template, dataLocalDir: template });
    try {
      const report = await source.migrations.runAll();
      expect(report.success, report.error ?? '').toBe(true);
    } finally { source.dispose(); }
  }, 120_000);
  afterAll(() => fs.rmSync(template, { recursive: true, force: true }), 120_000);

  beforeEach(async () => {
    vectorDeletes.length = 0;
    assertPurged = false;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-trash-'));
    fs.cpSync(template, root, { recursive: true });
    storage = createStorageService({ baseDir: root, dataLocalDir: root });
    host = await createTestHost({
      plugins: [pathsPlugin, notesPlugin, reposPlugin, plugin],
      provide: { storage, vfsIndex: {
        indexing: { async deleteResourceIndex() {}, markResourcePending() {} },
        lance: { async deleteByResource(modality: string, id: string) {
          if (assertPurged) expect(conn.get('SELECT id FROM notes WHERE resource_id = ?1', [id])).toBeUndefined();
          vectorDeletes.push([modality, id]);
          return 0;
        } },
      } },
      app: { dataDir: root },
    });
    conn = host.ctx.vfsDatabase.getConn();
  }, 60_000);
  afterEach(async () => {
    await host?.dispose();
    storage?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }, 60_000);

  const invoke = <T>(cmd: string, args: Record<string, unknown> = {}) => host.invoke<T>(cmd, args);
  const create = (options: Record<string, unknown>) => invoke<DstuNode>('dstu_create', {
    path: '/',
    options,
  });

  async function createNote(name = '笔记', content = '正文'): Promise<DstuNode> {
    return create({ type: 'note', name, content });
  }

  const folder = (title: string, parentId?: string) =>
    invoke<{ id: string }>('dstu_folder_create', { title, parentId });
  const fileIn = async (folderId: string, content = 'a') => {
    const file = await create({ type: 'file', name: '同名.txt', fileBase64: Buffer.from(content).toString('base64') });
    await invoke('dstu_move_to_folder', { resourceId: file.id, targetFolderId: folderId });
    return file;
  };

  it.each([true, false])('restores overlapping trash selections once in tree order (parent first: %s)', async parentFirst => {
    const parent = await folder('单元');
    const child = await folder('课后', parent.id);
    const file = await fileIn(child.id);
    await invoke('dstu_folder_delete', { folderId: parent.id });
    const replacement = await folder('单元');
    const other = await fileIn(replacement.id, 'b');
    const paths = [parent.id, child.id, file.id].map(id => `/_trash/${id}`);
    if (!parentFirst) paths.reverse();
    await expect(invoke('dstu_restore_many', { paths })).resolves.toBe(3);
    expect(await invoke('dstu_list_trash')).toEqual([]);
    expect(conn.pluck('SELECT parent_id FROM folders WHERE id=?1', [child.id])).toBe(parent.id);
    expect(await invoke('dstu_get_resource_location', { resourceId: file.id })).toMatchObject({
      folderId: child.id, fullPath: `单元 (1)/课后/${file.id}`,
    });
    expect(await invoke('dstu_get_resource_location', { resourceId: other.id })).toMatchObject({
      folderId: replacement.id, fullPath: `单元/${other.id}`,
    });
    const restored = (host.eventsNamed('dstu:change') as Array<{ type: string; path: string }>)
      .filter(event => event.type === 'restored');
    expect(restored.map(event => event.path)).toEqual(paths);
  });

  it('keeps a separately restored file reachable when its original folder is still trashed', async () => {
    const parent = await folder('原目录');
    const file = await fileIn(parent.id);
    await invoke('dstu_folder_delete', { folderId: parent.id });
    await invoke('dstu_trash_restore', { id: file.id, itemType: 'file' });
    const root = await invoke<DstuNode[]>('dstu_list', { path: '/' });
    expect(root.map(item => item.id)).toContain(file.id);
    await invoke('dstu_trash_restore', { id: parent.id, itemType: 'folder' });
    expect(await invoke('dstu_get_resource_location', { resourceId: file.id })).toMatchObject({
      folderId: null, fullPath: `/${file.id}`,
    });
  });

  it('rolls back a file restore on membership failure and allows retry', async () => {
    const parent = await folder('保留');
    const file = await fileIn(parent.id);
    await invoke('dstu_soft_delete', { id: file.id, itemType: 'file' });
    conn.exec(`CREATE TEMP TRIGGER fail_restore BEFORE UPDATE OF deleted_at ON folder_items
      WHEN NEW.deleted_at IS NULL AND (SELECT title FROM folders WHERE id = NEW.folder_id) = '保留'
      BEGIN SELECT RAISE(ABORT, 'test membership blocked'); END`);
    const restore = () => invoke('dstu_trash_restore', { id: file.id, itemType: 'file' });
    await expect(restore()).rejects.toBeDefined();
    expect((await invoke<DstuNode[]>('dstu_list_trash')).map(row => row.id)).toEqual([file.id]);
    expect(host.eventsNamed('dstu:change')).not.toContainEqual(expect.objectContaining({ type: 'restored' }));
    await invoke('dstu_folder_rename', { folderId: parent.id, title: '重试' });
    await expect(restore()).resolves.toBeNull();
    expect(await invoke('dstu_list_trash')).toEqual([]);
    expect(await invoke('dstu_get_resource_location', { resourceId: file.id })).toMatchObject({ folderId: parent.id });
  });

  it.each(['dstu_delete_many', 'dstu_soft_delete'])('does not resurrect an earlier %s when restoring the parent', async cmd => {
    const parent = await folder('历史');
    const note = await create({ type: 'note', name: '旧记录', metadata: { folderId: parent.id } });
    const sibling = await fileIn(parent.id);
    await invoke(cmd, cmd === 'dstu_delete_many' ? { paths: [note.id] } : { id: note.id, itemType: 'note' });
    await invoke('dstu_folder_delete', { folderId: parent.id });
    await invoke('dstu_trash_restore', { id: parent.id, itemType: 'folder' });
    expect((await invoke<DstuNode[]>('dstu_list_trash')).map(node => node.id)).toEqual([note.id]);
    expect(conn.pluck('SELECT status FROM files WHERE id=?1', [sibling.id])).toBe('active');
    await invoke('dstu_trash_restore', { id: note.id, itemType: 'note' });
    expect(conn.pluck('SELECT folder_id FROM folder_items WHERE item_id=?1 AND deleted_at IS NULL', [note.id])).toBe(parent.id);
  });

  it('releases a failed batch commit so the same connection can retry', async () => {
    const note = await createNote('延期约束');
    conn.exec(`CREATE TEMP TABLE guard_parent (id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE guard_child (parent_id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TRIGGER block_commit AFTER UPDATE OF deleted_at ON notes
        WHEN NEW.deleted_at IS NOT NULL BEGIN INSERT INTO guard_child VALUES (1); END;`);
    const perform = () => invoke('dstu_delete_many', { paths: [note.id] });
    await expect(perform()).rejects.toContain('提交事务失败');
    expect(conn.inTransaction).toBe(false);
    expect(await invoke('dstu_list_trash')).toEqual([]);
    expect(host.eventsNamed('dstu:change')).not.toContainEqual(expect.objectContaining({ type: 'deleted' }));
    conn.exec('INSERT INTO guard_parent VALUES (1)');
    await expect(perform()).resolves.toBe(1);
    expect((await invoke<DstuNode[]>('dstu_list_trash')).map(row => row.id)).toEqual([note.id]);
  });

  it('soft deletes, lists and restores a note with the Rust trash paths', async () => {
    const note = await createNote('回收站笔记');
    await expect(invoke('dstu_soft_delete', { id: note.id, itemType: 'note' })).resolves.toBeNull();
    expect(conn.get<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM notes WHERE id = ?1', [note.id])!.deleted_at).not.toBeNull();

    const trash = await invoke<DstuNode[]>('dstu_list_trash', {});
    expect(trash).toHaveLength(1);
    expect(trash[0]).toMatchObject({
      id: note.id,
      path: `/_trash/${note.id}`,
      name: '回收站笔记',
      type: 'note',
      resourceId: note.resourceId,
      previewType: 'markdown',
    });
    expect(trash[0]!.createdAt).toBeGreaterThan(0);

    await expect(invoke('dstu_trash_restore', { id: note.id, itemType: 'note' }))
      .resolves.toBeNull();
    expect(conn.get<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM notes WHERE id = ?1', [note.id])!.deleted_at).toBeNull();
    await expect(invoke<DstuNode[]>('dstu_list_trash')).resolves.toEqual([]);

    const events = host.eventsNamed('dstu:change') as Array<{ type: string; path: string }>;
    expect(events.filter(event => event.type === 'deleted').at(-1))
      .toMatchObject({ path: `/notes/${note.id}` });
    expect(events.filter(event => event.type === 'restored').at(-1))
      .toMatchObject({ path: `/_trash/${note.id}` });
  });

  it('filters trash by type and applies global limit/offset after descending updated_at', async () => {
    const note = await createNote('一');
    const translation = await create({ type: 'translation', name: '译' });
    const mindmap = await create({
      type: 'mindmap',
      name: '图',
      content: '{"root":{"id":"root","text":"根"}}',
    });
    // The cross-type sort key is epoch milliseconds. Make the three
    // instants distinct even when all three transactions fit in one tick.
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    try {
      await invoke('dstu_soft_delete', { id: note.id, itemType: 'note' });
      vi.setSystemTime(start + 1);
      await invoke('dstu_soft_delete', { id: translation.id, itemType: 'translation' });
      vi.setSystemTime(start + 2);
      await invoke('dstu_soft_delete', { id: mindmap.id, itemType: 'mindmap' });
    } finally {
      vi.useRealTimers();
    }

    const all = await invoke<DstuNode[]>('dstu_list_trash', { limit: 10 });
    expect(all.map(node => node.id)).toEqual([mindmap.id, translation.id, note.id]);
    for (const node of all) expect(node.path).toBe(`/_trash/${node.id}`);

    const filtered = await invoke<DstuNode[]>('dstu_list_trash', { itemTypes: ['NOTES'] });
    expect(filtered.map(node => node.id)).toEqual([note.id]);

    const page = await invoke<DstuNode[]>('dstu_list_trash', { limit: 1, offset: 1 });
    expect(page.map(node => node.id)).toEqual([translation.id]);
  });

  it('keeps tied translations and mind maps on distinct, repeatable trash pages', async () => {
    const translation = await create({ type: 'translation', name: '译' });
    const mindmap = await create({ type: 'mindmap', name: '图', content: '{"root":{"id":"root","text":"根"}}' });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await invoke('dstu_soft_delete', { id: translation.id, itemType: 'translation' });
      await invoke('dstu_soft_delete', { id: mindmap.id, itemType: 'mindmap' });
    } finally {
      vi.useRealTimers();
    }
    const all = await invoke<DstuNode[]>('dstu_list_trash', { limit: 2 });
    expect(all.map(row => row.id).sort()).toEqual([translation.id, mindmap.id].sort());
    expect(all[0]!.updatedAt).toBe(all[1]!.updatedAt);
    const first = await invoke<DstuNode[]>('dstu_list_trash', { limit: 1, offset: 0 });
    const second = await invoke<DstuNode[]>('dstu_list_trash', { limit: 1, offset: 1 });
    expect([...first, ...second]).toEqual(all);
  });

  it('restores many paths atomically and keeps the transaction on failure', async () => {
    const first = await createNote('甲');
    const second = await createNote('乙');
    await invoke('dstu_soft_delete', { id: first.id, itemType: 'note' });
    await invoke('dstu_soft_delete', { id: second.id, itemType: 'note' });

    await expect(invoke('dstu_restore_many', { paths: [first.id, second.id] })).resolves.toBe(2);
    expect(conn.get<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM notes WHERE id = ?1', [first.id])!.deleted_at).toBeNull();
    expect(conn.get<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM notes WHERE id = ?1', [second.id])!.deleted_at).toBeNull();

    await invoke('dstu_soft_delete', { id: first.id, itemType: 'note' });
    await expect(invoke('dstu_restore_many', { paths: [first.id, 'broken_path'] }))
      .rejects.toContain('路径解析失败');
    expect(conn.get<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM notes WHERE id = ?1', [first.id])!.deleted_at).not.toBeNull();
  });

  it('permanently deletes only trashed resources, removes note assets and emits purged', async () => {
    const note = await createNote('永久删除');
    await expect(invoke('dstu_permanently_delete', { id: note.id, itemType: 'note' }))
      .rejects.toMatchObject({
        type: 'VfsError',
        message: expect.stringContaining('不在回收站中'),
      });

    const assets = path.join(host.ctx.vfsDatabase.appDataDir(), 'notes_assets', '数学', note.id);
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, 'a.png'), 'x');

    await invoke('dstu_soft_delete', { id: note.id, itemType: 'note' });
    await expect(invoke('dstu_permanently_delete', { id: note.id, itemType: 'note' }))
      .resolves.toBeNull();
    expect(conn.get('SELECT id FROM notes WHERE id = ?1', [note.id])).toBeUndefined();
    expect(fs.existsSync(assets)).toBe(false);
    expect((host.eventsNamed('dstu:change') as Array<{ type: string; path: string }>)
      .filter(event => event.type === 'purged').at(-1))
      .toMatchObject({ path: `/_trash/${note.id}` });
  });

  it('empties only the requested trash types and returns the deleted count', async () => {
    const note = await createNote('清空');
    const mindmap = await create({
      type: 'mindmap',
      name: '保留',
      content: '{"root":{"id":"root","text":"根"}}',
    });
    await invoke('dstu_soft_delete', { id: note.id, itemType: 'note' });
    await invoke('dstu_soft_delete', { id: mindmap.id, itemType: 'mindmap' });

    await expect(invoke('dstu_empty_trash', { itemTypes: ['note'] })).resolves.toBe(1);
    expect(conn.get('SELECT id FROM notes WHERE id = ?1', [note.id])).toBeUndefined();
    expect(conn.get('SELECT id FROM mindmaps WHERE id = ?1', [mindmap.id])).toBeDefined();

    await expect(invoke('dstu_empty_trash', { itemTypes: ['mindmap'] })).resolves.toBe(1);
    expect(conn.get('SELECT id FROM mindmaps WHERE id = ?1', [mindmap.id])).toBeUndefined();
  });

  function noteAsset(id: string): string {
    const dir = path.join(host.ctx.vfsDatabase.appDataDir(), 'notes_assets', 'Geometry', id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'drawing.svg');
    fs.writeFileSync(file, '<svg/>');
    return file;
  }

  it('retains assets and indexes for notes outside a filtered purge', async () => {
    const note = await createNote('Keep');
    const asset = noteAsset(note.id);
    const map = await create({ type: 'mindmap', name: 'Remove', content: '{"root":{"id":"root","text":"Map"}}' });
    await invoke('dstu_soft_delete', { itemType: 'note', id: note.id });
    await invoke('dstu_soft_delete', { itemType: 'mindmap', id: map.id });
    vectorDeletes.length = 0;
    await expect(invoke('dstu_empty_trash', { itemTypes: [] })).resolves.toBe(0);
    expect(vectorDeletes).toEqual([]);
    await expect(invoke('dstu_empty_trash', { itemTypes: ['mindmaps'] })).resolves.toBe(1);
    await invoke('dstu_trash_restore', { itemType: 'note', id: note.id });
    expect(fs.readFileSync(asset, 'utf8')).toBe('<svg/>');
    expect(vectorDeletes).toEqual([['text', map.resourceId], ['multimodal', map.resourceId]]);
  });

  it('removes only assets and indexes of notes actually purged with a folder', async () => {
    const parent = await folder('Purge');
    const nested = await createNote('Nested');
    const separate = await createNote('Separate');
    const removed = noteAsset(nested.id);
    const retained = noteAsset(separate.id);
    await invoke('dstu_move_to_folder', { resourceId: nested.id, targetFolderId: parent.id });
    await invoke('dstu_folder_delete', { folderId: parent.id });
    await invoke('dstu_soft_delete', { itemType: 'note', id: separate.id });
    vectorDeletes.length = 0;
    await expect(invoke('dstu_empty_trash', { itemTypes: ['folder'] })).resolves.toBe(1);
    expect(fs.existsSync(removed)).toBe(false);
    expect(fs.readFileSync(retained, 'utf8')).toBe('<svg/>');
    expect(vectorDeletes).toEqual([['text', nested.resourceId], ['multimodal', nested.resourceId]]);
    await expect(invoke('dstu_empty_trash')).resolves.toBe(1);
    expect(fs.existsSync(retained)).toBe(false);
    expect(vectorDeletes.slice(2)).toEqual([['text', separate.resourceId], ['multimodal', separate.resourceId]]);
  });

  it('keeps the index of a purged map whose resource still has another owner', async () => {
    const map = await create({ type: 'mindmap', name: 'Shared', content: '{"root":{"id":"root","text":"Shared"}}' });
    const id = conn.one<{ resource_id: string }>('SELECT resource_id FROM mindmaps WHERE id = ?1', [map.id]).resource_id;
    conn.run('UPDATE resources SET ref_count = 1 WHERE id = ?1', [id]);
    await invoke('dstu_soft_delete', { itemType: 'mindmap', id: map.id });
    vectorDeletes.length = 0;
    await expect(invoke('dstu_empty_trash', { itemTypes: ['mindmap'] })).resolves.toBe(1);
    expect(conn.get('SELECT id FROM mindmaps WHERE id = ?1', [map.id])).toBeUndefined();
    expect(conn.get('SELECT id FROM resources WHERE id = ?1', [id])).toBeDefined();
    expect(vectorDeletes).toEqual([]);
  });

  it('cleans released note history and individual essays removed by a folder cascade', async () => {
    const { essays, folders, resources } = host.ctx.vfsRepo;
    const parent = await folder('Drafts');
    const note = await createNote('Final');
    const old = resources.createOrReuse(conn, 'note', 'First draft', note.id, 'notes', null);
    const session = essays.createSession(conn, { title: 'Still active' });
    const round = essays.createEssay(conn, { content: 'Round', sessionId: session.id });
    const separate = essays.createEssay(conn, { content: 'Standalone' });
    folders.moveItemToFolder(conn, 'note', note.id, parent.id);
    for (const essay of [round, separate]) folders.moveItemToFolder(conn, 'essay', essay.id, parent.id);
    await invoke('dstu_folder_delete', { folderId: parent.id });
    vectorDeletes.length = 0;
    await expect(invoke('dstu_empty_trash', { itemTypes: ['folder'] })).resolves.toBe(1);
    expect(essays.getSession(conn, session.id)).not.toBeNull();
    const released = [note.resourceId!, old.resourceId, round.resourceId, separate.resourceId];
    for (const id of released) expect(resources.exists(conn, id)).toBe(false);
    for (const mode of ['text', 'multimodal']) {
      expect(vectorDeletes.filter(([m]) => m === mode).map(([, id]) => id).sort()).toEqual([...released].sort());
    }
  });

  it('cleans released map versions while retaining referenced snapshots', async () => {
    const { mindmaps, resources } = host.ctx.vfsRepo;
    const map = mindmaps.createMindmap(conn, { title: 'Versions' });
    const snapshot = (text: string) => mindmaps.createVersion(conn, map.id, JSON.stringify({ root: { text } }),
      map.title, text, 'manual').resourceId;
    const old = snapshot('Old');
    const cited = snapshot('Cited');
    resources.incrementRef(conn, cited);
    await invoke('dstu_soft_delete', { itemType: 'mindmap', id: map.id });
    vectorDeletes.length = 0;
    await expect(invoke('dstu_empty_trash', { itemTypes: ['mindmap'] })).resolves.toBe(1);
    expect(resources.exists(conn, old)).toBe(false);
    expect(resources.exists(conn, cited)).toBe(true);
    expect(vectorDeletes.filter(([, id]) => id === old)).toEqual([['text', old], ['multimodal', old]]);
    expect(vectorDeletes.some(([, id]) => id === cited)).toBe(false);
  });

  it('skips a linked note directory without touching its destination', async () => {
    const note = await createNote('Selected');
    const retained = noteAsset((await createNote('Other')).id);
    const link = path.join(path.dirname(path.dirname(retained)), note.id);
    fs.symlinkSync(path.dirname(retained), link, 'junction');
    await invoke('dstu_soft_delete', { itemType: 'note', id: note.id });
    await expect(invoke('dstu_empty_trash', { itemTypes: ['note'] })).resolves.toBe(1);
    expect(fs.readFileSync(retained, 'utf8')).toBe('<svg/>');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('never treats a dot note id as the subject directory', async () => {
    const retained = noteAsset((await createNote('Other')).id);
    const resource = host.ctx.vfsRepo.resources.createOrReuse(conn, 'note', 'Legacy', '.', 'notes', null);
    const now = new Date().toISOString();
    conn.run(`INSERT INTO notes (id, resource_id, title, created_at, updated_at, deleted_at)
      VALUES ('.', ?1, 'Legacy', ?2, ?2, ?2)`, [resource.resourceId, now]);
    await expect(invoke('dstu_empty_trash', { itemTypes: ['note'] })).resolves.toBe(1);
    expect(fs.readFileSync(retained, 'utf8')).toBe('<svg/>');
  });

  it('purge_all supports notes and textbooks only and purges the right rows', async () => {
    const note = await createNote('批量清理');
    await invoke('dstu_soft_delete', { id: note.id, itemType: 'note' });
    await expect(invoke('dstu_purge_all', { resourceType: 'notes' })).resolves.toBe(1);
    expect(conn.get('SELECT id FROM notes WHERE id = ?1', [note.id])).toBeUndefined();
    await expect(invoke('dstu_purge_all', { resourceType: 'mindmaps' }))
      .rejects.toContain("Resource type 'mindmaps' does not support purge_all operation");
  });

  it('rejects unknown soft-delete item types with the DstuError envelope', async () => {
    await expect(invoke('dstu_soft_delete', { id: 'note_x', itemType: 'widget' }))
      .rejects.toEqual({ type: 'InvalidPath', message: 'Unknown item type: widget' });
  });

  it('purges by path only after the resource is in the trash', async () => {
    const note = await createNote('路径清除');
    await expect(invoke('dstu_purge', { path: note.id }))
      .rejects.toContain('不在回收站中');
    await invoke('dstu_soft_delete', { id: note.id, itemType: 'note' });
    vectorDeletes.length = 0;
    assertPurged = true;
    await expect(invoke('dstu_purge', { path: `/数学/notes/${note.id}` })).resolves.toBeNull();
    expect(vectorDeletes).toEqual([['text', note.resourceId], ['multimodal', note.resourceId]]);
    expect(conn.get('SELECT id FROM notes WHERE id = ?1', [note.id])).toBeUndefined();
    expect((host.eventsNamed('dstu:change') as Array<{ type: string; path: string }>)
      .filter(event => event.type === 'purged').at(-1))
      .toMatchObject({ path: `/数学/notes/${note.id}` });
  });

  it('deletes many paths atomically and rolls the whole batch back on a bad path', async () => {
    const first = await createNote('批量甲');
    const second = await createNote('批量乙');
    await expect(invoke('dstu_delete_many', { paths: [first.id, second.id] })).resolves.toBe(2);
    for (const note of [first, second]) {
      expect(conn.get<{ deleted_at: string | null }>(
        'SELECT deleted_at FROM notes WHERE id = ?1', [note.id])!.deleted_at).not.toBeNull();
    }

    const third = await createNote('批量丙');
    await expect(invoke('dstu_delete_many', { paths: [third.id, 'broken_path'] }))
      .rejects.toContain("无效的资源路径 'broken_path'");
    expect(conn.get<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM notes WHERE id = ?1', [third.id])!.deleted_at).toBeNull();

    // Unlike an invalid path, a missing parsed resource fails after the first mutation.
    await expect(invoke('dstu_delete_many', { paths: [third.id, 'note_missing'] })).rejects.toContain('note_missing');
    expect(conn.get<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM notes WHERE id = ?1', [third.id])!.deleted_at).toBeNull();

    await expect(invoke('dstu_delete_many', { paths: Array.from({ length: 101 }, () => third.id) }))
      .rejects.toContain('批量操作数量超出限制：最多允许 100 个，实际 101 个');
  });

  it('moves many resources into a folder, skipping unparsable paths', async () => {
    const folder = await invoke<{ id: string }>('dstu_folder_create', { title: '批量目标' });
    const first = await createNote('移动甲');
    const second = await createNote('移动乙');

    await expect(invoke('dstu_move_many', {
      paths: [first.id, second.id, 'broken_path'],
      destFolder: folder.id,
    })).resolves.toBe(2);
    for (const note of [first, second]) {
      expect(conn.get<{ folder_id: string | null }>(
        "SELECT folder_id FROM folder_items WHERE item_id = ?1 AND item_type = 'note' AND deleted_at IS NULL",
        [note.id])!.folder_id).toBe(folder.id);
    }
    const moved = (host.eventsNamed('dstu:change') as Array<{ type: string }>)
      .filter(event => event.type === 'moved');
    expect(moved).toHaveLength(2);

    await expect(invoke('dstu_move_many', { paths: [first.id], destFolder: first.id }))
      .rejects.toContain('Destination must be a folder');
  });

  it('restores canonical resource nodes while preserving the original event path', async () => {
    const translation = await create({ type: 'translation', name: '恢复译稿',
      metadata: { sourceText: 'hello', translatedText: '你好', srcLang: 'en', tgtLang: 'zh' } });
    await invoke('dstu_soft_delete', { id: translation.id, itemType: 'translation' });
    const path = `/课程/${translation.id}`;
    const restored = await invoke<DstuNode>('dstu_restore', { path });
    expect(restored).toMatchObject({ name: '恢复译稿', path: `/${translation.id}`,
      metadata: { srcLang: 'en', tgtLang: 'zh' } });
    expect(host.eventsNamed('dstu:change').at(-1)).toMatchObject({ type: 'restored', path, node: restored });
  });

  it('rolls back revision pins on failed folder purge and releases only the selected notes on retry', async () => {
    const parent = await folder('History');
    const child = await folder('Chapter', parent.id);
    const nested = await createNote('Nested');
    const separate = await createNote('Separate');
    const kept = await createNote('Kept');
    await invoke('dstu_move_to_folder', { resourceId: nested.id, targetFolderId: child.id });
    conn.exec('UPDATE note_document_revisions SET pinned=1');
    const pinned = (id: string) => conn.pluck('SELECT pinned FROM note_document_revisions WHERE note_id=?1', [id]);
    await invoke('dstu_folder_delete', { folderId: parent.id });
    await invoke('dstu_soft_delete', { itemType: 'note', id: separate.id });
    const purge = () => invoke('dstu_permanently_delete', { itemType: 'folder', id: parent.id });
    conn.exec(`CREATE TEMP TRIGGER stop_purge BEFORE DELETE ON notes
      BEGIN SELECT RAISE(ABORT, 'purge blocked'); END`);
    await expect(purge()).rejects.toBeDefined();
    expect(conn.inTransaction).toBe(false);
    expect(pinned(nested.id)).toBe(1);
    expect(host.eventsNamed('dstu:change')).not.toContainEqual(expect.objectContaining({ type: 'purged' }));
    conn.exec('DROP TRIGGER stop_purge');
    await expect(purge()).resolves.toBeNull();
    expect(pinned(nested.id)).toBeUndefined();
    expect(pinned(separate.id)).toBe(1);
    await expect(invoke('dstu_empty_trash', { itemTypes: ['note'] })).resolves.toBe(1);
    expect(pinned(separate.id)).toBeUndefined();
    expect(pinned(kept.id)).toBe(1);
  });

  it('restores the previous contentless index if inserting its replacement fails', () => {
    conn.exec(`CREATE VIRTUAL TABLE temp.notes_fts USING fts5(title, content='');
      INSERT INTO notes_fts(rowid,title) VALUES(42,'preserved')`);
    expect(() => compactTrashWithConn(conn)).toThrow(/body/);
    expect(conn.inTransaction).toBe(false);
    expect(conn.pluck("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'preserved'")).toBe(42);
  });

  it('still vacuums and retries the checkpoint when optional maintenance fails', () => {
    conn.exec(`CREATE TEMP TABLE questions_fts(questions_fts TEXT CHECK(questions_fts != 'rebuild'))`);
    const checkpoint = vi.spyOn(conn, 'checkpoint').mockImplementationOnce(() => { throw new Error('busy'); });
    const exec = vi.spyOn(conn, 'exec');
    compactTrashWithConn(conn);
    expect(conn.pluck('SELECT questions_fts FROM questions_fts')).toBe('optimize');
    expect(exec).toHaveBeenCalledWith('VACUUM');
    expect(checkpoint.mock.calls).toEqual([['TRUNCATE'], ['TRUNCATE']]);
  });

  it('S5-14: rebuilds contentless notes_fts and VACUUMs vfs.db on hard purge leaving zero canary bytes on disk', async () => {
    const keepTitle = 'KEEP_VISIBLE_TITLE_S514';
    const keepBody = 'KEEP_VISIBLE_BODY_S514';
    const canaryTitle = 'CANARY_PURGED_TITLE_S514';
    const canaryBody = 'CANARY_PURGED_BODY_S514';
    const canaryBulkTitle = 'CANARY_EMPTY_TRASH_TITLE_S514';
    const canaryBulkBody = 'CANARY_EMPTY_TRASH_BODY_S514';
    const canaryAllTitle = 'CANARY_PURGE_ALL_TITLE_S514';
    const canaryAllBody = 'CANARY_PURGE_ALL_BODY_S514';

    const kept = await createNote(keepTitle, keepBody);
    const purgedSingle = await createNote(canaryTitle, canaryBody);
    const purgedEmptyTrash = await createNote(canaryBulkTitle, canaryBulkBody);
    const purgedAll = await createNote(canaryAllTitle, canaryAllBody);

    expect(
      conn.all<{ rowid: number }>("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'CANARY_PURGED_TITLE_S514'"),
    ).toHaveLength(1);

    await invoke('dstu_soft_delete', { id: purgedSingle.id, itemType: 'note' });
    await invoke('dstu_permanently_delete', { id: purgedSingle.id, itemType: 'note' });

    await invoke('dstu_soft_delete', { id: purgedEmptyTrash.id, itemType: 'note' });
    await invoke('dstu_empty_trash', { itemTypes: ['note'] });

    await invoke('dstu_soft_delete', { id: purgedAll.id, itemType: 'note' });
    await invoke('dstu_purge_all', { resourceType: 'notes' });

    conn.checkpoint('TRUNCATE');
    const vfsDbPath = storage.pathOf('vfs');
    const rawDiskBytes = fs.readFileSync(vfsDbPath);
    for (const secret of [
      canaryTitle,
      canaryBody,
      canaryBulkTitle,
      canaryBulkBody,
      canaryAllTitle,
      canaryAllBody,
    ]) {
      expect(rawDiskBytes.includes(Buffer.from(secret, 'utf8'))).toBe(false);
    }

    expect(
      conn.all<{ id: string }>(
        "SELECT n.id FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid WHERE notes_fts MATCH 'KEEP_VISIBLE_BODY_S514' AND n.deleted_at IS NULL",
      ),
    ).toEqual([{ id: kept.id }]);
  });
});
