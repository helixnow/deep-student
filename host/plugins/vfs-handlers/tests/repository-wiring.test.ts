import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { VfsMindMap, VfsMindMapVersion } from '../../../../contracts/ipc/generated/L13-vfs-api.ts';
import { createVfsHost, type VfsHost } from './harness.ts';

let vfs: VfsHost;
beforeEach(async () => { vfs = await createVfsHost(); }, 120_000);
afterEach(async () => { await vfs?.dispose(); });
const invoke = <T = unknown>(name: string, args: Record<string, unknown> = {}) => vfs.host.invoke(name, args) as Promise<T>;

describe('handlers.rs commands wired to real L11 repositories', { timeout: 120_000 }, () => {
  it('publishes the initial file title to DSTU and preserves a concurrent rename while saving content', async () => {
    const createdAt = new Date().toISOString();
    const content = (text: string) => JSON.stringify({
      version: '1.0', root: { id: 'root', text, children: [] }, meta: { createdAt },
    });
    const create = (title: string) => invoke<VfsMindMap>('vfs_create_mindmap', {
      params: { title, content: content('Central Topic') },
    });
    const saveInitialTitle = (map: VfsMindMap, title: string) => invoke<VfsMindMap>('vfs_update_mindmap', {
      mindmapId: map.id,
      params: { title, expectedTitle: map.title, expectedUpdatedAt: map.updatedAt, content: content(title) },
    });
    const first = await create('New Mind Map');
    const updated = await saveInitialTitle(first, '光合作用');
    expect(updated.title).toBe('光合作用');
    expect(vfs.host.eventsNamed('dstu:change')).toEqual([expect.objectContaining({
      type: 'updated', path: `/${first.id}`,
      node: expect.objectContaining({ type: 'mindmap', id: first.id, name: '光合作用' }),
    })]);
    expect(vfs.host.eventsNamed(`dstu:change:/${first.id}`)).toHaveLength(1);

    const other = await create('New Mind Map 2');
    await invoke('dstu_rename', { path: `/${other.id}`, newName: '自定文件名' });
    const staleSave = await saveInitialTitle(other, '叶绿素');
    expect(staleSave.title).toBe('自定文件名');
    expect(await invoke('vfs_get_mindmap_content', { mindmapId: other.id })).toBe(content('叶绿素'));
    expect(vfs.host.eventsNamed(`dstu:change:/${other.id}`)).toHaveLength(1);
    expect(await invoke('dstu_list', { path: '/', options: { typeFilter: 'mindmap' } })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first.id, name: '光合作用' }),
        expect.objectContaining({ id: other.id, name: '自定文件名' }),
      ]),
    );
  });

  it('keeps referenced mindmap content stable through merged autosaves, trash and startup cleanup', async () => {
    const content = (text: string) => JSON.stringify({
      version: '1.0', root: { id: 'root', text, children: [] }, meta: { createdAt: '2026-12-01T10:00:00Z' },
    });
    const first = await invoke<VfsMindMap>('vfs_create_mindmap', {
      params: { title: '光合作用', content: content('光反应') },
    });
    const mindmapId = first.id;
    const save = (text: string) => invoke<VfsMindMap>('vfs_update_mindmap', {
      mindmapId, params: { versionSource: 'auto', content: content(text) },
    });
    const retain = (map: VfsMindMap) => invoke('vfs_increment_ref', { resourceId: map.resourceId });
    const read = (map: VfsMindMap) => invoke('vfs_get_resource', { resourceId: map.resourceId });
    await retain(first);
    const second = await save('暗反应');
    await retain(second);
    const last = await save('卡尔文循环');
    await retain(last);
    expect(await read(second)).toMatchObject({ data: content('暗反应'), refCount: 1 });
    expect(await invoke('vfs_get_mindmap_content', { mindmapId })).toBe(content('卡尔文循环'));

    await invoke('vfs_delete_mindmap', { mindmapId });
    await invoke('dstu_purge', { path: `/${mindmapId}` });
    expect(await invoke('vfs_get_mindmap', { mindmapId })).toBeNull();
    const db = vfs.storage.database('vfs');
    const sweep = () => {
      db.run("UPDATE resources SET updated_at = 1 WHERE type = 'mindmap'");
      return vfs.host.ctx.vfsRepo.resources.cleanupOrphanNoteMindmapResources(db, 86_400_000);
    };
    expect(sweep()).toBe(0);
    expect(await read(first)).toMatchObject({ data: content('光反应'), refCount: 1 });
    expect(await read(second)).toMatchObject({ data: content('暗反应'), refCount: 1 });
    expect(await read(last)).toMatchObject({ data: content('卡尔文循环'), refCount: 1 });
    await invoke('vfs_decrement_ref', { resourceId: second.resourceId });
    expect(sweep()).toBe(1);
    expect(await read(second)).toBeNull();
  });

  it('persists mindmaps, versions, restore backups, favorites and soft deletion', async () => {
    const db = vfs.storage.database('vfs');
    const folder = { id: 'fld_maps', title: 'Maps', isExpanded: true, isFavorite: false,
      sortOrder: 0, createdAt: Date.now(), updatedAt: Date.now() };
    vfs.host.ctx.vfsRepo.folders.createFolder(db, folder);
    const map = await invoke<VfsMindMap>('vfs_create_mindmap', { params: { title: 'Map', folderId: folder.id } });
    expect(map.id).toMatch(/^mm_/);
    expect(map.defaultView).toBe('mindmap');
    expect(await invoke('vfs_get_mindmap', { mindmapId: map.id })).toEqual(map);
    const original = await invoke<string>('vfs_get_mindmap_content', { mindmapId: map.id });
    expect(JSON.parse(original).root.text).toBe('根节点');
    expect(vfs.host.ctx.vfsRepo.folders.listItemsByFolder(db, folder.id).map(item => item.itemId)).toContain(map.id);
    const shared = await invoke<VfsMindMap>('vfs_create_mindmap', { params: { title: 'Shared', content: original } });
    expect(shared.resourceId).toBe(map.resourceId);
    const changed = JSON.stringify({ ...JSON.parse(original), root: { id: 'root', text: 'Changed', children: [] } });
    const updated = await invoke<VfsMindMap>('vfs_update_mindmap', { mindmapId: map.id,
      params: { content: changed, expectedUpdatedAt: map.updatedAt, versionSource: 'auto' } });
    expect(updated.resourceId).not.toBe(shared.resourceId);
    expect(await invoke('vfs_get_mindmap_content', { mindmapId: shared.id })).toBe(original);
    expect(await invoke('vfs_get_mindmap_content', { mindmapId: map.id })).toBe(changed);
    const versions = await invoke<VfsMindMapVersion[]>('vfs_get_mindmap_versions', { mindmapId: map.id });
    expect(versions.length).toBeGreaterThan(0);
    const previous = versions.find(version => version.source === 'auto')!;
    expect(previous).toBeDefined();
    expect(await invoke('vfs_get_mindmap_version', { versionId: previous.versionId })).toEqual(previous);
    expect(await invoke('vfs_get_mindmap_version_content', { versionId: previous.versionId })).toBe(original);
    await expect(invoke('vfs_update_mindmap', { mindmapId: map.id,
      params: { content: original, expectedUpdatedAt: '2000-01-01T00:00:00Z' } })).rejects.toEqual(expect.any(String));
    expect(await invoke('vfs_get_mindmap_content', { mindmapId: map.id })).toBe(changed);
    expect(await invoke('vfs_restore_mindmap_version', { versionId: previous.versionId })).toMatchObject({ id: map.id });
    expect(await invoke('vfs_get_mindmap_content', { mindmapId: map.id })).toBe(original);
    const restoredVersions = await invoke<VfsMindMapVersion[]>('vfs_get_mindmap_versions', { mindmapId: map.id });
    const backup = restoredVersions.find(version => version.source === 'restore_backup')!;
    expect(backup).toBeDefined();
    // Copy-on-write snapshot immutability preserves updated.resourceId for backup
    // while allocating a new resource for the restored mindmap content.
    expect(backup.resourceId).toBe(updated.resourceId);
    expect(await invoke('vfs_get_mindmap_version_content', { versionId: backup.versionId })).toBe(changed);
    await invoke('vfs_delete_mindmap', { mindmapId: shared.id });
    await invoke('vfs_set_mindmap_favorite', { mindmapId: map.id, isFavorite: true });
    expect(await invoke('vfs_list_mindmaps')).toEqual([expect.objectContaining({ id: updated.id, isFavorite: true })]);
    await invoke('vfs_delete_mindmap', { mindmapId: map.id });
    expect(await invoke('vfs_get_mindmap', { mindmapId: map.id })).toBeNull();
    expect(await invoke('vfs_list_mindmaps')).toEqual([]);
  });

  it('preserves version snapshot resource immutability on single-map update (COW)', async () => {
    const map = await invoke<VfsMindMap>('vfs_create_mindmap', { params: { title: 'Single' } });
    const original = await invoke<string>('vfs_get_mindmap_content', { mindmapId: map.id });
    const changed = JSON.stringify({ ...JSON.parse(original), root: { id: 'root', text: 'Changed', children: [] } });
    await invoke('vfs_update_mindmap', { mindmapId: map.id, params: { content: changed } });
    const versions = await invoke<VfsMindMapVersion[]>('vfs_get_mindmap_versions', { mindmapId: map.id });
    expect(versions).toHaveLength(1);
    expect(versions[0]!.resourceId).toBe(map.resourceId);
    expect(await invoke('vfs_get_mindmap_version_content', { versionId: versions[0]!.versionId })).toBe(original);
  });

  it('reads attachment metadata and bounded content through resource aliases and soft deletes', async () => {
    const db = vfs.storage.database('vfs');
    const repos = vfs.host.ctx.vfsRepo;
    const uploaded = await repos.attachments.uploadBytesWithConn(db, vfs.host.ctx.vfsDatabase.blobsDir(),
      { name: 'sample.txt', mimeType: 'text/plain', base64Content: '' }, Buffer.from('hello'));
    const id = uploaded.sourceId;
    expect(await invoke('vfs_get_attachment', { attachmentId: id })).toEqual(uploaded.attachment);
    // Rust get_content_bounded uses the conservative inline-base64 upper bound (8 * 3 / 4).
    const args = { attachmentId: uploaded.attachment.resourceId, maxBytes: 6 };
    expect(await invoke('vfs_get_attachment_content', args)).toEqual({ content: 'aGVsbG8=', found: true });
    expect(await invoke('vfs_get_attachment_content', { ...args, maxBytes: 5 })).toEqual({
      content: null, found: false, error: "Invalid argument 'max_bytes': attachment content exceeds preview limit: 6 > 5 bytes",
    });
    expect(await invoke('vfs_get_attachment_content', { attachmentId: 'res_missing' })).toEqual({ content: null, found: false });
    await invoke('vfs_delete_attachment', { attachmentId: id });
    // attachment_repo.rs:1874 deliberately reads deleted rows as well.
    expect(await invoke('vfs_get_attachment', { attachmentId: id })).toMatchObject({ id, deletedAt: expect.any(String) });
    expect(repos.attachments.listDeletedAttachments(db, 10, 0).map(item => item.id)).toContain(id);
  });
});
