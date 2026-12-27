import type { DatabaseHandle, SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import { parseFlexibleTimestamp, toRfc3339Opts } from '../../../platform/time/index.ts';
import { rustTrim } from '../../../platform/util/index.ts';
import type { ChatSession, ContentSearchResult } from '../api.ts';
import { searchPreview, searchTerms } from './search-text.ts';
import { prepareSearchIndex, resetSearchIndex, updateSearchIndex } from './search-index.ts';
import { databaseOperation } from './errors.ts';
import type { ChatLogger } from '../src/logger.ts';
import { ACTIVE_PERSIST_STATUS_SQL, SESSION_COLUMNS, VISIBLE_SESSION_FILTER, sessionRows, type SessionRow } from './sessions.ts';

// Global discovery follows the history list. An explicitly addressed session
// may be an internal worker, but still respects archive and deletion state.
function searchScope(includeArchived: boolean, explicitSession = false): string {
  const status = includeArchived ? "COALESCE(persist_status, 'active') != 'deleted'" : ACTIVE_PERSIST_STATUS_SQL;
  const visibility = explicitSession ? '' : ` AND COALESCE(mode, 'chat') != 'agent' ${VISIBLE_SESSION_FILTER}`;
  return `s.deleted_at IS NULL AND ${status}${visibility}`;
}

// Older imports store updated_at as Unix seconds or milliseconds. Match
// parseFlexibleTimestamp's units for the SQL range test, before LIMIT.
const UPDATED_DAY = `COALESCE(julianday(s.updated_at), julianday(CASE
  WHEN CAST(s.updated_at AS INTEGER) >= 100000000000 THEN s.updated_at / 1000.0
  WHEN CAST(s.updated_at AS INTEGER) >= 1000000000 THEN s.updated_at END, 'unixepoch'))`;

function searchTimestamp(value: string): string {
  const date = parseFlexibleTimestamp(value.trim());
  return date ? toRfc3339Opts(date.epochNanos, 'AutoSi', true) : value;
}

export function searchSessions(db: SqlExecutor, query: string, limit: number, includeArchived: boolean, log?: ChatLogger): ChatSession[] {
  const trimmed = rustTrim(query);
  if (!trimmed || !Number.isSafeInteger(limit) || limit <= 0) return [];
  const pattern = `%${trimmed.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
  return databaseOperation(() => sessionRows(db.all<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM chat_v2_sessions s
    WHERE ${searchScope(includeArchived)} AND (
      title LIKE ?1 ESCAPE '\\' OR description LIKE ?1 ESCAPE '\\' OR EXISTS (
        SELECT 1 FROM chat_v2_session_tags t WHERE t.session_id = s.id AND t.tag LIKE ?1 ESCAPE '\\'
      )) ORDER BY updated_at DESC LIMIT ?2`, [pattern, limit]), log));
}

type SearchField = 'content' | 'thinking';
type Candidate = Omit<ContentSearchResult, 'snippet' | 'text' | 'ranges'> & { content: string; field: SearchField };

export function searchContent(db: SqlExecutor, query: string, limit: number, dateFrom: string | null = null,
  dateTo: string | null = null, sessionId: string | null = null, includeArchived = false, log?: ChatLogger,
  fields: readonly SearchField[] | null = null): ContentSearchResult[] {
  const { terms, trigram, pairs } = searchTerms(query);
  const allowed = fields ?? ['content'];
  if (!terms.length || !Number.isSafeInteger(limit) || limit <= 0 || !Array.isArray(allowed) || !allowed.length) return [];
  const index = trigram ? 'chat_v2_content_fts' : 'chat_v2_short_fts';
  const both = trigram && pairs;
  const params: SqlParam[] = [trigram || pairs, dateFrom, dateTo, sessionId,
    allowed.includes('content') ? 'content' : null, allowed.includes('thinking') ? 'thinking' : null];
  if (both) params.push(pairs);
  return databaseOperation(() => {
    updateSearchIndex(db);
    // Keep MATCH as the driving scan. Rank candidates, then verify all terms
    // against the current block before counting a hit toward the limit.
    const candidates = db.iterate<Candidate>(`SELECT s.id AS sessionId, s.title AS sessionTitle,
      m.id AS messageId, b.id AS blockId, m.role AS role, b.block_type AS field,
      b.content AS content, s.updated_at AS updatedAt
      FROM ${index} f CROSS JOIN chat_v2_search_docs d ON d.docid = f.rowid AND d.dirty = 0
      CROSS JOIN chat_v2_blocks b ON b.id = d.block_id
      CROSS JOIN chat_v2_messages m ON b.message_id = m.id CROSS JOIN chat_v2_sessions s ON m.session_id = s.id
      WHERE ${index} MATCH ?1
        ${both ? 'AND f.rowid IN (SELECT rowid FROM chat_v2_short_fts WHERE chat_v2_short_fts MATCH ?7)' : ''}
        AND ${searchScope(includeArchived, sessionId !== null)}
        AND m.deleted_at IS NULL AND b.deleted_at IS NULL AND b.block_type IN (?5, ?6)
        AND (?2 IS NULL OR ${UPDATED_DAY} >= julianday(?2))
        AND (?3 IS NULL OR ${UPDATED_DAY} <= julianday(?3))
        AND (?4 IS NULL OR s.id = ?4)
      ORDER BY f.rank`, params);
    const results: ContentSearchResult[] = [];
    for (const { content, ...row } of candidates) {
      if (typeof content !== 'string' || typeof row.role !== 'string' || typeof row.updatedAt !== 'string') {
        log?.warn('[ChatV2Repo] Search row error: ' + String(row.blockId));
        continue;
      }
      const preview = searchPreview(content, terms);
      if (!preview) continue;
      results.push({ ...row, ...preview, updatedAt: searchTimestamp(row.updatedAt) });
      if (results.length === limit) break;
    }
    return results;
  });
}

export async function rebuildContentFts(db: DatabaseHandle): Promise<number> {
  const count = databaseOperation(() => db.transaction(resetSearchIndex, { behavior: 'immediate' }));
  await prepareSearchIndex(db);
  return databaseOperation(() => {
    updateSearchIndex(db);
    db.exec('PRAGMA incremental_vacuum(256)');
    return count;
  });
}

export function addManualTag(db: SqlExecutor, id: string, tag: string): void {
  databaseOperation(() => db.run(`INSERT OR IGNORE INTO chat_v2_session_tags (session_id, tag, tag_type, created_at)
    VALUES (?1, ?2, 'manual', datetime('now'))`, [id, rustTrim(tag)]));
}

export function removeTag(db: SqlExecutor, id: string, tag: string): void {
  databaseOperation(() => db.run('DELETE FROM chat_v2_session_tags WHERE session_id = ?1 AND tag = ?2', [id, tag]));
}

export function getSessionTags(db: SqlExecutor, id: string): string[] {
  return databaseOperation(() => db.all<{ tag: string }>(`SELECT tag FROM chat_v2_session_tags
    WHERE session_id = ?1 ORDER BY tag_type ASC, created_at ASC`, [id]).flatMap(row => typeof row.tag === 'string' ? [row.tag] : []));
}

export function getTagsForSessions(db: SqlExecutor, ids: string[]): Record<string, string[]> {
  return databaseOperation(() => {
    const map = new Map<string, string[]>();
    for (let offset = 0; offset < ids.length; offset += 500) {
      const chunk = ids.slice(offset, offset + 500);
      const rows = db.all<{ session_id: string; tag: string }>(`SELECT session_id, tag FROM chat_v2_session_tags
        WHERE session_id IN (${chunk.map((_, i) => `?${i + 1}`).join(', ')}) ORDER BY tag_type ASC, created_at ASC`, chunk);
      for (const row of rows) {
        if (typeof row.session_id !== 'string' || typeof row.tag !== 'string') continue;
        const tags = map.get(row.session_id) ?? [];
        tags.push(row.tag);
        map.set(row.session_id, tags);
      }
    }
    return Object.fromEntries(map);
  });
}

export function listAllTags(db: SqlExecutor): [string, number][] {
  return databaseOperation(() => db.all<{ tag: string; cnt: number }>(`SELECT t.tag, COUNT(*) AS cnt
    FROM chat_v2_session_tags t JOIN chat_v2_sessions s ON t.session_id = s.id
    WHERE ${searchScope(false)} GROUP BY t.tag ORDER BY cnt DESC, t.tag ASC`)
    .flatMap(row => typeof row.tag === 'string' && typeof row.cnt === 'number' ? [[row.tag, row.cnt] as [string, number]] : []));
}
