import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { managedAttachmentPath } from '../../../platform/util/managed-attachments.ts';
import { extractAssetRefs } from '../../notes/api.ts';

type Columns = ReadonlyMap<string, Set<string>>;
type ChatDatabase = Pick<SqlExecutor, 'all' | 'exec'>;

/** The metadata of a surviving chat can point into VFS or a note's asset folder. */
export function portableReferences() {
  return { resources: new Set<string>(), assets: new Set<string>(), deletedSessions: new Set<string>() };
}
export type PortableReferences = ReturnType<typeof portableReferences>;

/** Read the explicit attachment fields used in snapshots, drafts and older releases.
 * Only a storage path establishes exclusive ownership. Preview URLs and content
 * references protect a surviving file without making a deleted message its owner. */
export function chatReferences(db: ChatDatabase, columns: Columns, before: boolean) {
  const refs = portableReferences();
  const addPath = (value: string) => {
    const path = managedAttachmentPath(value);
    if (path && !(before && /^(?:notes_assets|vfs_blobs)\//.test(path))) refs.assets.add(path);
  };
  if (columns.get('chat_v2_attachments')?.has('storage_path')) {
    for (const row of db.all<{ storage_path: string }>(
      'SELECT DISTINCT storage_path FROM chat_v2_attachments WHERE storage_path IS NOT NULL',
    )) addPath(row.storage_path);
  }
  const localResources = columns.has('resources') && db.all('SELECT 1 FROM resources LIMIT 1').length > 0;
  for (const [table, names] of [
    ['chat_v2_messages', ['attachments_json', 'meta_json', 'variants_json', 'shared_context_json']],
    ['chat_v2_session_state', ['attachments_json', 'pending_context_refs_json']],
    ['chat_v2_blocks', ['citations_json', 'tool_input_json', 'tool_output_json']],
    ['chat_v2_session_groups', ['pinned_resource_ids_json']],
  ] as const) {
    for (const name of names) {
      if (!columns.get(table)?.has(name)) continue;
      const attachment = name === 'attachments_json';
      if (before && !attachment && !localResources) continue;
      const keys = name === 'pinned_resource_ids_json' ? '' : `AND j.key IN (
        'resourceId','resource_id','sourceId','source_id','fileId','file_id','attachmentId','attachment_id',
        'previewUrl','preview_url','storagePath','storage_path','relativePath','relative_path'${attachment ? ",'id'" : ''})`;
      const rows = db.all<{ field: string | number; value: string }>(
        `SELECT DISTINCT j.key AS field, j.atom AS value FROM ${table} AS t,
         json_tree(CASE WHEN json_valid(t.${name}) THEN t.${name} END) AS j
         WHERE j.type = 'text' ${keys} AND j.atom NOT LIKE 'data:%'`,
      );
      for (const { field, value } of rows) {
        if (typeof field === 'string' && /(?:path|url)$/i.test(field)) {
          if (!before || (attachment && (field === 'storagePath' || field === 'storage_path'))) addPath(value);
        } else if (value && (!before || localResources)) refs.resources.add(value);
      }
    }
  }
  if (!before && columns.get('chat_v2_blocks')?.has('content')) {
    for (const row of db.all<{ content: string }>(
      "SELECT content FROM chat_v2_blocks WHERE instr(content, 'notes_assets')",
    )) {
      for (const ref of extractAssetRefs(row.content)) if (ref.kind === 'notes_asset') addPath(ref.value);
    }
  }
  return refs;
}

/** The UI soft-delete command changes persist_status only. Older database
 * generations can also lack cascades for drafts, goals and compaction history. */
export function purgeChatSessions(
  db: ChatDatabase, columns: Columns, remove: (table: string, where: string) => void, deleted: Set<string>,
): void {
  const sessions = columns.get('chat_v2_sessions');
  if (!sessions?.has('id')) return;
  const predicates: string[] = [];
  if (sessions.has('persist_status')) predicates.push("persist_status = 'deleted'");
  if (sessions.has('deleted_at')) predicates.push('deleted_at IS NOT NULL');
  if (!predicates.length) return;
  const dead = predicates.join(' OR ');
  const sessionIds = `SELECT id FROM chat_v2_sessions WHERE ${dead}`;
  for (const { id } of db.all<{ id: string }>(sessionIds)) deleted.add(id);
  const messages = columns.get('chat_v2_messages');
  const blocks = columns.get('chat_v2_blocks');
  const messageWhere = messages?.has('session_id') && messages.has('id')
    ? `session_id IN (${sessionIds})${messages.has('deleted_at') ? ' OR deleted_at IS NOT NULL' : ''}` : null;
  const messageIds = messageWhere && `SELECT id FROM chat_v2_messages WHERE ${messageWhere}`;
  const blockWhere = messageIds && blocks?.has('message_id') && blocks.has('id')
    ? `message_id IN (${messageIds})${blocks.has('deleted_at') ? ' OR deleted_at IS NOT NULL' : ''}` : null;
  const attachments = columns.get('chat_v2_attachments');
  const attachmentWhere: string[] = [];
  if (messageIds && attachments?.has('message_id')) attachmentWhere.push(`message_id IN (${messageIds})`);
  if (blockWhere && attachments?.has('block_id')) {
    attachmentWhere.push(`block_id IN (SELECT id FROM chat_v2_blocks WHERE ${blockWhere})`);
  }
  if (attachmentWhere.length) remove('chat_v2_attachments', attachmentWhere.join(' OR '));
  for (const [table, key] of [
    ['chat_v2_session_state', 'session_id'], ['chat_v2_session_mistakes', 'session_id'],
    ['chat_v2_session_tags', 'session_id'], ['chat_v2_todo_lists', 'session_id'],
    ['chat_v2_compaction_memory_flushes', 'session_id'], ['chat_v2_compactions', 'session_id'],
    ['chat_v2_goals', 'session_id'], ['skill_candidates', 'session_id'],
    ['skill_usage', 'task_session_id'], ['connector_operations', 'session_id'],
    ['subagent_task', 'agent_session_id'], ['sleep_block', 'coordinator_session_id'],
    ['completion_outbox', 'agent_session_id'],
  ] as const) {
    if (columns.get(table)?.has(key)) remove(table, `${key} IN (${sessionIds})`);
  }
  if (blockWhere) {
    if (db.all("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_v2_content_fts'").length) {
      db.exec(`DELETE FROM chat_v2_content_fts WHERE rowid IN (SELECT rowid FROM chat_v2_blocks WHERE ${blockWhere})`);
    }
    remove('chat_v2_blocks', blockWhere);
  }
  if (messageWhere) remove('chat_v2_messages', messageWhere);
  remove('chat_v2_sessions', dead);
}

/** Migration leaves a second copy in mistakes.db. Keep independent exercises,
 * unmigrated history and active sessions. Support both generations of markers. */
export function purgeMigratedMessages(
  columns: Columns, deleted: ReadonlySet<string>,
  remove: (table: string, where: string, params: string[]) => void,
): void {
  if (!deleted.size || !columns.get('chat_messages')?.has('id')) return;
  const ids = JSON.stringify([...deleted]);
  const map = columns.get('legacy_chat_migration_map');
  const mapped = map?.has('legacy_id') && map.has('session_id');
  const fields = columns.get('chat_messages')!;
  const direct = fields.has('migrated_session_id');
  if (mapped) {
    remove('chat_messages',
      'id IN (SELECT legacy_id FROM legacy_chat_migration_map WHERE session_id IN (SELECT value FROM json_each(?)))', [ids]);
  }
  if (direct) {
    const filters = ['migrated_session_id IN (SELECT value FROM json_each(?))'];
    if (fields.has('migrated_to_v2')) filters.push('migrated_to_v2 = 1');
    if (mapped) filters.push('id NOT IN (SELECT legacy_id FROM legacy_chat_migration_map)');
    remove('chat_messages', filters.join(' AND '), [ids]);
  }
  if (mapped) remove('legacy_chat_migration_map', 'session_id IN (SELECT value FROM json_each(?))', [ids]);
}
