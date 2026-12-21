import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { parseFlexibleTimestamp, toRfc3339Opts } from '../../../platform/time/index.ts';
import { rustTrim } from '../../../platform/util/index.ts';
import type { ChatSession, ContentSearchResult } from '../api.ts';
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

function escapeHtmlForSnippet(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// History and palette previews are clamped to two lines. Keep the first
// highlight in view even when unicode61 counts a whole paragraph as one token.
function clipSnippetPrefix(text: string, matchIdx: number): string {
  if (matchIdx <= 16) return text;
  let start = matchIdx - 16;
  if (/[\uDC00-\uDFFF]/.test(text[start]!)) start--;
  return '...' + text.slice(start);
}

function buildLikeSnippet(content: string, query: string, radius = 48): string {
  // SQLite LIKE folds ASCII only. Unicode lowercasing can expand a character
  // (e.g. İ) and make an index point past the actual match.
  const fold = (text: string) => text.replace(/[A-Z]+/g, letters => letters.toLowerCase());
  const matchIdx = fold(content).indexOf(fold(query));
  if (matchIdx < 0) {
    const head = content.slice(0, radius * 2);
    return escapeHtmlForSnippet(head) + (content.length > head.length ? '...' : '');
  }
  let end = Math.min(content.length, matchIdx + query.length + radius);
  if (/[\uD800-\uDBFF]/.test(content[end - 1]!)) end--;
  const suffix = end < content.length ? '...' : '';
  const before = escapeHtmlForSnippet(clipSnippetPrefix(content.slice(0, matchIdx), matchIdx));
  const hit = escapeHtmlForSnippet(content.slice(matchIdx, matchIdx + query.length));
  const after = escapeHtmlForSnippet(content.slice(matchIdx + query.length, end));
  return `${before}<mark>${hit}</mark>${after}${suffix}`;
}

export function searchContent(db: SqlExecutor, query: string, limit: number, dateFrom: string | null = null,
  dateTo: string | null = null, sessionId: string | null = null, includeArchived = false, log?: ChatLogger): ContentSearchResult[] {
  const trimmed = rustTrim(query);
  if (!trimmed || !Number.isSafeInteger(limit) || limit <= 0) return [];
  const fts = trimmed.split(/\p{White_Space}+/u).map(token => `"${token.replaceAll('"', '""')}"`).join(' ');
  const scope = `${searchScope(includeArchived, sessionId !== null)}
    AND m.deleted_at IS NULL AND b.deleted_at IS NULL AND b.block_type IN ('content', 'thinking')
    AND (?2 IS NULL OR ${UPDATED_DAY} >= julianday(?2))
    AND (?3 IS NULL OR ${UPDATED_DAY} <= julianday(?3))
    AND (?4 IS NULL OR s.id = ?4)`;
  return databaseOperation(() => {
    // The standalone FTS index is linked by rowid. Never preview stale text
    // belonging to a different version of the block (or a recycled rowid).
    const ftsHits = db.all<ContentSearchResult>(`SELECT s.id AS sessionId, s.title AS sessionTitle,
      m.id AS messageId, b.id AS blockId, m.role AS role,
      snippet(chat_v2_content_fts, 0, X'02', X'03', '...', 40) AS snippet, s.updated_at AS updatedAt
      FROM chat_v2_content_fts fts JOIN chat_v2_blocks b ON fts.rowid = b.rowid
      JOIN chat_v2_messages m ON b.message_id = m.id JOIN chat_v2_sessions s ON m.session_id = s.id
      WHERE chat_v2_content_fts MATCH ?1 AND fts.content = b.content AND ${scope}
      ORDER BY bm25(chat_v2_content_fts), b.rowid LIMIT ?5`,
    [fts, dateFrom, dateTo, sessionId, limit]).flatMap(row => {
      if (typeof row.snippet !== 'string' || typeof row.role !== 'string' || typeof row.updatedAt !== 'string') {
        log?.warn('[ChatV2Repo] Search row error: ' + String(row.blockId));
        return [];
      }
      const clipped = clipSnippetPrefix(row.snippet, row.snippet.indexOf('\x02'));
      return [{ ...row, updatedAt: searchTimestamp(row.updatedAt),
        snippet: escapeHtmlForSnippet(clipped).replaceAll('\x02', '<mark>').replaceAll('\x03', '</mark>') }];
    });

    if (ftsHits.length >= limit) return ftsHits;

    // FTS5 unicode61 无中文分词，对连续 CJK 子串兜底走 LIKE 匹配（保留同一返回契约与 <mark> 高亮格式）
    const remaining = limit - ftsHits.length;
    const seenBlocks = new Set(ftsHits.map(item => item.blockId));
    const likePattern = `%${trimmed.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
    const fallbackRows = db.all<ContentSearchResult & { content?: string }>(`SELECT s.id AS sessionId, s.title AS sessionTitle,
      m.id AS messageId, b.id AS blockId, m.role AS role,
      b.content AS content, s.updated_at AS updatedAt
      FROM chat_v2_blocks b
      JOIN chat_v2_messages m ON b.message_id = m.id JOIN chat_v2_sessions s ON m.session_id = s.id
      WHERE b.content LIKE ?1 ESCAPE '\\' AND ${scope}
      ORDER BY s.updated_at DESC, b.rowid LIMIT ?5`,
    [likePattern, dateFrom, dateTo, sessionId, remaining + seenBlocks.size]);

    const merged = [...ftsHits];
    for (const row of fallbackRows) {
      if (merged.length >= limit) break;
      if (seenBlocks.has(row.blockId)) continue;
      if (typeof row.content !== 'string' || typeof row.role !== 'string' || typeof row.updatedAt !== 'string') continue;
      seenBlocks.add(row.blockId);
      merged.push({
        sessionId: row.sessionId,
        sessionTitle: row.sessionTitle,
        messageId: row.messageId,
        blockId: row.blockId,
        role: row.role,
        snippet: buildLikeSnippet(row.content, trimmed),
        updatedAt: searchTimestamp(row.updatedAt),
      });
    }
    return merged;
  });
}

export function rebuildContentFts(db: SqlExecutor): number {
  return databaseOperation(() => {
    db.run('DELETE FROM chat_v2_content_fts');
    return db.run(`INSERT INTO chat_v2_content_fts(rowid, content) SELECT b.rowid, b.content FROM chat_v2_blocks b
      WHERE b.content IS NOT NULL AND b.content != '' AND b.block_type IN ('content', 'thinking')`).changes;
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
