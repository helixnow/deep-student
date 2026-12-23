import { noteSearchContext } from '@/shared/notes/noteSearchText';
import { noteQueryForText } from '../../contracts/markdown-code';
import type { DstuNode } from './types';
import { searchExcerpt } from '@/shared/notes/searchExcerpt';
import type { NotesFindMatch } from '@/events/notesFindQuery';

export type SearchLocation =
  | { kind: 'pdf'; query: string; snippet: string; page: number }
  | { kind: 'note'; query: string; snippet: string; match: NotesFindMatch; offset: number };

/** Bind to the completed request, never to a subsequently edited search box. */
export function bindSearchQuery(node: DstuNode, value: string): DstuNode {
  const meta = node.metadata;
  const note = node.type === 'note' && meta?.matchSource !== 'index';
  const query = note && typeof meta?.snippet === 'string'
    ? noteQueryForText(meta.snippet, value.trim()) : value.trim();
  const pdf = (node.type === 'textbook' || node.type === 'file') && meta?.matchSource === 'index'
    && Array.isArray(meta.searchLocations);
  if ((!note && !pdf) || !searchExcerpt(meta?.snippet, query)) return node;
  return { ...node, metadata: { ...meta, snippetQuery: query } };
}

/** Older hosts and unverified index-only notes remain ordinary open actions. */
export function searchLocations(node: DstuNode): SearchLocation[] {
  const meta = node.metadata;
  const query = typeof meta?.snippetQuery === 'string' ? meta.snippetQuery.trim() : '';
  if (!query || !Array.isArray(meta?.searchLocations)) return [];
  const result: SearchLocation[] = [];
  for (const [index, entry] of meta.searchLocations.slice(0, 8).entries()) {
    if (!entry || typeof entry.snippet !== 'string' || entry.snippet.length > 512) continue;
    const { snippet, page, offset, before, after } = entry;
    if (!searchExcerpt(snippet, query)) continue;
    if (node.type === 'note' && meta.matchSource !== 'index') {
      if (!Number.isInteger(offset) || offset < 0 || typeof before !== 'string' || typeof after !== 'string'
        || snippet.slice(offset, offset + query.length).toLowerCase() !== query.toLowerCase()) continue;
      const visible = noteSearchContext(
        snippet.slice(0, offset), snippet.slice(offset + query.length), meta.noteLinksProjected === true,
      );
      if (!visible) continue;
      result.push({
        kind: 'note', query, offset: visible.before.length,
        snippet: visible.before + snippet.slice(offset, offset + query.length) + visible.after,
        match: { index, rendered: true, before: visible.before.slice(-24), after: visible.after.slice(0, 24) },
      });
    } else if ((node.type === 'textbook' || node.type === 'file') && meta.matchSource === 'index'
      && Number.isSafeInteger(page) && page > 0) {
      result.push({ kind: 'pdf', query, page, snippet });
    }
  }
  return result;
}

export function selectedLocation(node: DstuNode): SearchLocation | undefined {
  const locations = searchLocations(node);
  const index = node.metadata?.locationIndex;
  return locations[typeof index === 'number' ? index : 0];
}

export function pageSummary(node: DstuNode): string {
  const pages = searchLocations(node).flatMap(location => location.kind === 'pdf' ? [location.page] : []);
  return pages.length ? `p. ${pages.slice(0, 3).join(', ')}${pages.length > 3 || node.metadata?.moreLocations ? '…' : ''}` : '';
}

export interface ExcerptChoice {
  id: string;
  location: SearchLocation;
}

/** A silent reload can replace every DstuNode, including a PDF that just
 * updated its reading progress. Rebind only to the same verified excerpt. */
export function restoredLocationIndex(node: DstuNode, choice: ExcerptChoice | null): number {
  if (!choice || node.id !== choice.id) return -1;
  const saved = choice.location;
  return searchLocations(node).findIndex(location => {
    if (saved.query !== location.query || saved.snippet !== location.snippet) return false;
    if (saved.kind === 'pdf') return location.kind === 'pdf' && saved.page === location.page;
    return location.kind === 'note' && location.match.index === saved.match.index
      && location.offset === saved.offset;
  });
}
