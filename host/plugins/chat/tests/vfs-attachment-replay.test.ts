import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AutoStageContextAttachmentsResult } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { createPaths } from '../../../platform/paths/index.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { createVfsResolver, type VfsResourceRef } from '../../agent-workspace/api.ts';
import vfsRepositories from '../../vfs-repos/index.ts';
import plugin from '../index.ts';
import { restoreContextRefsFromSnapshot } from '../src/context-restore.ts';
import { newUserMessage } from '../src/message-values.ts';
import { prepareRetryAttachments } from '../src/retry-attachments.ts';
import { databaseFixture } from './database-fixture.ts';

describe('staged VFS files on replay', () => {
  let f: ReturnType<typeof databaseFixture>;
  let host: TestHost;
  let db: DatabaseHandle;
  let writer: DatabaseHandle;

  beforeEach(async () => {
    f = databaseFixture();
    const report = f.coordinator.migrateSingle('vfs');
    if (!report.success) throw new Error(JSON.stringify(report));
    db = f.storage.database('vfs');
    writer = f.storage.openFile(db.path, { profile: 'vfs', mustExist: true });
    const platform = process.platform;
    if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') throw new Error(platform);
    host = await createTestHost({
      app: { dataDir: f.root }, plugins: [vfsRepositories, plugin],
      provide: {
        storage: f.storage, paths: createPaths({ dataDir: f.root, platform }),
        vfs: { version: 1, database: { getConnSafe: () => db, blobsDir: () => join(f.root, 'blobs') } },
      },
    });
  });

  afterEach(async () => {
    await host.dispose();
    f.storage.close(writer);
    f.dispose();
  });

  function file(name: string, body: string): VfsResourceRef {
    const { vfs, vfsRepo } = host.ctx;
    const bytes = Buffer.from(body);
    const blob = vfsRepo.blobs.storeBlob(db, vfs.database.blobsDir(), bytes, 'text/plain', 'txt');
    const row = vfsRepo.files.createFile(db, blob.hash, name, bytes.length, 'document', 'text/plain', blob.hash);
    return { type: 'file', sourceId: row.id, resourceId: row.resourceId, name, resourceHash: blob.hash };
  }

  function wrap(refs: VfsResourceRef[]) {
    const { resourceId, hash } = host.ctx.vfsRepo.resources.createOrReuse(db, 'file', JSON.stringify({ refs }), null, null, null);
    return { resourceId, hash, typeId: 'file' };
  }

  async function stage() {
    const first = file('first.txt', 'first body');
    const last = file('last.txt', 'last body');
    db.run('UPDATE files SET extracted_text=? WHERE id=?', ['cached first', first.sourceId]);
    const parent = wrap([first, last]);
    const { resourceId } = parent;
    const result = await host.invoke<AutoStageContextAttachmentsResult>('chat_v2_stage_context_attachments', {
      sessionId: 'replay', items: [first, last].map(ref => ({ resourceId, sourceId: ref.sourceId, displayName: ref.name })),
    });
    expect(result.failures).toEqual([]);
    const key = (source: VfsResourceRef) => `__staged_attachment__:${resourceId}:${source.sourceId}`;
    const pathMap: Record<string, string> = {};
    for (const { sourceId, rootId, relativePath, sha256, sizeBytes, objectHandle } of result.attachments) {
      pathMap[`__staged_attachment__:${resourceId}:${sourceId}`] =
        JSON.stringify({ sourceId, rootId, relativePath, sha256, sizeBytes, objectHandle });
      pathMap[resourceId] ??= `${rootId}:${relativePath}`;
    }
    return { parent, first, firstKey: key(first), lastKey: key(last), pathMap };
  }

  function deps(duringParse?: () => void) {
    const { vfs, vfsRepo, logger } = host.ctx;
    const resolver = createVfsResolver(vfs, { vfsRepo, docs: {
      async extractTextFromBase64(_name, content) {
        duringParse?.();
        return Buffer.from(content, 'base64').toString();
      },
    } }, logger);
    return { ...resolver, getConnection: () => db, resources: vfsRepo.resources, attachments: vfsRepo.attachments };
  }

  function restore(userRefs: ReturnType<typeof wrap>[], pathMap: Record<string, string>, duringParse?: () => void) {
    return restoreContextRefsFromSnapshot(deps(duringParse), { userRefs, pathMap }, false, host.ctx.logger);
  }

  it('drops just the withdrawn member, moves the default path and allows a fresh replay after restore', async () => {
    const { first, parent, firstKey, lastKey, pathMap } = await stage();
    const original = { ...pathMap };
    const result = await restore([parent], pathMap, () => {
      writer.run("UPDATE files SET status='deleted' WHERE id=?", [first.sourceId]);
    });
    expect(result.pathMap).toEqual({ [parent.resourceId]: 'temp:attachments/last.txt', [lastKey]: pathMap[lastKey] });
    expect(JSON.stringify(result.refs)).not.toContain('first');
    expect(JSON.stringify(result.refs)).toContain('last body');
    expect(JSON.stringify(result.refs)).toContain('attachments/last.txt');
    expect(pathMap).toEqual(original);
    writer.run("UPDATE files SET status='active' WHERE id=?", [first.sourceId]);
    const retry = await restore([parent], pathMap);
    expect(retry.pathMap?.[firstKey]).toBe(original[firstKey]);
    expect(JSON.stringify(retry.refs)).toContain('cached first');
  });

  it('filters individual staged paths on attachment-only retries without editing the saved question', async () => {
    const { first, parent, firstKey, lastKey, pathMap } = await stage();
    const message = newUserMessage('replay', []);
    message._meta = { contextSnapshot: { userRefs: [parent], pathMap } };
    writer.run("UPDATE files SET deleted_at='now' WHERE id=?", [first.sourceId]);
    const retry = await prepareRetryAttachments({
      ...deps(), storedTextOnly: false, extractDocument: () => undefined,
    }, message, false, 'wholeMessage');
    retry.verify();
    expect(retry.pathMap).toEqual({ [parent.resourceId]: 'temp:attachments/last.txt', [lastKey]: pathMap[lastKey] });
    expect(JSON.stringify(retry.refs)).toContain('last body');
    expect(pathMap[firstKey]).toContain('first.txt');
  });

  it('does not read a later replacement under the preceding file binding', async () => {
    const first = file('parse.txt', 'read first');
    const last = file('later.txt', 'read last');
    const parent = wrap([first, last]);
    const result = await restore([parent], {}, () => {
      writer.run('UPDATE files SET sha256=?,extracted_text=? WHERE id=?', ['e'.repeat(64), 'replacement body', last.sourceId]);
    });
    expect(JSON.stringify(result.refs)).toContain('read first');
    expect(JSON.stringify(result.refs)).not.toContain('replacement body');
    writer.run('UPDATE files SET sha256=?,extracted_text=NULL WHERE id=?', [last.resourceHash, last.sourceId]);
    expect(JSON.stringify((await restore([parent], {})).refs)).toContain('read last');
  });

  it('rechecks a withdrawn earlier container after a later parser returns', async () => {
    const earlier = wrap([file('early.txt', 'early body')]);
    const { parent, pathMap } = await stage();
    const result = await restore([earlier, parent], pathMap, () => {
      writer.run("UPDATE resources SET deleted_at='now' WHERE id=?", [earlier.resourceId]);
    });
    expect(result.refs.map(ref => ref.resourceId)).toEqual([parent.resourceId]);
    expect(result.pathMap).toEqual(pathMap);
  });

  it('follows sync aliases only up to the first local file and rejects unrelated resource hints', async () => {
    const current = file('current.txt', 'live body');
    const other = file('other.txt', 'unrelated body');
    db.exec(`CREATE TABLE IF NOT EXISTS __sync_id_aliases (
      table_name TEXT, remote_id TEXT, canonical_id TEXT, PRIMARY KEY(table_name, remote_id))`);
    db.run(`INSERT INTO __sync_id_aliases(table_name,remote_id,canonical_id) VALUES
      ('files','att_old','file_origin'),('files','file_origin',?),('files',?,?),('resources','res_old',?)`,
    [current.sourceId, current.sourceId, other.sourceId, current.resourceId!]);
    const hint = host.ctx.vfsRepo.resources.createOrReuse(db, 'file',
      JSON.stringify({ refs: [current], truncated: true }), current.sourceId, 'files', null);
    const refs = ['att_old', 'res_old', hint.resourceId].map(sourceId => ({ ...current, sourceId, resourceId: undefined }));
    const parent = wrap(refs);
    const read = () => host.invoke<AutoStageContextAttachmentsResult>('chat_v2_stage_context_attachments', {
      sessionId: 'aliases', items: refs.map(({ sourceId }) => ({ sourceId, resourceId: parent.resourceId, displayName: '' })),
    });
    const result = await read();
    expect(result.attachments.map(item => item.sourceId)).toEqual(['att_old', 'res_old']);
    expect(result.failures).toMatchObject([{ sourceId: hint.resourceId }]);
    const restored = JSON.stringify((await restore([parent], {})).refs);
    expect(restored.match(/live body/g)).toHaveLength(2);
    expect(restored).not.toContain('unrelated body');
    writer.run("UPDATE files SET deleted_at='now' WHERE id=?", [current.sourceId]);
    expect((await read()).attachments).toEqual([]);
    expect((await restore([parent], {})).refs).toEqual([]);
    writer.run('UPDATE files SET deleted_at=NULL WHERE id=?', [current.sourceId]);
    expect((await read()).attachments).toEqual(result.attachments.map(item => expect.objectContaining({
      sourceId: item.sourceId, sha256: item.sha256, reused: true,
    })));
  });

  it('uses only managed VFS page images while keeping valid PDF and exam siblings', async () => {
    const { vfs, vfsRepo } = host.ctx;
    const store = (data: string) => vfsRepo.blobs.storeBlob(db, vfs.database.blobsDir(), Buffer.from(data), 'image/png', 'png');
    const valid = store('managed page');
    const invalid = store('outdated page');
    writeFileSync(join(f.root, 'synthetic-page'), 'outside blob storage');
    writer.run('UPDATE blobs SET relative_path=? WHERE hash=?', ['../synthetic-page', invalid.hash]);
    const pages = [invalid, valid].map(({ hash }, pageIndex) => ({
      pageIndex, blobHash: hash, width: 10, height: 10, mimeType: 'image/png',
    }));
    const preview = JSON.stringify({ pages, renderDpi: 72, renderedAt: 'now', totalPages: 2 });
    const pdf = file('scan.pdf', 'PDF');
    db.run('UPDATE files SET preview_json=? WHERE id=?', [preview, pdf.sourceId]);
    db.run(`INSERT INTO exam_sheets (id,status,temp_id,metadata_json,preview_json,created_at,updated_at)
      VALUES ('exam_scan','completed','scan','{}',?,'now','now')`, [preview]);
    const refs: VfsResourceRef[] = [
      { ...pdf, injectModes: { pdf: ['image'] } },
      { ...pdf, type: 'textbook', injectModes: { pdf: ['image'] } },
      { type: 'exam', sourceId: 'exam_scan', resourceHash: '', name: 'exam' },
    ];
    const members = await deps().resolveContextRefDataToMembers({ refs }, true);
    for (const blocks of members) {
      expect(blocks.filter(block => block.type === 'image')).toEqual([
        { type: 'image', mediaType: 'image/png', base64: Buffer.from('managed page').toString('base64') },
      ]);
    }
  });

  it.each(['relativePath', 'locator'])('does not forward an invalid saved %s or its default path', async field => {
    const { parent, pathMap, firstKey, lastKey } = await stage();
    const saved = JSON.parse(pathMap[firstKey]!);
    if (field === 'relativePath') saved.relativePath = 'attachments/..';
    else saved.objectHandle.locator.relativePath = '/private/synthetic/first.txt';
    pathMap[firstKey] = JSON.stringify(saved);
    const result = await restore([parent], pathMap);
    expect(result.pathMap).toEqual({ [parent.resourceId]: 'temp:attachments/last.txt', [lastKey]: pathMap[lastKey] });
    expect(JSON.stringify(result.refs)).not.toContain('/private/');
    expect(JSON.stringify(result.refs)).toContain('cached first');
  });
});
