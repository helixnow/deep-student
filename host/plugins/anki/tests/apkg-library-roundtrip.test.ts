import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AnkiCard } from '../../../../contracts/ipc/generated/_shared.ts';
import { compression as nativeCompression } from '../../../platform/native/compression/index.ts';
import type { ApkgImportResult } from '../src/apkg-types.ts';
import { buildZip, readZip } from '../src/apkg-zip.ts';
// boundary-allow cross-plugin-impl: isolate the real VFS blob and file repositories in a migrated test database.
import { BlobRepo } from '../../vfs-repos/repository/blobs.ts';
// boundary-allow cross-plugin-impl: exercise the same file/resource lookup as the production mask export.
import { FileRepo } from '../../vfs-repos/repository/files.ts';
import { ankiLocalRuntime } from '../src/local-runtime.ts';
import { createAnkiTestEnv, type AnkiTestEnv } from './env.ts';

const official = fileURLToPath(new URL('./fixtures/official-26.11.apkg', import.meta.url));
let env: AnkiTestEnv;
let mediaDir: string;

beforeEach(async () => {
  env = await createAnkiTestEnv({
    migrationScope: ['mistakes'],
    provide: ({ locations: { activeDir } }) => ({
      nativeCompression,
      paths: { appDataDir: activeDir, os: { home: activeDir, temp: activeDir } },
    }),
  });
  mediaDir = path.join(env.storage.locations.activeDir, 'anki_media');
  fs.mkdirSync(mediaDir, { recursive: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await env.dispose();
});

function card(id: string, overrides: Partial<AnkiCard> = {}): AnkiCard {
  return {
    id, task_id: '', front: id, back: 'answer', text: null, tags: [], images: [],
    is_error_card: false, error_content: null, created_at: 'N', updated_at: 'N',
    extra_fields: {}, template_id: null, ...overrides,
  };
}

function importPackage(file: string) {
  return env.host.invoke<Omit<ApkgImportResult, 'cardIds'>>('import_apkg_to_library', { path: file });
}

function exportPackage(cards: AnkiCard[], name = 'export') {
  return env.host.invoke<{ path: string; report: { exportedMedia: number; missingMedia?: string[] } }>(
    'export_multi_template_apkg', { cards, deckName: 'Deck', outputPath: path.join(env.dir, name + '.apkg') },
  );
}

async function readCards(documentId: string) {
  const { items } = await env.host.invoke<{ items: AnkiCard[] }>('list_anki_library_cards', {
    request: { page: 1, pageSize: 100, importDocumentId: documentId },
  });
  return items;
}

it('keeps both existing media and official deck bytes on name collisions, including a repeated import', async () => {
  const existing = ['光反应.wav', '呼吸 光.png'];
  for (const name of existing) fs.writeFileSync(path.join(mediaDir, name), 'older');
  const result = await importPackage(official);
  expect(result).toMatchObject({ importedCards: 5, mediaImported: 2, mediaSkipped: 0 });
  const vocab = (await readCards(result.documentId)).find(item => item.front.startsWith('光反应位置'))!;
  expect(vocab.images).toHaveLength(2);
  for (const name of existing) expect(fs.readFileSync(path.join(mediaDir, name), 'utf8')).toBe('older');
  for (const image of vocab.images) {
    expect(path.dirname(image)).toBe(mediaDir);
    expect(existing).not.toContain(path.basename(image));
    expect(vocab.front + vocab.back).toContain(path.basename(image));
    const url = await env.host.invoke<string>('read_anki_media', { path: image });
    expect(url).toMatch(/^data:(?:image\/png|audio\/wav);base64,/);
    expect(Buffer.from(url.split(',')[1]!, 'base64').length).toBeGreaterThan(16);
  }
  expect(await importPackage(official)).toMatchObject({ documentId: result.documentId, importedCards: 0 });
  expect(fs.readdirSync(mediaDir)).toHaveLength(4);
  const backup = await exportPackage([vocab]);
  expect(backup.report.exportedMedia).toBe(2);
  expect(await importPackage(backup.path)).toMatchObject({ importedCards: 0 });
});

it('binds case-distinct image and sound references to the right bytes when either file is renamed', async () => {
  const file = path.join(env.dir, 'case.anki2');
  const collection = env.storage.openFile(file);
  const entries: Array<{ name: string; bytes: string; conflict: boolean }> = [];
  try {
    collection.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE col (models TEXT, decks TEXT);
      INSERT INTO col VALUES ('{"100":{"name":"Basic","type":0,"flds":[{"name":"Front","ord":0},
        {"name":"Back","ord":1},{"name":"Example","ord":2}]}}', '{}');
      CREATE TABLE notes (id INTEGER PRIMARY KEY, mid INTEGER, tags TEXT, flds TEXT);
      CREATE TABLE cards (id INTEGER PRIMARY KEY, nid INTEGER, did INTEGER, ord INTEGER);
    `);
    for (const reversed of [false, true]) {
      for (const conflict of ['none', 'first', 'second', 'both']) {
        const lower = 'sheet' + entries.length + '.png';
        const names = [lower, lower.toUpperCase()];
        if (reversed) names.reverse();
        for (const [i, name] of names.entries()) {
          const id = entries.length + 1;
          const exists = conflict === 'both' || conflict === (i ? 'second' : 'first');
          if (exists) fs.writeFileSync(path.join(mediaDir, name), 'original');
          const fields = [`image <img src="${name}">`, `read [sound:${name}]`, `example <img src="${name}">`];
          collection.run("INSERT INTO notes VALUES (?, 100, '', ?)", [id, fields.join('\u001f')]);
          collection.run('INSERT INTO cards VALUES (?, ?, 1, 0)', [id, id]);
          entries.push({ name, bytes: 'media-' + id, conflict: exists });
        }
      }
    }
  } finally {
    env.storage.close(collection);
  }
  const input = path.join(env.dir, 'case.apkg');
  const manifest = Object.fromEntries(entries.map(({ name }, i) => [i, name]));
  fs.writeFileSync(input, buildZip([
    { name: 'collection.anki2', data: fs.readFileSync(file) },
    { name: 'media', data: Buffer.from(JSON.stringify(manifest)) },
    ...entries.map(({ bytes }, i) => ({ name: String(i), data: Buffer.from(bytes) })),
  ]));
  const first = await importPackage(input);
  expect(first).toMatchObject({ importedCards: 16, mediaImported: 16, mediaSkipped: 0 });
  const files = fs.readdirSync(mediaDir).sort();
  await expect(importPackage(input)).resolves.toMatchObject({ documentId: first.documentId, importedCards: 0 });
  expect(fs.readdirSync(mediaDir).sort()).toEqual(files);
  const cards = await readCards(first.documentId);
  expect(cards).toHaveLength(entries.length);
  for (const [i, entry] of entries.entries()) {
    const card = cards.find(row => row.extra_fields.AnkiNoteId === String(i + 1))!;
    expect(card.images).toHaveLength(1);
    const target = path.basename(card.images[0]!);
    expect(fs.readFileSync(path.join(mediaDir, target), 'utf8')).toBe(entry.bytes);
    expect(card.front).toBe(`image <img src="${target}">`);
    expect(card.back).toBe(`read [sound:${target}]`);
    expect(card.extra_fields.Example).toBe(`example <img src="${target}">`);
    if (entry.conflict) expect(fs.readFileSync(path.join(mediaDir, entry.name), 'utf8')).toBe('original');
  }
});

it('does not leave new media or cards behind if a later database write fails, and allows retry', async () => {
  const db = env.storage.database('mistakes');
  const existing = path.join(mediaDir, 'unrelated.png');
  fs.writeFileSync(existing, 'untouched');
  db.exec(`CREATE TRIGGER stop_import BEFORE INSERT ON anki_cards
    WHEN NEW.card_order_in_task = 3 BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`);
  await expect(importPackage(official)).rejects.toMatchObject({ error_type: 'Database' });
  expect(db.pluck('SELECT COUNT(*) FROM anki_cards')).toBe(0);
  expect(db.pluck('SELECT COUNT(*) FROM document_tasks')).toBe(0);
  expect(fs.readdirSync(mediaDir)).toEqual(['unrelated.png']);
  db.exec('DROP TRIGGER stop_import');
  expect(await importPackage(official)).toMatchObject({ importedCards: 5, mediaImported: 2 });
  expect(fs.readFileSync(existing, 'utf8')).toBe('untouched');
});

it('keeps equal basenames from separate cards bound to their own image and sound on export and reimport', async () => {
  const cards = ['first', 'second'].map((id) => {
    const folder = path.join(env.dir, id);
    fs.mkdirSync(folder);
    const images = ['一 图.png', 'say.mp3'].map(name => {
      const file = path.join(folder, name);
      fs.writeFileSync(file, id + path.extname(name));
      return file;
    });
    return card(id, {
      front: id + ' <img src="一%20图.png">', back: '[sound:say.mp3]',
      extra_fields: { Label: 'say.mp3', More: '<img src="https://example.invalid/一%20图.png">' }, images,
    });
  });
  const result = await exportPackage(cards);
  expect(result.report.exportedMedia).toBe(4);
  const archive = readZip(fs.readFileSync(result.path));
  const manifest = JSON.parse(new TextDecoder().decode(archive.get('media'))) as Record<string, string>;
  expect(new Set(Object.values(manifest)).size).toBe(4);
  const restored = await importPackage(result.path);
  expect(restored).toMatchObject({ importedCards: 2, mediaImported: 4 });
  const rows = await readCards(restored.documentId);
  for (const row of rows) {
    expect(row.images).toHaveLength(2);
    const id = row.front.split(' ')[0]!;
    expect(row.images.map(file => fs.readFileSync(file, 'utf8')).sort()).toEqual([id + '.mp3', id + '.png']);
    expect(row.extra_fields.Label).toBe('say.mp3');
    expect(row.extra_fields.More).toBe('<img src="https://example.invalid/一%20图.png">');
  }
});

it('retains cloze and extra fields after an older template disappears', async () => {
  const result = await exportPackage([card('old', {
    template_id: 'removed-template', text: '{{c1::雨}} {{c3::雪}}',
    extra_fields: { Extra: '水', Example: '第二行', _source_origin: 'manual' },
  })]);
  const imported = await importPackage(result.path);
  const restored = await readCards(imported.documentId);
  expect(restored[0]?.text).toBe('{{c1::雨}} {{c3::雪}}');
  expect(restored[0]?.extra_fields).toMatchObject({ Example: '第二行', Extra: '水' });
});

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const boxes = [
  { x: 0.125, y: 0.25, w: 0.25, h: 0.25, label: '左', clozeIndex: 1 },
  { x: 0.625, y: 0.25, w: 0.25, h: 0.25, label: '右', clozeIndex: 2 },
];

function occlusion(imageRef: string) {
  return card('diagram', {
    front: '位置 · #2\n<img src="' + imageRef + '" />', back: '右', text: '位置 {{c2::右}}',
    tags: ['image-occlusion', 'io-hide-all'], images: [imageRef],
    extra_fields: {
      _occlusion: JSON.stringify({ imageRef, boxes }), _occlusion_mode: 'hide-all',
      _occlusion_target: '2', _source_anchor: 'private-anchor', Extra: '提示',
    },
  });
}

it('restores the selected image mask, mode and geometry without exporting the source URL or private fields', async () => {
  const image = 'data:image/png;base64,' + pixel;
  const source = occlusion(image);
  const result = await exportPackage([source]);
  expect(result.report.exportedMedia).toBe(1);
  const archive = readZip(fs.readFileSync(result.path));
  expect(Buffer.from(archive.get('0')!).toString('base64')).toBe(pixel);
  const dbPath = path.join(env.dir, 'inspect.anki2');
  fs.writeFileSync(dbPath, archive.get('collection.anki2')!);
  const db = env.storage.openFile(dbPath);
  try {
    const { flds, data } = db.one<{ flds: string; data: string }>('SELECT flds, data FROM notes');
    expect(flds).toContain('{{c2::右}}');
    expect(flds + data).not.toMatch(/_occlusion|private-anchor|data:image/);
    expect(db.all('SELECT ord FROM cards')).toEqual([{ ord: 1 }]);
  } finally {
    env.storage.close(db);
  }
  const restored = await importPackage(result.path);
  expect(restored).toMatchObject({ importedCards: 1, mediaImported: 1 });
  const [row] = await readCards(restored.documentId);
  expect(row!.extra_fields).toMatchObject({ _occlusion_mode: 'hide-all', _occlusion_target: '2', Extra: '提示' });
  const spec = JSON.parse(row!.extra_fields._occlusion!);
  expect(spec.boxes).toEqual(boxes);
  expect(await env.host.invoke('read_anki_media', { path: spec.imageRef })).toBe(image);
  expect(source.images).toEqual([image]);
  const second = await exportPackage([row!], 'backup');
  expect(await importPackage(second.path)).toMatchObject({ importedCards: 0, mediaImported: 1 });
});

it('preserves a previous export when the final rename fails, then retries without orphan staging files', async () => {
  const pathName = path.join(env.dir, 'retry.apkg');
  fs.writeFileSync(pathName, 'old');
  vi.spyOn(ankiLocalRuntime(), 'rename').mockImplementationOnce(() => { throw new Error('write denied'); });
  await expect(exportPackage([card('fresh')], 'retry')).rejects.toMatchObject({ message: expect.stringContaining('write denied') });
  expect(fs.readFileSync(pathName, 'utf8')).toBe('old');
  expect(fs.readdirSync(env.dir).filter(name => name.startsWith('.retry.apkg.'))).toEqual([]);
  expect((await exportPackage([card('fresh')], 'retry')).path).toBe(pathName);
  expect(readZip(fs.readFileSync(pathName)).has('collection.anki2')).toBe(true);
});

it('reports a staging cleanup failure without masking the original export error', async () => {
  const warn = vi.spyOn(env.host.ctx.logger, 'warn');
  vi.spyOn(ankiLocalRuntime(), 'rename').mockImplementationOnce(() => { throw new Error('rename failed'); });
  vi.spyOn(ankiLocalRuntime(), 'remove').mockImplementationOnce(() => {
    throw Object.assign(new Error('cleanup denied'), { code: 'EACCES', errno: -13 });
  });
  await expect(exportPackage([card('fresh')], 'cleanup')).rejects.toMatchObject({
    message: expect.stringContaining('rename failed'),
  });
  expect(warn).toHaveBeenCalledWith('警告：清理导出临时文件失败: Permission denied (os error 13)');
});

it('packs the VFS image id used by the mask composer and resolves the restored image from anki_media', async () => {
  await env.storage.migrations.migrateSingle('vfs');
  const db = env.storage.database('vfs');
  const blobsDir = path.join(env.dir, 'vfs_blobs');
  const blobs = new BlobRepo();
  const files = new FileRepo();
  const bytes = Buffer.from(pixel, 'base64');
  const blob = blobs.storeBlob(db, blobsDir, bytes, 'image/png', 'png');
  const file = files.createFile(db, blob.hash, '心脏.png', bytes.length, 'image', 'image/png', blob.hash);
  env.host.ctx.provide('vfsDatabase', { getConnSafe: () => db, blobsDir: () => blobsDir } as never);
  env.host.ctx.provide('vfsRepo', { blobs, files } as never);
  const result = await exportPackage([occlusion('vfs://' + file.id)]);
  expect(result.report).toEqual({ exportedMedia: 1 });
  const imported = await importPackage(result.path);
  const [restored] = await readCards(imported.documentId);
  expect(restored!.front).not.toContain('vfs://');
  expect(restored!.images).toHaveLength(1);
  expect(JSON.parse(restored!.extra_fields._occlusion!).boxes).toEqual(boxes);
  expect(fs.readFileSync(restored!.images[0]!)).toEqual(bytes);
});

it.skipIf(process.platform === 'win32')('keeps bare export references inside the media root even for a symlink', async () => {
  const other = path.join(env.dir, 'other.png');
  fs.writeFileSync(other, 'different image');
  fs.symlinkSync(other, path.join(mediaDir, 'diagram.png'));
  const result = await exportPackage([card('unavailable', { images: ['diagram.png'] })]);
  expect(result.report).toMatchObject({ exportedMedia: 0, missingMedia: ['diagram.png'] });
  expect(readZip(fs.readFileSync(result.path)).has('0')).toBe(false);
});

it('rejects a stale explicit selection instead of exporting just the remaining cards', async () => {
  const result = await importPackage(official);
  const id = (await readCards(result.documentId))[0]!.id;
  await expect(env.host.invoke('export_apkg_for_selection', {
    cardIds: [id, 'missing'], options: { deck_name: '选择', note_type: 'Basic', enable_images: true, max_cards_per_mistake: 5, segment_overlap_size: 0 },
  })).rejects.toMatchObject({ error_type: 'Validation' });
  await expect(env.host.invoke('export_anki_cards', {
    request: { ids: [id, 'missing'], format: 'json' },
  })).rejects.toMatchObject({ error_type: 'Validation' });
});

it('does not duplicate the same task on a repeated selection', async () => {
  const result = await importPackage(official);
  const cards = await readCards(result.documentId);
  const task = cards[0]!.task_id;
  const output = await env.host.invoke<string>('export_apkg_for_selection', {
    taskIds: [task, task], options: { deck_name: '选择', note_type: 'Basic', enable_images: true, max_cards_per_mistake: 5, segment_overlap_size: 0 },
  });
  const dbPath = path.join(env.dir, 'selection.anki2');
  fs.writeFileSync(dbPath, readZip(fs.readFileSync(output)).get('collection.anki2')!);
  const db = env.storage.openFile(dbPath);
  try { expect(db.pluck('SELECT COUNT(*) FROM cards')).toBe(cards.length); }
  finally { env.storage.close(db); }
});

it('preserves a modified third field when the note identity, front and back have not changed', async () => {
  const make = (Example: string) => exportPackage([card('stable', { extra_fields: { Example } })]);
  const first = await importPackage((await make('first example')).path);
  const updated = await make('new example');
  const second = await importPackage(updated.path);
  expect(second.importedCards).toBe(1);
  expect((await readCards(first.documentId))[0]!.extra_fields.Example).toBe('first example');
  expect((await readCards(second.documentId))[0]!.extra_fields.Example).toBe('new example');
  expect(await importPackage(updated.path)).toMatchObject({ importedCards: 0, documentId: second.documentId });
});

it('cleans staged output and reports a filesystem failure if the URI export cannot persist its temporary data', async () => {
  const local = ankiLocalRuntime();
  const persist = local.persistFile;
  const copy = vi.spyOn(local, 'copyFileVerified').mockResolvedValue(undefined);
  const args = { cards: [card('uri')], deckName: 'Deck', outputPath: 'content://provider/documents/cards.apkg' };
  const staging = path.join(env.storage.locations.activeDir, 'temp_apkg_export');
  try {
    local.persistFile = vi.fn().mockRejectedValueOnce(new Error('no storage')).mockResolvedValue(undefined);
    await expect(env.host.invoke('export_multi_template_apkg', args)).rejects.toMatchObject({ error_type: 'FileSystem' });
    expect(copy).not.toHaveBeenCalled();
    expect(fs.readdirSync(staging)).toHaveLength(0);
    await expect(env.host.invoke('export_multi_template_apkg', args)).resolves.toMatchObject({ path: args.outputPath });
    expect(copy).toHaveBeenCalledOnce();
    expect(fs.readdirSync(staging)).toHaveLength(0);
  } finally {
    if (persist) local.persistFile = persist;
    else delete local.persistFile;
  }
});

it('does not remove the second import’s media when a concurrent import fails to flush', async () => {
  const local = ankiLocalRuntime();
  const persist = local.persistFile;
  let started!: () => void;
  let fail!: (error: Error) => void;
  const writing = new Promise<void>(resolve => { started = resolve; });
  const flush = new Promise<void>((_, reject) => { fail = reject; });
  try {
    local.persistFile = vi.fn().mockImplementationOnce(() => { started(); return flush; }).mockResolvedValue(undefined);
    const left = expect(importPackage(official)).rejects.toMatchObject({ message: expect.stringContaining('flush failure') });
    await writing;
    const right = importPackage(official);
    // Let the second request progress while the first storage write is pending.
    await new Promise(resolve => setTimeout(resolve, 60));
    fail(new Error('flush failure'));
    await left;
    const imported = await right;
    const rows = await readCards(imported.documentId);
    expect(imported).toMatchObject({ importedCards: 5, mediaImported: 2 });
    expect(fs.readdirSync(mediaDir)).toHaveLength(2);
    for (const file of rows.flatMap(row => row.images)) expect(fs.existsSync(file)).toBe(true);
  } finally {
    if (persist) local.persistFile = persist;
    else delete local.persistFile;
  }
});

it('round-trips an escaped local image name without rewriting unrelated attributes', async () => {
  const file = path.join(env.dir, 'A&B.png');
  fs.writeFileSync(file, Buffer.from(pixel, 'base64'));
  fs.writeFileSync(path.join(mediaDir, 'A&B.png'), 'different image');
  const exported = await exportPackage([card('escaped', {
    front: '<img data-src="A&B.png" src="A&amp;B.png">', images: [file],
  })]);
  const imported = await importPackage(exported.path);
  const [restored] = await readCards(imported.documentId);
  expect(restored!.images).toHaveLength(1);
  const name = path.basename(restored!.images[0]!);
  expect(restored!.front).toBe('<img data-src="A&B.png" src="' + name + '">');
  expect(fs.readFileSync(restored!.images[0]!, 'base64')).toBe(pixel);
});

it('preserves existing downloads across repeated exports without an explicit destination', async () => {
  const first = await env.host.invoke<string>('export_cards_as_apkg', {
    selectedCards: [card('first')], deckName: 'Same', noteType: 'Basic',
  });
  const bytes = fs.readFileSync(first);
  const second = await env.host.invoke<{ path: string }>('export_multi_template_apkg', {
    cards: [card('second')], deckName: 'Same',
  });
  const third = await env.host.invoke<string>('export_cards_as_apkg', {
    selectedCards: [card('third')], deckName: 'Same', noteType: 'Basic',
  });
  expect(new Set([first, second.path, third]).size).toBe(3);
  expect(fs.readFileSync(first)).toEqual(bytes);
  for (const output of [first, second.path, third]) {
    expect(path.dirname(output)).toBe(path.join(env.storage.locations.activeDir, 'Downloads'));
    expect(readZip(fs.readFileSync(output)).has('collection.anki2')).toBe(true);
  }
});
