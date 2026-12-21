/**
 * 笔记标题模糊匹配（对齐 NotesSearchOverlay quick-open 排序心智）
 */

import {
  getNoteLowerAliases,
  getNoteLowerTitle,
  normalizeWikiLinkTitle,
} from '@/features/notes/wikilinks';
import type { WikilinkNoteCandidate } from './types';

function rankSingleKey(name: string, query: string, tokens: readonly string[]): number | null {
  if (!query) return 4;
  if (!name) return null;
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (tokens.length > 1 && tokens.every((token) => name.includes(token))) return 3;
  return null;
}

/**
 * 匹配档位（越小越靠前）：
 * 0 完整标题相等 → 1 标题前缀 / 完整别名相等 → 2 标题连续子串 / 别名前缀 → 3 分词或别名子串命中 → 4 空查询。
 * 复用缓存预计算的 lowerTitle / lowerAliases，消除每次敲键 O(N) toLocaleLowerCase()。
 */
function rankNote(
  note: WikilinkNoteCandidate,
  query: string,
  tokens: readonly string[],
): number | null {
  if (!query) return 4;
  let best = rankSingleKey(getNoteLowerTitle(note), query, tokens);
  if (best === 0) return 0;
  const lowerAliases = getNoteLowerAliases(note);
  for (const alias of lowerAliases) {
    const aliasRank = rankSingleKey(alias, query, tokens);
    if (aliasRank === null) continue;
    const adjusted = Math.min(3, aliasRank + 1);
    if (best === null || adjusted < best) {
      best = adjusted;
    }
  }
  return best;
}

export function fuzzyMatchNotes(
  notes: readonly WikilinkNoteCandidate[],
  query: string,
  maxResults: number,
): WikilinkNoteCandidate[] {
  return fuzzyMatchNormalizedNotes(notes, normalizeWikiLinkTitle(query), maxResults);
}

/** 补全与精确标题判重共用同一个标准化查询。 */
export function fuzzyMatchNormalizedNotes(
  notes: readonly WikilinkNoteCandidate[],
  normalizedQuery: string,
  maxResults: number,
): WikilinkNoteCandidate[] {
  const tokens = normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : [];
  const ranked: Array<{ note: WikilinkNoteCandidate; rank: number }> = [];
  const seen = new Set<string>();

  for (const note of notes) {
    if (!note?.id || typeof note.title !== 'string') continue;
    if (seen.has(note.id)) continue;
    const rank = rankNote(note, normalizedQuery, tokens);
    if (rank === null) continue;
    seen.add(note.id);
    ranked.push({ note, rank });
  }

  return ranked
    .sort(
      (a, b) =>
        a.rank - b.rank
        // 同档命中按最近编辑优先
        || (b.note.updatedAt ?? 0) - (a.note.updatedAt ?? 0)
        || a.note.title.localeCompare(b.note.title, undefined, { sensitivity: 'base' }),
    )
    .slice(0, Math.max(0, maxResults))
    .map(({ note }) => note);
}
