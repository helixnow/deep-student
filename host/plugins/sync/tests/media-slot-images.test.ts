import './local-runtime-fixture.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ASSET_MANIFEST_PREFIX } from '../src/asset-manifest.ts';
import { parseAssetManifest } from '../src/file-manifest.ts';
import { createPayloadCodec } from '../src/payload.ts';
import media from '../../media/index.ts';
import { MemoryStorage, onDevice, syncDevice, useDeviceFixtures, type DeviceSpec } from './pending-convergence.support.ts';

const { initDevice } = useDeviceFixtures();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

it('publishes the active exam page and its archive and reads both after two peers reopen offline', async () => {
  const cloud = new MemoryStorage();
  const a = await initDevice('writer', cloud);
  const b = await initDevice('reader', cloud);
  const c = await initDevice('third', cloud);
  const original = 'images/page.png';
  const examId = await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('vfs');
    Object.assign(host.ctx.vfsDatabase, { getConnSafe: () => db });
    await host.install(media);
    const active = storage.locations.activeDir;
    for (const dir of [a.dir, join(a.dir, 'slots', 'slotB'), active]) {
      mkdirSync(join(dir, 'images'), { recursive: true });
      writeFileSync(join(dir, original), dir === active ? png : Buffer.from('unrelated'));
      if (dir !== active) writeFileSync(join(dir, 'images/private.png'), 'private');
    }
    const exam = host.ctx.vfsRepo.exams.createExamSheet(db, {
      examName: '代数', tempId: 'sheet', status: 'completed', metadataJson: {},
      previewJson: { temp_id: 'sheet', pages: [{ page_index: 0, original_image_path: original, width: 1, height: 1, cards: [] }] },
    });
    const sessions = host.ctx.examSheetSession;
    const changes = db.pluck('SELECT total_changes()');
    const detail = await sessions.getExamSheetSessionDetail(exam.id);
    expect(detail.preview.pages[0]?.original_image_path).toBe(original);
    expect(db.pluck('SELECT total_changes()')).toBe(changes);
    const archived = `images/exam_sheet_archive/${exam.id}/page.png`;
    expect(existsSync(join(active, archived))).toBe(false);
    const edited = await sessions.updateExamSheetCards({ session_id: exam.id, exam_name: '代数修订' });
    expect(edited.detail.preview.pages[0]?.original_image_path).toBe(archived);
    await syncDevice(host, 'bidirectional');
    return exam.id;
  });
  const archive = `images/exam_sheet_archive/${examId}/page.png`;
  const codec = await createPayloadCodec(undefined, null);
  const keys = new Set<string>();
  try {
    for (const entry of await cloud.list(ASSET_MANIFEST_PREFIX)) {
      const manifest = parseAssetManifest(await codec.decode((await cloud.get(entry.key))!));
      for (const [key, file] of manifest.entries) {
        if (!key.includes('/images/')) continue;
        expect(file.sha256).toBe(hash(png));
        keys.add(key);
      }
    }
    expect(keys).toEqual(new Set([`active/${original}`, `active/${archive}`]));
  } finally { codec.dispose(); }
  expect(cloud.putLog).toContain(`data_governance/asset_objects/${hash(png)}`);
  for (const marker of ['unrelated', 'private']) {
    expect(cloud.putLog).not.toContain(`data_governance/asset_objects/${hash(Buffer.from(marker))}`);
  }
  async function receive(peer: DeviceSpec) {
    await onDevice(peer, async ({ host }) => { await syncDevice(host, 'download'); });
    await onDevice(peer, async ({ host, storage }) => {
      const db = storage.database('vfs');
      Object.assign(host.ctx.vfsDatabase, { getConnSafe: () => db });
      await host.install(media);
      // Verify stored references and disk bytes before opening the detail can enrich it locally.
      expect(host.ctx.vfsRepo.exams.getExamSheet(db, examId)?.previewJson)
        .toMatchObject({ pages: [{ original_image_path: archive }] });
      for (const relativePath of [original, archive]) {
        expect(readFileSync(join(storage.locations.activeDir, relativePath))).toEqual(png);
        expect(await host.invoke('get_image_as_base64', { relativePath })).toBe(`data:image/png;base64,${png.toString('base64')}`);
        expect(existsSync(join(peer.dir, relativePath))).toBe(false);
      }
      expect(existsSync(join(storage.locations.activeDir, 'images/private.png'))).toBe(false);
    });
  }
  await receive(b);
  await receive(c);
});
