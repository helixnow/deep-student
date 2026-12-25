import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { sha256HexSync } from '../../../platform/crypto/sync.ts';

/** A replay needs its original result even when the submission has since been corrected. */
export interface AnswerReceipt {
  input_hash: string;
  submission_id: string | null;
  is_correct: number | null;
}

export function inputHash(fields: readonly unknown[]): string {
  return sha256HexSync(JSON.stringify(fields));
}

export function getReceipt(db: SqlExecutor, scope: string, request: string): AnswerReceipt | undefined {
  return db.get<AnswerReceipt>(`SELECT input_hash, submission_id, is_correct FROM qbank_answer_receipts
    WHERE scope_id=?1 AND request_id=?2`, [scope, request]);
}

export function saveReceipt(db: SqlExecutor, scope: string, request: string, hash: string,
  submissionId: string | null, correct: boolean | null): void {
  db.run(`INSERT INTO qbank_answer_receipts(scope_id,request_id,input_hash,submission_id,is_correct)
    VALUES (?1,?2,?3,?4,?5)`, [scope, request, hash, submissionId, correct]);
}

export function clearReceipts(db: SqlExecutor, scope: string): void {
  db.run('DELETE FROM qbank_answer_receipts WHERE scope_id=?1', [scope]);
}

export function clearExamReceipts(db: SqlExecutor, exam: string): void {
  db.run(`DELETE FROM qbank_answer_receipts WHERE scope_id IN
    (SELECT id FROM questions WHERE exam_id=?1 AND deleted_at IS NULL)`, [exam]);
}
