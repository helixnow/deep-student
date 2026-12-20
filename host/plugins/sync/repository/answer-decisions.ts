import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { getRecordData, recordsSemanticallyEqualForSync } from './record-data.ts';
import { compareTimestamps } from '../src/lww.ts';
import { dbJsonEquals, isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { answered, sameQuestionBeyondProgress } from './question-answer-merge.ts';
import { sameQuestionSnapshot } from './question-replays.ts';
import type { RecordConflictRow } from './conflicts.ts';

type Data = Record<string, DbJson>;
interface Member {
  table: string;
  id: string;
  local: Data;
  cloud: Data;
  ids: [bigint, bigint];
}
export type AnswerDecision = readonly [Member, Member, Member];

function pair(rows: RecordConflictRow[] | undefined): Member | undefined {
  if (rows?.length !== 2) return;
  const a = rows.find(row => row.side === 'local'), b = rows.find(row => row.side === 'cloud');
  if (!a || !b || !Number.isSafeInteger(Number(a.id)) || !Number.isSafeInteger(Number(b.id))) return;
  try {
    const local = parseJsonLossless(a.data_json), cloud = parseJsonLossless(b.data_json);
    if (!isJsonObject(local) || !isJsonObject(cloud) || local.id !== a.record_id || cloud.id !== b.record_id
      || local.deleted_at != null || cloud.deleted_at != null) return;
    return { table: a.table_name, id: a.record_id, local, cloud, ids: [a.id, b.id] };
  } catch {
    // Preserve the separate raw conflict views for unreadable older snapshots.
    return;
  }
}

/** Join only when both grades refer to the same logical submission and
 * explain the entire difference in question progress and mastery outcome.
 * Ordinary concurrent practice and independent edits must stay separate. */
export function answerDecisions(rows: readonly RecordConflictRow[]): AnswerDecision[] {
  const questions = new Map<string, RecordConflictRow[]>(), submissions = new Map<string, RecordConflictRow[]>();
  const events = new Map<string, RecordConflictRow[]>();
  for (const row of rows) {
    const index = row.table_name === 'questions' ? questions : row.table_name === 'answer_submissions' ? submissions
      : row.table_name === 'mastery_events' ? events : undefined;
    if (!index) continue;
    const group = index.get(row.record_id) ?? [];
    group.push(row);
    index.set(row.record_id, group);
  }
  const choices = new Map<string, AnswerDecision | null>();
  for (const source of submissions.values()) {
    const sub = pair(source);
    if (!sub) continue;
    const q = sub.local.question_id;
    if (typeof q !== 'string' || q !== sub.cloud.question_id) continue;
    if (choices.has(q)) { choices.set(q, null); continue; }
    choices.set(q, null);
    const question = pair(questions.get(q)), event = pair(events.get('me_qbank_' + sub.id));
    if (!question || !event || typeof sub.local.client_request_id !== 'string' || !sub.local.client_request_id.trim()
        || sub.local.client_request_id !== sub.cloud.client_request_id
        || !sameQuestionSnapshot(sub.local.question_snapshot_json, sub.cloud.question_snapshot_json, q)
        || !dbJsonEquals(sub.local.material_snapshot_json, sub.cloud.material_snapshot_json)
        || !sameQuestionBeyondProgress(question.local, question.cloud)
        || event.local.concept_key !== event.cloud.concept_key) continue;
    const left = answered(question.local, q), right = answered(question.cloud, q);
    if (!left || !right || left.attempts !== right.attempts || left.verdict === right.verdict
        || left.correct - left.verdict !== right.correct - right.verdict) continue;
    const matches = (side: 'local' | 'cloud') => {
      const grade = question[side], attempt = sub[side], signal = event[side];
      return grade.user_answer === attempt.user_answer && grade.is_correct === attempt.is_correct
        && signal.source === 'qbank' && signal.item_id === q
        && signal.outcome === (grade.is_correct === 1 ? 'correct' : 'wrong');
    };
    if (matches('local') && matches('cloud')) choices.set(q, [question, sub, event]);
  }
  return [...choices.values()].filter((choice): choice is AnswerDecision => choice !== null);
}

export function hasPendingAnswerDeletion(tx: SqlExecutor, item: Member): boolean {
  return !!tx.pluck(`SELECT 1 FROM __change_log WHERE table_name=?1 AND record_id=?2
    AND operation='DELETE' AND sync_version=0 LIMIT 1`, [item.table, item.id]);
}

interface LaterActivity {
  mode: 'continued' | 'edited' | 'reset' | 'changed';
  baseline: string;
  question?: Data;
  cloudQuestion?: Data;
}

/** A learner can keep practising while the dialog is open. Compare against
 * the rows displayed on refresh; never restore an old counter over new work. */
export function laterActivity(db: SqlExecutor, choice: AnswerDecision): LaterActivity | undefined {
  const live = choice.map(item => getRecordData(db, item.table, item.id, 'id'));
  const same = (i: number, side: 'local' | 'cloud') => {
    const row = live[i], item = choice[i]!;
    return row != null && recordsSemanticallyEqualForSync(row, item[side], item.table)
      && recordsSemanticallyEqualForSync(item[side], row, item.table);
  };
  if (choice.every((_, i) => same(i, 'local')) || choice.every((_, i) => same(i, 'cloud'))) return;
  const baseline = stringifyJsonLossless(live);
  const [question, submission] = live;
  const result: LaterActivity = { mode: 'changed', baseline };
  if (!isJsonObject(question) || question.deleted_at != null) return result;
  result.question = question;
  const [original, attempt] = choice;
  const cloud = original.cloud;
  const attempts = question.attempt_count, correct = question.correct_count;
  if (typeof attempts !== 'number' || typeof correct !== 'number' || !same(2, 'local')) return result;
  const totals = db.one<{ total: number; correct: number }>(`SELECT COUNT(*) AS total,
      COALESCE(SUM(is_correct=1),0) AS correct FROM answer_submissions
      WHERE question_id=?1 AND deleted_at IS NULL`, [original.id]);
  if (attempts !== totals.total || correct !== totals.correct) return result;
  if (submission === null && attempts === 0 && question.status === 'new' && question.user_answer == null) {
    result.mode = 'reset';
    // A single disputed row cannot restore a longer history erased by reset.
    if (cloud.attempt_count !== 1) return result;
  } else if (same(1, 'local') && isJsonObject(submission) && typeof submission.is_correct === 'number'
      && typeof cloud.is_correct === 'number' && typeof original.local.attempt_count === 'number') {
    if (attempts > original.local.attempt_count) {
      const last = db.get<{ id: string; submitted_at: string; user_answer: string; is_correct: number | null }>(
        `SELECT id,submitted_at,user_answer,is_correct FROM answer_submissions WHERE question_id=?1
         AND deleted_at IS NULL ORDER BY submitted_at DESC,rowid DESC LIMIT 1`, [original.id]);
      if (!last || last.id === attempt.id || last.user_answer !== question.user_answer || last.is_correct !== question.is_correct
          || typeof attempt.cloud.submitted_at !== 'string' || compareTimestamps(last.submitted_at, attempt.cloud.submitted_at) <= 0) return result;
      // Same rule as applySubmissionVerdict for an older attempt. The newest
      // answer, status, timestamps and annotations still belong to the learner.
      result.mode = 'continued';
      result.cloudQuestion = { ...question, correct_count: correct + cloud.is_correct - submission.is_correct };
      return result;
    }
    if (attempts !== original.local.attempt_count || question.user_answer !== submission.user_answer
        || question.is_correct !== submission.is_correct || correct !== original.local.correct_count) return result;
    result.mode = 'edited';
  } else return result;
  result.cloudQuestion = { ...question, attempt_count: cloud.attempt_count!, correct_count: cloud.correct_count!,
    user_answer: cloud.user_answer!, is_correct: cloud.is_correct!, status: cloud.status!, last_attempt_at: cloud.last_attempt_at! };
  return result;
}

/** Expose one card and all six generation IDs. The marker is a display-only
 * projection, never persisted to the question or uploaded to another device. */
export function projectAnswerDecisions(db: SqlExecutor, rows: RecordConflictRow[]): RecordConflictRow[] {
  if (!rows.some(row => row.table_name === 'answer_submissions')) return rows;
  const hidden = new Set<bigint>(), markers = new Map<bigint, Data>();
  for (const choice of answerDecisions(rows)) {
    const [question, submission, event] = choice;
    const ids = [...submission.ids, ...event.ids];
    for (const id of ids) hidden.add(id);
    const later = laterActivity(db, choice);
    const shown = later?.mode === 'reset' || later?.mode === 'changed' ? later.question : undefined;
    markers.set(question.ids[0], { ...(shown ?? question.local), __sync_answer_decision: ids,
      ...(later && { __sync_answer_activity: { mode: later.mode, baseline: later.baseline,
        canUseCloud: !!later.cloudQuestion, attempts: later.question?.attempt_count ?? null } }) });
  }
  return rows.filter(row => !hidden.has(row.id)).map(row => {
    const marker = markers.get(row.id);
    return marker ? { ...row, data_json: stringifyJsonLossless(marker) } : row;
  });
}
