import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { AnkiCard } from '../../../../contracts/ipc/generated/_shared.ts';
import { compression as nativeCompression } from '../../../platform/native/compression/index.ts';
import type { ApkgImportResult } from '../src/apkg-types.ts';
import type { AnkiLibraryCard } from '../src/library.ts';
import { readZip } from '../src/apkg-zip.ts';
import { createAnkiTestEnv } from './env.ts';

// Official Python anki 26.11, Collection.export_anki_package(with_media=True,
// with_scheduling=True, legacy=False). Synthetic Chinese deck, one PNG and a 440 Hz tone.
const sample = fileURLToPath(new URL('./fixtures/official-26.11.apkg', import.meta.url));

it('round-trips an official modern deck through the library without splitting reversed notes or losing media and scheduling', async () => {
  const env = await createAnkiTestEnv({ provide: { nativeCompression } });
  // The source collection uses a day offset, so export at its original creation time.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-18T20:00:00Z'));
  try {
    const importPackage = (source: string) =>
      env.host.invoke<ApkgImportResult>('import_apkg_to_library', { path: source });
    const first = await importPackage(sample);
    expect(first).toMatchObject({
      importedCards: 5, mediaImported: 2, mediaSkipped: 0,
      reviewEnqueue: { enqueued: 5, withHistory: 1, suspended: 0 },
    });
    const { items: cards } = await env.host.invoke<{ items: AnkiCard[] }>('list_anki_library_cards', {
      request: { page: 1, pageSize: 20, importDocumentId: first.documentId },
    });
    expect(cards).toHaveLength(5);
    const vocab = cards.find(card => card.front.startsWith('光反应位置'))!;
    expect(vocab.extra_fields).toMatchObject({ 例句: '光能 → 化学能', _deck: 'DS互通::植物生理' });
    expect(vocab.images).toHaveLength(2);
    expect(vocab.tags).toEqual(['Biology', '光合作用', '课堂::高二']);
    expect(cards.find(card => card.front === '三碳化合物')?.back).toBe('C3');
    expect((await importPackage(sample)).importedCards).toBe(0);

    const outputPath = path.join(env.dir, 'reexported.apkg');
    const exported = await env.host.invoke<{ path: string }>('export_multi_template_apkg', {
      cards, deckName: 'DS互通', outputPath,
    });
    const files = readZip(fs.readFileSync(exported.path));
    const media = JSON.parse(new TextDecoder().decode(files.get('media'))) as Record<string, string>;
    expect(Object.values(media).sort()).toEqual(['光反应.wav', '呼吸 光.png']);
    for (const [id, name] of Object.entries(media)) {
      const source = vocab.images.find(item => path.basename(item) === name)!;
      expect(Buffer.from(files.get(id)!)).toEqual(fs.readFileSync(source));
    }
    const collection = path.join(env.dir, 'result.anki2');
    fs.writeFileSync(collection, files.get('collection.anki2')!);
    const db = env.storage.openFile(collection);
    try {
      const notes = db.all<{ guid: string; flds: string; tags: string }>('SELECT guid, flds, tags FROM notes');
      expect(notes).toHaveLength(3);
      expect(notes.map(note => note.guid).sort()).toEqual(['En1`noa!BK', 'F9$GI+sL=f', 'JnyAseLA3$']);
      const note = notes.find(item => item.flds.startsWith('光反应位置'))!;
      expect(note.flds.split('\u001f')).toEqual([vocab.front, vocab.back, '光能 → 化学能']);
      expect(note.tags.trim().split(' ')).toEqual(vocab.tags);
      const reviewed = db.one('SELECT due, ivl, factor, reps, lapses FROM cards WHERE type=2');
      expect(reviewed).toEqual({ due: 3, ivl: 11, factor: 2410, reps: 8, lapses: 2 });
      expect(db.pluck('SELECT COUNT(*) FROM cards')).toBe(5);
      expect(db.pluck('SELECT COUNT(*) FROM cards WHERE ord=1')).toBe(2);
      const models = JSON.parse(db.pluck<string>('SELECT models FROM col')!) as Record<string, {
        name: string; tmpls: Array<{ name: string; qfmt: string; afmt: string }>;
      }>;
      const byName = (name: string) => Object.values(models).find(model => model.name === name)!;
      expect(byName('Cloze').tmpls[0]!.name).toBe('Cloze');
      expect(byName('Basic (and reversed card)').tmpls[1]!.qfmt).toBe('{{Back}}');
      expect(byName('词汇验证').tmpls[0]!.afmt).toContain('{{例句}}');
    } finally {
      env.storage.close(db);
    }
    // The exported note row IDs changed, but the source GUIDs and card ordinals are intact.
    const again = await importPackage(exported.path);
    expect(again).toMatchObject({ importedCards: 0, documentId: first.documentId });

    const reverse = cards.find(card => card.front === '三碳化合物')!;
    const single = await env.host.invoke<{ path: string }>('export_multi_template_apkg', {
      cards: [reverse], deckName: '单张反向卡', outputPath: path.join(env.dir, 'single.apkg'),
    });
    const imported = await importPackage(single.path);
    expect(imported.importedCards).toBe(1);
    const selected = await env.host.invoke<{ items: AnkiCard[] }>('list_anki_library_cards', {
      request: { importDocumentId: imported.documentId },
    });
    expect(selected.items).toMatchObject([{ front: '三碳化合物', back: 'C3' }]);
  } finally {
    clock.mockRestore();
    await env.dispose();
  }
});

it('keeps a suspended new reverse card out of the queue after restoring a backup', async () => {
  const source = await createAnkiTestEnv({ provide: { nativeCompression } });
  let backup: Uint8Array;
  try {
    await source.host.invoke('import_apkg_to_library', { path: sample });
    const { items } = await source.host.invoke<{ items: AnkiLibraryCard[] }>('list_anki_library_cards', {
      request: { page: 1, pageSize: 20 },
    });
    const pair = items.filter(card => card.front === 'C3' || card.front === '三碳化合物');
    const reverse = pair.find(card => card.front === '三碳化合物')!;
    expect(reverse).toMatchObject({ state: 0, suspended: false });
    await source.host.invoke('fsrs_suspend_card', { cardStateId: reverse.stateId });
    const exported = await source.host.invoke<{ path: string }>('export_multi_template_apkg', {
      cards: pair, deckName: '生理学', outputPath: path.join(source.dir, 'suspended.apkg'),
    });
    backup = fs.readFileSync(exported.path);
  } finally {
    await source.dispose();
  }

  const target = await createAnkiTestEnv({ provide: { nativeCompression } });
  try {
    const file = path.join(target.dir, 'restore.apkg');
    fs.writeFileSync(file, backup);
    const restored = await target.host.invoke<ApkgImportResult>('import_apkg_to_library', { path: file });
    const { items } = await target.host.invoke<{ items: AnkiLibraryCard[] }>('list_anki_library_cards', {
      request: { importDocumentId: restored.documentId },
    });
    expect(items).toHaveLength(2);
    expect(items.find(card => card.front === 'C3')).toMatchObject({ state: 0, suspended: false, isDue: true });
    expect(items.find(card => card.front === '三碳化合物')).toMatchObject({ state: 0, suspended: true, isDue: false });
    expect(restored.reviewEnqueue).toMatchObject({ enqueued: 2, suspended: 1 });
    expect(await target.host.invoke('fsrs_get_due', { readOnly: true }))
      .toMatchObject([{ id: items.find(card => card.front === 'C3')!.stateId }]);
  } finally {
    await target.dispose();
  }
});
