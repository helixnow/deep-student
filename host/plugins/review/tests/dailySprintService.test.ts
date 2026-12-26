import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOST_CALL_COMMAND } from '../../../kernel/api.ts';
import { createTestHost } from '../../../kernel/testing.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { LlmRawPrompt, StandardModel2Output } from '../../llm/api.ts';
import type { QbankService } from '../../qbank/api.ts';
import type {
  CreateQuestionParams,
  Question,
  QuestionFilters,
  UpsertStudySpaceProfileInput,
  VfsMindMap,
  VfsReposService,
} from '../../vfs-repos/api.ts';
import type {
  DailySprintPlan,
  ExamHorizonConfig,
  ExamReadinessSnapshot,
  SprintSessionSettlement,
} from '../api.ts';
import review from '../index.ts';
import { FsrsReviewService } from '../src/review.ts';
import { DailySprintService } from '../src/dailySprintService.ts';
import { MistakeVariantGenerator } from '../src/mistakeVariantGenerator.ts';
import { ReviewPlanService } from '../src/review-plan.ts';
import type { SettleSprintSessionRequest } from '../api.ts';
import { localDateKey } from '../src/local-date.ts';
import { totalSeconds as totalStudyTimeSeconds } from '../repository/study-time.ts';
import { mistakesFixture } from './storage.ts';
import { createReviewPlanStore } from './vfs-repo-double.ts';

const fixtures: ReturnType<typeof mistakesFixture>[] = [];
const hosts: Awaited<ReturnType<typeof createTestHost>>[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose();
  for (const fixture of fixtures.splice(0)) fixture.dispose();
  vi.restoreAllMocks();
});

function installVfsReviewAndMasterySchema(conn: SqlExecutor): void {
  for (const name of [
    'V20260130__init.sql',
    'V20260131__add_change_log.sql',
    'V20260718__add_mastery_tables.sql',
    'V20260719__mastery_events_signal.sql',
    'V20260720__mastery_events_sync.sql',
    'V20260909__mastery_events_insight_source.sql',
  ]) {
    conn.exec(readFileSync(join('resources/app/migrations/vfs', name), 'utf8'));
  }
  conn.exec(`
    CREATE TABLE IF NOT EXISTS study_time_daily (
      date TEXT PRIMARY KEY,
      seconds INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);
}

function makeQuestionRow(params: {
  id: string;
  examId: string;
  content: string;
  answer: string;
  tags: string[];
  parentId?: string | null;
  sourceType?: Question['source_type'];
  sourceRef?: string | null;
}): Question {
  return {
    id: params.id,
    exam_id: params.examId,
    card_id: null,
    question_label: 'Q1',
    content: params.content,
    options: [
      { key: 'A', content: 'Option A' },
      { key: 'B', content: 'Option B' },
      { key: 'C', content: 'Option C' },
      { key: 'D', content: 'Option D' },
    ],
    answer: params.answer,
    explanation: 'Detailed step-by-step derivation.',
    structured_data: null,
    question_type: 'single_choice',
    difficulty: 'medium',
    tags: params.tags,
    status: 'review',
    user_answer: 'A',
    is_correct: false,
    attempt_count: 3,
    correct_count: 1,
    last_attempt_at: '2026-11-05T08:00:00Z',
    user_note: null,
    is_favorite: false,
    is_bookmarked: false,
    source_type: params.sourceType ?? 'imported',
    source_ref: params.sourceRef ?? null,
    images: [],
    parent_id: params.parentId ?? null,
    created_at: '2026-11-01T08:00:00Z',
    updated_at: '2026-11-05T08:00:00Z',
    ai_feedback: null,
    ai_score: null,
    ai_graded_at: null,
    group_id: null,
    group_position: null,
    group_label: null,
    materials: [],
    answer_origin: null,
    source_refs: [],
    answer_source_refs: [],
    source_key: null,
  };
}

async function mistakeSprintHarness(count: number) {
  const fixture = mistakesFixture();
  fixtures.push(fixture);
  const db = fixture.storage.database('vfs');
  installVfsReviewAndMasterySchema(db);
  db.run(`INSERT INTO exam_sheets (id, exam_name, status, temp_id, metadata_json, preview_json, created_at, updated_at)
    VALUES ('exam', 'Exam', 'completed', 'temp', '{}', '{"pages":[]}', '2026-01-01', '2026-01-01')`);
  const plans = createReviewPlanStore();
  const questions = new Map<string, Question>();
  for (let i = 0; i < count; i += 1) {
    const q = makeQuestionRow({ id: `question_${i}`, examId: 'exam', content: `Question number ${i}`, answer: 'A', tags: ['concept'] });
    questions.set(q.id, q);
    db.run('INSERT INTO questions (id, exam_id, content, tags, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)',
      [q.id, q.exam_id, q.content, JSON.stringify(q.tags), '2026-01-01']);
    const plan = plans.reviewPlans.createPlan(db, { question_id: q.id, exam_id: q.exam_id });
    db.run("UPDATE review_plans SET consecutive_failures = 3, next_review_date = '2020-01-01' WHERE id = ?1", [plan.id]);
  }
  const repos = { ...plans, questions: { ...plans.questions,
    getQuestion: (_db: SqlExecutor, id: string) => questions.get(id) ?? null,
    getQuestionsByIds: (_db: SqlExecutor, ids: string[]) => ids.map((id) => questions.get(id)!),
  } } as unknown as VfsReposService;
  const host = await createTestHost({ plugins: [review], provide: { storage: fixture.storage, vfsRepo: repos } });
  hosts.push(host);
  const generator = new MistakeVariantGenerator({ getVfsDb: () => null, getVfsRepos: () => null,
    getRawPrompt: () => null, getQbank: () => null });
  return { db, plans, questions, host, generator, sprint: new DailySprintService(host.ctx, generator) };
}

describe('DailySprintService & dstu.review remote integration', () => {
  it('keeps cloze offsets relative to untrimmed text and caps decoding before traversing a large mindmap', async () => {
    const { sprint, host, db } = await mistakeSprintHarness(0);
    db.exec(`INSERT INTO resources (id, hash, type, created_at, updated_at) VALUES ('res_mm_1', 'map', 'mindmap', 0, 0);
      INSERT INTO mindmaps (id, resource_id, title, created_at, updated_at) VALUES ('mm_1', 'res_mm_1', 'Map', 0, 0);`);
    const repos = host.ctx.get('vfsRepo') as VfsReposService;
    const hugeRoot = { id: 'root', text: 'Root', children: [
      { id: 'a_spaced', text: '  alpha beta  ', priority: 1, blankedRanges: [{ start: 8, end: 12 }] },
      ...Array.from({ length: 600 }, (_, i) => ({ id: `n_${i}`, text: `Concept value ${i}`, priority: 1 })),
    ] };
    Object.assign(repos, { mindmaps: {
      listMindmaps: () => [{ id: 'mm_1', resourceId: 'res_mm_1', title: 'Map' }],
      getMindmapContent: () => JSON.stringify({ root: hugeRoot }),
    } });
    const plan = await sprint.buildDailySprintPlan({ spaceId: null, sprintBudgetMinutesOverride: 120 });
    const spaced = plan.items.find((item) => item.kind === 'mindmap_cloze' && item.nodeId === 'a_spaced');
    expect(spaced?.kind === 'mindmap_cloze' && spaced.fullText).toBe('  alpha beta  ');
    expect(spaced?.kind === 'mindmap_cloze' && spaced.maskedText).toBe('  alpha ［ ？ ］  ');
    expect(plan.readinessBefore.totalActiveItems).toBe(499);
  });

  it('filters stale question links while keeping live secondary targets and the exam fallback', async () => {
    const { sprint, questions } = await mistakeSprintHarness(1);
    const question = questions.get('question_0')!;
    question.source_refs = [{ source_id: 'missing', page: 1, bbox: null }];
    const live = 'ds-anchor://v1/qbank/exam?q=other';
    question.structured_data = { sourceAnchors: ['ds-anchor://v1/note/exam', live, 'ds-anchor://v1/pdf/missing?page=1'] };
    const plan = await sprint.buildDailySprintPlan({ spaceId: null, enableAiVariants: false });
    expect(plan.items[0]).toMatchObject({
      structuredData: { sourceAnchors: [live] },
      sourceAnchor: { kind: 'qbank', resourceId: 'exam', questionId: question.id },
    });
  });

  it('projects the same revision and live anchors on a cache hit and a hit during generation', async () => {
    const { sprint, generator, questions } = await mistakeSprintHarness(1);
    const original = questions.get('question_0')!;
    const live = 'ds-anchor://v1/qbank/exam?q=other';
    const child = {
      ...original, id: 'child', parent_id: original.id, updated_at: '2026-11-07T08:00:00Z',
      content: 'Another example', options: [], answer: null,
      structured_data: { anchors: [live, 'ds-anchor://v1/pdf/missing'] },
    };
    const lookup = vi.spyOn(generator, 'getCachedVariant').mockReturnValue(child);
    const resolve = vi.spyOn(generator, 'resolveOrGenerateVariant');
    const cached = await sprint.buildDailySprintPlan({ spaceId: null, maxLiveVariants: 0 });
    expect(resolve).not.toHaveBeenCalled();
    expect(cached.items[0]).toMatchObject({
      questionId: child.id, originalQuestionId: original.id, isVariant: true, variantBadgeReason: 'high_lapses',
      originalUpdatedAt: original.updated_at, variantUpdatedAt: child.updated_at,
      originalPromptPreview: original.content, originalAnswerPreview: original.answer,
      content: child.content, options: null, answer: null, structuredData: { anchors: [live] },
    });

    lookup.mockReturnValueOnce(null);
    const refreshed = await sprint.buildDailySprintPlan({ spaceId: null, maxLiveVariants: 1 });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(refreshed.items).toStrictEqual(cached.items);
    expect(refreshed.generatedVariantsCount).toBe(1);
  });

  it('skips generation for material images and keeps the original wire shape without a variant revision', async () => {
    const { sprint, generator, questions } = await mistakeSprintHarness(1);
    const original = questions.get('question_0')!;
    original.materials = [{
      id: ' diagram ', content: 'Graph', version: Number.NaN, source_refs: [],
      images: [{ id: ' plot ', name: '', mime: ' ', hash: '', role: ' Source ' }],
    }];
    const generate = vi.spyOn(generator, 'resolveOrGenerateVariant');
    const plan = await sprint.buildDailySprintPlan({ spaceId: null });
    expect(plan.items[0]).toMatchObject({
      isVariant: false, options: original.options,
      materials: [{ id: 'diagram', version: 1, images: [{ id: 'plot', mime: 'image/png', role: 'source' }] }],
    });
    const result = await sprint.generateMistakeVariant({ questionId: original.id, forceRegenerate: true });
    expect(result).toStrictEqual({
      variantQuestionId: original.id, originalQuestionId: original.id, isVariant: false, fromCache: false,
      content: original.content, options: original.options, answer: original.answer, explanation: original.explanation,
      structuredData: null, questionType: original.question_type, fallbackReason: 'image_question_unsupported',
    });
    expect(generate).not.toHaveBeenCalled();
  });

  it('keeps misses as a history signal before clamping and tests weakness before wire rounding', async () => {
    const { sprint, host, db } = await mistakeSprintHarness(0);
    db.exec(`INSERT INTO resources (id, hash, type, created_at, updated_at) VALUES ('res', 'map', 'mindmap', 0, 0);
      INSERT INTO mindmaps (id, resource_id, title, created_at, updated_at) VALUES ('mm', 'res', 'Map', 0, 0);`);
    const children = ['capped', 'miss', 'near'].map(id => ({ id, text: 'Term: ' + id }));
    Object.assign(host.ctx.get('vfsRepo') as VfsReposService, { mindmaps: {
      listMindmaps: () => [{ id: 'mm', resourceId: 'res', title: 'Map' }],
      getMindmapContent: () => JSON.stringify({ id: 'root', text: 'Parent', children }),
    } });
    const signal = (nodeId: string, attempts: number, misses: number) =>
      ({ mindmapId: ' mm ', nodeId, attempts, misses, lastReviewedAtMs: null });
    const plan = await sprint.buildDailySprintPlan({ spaceId: null, clientMindmapSignals: [
      signal('capped', 4, 0), signal(' capped ', 2.9, 9), signal('miss', -1, 1),
      signal('near', 9_999_998, 4_499_998), // 0.4499999 becomes 0.45 on the wire.
    ] });
    expect(plan.readinessBefore).toMatchObject({ totalActiveItems: 3, breakdown: { mindmapWeakCount: 2 } });
    expect(plan.items).toHaveLength(2);
    expect(plan.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: 'capped', attempts: 2, misses: 2, smoothedErrorRate: 0.75 }),
      expect.objectContaining({ nodeId: 'miss', attempts: 0, misses: 0, smoothedErrorRate: 0.5 }),
    ]));
  });

  it('recomputes budget and deferrals after cached variants lengthen choice mistakes', async () => {
    const { sprint, generator } = await mistakeSprintHarness(10);
    vi.spyOn(generator, 'getCachedVariant').mockImplementation((q) => ({ ...q, id: `variant_${q.id}` }));
    const plan = await sprint.buildDailySprintPlan({ spaceId: null, sprintBudgetMinutesOverride: 5 });
    expect(plan.items).toHaveLength(6);
    expect(plan.generatedVariantsCount).toBe(6);
    expect(plan.items.reduce((sum, item) => sum + item.triage.estimatedSeconds, 0)).toBe(300);
    expect(plan.readinessBefore.estimatedSprintSeconds).toBe(300);
    expect(plan.readinessBefore.selectedSprintCount).toBe(6);
    expect(plan.readinessBefore.selectedNewCardCount).toBe(
      plan.items.filter((item) => item.kind === 'fsrs_card' && item.state === 0).length,
    );
    expect(plan.readinessBefore.selectedByKind).toEqual({
      cards: plan.items.filter((item) => item.kind === 'fsrs_card').length,
      mistakes: plan.items.filter((item) => item.kind === 'mistake_question').length,
      mindmap: plan.items.filter((item) => item.kind === 'mindmap_cloze').length,
    });
    expect(plan.readinessBefore.deferredBacklogCount).toBe(4);
    expect(plan.deferredBacklogCount).toBe(4);
  });

  it('limits failed live variant attempts and advances each root plan once even without a session receipt', async () => {
    const { sprint, generator, host, db, plans } = await mistakeSprintHarness(10);
    const generate = vi.spyOn(generator, 'resolveOrGenerateVariant').mockImplementation(async ({ originalQuestion: q }) => ({
      variantQuestionId: q.id, originalQuestionId: q.id, isVariant: false, fromCache: false,
      content: q.content, options: q.options, answer: q.answer, explanation: q.explanation,
      structuredData: null, questionType: q.question_type, fallbackReason: 'timeout',
    }));
    const plan = await sprint.buildDailySprintPlan({ spaceId: null, sprintBudgetMinutesOverride: 5, maxLiveVariants: 2 });
    expect(generate).toHaveBeenCalledTimes(2);
    const item = plan.items[0]!;
    if (item.kind !== 'mistake_question') throw new Error('Expected mistake');
    const mastery = host.ctx.get('mastery') as import('../api.ts').MasteryService;
    const service = new ReviewPlanService(db, plans, mastery);
    service.processReview(item.planId, 4, null, 30, 'sprint:test:root');
    service.processReview(item.planId, 4, null, 30, 'sprint:test:root');
    expect(plans.reviewPlans.getPlan(db, item.planId)!.total_reviews).toBe(1);
    expect(db.pluck<number>('SELECT COUNT(*) FROM review_history')).toBe(1);
    const before = plans.reviewPlans.getPlan(db, item.planId);
    db.exec(`CREATE TRIGGER fail_sprint_receipt BEFORE INSERT ON mastery_events BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`);
    expect(() => service.processReview(item.planId, 4, null, 30, 'sprint:test:other')).toThrow();
    expect(plans.reviewPlans.getPlan(db, item.planId)).toEqual(before);
    expect(db.pluck<number>('SELECT COUNT(*) FROM review_history')).toBe(1);
  });

  it('executes end-to-end buildDailySprintPlan -> settleSprintSession over plugin:host|call with real mistakes + vfs DBs and raises predictedExamRetrievability', async () => {
    const fixture = mistakesFixture();
    fixtures.push(fixture);

    const mistakesDb = fixture.db;
    const vfsDb = fixture.storage.database('vfs');
    installVfsReviewAndMasterySchema(vfsDb);

    vfsDb.exec(`INSERT INTO resources (id, hash, type, created_at, updated_at) VALUES
        ('res_calc', 'calc', 'note', 0, 0), ('res_mm_calc_1', 'map', 'mindmap', 0, 0);
      INSERT INTO notes (id, resource_id, title, created_at, updated_at) VALUES ('note_calc_1', 'res_calc', 'Notes', 0, 0);
      INSERT INTO mindmaps (id, resource_id, title, created_at, updated_at) VALUES ('mm_calc_1', 'res_mm_calc_1', 'Map', 0, 0);
      INSERT INTO files (id, sha256, file_name, size, mime_type, created_at, updated_at)
        VALUES ('tb_stewart_1', 'stewart', 'Stewart', 1, 'application/pdf', 0, 0);`);

    // 1. Seed due FSRS card in mistakes DB (Cloze card with concept tag)
    mistakesDb.run(
      `INSERT INTO document_tasks (
        id, document_id, original_document_name, segment_index,
        content_segment, status, anki_generation_options_json
      ) VALUES ('task_1', 'note_calc_1', 'Calculus Notes', 0, 'seg', 'Completed', ?1)`,
      [JSON.stringify({ deck_name: 'Calculus::Limits' })],
    );
    mistakesDb.run(
      `INSERT INTO anki_cards (
        id, task_id, front, back, text, template_id, source_type, source_id, tags_json
      ) VALUES (?1, 'task_1', ?2, ?3, ?2, 'cloze', 'note', 'note_calc_1', ?4)`,
      [
        'card_cloze_1',
        'If f is continuous on [a,b], {{c1::Intermediate Value Theorem}} holds.',
        'Applies to closed bounded intervals.',
        JSON.stringify(['calculus.ivt']),
      ],
    );

    const fsrsSvc = new FsrsReviewService(mistakesDb);
    const enqueued = fsrsSvc.enqueueCards(['card_cloze_1']);
    const cardStateId = enqueued.states[0]!.id;
    const nowMs = Date.now();
    // Put card into overdue review state with low stability so reviewing it strongly boosts exam retrievability
    mistakesDb.run(
      `UPDATE fsrs_card_states
       SET state = 2, stability = 1.2, difficulty = 6.0,
           elapsed_days = 5, scheduled_days = 1, reps = 2, lapses = 2,
           due_ms = ?1, last_review_ms = ?2
       WHERE id = ?3`,
      [nowMs - 4 * 86_400_000, nowMs - 5 * 86_400_000, cardStateId],
    );

    // 2. Seed due high-lapses SM-2 Mistake in vfs DB + in-memory question bank
    const basePlanStore = createReviewPlanStore();
    const questions = new Map<string, Question>();
    const rootMistake = makeQuestionRow({
      id: 'q_lhospital_1',
      examId: 'exam_calc_1',
      content: 'Evaluate lim_{x->0} (sin x)/x.',
      answer: 'B',
      tags: ['calculus.lhospital'],
    });
    questions.set(rootMistake.id, rootMistake);

    vfsDb.run(
      `INSERT INTO exam_sheets (
        id, exam_name, status, temp_id, metadata_json, preview_json, created_at, updated_at
      ) VALUES ('exam_calc_1', 'Calculus Diagnostic', 'completed', 'tmp_calc_1', '{}', '{"pages":[]}', ?1, ?1)`,
      ['2026-11-01T08:00:00Z'],
    );
    vfsDb.run(
      `INSERT INTO questions (
        id, exam_id, content, tags, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?5)`,
      [
        rootMistake.id,
        rootMistake.exam_id,
        rootMistake.content,
        JSON.stringify(rootMistake.tags),
        '2026-11-01T08:00:00Z',
      ],
    );

    const seededPlan = basePlanStore.reviewPlans.createPlan(vfsDb, {
      question_id: rootMistake.id,
      exam_id: rootMistake.exam_id,
      initial_ease_factor: 2.3,
    });
    const yesterday = '2020-01-01';
    vfsDb.run(
      `UPDATE review_plans
       SET status = 'learning', interval_days = 1, repetitions = 0,
           consecutive_failures = 3, is_difficult = 1,
           next_review_date = ?1, last_review_date = ?1
       WHERE id = ?2`,
      [yesterday, seededPlan.id],
    );

    // 3. Seed MindMap with a weak Cloze node + outbound PDF anchor edge in vfs DB
    vfsDb.exec(`
      CREATE TABLE IF NOT EXISTS vfs_anchor_edges (
        edge_id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL,
        source_resource_id TEXT NOT NULL,
        source_sub_id TEXT NOT NULL DEFAULT '',
        source_anchor_uri TEXT NOT NULL,
        source_label TEXT NOT NULL DEFAULT '',
        target_kind TEXT NOT NULL,
        target_resource_id TEXT NOT NULL,
        target_locator_key TEXT NOT NULL DEFAULT '',
        target_page INTEGER,
        target_start_ms INTEGER,
        target_end_ms INTEGER,
        target_rect_json TEXT,
        target_anchor_uri TEXT NOT NULL,
        study_space_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    vfsDb.run(
      `INSERT INTO vfs_anchor_edges (
        edge_id, source_kind, source_resource_id, source_sub_id, source_anchor_uri,
        source_label, target_kind, target_resource_id, target_page, target_anchor_uri,
        created_at, updated_at
      ) VALUES (
        'edge_mm_1', 'mindmap', 'mm_calc_1', 'node_rolle',
        'ds-anchor://v1/mindmap/mm_calc_1?node=node_rolle',
        'Textbook p.42', 'pdf', 'tb_stewart_1', 42,
        'ds-anchor://v1/pdf/tb_stewart_1?page=42',
        1000, 2000
      )`,
    );

    const mindmapMeta: VfsMindMap = {
      id: 'mm_calc_1',
      resourceId: 'res_mm_calc_1',
      title: 'Differential Theorems',
      isFavorite: false,
      defaultView: 'mindmap',
      createdAt: '2026-11-01T00:00:00Z',
      updatedAt: '2026-11-01T00:00:00Z',
      contentUpdatedAt: '2026-11-01T00:00:00Z',
    };
    const mindmapJson = JSON.stringify({
      root: {
        id: 'node_root',
        text: 'Mean Value Theorems',
        children: [
          {
            id: 'node_rolle',
            text: 'Rolle Theorem requires f(a) = f(b)',
            blankedRanges: [{ start: 23, end: 34 }],
            note: 'Also continuous on [a,b] and differentiable on (a,b).',
            children: [],
          },
          {
            id: 'node_lagrange',
            text: 'Lagrange Mean Value Theorem',
            children: [],
          },
        ],
      },
    });

    let variantSeq = 1;
    const vfsRepoDouble = {
      ...basePlanStore,
      questions: {
        ...basePlanStore.questions,
        getQuestion: (_conn: SqlExecutor, id: string) => questions.get(id) ?? null,
        getQuestionsByIds: (_conn: SqlExecutor, ids: readonly string[]) =>
          ids.map((id) => questions.get(id)).filter((q): q is Question => q !== undefined),
        listQuestions: (
          _conn: SqlExecutor,
          examId: string,
          _filters: QuestionFilters,
          _page: number,
          _pageSize: number,
        ) => {
          const list = [...questions.values()].filter((q) => q.exam_id === examId);
          return { questions: list, total: list.length, page: 1, page_size: 100, has_more: false };
        },
      },
      exams: {
        getExamSheet: () => ({
          id: 'exam_calc_1',
          examName: 'Calculus Diagnostic',
          status: 'completed',
          tempId: 't1',
          metadataJson: null,
          previewJson: null,
          isFavorite: false,
          createdAt: '2026-11-01T00:00:00Z',
          updatedAt: '2026-11-01T00:00:00Z',
        }),
      },
      mindmaps: {
        listMindmaps: () => [mindmapMeta],
        getMindmapContent: (_conn: SqlExecutor, id: string) =>
          id === mindmapMeta.id ? mindmapJson : null,
      },
    } as unknown as VfsReposService;

    const qbankDouble = {
      getQuestion: (id: string) => questions.get(id) ?? null,
      createQuestion: (params: CreateQuestionParams) => {
        const created = makeQuestionRow({
          id: `q_ai_var_${variantSeq++}`,
          examId: params.exam_id,
          content: params.content,
          answer: params.answer ?? 'D',
          tags: params.tags ? [...params.tags] : [],
          parentId: params.parent_id ?? null,
          sourceType: params.source_type ?? 'ai_generated',
          sourceRef: params.source_ref ?? null,
        });
        created.options = params.options ?? null;
        created.explanation = params.explanation ?? null;
        questions.set(created.id, created);
        return created;
      },
    } as unknown as QbankService;

    const llmRawPromptDouble = {
      callModel2RawPromptOpts: async (): Promise<StandardModel2Output> => ({
        assistant_message: JSON.stringify({
          content: 'Evaluate lim_{t->0} (tan 2t)/(2t).',
          options: [
            { key: 'A', content: '0' },
            { key: 'B', content: '2' },
            { key: 'C', content: '1/2' },
            { key: 'D', content: '1' },
          ],
          answer: 'D',
          explanation: 'Substitute u = 2t; lim_{u->0} tan(u)/u = 1.',
        }),
        raw_response: null,
        chain_of_thought_details: null,
        cancelled: false,
      }),
    } as unknown as LlmRawPrompt;

    const host = await createTestHost({
      plugins: [review],
      provide: {
        storage: fixture.storage,
        vfsRepo: vfsRepoDouble,
        qbank: qbankDouble,
        llmRawPrompt: llmRawPromptDouble,
      },
    });
    hosts.push(host);

    let settlementArgs: unknown[] = [];
    const callReview = <T>(method: string, args: unknown[]): Promise<T> => {
      if (method === 'settleSprintSession') settlementArgs = args;
      return host.invoke(HOST_CALL_COMMAND, {
        caller: 'dstu.review',
        service: 'review',
        method,
        args,
      }) as Promise<T>;
    };

    // 4. Configure Exam Horizon (12 days from local today -> 'reinforce' phase)
    const todayDate = new Date();
    const examDateObj = new Date(
      Date.UTC(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate() + 12),
    );
    const examDateStr = `${examDateObj.getUTCFullYear()}-${String(examDateObj.getUTCMonth() + 1).padStart(2, '0')}-${String(examDateObj.getUTCDate()).padStart(2, '0')}`;

    const savedConfig = await callReview<ExamHorizonConfig>('updateExamHorizonConfig', [
      {
        spaceId: 'space_calc',
        examDate: examDateStr,
        sprintBudgetMinutes: 15,
        baseTargetRetention: 0.88,
      },
    ]);
    expect(savedConfig.spaceId).toBe('space_calc');
    expect(savedConfig.examDate).toBe(examDateStr);
    expect(savedConfig.sprintBudgetMinutes).toBe(15);

    const readinessBefore = await callReview<ExamReadinessSnapshot>('getExamReadiness', [
      'space_calc',
    ]);
    expect(readinessBefore.phase).toBe('reinforce');
    expect(readinessBefore.totalActiveItems).toBe(3);
    expect(readinessBefore.predictedExamRetrievability).not.toBeNull();

    // 5. Build Daily Sprint Plan (generates AI isomorphic variant for high-lapses mistake)
    const sprintPlan = await callReview<DailySprintPlan>('buildDailySprintPlan', [
      {
        spaceId: 'space_calc',
        clientMindmapSignals: [
          {
            mindmapId: 'mm_calc_1',
            nodeId: 'node_rolle',
            attempts: 3,
            misses: 2,
            lastReviewedAtMs: nowMs - 2 * 86_400_000,
          },
        ],
        enableAiVariants: true,
        maxLiveVariants: 2,
      },
    ]);

    expect(sprintPlan.items).toHaveLength(3);
    expect(sprintPlan.generatedVariantsCount).toBe(1);

    const fsrsItem = sprintPlan.items.find((i) => i.kind === 'fsrs_card')!;
    const mistakeItem = sprintPlan.items.find((i) => i.kind === 'mistake_question')!;
    const mindmapItem = sprintPlan.items.find((i) => i.kind === 'mindmap_cloze')!;

    expect(fsrsItem.kind === 'fsrs_card' && fsrsItem.cardFormat).toBe('cloze');
    expect(fsrsItem.sourceAnchor?.kind).toBe('note');

    expect(mistakeItem.kind === 'mistake_question' && mistakeItem.isVariant).toBe(true);
    if (mistakeItem.kind === 'mistake_question') {
      expect(mistakeItem.originalQuestionId).toBe('q_lhospital_1');
      expect(mistakeItem.questionId).toBe('q_ai_var_1');
      expect(mistakeItem.variantBadgeReason).toBe('high_lapses');
      expect(mistakeItem.originalPromptPreview).toContain('sin x');
    }

    if (mindmapItem.kind === 'mindmap_cloze') {
      expect(mindmapItem.maskedText).toContain('［ ？ ］');
      expect(mindmapItem.ancestorPath).toEqual(['Mean Value Theorems']);
      expect(mindmapItem.siblingHints).toEqual(['Lagrange Mean Value Theorem']);
      // Outbound edge from vfs_anchor_edges resolved straight to cited PDF page 42!
      expect(mindmapItem.sourceAnchor.kind).toBe('pdf');
      expect(mindmapItem.sourceAnchor.page).toBe(42);
    }

    // 6. Settle Sprint Session across all 3 modalities
    const settlement = await callReview<SprintSessionSettlement>('settleSprintSession', [
      {
        planSessionId: sprintPlan.planSessionId,
        spaceId: 'space_calc',
        readinessBefore: sprintPlan.readinessBefore,
        totalElapsedSeconds: 420,
        aiHelpItemIds: [fsrsItem.sprintItemId, fsrsItem.sprintItemId, 'unrated'],
        completedItems: [
          {
            sprintItemId: fsrsItem.sprintItemId,
            kind: 'fsrs_card',
            rating: 4,
            passed: true,
            elapsedMs: 12000,
            conceptTags: fsrsItem.triage.conceptTags,
            cardStateId: fsrsItem.kind === 'fsrs_card' ? fsrsItem.cardStateId : null,
            ankiCardId: fsrsItem.kind === 'fsrs_card' ? fsrsItem.ankiCardId : null,
            planId: null,
            questionId: null,
            originalQuestionId: null,
            isVariant: false,
            mindmapId: null,
            nodeId: null,
            alreadyCommittedInline: false,
          },
          {
            sprintItemId: mistakeItem.sprintItemId,
            kind: 'mistake_question',
            rating: 3,
            passed: true,
            elapsedMs: 35000,
            conceptTags: mistakeItem.triage.conceptTags,
            cardStateId: null,
            ankiCardId: null,
            planId: mistakeItem.kind === 'mistake_question' ? mistakeItem.planId : null,
            questionId: mistakeItem.kind === 'mistake_question' ? mistakeItem.questionId : null,
            originalQuestionId:
              mistakeItem.kind === 'mistake_question' ? mistakeItem.originalQuestionId : null,
            isVariant: true,
            mindmapId: null,
            nodeId: null,
            alreadyCommittedInline: false,
          },
          {
            sprintItemId: mindmapItem.sprintItemId,
            kind: 'mindmap_cloze',
            rating: 4,
            passed: true,
            elapsedMs: 18000,
            conceptTags: mindmapItem.triage.conceptTags,
            cardStateId: null,
            ankiCardId: null,
            planId: null,
            questionId: null,
            originalQuestionId: null,
            isVariant: false,
            mindmapId: mindmapItem.kind === 'mindmap_cloze' ? mindmapItem.mindmapId : null,
            nodeId: mindmapItem.kind === 'mindmap_cloze' ? mindmapItem.nodeId : null,
            alreadyCommittedInline: false,
          },
        ],
        clientMindmapSignalsAfter: [
          {
            mindmapId: 'mm_calc_1',
            nodeId: 'node_rolle',
            attempts: 4,
            misses: 2,
            lastReviewedAtMs: Date.now(),
          },
        ],
      },
    ]);

    // Verify FSRS card state updated
    const updatedCardState = fsrsSvc.getCardState(cardStateId);
    expect(updatedCardState).not.toBeNull();
    expect(updatedCardState!.reps).toBe(3);
    expect(updatedCardState!.stability).toBeGreaterThan(1.2);

    // Verify SM-2 root mistake ReviewPlan advanced despite answering AI variant
    const updatedPlan = basePlanStore.reviewPlans.getPlan(vfsDb, seededPlan.id);
    expect(updatedPlan).not.toBeNull();
    expect(updatedPlan!.repetitions).toBe(1);
    expect(updatedPlan!.consecutive_failures).toBe(0);
    expect(updatedPlan!.total_reviews).toBe(1);
    expect(updatedPlan!.total_correct).toBe(1);

    // Verify mastery_events written across all 3 sources: 'fsrs', 'qbank', and 'insight'
    const masterySources = vfsDb
      .all<{ source: string }>(
        'SELECT DISTINCT source FROM mastery_events WHERE deleted_at IS NULL ORDER BY source',
      )
      .map((r) => r.source);
    expect(masterySources).toEqual(['fsrs', 'insight', 'qbank']);
    // A host without QBank submission support already recorded the variant's
    // self-rating through the original plan.
    expect(vfsDb.all("SELECT item_id FROM mastery_events WHERE source = 'qbank' AND deleted_at IS NULL"))
      .toEqual([{ item_id: 'q_lhospital_1' }]);
    expect(settlement.masteryEventsWritten).toBeGreaterThanOrEqual(3);
    expect(settlement.conceptDeltas.length).toBeGreaterThanOrEqual(3);

    // Verify study_time recorded
    const todayKey = localDateKey();
    expect(settlement.studyTimeRecordedSeconds).toBe(420);
    expect(totalStudyTimeSeconds(vfsDb, todayKey, todayKey)).toBe(420);

    // Verify settlement summary & strictly improved Exam Readiness
    expect(settlement.totalCompleted).toBe(3);
    expect(settlement.passedCount).toBe(3);
    expect(settlement.firstRatingPassedCount).toBe(3);
    expect(settlement.aiHelpOpenedCount).toBe(1);
    expect(settlement.firstRatingWithoutAiCount).toBe(2);
    expect(settlement.againCount).toBe(0);
    expect(settlement.byKind).toEqual({
      fsrsCards: 1,
      mistakes: 1,
      variantsSolved: 1,
      mindmapNodes: 1,
    });
    expect(settlement.readinessAfter.predictedExamRetrievability).not.toBeNull();
    expect(settlement.readinessBefore.predictedExamRetrievability).not.toBeNull();
    expect(settlement.readinessAfter.predictedExamRetrievability!).toBeGreaterThan(
      settlement.readinessBefore.predictedExamRetrievability!,
    );
    expect(settlement.readinessDeltaPctPoints).toBeGreaterThan(0);

    // Duplicate transport delivery and a fresh service instance must not repeat any write.
    const logCount = mistakesDb.pluck<number>('SELECT COUNT(*) FROM fsrs_review_logs');
    const eventCount = vfsDb.pluck<number>('SELECT COUNT(*) FROM mastery_events');
    expect(await callReview('settleSprintSession', settlementArgs)).toEqual(settlement);
    expect(new DailySprintService(host.ctx).settleSprintSession(settlementArgs[0] as SettleSprintSessionRequest)).toEqual(settlement);
    expect(fsrsSvc.getCardState(cardStateId)!.reps).toBe(3);
    expect(basePlanStore.reviewPlans.getPlan(vfsDb, seededPlan.id)!.total_reviews).toBe(1);
    expect(mistakesDb.pluck<number>('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(logCount);
    expect(vfsDb.pluck<number>('SELECT COUNT(*) FROM mastery_events')).toBe(eventCount);
    expect(totalStudyTimeSeconds(vfsDb, todayKey, todayKey)).toBe(420);

    const inlineRequest = settlementArgs[0] as SettleSprintSessionRequest;
    const inlineSession = 'inline-cards-and-nodes';
    const inlineItems = inlineRequest.completedItems.filter(item => item.kind !== 'mistake_question')
      .map(item => ({ ...item, alreadyCommittedInline: true }));
    const card = inlineItems.find(item => item.kind === 'fsrs_card')!;
    const node = inlineItems.find(item => item.kind === 'mindmap_cloze')!;
    fsrsSvc.rateWithMasteryBias(card.cardStateId!, 1, null, null, null, {
      operationId: `sprint:${inlineSession}:${card.sprintItemId}`,
      desiredRetention: 0.9, compressInterval: days => days,
    });
    host.ctx.mastery.recordEvent('insight', 'calculus', node.sprintItemId, { rating: 4 },
      `sprint:${inlineSession}:${node.sprintItemId}:concept:calculus`);
    const inlineSettlement = new DailySprintService(host.ctx).settleSprintSession({
      ...inlineRequest, planSessionId: inlineSession, totalElapsedSeconds: 0, completedItems: inlineItems,
    });
    expect(inlineSettlement).toMatchObject({ totalCompleted: 2, passedCount: 1, unconfirmedCount: 0,
      masteryEventsWritten: 0, byKind: { fsrsCards: 1, mindmapNodes: 1 } });
    expect(fsrsSvc.getCardState(cardStateId)!.reps).toBe(4);
  });

  it('syncs defaults from vfs_study_space_profiles, handles D-Day / post-exam / unscheduled configs, and skips image questions in generateMistakeVariant', async () => {
    const fixture = mistakesFixture();
    fixtures.push(fixture);
    const vfsDb = fixture.storage.database('vfs');
    installVfsReviewAndMasterySchema(vfsDb);

    vfsDb.exec(`
      CREATE TABLE IF NOT EXISTS vfs_study_space_profiles (
        space_id TEXT PRIMARY KEY,
        root_folder_id TEXT NOT NULL,
        exam_date TEXT,
        daily_budget_minutes INTEGER NOT NULL DEFAULT 45,
        target_retention REAL NOT NULL DEFAULT 0.90,
        default_deck_id TEXT,
        deleted_at TEXT
      );
    `);

    const todayStr = localDateKey();
    vfsDb.run(
      `INSERT INTO vfs_study_space_profiles (
        space_id, root_folder_id, exam_date, daily_budget_minutes, target_retention, default_deck_id
      ) VALUES ('space_dday', 'fld_dday', ?1, 20, 0.91, 'Physics')`,
      [todayStr],
    );

    const imgQuestion = makeQuestionRow({
      id: 'q_geom_img',
      examId: 'exam_geom',
      content: 'Find angle alpha in the attached triangle.',
      answer: 'A',
      tags: ['geometry.triangle'],
    });
    imgQuestion.images = [{ id: 'img_tri', name: 'tri.png', mime: 'image/png', hash: 'h1' }];

    const host = await createTestHost({
      plugins: [review],
      provide: {
        storage: fixture.storage,
        qbank: {
          getQuestion: (id: string) => (id === imgQuestion.id ? imgQuestion : null),
          createQuestion: () => {
            throw new Error('must not be called for image question');
          },
        } as unknown as QbankService,
      },
    });
    hosts.push(host);

    const callReview = <T>(method: string, args: unknown[]): Promise<T> =>
      host.invoke(HOST_CALL_COMMAND, {
        caller: 'dstu.review',
        service: 'review',
        method,
        args,
      }) as Promise<T>;

    // 1. Syncs D-Day config from vfs_study_space_profiles
    const ddayCfg = await callReview<ExamHorizonConfig>('getExamHorizonConfig', ['space_dday']);
    expect(ddayCfg.rootFolderId).toBe('fld_dday');
    expect(ddayCfg.examDate).toBe(todayStr);
    expect(ddayCfg.sprintBudgetMinutes).toBe(20);
    expect(ddayCfg.baseTargetRetention).toBe(0.91);
    expect(ddayCfg.defaultDeckId).toBe('Physics');

    const ddayReadiness = await callReview<ExamReadinessSnapshot>('getExamReadiness', [
      'space_dday',
    ]);
    expect(ddayReadiness.daysUntilExam).toBe(0);
    expect(ddayReadiness.phase).toBe('sprint');
    expect(ddayReadiness.effectiveTargetRetention).toBe(0.94);
    expect(ddayReadiness.newIntakeFrozen).toBe(true);
    expect(ddayReadiness.predictedExamRetrievability).toBeNull();
    const cleared = await callReview<ExamHorizonConfig>('updateExamHorizonConfig', [
      { spaceId: 'space_dday', defaultDeckId: null, rootFolderId: null },
    ]);
    expect(cleared.defaultDeckId).toBeNull();
    expect(cleared.rootFolderId).toBeNull();

    // 2. Post-exam maintenance (D < 0) and Unscheduled (examDate = null)
    await callReview('updateExamHorizonConfig', [
      { spaceId: 'space_past', examDate: '2020-05-01', sprintBudgetMinutes: 12 },
    ]);
    const pastReadiness = await callReview<ExamReadinessSnapshot>('getExamReadiness', [
      'space_past',
    ]);
    expect(pastReadiness.phase).toBe('maintenance');
    expect(pastReadiness.daysUntilExam).toBeLessThan(0);
    expect(pastReadiness.effectiveTargetRetention).toBe(0.88);
    expect(pastReadiness.newIntakeFrozen).toBe(false);

    const unscheduledReadiness = await callReview<ExamReadinessSnapshot>('getExamReadiness', [
      null,
    ]);
    expect(unscheduledReadiness.phase).toBe('unscheduled');
    expect(unscheduledReadiness.daysUntilExam).toBeNull();

    // 3. generateMistakeVariant skips image-dependent questions cleanly
    const variantRes = await callReview<{
      isVariant: boolean;
      variantQuestionId: string;
      fallbackReason: string | null;
    }>('generateMistakeVariant', [{ questionId: 'q_geom_img', forceRegenerate: true }]);
    expect(variantRes.isVariant).toBe(false);
    expect(variantRes.variantQuestionId).toBe('q_geom_img');
    expect(variantRes.fallbackReason).toBe('image_question_unsupported');
  });

  it('includes deck-matched cards alongside folder-scoped cards when both rootFolderId and defaultDeckId are configured (DEFECT-4)', async () => {
    const fixture = mistakesFixture();
    fixtures.push(fixture);
    const mistakesDb = fixture.db;
    const vfsDb = fixture.storage.database('vfs');
    installVfsReviewAndMasterySchema(vfsDb);
    vfsDb.exec(
      readFileSync(
        join('resources/app/migrations/vfs', 'V20261111__study_space_profiles_and_mounts.sql'),
        'utf8',
      ),
    );

    vfsDb.run(
      `INSERT INTO folders (id, title, created_at, updated_at) VALUES ('fld_bio', 'Biology Space', 0, 0)`,
    );
    vfsDb.run(
      `INSERT INTO folder_items (id, folder_id, item_type, item_id, created_at)
       VALUES ('fi_bio_1', 'fld_bio', 'note', 'note_bio_1', 0)`,
    );

    const seedDeckCard = (params: {
      cardId: string;
      docId: string;
      deckName: string;
    }): string => {
      mistakesDb.run(
        `INSERT INTO document_tasks (
          id, document_id, original_document_name, segment_index,
          content_segment, status, anki_generation_options_json
        ) VALUES (?1, ?2, ?3, 0, 'seg', 'Completed', ?4)`,
        [`task_${params.cardId}`, params.docId, params.deckName, JSON.stringify({ deck_name: params.deckName })],
      );
      mistakesDb.run(
        `INSERT INTO anki_cards (
          id, task_id, front, back, text, template_id, source_type, source_id, tags_json
        ) VALUES (?1, ?2, ?3, 'Answer', ?3, 'basic', 'note', ?4, '[]')`,
        [params.cardId, `task_${params.cardId}`, `Front ${params.cardId}`, params.docId],
      );
      const stateId = new FsrsReviewService(mistakesDb).enqueueCards([params.cardId]).states[0]!.id;
      const nowMs = Date.now();
      mistakesDb.run(
        `UPDATE fsrs_card_states
         SET state = 2, stability = 1.5, difficulty = 5.0,
             elapsed_days = 3, scheduled_days = 1, reps = 2, lapses = 1,
             due_ms = ?1, last_review_ms = ?2
         WHERE id = ?3`,
        [nowMs - 2 * 86_400_000, nowMs - 3 * 86_400_000, stateId],
      );
      return stateId;
    };

    // Card A: created directly in the space's default deck (NOT linked to fld_bio)
    const deckOnlyStateId = seedDeckCard({
      cardId: 'card_deck_only',
      docId: 'deck_manual_doc',
      deckName: 'Biology::Cells',
    });
    // Card B: created from a note inside fld_bio (different deck)
    const folderOnlyStateId = seedDeckCard({
      cardId: 'card_folder_only',
      docId: 'note_bio_1',
      deckName: 'General',
    });
    // Card C: neither in Biology deck nor in fld_bio -> must be excluded
    seedDeckCard({
      cardId: 'card_unrelated',
      docId: 'note_history_9',
      deckName: 'History',
    });

    const host = await createTestHost({
      plugins: [review],
      provide: { storage: fixture.storage },
    });
    hosts.push(host);

    const sprint = new DailySprintService(host.ctx);
    const plan = await sprint.buildDailySprintPlan({
      spaceId: 'space_bio',
      rootFolderId: 'fld_bio',
      defaultDeckIdOverride: 'Biology',
      enableAiVariants: false,
    });

    const itemIds = plan.items.map((item) => item.sprintItemId).sort();
    expect(itemIds).toEqual([`fsrs:${deckOnlyStateId}`, `fsrs:${folderOnlyStateId}`].sort());
  });

  it('converges space-bound exam horizon settings between vfs_study_space_profiles and mistakes.db overrides', async () => {
    const fixture = mistakesFixture();
    fixtures.push(fixture);
    const vfsDb = fixture.storage.database('vfs');
    installVfsReviewAndMasterySchema(vfsDb);
    vfsDb.exec(`
      CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        deleted_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS vfs_study_space_profiles (
        space_id TEXT PRIMARY KEY,
        root_folder_id TEXT NOT NULL,
        exam_date TEXT,
        daily_budget_minutes INTEGER NOT NULL DEFAULT 15,
        target_retention REAL NOT NULL DEFAULT 0.88,
        workbench_layout_preset TEXT NOT NULL DEFAULT 'chat_focus',
        default_deck_id TEXT,
        memory_scope TEXT NOT NULL DEFAULT 'space_and_global',
        created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '',
        deleted_at TEXT
      );
    `);
    vfsDb.run(`INSERT INTO folders (id, title, created_at, updated_at) VALUES ('fld_conv', 'Converged Space', 0, 0)`);

    // Minimal studySpaces repository backed by vfs_study_space_profiles
    const studySpacesRepo = {
      getProfile: (conn: SqlExecutor, spaceId: string) => {
        const row = conn.get<Record<string, unknown>>(
          `SELECT space_id, root_folder_id, exam_date, daily_budget_minutes, target_retention,
                  workbench_layout_preset, default_deck_id, memory_scope, created_at, updated_at
           FROM vfs_study_space_profiles WHERE space_id = ?1 AND deleted_at IS NULL`,
          [spaceId],
        );
        if (!row) return null;
        return {
          spaceId: String(row.space_id),
          rootFolderId: String(row.root_folder_id),
          examDate: (row.exam_date as string | null) ?? null,
          dailyBudgetMinutes: Number(row.daily_budget_minutes ?? 15),
          targetRetention: Number(row.target_retention ?? 0.88),
          workbenchLayoutPreset: String(row.workbench_layout_preset ?? 'chat_focus'),
          defaultDeckId: (row.default_deck_id as string | null) ?? null,
          memoryScope: String(row.memory_scope ?? 'space_and_global'),
          createdAt: String(row.created_at ?? '2026-11-01T00:00:00Z'),
          updatedAt: String(row.updated_at ?? '2026-11-01T00:00:00Z'),
        };
      },
      upsertProfile: (conn: SqlExecutor, input: UpsertStudySpaceProfileInput) => {
        conn.run(
          `INSERT INTO vfs_study_space_profiles
             (space_id, root_folder_id, exam_date, daily_budget_minutes, target_retention,
              workbench_layout_preset, default_deck_id, memory_scope, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z')
           ON CONFLICT(space_id) DO UPDATE SET
             root_folder_id = excluded.root_folder_id,
             exam_date = excluded.exam_date,
             daily_budget_minutes = excluded.daily_budget_minutes,
             target_retention = excluded.target_retention,
             workbench_layout_preset = excluded.workbench_layout_preset,
             default_deck_id = excluded.default_deck_id,
             memory_scope = excluded.memory_scope,
             updated_at = excluded.updated_at`,
          [
            input.spaceId,
            input.rootFolderId,
            input.examDate ?? null,
            input.dailyBudgetMinutes ?? 15,
            input.targetRetention ?? 0.88,
            input.workbenchLayoutPreset ?? 'chat_focus',
            input.defaultDeckId ?? null,
            input.memoryScope ?? 'space_and_global',
          ],
        );
        return studySpacesRepo.getProfile(conn, input.spaceId)!;
      },
    };

    studySpacesRepo.upsertProfile(vfsDb, {
      spaceId: 'group_conv',
      rootFolderId: 'fld_conv',
      examDate: '2026-12-01',
      dailyBudgetMinutes: 20,
      targetRetention: 0.88,
      memoryScope: 'space_isolated',
    });

    const host = await createTestHost({
      plugins: [review],
      provide: {
        storage: fixture.storage,
        vfsRepo: { studySpaces: studySpacesRepo } as unknown as VfsReposService,
      },
    });
    hosts.push(host);

    // 1. Updating via review.updateExamHorizonConfig updates BOTH mistakes.db AND vfs_study_space_profiles (preserving memoryScope)
    const updatedViaReview = host.ctx.review.updateExamHorizonConfig({
      spaceId: 'group_conv',
      examDate: '2026-12-24',
      sprintBudgetMinutes: 40,
      baseTargetRetention: 0.91,
    });
    expect(updatedViaReview).toMatchObject({
      spaceId: 'group_conv',
      rootFolderId: 'fld_conv',
      examDate: '2026-12-24',
      sprintBudgetMinutes: 40,
      baseTargetRetention: 0.91,
    });
    expect(studySpacesRepo.getProfile(vfsDb, 'group_conv')).toMatchObject({
      examDate: '2026-12-24',
      dailyBudgetMinutes: 40,
      targetRetention: 0.91,
      memoryScope: 'space_isolated',
    });

    vfsDb.exec(`CREATE TRIGGER fail_profile_update BEFORE UPDATE ON vfs_study_space_profiles
      BEGIN SELECT RAISE(ABORT, 'profile offline'); END`);
    const warnings: string[] = [];
    host.ctx.logger.exporter({
      levels: { review: 3 },
      export(message) {
        if (message.type === 'warn') warnings.push(String(message.args[0]));
      },
    });
    expect(host.ctx.review.updateExamHorizonConfig({ spaceId: 'group_conv', examDate: null }).examDate).toBeNull();
    expect(warnings.some(message => message.includes('sync pending') && message.includes('profile offline'))).toBe(true);
    expect(studySpacesRepo.getProfile(vfsDb, 'group_conv')?.examDate).toBe('2026-12-24');
    vfsDb.exec('DROP TRIGGER fail_profile_update');
    expect(new DailySprintService(host.ctx).getExamHorizonConfig('group_conv').examDate).toBeNull();
    expect(studySpacesRepo.getProfile(vfsDb, 'group_conv')?.examDate).toBeNull();

    // 2. Updating via VFS Study Space profile + reconcileProfileHorizon updates mistakes.db so stale overrides never win!
    const editedProfile = studySpacesRepo.upsertProfile(vfsDb, {
      spaceId: 'group_conv',
      rootFolderId: 'fld_conv',
      examDate: '2027-01-15',
      dailyBudgetMinutes: 25,
      targetRetention: 0.90,
      memoryScope: 'space_isolated',
    });
    expect(host.ctx.review.getExamHorizonConfig('group_conv').examDate).toBe('2027-01-15');
    (host.ctx.review as unknown as { reconcileProfileHorizon(p: unknown): void }).reconcileProfileHorizon(editedProfile);
    expect(host.ctx.review.getExamHorizonConfig('group_conv')).toMatchObject({
      spaceId: 'group_conv',
      rootFolderId: 'fld_conv',
      examDate: '2027-01-15',
      sprintBudgetMinutes: 25,
      baseTargetRetention: 0.90,
    });
  });

  it('preserves normalized answer/source roles on sprint mistake images and materials so front face never leaks answer figures', async () => {
    const { sprint: sprintSvc, questions } = await mistakeSprintHarness(1);
    const mistakeWithAnswerImg = questions.get('question_0')!;
    mistakeWithAnswerImg.images = [
      { id: 'img_stem', name: 'stem.png', mime: 'image/png', hash: 'h_stem', role: 'Question' as never },
      { id: 'img_ans_lower', name: 'crop_ans1.png', mime: 'image/png', hash: 'h_ans1', role: 'answer' as never },
      { id: 'img_ans_mixed', name: 'crop_ans2.png', mime: 'image/png', hash: 'h_ans2', role: ' Answer ' as never },
      { id: 'img_src_mixed', name: 'crop_src.png', mime: 'image/png', hash: 'h_src', role: 'Source' as never },
    ];
    (mistakeWithAnswerImg as unknown as { materials: unknown[] }).materials = [
      {
        id: 'mat_bode_1',
        content: 'Shared Bode circuit diagram',
        version: 1,
        images: [
          { id: 'mat_img_q', name: 'circuit.png', mime: 'image/png', hash: 'hm1', role: 'material' },
          { id: 'mat_img_ans', name: 'solution_curve.png', mime: 'image/png', hash: 'hm2', role: 'Answer' },
        ],
      },
    ];

    const sprint = await sprintSvc.buildDailySprintPlan({ spaceId: null });
    const mistakeItem = sprint.items.find((it) => it.kind === 'mistake_question') as
      | (DailySprintPlan['items'][number] & {
          images?: unknown[];
          materials?: Array<{ images?: unknown[] }>;
        })
      | undefined;
    expect(mistakeItem).toBeDefined();
    if (!mistakeItem || mistakeItem.kind !== 'mistake_question') return;

    expect(mistakeItem.images).toEqual([
      { id: 'img_stem', name: 'stem.png', mime: 'image/png', hash: 'h_stem', role: 'question' },
      { id: 'img_ans_lower', name: 'crop_ans1.png', mime: 'image/png', hash: 'h_ans1', role: 'answer' },
      { id: 'img_ans_mixed', name: 'crop_ans2.png', mime: 'image/png', hash: 'h_ans2', role: 'answer' },
      { id: 'img_src_mixed', name: 'crop_src.png', mime: 'image/png', hash: 'h_src', role: 'source' },
    ]);
    expect(mistakeItem.materials?.[0]?.images).toEqual([
      { id: 'mat_img_q', name: 'circuit.png', mime: 'image/png', hash: 'hm1', role: 'material' },
      { id: 'mat_img_ans', name: 'solution_curve.png', mime: 'image/png', hash: 'hm2', role: 'answer' },
    ]);
  });
});
