/** Read-only aggregate SQL for question_bank_service.rs statistics. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { DailySourceDistribution } from '../api.ts';

/** Count the final draw, including mixed fallback picks and repeat rounds. */
export function dailySources(db: SqlExecutor, ids: readonly string[]): DailySourceDistribution {
  return db.one<DailySourceDistribution>(`SELECT
      COUNT(*) FILTER (WHERE status = 'review') AS mistake_count,
      COUNT(*) FILTER (WHERE status IS NULL OR status NOT IN ('review', 'in_progress', 'mastered')) AS new_count,
      COUNT(*) FILTER (WHERE status IN ('in_progress', 'mastered')) AS review_count
    FROM questions WHERE id IN (SELECT value FROM json_each(?1))`, [JSON.stringify(ids)]);
}

export interface DailyActivityRow { date: string; count: number; correct_count: number }

const activityUnion = (condition: string, startIndex: number, endIndex: number,
  endOperator: '<=' | '<'): string => `
  SELECT date, COUNT(*) AS count, SUM(correct) AS correct_count FROM (
    SELECT DATE(s.submitted_at, 'localtime') AS date, s.question_id,
      MAX(CASE WHEN s.is_correct = 1 THEN 1 ELSE 0 END) AS correct
    FROM answer_submissions s
    INNER JOIN questions q ON q.id = s.question_id
    WHERE ${condition} AND s.deleted_at IS NULL
    GROUP BY DATE(s.submitted_at, 'localtime'), s.question_id
    UNION ALL
    SELECT DATE(q.last_attempt_at, 'localtime') AS date, q.id,
      CASE WHEN q.is_correct = 1 THEN 1 ELSE 0 END AS correct
    FROM questions q
    WHERE ${condition}
      AND q.last_attempt_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM answer_submissions s2 WHERE s2.question_id = q.id AND s2.deleted_at IS NULL)
  )
  WHERE date >= ?${startIndex} AND date ${endOperator} ?${endIndex}
  GROUP BY date ORDER BY date ASC`;

export function activityBetween(db: SqlExecutor, examId: string | null, start: string, end: string): DailyActivityRow[] {
  const condition = examId === null ? 'q.deleted_at IS NULL' : 'q.exam_id = ?1 AND q.deleted_at IS NULL';
  return examId === null
    ? db.all<DailyActivityRow>(activityUnion(condition, 1, 2, '<='), [start, end])
    : db.all<DailyActivityRow>(activityUnion(condition, 2, 3, '<='), [examId, start, end]);
}

export interface KnowledgeRow {
  tag: string; total: number; mastered: number; in_progress: number; review: number;
  new_count: number; total_attempts: number; total_correct: number;
}

/** One row per live question and distinct tag. Match mastery's Unicode
 * White_Space trimming and tolerate pre-validation imports with invalid tags. */
export function questionTagRowsSql(byExam: boolean): string {
  return `SELECT DISTINCT q.id, q.status, q.attempt_count, q.correct_count,
      trim(t.value, char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,
        8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)) AS tag
    FROM questions q, json_each(CASE WHEN json_valid(q.tags) THEN q.tags ELSE '[]' END) t
    WHERE q.deleted_at IS NULL ${byExam ? 'AND q.exam_id = ?1' : ''}
      AND typeof(t.key) = 'integer' AND t.type = 'text'`;
}

export function knowledgeRows(db: SqlExecutor, examId: string | null): KnowledgeRow[] {
  return db.all<KnowledgeRow>(`SELECT tag, COUNT(*) AS total,
      SUM(CASE WHEN status = 'mastered' THEN 1 ELSE 0 END) AS mastered,
      SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
      SUM(CASE WHEN status = 'review' THEN 1 ELSE 0 END) AS review,
      SUM(CASE WHEN status = 'new' THEN 1 ELSE 0 END) AS new_count,
      SUM(attempt_count) AS total_attempts,
      SUM(correct_count) AS total_correct
    FROM (${questionTagRowsSql(examId !== null)})
    WHERE tag <> '' AND tag NOT LIKE '错因:%'
      AND tag NOT IN ('概念不清', '计算失误', '审题遗漏', '公式记错')
    GROUP BY tag ORDER BY total DESC LIMIT 10`,
  examId === null ? [] : [examId]);
}

export interface TrendRow { date: string; attempt_count: number; correct_count: number }

export function trendBetween(db: SqlExecutor, examId: string | null, start: string, end: string): TrendRow[] {
  const condition = examId === null ? 'q.deleted_at IS NULL' : 'q.exam_id = ? AND q.deleted_at IS NULL';
  const params = examId === null ? [start, end] : [examId, start, end];
  return db.all<TrendRow>(`SELECT DATE(s.submitted_at, 'localtime') AS date,
      COUNT(*) AS attempt_count,
      SUM(CASE WHEN s.is_correct = 1 THEN 1 ELSE 0 END) AS correct_count
    FROM answer_submissions s
    INNER JOIN questions q ON s.question_id = q.id
    WHERE ${condition} AND s.deleted_at IS NULL AND s.submitted_at IS NOT NULL
      AND DATE(s.submitted_at, 'localtime') >= ? AND DATE(s.submitted_at, 'localtime') <= ?
    GROUP BY DATE(s.submitted_at, 'localtime') ORDER BY date ASC`, params);
}

export function streakDates(db: SqlExecutor, examId: string | null, today: string): string[] {
  const condition = examId === null ? 'q.deleted_at IS NULL' : 'q.exam_id = ?1 AND q.deleted_at IS NULL';
  const dateIndex = examId === null ? 1 : 2;
  return db.all<{ date: string }>(`SELECT DISTINCT date FROM (
      SELECT DATE(s.submitted_at, 'localtime') AS date
      FROM answer_submissions s
      INNER JOIN questions q ON q.id = s.question_id
      WHERE ${condition} AND s.deleted_at IS NULL
      UNION
      SELECT DATE(q.last_attempt_at, 'localtime') AS date
      FROM questions q
      WHERE ${condition} AND q.last_attempt_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM answer_submissions s2 WHERE s2.question_id = q.id AND s2.deleted_at IS NULL)
    )
    WHERE date IS NOT NULL AND date <= ?${dateIndex}
    ORDER BY date DESC LIMIT 3700`,
  examId === null ? [today] : [examId, today]).map(row => row.date);
}

export function checkInRows(db: SqlExecutor, examId: string | null, start: string, endExclusive: string): DailyActivityRow[] {
  const condition = examId === null ? 'q.deleted_at IS NULL' : 'q.exam_id = ?1 AND q.deleted_at IS NULL';
  return examId === null
    ? db.all<DailyActivityRow>(activityUnion(condition, 1, 2, '<'), [start, endExclusive])
    : db.all<DailyActivityRow>(activityUnion(condition, 2, 3, '<'), [examId, start, endExclusive]);
}

export function focusSecondsByLocalDate(db: SqlExecutor, start: string, endExclusive: string,
  log?: import('../src/ports.ts').QbankLogger): Map<string, number> {
  let rows: { date: string; seconds: number }[];
  try {
    rows = db.all<{ date: string; seconds: number }>(`SELECT DATE(created_at, 'localtime') AS date,
        SUM(actual_duration) AS seconds
      FROM pomodoro_records
      WHERE type = 'work' AND status IN ('completed', 'interrupted')
        AND DATE(created_at, 'localtime') >= ?1 AND DATE(created_at, 'localtime') < ?2
        AND deleted_at IS NULL
      GROUP BY DATE(created_at, 'localtime')`, [start, endExclusive]);
  } catch (error) {
    // question_bank_service.rs:3054：番茄专注读取失败不影响打卡日历
    log?.warn(`[QuestionBankService] pomodoro focus lookup failed: ${error instanceof Error ? error.message : String(error)}`);
    return new Map();
  }
  return new Map(rows.map(row => [row.date, Math.max(0, row.seconds)]));
}
