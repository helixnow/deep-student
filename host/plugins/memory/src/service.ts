import { Service, type Context } from '@deepseek-ai/cordis';
import { isInternalMemoryVfsName, isInternalMemoryVfsNode } from '../../../../contracts/memory-vfs.ts';
import type { DatabaseHandle, SqlExecutor, TransactionScope } from '../../../platform/storage/api.ts';
import type {
  AutoExtractFrequency, BatchOperationResult, FlushApplyOptions, FlushApplyResult,
  FlushExtraction, FlushReceipt, FlushReceiptReservation, FlushReport,
  InsightJobQueue,
  MemoryAnkiDocument, MemoryConfigOutput, MemoryDecisionCompletion, MemoryExportItem,
  MemoryExtractionProvenance, MemoryListItem, MemoryOperationScope, MemoryProfileSection,
  MemoryPurpose, MemoryReadOutput, MemorySearchResult,
  MemoryService, MemoryType, MemoryWriteOutput, SmartWriteOutput, ExtractionResult,
  CompressedRetrievalMemory, MemoryCategorySummary,
} from '../api.ts';
import { chronoRfc3339 } from '../../../platform/time/index.ts';
import { MemoryConfig, evolutionIntervalMs, shouldRefreshCategories } from './config.ts';
import { hasFlushRevocation, mutationEpoch, captureTitles, digestFields, readGuard, spaceGuard } from '../repository/write-guards.ts';
import { snapshotFact } from './fact-fence.ts';
import { countActiveMemories } from '../repository/dedup-readiness.ts';
import { PromotionThrottle, runPromotionThrottled, type PromotionPassHost } from './promotion-pass.ts';
import { SemanticDedupThrottle, createSemanticDedupHost, runSemanticDedupThrottled } from './semantic-dedup.ts';
import {
  MemoryProfileStore,
  type LearnerProfileApplyOutcome, type MasteryWeakPointEvidence, type ProfileUpdateOptions,
} from './profile-store.ts';
export type { LearnerProfileApplyOutcome, ProfileUpdateOptions } from './profile-store.ts';
import type { HardRuleUpsertInput, HardRulesDocument, MemoryHardRule } from './hard-rules.ts';
import { InsightJobWorker } from './insight-worker.ts';
import { projectInsightCard, type InsightProjectionCard } from '../repository/insight-projection.ts';
import { queryAuditLogs, insertAuditLog, type AuditEntryInput } from '../repository/audit.ts';
import { completeNewRefreshWithConn, createInsightJobQueue } from '../repository/insight-jobs.ts';
import {
  addItemToFolder, buildFolderPath, createFolder, createNote, deleteNoteWithFolderItem, factTexts,
  filterAliveNoteIds, findNoteByTitle, recordInjectionPresenceNotes, recordUsedNotes, folderExists, getFolder, getFolderIdsRecursive,
  getNote, getNoteContent, getNoteLocation, getSpaceExamDate, getSpaceMemoryBinding, listActiveSpaceMemoryBindings, listCategoryNotes,
  type VfsFolder, listFoldersByParent, listItemsByFolder, listLiveNotesInFolders, listNoteIdsInFolders, markDisabled,
  markPending, nextUpdatedAt, updateNote, vfsDependencies, type MemoryVfsDependencies, type VfsNote,
} from '../repository/vfs.ts';
import {
  cacheResult, cleanupFlushReceipts as deleteFlushReceipts, clearReservation,
  getCachedResult, getFlushReceipt as readFlushReceipt,
  listFlushReceipts, renewReservation, tryReserve, type Reservation,
} from '../repository/idempotency.ts';
import { MemoryWriteStore, type WriteMode } from './write-store.ts';
import { FactDecisionBreaker, type SmartWriteSource } from './fact-decision.ts';
import type { MemoryDecisionCallOptions, MemoryDecisionRawPromptFn } from './llm-decision.ts';
import {
  decodeCategoryKey, extractMemberIds, refreshAllCategories, type CategoryRefreshHost,
} from './category-manager.ts';
import { MemorySearchStore } from './search-store.ts';
import { currentRecallRows, requiresRecallCheck } from './recall-delivery.ts';
import { compressMemoryResults } from './memory-compressor.ts';
import type { LogService } from '../../../platform/log/api.ts';
import type { NotesService } from '../../notes/api.ts';
import type { AnkiService } from '../../anki/api.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
import type { RetrievalService, VfsIndexService } from '../../vfs-index/api.ts';
import {
  MemoryDailyLogStore, type DailyLogAppendOutcome,
} from './daily-log-store.ts';
export type { DailyLogAppendOutcome } from './daily-log-store.ts';
import { MemoryExtractionStore } from './extraction-store.ts';
import {
  isProfileContentEmpty, renderLearnerProfile, type LearnerProfile, type LearnerProfileUpdate,
} from './learner-profile.ts';
import {
  EvolutionThrottle, runThrottledEvolution, type EvolutionCycleHost,
} from './evolution-cycle.ts';
import {
  ensureNoteReadableInNamespace,
  ensureNoteWritableInNamespace,
  isNoteReadableInNamespace,
  isNoteWritableInNamespace,
  isVisibleMemoryNote,
  listVisibleMemoryNotes,
  normalizeScopedRelativeFolderPath,
  owningNamespaceRootForNote,
  provisionWriteNamespaceRoot,
  resolveMemoryNamespaceReadOnly,
  SPACES_CONTAINER_TITLE,
  TAG_MESSAGE_PREFIX,
  TAG_SESSION_PREFIX,
  TAG_SPACE_PREFIX,
  type ResolvedMemoryNamespace,
  type SpaceGroupLookupResult,
} from './namespace-scope.ts';

export type { WriteMode } from './write-store.ts';

export {
  CONTENT_LIMITS, TAG_ARCHIVED, TAG_HITS_PREFIX, TAG_IMPORTANT, TAG_LAST_HIT_PREFIX,
  TAG_LAST_INJECTED_PREFIX, TAG_NEEDS_DEDUP_REVIEW, TAG_PURPOSE_PREFIX, TAG_REF_PREFIX,
  TAG_STALE, TAG_TYPE_PREFIX, PROFILE_NOTE_TITLE, SYSTEM_FOLDER_TITLE, LOG_TARGET,
  DAILY_LOG_CAS_MAX_RETRIES, TIME_DECAY_HALF_LIFE_DAYS, MAX_BATCH_ITEMS,
  computeTagWeight, extractHits, factHardRejectReason, folderJson, isDailyLogRetryable,
  isReservedSystemName, itemJson, localDateStamp, memoryTags, memoryPurposeFromTags,
  memoryTypeFromTags, normalizeFolderSegments, parseMemoryPurpose, parseMemoryType,
  purposeMatches, purposeSearchWeight, relativizeFolderPath, sameText,
  shouldDowngradeSmartMutation, typeTag, validateExpectedVersion, errorText, ctxGet,
} from './memory-utils.ts';
import {
  CONTENT_LIMITS, MAX_BATCH_ITEMS, SYSTEM_FOLDER_TITLE, PROFILE_NOTE_TITLE, LOG_TARGET,
  DAILY_LOG_CAS_MAX_RETRIES, TIME_DECAY_HALF_LIFE_DAYS, TAG_ARCHIVED, TAG_HITS_PREFIX,
  TAG_IMPORTANT, TAG_LAST_HIT_PREFIX, TAG_LAST_INJECTED_PREFIX, TAG_NEEDS_DEDUP_REVIEW,
  TAG_PURPOSE_PREFIX, TAG_REF_PREFIX, TAG_STALE, TAG_TYPE_PREFIX,
  computeTagWeight, errorText, extractHits, factHardRejectReason, folderJson,
  isDailyLogRetryable, isReservedSystemName, itemJson, localDateStamp, memoryTags,
  memoryPurposeFromTags, memoryTypeFromTags, normalizeFolderSegments, parseMemoryPurpose,
  parseMemoryType, purposeMatches, relativizeFolderPath, sameText,
  shouldDowngradeSmartMutation, typeTag, validateExpectedVersion, ctxGet,
  type AuditInput,
} from './memory-utils.ts';

export class MemoryServiceImpl extends Service implements MemoryService {
  readonly version = 1 as const;
  readonly _config: MemoryConfig;
  readonly insightJobs: InsightJobQueue;
  private profiles: MemoryProfileStore;
  private dailyLog: MemoryDailyLogStore;
  private extraction: MemoryExtractionStore;
  private searchStore: MemorySearchStore;
  private writes: MemoryWriteStore;
  private insightProjectionOwner: AnkiService | null = null;
  private readonly hostCtx: Context;
  private depsCache: MemoryVfsDependencies | null = null;
  private readonly warnedMaintenance = new Set<string>();
  readonly decisionBreaker = new FactDecisionBreaker();
  private readonly evolutionThrottle = new EvolutionThrottle();
  private readonly promotionThrottle = new PromotionThrottle();
  private readonly semanticDedupThrottle = new SemanticDedupThrottle();
  private readonly spaceEvolutionThrottles = new Map<string, EvolutionThrottle>();
  private readonly spacePromotionThrottles = new Map<string, PromotionThrottle>();
  private readonly spaceDedupThrottles = new Map<string, SemanticDedupThrottle>();
  private maintenanceChain: Promise<void> = Promise.resolve();
  /** Set while an idempotent smart write owns a transaction (note + receipt commit together). */
  private dbOverride: DatabaseHandle | null = null;
  private rootService: MemoryServiceImpl;
  private isScopedView = false;
  readonly activeScope: MemoryOperationScope | null | undefined = undefined;
  readonly namespaceKey: string | undefined = undefined;
  readonly revalidateToolScope?: () => void;

  constructor(ctx: Context) {
    super(ctx, 'memory');
    this.hostCtx = ctx;
    this.rootService = this;
    this._config = new MemoryConfig(() => this.db, () => this.deps, message => this.warn(message));
    this.insightJobs = createInsightJobQueue(() => this.db);
    this.profiles = new MemoryProfileStore(this);
    this.dailyLog = new MemoryDailyLogStore(this);
    this.extraction = new MemoryExtractionStore(this);
    this.searchStore = new MemorySearchStore(this);
    this.writes = new MemoryWriteStore(this);
    // L16 is only needed by SRS projection jobs; other memory commands may start without it.
    ctx.inject(['anki'], scoped => {
      this.insightProjectionOwner = scoped.anki;
      scoped.effect(() => () => { this.insightProjectionOwner = null; });
    });
  }

  /**
   * Returns a concurrency-safe per-operation scoped view sharing the underlying
   * database, breakers, and throttles without mutating the singleton instance.
   */
  scoped(
    scope: MemoryOperationScope | null | undefined,
    opts?: { namespaceKey?: string; revalidateToolScope?: () => void },
  ): MemoryServiceImpl {
    if (scope === undefined && opts === undefined && this.activeScope === undefined) {
      return this;
    }
    const root = this.rootService;
    const view = Object.create(MemoryServiceImpl.prototype) as MemoryServiceImpl;
    Object.assign(view, {
      version: 1 as const,
      _config: root._config,
      insightJobs: root.insightJobs,
      hostCtx: root.hostCtx,
      depsCache: null,
      warnedMaintenance: root.warnedMaintenance,
      decisionBreaker: root.decisionBreaker,
      evolutionThrottle: root.evolutionThrottle,
      promotionThrottle: root.promotionThrottle,
      semanticDedupThrottle: root.semanticDedupThrottle,
      spaceEvolutionThrottles: root.spaceEvolutionThrottles,
      spacePromotionThrottles: root.spacePromotionThrottles,
      spaceDedupThrottles: root.spaceDedupThrottles,
      dbOverride: null,
      rootService: root,
      isScopedView: true,
      activeScope: scope,
      namespaceKey: opts?.namespaceKey,
      revalidateToolScope: opts?.revalidateToolScope,
    });
    view.profiles = new MemoryProfileStore(view);
    view.dailyLog = new MemoryDailyLogStore(view);
    view.extraction = new MemoryExtractionStore(view, root.extraction);
    view.searchStore = new MemorySearchStore(view);
    view.writes = new MemoryWriteStore(view);
    return view;
  }

  get config(): MemoryConfig { return this._config; }
  get hostContext(): Context { return this.hostCtx; }
  get vfsDatabase(): DatabaseHandle { return this.hostCtx.storage.database('vfs'); }
  inOuterTransaction(): boolean { return this.dbOverride !== null; }
  withDbOverride<T>(db: DatabaseHandle, fn: () => T): T {
    const previous = this.dbOverride;
    this.dbOverride = db;
    try { return fn(); } finally { this.dbOverride = previous; }
  }
  /**
   * ARCHITECTURE 附录 A names are preferred; the legacy `@1` keys stay readable
   * until the providing lanes rename their `ctx.provide` calls.
   */
  get deps(): MemoryVfsDependencies {
    if (this.depsCache !== null) return this.depsCache;
    const notes = ctxGet(this.hostCtx, 'notes') as
      NotesService | undefined;
    const repos = ctxGet(this.hostCtx, 'vfsRepo') as
      VfsReposService | undefined;
    if (notes === undefined) throw new Error('notes service is not available');
    if (repos === undefined) throw new Error('vfsRepo service is not available');
    this.depsCache = vfsDependencies(notes, repos);
    return this.depsCache;
  }
  get db(): DatabaseHandle { return this.dbOverride ?? this.hostCtx.storage.database('vfs'); }
  warn(message: string): void {
    this.hostCtx.log.logger(LOG_TARGET).warn(message);
  }
  info(message: string): void {
    this.hostCtx.log.logger(LOG_TARGET).info(message);
  }
  debug(message: string): void {
    this.hostCtx.log.logger(LOG_TARGET).debug(message);
  }
  warnOnce(key: string, message: string): void {
    if (this.warnedMaintenance.has(key)) return;
    this.warnedMaintenance.add(key);
    this.warn(message);
  }
  /** Rust `mark_pending` is best-effort at every call site. */
  markPendingBestEffort(resourceId: string): void {
    try { markPending(this.deps, this.db, resourceId); }
    catch (error) { this.warn(`[Memory] Failed to mark pending for indexing: ${errorText(error)}`); }
  }
  markDisabledBestEffort(resourceId: string, reason: string): void {
    try { markDisabled(this.deps, this.db, resourceId, reason); }
    catch (error) { this.warn(`[Memory] Failed to mark index disabled for ${resourceId}: ${errorText(error)}`); }
  }

  getAutoExtractFrequency() { return this._config.getAutoExtractFrequency(); }
  getEvolutionTuning() { return this._config.getEvolutionTuning(); }
  isPrivacyMode() { return this._config.isPrivacyMode(); }
  isAutoCreateSubfolders() { return this._config.isAutoCreateSubfolders(); }
  getDefaultCategory() { return this._config.getDefaultCategory(); }
  setPrivacyMode(enabled: boolean) { this._config.setPrivacyMode(enabled); }
  setAutoCreateSubfolders(enabled: boolean) { this._config.setAutoCreateSubfolders(enabled); }
  setDefaultCategory(category: string) { this._config.setDefaultCategory(category); }
  setAutoExtractFrequency(frequency: AutoExtractFrequency) { this._config.setAutoExtractFrequency(frequency); }
  queryAuditLogs(limit: number, offset: number, source: string | null,
    operation: string | null, success: boolean | null) {
    return queryAuditLogs(this.db, limit, offset, source, operation, success);
  }

  // ---------------------------------------------------------------- folders

  getConfig(): MemoryConfigOutput {
    const configured = this._config.getRootFolderId();
    const folder = configured === null ? undefined : getFolder(this.db, configured);
    return {
      memoryRootFolderId: folder?.id ?? null,
      memoryRootFolderTitle: folder?.title ?? null,
      autoCreateSubfolders: this._config.isAutoCreateSubfolders(),
      defaultCategory: this._config.getDefaultCategory(),
      privacyMode: this._config.isPrivacyMode(),
      autoExtractFrequency: this._config.getAutoExtractFrequency(),
    };
  }
  setRootFolder(folderId: string): void {
    if (!folderExists(this.db, folderId)) throw new Error(`Folder not found: ${folderId}`);
    const folder = getFolder(this.db, folderId);
    if (folder !== undefined && isReservedSystemName(folder.title)) {
      throw new Error("Invalid argument 'folder_id': 记忆根目录不能使用系统保留目录（'__*'）");
    }
    this._config.setRootFolderId(folderId);
  }
  createRootFolder(title: string): string { return this._config.createRootFolder(title); }
  getOrCreateRootFolder(): string { return this._config.getOrCreateRootFolder(); }

  private lookupSpaceGroup(spaceId: string): SpaceGroupLookupResult | null {
    try {
      const scopePort = this.hostCtx.get('chatRetrievalScope');
      return scopePort?.inspectSpaceGroup?.(spaceId) ?? null;
    } catch {
      return null;
    }
  }

  resolveReadNamespace(scopeOverride?: MemoryOperationScope | null): ResolvedMemoryNamespace {
    const effectiveScope = scopeOverride !== undefined ? scopeOverride : this.activeScope;
    return resolveMemoryNamespaceReadOnly({
      deps: this.deps,
      db: this.db,
      configuredGlobalRootId: this._config.getConfiguredRootFolderIdWithRepair(),
      scope: effectiveScope,
      lookupGroup: spaceId => this.lookupSpaceGroup(spaceId),
    });
  }

  provenanceTags(): string[] {
    const scope = this.activeScope;
    if (!scope) return [];
    const tags: string[] = [];
    if (scope.spaceId && scope.spaceId.trim() !== '' && scope.memoryScope !== 'global_only' && scope.targetPool !== 'global') {
      tags.push(`${TAG_SPACE_PREFIX}${scope.spaceId.trim()}`);
    }
    if (scope.sessionId && scope.sessionId.trim() !== '') {
      tags.push(`${TAG_SESSION_PREFIX}${scope.sessionId.trim()}`);
    }
    if (scope.messageId && scope.messageId.trim() !== '') {
      tags.push(`${TAG_MESSAGE_PREFIX}${scope.messageId.trim()}`);
    }
    return tags;
  }

  extractionTargets() {
    const ns = this.resolveReadNamespace();
    const root = this.activeWriteRootId();
    if (ns.status !== 'ready' || !root) return [];
    const folders = root === ns.spaceMemoryFolderId ? ns.spaceSubtreeIds : ns.globalPoolFolderIds;
    const path = buildFolderPath(this.db, root);
    const facts = listVisibleMemoryNotes(this.db, [...folders])
      .filter(({ note }) => memoryTypeFromTags(note.tags) === 'fact'
        && !note.tags.includes(TAG_ARCHIVED) && !note.tags.includes(TAG_STALE));
    const text = factTexts(this.db, facts.map(({ note }) => note.id));
    const sessionId = this.activeScope?.sessionId?.trim();
    return facts.map(({ note, folderPath }) => ({
      title: note.title, folder: relativizeFolderPath(folderPath, path) || null,
      sameSession: !!sessionId && note.tags.includes(`${TAG_SESSION_PREFIX}${sessionId}`),
      read: () => text.get(note.id) ?? '',
    }));
  }

  captureExtractionEpoch(): (folder: string | null, title: string) => boolean {
    const ns = this.resolveReadNamespace();
    if (ns.status !== 'ready') return () => false;
    const folders = this.activeWriteRootId() === ns.spaceMemoryFolderId ? ns.spaceSubtreeIds : ns.globalPoolFolderIds;
    return captureTitles(this.db, [...folders], path => this.inspectWriteFolder(path).id ?? '');
  }

  captureFlushPolicy(scope: MemoryOperationScope | null | undefined = this.activeScope): string {
    if (!this.isPrivacyMode() && this.getAutoExtractFrequency() !== 'off') {
      const target = this.flushTarget(scope);
      if (!target.activeWriteRootId()) target.rootId();
    }
    const authorization = digestFields([readGuard(this.db, 'authority'), spaceGuard(this.db, scope?.spaceId)]);
    return authorization + '@' + mutationEpoch(this.db);
  }

  captureAuthority(): string {
    const scope = this.activeScope;
    const root = this.activeWriteRootId();
    if (root === null) throw new Error('CONFLICT(memory.fact.unavailable): 记忆空间不可用');
    return digestFields([readGuard(this.db, 'authority'), spaceGuard(this.db, scope?.spaceId), root, scope?.spaceId, scope?.workspaceId,
      scope?.targetPool, scope?.memoryScope, scope?.namespaceFolderId, this.namespaceKey]);
  }

  captureFactFence(folder: string | null | undefined, title: string): string {
    return snapshotFact(this, folder, title).stamp;
  }

  activeWriteRootId(): string | null {
    const ns = this.resolveReadNamespace();
    if (ns.status === 'unavailable') return null;
    if (ns.mode === 'unscoped' || ns.mode === 'global_only' || this.activeScope?.targetPool === 'global') {
      return ns.globalRootId;
    }
    return ns.spaceMemoryFolderId;
  }

  getSpaceMemoryFolderId(spaceId: string): string | null {
    const binding = getSpaceMemoryBinding(this.deps, this.db, spaceId);
    if (binding !== null && binding.memoryFolderId !== null && folderExists(this.db, binding.memoryFolderId)) {
      return binding.memoryFolderId;
    }
    return null;
  }

  getSpaceExamDate(spaceId: string): string | null {
    return getSpaceExamDate(this.deps, this.db, spaceId);
  }

  rootId(): string {
    return provisionWriteNamespaceRoot({
      deps: this.deps,
      db: this.db,
      vfsDatabase: this.vfsDatabase,
      inOuterTransaction: this.inOuterTransaction(),
      getOrCreateGlobalRoot: () => this._config.getOrCreateRootFolder(),
      scope: this.activeScope,
      lookupGroup: spaceId => this.lookupSpaceGroup(spaceId),
    });
  }
  private rootTitle(rootId: string): string | null { return getFolder(this.db, rootId)?.title ?? null; }
  /** A path is an untrusted hint. Authorize the actual parent before creating a child. */
  assertWriteFolder(rootId: string, folderId: string): void {
    if (!this.activeScope) return; // explicit, unscoped memory manager
    const ns = this.resolveReadNamespace();
    const scope = this.activeScope;
    const global = rootId === ns.globalRootId && ns.mode !== 'space_isolated' && scope.targetPool !== 'space';
    const space = rootId === ns.spaceMemoryFolderId && ns.mode !== 'global_only' && scope.targetPool !== 'global';
    if (ns.status !== 'ready' || !((global && ns.globalPoolFolderIds.has(folderId))
      || (space && ns.spaceSubtreeIds.has(folderId)))) {
      throw new Error('CONFLICT(memory.fact.folder): 目标目录不在当前可写记忆空间内');
    }
  }
  ensureFolder(rootId: string, path: string): string {
    // A path can fail halfway through (e.g. the VFS depth limit). Do not leave
    // the intermediate folders behind or cross an authorization change.
    if (!this.inOuterTransaction() && !this.db.inTransaction) {
      return this.vfsDatabase.transaction(tx => this.withDbOverride(tx as unknown as DatabaseHandle,
        () => this.ensureFolder(rootId, path)), { behavior: 'immediate' });
    }
    const parts = normalizeFolderSegments(path, this.rootTitle(rootId));
    let parentId = rootId;
    for (const part of parts) {
      const existing = listFoldersByParent(this.db, parentId).find(folder => folder.title.trim() === part);
      if (existing !== undefined) { parentId = existing.id; continue; }
      this.assertWriteFolder(rootId, parentId);
      if (this.activeScope && parentId === rootId && part === SPACES_CONTAINER_TITLE
        && rootId === this.resolveReadNamespace().globalRootId) {
        throw new Error('CONFLICT(memory.fact.folder): 不能在全局记忆中新建空间专用目录');
      }
      parentId = createFolder(this.deps, this.db, part, parentId).id;
    }
    this.assertWriteFolder(rootId, parentId);
    return parentId;
  }
  private resolveFolderId(rootId: string, path: string): string | null {
    const parts = normalizeFolderSegments(path, this.rootTitle(rootId));
    let current = rootId;
    for (const part of parts) {
      const existing = listFoldersByParent(this.db, current).find(folder => folder.title.trim() === part);
      if (existing === undefined) return null;
      current = existing.id;
    }
    return current;
  }
  validateFolderPath(path: string | null | undefined): void {
    if (path === null || path === undefined) return;
    for (const segment of normalizeFolderSegments(path, null)) {
      if (isReservedSystemName(segment)) {
        throw new Error("Invalid argument 'folder_path': 路径包含系统保留目录（'__*'）");
      }
    }
  }
  /** Do not provision model-proposed categories during retrieval or inference.
   * An empty target is identified by its normalized path until commit. */
  inspectWriteFolder(folderPath: string | null | undefined): { id: string | null; pathKey: string } {
    const rootId = this.rootId();
    const relative = normalizeScopedRelativeFolderPath(folderPath, this.db, rootId, this.activeScope);
    const path = relative || this._config.getDefaultCategory();
    const parts = normalizeFolderSegments(path, this.rootTitle(rootId));
    let id: string | null = rootId;
    for (const part of parts) {
      const next: VfsFolder | undefined = listFoldersByParent(this.db, id).find(f => f.title.trim() === part);
      if (!next) {
        this.assertWriteFolder(rootId, id);
        if (this._config.isAutoCreateSubfolders()) id = null;
        else if (relative) throw new Error('Folder not found: requested memory category');
        else id = rootId;
        break;
      }
      id = next.id;
    }
    if (id !== null) this.assertWriteFolder(rootId, id);
    return { id, pathKey: digestFields([rootId, id === rootId ? [] : parts]) };
  }
  resolveWriteTargetFolderId(folderPath: string | null | undefined, strictMissing: boolean): string {
    const rootId = this.rootId();
    const relative = normalizeScopedRelativeFolderPath(folderPath, this.db, rootId, this.activeScope);
    const explicit = !!relative;
    const path = relative || this._config.getDefaultCategory();
    if (path.trim() && this._config.isAutoCreateSubfolders()) return this.ensureFolder(rootId, path);
    const found = path.trim() ? this.resolveFolderId(rootId, path) : rootId;
    if (explicit && strictMissing && found === null) throw new Error(`Folder not found: ${folderPath}`);
    this.assertWriteFolder(rootId, found ?? rootId);
    return found ?? rootId;
  }
  isNoteInMemoryRoot(noteId: string, rootId: string): boolean {
    const location = getNoteLocation(this.db, noteId);
    if (location === undefined || location.folderId === null) return false;
    if (location.folderId === rootId) return true;
    return getFolderIdsRecursive(this.db, rootId).includes(location.folderId);
  }
  isNoteWritableInActiveScope(noteId: string): boolean {
    const ns = this.resolveReadNamespace();
    if (ns.status === 'unavailable') return false;
    const note = getNote(this.deps, this.db, noteId);
    if (note === undefined) return false;
    return isNoteWritableInNamespace(this.db, note, ns, this.activeScope?.targetPool);
  }
  ensureNoteReadable(noteId: string): VfsNote {
    return ensureNoteReadableInNamespace(this.deps, this.db, noteId, this.resolveReadNamespace());
  }
  ensureNoteWritable(noteId: string): VfsNote {
    return ensureNoteWritableInNamespace(
      this.deps,
      this.db,
      noteId,
      this.resolveReadNamespace(),
      this.activeScope?.targetPool,
    );
  }
  ensureNoteInMemoryRoot(noteId: string): VfsNote {
    return this.ensureNoteReadable(noteId);
  }
  noteRelativeFolderPath(noteId: string, ownerRootId?: string | null): string {
    const effectiveRootId = ownerRootId !== undefined
      ? ownerRootId
      : owningNamespaceRootForNote(this.db, noteId, this.resolveReadNamespace());
    if (effectiveRootId === null) return '';
    const rootPath = buildFolderPath(this.db, effectiveRootId);
    return relativizeFolderPath(getNoteLocation(this.db, noteId)?.folderPath ?? '', rootPath);
  }
  private findSystemFolderId(rootId: string): string | null {
    return listFoldersByParent(this.db, rootId).find(folder => folder.title === SYSTEM_FOLDER_TITLE)?.id ?? null;
  }
  private ensureSystemFolderId(): string {
    const rootId = this.rootId();
    const existing = this.findSystemFolderId(rootId);
    if (existing !== null) return existing;
    return createFolder(this.deps, this.db, SYSTEM_FOLDER_TITLE, rootId).id;
  }
  private findNoteInRootOrSystemByRootId(rootId: string | null, title: string): VfsNote | undefined {
    if (rootId === null) return undefined;
    const systemId = this.findSystemFolderId(rootId);
    if (systemId !== null) {
      const note = findNoteByTitle(this.db, systemId, title);
      if (note !== undefined) return note;
    }
    return findNoteByTitle(this.db, rootId, title);
  }

  // ---------------------------------------------------------------- daily log

  findDailyLogFolderId(): string | null { return this.dailyLog.findDailyLogFolderId(); }

  dailyLogSnapshot(date: string): { noteId: string; updatedAt: string; content: string } | null {
    return this.dailyLog.dailyLogSnapshot(date);
  }

  appendDailyLog(date: string, entry: string,
    beforeFirstCommit?: () => void): DailyLogAppendOutcome {
    return this.dailyLog.appendDailyLog(date, entry, beforeFirstCommit);
  }

  // ---------------------------------------------------------------- learner profile

  loadProfile(scopeOverride?: MemoryOperationScope | null): LearnerProfile | null {
    if (scopeOverride !== undefined) {
      return this.scoped(scopeOverride).profiles.loadProfile();
    }
    return this.profiles.loadProfile();
  }

  renderLearnerProfile(profile: LearnerProfile): string { return renderLearnerProfile(profile); }

  isProfileContentEmpty(profile: LearnerProfile): boolean { return isProfileContentEmpty(profile); }

  loadProfileHistory(): LearnerProfile[] { return this.profiles.loadProfileHistory(); }

  profileHistorySnapshot(): { noteId: string; updatedAt: string; content: string } | null {
    return this.profiles.profileHistorySnapshot();
  }

  applyProfileUpdate(update: LearnerProfileUpdate,
    options: ProfileUpdateOptions): LearnerProfileApplyOutcome {
    return this.profiles.applyProfileUpdate(update, options);
  }

  applyProfilePromotionUpdate(update: LearnerProfileUpdate, fingerprint: string,
    options: ProfileUpdateOptions): LearnerProfileApplyOutcome {
    return this.profiles.applyProfilePromotionUpdate(update, fingerprint, options);
  }

  /** Rust `upsert_weak_point_from_mastery` (mastery hard reflux). */
  upsertWeakPointFromMastery(concept: string, evidence: MasteryWeakPointEvidence): void {
    this.profiles.upsertWeakPointFromMastery(concept, evidence);
  }

  /** Rust `remove_weak_point_from_mastery` (mastery recovery). */
  removeWeakPointFromMastery(concept: string): void {
    this.profiles.removeWeakPointFromMastery(concept);
  }

  // ---------------------------------------------------------------- L1 hard rules & kernel budgets

  loadHardRules(): HardRulesDocument { return this.profiles.loadHardRules(); }

  upsertHardRule(
    input: HardRuleUpsertInput,
    options: Pick<ProfileUpdateOptions, 'source' | 'sessionId' | 'reason' | 'limitPolicy'>,
  ): { doc: HardRulesDocument; rule: MemoryHardRule; changed: boolean } {
    return this.profiles.upsertHardRule(input, options);
  }

  removeHardRule(
    idOrInstruction: string,
    options: Pick<ProfileUpdateOptions, 'source' | 'sessionId' | 'reason'>,
  ): { doc: HardRulesDocument; removed: MemoryHardRule | null } {
    return this.profiles.removeHardRule(idOrInstruction, options);
  }

  rollbackProfileToVersion(
    targetVersion: number,
    options: Pick<ProfileUpdateOptions, 'source' | 'sessionId' | 'reason'>,
  ): LearnerProfileApplyOutcome {
    return this.profiles.rollbackProfileToVersion(targetVersion, options);
  }

  getHardRulesMaxChars(): number { return this.profiles.getHardRulesMaxChars(); }

  getLearnerProfileKernelMaxChars(): number { return this.profiles.getLearnerProfileKernelMaxChars(); }

  setConfigValue(key: string, value: string): void { this.config.set(key, value); }

  // ---------------------------------------------------------------- read/write

  read(noteId: string): MemoryReadOutput | null { return this.writes.read(noteId); }

  /** `handlers.rs:249 memory_read` returns `get_note_folder_path` (root title included), not the relative path tools use. */
  readWithAbsoluteFolderPath(noteId: string): MemoryReadOutput | null {
    const ns = this.resolveReadNamespace();
    const note = getNote(this.deps, this.db, noteId);
    if (note === undefined || !isNoteReadableInNamespace(this.db, note, ns)) return null;
    if (ns.mode === 'unscoped' && (ns.globalRootId === null || !this.isNoteInMemoryRoot(noteId, ns.globalRootId))) return null;
    const folderPath = getNoteLocation(this.db, noteId)?.folderPath;
    if (folderPath === undefined || !isVisibleMemoryNote(note, folderPath)) return null;
    return {
      noteId, title: note.title, folderPath, updatedAt: note.updatedAt,
      content: getNoteContent(this.deps, this.db, noteId),
    };
  }

  write(folderPath: string | null | undefined, title: string, content: string,
    mode: WriteMode): MemoryWriteOutput {
    return this.writes.write(folderPath, title, content, mode);
  }

  appendById(noteId: string, title: string, content: string): MemoryWriteOutput {
    return this.writes.appendById(noteId, title, content);
  }

  /** Rust `update_by_id_with_source`; command handlers keep the default `handler` source. */
  updateById(noteId: string, title: string | null, content: string | null,
    source: 'handler' | 'tool_call' | 'semantic_dedup' = 'handler'): MemoryWriteOutput {
    return this.writes.updateById(noteId, title, content, source);
  }

  /** Rust `delete_with_source`. */
  async delete(noteId: string, source: 'handler' | 'tool_call' | 'semantic_dedup' = 'handler'): Promise<void> {
    return this.writes.delete(noteId, source);
  }

  /**
   * Rust `MemoryNoteDeleteHook::capture_delete`
   * (`dstu-memory/src/memory/delete_hook.rs:92`).
   *
   * Captures the memory context before the VFS note is soft-deleted and returns
   * a continuation that purges index artifacts and writes a handler audit row.
   * Any lookup failure means "not a memory note", matching the Rust `ok()?`
   * chain so generic note deletion is never blocked.
   */
  captureNoteDelete(noteId: string): ((tx?: TransactionScope) => void) | null {
    try {
      const ns = resolveMemoryNamespaceReadOnly({
        deps: this.deps,
        db: this.db,
        configuredGlobalRootId: this._config.getRootFolderId(),
        scope: null,
      });
      if (ns.allMemoryFolderIds.size === 0) return null;
      const note = getNote(this.deps, this.db, noteId);
      const location = getNoteLocation(this.db, noteId);
      if (note === undefined || location === undefined || location.folderId === null) return null;
      if (!ns.allMemoryFolderIds.has(location.folderId)) {
        return null;
      }
      return tx => {
        const finish = (scope: TransactionScope) => this.cleanupDeletedMemoryNote(scope, note);
        if (tx) finish(tx);
        else this.vfsDatabase.transaction(finish, { behavior: 'immediate' });
      };
    } catch (error) {
      this.warn(`[Memory] Failed to capture memory note delete context for ${noteId}: ${errorText(error)}`);
      return null;
    }
  }

  private cleanupDeletedMemoryNote(tx: TransactionScope, note: VfsNote): void {
    const { id: noteId, resourceId, title } = note;
    if (this.writes.retireUnreferencedResource(tx, resourceId)) {
      tx.afterCommit(() => { void this.writes.drainRetiredRows(); });
    }
    insertAuditLog(tx, {
      source: 'handler', operation: 'delete', success: true,
      noteId, title, contentPreview: null, folder: null, event: 'DELETE',
      confidence: null,
      reason: 'user_ui: 用户经 VFS/DSTU UI 删除记忆笔记 (vfs_delete_note)',
      sessionId: null, durationMs: null, extraJson: null,
    }, message => this.warn(message));
  }

  // ---------------------------------------------------------------- search

  /** Wait for the visible chat writes already underway, never for maintenance or indexing. */
  pendingRecall(scope: MemoryOperationScope | null | undefined): Promise<boolean> | null {
    let namespace: ResolvedMemoryNamespace | undefined;
    const pending = this.extraction.pendingWrites((root, workspace) => {
      if ((scope?.workspaceId ?? null) !== workspace) return false;
      namespace ??= this.resolveReadNamespace(scope);
      if (namespace.status !== 'ready') return false;
      if (namespace.mode === 'unscoped') return namespace.allMemoryFolderIds.has(root);
      return (namespace.mode !== 'space_isolated' && namespace.globalPoolFolderIds.has(root))
        || (namespace.mode !== 'global_only' && namespace.spaceSubtreeIds.has(root));
    });
    if (!pending.length) return null;
    const policy = () => [this._config.getWriteEpoch(), spaceGuard(this.db, scope?.spaceId)];
    const [epoch, space] = policy();
    return Promise.all(pending).then(() => {
      const [nextEpoch, nextSpace] = policy();
      if (epoch !== nextEpoch || space !== nextSpace || this.isPrivacyMode()) return false;
      const live = this.resolveReadNamespace(scope);
      return live.status === 'ready' && live.mode === namespace?.mode && live.spaceId === namespace.spaceId
        && live.globalRootId === namespace.globalRootId && live.spaceMemoryFolderId === namespace.spaceMemoryFolderId;
    });
  }

  /** Rust `MemoryService::search` (user retrieval purpose). */
  async search(query: string, topK: number,
    signal: AbortSignal | null = null,
    scopeOverride?: MemoryOperationScope | null): Promise<MemorySearchResult[]> {
    return this.searchStore.search(query, topK, signal, scopeOverride);
  }

  /**
   * Read-only lookup of the active namespace's root folder id (`null` if not yet created).
   * Never creates folders on read.
   */
  getRootFolderId(): string | null {
    if (this.activeScope === undefined || this.activeScope === null) {
      return this._config.getRootFolderId();
    }
    return this.activeWriteRootId();
  }

  /** Rust `MemoryCompressor::compress`; missing L02 provider degrades to passthrough. */
  async compress(query: string,
    results: MemorySearchResult[]): Promise<CompressedRetrievalMemory[]> {
    const guarded = requiresRecallCheck(results);
    const rows = [...results];
    if (guarded && !currentRecallRows(rows)) return [];
    const compressed = await compressMemoryResults(() => this.memoryDecisionCompletion(), query, rows,
      message => this.warn(message));
    // Summaries cannot be redacted reliably when even one constituent changed.
    return guarded && !currentRecallRows(rows) ? [] : compressed;
  }

  async searchWithRerank(query: string, topK: number,
    useQueryRewrite: boolean,
    scopeOverride?: MemoryOperationScope | null, signal: AbortSignal | null = null): Promise<MemorySearchResult[]> {
    return this.searchStore.searchWithRerank(query, topK, useQueryRewrite, scopeOverride, signal);
  }

  async searchWithEmbeddingForPurpose(query: string, _queryEmbedding: readonly number[],
    topK: number, purpose: 'user_retrieval' | 'internal_dedup'): Promise<MemorySearchResult[]> {
    return this.searchStore.searchWithEmbeddingForPurpose(query, _queryEmbedding, topK, purpose);
  }

  async searchWithEmbedding(query: string, queryEmbedding: readonly number[],
    topK: number): Promise<MemorySearchResult[]> {
    return this.searchStore.searchWithEmbedding(query, queryEmbedding, topK);
  }

  async searchForPurpose(query: string, topK: number,
    purpose: 'user_retrieval' | 'internal_dedup' | 'management',
    signal: AbortSignal | null = null,
    scopeOverride?: MemoryOperationScope | null): Promise<MemorySearchResult[]> {
    return this.searchStore.searchForPurpose(query, topK, purpose, signal, scopeOverride);
  }

  /** The source and its durable job have already committed. Settle only
   * this correction before an older worker can interpret it as a first
   * confirmation. A deletion keeps its cleanup job for other devices. */
  refreshInsightProjection(insightId: string, card: InsightProjectionCard | null, refreshJobId: string | null): void {
    const owner = this.rootService.insightProjectionOwner;
    if (!owner) return;
    try {
      this.hostCtx.storage.database('mistakes').transaction(tx => {
        projectInsightCard(tx, card, insightId, () => owner, false);
      }, { behavior: 'immediate' });
      if (refreshJobId) completeNewRefreshWithConn(this.hostCtx.storage.database('vfs'), refreshJobId);
    } catch (error) {
      this.warn(`[InsightJobs] deferred projection refresh for ${insightId}: ${String(error)}`);
    }
  }

  /** Rust `insight_run_jobs`: drive one consolidation batch on the current databases. */
  runInsightJobs(batchSize: number): number {
    const root = this.rootService;
    const worker = new InsightJobWorker({
      vfs: this.hostCtx.storage.database('vfs'),
      mistakes: this.hostCtx.storage.database('mistakes'),
      todos: this.deps.repos.todos,
      warn: message => this.warn(message),
      projectionOwner: () => {
        if (root.insightProjectionOwner === null) {
          throw new Error('anki owner service is not available for insight projection');
        }
        return root.insightProjectionOwner;
      },
    });
    return worker.runOnce(batchSize);
  }

  // ---------------------------------------------------------------- post-write side effects

  /** VFS alone owns the index hash, publication state and retry policy. */
  triggerImmediateIndex(resourceId: string): Promise<void> {
    return this.searchStore.triggerImmediateIndex(resourceId);
  }

  /** Rust `spawn_post_write_maintenance` (serialized, never blocks the write path). */
  spawnPostWriteMaintenance(): Promise<void> {
    if (this.isScopedView) {
      return this.rootService.spawnPostWriteMaintenance();
    }
    const run = this.maintenanceChain.then(() => this.runPostWriteMaintenance());
    this.maintenanceChain = run.catch(error => {
      try { this.warn(`[Memory] Post-write maintenance chain failed: ${errorText(error)}`); }
      catch { /* boundary-allow empty-catch: 插件停用后 log 服务已不可取，后台维护链不能留下未处理的 rejection */ }
    });
    return run;
  }

  /** Fire-and-forget companion used by command handlers after a committed write. */
  scheduleAfterWrite(resourceIds: readonly (string | null | undefined)[]): void {
    for (const resourceId of resourceIds) {
      if (resourceId !== null && resourceId !== undefined && resourceId !== '') {
        void this.triggerImmediateIndex(resourceId);
      }
    }
    void this.spawnPostWriteMaintenance();
  }

  private async runNamespaceMaintenancePass(
    target: MemoryServiceImpl,
    rootFolderId: string,
    throttles: {
      evolution: EvolutionThrottle;
      promotion: PromotionThrottle;
      dedup: SemanticDedupThrottle;
    },
  ): Promise<void> {
    try { target.refreshProfileSummary(); }
    catch (error) { this.warn(`[Memory] Post-write profile refresh failed: ${errorText(error)}`); }

    const frequency = this._config.getAutoExtractFrequency();
    const privacyMode = this._config.isPrivacyMode();
    if (!privacyMode) {
      let shouldRefresh = false;
      try {
        shouldRefresh = shouldRefreshCategories(frequency, countActiveMemories(this.db, rootFolderId));
      } catch (error) {
        this.debug(`[Memory] Failed to count active memories before category refresh: ${errorText(error)}`);
      }
      if (shouldRefresh) {
        try { await refreshAllCategories(target.categoryRefreshHost()); }
        catch (error) { this.warn(`[Memory] Post-write category refresh failed: ${errorText(error)}`); }
      }
    }
    await runThrottledEvolution(target.evolutionCycleHost(), evolutionIntervalMs(frequency), throttles.evolution);
    if (!privacyMode) {
      await runPromotionThrottled(target.promotionPassHost(), evolutionIntervalMs(frequency), throttles.promotion);
      await runSemanticDedupThrottled(createSemanticDedupHost(target), frequency, throttles.dedup);
    }
  }

  private async runPostWriteMaintenance(): Promise<void> {
    const globalRootId = this._config.getRootFolderId();
    const bindings = listActiveSpaceMemoryBindings(this.db).filter(
      b => b.memoryFolderId !== null && folderExists(this.db, b.memoryFolderId),
    );
    if (globalRootId !== null && folderExists(this.db, globalRootId)) {
      const globalTarget = bindings.length > 0
        ? this.scoped({ spaceId: null, memoryScope: 'global_only' })
        : this;
      await this.runNamespaceMaintenancePass(globalTarget, globalRootId, {
        evolution: this.evolutionThrottle,
        promotion: this.promotionThrottle,
        dedup: this.semanticDedupThrottle,
      });
    }
    for (const binding of bindings) {
      const spaceId = binding.spaceId;
      const spaceFolderId = binding.memoryFolderId!;
      let evo = this.spaceEvolutionThrottles.get(spaceId);
      if (evo === undefined) { evo = new EvolutionThrottle(); this.spaceEvolutionThrottles.set(spaceId, evo); }
      let promo = this.spacePromotionThrottles.get(spaceId);
      if (promo === undefined) { promo = new PromotionThrottle(); this.spacePromotionThrottles.set(spaceId, promo); }
      let dedup = this.spaceDedupThrottles.get(spaceId);
      if (dedup === undefined) { dedup = new SemanticDedupThrottle(); this.spaceDedupThrottles.set(spaceId, dedup); }
      const spaceTarget = this.scoped(
        {
          spaceId,
          namespaceFolderId: spaceFolderId,
          rootFolderId: binding.rootFolderId,
          memoryScope: 'space_isolated',
        },
        {
          namespaceKey: `space:${spaceId}`,
        },
      );
      await this.runNamespaceMaintenancePass(spaceTarget, spaceFolderId, {
        evolution: evo,
        promotion: promo,
        dedup,
      });
    }
  }

  private maintenanceLog() {
    return {
      info: (message: string) => this.hostCtx.log.logger(LOG_TARGET).info(message),
      warn: (message: string) => this.warn(message),
      debug: (message: string) => this.hostCtx.log.logger(LOG_TARGET).debug(message),
    };
  }

  private categoryRefreshHost(): CategoryRefreshHost {
    return {
      db: this.db,
      deps: this.deps,
      namespaceKey: this.namespaceKey,
      getTree: () => this.getTree(),
      listShallow: (folderPath, limit, offset) => this.listShallow(folderPath, limit, offset),
      findSystemFolderId: () => {
        const rid = this.getRootFolderId();
        return rid === null ? null : this.findSystemFolderId(rid);
      },
      systemFolderId: () => this.ensureSystemFolderId(),
      completion: () => this.memoryDecisionCompletion(),
      log: this.maintenanceLog(),
    };
  }

  private promotionPassHost(): PromotionPassHost {
    return {
      namespaceKey: this.namespaceKey,
      listRecentDailyLogs: days => this.dailyLog.listRecent(days),
      getConfig: key => this._config.get(key),
      setConfig: (key, value) => this._config.set(key, value),
      loadProfile: () => this.loadProfile(),
      applyProfilePromotionUpdate: (update, fingerprint, options) =>
        this.applyProfilePromotionUpdate(update, fingerprint, options),
      completion: () => this.memoryDecisionCompletion(),
      log: this.maintenanceLog(),
      nowMs: () => Date.now(),
    };
  }

  private evolutionCycleHost(): EvolutionCycleHost {
    return {
      db: this.db,
      deps: this.deps,
      tuning: this._config.getEvolutionTuning(),
      list: (folderPath, limit, offset) => this.list(folderPath, limit, offset),
      listShallow: (folderPath, limit, offset) => this.listShallow(folderPath, limit, offset),
      getTree: () => this.getTree(),
      markPending: resourceId => this.markPendingBestEffort(resourceId),
      disableIndex: (resourceId, reason) => this.disableIndexForEvolution(resourceId, reason),
      audit: entry => insertAuditLog(this.db, entry, message => this.warn(message)),
      log: {
        info: message => this.hostCtx.log.logger(LOG_TARGET).info(message),
        warn: message => this.warn(message),
        debug: message => this.hostCtx.log.logger(LOG_TARGET).debug(message),
      },
      nowMs: () => Date.now(),
    };
  }

  /** Rust `MemoryEvolution::remove_resource_from_index`. */
  private async disableIndexForEvolution(resourceId: string, reason: string): Promise<void> {
    const index = ctxGet(this.hostCtx, 'vfsIndex') as VfsIndexService | undefined;
    if (index !== undefined) {
      try { await index.indexing.deleteResourceIndex(resourceId); }
      catch (error) {
        this.warn(`[MemoryEvolution] Failed to delete vector chunks for ${resourceId}: ${errorText(error)}`);
      }
    }
    this.markDisabledBestEffort(resourceId, reason);
  }

  // ---------------------------------------------------------------- listing

  private toMemoryListItem(note: VfsNote, folderPath: string): MemoryListItem {
    return {
      id: note.id,
      title: note.title,
      folderPath,
      updatedAt: note.updatedAt,
      hits: extractHits(note.tags),
      isImportant: note.tags.includes(TAG_IMPORTANT),
      isStale: note.tags.includes(TAG_STALE),
      isArchived: note.tags.includes(TAG_ARCHIVED),
      needsDedupReview: note.tags.includes(TAG_NEEDS_DEDUP_REVIEW),
      memoryType: memoryTypeFromTags(note.tags),
      memoryPurpose: memoryPurposeFromTags(note.tags),
    };
  }

  list(folderPath: string | null | undefined, limit: number, offset: number): MemoryListItem[] {
    const ns = this.resolveReadNamespace();
    if (ns.status === 'unavailable') return [];

    if (ns.mode === 'unscoped') {
      if (ns.globalRootId === null) return [];
      const rootId = ns.globalRootId;
      let targetId = rootId;
      if (folderPath !== null && folderPath !== undefined && folderPath !== '') {
        const resolved = this.resolveFolderId(rootId, folderPath);
        if (resolved === null) return [];
        targetId = resolved;
      }
      const folderIds = getFolderIdsRecursive(this.db, targetId);
      const rootPath = buildFolderPath(this.db, rootId);
      return listVisibleMemoryNotes(this.db, folderIds)
        .slice(offset, offset + limit)
        .map(({ note, folderPath }) => this.toMemoryListItem(note, relativizeFolderPath(folderPath, rootPath)));
    }

    const candidates = new Map<string, { note: VfsNote; folderPath: string }>();
    const addSubtreeNotes = (
      rootId: string | null,
      allowedFolders: ReadonlySet<string>,
      subPath: string | null | undefined,
    ) => {
      if (rootId === null) return;
      let targetId = rootId;
      if (subPath !== null && subPath !== undefined && subPath !== '') {
        const resolved = this.resolveFolderId(rootId, subPath);
        if (resolved === null) return;
        targetId = resolved;
      }
      const folderIds = getFolderIdsRecursive(this.db, targetId).filter(fid => allowedFolders.has(fid));
      if (folderIds.length === 0) return;
      const rootPath = buildFolderPath(this.db, rootId);
      for (const { note, folderPath } of listVisibleMemoryNotes(this.db, folderIds)) {
        candidates.set(note.id, { note, folderPath: relativizeFolderPath(folderPath, rootPath) });
      }
    };

    if (ns.mode === 'global_only') {
      addSubtreeNotes(ns.globalRootId, ns.globalPoolFolderIds, folderPath);
    } else if (ns.mode === 'space_isolated') {
      const normalizedSpacePath = ns.spaceMemoryFolderId !== null
        ? normalizeScopedRelativeFolderPath(folderPath, this.db, ns.spaceMemoryFolderId, this.activeScope)
        : folderPath;
      addSubtreeNotes(ns.spaceMemoryFolderId, ns.spaceSubtreeIds, normalizedSpacePath);
    } else if (ns.mode === 'space_and_global') {
      const normalizedSpacePath = ns.spaceMemoryFolderId !== null
        ? normalizeScopedRelativeFolderPath(folderPath, this.db, ns.spaceMemoryFolderId, this.activeScope)
        : folderPath;
      addSubtreeNotes(ns.spaceMemoryFolderId, ns.spaceSubtreeIds, normalizedSpacePath);
      addSubtreeNotes(ns.globalRootId, ns.globalPoolFolderIds, folderPath);
    }

    const ordered = [...candidates.values()].sort(
      (a, b) => b.note.updatedAt.localeCompare(a.note.updatedAt) || a.note.id.localeCompare(b.note.id),
    );
    return ordered
      .slice(offset, offset + limit)
      .map(entry => this.toMemoryListItem(entry.note, entry.folderPath));
  }

  getTree(userView = false): Record<string, unknown> | null {
    const ns = this.resolveReadNamespace();
    if (ns.status === 'unavailable') return null;

    let rootId: string | null = null;
    let allowedFolders: ReadonlySet<string> | null = null;
    if (ns.mode === 'unscoped') {
      rootId = ns.globalRootId;
    } else if (ns.mode === 'global_only') {
      rootId = ns.globalRootId;
      allowedFolders = ns.globalPoolFolderIds;
    } else {
      rootId = ns.spaceMemoryFolderId;
      allowedFolders = ns.spaceSubtreeIds;
    }
    if (rootId === null) return null;
    const rootFolder = getFolder(this.db, rootId);
    if (rootFolder === undefined) return null;
    // The management tree also contains rows beyond the first list page. Do not
    // rely on the renderer having fetched their titles to hide system notes.
    if (userView && isInternalMemoryVfsNode({ path: buildFolderPath(this.db, rootId) })) return null;
    const visibleNoteIds = userView
      ? new Set(listVisibleMemoryNotes(this.db, getFolderIdsRecursive(this.db, rootId)).map(({ note }) => note.id))
      : null;
    const itemsOf = (id: string) => listItemsByFolder(this.db, id)
      .filter(item => visibleNoteIds === null || item.itemType !== 'note' || visibleNoteIds.has(item.itemId))
      .map(itemJson);
    const build = (parentId: string): Record<string, unknown>[] => {
      const children = listFoldersByParent(this.db, parentId).filter(folder => {
        if (userView && isInternalMemoryVfsName(folder.title)) return false;
        if (allowedFolders !== null && !allowedFolders.has(folder.id)) return false;
        if (ns.mode === 'global_only' && parentId === rootId && folder.title === SPACES_CONTAINER_TITLE) return false;
        return true;
      });
      const nodes = children.map(folder => ({
        folder: folderJson(folder),
        children: build(folder.id),
        items: itemsOf(folder.id),
      }));
      return nodes.sort((a, b) =>
        (a.folder as { sortOrder: number }).sortOrder - (b.folder as { sortOrder: number }).sortOrder);
    };
    return { folder: folderJson(rootFolder), children: build(rootId),
      items: itemsOf(rootId) };
  }

  listShallow(folderPath: string | null | undefined, limit: number, offset: number): MemoryListItem[] {
    const ns = this.resolveReadNamespace();
    if (ns.status === 'unavailable') return [];
    const rootId = ns.mode === 'unscoped' || ns.mode === 'global_only'
      ? ns.globalRootId
      : ns.spaceMemoryFolderId;
    if (rootId === null) return [];
    const normalizedPath = ns.mode === 'space_isolated' || ns.mode === 'space_and_global'
      ? normalizeScopedRelativeFolderPath(folderPath, this.db, rootId, this.activeScope)
      : folderPath;
    const targetId = normalizedPath === null || normalizedPath === undefined || normalizedPath === ''
      ? rootId : this.resolveFolderId(rootId, normalizedPath);
    if (targetId === null) return [];
    if (ns.mode === 'global_only' && !ns.globalPoolFolderIds.has(targetId)) return [];
    const relativePath = relativizeFolderPath(buildFolderPath(this.db, targetId), buildFolderPath(this.db, rootId));
    return listNoteIdsInFolders(this.db, [targetId], limit, offset).flatMap(noteId => {
      const note = getNote(this.deps, this.db, noteId);
      if (note === undefined) return [];
      return [this.toMemoryListItem(note, relativePath)];
    });
  }

  // ---------------------------------------------------------------- relations/tags

  addRelation(noteIdA: string, noteIdB: string): void {
    const noteA = this.ensureNoteWritable(noteIdA);
    const noteB = this.ensureNoteWritable(noteIdB);
    this.addRelationWithOcc(noteIdA, noteA.updatedAt, noteIdB, noteB.updatedAt);
  }

  addRelationWithOcc(noteIdA: string, expectedA: string, noteIdB: string, expectedB: string,
    source: SmartWriteSource = 'handler', sessionId: string | null = null): {
    noteA: VfsNote; noteB: VfsNote; changed: boolean;
  } {
    if (noteIdA === noteIdB) throw new Error('不能将记忆与自身建立关联');
    this.ensureNoteWritable(noteIdA);
    this.ensureNoteWritable(noteIdB);
    const { db, noteA, noteB } = this.readRelationEndpoints(noteIdA, expectedA, noteIdB, expectedB);
    const refAb = `${TAG_REF_PREFIX}${noteIdB}`;
    const refBa = `${TAG_REF_PREFIX}${noteIdA}`;
    const result = relationSavepoint(db, scope => (
      this.withDbOverride(scope as unknown as DatabaseHandle, () => {
        this.ensureNoteWritable(noteIdA);
        this.ensureNoteWritable(noteIdB);
        const updatedA = noteA.tags.includes(refAb) ? noteA
          : updateNote(this.deps, scope, noteIdA, { tags: [...noteA.tags, refAb], expectedUpdatedAt: noteA.updatedAt });
        const updatedB = noteB.tags.includes(refBa) ? noteB
          : updateNote(this.deps, scope, noteIdB, { tags: [...noteB.tags, refBa], expectedUpdatedAt: noteB.updatedAt });
        return { noteA: updatedA, noteB: updatedB, changed: updatedA !== noteA || updatedB !== noteB };
      })
    ));
    this.info(`[Memory] Added relation: ${noteIdA} <-> ${noteIdB}`);
    this.audit({ source, operation: 'add_relation', success: true, noteId: noteIdA,
      reason: `关联 ${noteIdA} <-> ${noteIdB}`, sessionId });
    return result;
  }

  removeRelation(noteIdA: string, noteIdB: string): void {
    const noteA = this.ensureNoteWritable(noteIdA);
    const noteB = this.ensureNoteWritable(noteIdB);
    this.removeRelationWithOcc(noteIdA, noteA.updatedAt, noteIdB, noteB.updatedAt);
  }

  removeRelationWithOcc(noteIdA: string, expectedA: string, noteIdB: string, expectedB: string,
    source: SmartWriteSource = 'handler', sessionId: string | null = null): {
    noteA: VfsNote; noteB: VfsNote; changed: boolean;
  } {
    if (noteIdA === noteIdB) {
      throw new Error("Invalid argument 'note_id_b': relation endpoints must be different");
    }
    this.ensureNoteWritable(noteIdA);
    this.ensureNoteWritable(noteIdB);
    const { db, noteA, noteB } = this.readRelationEndpoints(noteIdA, expectedA, noteIdB, expectedB);
    const result = relationSavepoint(db, scope => (
      this.withDbOverride(scope as unknown as DatabaseHandle, () => {
        this.ensureNoteWritable(noteIdA);
        this.ensureNoteWritable(noteIdB);
        const tagsA = noteA.tags.filter(tag => tag !== `${TAG_REF_PREFIX}${noteIdB}`);
        const tagsB = noteB.tags.filter(tag => tag !== `${TAG_REF_PREFIX}${noteIdA}`);
        const updatedA = tagsA.length === noteA.tags.length ? noteA
          : updateNote(this.deps, scope, noteIdA, { tags: tagsA, expectedUpdatedAt: noteA.updatedAt });
        const updatedB = tagsB.length === noteB.tags.length ? noteB
          : updateNote(this.deps, scope, noteIdB, { tags: tagsB, expectedUpdatedAt: noteB.updatedAt });
        return { noteA: updatedA, noteB: updatedB, changed: updatedA !== noteA || updatedB !== noteB };
      })
    ));
    this.info(`[Memory] Removed relation: ${noteIdA} <-> ${noteIdB}`);
    this.audit({ source, operation: 'remove_relation', success: true, noteId: noteIdA,
      reason: `解除关联 ${noteIdA} <-> ${noteIdB}`, sessionId });
    return result;
  }

  /**
   * Rust add/remove_relation_with_occ (service.rs:3620-3637, 3741-3758): both endpoints are
   * read on the connection and version-checked before any savepoint or write lock.
   */
  private readRelationEndpoints(noteIdA: string, expectedA: string, noteIdB: string,
    expectedB: string): { db: DatabaseHandle; noteA: VfsNote; noteB: VfsNote } {
    const db = this.db;
    const noteA = getNote(this.deps, db, noteIdA);
    if (noteA === undefined) throw new Error(`MemoryNote not found: ${noteIdA}`);
    const noteB = getNote(this.deps, db, noteIdB);
    if (noteB === undefined) throw new Error(`MemoryNote not found: ${noteIdB}`);
    validateExpectedVersion(noteA, expectedA);
    validateExpectedVersion(noteB, expectedB);
    return { db, noteA, noteB };
  }

  getRelated(noteId: string): string[] {
    const ns = this.resolveReadNamespace();
    return this.ensureNoteReadable(noteId).tags
      .filter(tag => tag.startsWith(TAG_REF_PREFIX))
      .map(tag => tag.slice(TAG_REF_PREFIX.length))
      .filter(refId => {
        const target = getNote(this.deps, this.db, refId);
        if (target === undefined) return false;
        if (ns.mode === 'unscoped') return true;
        return isNoteReadableInNamespace(this.db, target, ns);
      });
  }
  getRelatedIds(noteId: string): string[] { return this.getRelated(noteId); }

  getTags(noteId: string): string[] { return this.ensureNoteReadable(noteId).tags; }

  updateTags(noteId: string, userTags: readonly string[]): void {
    this.writes.updateTags(noteId, userTags);
  }

  updateTagsWithOcc(noteId: string, expectedUpdatedAt: string,
    userTags: readonly string[], source: SmartWriteSource = 'handler',
    sessionId: string | null = null): [VfsNote, VfsNote] {
    return this.writes.updateTagsWithOcc(noteId, expectedUpdatedAt, userTags, source, sessionId);
  }

  removeStaleTag(note: VfsNote, sessionId: string | null): VfsNote {
    return this.writes.removeStaleTag(note, sessionId);
  }

  restoreStale(noteId: string): boolean { return this.writes.restoreStale(noteId); }

  restoreArchived(noteId: string): boolean { return this.writes.restoreArchived(noteId); }

  moveToFolder(noteId: string, targetFolderPath: string): void {
    this.writes.moveToFolder(noteId, targetFolderPath);
  }

  moveToFolderWithOcc(noteId: string, expectedUpdatedAt: string,
    targetFolderPath: string, source: SmartWriteSource = 'handler',
    sessionId: string | null = null): [VfsNote, string] {
    return this.writes.moveToFolderWithOcc(noteId, expectedUpdatedAt, targetFolderPath, source, sessionId);
  }

  async batchDelete(noteIds: readonly string[]): Promise<BatchOperationResult & { changedIds: string[] }> {
    return this.writes.batchDelete(noteIds);
  }

  batchMove(noteIds: readonly string[], targetFolderPath: string): BatchOperationResult & { changedIds: string[] } {
    return this.writes.batchMove(noteIds, targetFolderPath);
  }

  // ---------------------------------------------------------------- export/profile

  exportAll(): MemoryExportItem[] {
    return this.list(null, 500, 0).map(item => ({
      title: item.title, content: getNoteContent(this.deps, this.db, item.id),
      folder: item.folderPath, updatedAt: item.updatedAt,
    }));
  }

  listCategorySummaries(scopeOverride?: MemoryOperationScope | null): MemoryProfileSection[] {
    return this.listCategorySummariesWithMembers(scopeOverride).map(({ category, content }) => ({ category, content }));
  }

  listCategorySummariesWithMembers(scopeOverride?: MemoryOperationScope | null): MemoryCategorySummary[] {
    const ns = this.resolveReadNamespace(scopeOverride);
    if (ns.status === 'unavailable') return [];

    const candidateRoots: string[] = [];
    if (ns.mode === 'space_isolated') {
      // Isolated kernel: NEVER read global summaries derived from other/mixed spaces.
      if (ns.spaceMemoryFolderId !== null) candidateRoots.push(ns.spaceMemoryFolderId);
    } else if (ns.mode === 'space_and_global') {
      if (ns.spaceMemoryFolderId !== null) candidateRoots.push(ns.spaceMemoryFolderId);
      if (ns.globalRootId !== null) candidateRoots.push(ns.globalRootId);
    } else {
      if (ns.globalRootId !== null) candidateRoots.push(ns.globalRootId);
    }
    if (candidateRoots.length === 0) return [];

    const folderIds: string[] = [];
    for (const rid of candidateRoots) {
      const systemId = this.findSystemFolderId(rid);
      if (systemId !== null) folderIds.push(systemId);
      folderIds.push(rid);
    }
    const seen = new Set<string>();
    const results: MemoryCategorySummary[] = [];
    for (const folderId of folderIds) {
      for (const note of listCategoryNotes(this.db, folderId)) {
        const key = note.title.startsWith('__cat_') && note.title.endsWith('__')
          ? note.title.slice('__cat_'.length, -2) : note.title;
        const decoded = decodeCategoryKey(key);
        if (seen.has(decoded)) continue;
        seen.add(decoded);
        const content = getNoteContent(this.deps, this.db, note.id);
        if (content.length > 0) results.push({ category: decoded, content, memberIds: extractMemberIds(note.tags) });
      }
    }
    return results;
  }

  getProfileSummary(scopeOverride?: MemoryOperationScope | null): string | null {
    const ns = this.resolveReadNamespace(scopeOverride);
    if (ns.status === 'unavailable') return null;

    if (ns.mode === 'space_isolated') {
      const spaceNote = this.findNoteInRootOrSystemByRootId(ns.spaceMemoryFolderId, PROFILE_NOTE_TITLE);
      if (spaceNote === undefined) return null;
      const content = getNoteContent(this.deps, this.db, spaceNote.id);
      return content.length === 0 ? null : content;
    }
    if (ns.mode === 'space_and_global') {
      const spaceNote = this.findNoteInRootOrSystemByRootId(ns.spaceMemoryFolderId, PROFILE_NOTE_TITLE);
      if (spaceNote !== undefined) {
        const spaceContent = getNoteContent(this.deps, this.db, spaceNote.id);
        if (spaceContent.length > 0) return spaceContent;
      }
    }
    const note = this.findNoteInRootOrSystemByRootId(ns.globalRootId, PROFILE_NOTE_TITLE);
    if (note === undefined) return null;
    const content = getNoteContent(this.deps, this.db, note.id);
    return content.length === 0 ? null : content;
  }

  private buildProfileSummary(): string | null {
    const allMemories = this.list(null, 15, 0);
    const facts: Array<[string, string]> = [];
    for (const memory of allMemories) {
      if (memory.title.startsWith('__')) continue;
      if (memory.memoryType === 'note') {
        facts.push([memory.folderPath, `[经验笔记] ${memory.title}`]);
        continue;
      }
      if (memory.memoryType === 'study') {
        facts.push([memory.folderPath, `[学习记忆] ${memory.title}`]);
        continue;
      }
      const content = getNoteContent(this.deps, this.db, memory.id);
      facts.push([memory.folderPath, content.length > 0 ? content : memory.title]);
    }
    return facts.length === 0 ? null : generateStructuredProfile(facts);
  }

  /** Rust `refresh_profile_summary` (structured profile from atomic facts, DB only). */
  refreshProfileSummary(): void {
    const profileContent = this.buildProfileSummary();
    if (profileContent === null) return;
    const systemId = this.ensureSystemFolderId();
    const existing = findNoteByTitle(this.db, systemId, PROFILE_NOTE_TITLE);
    if (existing !== undefined) {
      updateNote(this.deps, this.db, existing.id, { content: profileContent });
      return;
    }
    const note = createNote(this.deps, this.db, {
      title: PROFILE_NOTE_TITLE, content: profileContent, tags: ['_system'],
    }, systemId);
    this.markDisabledBestEffort(note.resourceId, 'system profile note');
  }

  getProfile(): MemoryProfileSection[] {
    const rootId = this._config.getRootFolderId();
    if (rootId === null) return [];
    const summaries = this.listCategorySummaries();
    if (summaries.length > 0) return summaries;
    // Direct edits in Notes bypass maintenance. Only refresh the management
    // view of a structured system digest. Legacy root notes can also carry
    // the _system tag, and scoped reads must keep their namespace resolution.
    const systemId = this.isScopedView ? null : this.findSystemFolderId(rootId);
    const note = systemId === null ? undefined : findNoteByTitle(this.db, systemId, PROFILE_NOTE_TITLE);
    const saved = note === undefined ? this.getProfileSummary() : getNoteContent(this.deps, this.db, note.id);
    const profile = note?.tags.includes('_system') && saved && /^## [^\n]+\n- /u.test(saved)
      ? this.scoped({ spaceId: null, memoryScope: 'global_only' }).buildProfileSummary()
      : saved || null;
    return profile === null ? [] : [{ category: '画像', content: profile }];
  }

  toAnkiDocument(folderPath: string | null | undefined, purposeFilter: string | null | undefined,
    limit: number): MemoryAnkiDocument {
    const items = this.list(folderPath, Math.min(1000, Math.max(1, limit)), 0);
    const lines: string[] = [];
    let count = 0;
    for (const item of items) {
      if (item.title.startsWith('__')) continue;
      if (purposeFilter !== null && purposeFilter !== undefined && item.memoryPurpose !== purposeFilter) continue;
      const content = getNoteContent(this.deps, this.db, item.id);
      const text = content.length === 0 ? item.title : content;
      lines.push(`## ${item.title}\n\n${text}\n\n---\n`);
      count += 1;
    }
    const documentContent = lines.length === 0 ? ''
      : `# 用户记忆知识卡片\n\n以下是从用户记忆库中提取的 ${count} 条记忆，请为每条生成对应的 Anki 卡片。\n\n${lines.join('\n')}`;
    return { documentContent, memoryCount: count,
      documentName: `记忆卡片_${localDateStamp(new Date())}` };
  }

  // ---------------------------------------------------------------- smart writes

  writeSmart(folderPath: string | null | undefined, title: string, content: string,
    memoryType: MemoryType, purpose: MemoryPurpose | null, idempotencyKey: string | null | undefined,
    source: 'handler' | 'tool_call' | 'auto_extract' = 'handler',
    sessionId: string | null = null, correctionContext?: string): Promise<SmartWriteOutput> {
    return this.writes.writeSmart(folderPath, title, content, memoryType, purpose,
      idempotencyKey, source, sessionId, correctionContext);
  }

  // ------------------------------------------------------- compaction memory flush

  /**
   * L02 `LLMManager::call_memory_decision_raw_prompt` is the only external
   * dependency; tests may provide an `llm` double but the L17 write/idempotency
   * path always stays real (`writeSmart` + `memory_write_idempotency`).
   */
  memoryDecisionCompletion(): {
    callMemoryDecisionRawPrompt(
      prompt: string,
      signal?: AbortSignal,
      opts?: MemoryDecisionCallOptions,
    ): Promise<{ assistant_message: string }>;
  } {
    const llm = ctxGet(this.hostCtx, 'llmRawPrompt') as { callMemoryDecisionRawPrompt?: MemoryDecisionRawPromptFn } | undefined;
    const call = llm?.callMemoryDecisionRawPrompt;
    if (llm === undefined || typeof call !== 'function') {
      throw new Error('L02 service does not expose callMemoryDecisionRawPrompt '
        + '(memory decision role); memory model operation cannot run');
    }
    return {
      callMemoryDecisionRawPrompt: (prompt: string, signal?: AbortSignal, opts?: MemoryDecisionCallOptions) => (
        opts === undefined
          ? call.call(llm, prompt, signal)
          : call.call(llm, prompt, signal, opts)
      ),
    };
  }

  searchForDedup(content: string): Promise<MemorySearchResult[]> {
    return this.searchStore.searchForPurpose(content, 15, 'internal_dedup');
  }

  private flushTarget(scope?: MemoryOperationScope | null): MemoryServiceImpl {
    if (this.activeScope && (scope === undefined || scope === this.activeScope)) return this;
    // Do not give an automatic operation the unscoped administrator view.
    return this.scoped(scope ?? { spaceId: null, memoryScope: 'global_only' });
  }

  /** Rust `CompactionMemoryFlush::extract` (`compaction_flush.rs:95`). */
  extractCompactionSegment(segmentText: string, signal?: AbortSignal | null,
    scope?: MemoryOperationScope | null, queuedPolicy?: string): Promise<FlushExtraction> {
    const target = this.flushTarget(scope);
    return target.extraction.extractCompactionSegment(segmentText, signal, queuedPolicy);
  }

  hasFlushRevocation(): boolean { return hasFlushRevocation(this.db); }

  /** Rust `process_claimed_memory_flush` persistence half (`memory_flush.rs:780-870`). */
  applyFlushExtraction(extraction: FlushExtraction, options: FlushApplyOptions): Promise<FlushApplyResult> {
    const target = this.flushTarget(options.scope);
    return target.extraction.applyFlushExtraction(extraction, options);
  }

  /** Rust `CompactionMemoryFlush::flush_segment` (`compaction_flush.rs:78`). */
  flushSegment(segmentText: string, sessionId: string | null,
    _segmentId: string | null = null,
    signal?: AbortSignal | null,
    scope?: MemoryOperationScope | null): Promise<FlushReport> {
    const target = this.flushTarget(scope);
    return target.extraction.flushSegment(segmentText, sessionId, signal);
  }

  queryFlushReceipts(segmentId: string): FlushReceipt[] {
    return listFlushReceipts(this.db, segmentId);
  }

  getFlushReceipt(segmentId: string, index: number): FlushReceipt | undefined {
    return readFlushReceipt(this.db, segmentId, index);
  }

  cleanupFlushReceipts(segmentId: string): number {
    return deleteFlushReceipts(this.db, segmentId);
  }

  tryReserveFlushReceiptWithConn(conn: SqlExecutor,
    idempotencyKey: string): FlushReceiptReservation | null {
    return tryReserve(conn, idempotencyKey) ?? null;
  }

  renewFlushReceiptWithConn(conn: SqlExecutor, reservation: FlushReceiptReservation): void {
    renewReservation(conn, reservation);
  }

  cacheFlushReceiptWithConn(conn: SqlExecutor, reservation: FlushReceiptReservation,
    output: SmartWriteOutput): void {
    cacheResult(conn, reservation, output);
  }

  clearFlushReceiptWithConn(conn: SqlExecutor, reservation: FlushReceiptReservation): void {
    clearReservation(conn, reservation);
  }

  listFlushReceiptsWithConn(conn: SqlExecutor, segmentId: string): FlushReceipt[] {
    return listFlushReceipts(conn, segmentId);
  }

  getFlushReceiptWithConn(conn: SqlExecutor, segmentId: string,
    index: number): FlushReceipt | undefined {
    return readFlushReceipt(conn, segmentId, index);
  }

  cleanupFlushReceiptsWithConn(conn: SqlExecutor, segmentId: string): number {
    return deleteFlushReceipts(conn, segmentId);
  }

  // -------------------------------------------------------------- auto extraction

  /** Rust `MemoryAutoExtractor::extract_candidates_and_activities` (`auto_extractor.rs:62`). */
  extractMemoryCandidates(userContent: string, assistantContent: string,
    existingProfile: string | null, signal?: AbortSignal | null): Promise<ExtractionResult> {
    return this.extraction.extractMemoryCandidates(userContent, assistantContent, existingProfile, signal);
  }

  /** Rust `MemoryAutoExtractor::extract_and_store` (`auto_extractor.rs:100`). */
  extractAndStoreMemory(
    userContent: string,
    assistantContent: string,
    signal?: AbortSignal | null,
    provenance?: MemoryExtractionProvenance | null,
  ): Promise<number> {
    return this.extraction.extractAndStoreMemory(userContent, assistantContent, signal, provenance);
  }

  writeExplicit(folderPath: string | null | undefined, title: string, content: string,
    memoryType: MemoryType, purpose: MemoryPurpose | null): SmartWriteOutput {
    return this.writes.writeExplicit(folderPath, title, content, memoryType, purpose);
  }

  writeBatch(items: readonly {
    title: string; content: string; folderPath?: string | null; memoryType?: string | null;
    memoryPurpose?: string | null; idempotencyKey?: string | null;
  }[], defaultFolderPath: string | null | undefined, defaultMemoryType: string | null | undefined,
  defaultMemoryPurpose: string | null | undefined): Promise<{
    total: number; succeeded: number; failed: number; added: number; updated: number;
    skipped: number; filtered: number;
    results: ({ title: string } & SmartWriteOutput)[];
    noteIds: string[];
  }> {
    return this.writes.writeBatch(items, defaultFolderPath, defaultMemoryType, defaultMemoryPurpose);
  }

  audit(entry: Partial<AuditEntryInput> & Pick<AuditEntryInput, 'operation' | 'success'>): void {
    insertAuditLog(this.db, {
      source: 'handler', noteId: null, title: null, contentPreview: null, folder: null,
      event: null, confidence: null, reason: null, sessionId: null, durationMs: null,
      extraJson: null, ...entry,
    }, message => this.warn(message));
  }

  auditWriteSmart(source: 'handler' | 'tool_call' | 'auto_extract', title: string,
    content: string, folder: string | null | undefined, output: SmartWriteOutput,
    sessionId: string | null, durationMs: number): void {
    insertAuditLog(this.db, {
      source, operation: 'write_smart',
      success: source !== 'auto_extract' || !(output.downgraded || output.event === 'SKIPPED'),
      noteId: output.noteId === '' ? null : output.noteId, title, contentPreview: content,
      folder: folder ?? null, event: output.event, confidence: output.confidence,
      reason: output.reason, sessionId, durationMs,
      extraJson: output.downgraded ? '{"downgraded":true}' : null,
    }, message => this.warn(message));
  }

  replaySmart(key: string): SmartWriteOutput | undefined { return this.writes.replayCached(key); }
  renew(reservation: Reservation): void { renewReservation(this.db, reservation); }
  filterAlive(noteIds: readonly string[]): string[] { return filterAliveNoteIds(this.db, noteIds); }

  /**
   * Rust `record_used`: strong usage signal when the LLM reads a memory in full. One
   * IMMEDIATE transaction; every failure only warns (callers fire and forget).
   */
  recordInjectionPresence(noteIds: readonly string[]): void {
    if (noteIds.length === 0) return;
    const nowMs = Date.now();
    try {
      this.db.transaction(tx => recordInjectionPresenceNotes(this.deps, tx, noteIds, nowMs,
        message => this.warn(message)), { behavior: 'immediate' });
    } catch (error) {
      this.warn(`[Memory] Failed to commit injection presence transaction: ${errorText(error)}`);
    }
  }

  recordUsed(noteIds: readonly string[]): void {
    if (noteIds.length === 0) return;
    const nowMs = Date.now();
    try {
      this.db.transaction(tx => recordUsedNotes(this.deps, tx, noteIds, nowMs, message => this.warn(message)),
        { behavior: 'immediate' });
    } catch (error) {
      this.warn(`[Memory] Failed to commit usage signal transaction: ${errorText(error)}`);
    }
  }
  nextNoteUpdatedAt(current: string): string { return nextUpdatedAt(current); }
  addItem(folderId: string | null, itemType: string, itemId: string): void {
    addItemToFolder(this.deps, this.db, folderId, itemType, itemId);
  }
}

/**
 * Rust `conn.execute("SAVEPOINT memory_*_relation")` after the OCC checks: outside a
 * transaction SQLite opens it like BEGIN DEFERRED, so the write lock is taken by the first
 * write, not up front. ROLLBACK TO + RELEASE on error undoes the first endpoint's write.
 */
function relationSavepoint<T>(db: DatabaseHandle, fn: (scope: TransactionScope) => T): T {
  return db.transaction(tx => tx.savepoint(fn), { behavior: 'deferred' });
}

/** Rust `generate_structured_profile` (BTreeMap ordering: folders sorted). */
function generateStructuredProfile(facts: readonly (readonly [string, string])[]): string {
  const grouped = new Map<string, string[]>();
  for (const [folder, text] of facts) {
    const key = folder === '' ? '其他' : folder;
    const items = grouped.get(key);
    if (items === undefined) grouped.set(key, [text]);
    else items.push(text);
  }
  return [...grouped.keys()].sort()
    .map(key => `## ${key}\n${grouped.get(key)!.map(item => `- ${item}`).join('\n')}`)
    .join('\n\n');
}
