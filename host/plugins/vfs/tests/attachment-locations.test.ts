import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CapabilityAcl } from '../../../kernel/acl.ts';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import pathsPlugin from '../../../platform/paths/index.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { ResourceLocation, VfsFolder } from '../api.ts';
import plugin from '../index.ts';
import { getResourcePathWithConn } from '../repository/locations.ts';
import indexPlugin from '../../vfs-index/index.ts';
// boundary-allow cross-plugin-impl: register the note service required by the host
import notesPlugin from '../../notes/index.ts';
// boundary-allow cross-plugin-impl: exercise the attachment repository through the upload command
import reposPlugin from '../../vfs-repos/index.ts';

describe('attachment folder membership', () => {
  let template: string;
  let root: string;
  let storage: ReturnType<typeof createStorageService>;
  let host: TestHost;
  let db: DatabaseHandle;
  let image: string;
  let source: string;
  let target: string;

  const member = (id: string) => db.one<{ id: string; itemType: string; folderId: string | null }>(
    'SELECT id, item_type AS itemType, folder_id AS folderId FROM folder_items WHERE item_id = ?1 AND deleted_at IS NULL',
    [id],
  );
  const location = (resourceId: string) => host.invoke<ResourceLocation>('dstu_get_resource_location', { resourceId });
  const move = (from: string | null, to: string | null) => host.invoke('dstu_folder_move_item', {
    itemId: image, itemType: 'image', expectedLocation: { folderId: from }, newFolderId: to,
  });
  const uploadText = async () => (await host.invoke<{ sourceId: string }>('vfs_upload_attachment', { params: {
    name: 'notes.txt', mimeType: 'text/plain', base64Content: Buffer.from('notes').toString('base64'),
  } })).sourceId;

  beforeAll(async () => {
    template = fs.mkdtempSync(path.join(os.tmpdir(), 'attachment-schema-'));
    const original = createStorageService({ baseDir: template, dataLocalDir: template });
    try {
      const report = await original.migrations.runAll();
      expect(report.success, report.error ?? '').toBe(true);
    } finally { original.dispose(); }
  }, 120_000);
  afterAll(() => fs.rmSync(template, { recursive: true, force: true }));

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'attachment-folders-'));
    fs.cpSync(template, root, { recursive: true });
    storage = createStorageService({ baseDir: root, dataLocalDir: root });
    const config = new Map<string, string>();
    host = await createTestHost({
      plugins: [pathsPlugin, notesPlugin, reposPlugin, indexPlugin, plugin],
      acl: CapabilityAcl.fromDirectory('darwin'),
      provide: {
        storage,
        memoryConfig: {
          get: (key: string) => config.get(key) ?? null,
          set: (key: string, value: string) => { config.set(key, value); },
        },
      },
      app: { dataDir: root },
    });
    db = host.ctx.vfsDatabase.getConn();
    image = (await host.invoke<{ sourceId: string }>('vfs_upload_attachment', { params: {
      name: 'diagram.png', mimeType: 'image/png',
      base64Content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    } })).sourceId;
    expect(image).toMatch(/^att_/);
    source = config.get('attachment_root_folder_id')!;
    expect(member(image)).toMatchObject({ itemType: 'image', folderId: source });
    target = (await host.invoke<VfsFolder>('dstu_folder_create', { title: 'Lessons' })).id;
  });
  afterEach(async () => {
    await host?.dispose();
    storage?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reports the real source for a move to root and the real destination for guarded undo', async () => {
    const original = member(image);
    const before = await location(image);
    expect(before).toMatchObject({ resourceType: 'image', folderId: source });
    await move(before.folderId, null);
    expect(await location(image)).toMatchObject({ resourceType: 'image', folderId: null, fullPath: `/${image}` });
    await move(null, target);
    expect(await location(image)).toMatchObject({ folderId: target, fullPath: `Lessons/${image}` });
    await expect(move(null, source)).rejects.toBe('folders.conflict');
    expect(member(image).folderId).toBe(target);
    await move(target, before.folderId);
    expect(member(image)).toEqual(original);
  });

  it('refreshes only the active image path and publishes the correct move event', async () => {
    const original = member(image);
    const oldPath = (await host.invoke<VfsFolder>('dstu_folder_get', { folderId: source })).title + '/' + image;
    await expect(host.invoke('dstu_get_path_by_id', { resourceId: image })).resolves.toBe(oldPath);
    await expect(host.invoke('dstu_refresh_path_cache', { resourceId: image })).resolves.toBe(1);
    expect(db.pluck('SELECT cached_path FROM folder_items WHERE id = ?1', [original.id])).toBe(oldPath);
    await expect(host.invoke('dstu_move_to_folder', { resourceId: image, targetFolderId: target }))
      .resolves.toMatchObject({ resourceType: 'image', folderId: target, fullPath: `Lessons/${image}` });
    expect(host.eventsNamed('dstu:change')).toContainEqual(expect.objectContaining({
      type: 'moved', oldPath, path: `Lessons/${image}`,
    }));
    expect(member(image)).toEqual({ ...original, folderId: target });
  });

  it('reads only the folder ID for exact file memberships, including an explicit root', async () => {
    const id = await uploadText();
    const get = vi.spyOn(db, 'get');
    const pluck = vi.spyOn(db, 'pluck');
    try {
      for (const folderId of [target, null]) {
        await host.invoke('dstu_move_to_folder', { resourceId: id, targetFolderId: folderId });
        get.mockClear();
        pluck.mockClear();
        expect(getResourcePathWithConn(db, id)).toBe(folderId === null ? id : `Lessons/${id}`);
        expect(get).not.toHaveBeenCalled();
        expect(pluck).toHaveBeenCalledTimes(1);
      }
    } finally {
      get.mockRestore();
      pluck.mockRestore();
    }
  });

  it('moves mixed uploads by ID and path without converting the file or image membership', async () => {
    const ids = [image, await uploadText()];
    const original = ids.map(member);
    expect(original.map(row => row.itemType)).toEqual(['image', 'file']);
    await expect(host.invoke('dstu_batch_move', { request: { itemIds: ids, targetFolderId: target } }))
      .resolves.toMatchObject({ failedItems: [], totalCount: 2 });
    expect(ids.map(member)).toEqual(original.map(row => ({ ...row, folderId: target })));
    await expect(host.invoke('dstu_move_many', { paths: ids, destFolder: source })).resolves.toBe(2);
    expect(ids.map(member)).toEqual(original);
  });

  it('honours a legacy file membership even when the caller displays an image', async () => {
    db.run("UPDATE folder_items SET item_type = 'file' WHERE item_id = ?1", [image]);
    const original = member(image);
    await expect(move(null, target)).rejects.toBe('folders.conflict');
    await move(source, target);
    expect(await location(image)).toMatchObject({ resourceType: 'file', folderId: target });
    await expect(move(source, null)).rejects.toBe('folders.conflict');
    await move(target, source);
    expect(member(image)).toEqual(original);
  });

  it('uses an existing image membership for an imported file without reclassifying ordinary files', async () => {
    const imported = await host.invoke<{ id: string }>('dstu_create', { path: '/', options: {
      type: 'file', name: 'graph.png', fileBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR42mNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
    } });
    expect(imported.id).toMatch(/^file_/);
    const original = member(imported.id);
    expect(original.itemType).toBe('file');
    await host.invoke('dstu_move', { src: imported.id, dst: target });
    expect(member(imported.id)).toEqual({ ...original, folderId: target });
    db.run("UPDATE folder_items SET item_type = 'image' WHERE item_id = ?1", [imported.id]);
    await host.invoke('dstu_folder_move_item', {
      itemId: imported.id, itemType: 'file', expectedLocation: { folderId: target }, newFolderId: null,
    });
    expect(member(imported.id)).toEqual({ ...original, itemType: 'image', folderId: null });
  });

  it('does not treat a text attachment as an image when checking the source', async () => {
    const text = await uploadText();
    const original = member(text);
    await expect(host.invoke('dstu_folder_move_item', {
      itemId: text, itemType: 'image', expectedLocation: { folderId: source }, newFolderId: target,
    })).rejects.toBe('folders.conflict');
    expect(member(text)).toEqual(original);
  });

  it('does not count a deleted membership as a root placement or reuse its cache', async () => {
    db.run("UPDATE folder_items SET deleted_at = '1', cached_path = 'old' WHERE item_id = ?1", [image]);
    expect(await location(image)).toMatchObject({ folderId: null, fullPath: `/${image}` });
    await expect(move(null, target)).rejects.toBe('folders.conflict');
    await expect(host.invoke('dstu_refresh_path_cache', { resourceId: image })).resolves.toBe(0);
    await host.invoke('dstu_move', { src: image, dst: target });
    expect(member(image)).toMatchObject({ itemType: 'file', folderId: target });
    expect(db.pluck('SELECT cached_path FROM folder_items WHERE item_id = ?1 AND deleted_at IS NOT NULL', [image])).toBe('old');
  });

  it('preserves permission, source type, target and trash checks', async () => {
    const original = member(image);
    const request = { resourceId: image, targetFolderId: target };
    await expect(host.invoke('dstu_move_to_folder', request, { window: 'main', webview: 'browser-content' }))
      .rejects.toContain('not allowed');
    await expect(host.invoke('dstu_folder_move_item', {
      itemId: image, itemType: 'note', expectedLocation: { folderId: source }, newFolderId: target,
    })).rejects.toBe('folders.conflict');
    await expect(move(source, 'fld_missing')).rejects.toContain('FOLDER_NOT_FOUND');
    expect(member(image)).toEqual(original);
    await host.invoke('dstu_soft_delete', { id: image, itemType: 'image' });
    expect(await location(image)).toMatchObject({ folderId: null, fullPath: `/${image}` });
    await expect(host.invoke('dstu_refresh_path_cache', { resourceId: image })).resolves.toBe(0);
    await expect(host.invoke('dstu_move_to_folder', request)).rejects.toContain('not found');
    await expect(host.invoke('dstu_move', { src: image, dst: target })).rejects.toContain('not found');
    expect(member(image)).toEqual(original);
    expect(host.eventsNamed('dstu:change')).not.toContainEqual(expect.objectContaining({ type: 'moved' }));
    await host.invoke('dstu_trash_restore', { id: image, itemType: 'image' });
    expect(await location(image)).toMatchObject({ resourceType: 'image', folderId: source });
  });
});
