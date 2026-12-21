/**
 * `src/question_bank_service/tests.rs::submit_answer_wrong_thrice_writes_mastery_and_weak_point`。
 *
 * 组合真实 review（mastery）与 memory（masteryProfileSink）插件，验证连续三次判错后
 * mastery_events / mastery_states 与 learner_profile 薄弱点回流。
 */
import fs from 'node:fs';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createMigratedStorage } from './support/storage.ts';
import { createPaths } from '../../../platform/paths/index.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import type { SettingsService } from '../../../platform/settings/api.ts';
import notes from '../../notes/index.ts';
import memory from '../../memory/index.ts';
import type { MemoryInspectionView } from '../../memory/api.ts';
import review from '../../review/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import qbank from '../index.ts';
import type { CreateQuestionParams, Question, SubmitAnswerResult } from '../api.ts';

const NOW = '2020-01-01T00:00:00Z';

describe('question_bank_service/tests.rs', () => {
  async function setup() {
    const { storage, base } = await createMigratedStorage('qbank-mastery-submit-');
    const db = storage.database('vfs');
    const settings = createSettingsStore({
      db: () => db, secureStore: () => null, isSensitiveKey: () => false,
    }) as unknown as SettingsService;
    const host = await createTestHost({
      plugins: [notes, vfsRepos, review, memory, qbank],
      provide: {
        storage,
        settings,
        log: {
          recordError: async () => undefined,
          logger: () => ({
            debug: () => undefined, info: () => undefined,
            warn: () => undefined, error: () => undefined,
          }),
        },
        paths: createPaths({ dataDir: base, platform: process.platform === 'win32' ? 'win32'
          : process.platform === 'linux' ? 'linux' : 'darwin',
          env: { ...process.env, DEVICE_ID: 'qbank-test-device' } }),
      },
    });
    onTestFinished(async () => {
      await host.dispose();
      storage.dispose();
      fs.rmSync(base, { recursive: true, force: true });
    });
    const examId = 'exam_mastery_e2e';
    db.run(`INSERT INTO exam_sheets (
        id, exam_name, status, temp_id, metadata_json, preview_json, created_at, updated_at
      ) VALUES (?1, 'qbank mastery e2e', 'completed', ?2, '{}', '{}', ?3, ?3)`,
    [examId, `temp_${examId}`, NOW]);
    const inspect = () => host.invoke<MemoryInspectionView>('plugin:host|call', {
      caller: 'dstu.memory', service: 'memoryProvider', method: 'inspect', args: [],
    });
    const create = (content: string, tags = ['受力', 'subject:物理']) => host.invoke<Question>('qbank_create_question', { params: {
      exam_id: examId, content, question_type: 'single_choice', answer: 'A', tags,
      options: [{ key: 'A', content: '2' }, { key: 'B', content: '3' }],
    } });
    const wrong = async (content: string, tags?: string[]) => {
      const question = await create(content, tags);
      return host.invoke<SubmitAnswerResult>('qbank_submit_answer', { request: {
        question_id: question.id, user_answer: 'B', client_request_id: content,
      } });
    };
    const regrade = (answer: SubmitAnswerResult, correct = true) =>
      host.invoke<SubmitAnswerResult>('qbank_submit_answer', { request: {
        question_id: answer.updated_question.id, user_answer: 'B',
        is_correct_override: correct, regrade_submission_id: answer.submission_id,
      } });
    const retag = (id: string) => host.invoke('qbank_update_question', { request: {
      question_id: id, record_history: false, params: { tags: ['动量', 'subject:分科后'] },
    } });
    return { db, host, examId, inspect, create, wrong, regrade, retag };
  }

  it('submit_answer_wrong_thrice_writes_mastery_and_weak_point', async () => {
    const { host, db, examId } = await setup();
    const concept = 'qbank_闭环概念';
    const params: CreateQuestionParams = {
      exam_id: examId, card_id: null, question_label: 'Q1', content: 'Q1?',
      options: null, answer: '2', explanation: null, structured_data: null,
      question_type: 'fill_blank', difficulty: null, tags: [concept], source_type: null,
      source_ref: null, images: null, parent_id: null,
    };
    const question = await host.invoke('qbank_create_question', { params }) as Question;

    for (let index = 0; index < 3; index += 1) {
      const result = await host.invoke('qbank_submit_answer', {
        request: {
          question_id: question.id, user_answer: 'x', is_correct_override: false,
          client_request_id: `qw${index}`, regrade_submission_id: null,
        },
      }) as SubmitAnswerResult;
      expect(result.is_correct).toBe(false);
    }

    expect(db.pluck<number>(`SELECT COUNT(*) FROM mastery_events
      WHERE concept_key = ?1 AND source = 'qbank' AND outcome = 'wrong'`,
    [concept])).toBe(3);
    const state = db.one<{ score: number; total: number }>(
      'SELECT score, total FROM mastery_states WHERE concept_key = ?1', [concept]);
    // review/repository/mastery.ts: WEAK_SCORE_THRESHOLD=0.5, MIN_TOTAL_FOR_WEAK=3
    expect(state.score).toBeLessThan(0.5);
    expect(state.total).toBeGreaterThanOrEqual(3);

    const profileContent = db.pluck<string>(
      `SELECT r.data FROM notes n JOIN resources r ON r.id = n.resource_id
       WHERE n.title = '__learner_profile__' AND n.deleted_at IS NULL
       ORDER BY n.created_at DESC LIMIT 1`);
    expect(profileContent).toBeTruthy();
    const profile = JSON.parse(profileContent!) as {
      weak_points: Array<{ knowledge_point: string; source?: string }>;
    };
    expect(profile.weak_points.some(point =>
      point.knowledge_point === concept && point.source === 'mastery')).toBe(true);
  });

  it('refreshes retained evidence after a second correction, including the frozen session delta', async () => {
    const { host, db, inspect, wrong, regrade, retag } = await setup();
    const first = await wrong('第一题');
    const second = await wrong('第二题');
    const third = await wrong('第三题');
    const req = { sessionId: 'qbank-corrections', memoryEnabled: true };
    const frozen = host.ctx.memoryProvider.buildSessionSnapshot(req);
    const original = frozen.renderedKernel;
    expect(original).toContain('total=3 wrongs=3');
    await host.invoke('qbank_toggle_favorite', { questionId: third.updated_question.id });
    await retag(third.updated_question.id);
    const [initial, replay] = await Promise.all([regrade(third), regrade(third)]);
    expect(initial.submission_id).toBe(replay.submission_id);
    expect((await inspect()).learnerProfile.weak_points).toMatchObject([{ subject: '物理', evidence_count: 2 }]);
    const flipped = await regrade(second);
    expect(flipped.updated_stats).toMatchObject({ total_attempts: 3, total_correct: 2 });
    expect(host.ctx.mastery.getState('受力')).toMatchObject({ total: 3, wrongCount: 1 });
    expect(host.ctx.mastery.getState('动量')).toBeNull();
    const view = await inspect();
    expect(view.learnerProfile.weak_points).toMatchObject([{ knowledge_point: '受力', evidence_count: 1 }]);
    expect(view.renderedKernelPreview).toBe(host.ctx.memoryProvider.buildSessionSnapshot(req).renderedKernel);
    for (const text of [view.renderedKernelPreview, host.ctx.memoryProvider.buildSessionDelta(req, frozen)]) {
      expect(text).toContain('total=3 wrongs=1');
      expect(text).toContain(first.updated_question.id);
      expect(text).not.toContain(second.updated_question.id);
      expect(text).not.toContain(third.updated_question.id);
    }
    expect(frozen.renderedKernel).toBe(original);
    await regrade(second, false);
    expect((await inspect()).learnerProfile.weak_points[0]?.evidence_count).toBe(2);
    await regrade(second);
    await regrade(first);
    expect((await inspect()).learnerProfile.weak_points).toEqual([]);
    expect(db.pluck('SELECT COUNT(*) FROM mastery_events WHERE deleted_at IS NULL')).toBe(3);
    expect(db.pluck('SELECT COUNT(*) FROM answer_submissions')).toBe(3);
  });

  it('keeps corrected counts and question IDs inside the delta budget with long subject and concept names', async () => {
    const { host, wrong, regrade } = await setup();
    const tags = ['MechanicalEngineeringSubject'.repeat(9), 'subject:' + 'AdvancedAppliedMathematicalPhysics'.repeat(6)];
    const first = await wrong('Question one', tags);
    const second = await wrong('Question two', tags);
    const last = await wrong('Question three', tags);
    const req = { sessionId: 'qbank-long-label', memoryEnabled: true };
    const frozen = host.ctx.memoryProvider.buildSessionSnapshot(req);
    expect(frozen.renderedKernel).toContain('total=3 wrongs=3');
    await regrade(last);
    const delta = host.ctx.memoryProvider.buildSessionDelta(req, frozen);
    expect(delta).toContain('total=3 wrongs=2');
    expect(delta).toContain(first.updated_question.id);
    expect(delta).toContain(second.updated_question.id);
    expect(delta).not.toContain(last.updated_question.id);
    expect(delta!.length).toBeLessThanOrEqual(500);
  });

  it('refreshes both concepts when a pre-snapshot correction falls back to current tags', async () => {
    const { host, db, inspect, wrong, regrade, retag } = await setup();
    await wrong('第一题');
    await wrong('第二题');
    const moved = await wrong('第三题');
    db.run('UPDATE answer_submissions SET question_snapshot_json=NULL WHERE id=?1', [moved.submission_id]);
    await retag(moved.updated_question.id);
    await regrade(moved);
    expect(host.ctx.mastery.getState('受力')).toMatchObject({ total: 2, wrongCount: 2 });
    expect(host.ctx.mastery.getState('动量')).toMatchObject({ total: 1, wrongCount: 0 });
    expect((await inspect()).learnerProfile.weak_points).toEqual([]);
    await regrade(moved);
    expect(db.pluck('SELECT COUNT(*) FROM mastery_events')).toBe(4);
  });

  it('uses the same latest submission for the regrade guard and live verdict on tied timestamps', async () => {
    const { host, db, wrong, regrade } = await setup();
    const first = await wrong('同秒作答');
    const questionId = first.updated_question.id;
    const last = await host.invoke<SubmitAnswerResult>('qbank_submit_answer', { request: {
      question_id: questionId, user_answer: 'B', client_request_id: 'again',
    } });
    db.run('UPDATE answer_submissions SET submitted_at=?1 WHERE question_id=?2', [NOW, questionId]);
    await expect(regrade(first)).rejects.toMatchObject({ error_type: 'Validation' });
    expect((await regrade(last)).updated_question).toMatchObject({ is_correct: true, attempt_count: 2, correct_count: 1 });
    expect(host.ctx.mastery.getState('受力')).toMatchObject({ total: 2, wrongCount: 1 });
  });

  it('rolls back rejected lifecycle writes and repairs a post-commit profile failure on retry', async () => {
    const { host, db, inspect, wrong, regrade } = await setup();
    await wrong('第一题');
    await wrong('第二题');
    const last = await wrong('第三题');
    const before = await inspect();
    db.exec(`CREATE TEMP TABLE fault(step INTEGER);
      INSERT INTO fault VALUES(1);
      CREATE TEMP TRIGGER reject_lifecycle BEFORE UPDATE OF subject ON mastery_states
        WHEN (SELECT step FROM fault)=1 BEGIN SELECT RAISE(ABORT,'rejected lifecycle'); END;
      CREATE TEMP TRIGGER reject_profile BEFORE UPDATE ON notes
        WHEN OLD.title='__learner_profile__' AND (SELECT step FROM fault)=2
        BEGIN SELECT RAISE(ABORT,'rejected profile'); END;`);
    await expect(regrade(last)).rejects.toMatchObject({ error_type: 'Database' });
    expect(db.pluck('SELECT COUNT(*) FROM mastery_events')).toBe(3);
    expect(db.pluck('SELECT SUM(correct_count) FROM questions')).toBe(0);
    expect(db.pluck('SELECT SUM(is_correct) FROM answer_submissions')).toBe(0);
    db.run('UPDATE fault SET step=2');
    await regrade(last);
    expect(host.ctx.mastery.getState('受力')).toMatchObject({ total: 3, wrongCount: 2 });
    expect((await inspect()).learnerProfile).toEqual(before.learnerProfile);
    db.run('UPDATE fault SET step=0');
    await regrade(last);
    expect((await inspect()).learnerProfile.weak_points[0]?.evidence_count).toBe(2);
    expect(db.pluck('SELECT COUNT(*) FROM mastery_events')).toBe(4);
  });

  it('does not restore explicitly dismissed evidence when replaying an unchanged ledger', async () => {
    const { host, inspect, wrong } = await setup();
    await wrong('第一题');
    await wrong('第二题');
    await wrong('第三题');
    const req = { sessionId: 'dismissal', memoryEnabled: true };
    const frozen = host.ctx.memoryProvider.buildSessionSnapshot(req);
    const removed = await host.invoke<MemoryInspectionView>('plugin:host|call', {
      caller: 'dstu.memory', service: 'memoryProvider', method: 'mutateFromUser',
      args: [{ kind: 'update_profile', update: {
        weak_points_remove: [{ subject: '物理', knowledge_point: '受力' }],
        weak_points_add: [], goals_add: [], goals_remove: [],
      } }],
    });
    expect(removed.learnerProfile.weak_points).toEqual([]);
    host.ctx.mastery.syncAllLearnerProfiles();
    expect((await inspect()).learnerProfile).toEqual(removed.learnerProfile);
    expect(host.ctx.memoryProvider.buildSessionDelta(req, frozen)).toContain('受力');
    await wrong('第三题重做');
    const after = await inspect();
    expect(after.learnerProfile.weak_points).toMatchObject([{ evidence_count: 4 }]);
    expect(after.learnerProfile.version).toBe(removed.learnerProfile.version + 1);
    expect(host.ctx.memoryProvider.buildSessionDelta(req, frozen)).toContain('total=4 wrongs=4');
  });

  it('restores the original qbank evidence when all recovery ratings are undone', async () => {
    const { host, inspect, wrong } = await setup();
    for (let i = 0; i < 3; i++) await wrong(`受力题 ${i}`);
    const original = (await inspect()).learnerProfile.weak_points;
    const mastery = host.ctx.mastery;
    for (let i = 0; i < 4; i++) mastery.recordFsrsRatingForLog(`log${i}`, `card${i}`, ['受力'], 4);
    expect((await inspect()).learnerProfile.weak_points).toEqual([]);
    for (let i = 3; i >= 0; i--) mastery.revertFsrsRatingForLog(`log${i}`);
    expect(mastery.getState('受力')).toMatchObject({ total: 3, wrongCount: 3 });
    expect((await inspect()).learnerProfile.weak_points).toEqual(original);
  });

  it('does not create a profile for a concept first seen in the intermediate score range', async () => {
    const { host, inspect, create, db } = await setup();
    for (const [i, answer] of ['B', 'A', 'A'].entries()) {
      const question = await create(`新题 ${i}`);
      await host.invoke('qbank_submit_answer', { request: {
        question_id: question.id, user_answer: answer, client_request_id: `submission${i}`,
      } });
    }
    expect(host.ctx.mastery.getState('受力')?.score).toBeCloseTo(0.6815, 4);
    host.ctx.mastery.syncAllLearnerProfiles();
    expect((await inspect()).learnerProfile).toMatchObject({ version: 0, weak_points: [] });
    expect(db.pluck('SELECT COUNT(*) FROM notes')).toBe(0);
  });

  it('projects a paper from its committed totals without an intermediate, inconsistent history version', async () => {
    const { host, examId, inspect, create } = await setup();
    const ids: string[] = [];
    for (let i = 1; i <= 4; i++) ids.push((await create(`题 ${i}`)).id);
    const id = 'practice-masteries';
    await host.invoke('qbank_create_practice', { request: {
      id, scope_id: examId, title: '分组练习', mode: 'sequential', question_ids: ids,
    } });
    await host.invoke('qbank_save_practice', { request: {
      id, revision: 1, answers: Object.fromEntries(ids.map(key => [key, 'B'])),
      marked_ids: [ids[3]], current_index: 3, elapsed_seconds: 8,
    } });
    await host.invoke('qbank_submit_practice', { id, revision: 2 });
    expect((await inspect()).profileHistory).toMatchObject([{ weak_points: [{ evidence_count: 4 }] }]);
  });

  it('repairs a failed profile write on a paper retry without grading the paper again', async () => {
    const { host, examId, inspect, create, wrong, db } = await setup();
    for (let i = 0; i < 3; i++) await wrong(`错题 ${i}`);
    const id = 'practice-profile-retry';
    const ids = [(await create('新增甲')).id, (await create('新增乙')).id];
    await host.invoke('qbank_create_practice', { request: {
      id, scope_id: examId, title: '重试练习', mode: 'sequential', question_ids: ids,
    } });
    await host.invoke('qbank_save_practice', { request: {
      id, revision: 1, answers: Object.fromEntries(ids.map(key => [key, 'B'])),
      marked_ids: [], current_index: 0, elapsed_seconds: 2,
    } });
    db.exec(`CREATE TEMP TABLE fault(enabled INTEGER);
      INSERT INTO fault VALUES(1);
      CREATE TEMP TRIGGER reject_profile BEFORE UPDATE ON notes
        WHEN OLD.title='__learner_profile__' AND (SELECT enabled FROM fault)=1
        BEGIN SELECT RAISE(ABORT,'rejected profile'); END;`);
    const submit = () => host.invoke('qbank_submit_practice', { id, revision: 2 });
    const committed = await submit();
    expect((await inspect()).learnerProfile.weak_points[0]?.evidence_count).toBe(3);
    db.run('UPDATE fault SET enabled=0');
    expect(await submit()).toEqual(committed);
    expect((await inspect()).profileHistory.map(p => p.weak_points[0]?.evidence_count)).toEqual([5, 3]);
    expect(db.pluck('SELECT COUNT(*) FROM answer_submissions')).toBe(5);
    expect(db.pluck('SELECT COUNT(*) FROM mastery_events')).toBe(5);
  });
});
