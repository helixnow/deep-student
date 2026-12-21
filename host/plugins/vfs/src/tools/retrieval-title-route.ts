import { attachRetrievalEvidence } from './resource-payload.ts';
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import type { JsonValue } from '../../../../platform/errors/api.ts';
import type { SourceInfo } from '../../../chat/api.ts';
import type { MemoryOperationScope } from '../../../memory/api.ts';
import type { ChatRetrievalScopePort, RetrievalToolContext } from './retrieval-executor.ts';
import { utf8ByteLength, charCount } from '../../../../platform/util/portable.ts';
import { leafNoteCount, currentLinkedNotes, noteTitlesInFolder, matchesWikiLink, type BoundNote } from '../../repository/retrieval-title-link.ts';
import { loadExcludedSystemAndMemoryFolderIdsWithConn } from '../../repository/resource-scope.ts';
import { extraMemoryRootsFromServices, isHiddenResourceTitle } from './resource-scope.ts';
import { objectOf, buildNumberedSources, truncateSnippetChars } from './retrieval-sources.ts';
import { chooseTitleLink } from './retrieval-title-link.ts';
import { toolVfsDatabase, toolVfsRepos } from './tool-services.ts';

interface LinkRequest {
  query: string;
  toolName: string;
  folderIds: readonly string[];
  resourceIds: readonly string[] | null;
  authority: MemoryOperationScope;
  scope: ChatRetrievalScopePort;
}

function trustedNote(row: BoundNote): boolean {
  if (isHiddenResourceTitle(row.title) || !row.data.trim() || row.data.includes('\0')) return false;
  if (/^\s*trust[_-]?origin\s*:\s*['"]?web_untrusted/im.test(row.data)) return false;
  if (row.metadataJson === null) return true;
  const raw: unknown = JSON.parse(row.metadataJson);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const meta = objectOf(raw);
  return [meta, objectOf(meta.extra)].every(m => m.trust_origin !== 'web_untrusted' && m.trustOrigin !== 'web_untrusted');
}

/** Recheck the turn after all asynchronous ranking. Model-supplied IDs only narrow scope. */
function authorized(ctx: RetrievalToolContext, request: LinkRequest, folder: string): boolean {
  if (!ctx.chat_v2_db || ctx.chat_v2_db.getConnSafe().inTransaction) return false;
  const current = request.scope.resolveTurnStudyContext?.(ctx.chat_v2_db, ctx.session_id);
  if (current?.kind !== 'resolved') return false;
  const { value } = current;
  return value.sessionId === ctx.session_id && value.spaceId === request.authority.spaceId
    && value.rootFolderId === request.authority.rootFolderId && value.workspaceId === request.authority.workspaceId
    && value.kbRestricted !== false && value.folderIds.includes(folder) && request.folderIds.includes(folder);
}

/** Single short VFS snapshot. Only one unseen body may be selected, never a directory dump. */
function lookup(
  tx: SqlExecutor, ctx: RetrievalToolContext, request: LinkRequest, sources: SourceInfo[], folder: string,
): SourceInfo[] | null {
  if (loadExcludedSystemAndMemoryFolderIdsWithConn(tx, extraMemoryRootsFromServices(ctx.services)).has(folder)) return null;
  const catalog = noteTitlesInFolder(tx, folder);
  if (catalog.length < 4) return null;
  const rank = sources.map(source => {
    const meta = objectOf(source.metadata);
    if (meta.sourceType !== 'text_search' || meta.resourceType !== 'note' || meta.folderId !== folder
      || !source.snippet?.trim() || !source.title?.trim()) return -1;
    return catalog.findIndex(doc => doc.noteId === meta.sourceId && doc.resourceId === meta.resourceId && doc.title === source.title);
  });
  if (rank.includes(-1) || new Set(rank).size !== 3) return null;
  const docs = catalog.map(row => ({ title: row.title, text: '' }));
  for (const [i, id] of rank.entries()) {
    docs[id]!.text = truncateSnippetChars(sources[i]!.snippet!, 1500)[0];
  }
  const target = chooseTitleLink(request.query, docs, rank);
  if (target === null || rank.includes(target)) return null;
  const selected = [...rank, target].map(i => catalog[i]!);
  if (request.resourceIds && selected.some(d => !request.resourceIds!.includes(d.resourceId))) return null;
  const rows = currentLinkedNotes(tx, folder, selected.map(d => d.noteId));
  if (rows.length !== 4) return null;
  const repo = toolVfsRepos(ctx.services).resources;
  const notes = selected.map(d => rows.find(r => r.noteId === d.noteId && r.resourceId === d.resourceId));
  for (const [i, row] of notes.entries()) {
    if (!row || !trustedNote(row) || repo.computeHashWithSalt(row.data, row.noteId) !== row.hash) return null;
    if (i < 3 && !row.data.includes(sources[i]!.snippet!)) return null;
  }

  // Raw title overlap is a research upper bound. Applying it also needs
  // a precise, visible wiki link that resolves to the same live owner.
  const note = notes[3]!;
  let from: string | undefined;
  for (const [i, id] of rank.slice(0, 2).entries()) {
    const owner = notes[i]!;
    const visible = docs[id]!.text;
    const offset = owner.data.indexOf(sources[i]!.snippet!);
    for (const token of [`[[${note.title}]]`, `【【${note.title}】】`]) {
      const cursor = visible.indexOf(token);
      if (cursor < 0 || !owner.data.startsWith(token, offset + cursor)) continue;
      const position = utf8ByteLength(owner.data.slice(0, offset + cursor));
      if (!matchesWikiLink(tx, owner.noteId, position, note)) return null;
      from = owner.noteId;
    }
  }
  if (!from) return null;
  const third = docs[rank[2]!]!;
  const available = Math.min(1500, Array.from(third.title + third.text).length - Array.from(note.title).length);
  if (available < 2) return null;
  return [sources[0]!, sources[1]!, {
    title: note.title, snippet: truncateSnippetChars(note.data, available)[0], url: null, score: null,
    metadata: { resourceId: note.resourceId, sourceId: note.noteId, resourceType: 'note', folderId: folder,
      sourceType: 'text_search', boundNoteHash: note.hash, titleLink: { sourceId: from, resourceHash: note.hash } },
  }];
}

/**
 * Dry-run the source array exactly as sanitized for the model. Only a first
 * batch of distinct text citations has predictable ledger numbers.
 * No speculative assignment, token estimate, or larger reading allowance.
 */
function sourceCost(ctx: RetrievalToolContext, toolName: string, sources: SourceInfo[]) {
  const tokenizer = ctx.services.get('nativeTokenizer');
  if (!tokenizer || typeof tokenizer.encode !== 'function') throw new Error('Tokenizer unavailable');
  let index = 0;
  const numbered = buildNumberedSources(sources, { assign: () => ({ type_index: ++index, is_new: true }) });
  attachRetrievalEvidence(toolVfsDatabase(ctx.services).getConnSafe(), numbered);
  const visible = ctx.services.chatPipeline.sanitizeRetrievalOutputForLlm(toolName, { sources: numbered } as unknown as JsonValue);
  if (!Array.isArray(objectOf(visible).sources)) throw new Error('Sanitized sources unavailable');
  const json = JSON.stringify(visible);
  return { tokens: tokenizer.encode(json, ctx.question_authoring_config?.model).length, chars: charCount(json) };
}

/** A server-side experiment. No tool argument enables it, no raw candidate goes into diagnostics. */
export function routeTitleLink(ctx: RetrievalToolContext, request: LinkRequest, sources: SourceInfo[]): SourceInfo[] {
  try {
    const mode = ctx.services.get('settings')?.get('retrieval.title_link_mode') ?? 'shadow';
    if ((mode !== 'shadow' && mode !== 'apply') || ctx.isCancelled()) return sources;
    const folder = objectOf(sources[0]?.metadata).folderId;
    if (typeof folder !== 'string' || !folder || !authorized(ctx, request, folder)) return sources;
    const db = toolVfsDatabase(ctx.services).getConnSafe();
    if (db.inTransaction) return sources;
    const proposed = db.transaction(tx => lookup(tx, ctx, request, sources, folder));
    if (!proposed) return sources;
    const ledger = ctx.services.chatPipeline.citationLedgerForReply(ctx.session_id, ctx.message_id, ctx.variant_id);
    if (!ledger.isEmpty()) return sources;
    const original = sourceCost(ctx, request.toolName, sources).tokens;
    const replacement = sourceCost(ctx, request.toolName, proposed).tokens;
    const fits = original > 0 && replacement > 0 && replacement <= original;
    ctx.services.logger.debug('[BuiltinRetrievalExecutor] title link mode=%s fits=%s tokens=%d/%d', mode, fits, replacement, original);
    if (mode !== 'apply' || !fits || ctx.isCancelled()) return sources;

    // Tokenization may load WASM on first use. Do not reuse a snapshot from before it.
    if (!ledger.isEmpty() || ctx.services.get('settings')?.get('retrieval.title_link_mode') !== 'apply'
      || !authorized(ctx, request, folder) || db.inTransaction) return sources;
    const fresh = db.transaction(tx => lookup(tx, ctx, request, sources, folder));
    return fresh && JSON.stringify(fresh[2]) === JSON.stringify(proposed[2]) ? fresh : sources;
  } catch {
    ctx.services.logger.debug('[BuiltinRetrievalExecutor] title link skipped: checks unavailable');
    return sources;
  }
}

function completeFolder(
  tx: SqlExecutor, ctx: RetrievalToolContext, folder: string, ranked: SourceInfo[], topK: number,
): SourceInfo[] | null {
  const size = leafNoteCount(tx, folder);
  if (!size || size > topK) return null;
  if (loadExcludedSystemAndMemoryFolderIdsWithConn(tx, extraMemoryRootsFromServices(ctx.services)).has(folder)) return null;
  const catalog = noteTitlesInFolder(tx, folder);
  if (catalog.length !== size) return null;
  const notes = currentLinkedNotes(tx, folder, catalog.map(d => d.noteId));
  if (notes.length !== size || new Set(notes.map(n => n.noteId)).size !== size) return null;
  const repo = toolVfsRepos(ctx.services).resources;
  let used = 0;
  for (const n of notes) {
    if (!trustedNote(n) || repo.computeHashWithSalt(n.data, n.noteId) !== n.hash) return null;
    const length = charCount(n.data);
    used += length;
    if (length > 1500 || used > 6000) return null;
  }
  const order = new Map<string, number>();
  for (const source of ranked) {
    const m = objectOf(source.metadata);
    const found = notes.find(n => n.noteId === m.sourceId && n.resourceId === m.resourceId && n.hash === m.boundNoteHash);
    if (!found || m.folderId !== folder || m.sourceType !== 'text_search') return null;
    if (!order.has(found.noteId)) order.set(found.noteId, order.size);
  }
  notes.sort((a, b) => (order.get(a.noteId) ?? size) - (order.get(b.noteId) ?? size)
    || a.noteId.localeCompare(b.noteId));
  return notes.map(note => ({
    title: note.title, snippet: note.data, url: null, score: null,
    metadata: { resourceId: note.resourceId, sourceId: note.noteId, resourceType: 'note', folderId: folder,
      sourceType: 'text_search', boundNoteHash: note.hash, fullNote: true },
  }));
}

/**
 * Explicit opt-in only. The setting is local, not a model-supplied allowance.
 * A successful folder read consumes the available KB slots exclusively.
 */
export function readSmallFolder(
  ctx: RetrievalToolContext, request: LinkRequest, ranked: SourceInfo[], topK: number,
): SourceInfo[] | null {
  try {
    const settings = ctx.services.get('settings');
    const key = 'retrieval.small_folder_policy';
    const raw = settings?.get(key);
    if (!raw || ctx.isCancelled()) return null;
    const { folderId, sessionId, maxTokens, maxChars } = objectOf(JSON.parse(raw));
    if (folderId !== request.folderIds[0] || typeof folderId !== 'string' || sessionId !== ctx.session_id
      || typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens) || maxTokens <= 0
      || typeof maxChars !== 'number' || !Number.isSafeInteger(maxChars) || maxChars <= 0) return null;
    if (!authorized(ctx, request, folderId)) return null;
    const ledger = ctx.services.chatPipeline.citationLedgerForReply(ctx.session_id, ctx.message_id, ctx.variant_id);
    if (!ledger.isEmpty()) return null;
    const db = toolVfsDatabase(ctx.services).getConnSafe();
    if (db.inTransaction) return null;
    const read = (tx: SqlExecutor) => completeFolder(tx, ctx, folderId, ranked, topK);
    const candidate = db.transaction(read);
    if (!candidate) return null;
    const cost = sourceCost(ctx, request.toolName, candidate);
    if (cost.tokens <= 0 || cost.tokens > maxTokens || cost.chars > maxChars) return null;
    if (ctx.isCancelled() || !ledger.isEmpty() || settings?.get(key) !== raw
      || !authorized(ctx, request, folderId) || db.inTransaction) return null;
    const fresh = db.transaction(read);
    return fresh && JSON.stringify(fresh) === JSON.stringify(candidate) ? fresh : null;
  } catch {
    ctx.services.logger.debug('[BuiltinRetrievalExecutor] small folder skipped: checks unavailable');
    return null;
  }
}
