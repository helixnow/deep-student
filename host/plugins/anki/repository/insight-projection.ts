/**
 * L16 owner seam for the insight SRS projection (L17 caller).
 *
 * Based on `dstu-research/src/insight/jobs.rs:651-729`. The worker guards
 * automatic refresh and writes the task and card in one transaction.
 */
import { defineQuery, type SqlExecutor } from '../../../platform/storage/api.ts';

const tombstoneCardQuery = defineQuery<[string, string], void>(
  `UPDATE anki_cards SET deleted_at = ?2, updated_at = ?2
   WHERE id = ?1 AND deleted_at IS NULL AND source_type = 'inspiration'
     AND id = 'ac_insight_' || source_id AND task_id = 'task_insight_' || source_id
     AND EXISTS (SELECT 1 FROM document_tasks t WHERE t.id = anki_cards.task_id
                 AND t.document_id = 'insight:' || anki_cards.source_id)`,
  { name: 'anki.insightProjection.tombstone' });

const upsertTaskQuery = defineQuery<[string, string, string, string, string], void>(
  `INSERT INTO document_tasks
     (id, document_id, original_document_name, segment_index, content_segment,
      status, created_at, updated_at, anki_generation_options_json)
   VALUES (?1, ?2, ?3, 0, ?4, 'Completed', ?5, ?5, '{}')
   ON CONFLICT(id) DO UPDATE SET
     original_document_name = excluded.original_document_name,
     content_segment = excluded.content_segment,
     deleted_at = NULL,
     updated_at = excluded.updated_at`,
  { name: 'anki.insightProjection.task.upsert' });

const cardExistsQuery = defineQuery<[string], { present: number }>(
  'SELECT EXISTS(SELECT 1 FROM anki_cards WHERE id = ?1) AS present',
  { name: 'anki.insightProjection.card.exists' });

const updateCardQuery = defineQuery<[string, string, string, string], void>(
  `UPDATE anki_cards
   SET front = ?2, back = ?3, updated_at = ?4, deleted_at = NULL
   WHERE id = ?1`,
  { name: 'anki.insightProjection.card.update' });

const insertCardQuery = defineQuery<[string, string, string, string, string, string], void>(
  `INSERT INTO anki_cards
     (id, task_id, front, back, tags_json, source_type, source_id, created_at, updated_at)
   VALUES (?1, ?2, ?3, ?4, '[]', 'inspiration', ?5, ?6, ?6)`,
  { name: 'anki.insightProjection.card.insert' });

export interface InsightProjectionTaskUpsert {
  readonly taskId: string;
  readonly documentId: string;
  readonly originalDocumentName: string;
  readonly contentSegment: string;
  readonly now: string;
}

export interface InsightProjectionCardWrite {
  readonly cardId: string;
  readonly taskId: string;
  readonly front: string;
  readonly back: string;
  readonly sourceId: string;
  readonly now: string;
}

/** An automatic edit can only refresh a live projection. A task without
 * its card may be the residue of a user's explicit library deletion. */
export function canProjectInsightWithConn(conn: SqlExecutor, sourceId: string, allowCreate: boolean): boolean {
  const taskId = `task_insight_${sourceId}`;
  const task = conn.get<{ document_id: string; deleted_at: string | null }>(
    'SELECT document_id, deleted_at FROM document_tasks WHERE id=?1', [taskId]);
  const card = conn.get<{ source_type: string; source_id: string; task_id: string; deleted_at: string | null }>(
    'SELECT source_type, source_id, task_id, deleted_at FROM anki_cards WHERE id=?1', [`ac_insight_${sourceId}`]);
  if (!task && !card) return allowCreate;
  return task?.document_id === `insight:${sourceId}` && task.deleted_at === null
    && card?.source_type === 'inspiration' && card.source_id === sourceId && card.task_id === taskId && card.deleted_at === null;
}

/** Retain the schedule, reviews and any task shared with another card. */
export function tombstoneInsightProjectionCardWithConn(conn: SqlExecutor, cardId: string, now: string): void {
  conn.run(tombstoneCardQuery, [cardId, now]);
  if (!cardId.startsWith('ac_insight_')) return;
  const source = cardId.slice('ac_insight_'.length);
  conn.run(`UPDATE document_tasks SET deleted_at=?1, updated_at=?1
    WHERE id=?2 AND document_id=?3 AND deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM anki_cards c WHERE c.task_id=document_tasks.id
        AND (c.id<>?4 OR c.deleted_at IS NULL OR c.source_type IS NOT 'inspiration' OR c.source_id IS NOT ?5))`,
    [now, `task_insight_${source}`, `insight:${source}`, cardId, source]);
}

/** `jobs.rs:685-703`：合成任务行 upsert。 */
export function upsertInsightProjectionTaskWithConn(conn: SqlExecutor, task: InsightProjectionTaskUpsert): void {
  conn.run(upsertTaskQuery, [task.taskId, task.documentId, task.originalDocumentName, task.contentSegment, task.now]);
}

/**
 * `jobs.rs:706-729`：存在则只改 front/back/updated_at 并清 deleted_at（保留 FSRS 与历史），
 * 否则插入 `source_type='inspiration'` 的新卡。
 */
export function writeInsightProjectionCardWithConn(
  conn: SqlExecutor,
  card: InsightProjectionCardWrite,
): 'updated' | 'inserted' {
  const exists = (conn.get(cardExistsQuery, [card.cardId])?.present ?? 0) !== 0;
  if (exists) {
    conn.run(updateCardQuery, [card.cardId, card.front, card.back, card.now]);
    return 'updated';
  }
  conn.run(insertCardQuery, [card.cardId, card.taskId, card.front, card.back, card.sourceId, card.now]);
  return 'inserted';
}
