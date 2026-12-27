/** Durable practice drafts, papers and submitted attempts, mirroring qbank_practice.rs. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { orderedNowEpochNanos, parseRfc3339, toRfc3339 } from '../../../platform/time/index.ts';
import type {
  AnswerSubmission, GeneratedPaper, PaperConfig, PracticeAttempt, PracticeDraft, PracticeSummary, Question,
} from '../api.ts';
import { practiceSource } from '../src/question-source.ts';
import { generatedPaper, practiceAttempt, practiceDraft } from './practice-decode.ts';
import { fromStr, type Decoder } from './serde-decode.ts';

// Share the submission clock with the question repository. A claim also has to
// advance past the stored generation, which may come from another process.
export function attemptTimestamp(after?: string): string {
  const now = orderedNowEpochNanos();
  const previous = after === undefined ? undefined : parseRfc3339(after)?.epochNanos;
  return toRfc3339(previous !== undefined && previous >= now ? previous + 1n : now);
}

/** qbank_practice.rs:131 `decode` = `serde_json::from_str::<T>`. */
function json<T>(raw: string, decode: Decoder<T>): T {
  return fromStr(raw, decode);
}

export function loadDraft(db: SqlExecutor, id: string): PracticeDraft | null {
  const raw = db.pluck<string>('SELECT document_json FROM qbank_practice_drafts WHERE id = ?1', [id]);
  return raw === undefined ? null : json(raw, practiceDraft);
}

/** Check the stored selection in one query without reloading every question and its materials. */
export function removedDrillQuestions(db: SqlExecutor, draft: PracticeDraft): Set<string> {
  const ids = draft.questions.map(question => question.id);
  return new Set(db.all<{ id: string }>(
    `SELECT item.value AS id FROM json_each(?1) item LEFT JOIN questions q ON q.id = item.value
     WHERE q.id IS NULL OR q.deleted_at IS NOT NULL`, [JSON.stringify(ids)]).map(row => row.id));
}

export function findBlankDraft(db: SqlExecutor, scopeId: string, paperId: string | null, mode: string,
  questionIds: readonly string[], accepts?: (draft: PracticeDraft) => boolean): PracticeDraft | null {
  const rows = db.all<{ document_json: string }>(
    `SELECT document_json FROM qbank_practice_drafts
     WHERE scope_id = ?1 AND paper_id IS ?2 AND json_extract(document_json, '$.mode') = ?3
       AND COALESCE(json_extract(document_json, '$.duration_seconds'), 0) = 0
       AND json_extract(document_json, '$.deadline') IS NULL
       AND NOT EXISTS (SELECT 1 FROM json_each(document_json, '$.answers'))
       AND COALESCE(json_array_length(document_json, '$.marked_ids'), 0) = 0
       AND json_array_length(document_json, '$.questions') = ?4
     ORDER BY updated_at DESC, id DESC`, [scopeId, paperId, mode, questionIds.length]);
  for (const row of rows) {
    const draft = json(row.document_json, practiceDraft);
    if (draft.questions.every((question, index) => question.id === questionIds[index])
        && (!accepts || accepts(draft))) return draft;
  }
  return null;
}

export function loadAttempt(db: SqlExecutor, id: string, deviceId?: string): PracticeAttempt | null {
  const raw = db.pluck<string>(
    `SELECT document_json FROM qbank_practice_attempts WHERE id = ?1 AND deleted_at IS NULL
     AND (?2 IS NULL OR device_id = ?2)`, [id, deviceId ?? null]);
  return raw === undefined ? null : json(raw, practiceAttempt);
}

export function refreshStatus(attempt: PracticeAttempt): void {
  attempt.status = attempt.results.some(result => result.status === 'pending') ? 'grading'
    : attempt.results.some(result => result.status === 'failed' || result.status === 'needs_review') ? 'needs_review' : 'completed';
}

/** The answer command and the practice queue can grade the same submission.
 * Reflect its verdict and retire its job in the same write transaction. */
export function updatePracticeVerdict(db: SqlExecutor, question: Question, submission: AnswerSubmission,
  correct: boolean, ai?: { score: number | null; feedback: string; partial: boolean }): void {
  const clientId = db.pluck<string | null>(
    'SELECT client_request_id FROM answer_submissions WHERE id = ?1', [submission.id]);
  if (!clientId) return;
  const inline = clientId.startsWith('drill:');
  const suffix = ':' + submission.question_id;
  const id = inline ? clientId.split(':')[1]
    : clientId.startsWith('practice:') && clientId.endsWith(suffix)
      ? clientId.slice('practice:'.length, -suffix.length) : null;
  if (!id) return;
  const draft = inline ? loadDraft(db, id) : null;
  const attempt = draft ? null : loadAttempt(db, id);
  const paper = draft ?? attempt;
  if (!paper || (inline && paper.mode !== 'immediate')) return;
  const result = (draft?.immediate_results ?? attempt?.results)?.find(r => r.submission_id === submission.id);
  if (!result || result.question_id !== submission.question_id ||
      paper.answers[result.question_id] !== submission.user_answer ||
      !practiceSource(question, paper.questions.find(item => item.id === result.question_id))) return;
  result.is_correct = correct;
  result.status = ai?.partial ? 'partial' : correct ? 'correct' : 'incorrect';
  result.score = ai?.partial ? ai.score : ai?.score ?? (correct ? 100 : 0);
  result.feedback = ai?.feedback ?? result.feedback;
  result.error = null;
  if (draft) {
    // The next answer still owns the same revision. It reloads these verdicts
    // inside its write transaction and never sends a stale copy from the UI.
    updateDraft(db, draft, draft.revision);
  } else if (attempt) {
    finishJob(db, attempt.id, result.question_id, attemptTimestamp());
    refreshStatus(attempt);
    persistAttempt(db, attempt, attemptTimestamp());
  }
}

export function savePaper(db: SqlExecutor, paper: GeneratedPaper, deviceId: string): void {
  db.run(`INSERT INTO qbank_papers(id, exam_id, title, document_json, device_id, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
  [paper.id, paper.exam_id, paper.title, JSON.stringify(paper), deviceId, paper.created_at]);
}

export function loadPaper(db: SqlExecutor, id: string): GeneratedPaper | null {
  const raw = db.pluck<string>(
    'SELECT document_json FROM qbank_papers WHERE id = ?1 AND deleted_at IS NULL', [id]);
  return raw === undefined ? null : json(raw, generatedPaper);
}

export function listPapers(db: SqlExecutor, examId: string): GeneratedPaper[] {
  return db.all<{ document_json: string }>(
    `SELECT document_json FROM qbank_papers WHERE exam_id = ?1 AND deleted_at IS NULL
     ORDER BY created_at DESC`, [examId]).map(row => json(row.document_json, generatedPaper));
}

export function updatePaper(db: SqlExecutor, id: string, paper: GeneratedPaper,
  deleted: boolean, now: string): void {
  db.run(`UPDATE qbank_papers SET title = ?2, document_json = ?3, deleted_at = ?4,
      updated_at = ?5, local_version = local_version + 1 WHERE id = ?1`,
  [id, paper.title, JSON.stringify(paper), deleted ? now : null, now]);
}

/** qbank_executor.rs:4144 — rewrite the stored document only (updated_at untouched). */
export function rewritePaperDocument(db: SqlExecutor, paper: GeneratedPaper): void {
  db.run('UPDATE qbank_papers SET document_json=?2,local_version=local_version+1 WHERE id=?1',
    [paper.id, JSON.stringify(paper)]);
}

export function persistAttempt(db: SqlExecutor, attempt: PracticeAttempt, now: string): number {
  return db.run(`UPDATE qbank_practice_attempts SET document_json = ?2, updated_at = ?3,
      local_version = local_version + 1 WHERE id = ?1 AND deleted_at IS NULL`,
  [attempt.id, JSON.stringify(attempt), now]).changes;
}

export function insertDraft(db: SqlExecutor, draft: PracticeDraft): void {
  db.run(`INSERT INTO qbank_practice_drafts(id, scope_id, paper_id, document_json, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?5)`,
  [draft.id, draft.scope_id, draft.paper_id, JSON.stringify(draft), draft.created_at]);
}

export function updateDraft(db: SqlExecutor, draft: PracticeDraft, expectedRevision: number): number {
  return db.run(`UPDATE qbank_practice_drafts SET document_json = ?2, revision = ?3, updated_at = ?4
    WHERE id = ?1 AND revision = ?5`,
  [draft.id, JSON.stringify(draft), draft.revision, draft.updated_at, expectedRevision]).changes;
}

export function insertAttempt(db: SqlExecutor, attempt: PracticeAttempt, deviceId: string): void {
  db.run(`INSERT INTO qbank_practice_attempts(id, scope_id, paper_id, document_json, device_id, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
  [attempt.id, attempt.scope_id, attempt.paper_id, JSON.stringify(attempt), deviceId, attempt.submitted_at]);
}

export function insertJob(db: SqlExecutor, attemptId: string, questionId: string, updatedAt: string): void {
  db.run(`INSERT INTO qbank_practice_jobs(id, attempt_id, question_id, status, updated_at)
    VALUES (?1, ?2, ?3, 'queued', ?4)`,
  [`${attemptId}:${questionId}`, attemptId, questionId, updatedAt]);
}

export function queueJob(db: SqlExecutor, attemptId: string, questionId: string, updatedAt: string): void {
  db.run(`INSERT INTO qbank_practice_jobs(id, attempt_id, question_id, status, updated_at)
    VALUES (?1, ?2, ?3, 'queued', ?4)
    ON CONFLICT(attempt_id, question_id) DO UPDATE SET
      status = 'queued', error = NULL, updated_at = MAX(qbank_practice_jobs.updated_at, excluded.updated_at)`,
  [`${attemptId}:${questionId}`, attemptId, questionId, updatedAt]);
}

export function finishJob(db: SqlExecutor, attemptId: string, questionId: string, updatedAt: string): void {
  // Like failure and retry, completion must never rewind the last claim.
  db.run('UPDATE qbank_practice_jobs SET status = ?3, updated_at = MAX(updated_at, ?4) WHERE attempt_id = ?1 AND question_id = ?2',
    [attemptId, questionId, 'done', updatedAt]);
}

export function deleteDraft(db: SqlExecutor, id: string): void {
  db.run('DELETE FROM qbank_practice_drafts WHERE id = ?1', [id]);
}

export function deleteAttempt(db: SqlExecutor, id: string, now: string): void {
  db.run(`UPDATE qbank_practice_attempts SET deleted_at = ?2, updated_at = ?2,
      local_version = local_version + 1 WHERE id = ?1`, [id, now]);
}

/** qbank_executor.rs:4041-4049: raw `document_json` rows behind `qbank_list_papers` / `qbank_list_practices`. */
export function listPaperDocumentJson(db: SqlExecutor, examId: string): string[] {
  return db.all<{ document_json: string }>(
    'SELECT document_json FROM qbank_papers WHERE exam_id=?1 AND deleted_at IS NULL ORDER BY created_at DESC',
    [examId]).map(row => row.document_json);
}

export function listAttemptDocumentJson(db: SqlExecutor, scopeId: string): string[] {
  return db.all<{ document_json: string }>(
    'SELECT document_json FROM qbank_practice_attempts WHERE scope_id=?1 AND deleted_at IS NULL ORDER BY created_at DESC',
    [scopeId]).map(row => row.document_json);
}

export function listDraftDocuments(db: SqlExecutor, scopeId: string, offset: number): PracticeDraft[] {
  return db.all<{ document_json: string }>(
    `SELECT document_json FROM qbank_practice_drafts WHERE scope_id = ?1
     ORDER BY updated_at DESC, id DESC LIMIT 200 OFFSET ?2`, [scopeId, offset])
    .map(row => json(row.document_json, practiceDraft));
}

export function listAttemptDocuments(db: SqlExecutor, scopeId: string, offset: number): PracticeAttempt[] {
  return db.all<{ document_json: string }>(
    `SELECT document_json FROM qbank_practice_attempts WHERE scope_id = ?1 AND deleted_at IS NULL
     ORDER BY created_at DESC, id DESC LIMIT 200 OFFSET ?2`, [scopeId, offset])
    .map(row => json(row.document_json, practiceAttempt));
}

export function draftSummary(draft: PracticeDraft, updatedAt: string): PracticeSummary {
  return {
    id: draft.id, title: draft.title, mode: draft.mode, paper_id: draft.paper_id,
    question_count: draft.questions.length, answered_count: Object.keys(draft.answers).length,
    correct_count: 0, pending_count: 0, status: 'draft', updated_at: updatedAt,
  };
}

export function attemptSummary(attempt: PracticeAttempt, updatedAt: string): PracticeSummary {
  return {
    id: attempt.id, title: attempt.title, mode: attempt.mode, paper_id: attempt.paper_id,
    elapsed_seconds: attempt.elapsed_seconds,
    question_count: attempt.questions.length, answered_count: Object.keys(attempt.answers).length,
    correct_count: attempt.results.filter(result => result.is_correct === true).length,
    pending_count: attempt.results.filter(result => result.status === 'pending' ||
      result.status === 'failed' || result.status === 'needs_review').length,
    status: attempt.status, updated_at: updatedAt,
  };
}

/** qbank_practice.rs:601-662 returns the persisted updated_at, not the document copy. */
export function listPracticeSummaries(db: SqlExecutor, scopeId: string, submitted: boolean,
  offset: number): PracticeSummary[] {
  if (submitted) {
    return db.all<{ document_json: string; updated_at: string }>(
      `SELECT document_json, updated_at FROM qbank_practice_attempts
       WHERE scope_id = ?1 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 200 OFFSET ?2`,
      [scopeId, offset]).map(row => attemptSummary(json(row.document_json, practiceAttempt), row.updated_at));
  }
  return db.all<{ document_json: string; updated_at: string }>(
    `SELECT document_json, updated_at FROM qbank_practice_drafts
     WHERE scope_id = ?1 ORDER BY updated_at DESC, id DESC LIMIT 200 OFFSET ?2`,
    [scopeId, offset]).map(row => draftSummary(json(row.document_json, practiceDraft), row.updated_at));
}

export function draftDeadlineDocuments(db: SqlExecutor): PracticeDraft[] {
  return db.all<{ document_json: string }>(
    `SELECT document_json FROM qbank_practice_drafts
     WHERE json_extract(document_json, '$.deadline') IS NOT NULL`)
    .map(row => json(row.document_json, practiceDraft));
}

export interface GradingJob {
  id: string;
  attempt_id: string;
  question_id: string;
  updated_at: string;
}

/** Called under the same immediate transaction as selection and claim. */
export function recoverExpiredJobs(db: SqlExecutor, deviceId: string, cutoffMs: number): number | null {
  const running = db.all<GradingJob>(`SELECT j.id, j.attempt_id, j.question_id, j.updated_at
    FROM qbank_practice_jobs j JOIN qbank_practice_attempts a ON a.id = j.attempt_id
    WHERE j.status = 'running' AND a.deleted_at IS NULL AND a.device_id = ?1`, [deviceId]);
  let oldest: number | null = null;
  for (const job of running) {
    const stamp = Date.parse(job.updated_at);
    if (!Number.isFinite(stamp) || stamp <= cutoffMs) releaseClaim(db, job);
    else if (oldest === null || stamp < oldest) oldest = stamp;
  }
  return oldest;
}

export function nextQueuedJob(db: SqlExecutor, deviceId: string): GradingJob | null {
  return db.get<GradingJob>(
    `SELECT j.id, j.attempt_id, j.question_id, j.updated_at FROM qbank_practice_jobs j
     JOIN qbank_practice_attempts a ON a.id = j.attempt_id
     WHERE j.status = 'queued' AND a.deleted_at IS NULL AND a.device_id = ?1
     ORDER BY j.updated_at, j.id LIMIT 1`, [deviceId]) ?? null;
}

export function claimJob(db: SqlExecutor, job: GradingJob, stamp: string): boolean {
  return db.run(`UPDATE qbank_practice_jobs SET status = 'running', updated_at = ?3
    WHERE id = ?1 AND status = 'queued' AND updated_at = ?2`, [job.id, job.updated_at, stamp]).changes === 1;
}

export function renewClaim(db: SqlExecutor, job: GradingJob, stamp: string): boolean {
  return db.run(`UPDATE qbank_practice_jobs SET updated_at = ?3
    WHERE id = ?1 AND status = 'running' AND updated_at = ?2`, [job.id, job.updated_at, stamp]).changes === 1;
}

export function releaseClaim(db: SqlExecutor, job: GradingJob): boolean {
  return db.run(`UPDATE qbank_practice_jobs SET status = 'queued'
    WHERE id = ?1 AND status = 'running' AND updated_at = ?2`, [job.id, job.updated_at]).changes === 1;
}

export function markJobDone(db: SqlExecutor, jobId: string, now: string): void {
  db.run('UPDATE qbank_practice_jobs SET status = ?2, updated_at = MAX(updated_at, ?3) WHERE id = ?1', [jobId, 'done', now]);
}

export function markJobFailed(db: SqlExecutor, jobId: string, error: string, now: string): void {
  db.run('UPDATE qbank_practice_jobs SET status = ?2, error = ?3, updated_at = MAX(updated_at, ?4) WHERE id = ?1',
    [jobId, 'failed', error, now]);
}

export function paperConfigTitle(config: PaperConfig): string {
  return config.title;
}
