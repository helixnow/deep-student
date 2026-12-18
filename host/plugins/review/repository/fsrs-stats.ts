/** FSRS 复习记录、统计与记忆曲线读取。 */
import type { Row, SqlExecutor } from '../../../platform/storage/api.ts';
import { appError, errorText } from '../src/errors.ts';
import {
  decodeStateBeforeSnapshot, validateSnapshotFor,
  type FsrsDueCard, type FsrsMemoryCard, type FsrsUndoableReview,
} from '../src/fsrs-types.ts';
import { parseJsonArray, parseJsonObject } from './fsrs-json.ts';
import { logicalDayBoundsMs } from '../src/fsrs-scheduler.ts';

const TRUNCATE_U32 = 4_294_967_295;

export function reviewLogRecency(trialV7: boolean, table: 'l' | 'latest' = 'l'): string {
  return `${table}.review_ms DESC, ${table}.created_at DESC, ${table}.${trialV7 ? 'rowid' : 'id'} DESC`;
}

export function findLastUndoableReview(
  db: SqlExecutor, fromMs: number, throughMs: number, trialV7: boolean,
): FsrsUndoableReview | null {
  try {
    // Start with the short undo window. Otherwise SQLite can scan all live logs
    // or start with every card state via the last_review_ms equality below.
    const rows = db.iterate<FsrsUndoableReview & { snapshotJson: string }>(`SELECT
      l.id AS reviewLogId, s.id AS cardStateId, s.anki_card_id AS ankiCardId,
      l.rating, l.review_ms AS reviewedAtMs, l.state_before_json AS snapshotJson
      FROM fsrs_review_logs l INDEXED BY idx_fsrs_logs_review_ms
      CROSS JOIN fsrs_card_states s ON s.id = l.card_state_id AND s.anki_card_id = l.anki_card_id
      INNER JOIN anki_cards a ON a.id = s.anki_card_id
      INNER JOIN document_tasks dt ON dt.id = a.task_id
      WHERE l.deleted_at IS NULL AND l.review_ms BETWEEN ?1 AND ?2
        AND s.deleted_at IS NULL AND a.deleted_at IS NULL AND dt.deleted_at IS NULL
        AND s.suspended = 0 AND COALESCE(a.is_error_card, 0) = 0
        AND l.review_ms = s.last_review_ms AND l.updated_at = s.updated_at
        AND l.state_before_json IS NOT NULL
        AND l.id = (
          SELECT latest.id FROM fsrs_review_logs latest
          WHERE latest.card_state_id = s.id AND latest.deleted_at IS NULL
          ORDER BY ${reviewLogRecency(trialV7, 'latest')} LIMIT 1
        )
      ORDER BY ${reviewLogRecency(trialV7)}`, [fromMs, throughMs]);
    for (const { snapshotJson, ...review } of rows) {
      const snapshot = decodeStateBeforeSnapshot(snapshotJson);
      if (snapshot !== null && validateSnapshotFor(snapshot, { id: review.cardStateId, ankiCardId: review.ankiCardId })) {
        return review;
      }
    }
    return null;
  } catch (e) { throw appError('Database', errorText(e)); }
}

export interface FsrsStatsCounts {
  total: number; newCount: number; learning: number; review: number; relearning: number;
  suspended: number; buried: number; leech: number; learningDue: number; reviewDue: number; newDue: number;
}
export function statsCounts(
  db: SqlExecutor,
  nowMs: number,
  nextDayStart: number,
  learnAheadHorizonMs: number = nowMs,
): FsrsStatsCounts {
  const learningHorizon = Math.max(nowMs, learnAheadHorizonMs);
  try {
    const row = db.one<FsrsStatsCounts>(`SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN s.state = 0 AND s.suspended = 0 THEN 1 ELSE 0 END), 0) AS newCount,
      COALESCE(SUM(CASE WHEN s.state = 1 AND s.suspended = 0 THEN 1 ELSE 0 END), 0) AS learning,
      COALESCE(SUM(CASE WHEN s.state = 2 AND s.suspended = 0 THEN 1 ELSE 0 END), 0) AS review,
      COALESCE(SUM(CASE WHEN s.state = 3 AND s.suspended = 0 THEN 1 ELSE 0 END), 0) AS relearning,
      COALESCE(SUM(CASE WHEN s.suspended = 1 THEN 1 ELSE 0 END), 0) AS suspended,
      COALESCE(SUM(CASE WHEN s.suspended = 0 AND COALESCE(s.buried_until_ms, 0) > ?1 THEN 1 ELSE 0 END), 0) AS buried,
      COALESCE(SUM(CASE WHEN COALESCE(s.leech, 0) = 1 THEN 1 ELSE 0 END), 0) AS leech,
      COALESCE(SUM(CASE WHEN s.suspended = 0 AND (s.buried_until_ms IS NULL OR s.buried_until_ms <= ?1)
        AND s.state IN (1, 3) AND s.due_ms <= ?3 THEN 1 ELSE 0 END), 0) AS learningDue,
      COALESCE(SUM(CASE WHEN s.suspended = 0 AND (s.buried_until_ms IS NULL OR s.buried_until_ms <= ?1)
        AND s.state = 2 AND s.due_ms < ?2 THEN 1 ELSE 0 END), 0) AS reviewDue,
      COALESCE(SUM(CASE WHEN s.suspended = 0 AND (s.buried_until_ms IS NULL OR s.buried_until_ms <= ?1)
        AND s.state = 0 AND s.due_ms <= ?1 THEN 1 ELSE 0 END), 0) AS newDue
      FROM fsrs_card_states s
      INNER JOIN anki_cards a ON a.id = s.anki_card_id
      INNER JOIN document_tasks dt ON dt.id = a.task_id
      WHERE s.deleted_at IS NULL AND a.deleted_at IS NULL AND dt.deleted_at IS NULL
        AND COALESCE(a.is_error_card, 0) = 0`, [nowMs, nextDayStart, learningHorizon]);
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)])) as unknown as FsrsStatsCounts;
  } catch (e) { throw appError('Database', errorText(e)); }
}

/**
 * Fetches intraday learning / relearning cards whose due time falls inside the
 * scheduler's `learnAheadMinutes` window (`nowMs < due_ms <= learnAheadHorizonMs`).
 */
export function dueLearningAhead(
  db: SqlExecutor,
  nowMs: number,
  learnAheadHorizonMs: number,
  limit: number,
): FsrsDueCard[] {
  if (limit <= 0 || learnAheadHorizonMs <= nowMs) return [];
  try {
    return db.all<Row>(`SELECT
      s.id AS id, s.anki_card_id AS ankiCardId, s.deck_id AS deckId,
      s.state AS state, s.stability AS stability, s.difficulty AS difficulty,
      s.elapsed_days AS elapsedDays, s.scheduled_days AS scheduledDays,
      s.reps AS reps, s.lapses AS lapses, s.due_ms AS dueMs, s.last_review_ms AS lastReviewMs,
      s.suspended AS suspended, s.fsrs_params_version AS fsrsParamsVersion,
      s.desired_retention AS desiredRetention, s.created_at AS createdAt, s.updated_at AS updatedAt,
      COALESCE(s.leech, 0) AS leech, s.buried_until_ms AS buriedUntilMs,
      COALESCE(s.learning_step, 0) AS learningStep,
      COALESCE(a.front, '') AS front, COALESCE(a.back, '') AS back, COALESCE(a.tags_json, '[]') AS tagsJson,
      a.text AS text, a.template_id AS templateId, COALESCE(a.extra_fields_json, '{}') AS extraFieldsJson,
      COALESCE(a.images_json, '[]') AS imagesJson, COALESCE(a.is_error_card, 0) AS isErrorCard, a.error_content AS errorContent
      FROM fsrs_card_states s INDEXED BY idx_fsrs_due
      INNER JOIN anki_cards a ON a.id = s.anki_card_id
      INNER JOIN document_tasks dt ON dt.id = a.task_id
      WHERE s.deleted_at IS NULL AND a.deleted_at IS NULL AND dt.deleted_at IS NULL
        AND COALESCE(a.is_error_card, 0) = 0 AND s.suspended = 0
        AND (s.buried_until_ms IS NULL OR s.buried_until_ms <= ?1)
        AND s.state IN (1, 3) AND s.due_ms > ?1 AND s.due_ms <= ?2
      ORDER BY s.due_ms ASC LIMIT ?3`, [nowMs, learnAheadHorizonMs, limit]).map((row): FsrsDueCard => {
      const card: FsrsDueCard = {
        id: String(row.id),
        ankiCardId: String(row.ankiCardId),
        deckId: row.deckId === null || row.deckId === undefined ? null : String(row.deckId),
        state: Number(row.state),
        stability: row.stability === null || row.stability === undefined ? null : Number(row.stability),
        difficulty: row.difficulty === null || row.difficulty === undefined ? null : Number(row.difficulty),
        elapsedDays: Number(row.elapsedDays),
        scheduledDays: Number(row.scheduledDays),
        reps: Number(row.reps),
        lapses: Number(row.lapses),
        dueMs: Number(row.dueMs),
        lastReviewMs: row.lastReviewMs === null || row.lastReviewMs === undefined ? null : Number(row.lastReviewMs),
        suspended: Number(row.suspended) !== 0,
        fsrsParamsVersion: String(row.fsrsParamsVersion),
        desiredRetention: row.desiredRetention === null || row.desiredRetention === undefined ? null : Number(row.desiredRetention),
        createdAt: String(row.createdAt),
        updatedAt: String(row.updatedAt),
        leech: Number(row.leech) !== 0,
        buriedUntilMs: row.buriedUntilMs === null || row.buriedUntilMs === undefined ? null : Number(row.buriedUntilMs),
        learningStep: Math.min(TRUNCATE_U32, Math.max(0, Math.trunc(Number(row.learningStep)))),
        front: row.front === null ? '' : String(row.front),
        back: row.back === null ? '' : String(row.back),
        tags: parseJsonArray(row.tagsJson === null ? null : String(row.tagsJson)),
        extraFields: parseJsonObject(row.extraFieldsJson === null ? null : String(row.extraFieldsJson)),
        images: parseJsonArray(row.imagesJson === null ? null : String(row.imagesJson)),
        isErrorCard: Number(row.isErrorCard) !== 0,
      };
      if (row.text !== null) card.text = String(row.text);
      if (row.templateId !== null) card.templateId = String(row.templateId);
      if (row.errorContent !== null) card.errorContent = String(row.errorContent);
      return card;
    });
  } catch (e) { throw appError('Database', `查询提前学习卡片失败: ${errorText(e)}`); }
}

export function reviewsTodayCount(db: SqlExecutor, dayStart: number, nextDayStart: number): number {
  try {
    return Number(db.pluck<number>(`SELECT COUNT(*) FROM fsrs_review_logs l INDEXED BY idx_fsrs_logs_review_ms
      INNER JOIN fsrs_card_states s ON s.id = l.card_state_id
      INNER JOIN anki_cards a ON a.id = l.anki_card_id
      INNER JOIN document_tasks dt ON dt.id = a.task_id
      WHERE l.deleted_at IS NULL AND s.deleted_at IS NULL AND a.deleted_at IS NULL AND dt.deleted_at IS NULL
        AND COALESCE(a.is_error_card, 0) = 0 AND l.review_ms >= ?1 AND l.review_ms < ?2`, [dayStart, nextDayStart]) ?? 0);
  } catch (e) { throw appError('Database', errorText(e)); }
}

/**
 * 今日页只显示连续学习天数。按日期索引找每个学习日的第一条有效记录，
 * 遇到空日即停止。今天尚未学习时从昨天起算，与年度活动图的 366 天窗口一致。
 */
export function currentReviewStreak(
  db: SqlExecutor, dayStart: number, rolloverHour: number, activeToday: boolean,
): number {
  let days = activeToday ? 1 : 0;
  let end = dayStart;
  try {
    for (let offset = 1; offset < 366; offset += 1) {
      // Local days can be 23 or 25 hours long.
      const [start] = logicalDayBoundsMs(end - 1, rolloverHour);
      const hit = db.pluck<number>(`SELECT 1 FROM fsrs_review_logs l INDEXED BY idx_fsrs_logs_review_ms
        INNER JOIN fsrs_card_states s ON s.id = l.card_state_id
        INNER JOIN anki_cards a ON a.id = l.anki_card_id
        INNER JOIN document_tasks dt ON dt.id = a.task_id
        WHERE l.deleted_at IS NULL AND s.deleted_at IS NULL AND a.deleted_at IS NULL AND dt.deleted_at IS NULL
          AND COALESCE(a.is_error_card, 0) = 0 AND l.review_ms >= ?1 AND l.review_ms < ?2
          AND l.rating BETWEEN 1 AND 4 LIMIT 1`, [start, end]);
      if (!hit) break;
      days += 1;
      end = start;
    }
    return days;
  } catch (e) { throw appError('Database', `查询连续学习天数失败: ${errorText(e)}`); }
}

export interface ReviewLogStatRow {
  reviewMs: number; rating: number; stateBefore: number | null; stabilityBefore: number | null;
  cardStateId: string; durationMs: number | null; scheduledDaysBefore: number | null;
}
export function* reviewLogsForStats(db: SqlExecutor, windowStart: number, trialV7 = false): IterableIterator<ReviewLogStatRow> {
  try {
    // APKG logs are inserted together by card. Use the date index for the range,
    // then read the matching rows in storage order before sorting for retention.
    // A date-ordered table lookup per log repeatedly evicts the same OPFS pages.
    const rows = db.iterate<ReviewLogStatRow>(`SELECT l.review_ms AS reviewMs, l.rating AS rating,
      l.state_before AS stateBefore, l.stability_before AS stabilityBefore,
      l.card_state_id AS cardStateId, l.duration_ms AS durationMs,
      ${trialV7 ? "json_extract(l.state_before_json, '$.scheduledDays')" : 'NULL'} AS scheduledDaysBefore
      FROM fsrs_review_logs l NOT INDEXED
      INNER JOIN fsrs_card_states s ON s.id = l.card_state_id
      INNER JOIN anki_cards a ON a.id = l.anki_card_id
      INNER JOIN document_tasks dt ON dt.id = a.task_id
      WHERE l.rowid IN (
        SELECT rowid FROM fsrs_review_logs INDEXED BY idx_fsrs_logs_review_ms
        WHERE deleted_at IS NULL AND review_ms >= ?1
      ) AND s.deleted_at IS NULL AND a.deleted_at IS NULL AND dt.deleted_at IS NULL
        AND COALESCE(a.is_error_card, 0) = 0
      ORDER BY l.review_ms ASC, l.rowid ASC`, [windowStart]);
    for (const row of rows) yield {
      reviewMs: Number(row.reviewMs), rating: Number(row.rating),
      stateBefore: row.stateBefore === null ? null : Number(row.stateBefore),
      stabilityBefore: row.stabilityBefore === null ? null : Number(row.stabilityBefore),
      cardStateId: String(row.cardStateId),
      durationMs: row.durationMs === null ? null : Number(row.durationMs),
      scheduledDaysBefore: row.scheduledDaysBefore,
    };
  } catch (e) { throw appError('Database', `查询复习日志统计失败: ${errorText(e)}`); }
}

export function stateBreakdown(db: SqlExecutor, nowMs: number): { total: number; newCount: number; learning: number; review: number; relearning: number; suspended: number; buried: number; leech: number } {
  try {
    const row = db.one<Record<string, number>>(`SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN s.state = 0 AND s.suspended = 0 THEN 1 ELSE 0 END), 0) AS newCount,
      COALESCE(SUM(CASE WHEN s.state = 1 AND s.suspended = 0 THEN 1 ELSE 0 END), 0) AS learning,
      COALESCE(SUM(CASE WHEN s.state = 2 AND s.suspended = 0 THEN 1 ELSE 0 END), 0) AS review,
      COALESCE(SUM(CASE WHEN s.state = 3 AND s.suspended = 0 THEN 1 ELSE 0 END), 0) AS relearning,
      COALESCE(SUM(CASE WHEN s.suspended = 1 THEN 1 ELSE 0 END), 0) AS suspended,
      COALESCE(SUM(CASE WHEN s.suspended = 0 AND COALESCE(s.buried_until_ms, 0) > ?1 THEN 1 ELSE 0 END), 0) AS buried,
      COALESCE(SUM(CASE WHEN COALESCE(s.leech, 0) = 1 THEN 1 ELSE 0 END), 0) AS leech
      FROM fsrs_card_states s
      INNER JOIN anki_cards a ON a.id = s.anki_card_id
      INNER JOIN document_tasks dt ON dt.id = a.task_id
      WHERE s.deleted_at IS NULL AND a.deleted_at IS NULL AND dt.deleted_at IS NULL
        AND COALESCE(a.is_error_card, 0) = 0`, [nowMs]);
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)])) as unknown as ReturnType<typeof stateBreakdown>;
  } catch (e) { throw appError('Database', `查询状态构成失败: ${errorText(e)}`); }
}

export function* forecastDueRows(db: SqlExecutor, horizonMs: number): IterableIterator<number> {
  try {
    const rows = db.iterate<{ dueMs: number }>(`SELECT s.due_ms AS dueMs FROM fsrs_card_states s
      INNER JOIN anki_cards a ON a.id = s.anki_card_id
      INNER JOIN document_tasks dt ON dt.id = a.task_id
      WHERE s.deleted_at IS NULL AND a.deleted_at IS NULL AND dt.deleted_at IS NULL
        AND COALESCE(a.is_error_card, 0) = 0 AND s.suspended = 0 AND s.state IN (1, 2, 3) AND s.due_ms < ?1`, [horizonMs]);
    for (const row of rows) yield Number(row.dueMs);
  } catch (e) { throw appError('Database', `查询到期预测失败: ${errorText(e)}`); }
}

const FAST_MEMORY = `(SELECT m.stability_fast FROM fsrs_review_logs l
  LEFT JOIN fsrs7_log_memory m ON m.log_id = l.id
  WHERE l.card_state_id = s.id AND l.deleted_at IS NULL AND l.review_ms = s.last_review_ms
  ORDER BY l.rowid DESC LIMIT 1)`;

export function currentFastStability(db: SqlExecutor, id: string): number | null {
  return db.pluck<number | null>(`SELECT ${FAST_MEMORY} FROM fsrs_card_states s WHERE s.id = ?1`, [id]) ?? null;
}

interface MemorizedRow {
  deckId: string | null; stability: number; difficulty: number | null; lastReviewMs: number; stabilityFast: number | null;
}

export function* memorizedRows(db: SqlExecutor, trialV7 = false): IterableIterator<MemorizedRow> {
  try {
    const rows = db.iterate<MemorizedRow>(
      `SELECT s.deck_id AS deckId, s.stability AS stability, s.difficulty AS difficulty, s.last_review_ms AS lastReviewMs,
       ${trialV7 ? FAST_MEMORY : 'NULL'} AS stabilityFast
       FROM fsrs_card_states s
       INNER JOIN anki_cards a ON a.id = s.anki_card_id
       INNER JOIN document_tasks dt ON dt.id = a.task_id
       WHERE s.deleted_at IS NULL AND a.deleted_at IS NULL AND dt.deleted_at IS NULL
         AND COALESCE(a.is_error_card, 0) = 0 AND ${MEMORIZED_CONDITION}`);
    for (const row of rows) yield {
      deckId: row.deckId, stability: Number(row.stability),
      difficulty: row.difficulty === null ? null : Number(row.difficulty),
      lastReviewMs: Number(row.lastReviewMs), stabilityFast: row.stabilityFast,
    };
  } catch (e) { throw appError('Database', `查询记忆分布失败: ${errorText(e)}`); }
}

const MEMORIZED_CONDITION = `s.suspended = 0 AND s.state != 0 AND s.stability > 0 AND s.last_review_ms IS NOT NULL`;

const memoryCardSelect = (trialV7: boolean) => `SELECT s.id AS cardStateId, s.anki_card_id AS ankiCardId, s.deck_id AS deckId,
  COALESCE(a.front, '') AS front, a.text AS text, COALESCE(a.extra_fields_json, '{}') AS extraFieldsJson,
  s.state AS state, s.stability AS stability, s.difficulty AS difficulty,
  s.last_review_ms AS lastReviewMs, s.due_ms AS dueMs, s.reps AS reps, s.lapses AS lapses,
  (SELECT l.rating FROM fsrs_review_logs l WHERE l.card_state_id = s.id AND l.deleted_at IS NULL
    ORDER BY l.review_ms DESC, l.created_at DESC, ${trialV7 ? 'l.rowid' : 'l.id'} DESC LIMIT 1) AS lastRating
  FROM fsrs_card_states s
  INNER JOIN anki_cards a ON a.id = s.anki_card_id
  INNER JOIN document_tasks dt ON dt.id = a.task_id
  WHERE s.deleted_at IS NULL AND a.deleted_at IS NULL AND dt.deleted_at IS NULL
    AND COALESCE(a.is_error_card, 0) = 0`;

function mapMemoryCard(row: Row): FsrsMemoryCard {
  const rating = row.lastRating === null || row.lastRating === undefined ? null : Number(row.lastRating);
  return {
    cardStateId: String(row.cardStateId), ankiCardId: String(row.ankiCardId),
    deckId: row.deckId === null ? null : String(row.deckId),
    front: row.front === null ? '' : String(row.front),
    ...(row.text === null || row.text === undefined ? {} : { text: String(row.text) }),
    extraFields: parseJsonObject(row.extraFieldsJson === null ? null : String(row.extraFieldsJson)),
    state: Number(row.state),
    stability: row.stability === null ? null : Number(row.stability),
    difficulty: row.difficulty === null ? null : Number(row.difficulty),
    lastReviewMs: row.lastReviewMs === null ? null : Number(row.lastReviewMs),
    dueMs: Number(row.dueMs), reps: Number(row.reps), lapses: Number(row.lapses),
    lastRating: rating !== null && rating >= 1 && rating <= 4 ? rating : null,
  };
}

export function memoryRecent(db: SqlExecutor, limit: number, trialV7 = false): FsrsMemoryCard[] {
  try {
    return db.all<Row>(`${memoryCardSelect(trialV7)} AND ${MEMORIZED_CONDITION}
      ORDER BY s.last_review_ms DESC, s.id ASC LIMIT ?1`, [limit]).map(mapMemoryCard);
  } catch (e) { throw appError('Database', `查询记忆曲线失败: ${errorText(e)}`); }
}

export function memoryCard(db: SqlExecutor, stateId: string, trialV7 = false): FsrsMemoryCard | null {
  try {
    const row = db.get<Row>(`${memoryCardSelect(trialV7)} AND s.id = ?1`, [stateId]);
    return row ? mapMemoryCard(row) : null;
  } catch (e) { throw appError('Database', `查询记忆曲线卡片失败: ${errorText(e)}`); }
}

export function memoryReviews(db: SqlExecutor, stateId: string, limit: number, trialV7 = false): FsrsMemoryReviewRow[] {
  try {
    return db.all<FsrsMemoryReviewRow>(`SELECT l.id AS logId, l.review_ms AS reviewMs, l.rating,
      l.state_before AS stateBefore, l.state_after AS stateAfter,
      l.stability_after AS stabilityAfter, l.difficulty_after AS difficultyAfter, l.due_after_ms AS dueAfterMs,
      ${trialV7 ? 'm.stability_fast' : 'NULL'} AS stabilityFast
      FROM fsrs_review_logs l ${trialV7 ? 'LEFT JOIN fsrs7_log_memory m ON m.log_id = l.id' : ''}
      WHERE l.card_state_id = ?1 AND l.deleted_at IS NULL AND l.rating BETWEEN 1 AND 4
      ORDER BY l.review_ms ASC, l.created_at ASC, ${trialV7 ? 'l.rowid' : 'l.id'} ASC LIMIT ?2`, [stateId, limit]).map(row => ({
      logId: String(row.logId), reviewMs: Number(row.reviewMs), rating: Number(row.rating),
      stateBefore: Number(row.stateBefore), stateAfter: Number(row.stateAfter),
      stabilityAfter: row.stabilityAfter === null ? null : Number(row.stabilityAfter),
      difficultyAfter: row.difficultyAfter === null ? null : Number(row.difficultyAfter),
      dueAfterMs: row.dueAfterMs === null ? null : Number(row.dueAfterMs),
      stabilityFast: row.stabilityFast,
    }));
  } catch (e) { throw appError('Database', `查询复习历史失败: ${errorText(e)}`); }
}
export interface FsrsMemoryReviewRow {
  logId: string; reviewMs: number; rating: number; stateBefore: number; stateAfter: number;
  stabilityAfter: number | null; difficultyAfter: number | null; dueAfterMs: number | null; stabilityFast: number | null;
}
