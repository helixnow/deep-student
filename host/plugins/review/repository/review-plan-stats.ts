import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { localDateKey } from '../src/local-date.ts';
import type { ReviewStats } from '../src/review-plan-types.ts';

// Match listDueReviews: stale FSRS revisions and day-based plans use the calendar date.
const timedStep = `p.fsrs_plan_revision = p.updated_at
  AND p.fsrs_phase IN ('learning', 'relearning') AND p.fsrs_due_at IS NOT NULL`;

/** Only the live due counts depend on question visibility. Retain the full plan history and schedule. */
export function withAvailableDueCounts(db: SqlExecutor, stats: ReviewStats): ReviewStats {
  if (stats.due_today === 0) return stats;
  const instant = new Date(stats.updated_at);
  const params = [localDateKey(instant), instant.getTime(), new Date(instant).setHours(0, 0, 0, 0)];
  if (stats.exam_id !== null) params.push(stats.exam_id);

  // Start with due plans. Rating requires the question to still belong to the
  // same exam, but legacy questions can be readable without an exam row.
  const counts = db.one<Pick<ReviewStats, 'due_today' | 'overdue_count'>>(`
    SELECT COUNT(*) AS due_today,
      COUNT(*) FILTER (WHERE CASE WHEN ${timedStep}
        THEN p.fsrs_due_at < ?3 ELSE p.next_review_date < ?1 END) AS overdue_count
    FROM review_plans p
    CROSS JOIN questions q ON q.id = p.question_id AND q.exam_id = p.exam_id
    LEFT JOIN exam_sheets e ON e.id = q.exam_id
    WHERE p.status != 'suspended' ${stats.exam_id === null ? '' : 'AND p.exam_id = ?4'}
      AND CASE WHEN ${timedStep} THEN p.fsrs_due_at <= ?2 ELSE p.next_review_date <= ?1 END
      AND q.deleted_at IS NULL AND e.deleted_at IS NULL`, params);
  return { ...stats, ...counts };
}
