/** builtin_retrieval_executor.rs:941-1121,1254-1475,2044-2063. */
import type { SourceInfo } from '../../../chat/api.ts';
import type { CitationLedger } from '../../../chat-pipeline/api.ts';
import type { QueryModality } from '../../../vfs-index/api.ts';
import { charCount, takeChars } from '../../../../platform/util/portable.ts';

export const objectOf = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export const stringOf = (value: unknown): string | null => typeof value === 'string' ? value : null;
const HARD_MIN_FLOOR = 0.05;
export function applyScoreThresholds(sources: SourceInfo[], minScore: number | null, relativeThreshold: number): SourceInfo[] {
  if (sources.length === 0) return sources;
  let hasScored = false;
  let max = -3.4028234663852886e38;
  for (const source of sources) {
    if (source.score == null) continue;
    hasScored = true;
    max = Math.max(max, Math.fround(source.score));
  }
  if (!hasScored) return sources;
  if (minScore !== null && (!Number.isFinite(max) || max <= 0 || max < Math.fround(HARD_MIN_FLOOR))) {
    return sources.filter(source => source.score == null);
  }
  if (!Number.isFinite(max) || max <= 0) return sources;
  if (sources.length <= 1) return sources;
  const relativeMin = Math.fround(max * Math.fround(relativeThreshold));
  const filtered = sources.filter(source => source.score == null || (Math.fround(source.score) >= relativeMin && (minScore === null || Math.fround(source.score) >= Math.fround(minScore))));
  if (filtered.length > 0) return filtered;
  return minScore !== null && max < Math.fround(HARD_MIN_FLOOR) ? [] : sources.slice(0, 1);
}
export function truncateSnippetChars(text: string, maxChars: number): [string, number] {
  const count = charCount(text);
  if (count <= maxChars) return [text, count];
  if (maxChars === 0) return ['', 0];
  return [`${takeChars(text, maxChars - 1)}…`, maxChars];
}
export function citationPrefix(type: string): string {
  if (type.includes('multimodal')) return '图片';
  if (type === 'memory') return '记忆';
  if (type === 'insight') return '灵感';
  return type === 'academic_search' || type === 'web_search' ? '搜索' : '知识库';
}
export function citationGroup(type: string): string {
  if (type.includes('multimodal')) return 'multimodal';
  if (type === 'memory' || type === 'insight') return type;
  return type === 'academic_search' || type === 'web_search' ? 'web' : 'rag';
}
const unidentifiedObjectKeys = new WeakMap<SourceInfo, string>();
let nextUnidentifiedOccurrence = 1;
function unidentifiedOccurrenceKey(source: SourceInfo): string {
  let existing = unidentifiedObjectKeys.get(source);
  if (existing === undefined) {
    existing = `unidentified:${nextUnidentifiedOccurrence++}`;
    unidentifiedObjectKeys.set(source, existing);
  }
  return existing;
}
function citationIdentity(source: SourceInfo, group: string): string {
  const meta = objectOf(source.metadata), str = (key: string) => stringOf(meta[key]);
  const key = (name: string) => meta[name] == null ? '' : JSON.stringify(meta[name]);
  if (group === 'memory') {
    const note = str('noteId');
    if (note !== null) return `note:${note}`;
    if (Array.isArray(meta.sourceNoteIds)) {
      const constituentIds = meta.sourceNoteIds.filter((id): id is string => typeof id === 'string' && id !== '');
      if (constituentIds.length > 0) return `compressed:${[...new Set(constituentIds)].sort().join(',')}`;
    }
  } else if (group === 'insight') {
    if (source.title) return `title:${source.title}`;
    const insightId = str('insightId');
    if (insightId) return `insight:${insightId}`;
  } else if (group === 'multimodal') {
    const id = str('sourceId'), resource = str('resourceId'), blob = str('blobHash'), page = key('pageIndex');
    if (id) return `src:${id}|p:${page}`;
    if (resource) return `res:${resource}|p:${page}`;
    if (blob) return `blob:${blob}|p:${page}`;
  } else {
    const resource = str('resourceId'), id = str('sourceId');
    const loc = `c:${key('chunkIndex')}|p:${key('pageIndex')}|t:${key('timeRange')}`;
    if (id) return `src:${id}|${loc}`;
    if (resource) return `res:${resource}|${loc}`;
  }
  if (source.url) return `url:${source.url}`;
  return unidentifiedOccurrenceKey(source);
}
const DIRECT_PREFIXES = ['note_', 'tb_', 'file_', 'att_', 'exam_', 'essay_', 'essay_session_', 'es_', 'tr_', 'mm_'];
export function preferredReadResourceId(resourceId: string | null, sourceId: string | null): string | null {
  if (sourceId !== null && DIRECT_PREFIXES.some(prefix => sourceId.startsWith(prefix))) return sourceId;
  if (resourceId !== null && [...DIRECT_PREFIXES, 'res_'].some(prefix => resourceId.startsWith(prefix))) return resourceId;
  return sourceId ?? resourceId;
}
const SNIPPET_BUDGET = 6000;
const MAX_SNIPPET = 1500;

/**
 * Count complete, serialized memory records, independent of KB metadata.
 * Preview with a worst-case citation number so omitted rows do not consume
 * identities from the live reply ledger. No partially quoted memory.
 */
export function completeMemorySources(sources: readonly SourceInfo[]): SourceInfo[] {
  const selected: SourceInfo[] = [];
  const preview = { assign: () => ({ type_index: Number.MAX_SAFE_INTEGER, is_new: true }) };
  let used = 2; // JSON brackets
  for (const row of sources) {
    if (!row.snippet?.trim() || charCount(row.snippet) > MAX_SNIPPET) continue;
    const [numbered] = buildNumberedSources([row], preview);
    const cost = JSON.stringify({ ...numbered, index: Number.MAX_SAFE_INTEGER }).length + (selected.length ? 1 : 0);
    if (used + cost > SNIPPET_BUDGET) continue;
    selected.push(row);
    used += cost;
  }
  return selected;
}

export function buildNumberedSources(sources: readonly SourceInfo[], ledger: Pick<CitationLedger, 'assign'>,
  reserveMemory = false): Record<string, unknown>[] {
  const memoryUnits = reserveMemory ? sources.reduce((sum, source) =>
    sum + (objectOf(source.metadata).sourceType === 'memory' ? charCount(source.snippet ?? '') : 0), 0) : 0;
  let budget = Math.max(0, SNIPPET_BUDGET - memoryUnits);
  return sources.map((source, index) => {
    const meta = objectOf(source.metadata), sourceType = stringOf(meta.sourceType) ?? 'text_search', group = citationGroup(sourceType);
    const citationIndex = ledger.assign(group, citationIdentity(source, group)).type_index;
    let snippet: string | null = null;
    if (reserveMemory && sourceType === 'memory') {
      snippet = source.snippet ?? null; // already charged in full by completeMemorySources
    } else if (source.snippet != null) {
      const [text, used] = truncateSnippetChars(source.snippet, Math.min(MAX_SNIPPET, budget));
      snippet = text; budget = Math.max(0, budget - used);
    }
    const resourceId = stringOf(meta.resourceId), sourceId = stringOf(meta.sourceId), noteId = meta.noteId ?? null;
    const pageIndex = meta.pageIndex ?? null;
    const pageNumber = typeof meta.pageIndex === 'number' && Number.isInteger(meta.pageIndex) && meta.pageIndex >= 0
      ? meta.pageIndex + 1
      : null;
    const result: Record<string, unknown> = {
      index: index + 1, citationTag: `[${citationPrefix(sourceType)}-${citationIndex}]`, typeIndex: citationIndex,
      title: source.title ?? null, url: source.url ?? null, snippet, score: source.score ?? null,
      imageUrl: meta.imageUrl ?? null, imageCitation: meta.imageCitation ?? null, pageIndex, pageNumber,
      chunkIndex: meta.chunkIndex ?? null, resourceId, resourceType: meta.resourceType ?? null, sourceId,
      readResourceId: preferredReadResourceId(resourceId, sourceId), source_type: sourceType,
      blob_hash: meta.blobHash ?? null, retrievalProvenance: meta.retrievalProvenance ?? null,
      noteId, note_id: noteId, sourceNoteIds: meta.sourceNoteIds ?? null, folder_path: meta.folderPath ?? null,
    };
    if (meta.fullNote === true) result.fullNote = true;
    if (sourceType === 'memory' && noteId) result.readTool = { tool: 'builtin-memory_read', args: { note_id: noteId } };
    if (Object.hasOwn(meta, 'titleLink')) result.titleLink = meta.titleLink;
    if (sourceType === 'memory' && meta.sourceUpdates !== undefined) result.sourceUpdates = meta.sourceUpdates;
    if (Object.hasOwn(meta, 'timeRange')) { result.timeRange = meta.timeRange; result.mediaCitation = meta.mediaCitation ?? null; }
    return result;
  });
}
export function dedupKbAgainstMemory(kb: SourceInfo[], memory: readonly SourceInfo[], log: { debug(message: string, ...args: unknown[]): void }): SourceInfo[] {
  const ids = new Set<string>();
  for (const source of memory) {
    const meta = objectOf(source.metadata), note = stringOf(meta.noteId);
    if (note !== null && note !== '') ids.add(note);
  }
  if (ids.size === 0) return kb;
  const filtered = kb.filter(source => {
    const meta = objectOf(source.metadata);
    if (meta.resourceType !== 'note') return true;
    const id = stringOf(meta.sourceId) ?? '';
    return id === '' || !ids.has(id);
  });
  if (filtered.length < kb.length) log.debug('[BuiltinRetrievalExecutor] Deduped %d memory notes from KB results (entity noteId match)', kb.length - filtered.length);
  return filtered;
}
export function shouldRouteToUnifiedSearch(name: string): boolean { return ['rag_search', 'multimodal_search', 'unified_search'].includes(name); }
export function plannedSearchScope(name: string): 'multimodal_only' | 'unified' { return name === 'multimodal_only' || name === 'multimodal_search' ? 'multimodal_only' : 'unified'; }
export function selectRerankerKind(mode: QueryModality, candidates: readonly SourceInfo[]): 'text' | 'multimodal' {
  return mode !== 'text' || candidates.some(source => {
    const meta = objectOf(source.metadata); return meta.blobHash != null || meta.sourceType === 'multimodal_search';
  }) ? 'multimodal' : 'text';
}
export function scopeFolderIds(scope: readonly string[] | null, modelIds: string[] | null): string[] | null {
  if (scope === null) return modelIds;
  if (scope.length === 0) return [];
  if (modelIds !== null && modelIds.length > 0) {
    const allowed = new Set(scope);
    return modelIds.filter(id => allowed.has(id));
  }
  return [...scope];
}
