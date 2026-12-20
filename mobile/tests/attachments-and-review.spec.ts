/** End-to-end coverage for local attachments, exam images, note archives and imported Anki media in a fresh mobile profile. */
import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import JSZip from 'jszip';
import type { AnkiCard, DstuNode } from '../../contracts/ipc/generated/_shared.ts';
import type { AutoStageContextAttachmentsResult } from '../../contracts/ipc/generated/L04-chat-session.ts';
import type { NoteItem, NotesExportCommandResponse, NotesImportCommandResponse } from '../../contracts/ipc/generated/L10-notes.ts';
import type { VfsAttachmentContentResult, VfsUploadAttachmentResult } from '../../contracts/ipc/generated/L13-vfs-api.ts';
import type { ExamSheetSessionDetailResponse, Question } from '../../contracts/ipc/generated/L14-qbank.ts';
import type {
  FsrsDueCard, FsrsRateResult, FsrsStats, FsrsUndoableReview, FsrsUndoResult,
} from '../../contracts/ipc/generated/L15-review-analytics.ts';
import type { ApkgImportResult } from '../../contracts/ipc/generated/L16-anki.ts';

async function boot(page: Page): Promise<void> {
  await page.goto('/index.html?diagnostics=1');
  await page.waitForFunction(() => document.body.dataset.ready !== undefined);
  expect(await page.evaluate(() => document.body.dataset.ready)).toBe('true');
}

async function reboot(page: Page): Promise<void> {
  await page.evaluate(async () => (await globalThis.__dstuMobile!).shutdown());
  await boot(page);
}

test('a JPEG works without a workspace and remains in its question and session after restart', async ({ page }) => {
  await boot(page);
  const fixture = await page.evaluate(async () => {
    const { invoke } = await globalThis.__dstuMobile!;
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 90;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'black';
    ctx.fillText('x + 2 = 5', 25, 45);
    const base64Content = canvas.toDataURL('image/jpeg').split(',')[1]!;
    const uploaded = await invoke<VfsUploadAttachmentResult>('vfs_upload_attachment', {
      params: { name: '手写原题.jpg', mimeType: 'image/jpeg', base64Content },
    });
    const { attachment, sourceId, resourceHash } = uploaded;
    const stageArgs = {
      sessionId: 'sess_before_workspace',
      items: [{ resourceId: attachment.resourceId, sourceId, displayName: '' }],
    };
    const staged = await invoke<AutoStageContextAttachmentsResult>('chat_v2_stage_context_attachments', stageArgs);
    const exam = await invoke<DstuNode>('dstu_create', {
      path: '/', options: { type: 'exam', name: 'JPEG question' },
    });
    const question = await invoke<Question>('qbank_create_question', {
      params: {
        exam_id: exam.id, content: 'Find x.', question_type: 'single_choice',
        options: [{ key: 'A', content: '3' }, { key: 'B', content: '4' }],
        answer: 'A', source_type: 'manual',
        images: [{ id: sourceId, hash: resourceHash, name: attachment.name, mime: 'image/jpeg', role: 'question' }],
      },
    });
    return { examId: exam.id, questionId: question.id, sourceId, stageArgs, staged, base64Content };
  });
  expect(fixture.staged.failures).toEqual([]);
  expect(fixture.staged.attachments).toMatchObject([
    { rootId: 'temp', relativePath: 'attachments/手写原题.jpg', reused: false },
  ]);

  await reboot(page);
  const result = await page.evaluate(async ({ stageArgs, examId, questionId }) => {
    const { invoke } = await globalThis.__dstuMobile!;
    const staged = await invoke<AutoStageContextAttachmentsResult>('chat_v2_stage_context_attachments', stageArgs);
    const { detail } = await invoke<ExamSheetSessionDetailResponse>('get_exam_sheet_session_detail', {
      request: { session_id: examId },
    });
    const question = await invoke<Question>('qbank_get_question', { questionId });
    const image = question.images[0]!;
    const content = await invoke<VfsAttachmentContentResult>('vfs_get_attachment_content', { attachmentId: image.id });
    const picture = new Image();
    picture.src = 'data:' + image.mime + ';base64,' + content.content;
    await picture.decode();
    return {
      staged, image, content, dimensions: [picture.naturalWidth, picture.naturalHeight],
      cards: detail.preview.pages.flatMap(p => p.cards.map(c => c.card_id)),
    };
  }, fixture);
  expect(result.staged.failures).toEqual([]);
  expect(result.staged.attachments).toMatchObject([{ reused: true }]);
  expect(result.cards).toContain(fixture.questionId);
  expect(result.image).toMatchObject({ id: fixture.sourceId, role: 'question', mime: 'image/jpeg' });
  expect(result.content).toMatchObject({ found: true, content: fixture.base64Content });
  expect(result.dimensions).toEqual([240, 90]);
});

test('a note ZIP can be exported and restored on separate worker boots', async ({ page }) => {
  await boot(page);
  const fixture = await page.evaluate(async () => {
    const { invoke } = await globalThis.__dstuMobile!;
    const note = await invoke<NoteItem>('notes_create', {
      note: { title: '归档复习', content_md: '## 牛顿第二定律\n\nF = ma', tags: ['物理'] },
    });
    const archive = await invoke<NotesExportCommandResponse>('notes_export_single', {
      request: { note_id: note.id },
    });
    return { note, archive };
  });
  expect(fixture.archive).toMatchObject({ note_count: 1, attachment_count: 0 });
  expect(fixture.archive.output_path).toMatch(/\.zip$/);

  await reboot(page);
  const result = await page.evaluate(async ({ note, archive }) => {
    const { invoke } = await globalThis.__dstuMobile!;
    const changed = await invoke<NoteItem>('notes_update', {
      note: { id: note.id, content_md: '导出后的修改', expected_updated_at: note.updated_at },
    });
    const imported = await invoke<NotesImportCommandResponse>('notes_import', {
      request: { file_path: archive.output_path, conflict_strategy: 'overwrite' },
    });
    const restored = await invoke<NoteItem>('notes_get', { id: note.id });
    return { changed, imported, restored };
  }, fixture);
  expect(result.changed.content_md).toBe('导出后的修改');
  expect(result.imported).toMatchObject({ note_count: 1, overwritten_count: 1, skipped_count: 0 });
  expect(result.restored).toMatchObject({
    id: fixture.note.id, title: '归档复习', content_md: '## 牛顿第二定律\n\nF = ma', tags: ['物理'],
  });
});

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

// A real ZIP/SQLite package spanning multiple schedule and history batches.
async function makeDeck(): Promise<Buffer> {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE col(models TEXT, decks TEXT, crt INTEGER);
      CREATE TABLE notes(id INTEGER PRIMARY KEY, mid INTEGER, tags TEXT, flds TEXT);
      CREATE TABLE cards(id INTEGER PRIMARY KEY, nid INTEGER, did INTEGER, ord INTEGER,
        type INTEGER, queue INTEGER, due INTEGER, ivl INTEGER, factor INTEGER, reps INTEGER, lapses INTEGER);
      CREATE TABLE revlog(id INTEGER PRIMARY KEY, cid INTEGER, usn INTEGER, ease INTEGER,
        ivl INTEGER, lastIvl INTEGER, factor INTEGER, time INTEGER, type INTEGER);
      INSERT INTO col VALUES ('{"10":{"name":"Basic","type":0,"flds":[{"name":"Front","ord":0},{"name":"Back","ord":1}]}}',
        '{"1":{"name":"Local review"}}', 1700000000);
      WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM ids WHERE i < 106)
      INSERT INTO notes SELECT i, 10, '', 'Q' || i || char(31) || '<img src="diagram.png">' FROM ids;
      INSERT INTO cards SELECT id, id, 1, 0, 2, CASE WHEN id <= 5 THEN -1 ELSE 2 END, 10, 5, 2500, 1, 0 FROM notes;
      INSERT INTO revlog SELECT 1700000000000 + id, id, -1, 3, 5, 2, 2500, 1000, 1 FROM cards;
    `);
    const zip = new JSZip();
    zip.file('collection.anki2', db.serialize());
    zip.file('media', JSON.stringify({ 0: 'diagram.png' }));
    zip.file('0', Buffer.from(png, 'base64'));
    return await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  } finally {
    db.close();
  }
}

test('official Anki 26.11 deck survives mobile export and a reverse-card review across Worker restarts', async ({ page }, testInfo) => {
  // Use the shell's download fallback instead of opening an OS save picker in CI.
  await page.addInitScript(() => Object.defineProperty(window, 'showSaveFilePicker', { value: undefined }));
  await boot(page);
  const sample = fileURLToPath(new URL('../../host/plugins/anki/tests/fixtures/official-26.11.apkg', import.meta.url));
  const chooser = page.waitForEvent('filechooser');
  const picking = page.evaluate(async () => {
    const { invoke } = await globalThis.__dstuMobile!;
    const path = await invoke<string>('plugin:dialog|open', { options: { multiple: false } });
    return invoke<ApkgImportResult>('import_apkg_to_library', { path });
  });
  await (await chooser).setFiles(sample);
  const imported = await picking;
  expect(imported).toMatchObject({
    importedCards: 5, mediaImported: 2, mediaSkipped: 0,
    reviewEnqueue: { enqueued: 5, withHistory: 1, suspended: 0 },
  });

  const exportDeck = async (name: string) => {
    const exporting = page.evaluate(async ({ name, importDocumentId }) => {
      const { invoke } = await globalThis.__dstuMobile!;
      const { items: cards } = await invoke<{ items: AnkiCard[] }>('list_anki_library_cards', {
        request: { page: 1, pageSize: 20, importDocumentId },
      });
      const outputPath = await invoke<string>('plugin:dialog|save', { options: { defaultPath: name } });
      const { path } = await invoke<{ path: string }>('export_multi_template_apkg', {
        cards, deckName: 'DS互通', outputPath,
      });
      return invoke<{ method: string }>('mobile_export_picked_document', { path });
    }, { name, importDocumentId: imported.documentId });
    const [download, result] = await Promise.all([page.waitForEvent('download'), exporting]);
    expect(result.method).toBe('download');
    expect(download.suggestedFilename()).toBe(name);
    const output = testInfo.outputPath(name);
    await download.saveAs(output);
    const archive = await JSZip.loadAsync(await readFile(output));
    const media = JSON.parse(await archive.file('media')!.async('string')) as Record<string, string>;
    expect(Object.values(media).sort()).toEqual(['光反应.wav', '呼吸 光.png']);
    const db = new Database(await archive.file('collection.anki2')!.async('nodebuffer'));
    try {
      // Otherwise Anki applies its legacy three-button conversion to learning reviews.
      expect(JSON.parse(db.prepare('SELECT conf FROM col').pluck().get() as string)).toMatchObject({ schedVer: 2 });
      expect(db.prepare('SELECT count(*) FROM notes').pluck().get()).toBe(3);
      expect(db.prepare('SELECT count(*) FROM cards').pluck().get()).toBe(5);
      expect(db.prepare('SELECT ivl, factor, reps, lapses FROM cards WHERE reps=8').get())
        .toEqual({ ivl: 11, factor: 2410, reps: 8, lapses: 2 });
      return db.prepare(`SELECT n.flds, c.ord, c.reps, r.ease, r.time FROM revlog r
        JOIN cards c ON c.id=r.cid JOIN notes n ON n.id=c.nid`).all();
    } finally {
      db.close();
    }
  };

  await reboot(page);
  expect(await exportDeck('before.apkg')).toEqual([]);
  const rating = await page.evaluate(async () => {
    const { invoke } = await globalThis.__dstuMobile!;
    const due = await invoke<FsrsDueCard[]>('fsrs_get_due', { limit: 10 });
    const reverse = due.find(c => c.front === '三碳化合物' && c.back === 'C3');
    if (!reverse) throw new Error('Missing reverse card in study queue');
    return invoke<FsrsRateResult>('fsrs_rate', { cardStateId: reverse.id, rating: 3, durationMs: 1350 });
  });
  await reboot(page);
  const last = await page.evaluate(async () =>
    (await globalThis.__dstuMobile!).invoke<FsrsUndoableReview>('fsrs_get_last_undoable_review', {}));
  expect(last).toMatchObject({ reviewLogId: rating.logId, cardStateId: rating.cardState.id, rating: 3 });
  expect(await exportDeck('reviewed.apkg')).toEqual([
    { flds: 'C3\u001f三碳化合物', ord: 1, reps: 1, ease: 3, time: 1350 },
  ]);
});

test('a picked APKG preserves its history and media without duplicating cards on reimport', async ({ page }) => {
  await boot(page);
  const deck = await makeDeck();
  const pickAndImport = async () => {
    const chooser = page.waitForEvent('filechooser');
    const result = page.evaluate(async () => {
      const { invoke } = await globalThis.__dstuMobile!;
      const path = await invoke<string>('plugin:dialog|open', { options: { multiple: false } });
      return invoke<ApkgImportResult>('import_apkg_to_library', { path });
    });
    await (await chooser).setFiles({ name: '本地牌组.apkg', mimeType: 'application/octet-stream', buffer: deck });
    return result;
  };
  const first = await pickAndImport();
  expect(first).toMatchObject({
    importedCards: 106, mediaImported: 1, reviewEnqueue: { enqueued: 106, withHistory: 106, suspended: 5 },
  });
  await reboot(page);
  const after = await page.evaluate(async (importDocumentId) => {
    const { invoke } = await globalThis.__dstuMobile!;
    const stats = await invoke<FsrsStats>('fsrs_get_stats');
    const due = await invoke<unknown[]>('fsrs_get_due', { limit: 50 });
    const library = await invoke<{ items: { sourceId: string; back: string }[]; total: number }>(
      'list_anki_library_cards', { request: { page: 1, pageSize: 1 } });
    const studyable = await invoke<{ items: { sourceId: string; front: string; suspended: boolean }[]; total: number }>(
      'list_anki_library_cards', {
        request: { page: 1, pageSize: 200, importDocumentId, status: 'studyable' },
      });
    const review = (method: string) => ({
      caller: 'dstu.review', service: 'review', method, args: [{ spaceId: null, enableAiVariants: false }],
    });
    const ready = await invoke<{ totalActiveItems: number; selectedSprintCount: number }>(
      'plugin:host|call', review('getExamReadiness'));
    const plan = await invoke<{ items: { front: string; back: string }[] }>(
      'plugin:host|call', review('buildDailySprintPlan'));
    const media = await invoke<string>('read_anki_media', { path: 'diagram.png' });
    const img = new Image();
    img.src = media;
    await img.decode();
    return { stats, due: due.length, library, studyable, ready, plan, media, size: [img.naturalWidth, img.naturalHeight] };
  }, first.documentId);
  expect(after.stats).toMatchObject({ total: 106, review: 101, suspended: 5 });
  expect(after.due).toBe(50);
  expect(after.library).toMatchObject({ total: 106, items: [{ sourceId: first.documentId }] });
  expect(after.library.items[0]?.back).toContain('diagram.png');
  expect(after.studyable.total).toBe(101);
  expect(after.studyable.items).toHaveLength(101);
  expect(after.studyable.items.every(c => c.sourceId === first.documentId && !c.suspended)).toBe(true);
  const prompts = new Set(after.studyable.items.map(c => c.front));
  expect(prompts).toEqual(new Set(Array.from({ length: 101 }, (_, i) => 'Q' + (i + 6))));
  expect(after.ready.totalActiveItems).toBe(101);
  expect(after.ready.selectedSprintCount).toBeGreaterThan(0);
  expect(after.plan.items).toHaveLength(after.ready.selectedSprintCount);
  expect(after.plan.items.every(c => prompts.has(c.front) && c.back.includes('diagram.png'))).toBe(true);
  expect(after.size).toEqual([1, 1]);
  expect(after.media).toBe('data:image/png;base64,' + png);
  expect(await pickAndImport()).toMatchObject({ documentId: first.documentId, importedCards: 0 });
  const total = await page.evaluate(async () => (await globalThis.__dstuMobile!).invoke<FsrsStats>('fsrs_get_stats'));
  expect(total.total).toBe(106);

  // A local rating must remain undoable across a Worker restart, without
  // turning any imported historical rating into a new undo candidate.
  const rated = await page.evaluate(async () => {
    const { invoke } = await globalThis.__dstuMobile!;
    const [firstDue] = await invoke<FsrsDueCard[]>('fsrs_get_due', { limit: 1 });
    const rating = await invoke<FsrsRateResult>('fsrs_rate', {
      cardStateId: firstDue!.id, rating: 3, durationMs: 1200,
    });
    return { firstDue: firstDue!, logId: rating.logId };
  });
  await reboot(page);
  const restored = await page.evaluate(async () => {
    const { invoke } = await globalThis.__dstuMobile!;
    const stats = await invoke<FsrsStats>('fsrs_get_stats', { includeStreak: true });
    const last = await invoke<FsrsUndoableReview | null>('fsrs_get_last_undoable_review', {});
    return { stats, last };
  });
  expect(restored.stats).toMatchObject({ reviewsToday: 1, currentStreak: 1, total: 106 });
  expect(restored.last).toMatchObject({
    reviewLogId: rated.logId, cardStateId: rated.firstDue.id, ankiCardId: rated.firstDue.ankiCardId, rating: 3,
  });
  const undone = await page.evaluate(async ({ logId, firstDue }) => {
    const { invoke } = await globalThis.__dstuMobile!;
    const undo = await invoke<FsrsUndoResult>('fsrs_undo_last_review', {
      expectedLogId: logId, cardStateId: firstDue.id,
    });
    const stats = await invoke<FsrsStats>('fsrs_get_stats', { includeStreak: true });
    const last = await invoke<FsrsUndoableReview | null>('fsrs_get_last_undoable_review', {});
    return { undo, stats, last };
  }, rated);
  expect(undone.undo).toMatchObject({
    changed: true, undoneLogId: rated.logId,
    state: { id: rated.firstDue.id, dueMs: rated.firstDue.dueMs, reps: rated.firstDue.reps },
  });
  expect(undone.stats).toMatchObject({ reviewsToday: 0, currentStreak: 0, due: after.stats.due });
  expect(undone.last).toBeNull();
});
