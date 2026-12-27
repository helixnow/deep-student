/** builtin_retrieval_executor.rs:126-928,1127-1249,2065-2089. */
import type { Context } from '@deepseek-ai/cordis';
import type {
  ExecutionContext,
  SourceInfo,
  StudyContextResolution,
  ToolCall,
  ToolExecutor,
  ToolResultInfo,
  TurnStudyContext,
} from '../../../chat/api.ts';
import { MEMORY_SCHEDULE_GUIDE, type MemoryOperationScope, type MemorySearchResult } from '../../../memory/api.ts';
import { rankScoredEditions } from '../../../vfs-index/api.ts';
import type { QueryModality, RetrievalRouteFailure, UnifiedRetrievalRequest, UnifiedRetrievalResponse } from '../../../vfs-index/api.ts';
import type { SearchInput, SearchResult, ToolConfig } from '../../../mcp/api.ts';
import type { SettingsStore } from '../../../../platform/settings/api.ts';
import type {} from '../../../mcp/api.ts';
import type {} from '../../../chat-pipeline/api.ts';
import type {} from '../../../../platform/settings/api.ts';
import { stripToolNamespace } from '../../../agent-skills/portable.ts';
import { rustTrim } from '../../../../platform/util/portable.ts';
import { ensure_localized_error, with_localized_message, type JsonValue } from '../../../../platform/errors/api.ts';
import { mediaCitation } from '../media-index.ts';
import {
  allMemoryFolderIdsWithConn,
  expandSessionRagFolderScopeWithConn,
  memoryNoteResourceIdsWithConn,
  resolveNoteEntitiesForResourcesWithConn,
  sharedCrossFolderNoteResourceIdsWithConn,
  type NoteEntityPlacement,
} from '../../repository/retrieval-tools.ts';
import { applyScoreThresholds, buildNumberedSources, completeMemorySources, dedupKbAgainstMemory, objectOf, plannedSearchScope,
  scopeFolderIds, selectRerankerKind, shouldRouteToUnifiedSearch, stringOf } from './retrieval-sources.ts';
import { skippedRerank, textRerankSources, vlRerankSources, type RetrievalRerankerPort } from './retrieval-rerank.ts';
import { attachRetrievalEvidence } from './resource-payload.ts';
import { toolVfsDatabase, toolVfsRepos } from './tool-services.ts';
import { canCompressMemory, currentScopedSources } from './retrieval-delivery.ts';
import { readSmallFolder, routeTitleLink } from './retrieval-title-route.ts';

/** Retained request type; runtime now imports the published F4 functions directly. */
export interface RetrievalToolArgsPort {
  ensureLocalizedError(raw: string, code: string, messageKey: string, zh: string, en: string): string;
  withLocalizedMessage(payload: Record<string, unknown>, messageKey: string, params: unknown, zh: string, en: string): Record<string, unknown>;
}
export interface CompressedRetrievalMemory { noteId: string | null; noteTitle: string; folderPath: string; chunkText: string; score: number; sourceNoteIds: string[] }
export interface MemoryRetrievalPort {
  getRootFolderId(): string | null;
  search(
    query: string,
    topK: number,
    signal: AbortSignal | null,
    scope?: MemoryOperationScope | null,
  ): Promise<MemorySearchResult[]>;
  isCurrent?(rows: readonly MemorySearchResult[]): boolean;
  compress(query: string, results: MemorySearchResult[]): Promise<CompressedRetrievalMemory[]>;
}
/** Owner must cancel in-flight work on signal, matching tokio::select dropping the search future. */
export interface CancellableRetrievalPort {
  /** Fresh cancellation scope for the searches inside one tool call. */
  createQuerySignal?(parent: AbortSignal | null): AbortSignal;
  search(request: UnifiedRetrievalRequest, signal: AbortSignal | null): Promise<UnifiedRetrievalResponse>;
  searchMultimodal(request: UnifiedRetrievalRequest, signal: AbortSignal | null): Promise<UnifiedRetrievalResponse>;
}
export interface CancellableWebSearchPort {
  loadConfig(settings: SettingsStore | null, signal?: AbortSignal): Promise<ToolConfig>;
  doSearch(config: ToolConfig, request: SearchInput, signal: AbortSignal | null): Promise<SearchResult>;
}
export interface ChatRetrievalScopePort {
  loadSessionRagScope(database: NonNullable<ExecutionContext['chat_v2_db']>, sessionId: string): string[] | null;
  resolveTurnStudyContext?(
    database: NonNullable<ExecutionContext['chat_v2_db']>,
    sessionId: string,
  ): StudyContextResolution;
}
export interface RetrievalToolDeps { reranker: RetrievalRerankerPort; memory: MemoryRetrievalPort; scope: ChatRetrievalScopePort }
export type RetrievalToolContext = Pick<ExecutionContext, 'session_id' | 'message_id' | 'block_id' | 'variant_id' |
  'chat_v2_db' | 'services' | 'emitter' | 'isCancelled' | 'cancellation_token' | 'rag_top_k' | 'rag_enable_reranking' |
  'memory_enabled' | 'study_context' | 'study_context_resolution'> & Partial<Pick<ExecutionContext, 'question_authoring_config'>>;
const detail = (error: unknown) => error instanceof Error ? error.message : String(error);
const fail = (message: string): never => { throw new Error(message); };
const elapsed = (start: number) => Math.floor(performance.now() - start);
const uint = (value: unknown): number | null => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 2 ** 64 ? value : null;
const first = (args: Record<string, unknown>, a: string, b: string): unknown => Object.hasOwn(args, a) ? args[a] : args[b];
export function localizedRetrievalFailure(error: string): string {
  return ensure_localized_error(error, 'RETRIEVAL_OPERATION_FAILED', 'chat.tools.retrieval.error', '检索操作失败', 'The retrieval operation failed.');
}
async function cancellable<T>(operation: () => Promise<T>, signal: AbortSignal | null, message: string, onCancel?: () => void): Promise<T> {
  if (signal === null) return operation();
  if (signal.aborted) { onCancel?.(); return fail(message); }
  let cancel!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    cancel = () => { onCancel?.(); reject(new Error(message)); };
    signal.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([operation(), aborted]); }
  finally { signal.removeEventListener('abort', cancel); }
}

interface ResolvedRetrievalTurnState {
  unavailable: boolean;
  folderScope: readonly string[] | null;
  mountedResourceIds: readonly string[];
  memoryScope: MemoryOperationScope | undefined;
}

function toMemoryOperationScope(ctx: RetrievalToolContext, study: TurnStudyContext): MemoryOperationScope {
  return {
    sessionId: ctx.session_id,
    messageId: ctx.message_id,
    spaceId: study.spaceId,
    workspaceId: study.workspaceId,
    rootFolderId: study.rootFolderId,
    namespaceFolderId: study.memoryFolderId ?? null,
    contextLabel: study.contextLabel,
    memoryScope: study.memoryScope,
  };
}

/** Rust registers one executor for all four tools; the host may split it by available services. */
export class BuiltinRetrievalExecutor implements ToolExecutor {
  /** Planned-search services; null for a web_search-only registration. */
  readonly deps: RetrievalToolDeps | null;
  readonly web: boolean;
  constructor(deps: RetrievalToolDeps | null, web = true) { this.deps = deps; this.web = web; }
  name(): string { return 'BuiltinRetrievalExecutor'; }
  canHandle(name: string): boolean {
    const tool = stripToolNamespace(name);
    if (tool === 'web_search') return this.web;
    return this.deps !== null && ['rag_search', 'multimodal_search', 'unified_search'].includes(tool);
  }
  private planned(): RetrievalToolDeps { return this.deps ?? fail('planned retrieval services not available'); }
  sensitivityLevel(_name: string): 'low' { return 'low'; }
  concurrencyClass(_name: string): 'read_only' { return 'read_only'; }

  private resolveTurnState(ctx: RetrievalToolContext): ResolvedRetrievalTurnState {
    if (ctx.study_context_resolution !== undefined && ctx.study_context_resolution !== null) {
      if (ctx.study_context_resolution.kind === 'unavailable') {
        return {
          unavailable: true,
          folderScope: [],
          mountedResourceIds: [],
          memoryScope: {
            sessionId: ctx.session_id,
            messageId: ctx.message_id,
            spaceId: null,
            memoryScope: 'global_only',
            unavailable: true,
            unavailableReason: ctx.study_context_resolution.reason,
          },
        };
      }
      const sc = ctx.study_context_resolution.value;
      const kbRestricted = sc.kbRestricted ?? (sc.spaceId !== null || sc.folderIds.length > 0);
      return {
        unavailable: false,
        folderScope: kbRestricted ? sc.folderIds : null,
        mountedResourceIds: sc.mountedResourceIds ?? [],
        memoryScope: toMemoryOperationScope(ctx, sc),
      };
    }

    if (ctx.study_context !== undefined && ctx.study_context !== null) {
      const sc = ctx.study_context;
      const kbRestricted = sc.kbRestricted ?? (sc.spaceId !== null || sc.folderIds.length > 0);
      return {
        unavailable: false,
        folderScope: kbRestricted ? sc.folderIds : null,
        mountedResourceIds: sc.mountedResourceIds ?? [],
        memoryScope: toMemoryOperationScope(ctx, sc),
      };
    }

    const database = ctx.services.get('vfsDatabase');
    if (ctx.chat_v2_db === null || !database || typeof database.getConnSafe !== 'function') {
      return { unavailable: false, folderScope: null, mountedResourceIds: [], memoryScope: undefined };
    }

    const resolveStudyCtx = this.planned().scope.resolveTurnStudyContext;
    if (resolveStudyCtx !== undefined) {
      const resolution = resolveStudyCtx(ctx.chat_v2_db, ctx.session_id);
      if (resolution.kind === 'resolved') {
        const sc = resolution.value;
        const kbRestricted = sc.kbRestricted ?? (sc.spaceId !== null || sc.folderIds.length > 0);
        return {
          unavailable: false,
          folderScope: kbRestricted ? sc.folderIds : null,
          mountedResourceIds: sc.mountedResourceIds ?? [],
          memoryScope: toMemoryOperationScope(ctx, sc),
        };
      }
      if (resolution.reason !== 'session_not_found') {
        return {
          unavailable: true,
          folderScope: [],
          mountedResourceIds: [],
          memoryScope: {
            sessionId: ctx.session_id,
            messageId: ctx.message_id,
            spaceId: null,
            memoryScope: 'global_only',
            unavailable: true,
            unavailableReason: resolution.reason,
          },
        };
      }
    }

    const legacyScope = this.planned().scope.loadSessionRagScope(ctx.chat_v2_db, ctx.session_id);
    if (legacyScope === null) {
      return { unavailable: false, folderScope: null, mountedResourceIds: [], memoryScope: undefined };
    }
    const expanded = expandSessionRagFolderScopeWithConn(
      database.getConnSafe(),
      toolVfsRepos(ctx.services),
      legacyScope,
    );
    return { unavailable: false, folderScope: expanded, mountedResourceIds: [], memoryScope: undefined };
  }

  applySessionScope(ctx: RetrievalToolContext, model: string[] | null): string[] | null {
    const turnState = this.resolveTurnState(ctx);
    if (turnState.unavailable) return [];
    return scopeFolderIds(turnState.folderScope, model);
  }
  private allMemoryFolderIds(ctx: Context): Set<string> {
    try {
      const root = this.planned().memory.getRootFolderId();
      const database = ctx.get('vfsDatabase');
      if (database === undefined || typeof database.getConnSafe !== 'function') return new Set();
      return allMemoryFolderIdsWithConn(database.getConnSafe(), toolVfsRepos(ctx), root);
    } catch { return new Set(); }
  }
  memoryResourceIds(ctx: Context): Set<string> {
    try {
      const database = ctx.get('vfsDatabase');
      if (database === undefined || typeof database.getConnSafe !== 'function') return new Set();
      const folders = [...this.allMemoryFolderIds(ctx)];
      if (folders.length === 0) return new Set();
      return memoryNoteResourceIdsWithConn(database.getConnSafe(), folders);
    } catch { return new Set(); }
  }
  private resolveNoteEntities(ctx: Context, resourceIds: readonly string[]): Map<string, NoteEntityPlacement[]> {
    try {
      const database = ctx.get('vfsDatabase');
      if (database === undefined || typeof database.getConnSafe !== 'function') return new Map();
      return resolveNoteEntitiesForResourcesWithConn(database.getConnSafe(), resourceIds);
    } catch { return new Map(); }
  }
  private sharedCrossFolderNoteResources(ctx: Context, allowedFolders: readonly string[]): string[] {
    try {
      const database = ctx.get('vfsDatabase');
      if (database === undefined || typeof database.getConnSafe !== 'function') return [];
      return sharedCrossFolderNoteResourceIdsWithConn(database.getConnSafe(), allowedFolders);
    } catch { return []; }
  }
  private spotlightUntrustedWebSources(ctx: Context, sources: SourceInfo[]): SourceInfo[] {
    if (sources.length === 0) return sources;
    const trustCache = new Map<string, { untrusted: boolean; sourceUrl: string | null }>();
    const database = ctx.get('vfsDatabase');
    const conn = database !== undefined && typeof database.getConnSafe === 'function' ? database.getConnSafe() : null;
    const repos = conn !== null ? (() => {
      try { return toolVfsRepos(ctx); }
      catch (error) {
        ctx.logger.debug('[BuiltinRetrievalExecutor] vfsRepos unavailable for trust_origin check: %s', detail(error));
        return null;
      }
    })() : null;

    const lookupTrust = (resourceId: string): { untrusted: boolean; sourceUrl: string | null } => {
      const cached = trustCache.get(resourceId);
      if (cached !== undefined) return cached;
      let result: { untrusted: boolean; sourceUrl: string | null } = { untrusted: false, sourceUrl: null };
      if (conn !== null && repos !== null) {
        try {
          const row = repos.resources.getResource(conn, resourceId)
            ?? repos.resources.getBySourceId(conn, resourceId);
          const rawMeta = row !== null
            ? ((row as unknown as { metadataJson?: unknown; metadata?: unknown }).metadataJson
              ?? (row as unknown as { metadata?: unknown }).metadata)
            : null;
          const metaObj = typeof rawMeta === 'string'
            ? (JSON.parse(rawMeta) as Record<string, unknown>)
            : (rawMeta !== null && typeof rawMeta === 'object' && !Array.isArray(rawMeta) ? rawMeta as Record<string, unknown> : null);
          const extraRaw = metaObj?.extra;
          const extraObj = extraRaw !== null && typeof extraRaw === 'object' && !Array.isArray(extraRaw)
            ? (extraRaw as Record<string, unknown>)
            : null;
          const trust = extraObj?.trust_origin ?? extraObj?.trustOrigin ?? metaObj?.trust_origin ?? metaObj?.trustOrigin;
          if (trust === 'web_untrusted') {
            const sourceUrl = (typeof extraObj?.sourceUrl === 'string' && extraObj.sourceUrl)
              || (typeof extraObj?.source_url === 'string' && extraObj.source_url)
              || (typeof metaObj?.source === 'string' && metaObj.source)
              || null;
            result = { untrusted: true, sourceUrl };
          }
        } catch (error) {
          ctx.logger.debug('[BuiltinRetrievalExecutor] trust_origin check failed for %s: %s', resourceId, detail(error));
        }
      }
      trustCache.set(resourceId, result);
      return result;
    };

    const randomNonce = (): string => {
      const bytes = new Uint8Array(6);
      if (typeof globalThis.crypto?.getRandomValues === 'function') {
        globalThis.crypto.getRandomValues(bytes);
      } else {
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
      }
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    };
    const escapeAttr = (value: string): string =>
      value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const fmBlockRe = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
    const fmUntrustedRe = /^\s*trust_origin\s*:\s*['"]?web_untrusted['"]?\s*$/m;
    const fmUrlRe = /^\s*(?:source_url|source|url)\s*:\s*['"]?([^'"\r\n]+)['"]?\s*$/m;

    return sources.map((source) => {
      const meta = objectOf(source.metadata);
      if (meta.sourceType === 'memory') return source;
      if (typeof source.snippet !== 'string' || source.snippet.length === 0) return source;
      const resId = stringOf(meta.resourceId) ?? stringOf(meta.sourceId);
      const fromMeta = resId !== null ? lookupTrust(resId) : { untrusted: false, sourceUrl: null };
      const fmMatch = fmBlockRe.exec(source.snippet);
      const fromFrontmatter = fmMatch !== null && fmUntrustedRe.test(fmMatch[1]!);
      if (!fromMeta.untrusted && !fromFrontmatter) return source;
      const fmUrl = fmMatch ? fmUrlRe.exec(fmMatch[1]!)?.[1]?.trim() ?? null : null;
      const sourceAttr = fromMeta.sourceUrl ?? fmUrl ?? source.url ?? resId ?? 'saved_webpage';
      const nonce = randomNonce();
      const safeSnippet = source.snippet
        .replace(/<\s*untrusted_web_content\b/gi, '&lt;untrusted_web_content')
        .replace(/<\/\s*untrusted_web_content\b/gi, '&lt;/untrusted_web_content');
      const wrapped = `<untrusted_web_content nonce="${nonce}" source="${escapeAttr(sourceAttr)}" kind="saved_webpage">\n`
        + `---UNTRUSTED_BOUNDARY_${nonce}---\n`
        + `${safeSnippet}\n`
        + `---/UNTRUSTED_BOUNDARY_${nonce}---\n`
        + '</untrusted_web_content>';
      return {
        ...source,
        snippet: wrapped,
        metadata: { ...meta, trustOrigin: 'web_untrusted' },
      };
    });
  }
  async memorySources(
    query: string,
    topK: number,
    ctx: RetrievalToolContext,
    memoryScope?: MemoryOperationScope,
    signal = ctx.cancellation_token,
  ): Promise<[SourceInfo[], RetrievalRouteFailure | null, (() => boolean)?]> {
    if (memoryScope?.unavailable) return [[], null];
    const count = Math.min(10, Math.max(3, Math.floor(topK / 2)));
    let results: MemorySearchResult[];
    const cancelled = 'memory route cancelled during unified search';
    try {
      results = await cancellable(
        () => memoryScope === undefined
          ? this.planned().memory.search(query, count, signal)
          : this.planned().memory.search(query, count, signal, memoryScope),
        ctx.cancellation_token,
        cancelled,
        () => ctx.services.logger.info('[BuiltinRetrievalExecutor] memory route cancelled during unified search'),
      );
    } catch (error) {
      if (ctx.cancellation_token?.aborted && detail(error) === cancelled) return [[], null];
      ctx.services.logger.warn('[BuiltinRetrievalExecutor] Unified memory route failed: %s', detail(error));
      return [[], { routeId: 'memory:unified', profileId: null, dimension: null, error: detail(error), timedOut: false, queryDerivation: null }];
    }
    const memory = this.planned().memory;
    const current = () => !ctx.isCancelled() && (memory.isCurrent?.(results) ?? true)
      && canCompressMemory(ctx, this.planned().scope, memoryScope);
    if (!current()) return [[], null];
    const compressed = await memory.compress(query, results);
    if (!current()) return [[], null];
    const revisions = new Map(results.map(row => [row.noteId, row.updatedAt]));
    const sources: SourceInfo[] = compressed.map(row => {
      const ids = row.noteId === null ? row.sourceNoteIds : [row.noteId];
      const updates = ids.flatMap(noteId => {
        const updatedAt = revisions.get(noteId);
        return updatedAt ? [{ noteId, updatedAt }] : [];
      });
      return { title: row.noteTitle, url: null, snippet: row.chunkText, score: Math.fround(row.score),
        metadata: { sourceType: 'memory', noteId: row.noteId, folderPath: row.folderPath,
          ...(updates.length ? { sourceUpdates: updates } : {}),
          ...(row.sourceNoteIds.length === 0 ? {} : { sourceNoteIds: row.sourceNoteIds }) } };
    });
    ctx.services.logger.debug('[BuiltinRetrievalExecutor] Memory route in unified search: %d results (compressed)', results.length);
    return [completeMemorySources(sources), null, current];
  }
  async executePlanned(
    call: ToolCall, ctx: RetrievalToolContext, toolName: string, onStarted?: (kind: 'rag' | 'web_search' | null) => void,
  ): Promise<Record<string, unknown>> {
    if (ctx.isCancelled()) return fail('Unified retrieval cancelled before start');
    const args = objectOf(call.arguments);
    const str = (...keys: string[]) => {
      for (const key of keys) { const value = stringOf(args[key]); if (value !== null && rustTrim(value) !== '') return rustTrim(value); }
      return null;
    };
    const vec = (...keys: string[]): string[] | null => {
      for (const key of keys) { const value = args[key]; if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string'); }
      return null;
    };
    const query = str('queryText', 'query_text', 'query'), image = str('queryImageBase64', 'query_image_base64'), mime = str('queryImageMediaType', 'query_image_media_type');
    const explicitMode = str('queryMode', 'query_mode')?.replace(/[A-Z]/g, ch => ch.toLowerCase());
    if (explicitMode !== undefined && !['text', 'image', 'mixed'].includes(explicitMode)) return fail(`Unsupported queryMode: ${explicitMode}`);
    const mode: QueryModality = explicitMode as QueryModality | undefined ?? (image !== null ? query !== null ? 'mixed' : 'image' : 'text');
    const turnState = this.resolveTurnState(ctx);
    const folderIds = turnState.unavailable ? [] : scopeFolderIds(turnState.folderScope, vec('folder_ids', 'folderIds'));
    const resourceIds = vec('resource_ids', 'resourceIds'), resourceTypes = vec('resource_types', 'resourceTypes');
    const topK = Math.min(toolName === 'unified_search' ? 30 : 100, Math.max(1, uint(first(args, 'top_k', 'topK')) ?? ctx.rag_top_k ?? 10));
    const maxPerResource = uint(first(args, 'max_per_resource', 'maxPerResource')) ?? 0;
    const rawRerank = first(args, 'enable_reranking', 'enableReranking');
    const enableRerank = typeof rawRerank === 'boolean' ? rawRerank : ctx.rag_enable_reranking ?? true;
    ctx.emitter.emitStart('rag', ctx.message_id, ctx.block_id, {
      toolCallId: call.id, query, queryMode: mode, hasQueryImage: image !== null,
      folderIds, resourceIds, resourceTypes, source: toolName,
    }, null);
    onStarted?.('rag');
    const start = performance.now();
    if (!ctx.services.get('vfsDatabase')) return fail('VFS database not available');
    if (!ctx.services.get('llm')) return fail('LLM manager not available');

    const multimodal = plannedSearchScope(toolName) === 'multimodal_only';
    const retrieval = ctx.services.get('retrievalCancellable') as CancellableRetrievalPort;
    const querySignal = retrieval.createQuerySignal?.(ctx.cancellation_token) ?? ctx.cancellation_token;
    const emptyAuthorizedKb = turnState.unavailable || (folderIds !== null && folderIds.length === 0)
      || (resourceIds !== null && resourceIds.length === 0);

    let rawHits: UnifiedRetrievalResponse['result']['hits'] = [];
    const failures: RetrievalRouteFailure[] = [];
    let retrievalPlan: UnifiedRetrievalResponse['plan'] | null = null;
    let capabilitySnapshot: UnifiedRetrievalResponse['capabilitySnapshot'] | null = null;

    if (!emptyAuthorizedKb) {
      const request = { queryText: query, queryImageBase64: image, queryImageMediaType: mime, queryModality: mode, topK, folderIds, resourceIds, resourceTypes };
      const response = await cancellable(() => multimodal ? retrieval.searchMultimodal(request, ctx.cancellation_token) : retrieval.search(request, querySignal),
        ctx.cancellation_token, multimodal ? 'Multimodal retrieval cancelled during execution' : 'Unified retrieval cancelled during execution');
      rawHits = [...response.result.hits];
      failures.push(...response.result.failures);
      retrievalPlan = response.plan;
      capabilitySnapshot = response.capabilitySnapshot;

      if (!multimodal && folderIds !== null && folderIds.length > 0) {
        let sharedResourceIds = this.sharedCrossFolderNoteResources(ctx.services, folderIds);
        if (resourceIds !== null && sharedResourceIds.length > 0) {
          const requestedSet = new Set(resourceIds);
          sharedResourceIds = sharedResourceIds.filter(id => requestedSet.has(id));
        }
        if (sharedResourceIds.length > 0) {
          const sharedReq = { ...request, folderIds: null, resourceIds: sharedResourceIds };
          const sharedResp = await cancellable(
            () => retrieval.search(sharedReq, querySignal),
            ctx.cancellation_token,
            'Unified retrieval cancelled during execution',
          );
          const seenHitKeys = new Set(
            rawHits.map(h => `${h.hit.identity.resourceId}|${h.hit.identity.chunkIndex ?? ''}|${h.hit.identity.pageIndex ?? ''}`),
          );
          for (const extra of sharedResp.result.hits) {
            const key = `${extra.hit.identity.resourceId}|${extra.hit.identity.chunkIndex ?? ''}|${extra.hit.identity.pageIndex ?? ''}`;
            if (!seenHitKeys.has(key)) {
              seenHitKeys.add(key);
              rawHits.push(extra);
            }
          }
        }
      }
    }

    let normalizedCount = 0;
    let sources: SourceInfo[] = rawHits.map(fused => {
      // Value::get picks the first existing key even if its value is null.
      const raw = Object.hasOwn(fused, 'normalizedScore') ? fused.normalizedScore : fused.rerankScore;
      const normalized = typeof raw === 'number' ? raw : null;
      if (normalized !== null) normalizedCount++;
      const hit = fused.hit;
      const sourceType = hit.blobHash !== null || fused.provenance.some(p => p.routeKind === 'multimodal_image' || p.routeKind === 'multimodal_text') ? 'multimodal_search' : 'text_search';
      const meta: Record<string, unknown> = { resourceType: hit.resourceType, resourceId: hit.identity.resourceId,
        sourceId: hit.sourceId, chunkIndex: hit.identity.chunkIndex, pageIndex: hit.identity.pageIndex,
        blobHash: hit.blobHash, folderId: hit.folderId, sourceType, imageUrl: hit.imageUrl,
        imageCitation: hit.imageUrl === null ? null : `![Page ${(hit.identity.pageIndex ?? 0) + 1}](${hit.imageUrl})`,
        rrfScore: fused.rrfScore, normalizedScore: normalized, retrievalProvenance: fused.provenance };
      if (hit.identity.timeRange != null) { meta.timeRange = hit.identity.timeRange; meta.mediaCitation = mediaCitation(hit.sourceId ?? hit.identity.resourceId, hit.identity.timeRange.startMs); }
      // Keep raw RRF evidence in metadata. Apply the same edition position
      // score as desktop search until a configured provider replaces it.
      return { title: hit.title, url: hit.imageUrl, snippet: hit.text,
        score: Math.fround(fused.rerankScore ?? normalized ?? fused.rrfScore), metadata: meta };
    });
    const normalized = rawHits.length > 0 && normalizedCount === rawHits.length;
    let includeMemory = !turnState.unavailable && toolName === 'unified_search' && ctx.memory_enabled
      && args.include_memory !== false && query !== null;
    if (sources.length > 0) {
      const memoryFolders = this.allMemoryFolderIds(ctx.services);
      const hitResourceIds = sources.flatMap(source => {
        const id = stringOf(objectOf(source.metadata).resourceId);
        return id === null ? [] : [id];
      });
      const noteEntities = this.resolveNoteEntities(ctx.services, hitResourceIds);
      const allowedKbFolderSet = folderIds === null ? null : new Set(folderIds);
      const mountedResourceSet = new Set(turnState.mountedResourceIds);
      const expandedSources: SourceInfo[] = [];
      const seenEntityChunk = new Set<string>();
      for (const source of sources) {
        const meta = objectOf(source.metadata);
        const resId = stringOf(meta.resourceId);
        if (resId !== null && noteEntities.has(resId)) {
          const entities = noteEntities.get(resId)!;
          for (const entity of entities) {
            if (entity.folderId !== null && memoryFolders.has(entity.folderId)) continue;
            if (
              allowedKbFolderSet !== null
              && !(entity.folderId !== null && allowedKbFolderSet.has(entity.folderId))
              && !mountedResourceSet.has(resId)
            ) {
              continue;
            }
            const dedupKey = `${entity.noteId}|${meta.chunkIndex ?? ''}|${meta.pageIndex ?? ''}`;
            if (seenEntityChunk.has(dedupKey)) continue;
            seenEntityChunk.add(dedupKey);
            expandedSources.push({
              ...source,
              title: entity.title || source.title,
              metadata: {
                ...meta,
                resourceType: 'note',
                sourceId: entity.noteId,
                folderId: entity.folderId,
                boundNoteHash: entity.resourceHash,
              },
            });
          }
          continue;
        }
        const folderId = stringOf(meta.folderId);
        if (folderId !== null && memoryFolders.has(folderId)) continue;
        expandedSources.push(source);
      }
      sources = expandedSources;
    }
    const validate = (rows: SourceInfo[]) =>
      currentScopedSources(ctx, this.planned().scope, turnState.memoryScope, folderIds, resourceIds, rows, turnState.mountedResourceIds);
    if (turnState.memoryScope && sources.some(row => objectOf(row.metadata).resourceType !== 'note')) {
      sources = validate(sources); // pin live file/exam revisions before any asynchronous work
    }
    const requested = enableRerank && sources.length > 0;
    let applied = false;
    let textReranked = false;
    if (requested) {
      const kind = selectRerankerKind(mode, sources);
      const outcome = kind === 'text'
        ? query === null ? skippedRerank(sources, topK) : await textRerankSources(query, sources, topK, this.planned().reranker, ctx.services.logger, validate)
        : await vlRerankSources(query, image, mime, sources, topK, this.planned().reranker, ctx.services, ctx.cancellation_token, validate);
      sources = outcome.sources; applied = outcome.applied;
      textReranked = applied && kind === 'text';
      if (outcome.failure !== null) failures.push({ routeId: `rerank:${kind}`, profileId: null, dimension: null, error: outcome.failure, timedOut: false, queryDerivation: null });
    } else sources = sources.slice(0, topK);
    sources = applyScoreThresholds(sources, applied || normalized ? .3 : null, .5);
    // Only reorder accepted results. A matching edition must not bypass the
    // external provider's score cut or the existing top-K index validation.
    if (query && textReranked) {
      sources = rankScoredEditions(query, sources, row => ({
        title: row.title ?? null, text: row.snippet ?? '', resourceId: stringOf(objectOf(row.metadata).resourceId) ?? undefined,
      }));
    }
    if (maxPerResource > 0) {
      const counts = new Map<string, number>();
      sources = sources.filter(source => {
        const meta = objectOf(source.metadata);
        const id = stringOf(meta.sourceId) ?? stringOf(meta.resourceId) ?? '';
        const count = counts.get(id) ?? 0;
        if (count >= maxPerResource) return false;
        counts.set(id, count + 1); return true;
      });
    }
    const readAll = args.read_all_notes === true;
    if (readAll && !multimodal && mode === 'text' && image === null && query && uint(args.top_k) === topK
        && Array.isArray(args.folder_ids) && args.folder_ids.length === 1 && folderIds?.length === 1
        && args.folder_ids[0] === folderIds[0] && !Object.hasOwn(args, 'folderIds')
        && !Object.hasOwn(args, 'resource_ids') && !Object.hasOwn(args, 'resourceIds')
        && Array.isArray(args.resource_types) && args.resource_types.length === 1 && args.resource_types[0] === 'note'
        && resourceIds === null && turnState.folderScope && turnState.memoryScope) {
      const full = readSmallFolder(ctx, { query, toolName, folderIds, resourceIds,
        authority: turnState.memoryScope, scope: this.planned().scope }, sources, topK);
      if (full) { sources = full; includeMemory = false; }
    }
    if (!readAll && !includeMemory && !multimodal && mode === 'text' && topK === 3 && sources.length === 3
        && query && folderIds?.length && turnState.folderScope && turnState.memoryScope
        && (resourceTypes === null || resourceTypes.includes('note'))) {
      sources = routeTitleLink(ctx, { query, toolName, folderIds, resourceIds,
        authority: turnState.memoryScope, scope: this.planned().scope }, sources);
    }
    if (includeMemory) {
      const [memory, failure, current] = await this.memorySources(query!, topK, ctx, turnState.memoryScope, querySignal);
      if (failure !== null) failures.push(failure);
      if (memory.length > 0 && current?.()) {
        sources = dedupKbAgainstMemory(sources, memory, ctx.services.logger);
        const reserved = Math.min(memory.length, 3, sources.length ? topK - 1 : topK), kbSlots = Math.max(0, topK - reserved), kbActual = Math.min(sources.length, kbSlots);
        sources = [...sources.slice(0, kbActual), ...memory.slice(0, Math.min(reserved + Math.max(0, kbSlots - kbActual), memory.length, topK))];
      }
    }
    sources = validate(sources);
    sources = this.spotlightUntrustedWebSources(ctx.services, sources);
    const numbered = buildNumberedSources(sources, ctx.services.chatPipeline.citationLedgerForReply(ctx.session_id, ctx.message_id, ctx.variant_id), includeMemory);
    if (numbered.some(row => typeof row.resourceId === 'string')) {
      attachRetrievalEvidence(toolVfsDatabase(ctx.services).getConnSafe(), numbered);
    }
    const durationMs = elapsed(start), rerank = { requested, applied };
    const shared = { sources: numbered, count: sources.length, durationMs, source: toolName, routeFailures: failures, rerank,
      retrievalPlan, capabilitySnapshot,
      coverageHint: (includeMemory ? MEMORY_SCHEDULE_GUIDE : '本次结果不含个人记忆。若还需核对本人的日常安排且允许查记忆，请用 memory_search。resource_list 和 resource_search 不含个人记忆。') +
        '先选同一期、同一组的原始要求，再按对应编号应用更正。“不变”只沿用该期该组的字段。其他年份或组别的规定（含份数）不补入当前答案。证据完整就直接引用。只找到首版或另指更正时，用编号、调整文件名或更名后的标题补查缺项，文档检索传 include_memory=false。' +
        (includeMemory ? '记忆只能用 builtin-memory_read({"note_id":"该条 note_id 的值"}) 读取，禁止把记忆 ID 交给 resource_read。' : '') +
        '普通文档需要全文时用 readResourceId 调 resource_read，版本仍不明时用 resource_list 核对目录。仅使用本轮同一来源的 citationTag。直读的新资料没有对应编号时用《标题》注明出处，禁止自编编号。' };
    ctx.emitter.emitEnd('rag', ctx.block_id, { ...shared, queryMode: mode }, null);
    onStarted?.(null);
    ctx.services.logger.debug("[BuiltinRetrievalExecutor] Planned search '%s' completed: %d sources in %dms (rerank_applied=%s)", toolName, sources.length, durationMs, applied);
    const zh = includeMemory
      ? '在被支撑句子后紧跟 [知识库-N]/[图片-N]/[记忆-N]（编号本次回复内全局一致，重复检索到的同一来源编号不变）。页面图片用 [知识库-N:图片]/[图片-N:图片]。PDF 页码引用 [PDF@sourceId:pageNumber] 必须使用 1-based 的 pageNumber 字段（切勿使用 0-based 的 pageIndex）。读全文用 readResourceId→builtin-resource_read，读完整记忆用 noteId→builtin-memory_read（压缩摘要条目 noteId 为 null，改用 sourceNoteIds 中的真实 ID）。禁止输出 URL、文件路径或 Markdown 图片。'
      : '在被支撑句子后紧跟 [知识库-N]/[图片-N]（编号本次回复内全局一致，重复检索到的同一来源编号不变）。页面图片用 [知识库-N:图片]/[图片-N:图片]。PDF 页码引用 [PDF@sourceId:pageNumber] 必须使用 1-based 的 pageNumber 字段（切勿使用 0-based 的 pageIndex）。读全文用 readResourceId→builtin-resource_read。禁止输出 URL、文件路径或 Markdown 图片。';
    const en = includeMemory
      ? 'Append [知识库-N], [图片-N], or [记忆-N] right after each supported claim; N is stable across searches within this reply. Use [知识库-N:图片]/[图片-N:图片] to render page images. For PDF page citations [PDF@sourceId:pageNumber], always use the 1-based pageNumber field (never the 0-based pageIndex). Read full docs via readResourceId with builtin-resource_read; full memories via noteId with builtin-memory_read (compressed memory entries have a null noteId; use the real IDs in sourceNoteIds instead). Never output URLs, file paths, or Markdown images.'
      : 'Append [知识库-N] or [图片-N] right after each supported claim; N is stable across searches within this reply. Use [知识库-N:图片]/[图片-N:图片] to render page images. For PDF page citations [PDF@sourceId:pageNumber], always use the 1-based pageNumber field (never the 0-based pageIndex). Read full docs via readResourceId with builtin-resource_read. Never output URLs, file paths, or Markdown images.';
    const mediaGuide = sources.some(source => Object.hasOwn(objectOf(source.metadata), 'mediaCitation'))
      ? ' 音视频命中用其 mediaCitation（[媒体@id:mm:ss]）标注时间点 / Cite media hits with their mediaCitation.' : '';
    return with_localized_message({ success: true, ...shared, citationGuide: `${zh} / ${en}${mediaGuide} ${shared.coverageHint}` } as unknown as JsonValue,
      'chat.tools.retrieval.unified_citation_guide', { sourceTypes: includeMemory ? ['knowledge', 'image', 'memory'] : ['knowledge', 'image'] }, zh, en);
  }
  async executeWeb(
    call: ToolCall, ctx: RetrievalToolContext, onStarted?: (kind: 'rag' | 'web_search' | null) => void,
  ): Promise<Record<string, unknown>> {
    if (ctx.isCancelled()) return fail('Web search cancelled before start');
    const args = objectOf(call.arguments), query = stringOf(args.query);
    if (query === null) return fail("Missing 'query' parameter");
    let engine = stringOf(args.engine);
    const topK = uint(args.top_k) ?? 5;
    const web = ctx.services.get('webSearch') as CancellableWebSearchPort;
    // Rust loads env/file config and applies DB overrides before the start event.
    const config = await cancellable(
      () => web.loadConfig(ctx.services.get('settings') ?? null, ctx.cancellation_token ?? undefined),
      ctx.cancellation_token, 'Web search cancelled before search');
    let selected: string[] = [];
    try {
      const raw = ctx.services.get('settings')?.get('session.selected_search_engines');
      if (raw != null) { selected = raw.split(',').map(rustTrim).filter(s => s !== ''); ctx.services.logger.debug('[BuiltinRetrievalExecutor] User selected engines: %o', selected); }
    } catch {
      // Rust `if let Ok(Some(...))` ignores a setting read failure.
      selected = [];
    }
    if (engine === null && selected.length > 0) { engine = selected[0]!; ctx.services.logger.info('[BuiltinRetrievalExecutor] Using user-selected engine: %s', engine); }
    ctx.emitter.emitStart('web_search', ctx.message_id, ctx.block_id, { toolCallId: call.id, query, engine }, null);
    onStarted?.('web_search');
    const start = performance.now();
    const input = { query, top_k: topK, engine, site: null, time_range: null, start: null, force_engine: null };
    if (ctx.isCancelled()) return fail('Web search cancelled before search');
    const signal = ctx.cancellation_token ?? new AbortController().signal;
    const result = await cancellable(() => web.doSearch(config, input, signal), ctx.cancellation_token, 'Web search cancelled during execution',
      () => ctx.services.logger.info('[BuiltinRetrievalExecutor] Web search cancelled'));
    const durationMs = elapsed(start);
    if (!result.ok) {
      const error = result.error === undefined ? 'Web search failed' : typeof result.error === 'string' ? result.error : JSON.stringify(result.error);
      onStarted?.(null);
      ctx.emitter.emitError('web_search', ctx.block_id, error, null); return fail(error);
    }
    const sources = (result.citations ?? []).map((source, index) => ({ index: index + 1, citationTag: `[搜索-${index + 1}]`, typeIndex: index + 1,
      title: source.fileName, url: source.documentId, snippet: source.chunkText, score: Math.fround(source.score), source_type: 'web_search' }));
    ctx.emitter.emitEnd('web_search', ctx.block_id, { sources, count: sources.length, durationMs }, null);
    onStarted?.(null);
    ctx.services.logger.debug('[BuiltinRetrievalExecutor] Web search completed: %d sources in %dms', sources.length, durationMs);
    const zh = '回答时请使用 [搜索-N] 格式引用对应来源，如 [搜索-1]、[搜索-2] 等。引用标记应紧跟在引用内容之后。';
    const en = 'Cite each matching source as [搜索-N], such as [搜索-1] or [搜索-2], immediately after the supported claim.';
    return with_localized_message({ success: true, sources, count: sources.length, durationMs, citationGuide: `${zh} / ${en}` },
      'chat.tools.retrieval.web_citation_guide', { sourceType: 'web' }, zh, en);
  }
  executeMemory(ctx: RetrievalToolContext): Record<string, unknown> {
    ctx.services.logger.warn('[BuiltinRetrievalExecutor] memory_search is deprecated, use builtin-memory_search instead');
    const result = with_localized_message({ deprecated: true }, 'chat.tools.retrieval.memory_search_deprecated',
      { replacementTool: 'builtin-memory_search' }, '请使用 builtin-memory_search 工具（由 MemoryToolExecutor 处理）', 'Use builtin-memory_search instead; it is handled by MemoryToolExecutor.');
    ctx.emitter.emitEnd('memory', ctx.block_id, result, null);
    return { ...result, success: false, errorCode: 'RETRIEVAL_TOOL_DEPRECATED', error: result.message };
  }
  async execute(call: ToolCall, ctx: RetrievalToolContext): Promise<ToolResultInfo> {
    const start = performance.now(), name = stripToolNamespace(call.name);
    ctx.services.logger.debug('[BuiltinRetrievalExecutor] Executing builtin tool: %s (full: %s)', name, call.name);
    let activeBlockKind: 'rag' | 'web_search' | null = null;
    const setStarted = (kind: 'rag' | 'web_search' | null) => { activeBlockKind = kind; };
    try {
      const output = shouldRouteToUnifiedSearch(name) ? await this.executePlanned(call, ctx, name, setStarted)
        : name === 'web_search' ? await this.executeWeb(call, ctx, setStarted) : name === 'memory_search' ? this.executeMemory(ctx) : fail(`Unknown builtin tool: ${name}`);
      return { toolCallId: call.id, blockId: ctx.block_id, toolName: call.name, input: call.arguments, output, success: true, durationMs: elapsed(start) };
    } catch (error) {
      const durationMs = elapsed(start);
      const localized = localizedRetrievalFailure(detail(error));
      if (activeBlockKind !== null) {
        ctx.emitter.emitError(activeBlockKind, ctx.block_id, localized, null);
      }
      return { toolCallId: call.id, blockId: ctx.block_id, toolName: call.name, input: call.arguments, output: null, success: false,
        error: localized, durationMs };
    }
  }
}
