import { afterEach, describe, expect, it } from 'vitest';
import { InsightService, type InsightDraftInput } from '../src/insight-service.ts';
import { InsightJobWorker } from '../src/insight-worker.ts';
import { setupMemoryHost, type MemoryHost } from './support.ts';
import pathsPlugin from '../../../platform/paths/index.ts';
import ankiPlugin from '../../anki/index.ts';
import type { AnkiService } from '../../anki/api.ts';

let current: MemoryHost | undefined;
afterEach(async () => { await current?.dispose(); current = undefined; });
async function setup(): Promise<MemoryHost> {
  current = await setupMemoryHost({ ownerPlugins: [pathsPlugin, ankiPlugin] });
  return current;
}

function sampleInput(): InsightDraftInput {
  return {
    title: '导数结构识别 → 换元',
    situation: '求 ∫ x(x²+1)³ dx',
    stuckPoint: '被积函数次数太高，展开不现实',
    turningPoint: '观察到 x 是 (x²+1) 导数的倍数',
    rule: "识别被积函数中'一部分是另一部分导数'的结构 → 令其为 u",
    validityConditions: '复合函数内层导数与外因子成比例',
    ownership: 'self_reported',
    evidence: [{
      kind: 'chat_message',
      sessionId: 'sess_test',
      messageId: 'msg_1',
      variantId: null,
      blockId: null,
      textStart: 0,
      textEnd: 12,
      speaker: 'user',
      resourceId: null,
      quoteSnapshot: '我当时发现 x 恰好是 x²+1 的导数的一半',
    }],
  };
}

function workerFor(host: MemoryHost): InsightJobWorker {
  return new InsightJobWorker({
    vfs: host.db,
    mistakes: host.storage.database('mistakes'),
    todos: host.repos.todos,
    warn: message => { host.warnings.push(message); },
    projectionOwner: () => host.host.ctx.get('anki') as AnkiService,
  });
}

function makeCard(service: InsightService, title: string, rule: string): string {
  const card = service.createDraft({
    ...sampleInput(),
    title,
    rule,
    validityConditions: '某条件',
  });
  service.confirm(card.id, null);
  return card.id;
}

describe('insight consolidation worker', () => {
  it('test_srs_projection_materialize_and_regenerate', async () => {
    const host = await setup();
    const service = new InsightService(host.db, host.repos.resources);
    const mistakes = host.storage.database('mistakes');

    const card = service.createDraft(sampleInput());
    service.confirm(card.id, null);

    // confirm enqueues srs_projection + merge_proposal, both drain in one batch.
    const worker = workerFor(host);
    expect(worker.runOnce(10)).toBe(2);

    const projected = mistakes.get<{
      front: string; back: string; sourceType: string; sourceId: string;
    }>(`SELECT front, back, source_type AS sourceType, source_id AS sourceId
         FROM anki_cards WHERE id = ?1`, [`ac_insight_${card.id}`]);
    expect(projected).toBeDefined();
    expect(projected!.front).toContain('导数结构识别');
    expect(projected!.back).toContain('导数');
    expect(projected!.sourceType).toBe('inspiration');
    expect(projected!.sourceId).toBe(card.id);

    // A correction re-runs the projection in place (same card id, FSRS state kept).
    service.correct(card.id, {
      rule: '修订后的规则：先看导数结构再换元',
      editNote: 'test',
    });
    expect(worker.runOnce(10)).toBe(1);
    const back = mistakes.pluck<string>('SELECT back FROM anki_cards WHERE id = ?1',
      [`ac_insight_${card.id}`]);
    expect(back).toContain('修订后的规则');

    // Deleting the source propagates a tombstone to the projected card.
    service.delete(card.id);
    expect(worker.runOnce(10)).toBe(1);
    const deletedAt = mistakes.get<{ deletedAt: string | null }>(
      'SELECT deleted_at AS deletedAt FROM anki_cards WHERE id = ?1',
      [`ac_insight_${card.id}`]);
    expect(deletedAt).toBeDefined();
    expect(deletedAt!.deletedAt).not.toBeNull();
    expect(mistakes.pluck('SELECT deleted_at FROM document_tasks WHERE id = ?1',
      [`task_insight_${card.id}`])).toBe(deletedAt!.deletedAt);
  });

  it('hides a deleted insight immediately and preserves its review and an independent card on the same task', async () => {
    const host = await setup();
    const service = new InsightService(host.db, host.repos.resources);
    const id = makeCard(service, '导数', '换元');
    const db = host.storage.database('mistakes');
    const worker = workerFor(host);
    expect(worker.runOnce(10)).toBe(2);
    db.run(`INSERT INTO fsrs_card_states (id,anki_card_id,state,due_ms,created_at,updated_at)
      VALUES ('state',?1,2,123,'2026-01-01','2026-01-01')`, ['ac_insight_' + id]);
    db.run(`INSERT INTO anki_cards (id,task_id,front,back,source_type,source_id)
      VALUES ('custom',?1,'user','answer','document','manual')`, ['task_insight_' + id]);
    await host.host.ctx.insight.delete(id);
    const deleted = () => db.pluck('SELECT deleted_at FROM anki_cards WHERE id=?1', ['ac_insight_' + id]);
    const stamp = deleted();
    expect(stamp).toEqual(expect.any(String));
    await host.host.ctx.insight.delete(id);
    expect(worker.runOnce(10)).toBe(1);
    expect(deleted()).toBe(stamp);
    expect(db.pluck('SELECT deleted_at FROM document_tasks WHERE id=?1', ['task_insight_' + id])).toBeNull();
    expect(db.pluck("SELECT deleted_at FROM anki_cards WHERE id='custom'")).toBeNull();
    expect(db.all('SELECT state,due_ms FROM fsrs_card_states')).toEqual([{ state: 2, due_ms: 123 }]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('defers an out-of-order job until the source arrives, leaving the existing card untouched', async () => {
    const host = await setup();
    const db = host.storage.database('mistakes');
    host.host.ctx.anki.upsertInsightProjectionTaskWithConn(db, {
      taskId: 'task_insight_late', documentId: 'insight:late', originalDocumentName: 'late', contentSegment: 'rule', now: '2026-01-01',
    });
    host.host.ctx.anki.writeInsightProjectionCardWithConn(db, {
      cardId: 'ac_insight_late', taskId: 'task_insight_late', front: 'Q', back: 'A', sourceId: 'late', now: '2026-01-01',
    });
    host.host.ctx.memory.insightJobs.enqueue('srs_projection', 'srs:late', JSON.stringify({ insight_id: 'late' }));
    expect(workerFor(host).runOnce(10)).toBe(0);
    expect(db.get("SELECT front,deleted_at FROM anki_cards WHERE id='ac_insight_late'")).toEqual({ front: 'Q', deleted_at: null });
    expect(host.db.get("SELECT status,attempt FROM insight_jobs WHERE dedupe_key='srs:late'")).toEqual({ status: 'queued', attempt: 1 });
  });

  it('settles only the new correction before sync, without draining an initial confirmation or recreating a removed card', async () => {
    const host = await setup();
    const service = new InsightService(host.db, host.repos.resources);
    const id = makeCard(service, 'existing', 'old');
    const worker = workerFor(host);
    expect(worker.runOnce(10)).toBe(2);
    const fresh = makeCard(service, 'new', 'initial');
    const db = host.storage.database('mistakes');
    const pending = () => host.db.all("SELECT dedupe_key FROM insight_jobs WHERE status='queued' ORDER BY dedupe_key");
    const firstJobs = [{ dedupe_key: 'merge:' + fresh }, { dedupe_key: 'srs:' + fresh }];
    await host.host.ctx.insight.correct(id, { rule: 'edited' });
    expect(db.pluck('SELECT back FROM anki_cards WHERE source_id=?1', [id])).toContain('edited');
    expect(pending()).toEqual(firstJobs);
    await host.host.ctx.insight.correct(fresh, { rule: 'changed before confirmation drained' });
    expect(pending()).toEqual(firstJobs);
    expect(worker.runOnce(10)).toBe(2);
    expect(db.pluck('SELECT back FROM anki_cards WHERE source_id=?1', [fresh])).toContain('changed before confirmation drained');
    // Tombstoned separately, with the insight remaining active.
    host.host.ctx.anki.tombstoneInsightProjectionCardWithConn(db, 'ac_insight_' + id, '2026-01-02');
    await host.host.ctx.insight.correct(id, { rule: 'edited again' });
    expect(pending()).toEqual([]);
    expect(db.pluck('SELECT deleted_at FROM anki_cards WHERE source_id=?1', [id])).toBe('2026-01-02');
  });

  it('keeps a committed correction retryable when the projection transaction fails, including the task update', async () => {
    const host = await setup();
    const service = new InsightService(host.db, host.repos.resources);
    const id = makeCard(service, 'existing', 'original');
    const worker = workerFor(host);
    expect(worker.runOnce(10)).toBe(2);
    const db = host.storage.database('mistakes');
    db.exec(`CREATE TEMP TABLE simulate_unavailable(enabled INTEGER);
      INSERT INTO simulate_unavailable VALUES (1);
      CREATE TEMP TRIGGER interrupt_projection BEFORE UPDATE OF back ON anki_cards
      WHEN (SELECT enabled FROM simulate_unavailable) BEGIN SELECT RAISE(ABORT, 'projection unavailable'); END`);
    await host.host.ctx.insight.correct(id, { rule: 'new rule' });
    expect((await host.host.ctx.insight.getInsight(id))?.current_revision?.rule).toBe('new rule');
    expect(db.pluck('SELECT content_segment FROM document_tasks')).toBe('original');
    expect(host.db.all("SELECT attempt FROM insight_jobs WHERE status='queued'")).toEqual([{ attempt: 0 }]);
    db.run('UPDATE simulate_unavailable SET enabled=0');
    expect(worker.runOnce(10)).toBe(1);
    expect(db.pluck('SELECT content_segment FROM document_tasks')).toBe('new rule');
    expect(db.pluck('SELECT back FROM anki_cards')).toContain('new rule');
    expect(host.db.all("SELECT id FROM insight_jobs WHERE status='queued'")).toEqual([]);
  });

  it('does not recreate a removed card on a fresh peer when a legacy correction lacks refresh_only', async () => {
    const host = await setup();
    const service = new InsightService(host.db, host.repos.resources);
    const id = service.createDraft(sampleInput()).id;
    const queue = host.host.ctx.memory.insightJobs;
    const payload = JSON.stringify({ insight_id: id });
    const initial = queue.enqueue('srs_projection', 'srs:' + id, payload);
    queue.complete(initial!);
    queue.enqueue('srs_projection', 'srs:' + id, payload);
    expect(workerFor(host).runOnce(10)).toBe(1);
    expect(host.storage.database('mistakes').all('SELECT id FROM anki_cards')).toEqual([]);
  });

  it('test_merge_proposal_creates_deduped_todo', async () => {
    const host = await setup();
    const service = new InsightService(host.db, host.repos.resources);

    // Two cards with highly similar titles (trigram substring hit).
    makeCard(service, '导数结构识别换元法', '规则A：识别导数结构');
    makeCard(service, '导数结构识别换元法进阶', '规则B：识别导数结构');

    expect(host.host.ctx.memory.runInsightJobs(20)).toBeGreaterThanOrEqual(2);

    const countTodos = (): number => host.db.pluck<number>(
      `SELECT COUNT(*) FROM todo_items
       WHERE status = 'pending' AND deleted_at IS NULL
         AND description LIKE '%insight-merge:%'`) ?? 0;
    const first = countTodos();
    expect(first).toBeGreaterThanOrEqual(1);

    // Re-running does not create a duplicate marker todo.
    host.host.ctx.memory.runInsightJobs(20);
    expect(countTodos()).toBe(first);

    const listTitle = host.db.pluck<string>(
      `SELECT t.title FROM todo_lists t
       JOIN todo_items i ON i.todo_list_id = t.id
       WHERE i.description LIKE '%insight-merge:%' LIMIT 1`);
    expect(listTitle).toBe('灵感演化');
    const attachments = host.db.pluck<string>(
      `SELECT attachments_json FROM todo_items
       WHERE description LIKE '%insight-merge:%' LIMIT 1`);
    expect(attachments).toContain('res_');
  });

  it('test_principle_synthesis_requires_cases_and_counterexample', async () => {
    const host = await setup();
    const service = new InsightService(host.db, host.repos.resources);

    const a = makeCard(service, '换元法案例一', '规则一');
    const b = makeCard(service, '换元法案例二', '规则二');
    const c = makeCard(service, '换元法反例卡', '规则三');

    const countPrincipleTodos = (): number => host.db.pluck<number>(
      `SELECT COUNT(*) FROM todo_items
       WHERE status = 'pending' AND deleted_at IS NULL
         AND description LIKE '%insight-principle:%'`) ?? 0;

    // same_method only, without a counterexample: no synthesis.
    service.addRelation(a, b, 'same_method', null, null);
    host.host.ctx.memory.runInsightJobs(20);
    expect(countPrincipleTodos()).toBe(0);

    // Adding the counterexample edge completes the requirement.
    service.addRelation(a, c, 'counterexample', null, null);
    host.host.ctx.memory.runInsightJobs(20);
    expect(countPrincipleTodos()).toBe(1);

    // Replaying the same cluster does not duplicate the proposal.
    host.host.ctx.memory.insightJobs.enqueue('principle_synthesis', `principle:${a}`,
      JSON.stringify({ insight_id: a }));
    host.host.ctx.memory.runInsightJobs(20);
    expect(countPrincipleTodos()).toBe(1);
  });

  it('test_principle_review_todo_on_source_correction', async () => {
    const host = await setup();
    const service = new InsightService(host.db, host.repos.resources);

    const source = makeCard(service, '案例卡', '案例规则');
    const principle = makeCard(service, '原则卡', '原则规则');
    // abstract_of: from=principle -> to=case/evidence.
    service.addRelation(principle, source, 'abstract_of', null, null);

    service.correct(source, {
      rule: '更正后的案例规则',
    });
    host.host.ctx.memory.runInsightJobs(20);

    const reviewTodos = host.db.pluck<number>(
      `SELECT COUNT(*) FROM todo_items
       WHERE status = 'pending' AND deleted_at IS NULL
         AND description LIKE '%insight-review:%'`) ?? 0;
    expect(reviewTodos).toBe(1);
  });
});
