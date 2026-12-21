import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { ExamEvidence } from '../api.ts';
import { qbankConcept } from '../src/qbank-concept.ts';

type ExamRow = Pick<ExamEvidence, 'id' | 'createdAt' | 'itemId' | 'outcome' | 'submissionId'> & {
  storedKey: string; snapshot: string; material: string | null;
  answer: string; method: string; submittedAt: string;
};

/** Require the original question, submission, verdict and exam to agree.
 * A synced legacy event can keep its original bare key on disk. Reconstruct
 * its scoped key only from a complete snapshot, never from current tags.
 * No answer, question text or mutable exam title leaves this repository. */
function verifiedEvidence(row: ExamRow, examId: string): ExamEvidence | null {
  const { id, createdAt, itemId, submissionId, outcome, storedKey } = row;
  let snapshot;
  try { snapshot = JSON.parse(row.snapshot); } catch { return null; }
  if (snapshot?.id !== itemId || snapshot.exam_id !== examId || !Array.isArray(snapshot.tags)
    || !snapshot.tags.every((tag: unknown) => typeof tag === 'string')) return null;
  const version = snapshot.question_updated_at ?? snapshot.updated_at;
  if (typeof version !== 'string' || !version.trim()) return null;
  const { conceptKey, conceptLabel, subject, goalId, ambiguous } = qbankConcept(itemId, snapshot.tags, { examId });
  const legacy = snapshot.tags.find((tag: string) => tag.trim())?.trim() || 'item:' + itemId;
  if (ambiguous || (storedKey !== conceptKey && storedKey !== legacy)) return null;
  const revision = id === 'me_qbank_' + submissionId ? 0 : Number(id.slice(id.lastIndexOf('_r') + 2));
  if (!Number.isSafeInteger(revision) || revision > 4294967295) return null;
  const submissionVersion = sha256HexSync(JSON.stringify([
    submissionId, row.snapshot, row.material, row.answer, row.method, row.submittedAt, outcome,
  ]));
  return { id, createdAt, itemId, outcome, conceptKey, conceptLabel, subject, examId,
    goalId, submissionId, revision, questionVersion: version, submissionVersion };
}

/** Paginate after validation so damaged records cannot hide later evidence.
 * Fail closed on multiple simultaneous live verdicts or ambiguous chain IDs.
 * Use equality on literal IDs (no unescaped LIKE/GLOB over user values). */
export function examEvidence(db: SqlExecutor, examId: string, limit: number, offset: number,
  eventId?: string): ExamEvidence[] {
  if (!examId.trim() || !Number.isSafeInteger(offset) || offset < 0
      || !Number.isSafeInteger(limit) || limit <= 0) return [];
  const result: ExamEvidence[] = [];
  const size = Math.min(100, limit);
  const batch = eventId === undefined ? 100 : 1;
  for (let start = 0; ; start += batch) {
    const rows = db.all<ExamRow>(`
      WITH events AS (
        SELECT e.id, e.created_at AS createdAt, e.item_id AS itemId, e.outcome,
          e.concept_key AS storedKey, substr(e.id, 10) AS receipt,
          rtrim(substr(e.id, 10), '0123456789') AS stem
        FROM exam_sheets x JOIN questions q ON q.exam_id = x.id
        JOIN mastery_events e ON e.item_id = q.id AND e.source = 'qbank'
        WHERE x.id = ?1 AND x.deleted_at IS NULL AND q.deleted_at IS NULL
          AND e.deleted_at IS NULL AND substr(e.id, 1, 9) = 'me_qbank_'
          ${eventId === undefined ? '' : 'AND q.id = (SELECT item_id FROM mastery_events WHERE id = ?2)'}
      ), candidates AS (
        SELECT e.*, a.id AS submissionId, a.is_correct AS verdict,
          COUNT(*) OVER (PARTITION BY a.id) AS chainCount,
          COUNT(*) OVER (PARTITION BY e.id) AS bindingCount
        FROM events e JOIN answer_submissions a ON a.id IN (
          e.receipt, CASE WHEN substr(e.stem, -2) = '_r'
            AND substr(e.receipt, length(e.stem) + 1, 1) GLOB '[1-9]'
            THEN substr(e.stem, 1, length(e.stem) - 2) END
        ) AND a.question_id = e.itemId AND a.deleted_at IS NULL
      )
      SELECT c.*, a.question_snapshot_json AS snapshot, a.material_snapshot_json AS material,
        a.user_answer AS answer, a.grading_method AS method, a.submitted_at AS submittedAt
      FROM candidates c
      JOIN answer_submissions a ON a.id = c.submissionId
      WHERE c.chainCount = 1 AND c.bindingCount = 1 AND (?2 IS NULL OR c.id = ?2)
        AND ((c.verdict = 1 AND c.outcome = 'correct') OR (c.verdict = 0 AND c.outcome = 'wrong'))
      ORDER BY c.createdAt DESC, c.id DESC LIMIT ?3 OFFSET ?4`, [examId, eventId ?? null, batch, start]);
    for (const row of rows) {
      const evidence = verifiedEvidence(row, examId);
      if (evidence === null) continue;
      if (offset > 0) { offset--; continue; }
      result.push(evidence);
      if (result.length === size) return result;
    }
    if (rows.length < batch || eventId !== undefined) return result;
  }
}
