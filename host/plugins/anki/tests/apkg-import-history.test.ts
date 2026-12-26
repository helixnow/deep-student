import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { ApkgImporterService, type ApkgImportRuntime } from '../src/apkg-importer.ts';
import type { FsrsImportedCard } from '../src/fsrs-owner.ts';
import { buildZip } from '../src/apkg-zip.ts';
import { createAnkiTestEnv, type AnkiTestEnv } from './env.ts';

let env: AnkiTestEnv;
let db: DatabaseHandle;

beforeAll(async () => {
  env = await createAnkiTestEnv({ migrationScope: ['mistakes'] });
  db = env.storage.database('mistakes');
}, 120_000);

afterAll(async () => {
  await env.dispose();
});

beforeEach(() => {
  db.exec(`
    DELETE FROM fsrs_review_logs;
    DELETE FROM fsrs_card_states;
    DELETE FROM anki_cards;
    DELETE FROM document_tasks;
  `);
});

function importRuntime(): ApkgImportRuntime {
  return {
    db,
    openDatabase: filePath => env.storage.openFile(filePath),
    closeDatabase: handle => env.storage.close(handle),
    tempDir: fs.mkdtempSync(path.join(env.dir, 'import-')),
    fsrsOwner: env.host.ctx.review,
    logger: env.host.ctx.logger,
    now: () => 1_800_000_000_000,
  };
}

function reviewHistoryArchive(
  cardCount: number, customize?: (handle: DatabaseHandle) => void,
): Uint8Array {
  const file = path.join(env.dir, 'history.anki2');
  const handle = env.storage.openFile(file);
  try {
    handle.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE col (models TEXT, decks TEXT, crt INTEGER);
      INSERT INTO col VALUES (
        '{"100":{"name":"Basic","type":0,"flds":[{"name":"Front","ord":0},{"name":"Back","ord":1}]}}',
        '{"1":{"name":"Imported"}}', 1700000000
      );
      CREATE TABLE notes (id INTEGER PRIMARY KEY, mid INTEGER, tags TEXT, flds TEXT);
      CREATE TABLE cards (id INTEGER PRIMARY KEY, nid INTEGER, did INTEGER, ord INTEGER,
        type INTEGER, queue INTEGER, due INTEGER, ivl INTEGER, factor INTEGER, reps INTEGER, lapses INTEGER);
      CREATE TABLE revlog (id INTEGER PRIMARY KEY, cid INTEGER, ease INTEGER,
        ivl INTEGER, lastIvl INTEGER, time INTEGER, type INTEGER);
      CREATE INDEX ix_revlog_cid ON revlog(cid);
    `);
    handle.run(`
      WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n < ?1)
      INSERT INTO notes SELECT n, 100, '', 'front ' || n || char(31) || 'back ' || n FROM nums
    `, [cardCount]);
    // Reverse card ID order to prevent accidentally matching logs by note position.
    handle.run('INSERT INTO cards SELECT ?1 + 1 - id, id, 1, 0, 2, 2, 10, 2, 2500, 2, 0 FROM notes', [cardCount]);
    handle.exec(`
      INSERT INTO revlog SELECT 1700000000000 + nid, id, 3, 1, 0, nid, 1 FROM cards;
      INSERT INTO revlog SELECT 1700043200000 + nid, id, 0, 1, 0, nid, 1 FROM cards;
      INSERT INTO revlog SELECT 1700086400000 + nid, id, 4, 2, 1, nid, 1 FROM cards;
      INSERT INTO revlog VALUES (1700000000000, -1, 3, 1, 0, 10, 1);
    `);
    customize?.(handle);
  } finally {
    env.storage.close(handle);
  }
  const data = fs.readFileSync(file);
  fs.rmSync(file);
  return buildZip([{ name: 'collection.anki2', data }]);
}

it('keeps adjacent 64-bit APKG card IDs and their review histories distinct', () => {
  const apkg = reviewHistoryArchive(2, handle => handle.exec(`
    UPDATE cards SET id = id + 9007199254740991;
    UPDATE revlog SET cid = cid + 9007199254740991 WHERE cid > 0;
  `));
  const result = new ApkgImporterService(importRuntime()).withReviewEnqueue().importBytes(apkg, 'wide.apkg');
  expect(result.reviewEnqueue).toEqual({ enqueued: 2, withHistory: 2, suspended: 0 });
  expect(db.all(`
    SELECT a.front, json_extract(a.extra_fields_json, '$.AnkiCardId') AS cid,
           s.last_review_ms AS latest, l.review_ms AS reviewed, l.duration_ms AS duration
    FROM anki_cards a JOIN fsrs_card_states s ON s.anki_card_id = a.id
    LEFT JOIN fsrs_review_logs l ON l.card_state_id = s.id AND l.anki_card_id = a.id
    ORDER BY a.card_order_in_task, l.review_ms
  `)).toEqual([
    { front: 'front 1', cid: '9007199254740993', latest: 1700086400001, reviewed: 1700000000001, duration: 1 },
    { front: 'front 1', cid: '9007199254740993', latest: 1700086400001, reviewed: 1700086400001, duration: 1 },
    { front: 'front 2', cid: '9007199254740992', latest: 1700086400002, reviewed: 1700000000002, duration: 2 },
    { front: 'front 2', cid: '9007199254740992', latest: 1700086400002, reviewed: 1700086400002, duration: 2 },
  ]);
});

it('keeps adjacent 64-bit APKG notes in separate groups with the right review histories', () => {
  const importer = new ApkgImporterService(importRuntime()).withReviewEnqueue().withDeduplicateExisting();
  const apkg = reviewHistoryArchive(2, handle => handle.exec(`
    UPDATE notes SET id = id + 9007199254740991;
    UPDATE cards SET nid = nid + 9007199254740991;
  `));
  const first = importer.importBytes(apkg, 'notes.apkg');
  expect(first.importedCards).toBe(2);
  expect(importer.importBytes(apkg, 'notes.apkg').importedCards).toBe(0);
  expect(db.all(`
    SELECT a.front, json_extract(a.extra_fields_json, '$.AnkiNoteId') AS nid,
           s.last_review_ms AS latest, COUNT(l.id) AS reviews
    FROM anki_cards a JOIN fsrs_card_states s ON s.anki_card_id = a.id
    JOIN fsrs_review_logs l ON l.anki_card_id = a.id AND l.card_state_id = s.id
    GROUP BY a.id ORDER BY a.card_order_in_task
  `)).toEqual([
    { front: 'front 1', nid: '9007199254740992', latest: 1700086400001, reviews: 2 },
    { front: 'front 2', nid: '9007199254740993', latest: 1700086400002, reviews: 2 },
  ]);
});

function observeReviewBatches(
  runtime: ApkgImportRuntime, observe: (cards: readonly FsrsImportedCard[]) => void,
): ApkgImporterService {
  const owner = env.host.ctx.review;
  return new ApkgImporterService({
    ...runtime,
    fsrsOwner: {
      cleanupCardDeletionInTx: owner.cleanupCardDeletionInTx.bind(owner),
      cleanupTaskDeletionInTx: owner.cleanupTaskDeletionInTx.bind(owner),
      cleanupDocumentDeletionInTx: owner.cleanupDocumentDeletionInTx.bind(owner),
      enqueueImportedCardsInTx(tx, cards) {
        observe(cards);
        return owner.enqueueImportedCardsInTx(tx, cards);
      },
    },
  }).withReviewEnqueue();
}

it('keeps one long history intact and still enqueues a card with no logs', () => {
  const apkg = reviewHistoryArchive(3, handle => handle.exec(`
    DELETE FROM revlog WHERE cid = 3;
    WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n < 1999)
    INSERT INTO revlog SELECT 1710000000000 + n, 2, 3, 1, 0, 2, 1 FROM nums;
  `));
  const batches: number[][] = [];
  const importer = observeReviewBatches(importRuntime(), cards => {
    batches.push(cards.map(card => card.reviewLogs?.length ?? 0));
  });
  expect(importer.importBytes(apkg, 'long.apkg').reviewEnqueue?.enqueued).toBe(3);
  expect(batches).toContainEqual([2001]);
  expect(batches.flat().sort((a, b) => a - b)).toEqual([0, 2, 2001]);
  expect(db.pluck('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(2003);
  expect(db.pluck('SELECT COUNT(DISTINCT card_state_id) FROM fsrs_review_logs')).toBe(2);
});

it('hands off APKG history in bounded batches and rolls back earlier batches on a later failure', async () => {
  const runtime = importRuntime();
  const batches: number[] = [];
  const importer = observeReviewBatches(runtime, cards => {
    batches.push(cards.length);
    if (batches.length === 2) throw new Error('second review batch failed');
  });
  const apkg = reviewHistoryArchive(1001);
  await expect(importer.importBytesAsync(apkg, 'rollback.apkg')).rejects.toMatchObject({
    message: expect.stringContaining('second review batch failed'),
  });
  expect(batches).toHaveLength(2);
  expect(Math.max(...batches)).toBeLessThanOrEqual(500);
  expect(db.pluck('SELECT COUNT(*) FROM document_tasks')).toBe(0);
  expect(db.pluck('SELECT COUNT(*) FROM anki_cards')).toBe(0);
  expect(db.pluck('SELECT COUNT(*) FROM fsrs_card_states')).toBe(0);
  expect(db.pluck('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(0);
  expect(fs.readdirSync(runtime.tempDir)).toEqual([]);
});

it('skips the APKG review history scan for duplicates and for imports without scheduling', async () => {
  const apkg = reviewHistoryArchive(4);
  const runtime = importRuntime();
  const readers: Array<() => number> = [];
  const importer = new ApkgImporterService({
    ...runtime,
    openDatabase(filePath) {
      const handle = runtime.openDatabase(filePath);
      const iterator = vi.spyOn(handle, 'iterate');
      // Collect only the optional history scan, leaving the card iterator untouched.
      readers.push(() => iterator.mock.calls.filter(([sql]) => /\bFROM\s+revlog\b/i.test(sql)).length);
      return handle;
    },
  });
  const plain = await importer.importBytesAsync(apkg, 'plain.apkg');
  expect(plain.importedCards).toBe(4);
  expect(plain.reviewEnqueue).toBeNull();
  expect(readers.map(read => read())).toEqual([0]);
  const duplicate = await importer.withReviewEnqueue().withDeduplicateExisting()
    .importBytesAsync(apkg, 'repeat.apkg');
  expect(duplicate.importedCards).toBe(0);
  expect(readers.map(read => read())).toEqual([0, 0]);
  expect(db.pluck('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(0);
  expect(fs.readdirSync(runtime.tempDir)).toEqual([]);
});

it('only assigns APKG history to newly imported cards across batches and partial re-imports', () => {
  const importer = new ApkgImporterService(importRuntime()).withReviewEnqueue().withDeduplicateExisting();
  const first = importer.importBytes(reviewHistoryArchive(3), 'first.apkg');
  expect(first.importedCards).toBe(3);
  const next = importer.importBytes(reviewHistoryArchive(1004), 'extended.apkg');
  expect(next.importedCards).toBe(1001);
  expect(next.reviewEnqueue).toEqual({ enqueued: 1001, withHistory: 1001, suspended: 0 });
  expect(db.pluck('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(2008);
  expect(db.pluck(`
    SELECT COUNT(*) FROM (
      SELECT a.id FROM anki_cards a
      JOIN fsrs_card_states s ON s.anki_card_id = a.id
      JOIN fsrs_review_logs l ON l.anki_card_id = a.id AND l.card_state_id = s.id
      WHERE a.front = 'front ' || l.duration_ms
        AND s.last_review_ms = 1700086400000 + l.duration_ms
      GROUP BY a.id HAVING COUNT(*) = 2 AND SUM(l.elapsed_days) = 1
    )
  `)).toBe(1004);
});
