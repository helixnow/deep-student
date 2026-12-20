import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { dbJsonEquals, isJsonObject, parseJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { compareTimestamps } from '../src/lww.ts';
import { resolveAlias, type IdAliasMap } from './apply-id-aliases.ts';
import { getRecordData, recordsSemanticallyEqualForSync } from './record-data.ts';
import { tableExists, tableInfo } from './sqlite-values.ts';

type Row = Record<string, DbJson>;

export function sameQuestionSnapshot(a: DbJson | undefined, b: DbJson | undefined, question: string) {
  if (a === b) return true;
  try {
    const left = typeof a === 'string' ? parseJsonLossless(a) : a;
    const right = typeof b === 'string' ? parseJsonLossless(b) : b;
    // The snapshot is captured after updating progress. Thus even two retries
    // against the same question have a different question_updated_at value.
    if (!isJsonObject(left) || !isJsonObject(right) || left.id !== question || right.id !== question
        || typeof left.question_updated_at !== 'string' || typeof right.question_updated_at !== 'string'
        || !Number.isFinite(Date.parse(left.question_updated_at)) || !Number.isFinite(Date.parse(right.question_updated_at))) return false;
    return dbJsonEquals({ ...left, question_updated_at: right.question_updated_at }, right);
  } catch { return false; }
}

// Two devices may retry the same client request under different row IDs.
// Require the same immutable snapshots and grade. Equal answer text alone
// cannot distinguish a retry from independent practice.
function sameAttempt(local: Row, remote: Row) {
  return typeof remote.id === 'string' && typeof remote.submitted_at === 'string'
    && typeof remote.question_id === 'string' && typeof remote.user_answer === 'string'
    && local.deleted_at == null && remote.deleted_at == null
    && typeof local.client_request_id === 'string' && !!local.client_request_id.trim()
    && local.client_request_id === remote.client_request_id
    && local.question_id === remote.question_id
    && local.user_answer === remote.user_answer && local.is_correct === remote.is_correct
    && local.grading_method === remote.grading_method
    && sameQuestionSnapshot(local.question_snapshot_json, remote.question_snapshot_json, remote.question_id)
    && local.material_snapshot_json === remote.material_snapshot_json
    && recordsSemanticallyEqualForSync({
      ...local, id: remote.id, submitted_at: remote.submitted_at,
      ...(remote.question_snapshot_json !== undefined && { question_snapshot_json: remote.question_snapshot_json }),
    }, remote);
}

// Regrading writes the same submission in place with a version and timestamp.
// A first, never-updated submission must not undo that correction, regardless
// of the order in which different writers' histories reach a new device.
function isCorrectionOf(edit: Row, original: Row) {
  return original.updated_at == null && (original.local_version ?? 0) === 0
    && typeof edit.local_version === 'number' && edit.local_version > 0
    && typeof edit.updated_at === 'string' && Number.isFinite(Date.parse(edit.updated_at))
    && (edit.is_correct === 0 || edit.is_correct === 1)
    && typeof original.grading_method === 'string' && original.is_correct !== undefined
    && sameAttempt({ ...edit, grading_method: original.grading_method, is_correct: original.is_correct }, original);
}

type Submitted = { at: string; canonical: boolean };
type RepeatedAttempt = { latest: Row; total: number; original?: Row; submissions: Map<string, Submitted> };

function publication(row: EngineChange): string | undefined {
  return row.source_device_id && row.source_seq && row.source_seq > 0
    ? JSON.stringify([row.source_device_id, String(row.source_seq)]) : undefined;
}

/** An old writer can publish its original grade after another device has
 * already decided and reset that retry. Only the untouched, pre-deletion
 * signal is obsolete. A correction, another concept or an unlinked answer
 * must still go through the normal conflict path. */
export function gradeBeforeReplayedReset(db: SqlExecutor, change: EngineChange): boolean {
  if (change.table_name !== 'mastery_events' || change.operation !== 'Insert' || !isJsonObject(change.data)) return false;
  const remote = change.data, id = /^me_qbank_(as_[A-Za-z0-9_-]{10})$/u.exec(change.record_id)?.[1];
  if (!id || remote.source !== 'qbank' || remote.deleted_at != null || typeof remote.updated_at !== 'string'
      || remote.updated_at !== remote.created_at || typeof remote.item_id !== 'string'
      || !tableExists(db, '__sync_delete_versions') || !tableExists(db, 'answer_submissions')) return false;
  const removed = db.pluck<string>(`SELECT changed_at FROM __sync_delete_versions
    WHERE table_name='answer_submissions' AND record_id=?1
      AND EXISTS (SELECT 1 FROM __sync_id_aliases WHERE table_name='answer_submissions' AND canonical_id=?1)
      AND NOT EXISTS (SELECT 1 FROM answer_submissions WHERE id=?1)`, [id]);
  if (!removed || compareTimestamps(remote.updated_at, removed) > 0) return false;
  const local = getRecordData(db, 'mastery_events', change.record_id, 'id');
  return isJsonObject(local) && local.source === remote.source && local.item_id === remote.item_id
    && local.concept_key === remote.concept_key && local.deleted_at == null && typeof local.updated_at === 'string'
    && compareTimestamps(local.updated_at, remote.updated_at) > 0;
}

/** The first plan and its later advance have no submission ID. Require the
 * same writer's two verified attempts, an unchanged initial plan, and the
 * exact later plan already present after restore. */
function initialPlanBeforeRetake(
  db: SqlExecutor, first: EngineChange, later: readonly EngineChange[],
): boolean {
  const plan = first.data;
  if (first.operation !== 'Insert' || !isJsonObject(plan) || plan.status !== 'new'
      || plan.total_reviews !== 0 || plan.total_correct !== 0 || plan.last_review_date !== null
      || plan.fsrs_last_review_at !== null || plan.fsrs_due_at !== null || plan.fsrs_plan_revision !== null
      || typeof plan.created_at !== 'string' || plan.created_at !== plan.updated_at) return false;
  const created = plan.created_at;
  return later.some(row => {
    const advanced = row.data;
    if (row.operation !== 'Update' || row.record_id !== first.record_id || !isJsonObject(advanced)
        || advanced.created_at !== created || advanced.exam_id !== plan.exam_id
        || advanced.status !== 'learning' || advanced.total_reviews !== 1 || advanced.total_correct !== 1
        || typeof advanced.updated_at !== 'string' || advanced.fsrs_plan_revision !== advanced.updated_at
        || compareTimestamps(advanced.updated_at, created) <= 0
        || !tableExists(db, 'review_plans')) return false;
    const local = getRecordData(db, 'review_plans', row.record_id, 'id');
    return isJsonObject(local) && local.updated_at === advanced.updated_at
      && recordsSemanticallyEqualForSync(local, advanced, 'review_plans');
  });
}

/** Replaying a complete batch after a reset can otherwise archive the
 * original question as a new conflict. Require the actual old purge, a
 * retake in a later publication from that writer and the current answer
 * and question already equal to that retake. Other edits stay visible. */
export function questionsBeforeReplayedReset(
  db: SqlExecutor, changes: readonly EngineChange[], resetPredecessors: ReadonlySet<EngineChange>,
) {
  const skipped = new Set<EngineChange>();
  if (!resetPredecessors.size) return skipped;
  const questions = new Map<string, EngineChange[]>();
  const plans = new Map<string, EngineChange[]>();
  const resets = new Map<string, string>();
  const answers = new Map<string, EngineChange>();
  const key = (row: EngineChange) => {
    if (!publication(row) || !isJsonObject(row.data) || row.data.id !== row.record_id || row.data.deleted_at != null
        || typeof row.data.question_id !== 'string' || typeof row.data.client_request_id !== 'string'
        || !row.data.client_request_id.trim()) return;
    return JSON.stringify([row.source_device_id, row.data.question_id, row.data.client_request_id]);
  };
  for (const row of changes) {
    if (row.table_name !== 'questions' && row.table_name !== 'review_plans' && row.table_name !== 'answer_submissions') continue;
    const scope = publication(row);
    if (!scope) continue;
    if (row.operation === 'Delete') {
      if (row.table_name === 'answer_submissions' && row.hard_delete) {
        const prior = resets.get(row.record_id);
        // Multiple independent purges do not identify a single reset.
        resets.set(row.record_id, prior == null || prior === scope ? scope : '');
      }
      continue;
    }
    if ((row.table_name === 'questions' || row.table_name === 'review_plans')
        && isJsonObject(row.data) && row.data.id === row.record_id && row.data.deleted_at == null) {
      const byQuestion = row.table_name === 'questions' ? questions : plans;
      const group = JSON.stringify([row.table_name === 'questions' ? row.record_id : row.data.question_id, scope]);
      const rows = byQuestion.get(group) ?? [];
      rows.push(row);
      byQuestion.set(group, rows);
    } else if (row.table_name === 'answer_submissions') {
      const request = key(row);
      if (request) answers.set(request, row);
    }
  }
  for (const prior of resetPredecessors) {
    const request = key(prior);
    const answer = request && answers.get(request);
    if (!answer || BigInt(prior.source_seq!) >= BigInt(answer.source_seq!)
        || !isJsonObject(answer.data) || typeof answer.data.question_id !== 'string') continue;
    const questionId = answer.data.question_id;
    const current = getRecordData(db, 'questions', questionId, 'id');
    const saved = getRecordData(db, 'answer_submissions', answer.record_id, 'id');
    if (!isJsonObject(current) || !isJsonObject(saved) || saved.deleted_at != null
        || !recordsSemanticallyEqualForSync(saved, answer.data, 'answer_submissions')) continue;
    const original = JSON.stringify([questionId, publication(prior)]);
    const retake = JSON.stringify([questionId, publication(answer)]);
    const next = questions.get(retake);
    if (!next?.some(q => isJsonObject(q.data) && typeof q.data.updated_at === 'string'
        && q.data.updated_at === current.updated_at && recordsSemanticallyEqualForSync(current, q.data, 'questions'))) continue;
    const reset = resets.get(prior.record_id);
    const cleared = reset ? questions.get(JSON.stringify([questionId, reset])) : undefined;
    // A second device can be the one that cleared the first submission.
    // Match its explicit purge and only its zeroed progress, never its edits.
    for (const q of [...(questions.get(original) ?? []), ...(cleared ?? [])]) {
      if (!isJsonObject(q.data) || typeof q.data.updated_at !== 'string' || typeof current.updated_at !== 'string'
          || compareTimestamps(q.data.updated_at, current.updated_at) >= 0) continue;
      if (publication(q) !== publication(prior) && (q.data.status !== 'new' || q.data.attempt_count !== 0
          || q.data.correct_count !== 0 || q.data.user_answer !== null || q.data.is_correct !== null
          || q.data.last_attempt_at !== null)) continue;
      const progress = { ...current };
      for (const field of ['last_attempt_at', 'status', 'user_answer', 'is_correct', 'correct_count', 'attempt_count']) {
        if (field in q.data) progress[field] = q.data[field]!;
      }
      if (recordsSemanticallyEqualForSync(progress, q.data, 'questions')) skipped.add(q);
    }
    for (const plan of plans.get(original) ?? []) {
      if (initialPlanBeforeRetake(db, plan, plans.get(retake) ?? [])) skipped.add(plan);
    }
  }
  return skipped;
}

/** A question has no request ID. Match the latest submission on both sides
 * before treating two last_attempt_at values as the same attempt. A fresh
 * device can receive both rows together, before it has either one locally. */
export function repeatedQuestionAttempts(db: SqlExecutor, changes: readonly EngineChange[], aliases: IdAliasMap) {
  const attempts = new Map<string, RepeatedAttempt>();
  if (!aliases.size) return attempts;
  const incoming = new Map<string, { row: Row; change: EngineChange }[]>();
  const duplicated = new Set<string>();
  for (const change of changes) {
    if (change.table_name !== 'answer_submissions' || change.operation === 'Delete' || !isJsonObject(change.data)) continue;
    const row = change.data;
    if (row.id !== change.record_id || typeof row.question_id !== 'string') continue;
    const rows = incoming.get(row.question_id) ?? [];
    rows.push({ row, change });
    incoming.set(row.question_id, rows);
    if (resolveAlias(aliases, 'answer_submissions', change.record_id) !== change.record_id) duplicated.add(row.question_id);
  }
  if (!duplicated.size || !tableInfo(db, 'answer_submissions').some(c => c.name === 'deleted_at')) return attempts;
  for (const question of duplicated) {
    const entries = incoming.get(question)!;
    const rows = entries.map(entry => entry.row);
    const local = db.all<{ id: string; submitted_at: string }>(
      'SELECT id,submitted_at FROM answer_submissions WHERE question_id=?1 AND deleted_at IS NULL', [question],
    );
    const ids = new Set(local.map(row => row.id));
    let latestId: string | undefined, latestAt = -Infinity;
    let comparable = true;
    for (const row of [...local, ...rows]) {
      if (typeof row.id !== 'string' || typeof row.submitted_at !== 'string' || ('deleted_at' in row && row.deleted_at != null)) {
        comparable = false;
        break;
      }
      const id = resolveAlias(aliases, 'answer_submissions', row.id);
      ids.add(id);
      const at = Date.parse(row.submitted_at);
      if (!Number.isFinite(at)) { comparable = false; break; }
      if (at > latestAt) { latestId = id; latestAt = at; }
    }
    if (!comparable || !latestId) continue;
    const canonical = getRecordData(db, 'answer_submissions', latestId, 'id') ?? rows.find(row => row.id === latestId);
    if (!isJsonObject(canonical) || typeof canonical.submitted_at !== 'string') continue;
    const repeated = rows.filter(row => typeof row.id === 'string' && row.id !== latestId
      && resolveAlias(aliases, 'answer_submissions', row.id) === latestId);
    if (!repeated.length) continue;
    let latest = canonical;
    let original: Row | undefined;
    if (!repeated.every(row => sameAttempt(canonical, row))) {
      const other = repeated[0]!;
      // INSERT and UPDATE can both contain the same final row when grading
      // finishes before the first upload. Only identical revisions may coalesce.
      if (repeated.some(row => !dbJsonEquals(row, other))) continue;
      if (isCorrectionOf(other, canonical)) { latest = other; original = canonical; }
      else if (isCorrectionOf(canonical, other)) original = other;
      else continue;
    }
    // Another distinct attempt between these two clocks makes the order ambiguous.
    const first = repeated.reduce((t, row) => Math.min(t, Date.parse(String(row.submitted_at))), Date.parse(canonical.submitted_at));
    if ([...local, ...rows].some(row => resolveAlias(aliases, 'answer_submissions', String(row.id)) !== latestId
      && Date.parse(String(row.submitted_at)) >= first)) continue;
    const submissions = new Map<string, Submitted>();
    if (!original && latest.updated_at == null) {
      for (const { row, change } of entries) {
        const source = publication(change);
        if (source && row.updated_at == null && typeof row.id === 'string'
            && resolveAlias(aliases, 'answer_submissions', row.id) === latestId && typeof row.submitted_at === 'string') {
          submissions.set(source, { at: row.submitted_at, canonical: row.id === latestId });
        }
      }
    }
    attempts.set(question, { latest, total: ids.size, original, submissions });
  }
  return attempts;
}

/** Practice can create a new plan after an error or advance a due plan
 * after a correct answer. Plans have no submission_id. Only reconcile the
 * clock of an otherwise identical transition in the verified retry's shard. */
function equivalentPlan(
  local: Row, remote: Row, original: EngineChange, replay: RepeatedAttempt, aliased: boolean,
  previous?: EngineChange,
) {
  const source = publication(original);
  const submitted = source && replay.submissions.get(source);
  let localSubmission = replay.latest.submitted_at;
  if (submitted && submitted.canonical) {
    // On a cold peer, device order picks the canonical answer ID, while
    // the earlier schedule can have just been applied from the other writer.
    const prior = previous && publication(previous);
    const first = prior && replay.submissions.get(prior);
    if (!first || first.canonical || !previous || !isJsonObject(previous.data)
        || previous.data.updated_at !== local.updated_at || !recordsSemanticallyEqualForSync(local, previous.data)) return false;
    localSubmission = first.at;
  }
  if (!submitted || typeof localSubmission !== 'string' || typeof local.updated_at !== 'string'
      || typeof remote.updated_at !== 'string' || Date.parse(local.updated_at) < Date.parse(localSubmission)
      || Date.parse(remote.updated_at) < Date.parse(submitted.at)) return false;
  if (replay.latest.is_correct === 0 && aliased && original.operation === 'Insert') {
    return local.status === 'new' && local.total_reviews === 0 && local.total_correct === 0 && local.last_review_date === null
      && local.fsrs_last_review_at === null && local.fsrs_due_at === null && local.fsrs_plan_revision === null
      && local.created_at === local.updated_at && remote.created_at === remote.updated_at
      && dbJsonEquals({ ...local, created_at: remote.created_at, updated_at: remote.updated_at }, remote);
  }
  if (replay.latest.is_correct !== 1 || aliased || original.operation !== 'Update' || local.status !== 'learning') return false;
  function delay(plan: Row, answerTime: string) {
    const { fsrs_last_review_at: last, fsrs_due_at: due, fsrs_plan_revision: revision } = plan;
    return typeof last === 'number' && typeof due === 'number' && Number.isSafeInteger(last) && Number.isSafeInteger(due)
      && typeof revision === 'string' && revision === plan.updated_at
      && last >= Date.parse(answerTime) && last <= Date.parse(revision) && due > last ? due - last : undefined;
  }
  const interval = delay(local, localSubmission);
  return interval !== undefined && interval === delay(remote, submitted.at) && dbJsonEquals({
    ...local, updated_at: remote.updated_at, fsrs_plan_revision: remote.updated_at,
    fsrs_last_review_at: remote.fsrs_last_review_at!, fsrs_due_at: remote.fsrs_due_at!,
  }, remote);
}

/** Keep the first occurrence of the same request. Any other field change
 * must still go through the regular conflict and deletion policies. */
export function repeatedAttemptClock(
  db: SqlExecutor, original: EngineChange, mapped: EngineChange, attempts: ReadonlyMap<string, RepeatedAttempt>,
  previousPlan?: EngineChange,
): 'local' | 'cloud' | undefined {
  const table = mapped.table_name;
  if (table !== 'questions' && table !== 'answer_submissions' && table !== 'mastery_events' && table !== 'review_plans') return;
  const remote = mapped.data;
  if (mapped.operation === 'Delete' || !isJsonObject(remote)) return;
  const replay = table === 'review_plans'
    ? (typeof remote.question_id === 'string' ? attempts.get(remote.question_id) : undefined)
    : attempts.get(mapped.record_id);
  const aliased = original.record_id !== mapped.record_id;
  if ((table === 'questions' || table === 'review_plans') && !replay) return;
  if (table === 'mastery_events' && (!mapped.record_id.startsWith('me_qbank_') || remote.source !== 'qbank')) return;
  const local = getRecordData(db, table, mapped.record_id, 'id');
  if (!isJsonObject(local)) return;
  if (table !== 'mastery_events' && (remote.deleted_at != null || local.deleted_at != null)) return;
  let clock: string;
  if (table === 'review_plans') {
    if (!replay || !equivalentPlan(local, remote, original, replay, aliased, previousPlan)) return;
    clock = 'updated_at';
  } else if (table === 'questions') {
    if (!replay || replay.latest.user_answer !== remote.user_answer || replay.total !== remote.attempt_count) return;
    if (replay.original && local.is_correct !== remote.is_correct) {
      const updated = local.is_correct === replay.latest.is_correct ? local : remote;
      const previous = updated === local ? remote : local;
      if (updated.is_correct !== replay.latest.is_correct || previous.is_correct !== replay.original.is_correct
          || typeof previous.correct_count !== 'number' || typeof updated.correct_count !== 'number'
          || updated.correct_count - Number(updated.is_correct) !== previous.correct_count - Number(previous.is_correct)
          || typeof previous.status !== 'string' || typeof previous.last_attempt_at !== 'string' || previous.is_correct === undefined
          || !recordsSemanticallyEqualForSync({
            ...updated, correct_count: previous.correct_count, is_correct: previous.is_correct, status: previous.status,
            last_attempt_at: previous.last_attempt_at,
          }, previous)) return;
      return updated === local ? 'local' : 'cloud';
    }
    if (replay.latest.is_correct !== remote.is_correct) return;
    clock = 'last_attempt_at';
  } else if (table === 'answer_submissions') {
    if (isCorrectionOf(local, remote)) return 'local';
    if (isCorrectionOf(remote, local)) return 'cloud';
    if (!aliased || !sameAttempt(local, remote)) return;
    clock = 'submitted_at';
  } else {
    if (local.source !== 'qbank' || remote.source !== 'qbank' || local.item_id !== remote.item_id
        || local.concept_key !== remote.concept_key || local.outcome !== remote.outcome) return;
    // Corrections append a new event. The previous signal is retired
    // permanently, even if another copy of the original request arrives later.
    if (local.deleted_at != null || remote.deleted_at != null) {
      const retired = local.deleted_at != null ? local : remote;
      const active = retired === local ? remote : local;
      if (active.deleted_at != null || typeof retired.deleted_at !== 'string' || retired.updated_at !== retired.deleted_at
          || typeof active.created_at !== 'string' || !recordsSemanticallyEqualForSync(
            { ...retired, deleted_at: null, created_at: active.created_at }, active)) return;
      return retired === local ? 'local' : 'cloud';
    }
    if (!aliased) return;
    clock = 'created_at';
  }
  const a = local[clock], b = remote[clock];
  if (typeof a !== 'string' || typeof b !== 'string' || a === b
      || !Number.isFinite(Date.parse(a)) || !Number.isFinite(Date.parse(b))
      || (table !== 'answer_submissions' && table !== 'review_plans'
        && !recordsSemanticallyEqualForSync({ ...local, [clock]: b }, remote))) return;
  const order = compareTimestamps(a, b);
  return order < 0 || (!order && a < b) ? 'local' : 'cloud';
}
