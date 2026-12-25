import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createPaths } from '../../../platform/paths/index.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { image as nativeImage } from '../../../platform/native/image/index.ts';
import type { ExamRepository, JsonValue, QuestionRepository } from '../../vfs-repos/api.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import qbank from '../../qbank/index.ts';
import {
  ExamSheetSessionCore,
  ExamSheetSessionCordisService,
  ExamSheetSessionError,
  type ExamSheetSessionDeps,
} from '../src/exam-sheet-session-core.ts';
import { encodePngRgba } from './helpers/png.ts';

const ONE_BY_ONE_PNG = Uint8Array.from(
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
);

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

function testPagePng(width = 20, height = 20): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  rgba.fill(255);
  return encodePngRgba(width, height, rgba);
}

let templateDir: string;
let workDir: string;
let storage: ReturnType<typeof createStorageService>;
let host: Awaited<ReturnType<typeof createTestHost>>;
let db: DatabaseHandle;
let exams: ExamRepository;
let questions: QuestionRepository;

beforeAll(async () => {
  templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-exam-conc-schema-'));
  const source = createStorageService({ baseDir: templateDir, dataLocalDir: templateDir });
  try {
    const report = await source.migrations.runAll();
    expect(report.success, report.error ?? '').toBe(true);
  } finally {
    source.dispose();
  }
}, 120_000);

afterAll(() => {
  fs.rmSync(templateDir, { recursive: true, force: true });
}, 120_000);

beforeEach(async () => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-exam-conc-'));
  fs.cpSync(templateDir, workDir, { recursive: true });
  storage = createStorageService({ baseDir: workDir, dataLocalDir: workDir });
  host = await createTestHost({
    plugins: [vfsRepos, qbank],
    provide: {
      storage,
      paths: createPaths({ dataDir: workDir, platform: 'linux', env: { ...process.env, DEVICE_ID: 'media-test-device' } }),
    },
  });
  db = storage.database('vfs');
  exams = host.ctx.vfsRepo.exams;
  questions = host.ctx.vfsRepo.questions;
});

afterEach(async () => {
  await host?.dispose();
  storage?.dispose();
  fs.rmSync(workDir, { recursive: true, force: true });
});

interface LiveSheetSummary {
  id: string;
  exam: string | null;
  previewExam: string | null;
  previewId: string | null;
  label: string;
}

function listLiveSheets(): LiveSheetSummary[] {
  return db
    .all<{ id: string; exam_name: string | null; preview_json: string }>(
      'SELECT id, exam_name, preview_json FROM exam_sheets WHERE deleted_at IS NULL ORDER BY rowid',
    )
    .map((row) => {
      const preview = JSON.parse(row.preview_json) as {
        session_id?: string | null;
        exam_name?: string | null;
        pages: Array<{ cards: Array<{ question_label: string }> }>;
      };
      return {
        id: row.id,
        exam: row.exam_name,
        previewExam: preview.exam_name ?? null,
        previewId: preview.session_id ?? null,
        label: preview.pages[0]?.cards[0]?.question_label ?? '',
      };
    });
}

function createSampleSheet(options?: { archived?: boolean; cropPath?: string }): {
  id: string;
  files: Map<string, Uint8Array>;
  cropPath: string;
  archivePagePath: string;
} {
  const card: Record<string, unknown> = {
    card_id: 'A',
    page_index: 0,
    question_label: 'before',
    bbox: { x: 0, y: 0, width: 1, height: 1 },
    ocr_text: '',
    tags: [],
    status: 'new',
    attempt_count: 0,
    correct_count: 0,
    source_type: 'ocr_image',
  };
  const page: Record<string, unknown> = {
    page_index: 0,
    width: 1,
    height: 1,
    cards: [card],
    original_image_path: 'images/page.png',
    ocr_completed: true,
    parse_completed: true,
  };
  const initial = {
    examName: 'original',
    tempId: 'sample',
    status: 'completed',
    metadataJson: { source_type: 'ocr_image' } as JsonValue,
    previewJson: { exam_name: 'original', temp_id: 'sample', pages: [page] } as JsonValue,
    folderId: null,
  };
  const { id } = exams.createExamSheet(db, initial);
  const files = new Map<string, Uint8Array>([['images/page.png', new Uint8Array(ONE_BY_ONE_PNG)]]);
  const archivePagePath = `images/exam_sheet_archive/${id}/page.png`;
  const cropPath = options?.cropPath ?? `images/exam_sheet_archive/${id}/crop.png`;

  if (options?.archived) {
    page.original_image_path = archivePagePath;
    card.cropped_image_path = cropPath;
    (initial.previewJson as Record<string, unknown>).session_id = id;
    exams.upsertExamSheet(db, initial, id);
    files.set(archivePagePath, new Uint8Array(ONE_BY_ONE_PNG));
    files.set(cropPath, new Uint8Array(ONE_BY_ONE_PNG));
  }
  return { id, files, cropPath, archivePagePath };
}

function makeMemoryDeps(
  files: Map<string, Uint8Array>,
  hooks?: {
    onCopyFile?: (from: string, to: string) => Promise<void>;
    strictWarn?: boolean;
  },
): ExamSheetSessionDeps {
  return {
    db: () => db,
    exams: () => exams,
    questions: () => questions,
    nativeImage: () => nativeImage,
    encodePng: async (input) => encodePngRgba(input.width, input.height, input.rgba),
    resolveImagePath: (rel) => rel,
    log: {
      info() {},
      warn(message: string) {
        if (hooks?.strictWarn) throw new Error(message);
      },
    },
    files: () => ({
      exists: async (p) => files.has(p),
      mkdir: async () => {},
      readBytes: async (p) => {
        const bytes = files.get(p);
        if (!bytes) throw new Error(`ENOENT: ${p}`);
        return new Uint8Array(bytes);
      },
      writeBytes: async (p, bytes) => {
        files.set(p, new Uint8Array(bytes));
      },
      copyFile: async (from, to) => {
        if (hooks?.onCopyFile) await hooks.onCopyFile(from, to);
        const bytes = files.get(from);
        if (!bytes) throw new Error(`ENOENT: ${from}`);
        files.set(to, new Uint8Array(bytes));
      },
      rm: async (p) => {
        if (!files.delete(p)) throw new Error(`ENOENT on rm: ${p}`);
      },
    }),
  };
}

function makeCordisService(deps: ExamSheetSessionDeps): ExamSheetSessionCordisService {
  const ctx = new Context();
  return new ExamSheetSessionCordisService(ctx, deps);
}

describe('exam-sheet concurrency atomicity and file-delete ordering', () => {
  it('concurrent-delete: aborts with NotFound, creates zero ghost rows, and cleans up copied archive files', async () => {
    const { id, files, archivePagePath } = createSampleSheet();
    const reached = createDeferred();
    const proceed = createDeferred();
    let blocked = false;

    const serviceA = makeCordisService(makeMemoryDeps(files, {
      strictWarn: true,
      onCopyFile: async () => {
        if (!blocked) {
          blocked = true;
          reached.resolve();
          await proceed.promise;
        }
      },
    }));

    // Read-only lookup must not trigger DB writes or copy barrier.
    const beforeRead = db.pluck<number>('SELECT total_changes()');
    await serviceA.getExamSheetSessionDetail(id);
    expect(db.pluck<number>('SELECT total_changes()')).toBe(beforeRead);
    expect(blocked).toBe(false);

    const pending = serviceA.updateExamSheetCards({
      session_id: id,
      cards: [{ card_id: 'A', question_label: 'edited' }],
    });
    await Promise.race([
      reached.promise,
      pending.then(() => { throw new Error('copy barrier not reached'); }),
    ]);

    expect(db.inTransaction).toBe(false);
    exams.deleteExamSheet(db, id);
    expect(db.inTransaction).toBe(false);
    expect(listLiveSheets()).toEqual([]);

    proceed.resolve();

    let caught: unknown;
    try {
      await pending;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ExamSheetSessionError);
    expect((caught as ExamSheetSessionError).appError.error_type).toBe('NotFound');

    // No ghost rows created, original remains deleted, newly copied archive file removed, no open tx.
    expect(listLiveSheets()).toEqual([]);
    expect(exams.getExamSheet(db, id)).toBeNull();
    expect(files.has(archivePagePath)).toBe(false);
    expect(files.has('images/page.png')).toBe(true);
    expect(db.inTransaction).toBe(false);
  });

  it('concurrent-delete during migrate lookup does not resurrect ghost rows and cleans up copied archive files', async () => {
    const { id, files, archivePagePath } = createSampleSheet();
    const reached = createDeferred();
    const proceed = createDeferred();

    const core = new ExamSheetSessionCore(makeMemoryDeps(files, {
      strictWarn: true,
      onCopyFile: async () => {
        reached.resolve();
        await proceed.promise;
      },
    }));

    const pending = core.getExamSheetSessionDetail(id, 'migrate');
    await reached.promise;
    expect(db.inTransaction).toBe(false);

    exams.deleteExamSheet(db, id);
    proceed.resolve();
    await pending;

    expect(listLiveSheets()).toEqual([]);
    expect(exams.getExamSheet(db, id)).toBeNull();
    expect(files.has(archivePagePath)).toBe(false);
    expect(db.inTransaction).toBe(false);
  });

  it('concurrent-rename: card edit preserves concurrent peer rename while committing card changes', async () => {
    const { id, files } = createSampleSheet();
    const reached = createDeferred();
    const proceed = createDeferred();
    let blocked = false;

    const createService = () => makeCordisService(makeMemoryDeps(files, {
      strictWarn: true,
      onCopyFile: async () => {
        if (!blocked) {
          blocked = true;
          reached.resolve();
          await proceed.promise;
        }
      },
    }));

    const serviceA = createService();
    const pending = serviceA.updateExamSheetCards({
      session_id: id,
      cards: [{ card_id: 'A', question_label: 'edited' }],
    });
    await Promise.race([
      reached.promise,
      pending.then(() => { throw new Error('copy barrier not reached'); }),
    ]);

    expect(db.inTransaction).toBe(false);
    await createService().renameExamSheetSession({ session_id: id, exam_name: 'peer' });
    expect(db.inTransaction).toBe(false);

    const atBarrier = listLiveSheets();
    expect(atBarrier).toHaveLength(1);
    expect(atBarrier[0]).toMatchObject({ id, exam: 'peer', previewExam: 'peer', label: 'before' });

    proceed.resolve();
    const outcome = await pending;

    expect(outcome.detail.summary.id).toBe(id);
    expect(outcome.detail.summary.exam_name).toBe('peer');
    expect(outcome.detail.preview.exam_name).toBe('peer');
    expect(outcome.detail.preview.pages[0]?.cards[0]?.question_label).toBe('edited');

    const after = listLiveSheets();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id, exam: 'peer', previewExam: 'peer', label: 'edited' });
    expect(db.inTransaction).toBe(false);
  });

  it('concurrent-rename reverse race: rename-only preserves concurrent peer card edits', async () => {
    const { id, files } = createSampleSheet();
    const reached = createDeferred();
    const proceed = createDeferred();
    let blocked = false;

    const createService = () => makeCordisService(makeMemoryDeps(files, {
      strictWarn: true,
      onCopyFile: async () => {
        if (!blocked) {
          blocked = true;
          reached.resolve();
          await proceed.promise;
        }
      },
    }));

    const serviceA = createService();
    const pendingRename = serviceA.renameExamSheetSession({ session_id: id, exam_name: 'renamed-by-a' });
    await Promise.race([
      reached.promise,
      pendingRename.then(() => { throw new Error('copy barrier not reached'); }),
    ]);

    await createService().updateExamSheetCards({
      session_id: id,
      cards: [{ card_id: 'A', question_label: 'peer-card-edit' }],
    });

    proceed.resolve();
    const summary = await pendingRename;

    expect(summary.exam_name).toBe('renamed-by-a');
    const after = listLiveSheets();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id,
      exam: 'renamed-by-a',
      previewExam: 'renamed-by-a',
      label: 'peer-card-edit',
    });
    expect(db.inTransaction).toBe(false);
  });

  it('delete-and-invalid-create: preserves deleted card crop file when create_cards fails validation', async () => {
    const { id, files, cropPath } = createSampleSheet({ archived: true });
    const serviceA = makeCordisService(makeMemoryDeps(files, { strictWarn: true }));

    const beforePreview = db.pluck<string>('SELECT preview_json FROM exam_sheets WHERE id=?1', [id]);
    const bytesBefore = files.get(cropPath)!.length;
    expect(bytesBefore).toBeGreaterThan(0);

    let caught: unknown;
    try {
      await serviceA.updateExamSheetCards({
        session_id: id,
        delete_card_ids: ['A'],
        create_cards: [{ page_index: 9, bbox: { x: 0, y: 0, width: 1, height: 1 } }],
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ExamSheetSessionError);
    expect((caught as ExamSheetSessionError).appError.error_type).toBe('Validation');

    const afterPreview = db.pluck<string>('SELECT preview_json FROM exam_sheets WHERE id=?1', [id]);
    const detail = await serviceA.getExamSheetSessionDetail(id);
    expect(afterPreview).toBe(beforePreview);
    expect(detail.preview.pages[0]?.cards[0]?.cropped_image_path).toBe(cropPath);
    expect(files.has(cropPath)).toBe(true);
    expect(files.get(cropPath)?.length).toBe(bytesBefore);
    expect(db.inTransaction).toBe(false);
  });

  it('delete-and-invalid-update and multi-create validation fail atomically before touching disk', async () => {
    const { id, files, cropPath, archivePagePath } = createSampleSheet({ archived: true });
    files.set(archivePagePath, testPagePng(20, 20));
    const serviceA = makeCordisService(makeMemoryDeps(files, { strictWarn: true }));

    // Delete card A + update nonexistent card -> Validation/NotFound must keep cropPath intact.
    await expect(serviceA.updateExamSheetCards({
      session_id: id,
      delete_card_ids: ['A'],
      cards: [{ card_id: 'NON_EXISTENT', question_label: 'x' }],
    })).rejects.toMatchObject({ appError: { error_type: 'NotFound' } });
    expect(files.has(cropPath)).toBe(true);

    // Valid first create + invalid second create -> zero newly created files leaked on disk.
    const keysBefore = new Set(files.keys());
    await expect(serviceA.updateExamSheetCards({
      session_id: id,
      delete_card_ids: ['A'],
      create_cards: [
        { page_index: 0, bbox: { x: 0, y: 0, width: 0.5, height: 0.5 }, question_label: 'ValidFirst' },
        { page_index: 5, bbox: { x: 0, y: 0, width: 0.5, height: 0.5 }, question_label: 'InvalidSecond' },
      ],
    })).rejects.toMatchObject({ appError: { error_type: 'Validation' } });
    expect(new Set(files.keys())).toEqual(keysBefore);

    // Valid deletion commits DB first and removes orphaned crop file afterwards.
    const deleted = await serviceA.updateExamSheetCards({
      session_id: id,
      delete_card_ids: ['A'],
    });
    expect(deleted.detail.preview.pages[0]?.cards).toEqual([]);
    expect(files.has(cropPath)).toBe(false);
  });
});
