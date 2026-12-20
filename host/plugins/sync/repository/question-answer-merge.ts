import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { dbJsonEquals, isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { compareTimestamps, parseFlexibleTimestampMillis } from '../src/lww.ts';
import { tableInfo } from './sqlite-values.ts';

// Each device writes its own edited-at timestamp when it grades an answer.
// The write path issues a fresh timestamp after rechecking the current row.
const progressFields = new Set(['updated_at', 'attempt_count', 'correct_count', 'last_attempt_at', 'user_answer', 'is_correct', 'status']);

export function answered(row: DbJson, id: string) {
  if (!isJsonObject(row) || row.id !== id || row.deleted_at != null) return;
  const { attempt_count: attempts, correct_count: correct, last_attempt_at: time, user_answer: answer, is_correct: verdict } = row;
  if (typeof attempts !== 'number' || !Number.isSafeInteger(attempts) || attempts < 1
    || typeof correct !== 'number' || !Number.isSafeInteger(correct) || correct < 0 || correct > attempts
    || typeof time !== 'string' || parseFlexibleTimestampMillis(time) === null || typeof answer !== 'string'
    || (verdict !== 0 && verdict !== 1)) return;
  if (row.status !== answerStatus(verdict, correct)) return;
  return { row, attempts, correct, time, answer, verdict };
}

export function sameQuestionBeyondProgress(left: Record<string, DbJson>, right: Record<string, DbJson>): boolean {
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (!progressFields.has(key) && !dbJsonEquals(left[key], right[key])) return false;
  }
  return true;
}

// Same state transition as QuestionRepo.submitAnswer for graded submissions.
function answerStatus(verdict: number, correct: number) {
  return verdict === 0 ? 'review' : correct >= 2 ? 'mastered' : 'in_progress';
}

/** Offer an explicit recomputation from the active answer history. Never infer
 * a total by adding or taking the larger of two counters: the branches may
 * share earlier attempts, and a reset deliberately removes submissions. */
export function questionAnswerMerge(db: SqlExecutor, id: string, current: DbJson): string | undefined {
  const sides = db.all<{ side: string; data_json: string }>(
    "SELECT side,data_json FROM __sync_conflicts WHERE table_name='questions' AND record_id=?1 AND resolved_at IS NULL", [id],
  );
  const local = sides.find(row => row.side === 'local');
  const cloud = sides.find(row => row.side === 'cloud');
  if (sides.length !== 2 || !local || !cloud) return;
  let left, right;
  try {
    left = answered(parseJsonLossless(local.data_json), id);
    right = answered(parseJsonLossless(cloud.data_json), id);
  } catch {
    // A legacy snapshot that cannot be decoded must never be auto-combined.
    return;
  }
  if (!left || !right || (!dbJsonEquals(current, left.row) && !dbJsonEquals(current, right.row))) return;
  if (!sameQuestionBeyondProgress(left.row, right.row)) return;
  const order = compareTimestamps(left.time, right.time);
  if (!order) return;
  const latest = order > 0 ? left : right;
  const columns = new Set(tableInfo(db, 'answer_submissions').map(column => column.name));
  if (!['id', 'question_id', 'submitted_at', 'client_request_id', 'deleted_at', 'is_correct', 'user_answer'].every(k => columns.has(k))) return;
  const requests = new Set<string>();
  let correct = 0, leftAnswers = 0, rightAnswers = 0;
  let latestSubmission: number | undefined;
  let latestMatches = false;
  for (const row of db.iterate<{
    client_request_id: string | null; user_answer: string; is_correct: number | null; submitted_at: string; disputed: number;
  }>(`SELECT client_request_id,user_answer,is_correct,submitted_at,
           EXISTS(SELECT 1 FROM __sync_conflicts c WHERE c.table_name='answer_submissions'
             AND c.record_id=s.id AND c.resolved_at IS NULL) AS disputed
       FROM answer_submissions s WHERE question_id=?1 AND deleted_at IS NULL`, [id])) {
    if (typeof row.client_request_id !== 'string' || !row.client_request_id.trim() || requests.has(row.client_request_id) || row.disputed
      || typeof row.user_answer !== 'string' || typeof row.submitted_at !== 'string'
      || (row.is_correct !== 0 && row.is_correct !== 1)) return;
    const submitted = parseFlexibleTimestampMillis(row.submitted_at);
    if (submitted === null) return;
    // Old devices may write different UTC offsets. SQLite's text order can
    // put a previous attempt first. A tie with a different answer is ambiguous.
    const matches = row.user_answer === latest.answer && row.is_correct === latest.verdict;
    if (latestSubmission === undefined || submitted > latestSubmission) {
      latestSubmission = submitted;
      latestMatches = matches;
    } else if (submitted === latestSubmission) {
      latestMatches = latestMatches && matches;
    }
    requests.add(row.client_request_id);
    correct += row.is_correct;
    if (row.user_answer === left.answer && row.is_correct === left.verdict) leftAnswers++;
    if (row.user_answer === right.answer && row.is_correct === right.verdict) rightAnswers++;
  }
  const attempts = requests.size;
  if (!latestMatches || !leftAnswers || !rightAnswers || (left.answer === right.answer && left.verdict === right.verdict && leftAnswers < 2)) return;
  if (attempts <= Math.max(left.attempts, right.attempts) || attempts > left.attempts + right.attempts
    || correct < Math.max(left.correct, right.correct) || correct > left.correct + right.correct
    || attempts - correct < Math.max(left.attempts - left.correct, right.attempts - right.correct)
    || attempts - correct > left.attempts - left.correct + right.attempts - right.correct) return;
  return stringifyJsonLossless({
    ...latest.row, attempt_count: attempts, correct_count: correct, status: answerStatus(latest.verdict, correct),
  }, true);
}
