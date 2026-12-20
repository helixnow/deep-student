import { isJsonObject } from '../../../platform/util/lossless-json.ts';
import { orderedByDependencies } from '../repository/apply-order.ts';
import { cascadeParentLink } from '../repository/cascade-members.ts';
import type { EngineChange } from './change-payload.ts';

/** These children cannot be repaired independently after the parent has
 * already been published. A retry must never append old reviews or history
 * to a note or schedule another device has since edited. */
export function requiredSnapshotParent(row: EngineChange) {
  const data = row.data;
  if (!isJsonObject(data)) return;
  if (row.database_name === 'vfs') {
    if (row.table_name === 'note_document_revisions' || row.table_name === 'note_document_formats') {
      return { database: 'vfs', table: 'notes', id: data.note_id };
    }
    if (row.table_name === 'mastery_events' && data.source === 'fsrs') {
      const prefix = 'me_fsrs_';
      return { database: 'mistakes', table: 'fsrs_review_logs', id: row.record_id.startsWith(prefix)
        ? row.record_id.slice(prefix.length) : null };
    }
  }
  if (row.database_name === 'mistakes') {
    if (row.table_name === 'fsrs_review_logs') return { database: 'mistakes', table: 'fsrs_card_states', id: data.card_state_id };
    if (row.table_name === 'fsrs7_log_memory') return { database: 'mistakes', table: 'fsrs_review_logs', id: data.log_id };
  }
}

function sameShardParent(row: EngineChange) {
  if (row.database_name === 'chat_v2') {
    const link = cascadeParentLink(row);
    if (link) return { database: 'chat_v2', ...link };
  }
  if (row.database_name === 'vfs' && isJsonObject(row.data)) {
    if (row.table_name === 'note_learning_relations') return { database: 'vfs', table: 'notes', id: row.data.note_id };
    if (row.table_name === 'insight_evidence' && typeof row.data.revision_id === 'string') {
      return { database: 'vfs', table: 'insight_revisions', id: row.data.revision_id };
    }
    if (row.table_name === 'insight_revisions' || row.table_name === 'insight_evidence') {
      return { database: 'vfs', table: 'insights', id: row.data.insight_id };
    }
  }
  return requiredSnapshotParent(row);
}

/** A successful shard can become visible after a later shard fails. Keep
 * one note's history, insight and its text, or a card's schedule together.
 * Decks, tasks, folders and shared resources never connect separate groups.
 * The normal batch target is soft for a single long history, just as the
 * non-progress upload can publish the entire change set in one shard. */
export function snapshotUploadBatches(rows: readonly EngineChange[], target: number): readonly (readonly EngineChange[])[] {
  if (rows.length <= target) return [rows];
  const key = (db: string, table: string, id: string) => `${db}.${table}:${id}`;
  const index = new Map<string, EngineChange>();
  for (const row of rows) {
    if (row.table_name === 'chat_v2_sessions' || row.table_name === 'chat_v2_messages'
        || row.table_name === 'notes' || row.table_name === 'fsrs_card_states' || row.table_name === 'fsrs_review_logs'
        || row.table_name === 'insights' || row.table_name === 'insight_revisions') {
      index.set(key(row.database_name ?? '', row.table_name, row.record_id), row);
    }
  }
  const groups = new Map<EngineChange, EngineChange[]>();
  for (const row of rows) {
    let owner = index.get(key(row.database_name ?? '', row.table_name, row.record_id)) ?? row;
    // The fixed relationships above have depth at most two (memory → log → state).
    let parent = sameShardParent(row);
    while (typeof parent?.id === 'string') {
      const next = index.get(key(parent.database, parent.table, parent.id));
      if (!next) break;
      owner = next;
      parent = sameShardParent(owner);
    }
    const members = groups.get(owner) ?? [];
    members.push(row);
    groups.set(owner, members);
  }
  const batches: EngineChange[][] = [];
  let batch: EngineChange[] = [];
  // Place the entire group after its ordinary dependencies (card, body,
  // question group, parent folder), even when children were enumerated first.
  for (const owner of orderedByDependencies([...groups.keys()])) {
    const members = groups.get(owner)!;
    if (batch.length && batch.length + members.length > target) {
      batches.push(batch);
      batch = [];
    }
    for (const member of members) batch.push(member);
  }
  if (batch.length) batches.push(batch);
  return batches;
}
