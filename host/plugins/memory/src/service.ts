/**
 * `MemoryServiceImpl` — explicit, immutable-view coordinator for `dstu.memory`.
 *
 * Structural design:
 * - All plugin-lifetime shared state (Cordis `Context`, VFS dependency cache,
 *   `FactDecisionBreaker`, extraction queue, repaired-root cache, Anki projection
 *   owner, lifecycle `AbortController`, and `MemoryMaintenanceCoordinator`) lives
 *   in {@link MemoryEngine}.
 * - Each root, scoped (`scoped()`), or transaction-bound (`withTransaction()`)
 *   facade is constructed through the real constructor with explicit immutable
 *   view bindings — no prototype cloning and no mutable transaction override
 *   fields on shared instances.
 * - Cohesive domain responsibilities delegate to `folder-store.ts`,
 *   `relation-store.ts`, `read-projection.ts`, `maintenance-coordinator.ts`,
 *   `write-store.ts`, `profile-store.ts`, `daily-log-store.ts`, `search-store.ts`,
 *   and `extraction-store.ts`.
 */
import type { Context } from '@deepseek-ai/cordis';
import type {
  DatabaseHandle, SqlExecutor, TransactionBehavior, TransactionScope,
} from '../../../platform/storage/api.ts';
import type {
  AutoExtractFrequency, BatchOperationResult, CompressedRetrievalMemory,
  ExtractionResult, FlushApplyOptions, FlushApplyResult, FlushExtraction,
  FlushReceipt, FlushReceiptReservation, FlushReport, InsightJobQueue,
  MemoryAnkiDocument, MemoryCategorySummary, MemoryConfigOutput,
  MemoryDecisionCompletion, MemoryExportItem, MemoryExtractionProvenance,
  MemoryListItem, MemoryOperationScope, MemoryProfileSection, MemoryPurpose,
  MemoryReadOutput, MemorySearchResult, MemoryService, MemoryType,
  MemoryWriteOutput, SmartWriteOutput,
} from '../api.ts';
import { insertAuditLog, queryAuditLogs, type AuditEntryInput } from '../repository/audit.ts';
import {
  cacheResult, cleanupFlushReceipts as deleteFlushReceipts, clearReservation,
  getFlushReceipt as readFlushReceipt, listFlushReceipts, renewReservation,
  tryReserve, type Reservation,
} from '../repository/idempotency.ts';
import { completeNewRefreshWithConn, createInsightJobQueue } from '../repository/insight-jobs.ts';
import { projectInsightCard, type InsightProjectionCard } from '../repository/insight-projection.ts';
import {
  addItemToFolder, filterAliveNoteIds, folderExists, getFolder, getNote,
  getNoteLocation, getSpaceExamDate, getSpaceMemoryBinding, markDisabled,
  markPending, nextUpdatedAt, recordInjectionPresenceNotes, recordUsedNotes,
  type MemoryVfsDependencies, type VfsNote,
} from '../repository/vfs.ts';
import {
  digestFields, hasFlushRevocation, mutationEpoch, readGuard, spaceGuard,
} from '../repository/write-guards.ts';
import { MemoryConfig } from './config.ts';
import {
  MemoryDailyLogStore, type DailyLogAppendOutcome,
} from './daily-log-store.ts';
export type { DailyLogAppendOutcome } from './daily-log-store.ts';
import type { DailyLogRecord } from './evolution.ts';
import { MemoryExtractionStore } from './extraction-store.ts';
import type { FactDecisionBreaker, SmartWriteSource } from './fact-decision.ts';
import { snapshotFact } from './fact-fence.ts';
import {
  assertWriteFolder, ensureFolder, ensureSystemFolderId, findSystemFolderId,
  inspectWriteFolder, isNoteInMemoryRoot, isNoteWritableInActiveScope,
  noteRelativeFolderPath, resolveFolderId, resolveWriteTargetFolderId,
  validateFolderPath,
} from './folder-store.ts';
import type { HardRuleUpsertInput, HardRulesDocument, MemoryHardRule } from './hard-rules.ts';
import { InsightJobWorker } from './insight-worker.ts';
import {
  isProfileContentEmpty, renderLearnerProfile, type LearnerProfile,
  type LearnerProfileUpdate,
} from './learner-profile.ts';
import { compressMemoryResults } from './memory-compressor.ts';
import { MemoryEngine, type MemoryEngineOptions } from './memory-engine.ts';
export { MemoryEngine, type MemoryEngineOptions } from './memory-engine.ts';
export {
  DEFAULT_MAX_SPACE_THROTTLES, MemoryMaintenanceCoordinator,
} from './maintenance-coordinator.ts';
import {
  ensureNoteReadableInNamespace, ensureNoteWritableInNamespace,
  provisionWriteNamespaceRoot, resolveMemoryNamespaceReadOnly,
  TAG_MESSAGE_PREFIX, TAG_SESSION_PREFIX, TAG_SPACE_PREFIX,
  type ResolvedMemoryNamespace,
} from './namespace-scope.ts';
import {
  MemoryProfileStore, type LearnerProfileApplyOutcome,
  type MasteryWeakPointEvidence, type ProfileUpdateOptions,
} from './profile-store.ts';
export type { LearnerProfileApplyOutcome, ProfileUpdateOptions } from './profile-store.ts';
import {
  buildAnkiDocument, buildProfileSummary, captureExtractionEpoch,
  collectExtractionTargets, exportAllMemories, getMemoryTree, getProfileSections,
  getProfileSummary, listCategorySummaries, listCategorySummariesWithMembers,
  listMemoryItems, listShallowMemoryItems, readWithAbsoluteFolderPath,
  refreshProfileSummary,
} from './read-projection.ts';
import { currentRecallRows, requiresRecallCheck } from './recall-delivery.ts';
import {
  addRelationWithOcc, getRelatedNoteIds, removeRelationWithOcc,
} from './relation-store.ts';
import { MemorySearchStore } from './search-store.ts';
import { MemoryWriteStore, type WriteMode } from './write-store.ts';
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
import { errorText, isReservedSystemName } from './memory-utils.ts';

export interface MemoryViewOptions {
  readonly parentView?: MemoryServiceImpl | null;
  readonly txExecutor?: TransactionScope | null;
  readonly isScopedView?: boolean;
  readonly activeScope?: MemoryOperationScope | null | undefined;
  readonly namespaceKey?: string | undefined;
  readonly revalidateToolScope?: (() => void) | undefined;
}

export class MemoryServiceImpl implements MemoryService {
  readonly version = 1 as const;
  readonly _config: MemoryConfig;
  readonly insightJobs: InsightJobQueue;
  readonly isScopedView: boolean;
  readonly activeScope: MemoryOperationScope | null | undefined;
  readonly namespaceKey: string | undefined;
  readonly revalidateToolScope?: () => void;

  private readonly engine: MemoryEngine;
  private readonly rootView: MemoryServiceImpl;
  private readonly parentView: MemoryServiceImpl | null;
  private readonly txExecutor: TransactionScope | null;
  private readonly profiles: MemoryProfileStore;
  private readonly dailyLog: MemoryDailyLogStore;
  private readonly extraction: MemoryExtractionStore;
  private readonly searchStore: MemorySearchStore;
  private readonly writes: MemoryWriteStore;

  constructor(
    ctxOrEngine: Context | MemoryEngine,
    view?: MemoryViewOptions,
    engineOptions?: MemoryEngineOptions,
  ) {
    this.engine = ctxOrEngine instanceof MemoryEngine
      ? ctxOrEngine
      : new MemoryEngine(ctxOrEngine, engineOptions);
    this.parentView = view?.parentView ?? null;
    this.rootView = this.parentView !== null ? this.parentView.rootView : this;
    this.txExecutor = view?.txExecutor ?? null;
    this.isScopedView = view?.isScopedView ?? false;
    this.activeScope = view?.activeScope;
    this.namespaceKey = view?.namespaceKey;
    this.revalidateToolScope = view?.revalidateToolScope;

    this._config = new MemoryConfig(
      () => this.db,
      () => this.deps,
      message => this.warn(message),
      this.engine.repairedRoots,
    );
    this.insightJobs = createInsightJobQueue(() => this.db);
    this.profiles = new MemoryProfileStore(this);
    this.dailyLog = new MemoryDailyLogStore(this);
    this.extraction = new MemoryExtractionStore(this, this.engine.extractionQueue);
    this.searchStore = new MemorySearchStore(this);
    this.writes = new MemoryWriteStore(this);
  }

  /**
   * Returns a concurrency-safe per-operation scoped view sharing the underlying
   * {@link MemoryEngine} (database, breakers, throttles, lifecycle) without
   * mutating the singleton or cloning prototypes.
   */
  scoped(
    scope: MemoryOperationScope | null | undefined,
    opts?: { namespaceKey?: string; revalidateToolScope?: () => void },
  ): MemoryServiceImpl {
    if (scope === undefined && opts === undefined && this.activeScope === undefined && this.txExecutor === null) {
      return this;
    }
    return new MemoryServiceImpl(this.engine, {
      parentView: this,
      txExecutor: this.txExecutor,
      isScopedView: true,
      activeScope: scope,
      namespaceKey: opts?.namespaceKey,
      revalidateToolScope: opts?.revalidateToolScope,
    });
  }

  /**
   * Returns a lightweight immutable view bound to an explicit SQLite transaction
   * or savepoint executor. Never mutates `this` or sibling scoped views.
   */
  withTransaction(tx: TransactionScope): MemoryServiceImpl {
    return new MemoryServiceImpl(this.engine, {
      parentView: this,
      txExecutor: tx,
      isScopedView: this.isScopedView,
      activeScope: this.activeScope,
      namespaceKey: this.namespaceKey,
      revalidateToolScope: this.revalidateToolScope,
    });
  }

  runInTransaction<T>(
    fn: (txView: MemoryServiceImpl) => T,
    behavior: TransactionBehavior = 'immediate',
  ): T {
    if (this.txExecutor !== null) return fn(this);
    return this.vfsDatabase.transaction(tx => fn(this.withTransaction(tx)), { behavior });
  }

  /**
   * Rust `SAVEPOINT` semantics: inside an existing transaction uses a nested
   * savepoint; outside a transaction opens `BEGIN DEFERRED` + `SAVEPOINT` so
   * the write lock is taken lazily on the first write.
   */
  runInSavepoint<T>(fn: (spView: MemoryServiceImpl) => T): T {
    if (this.txExecutor !== null) {
      return this.txExecutor.savepoint(sp => fn(this.withTransaction(sp)));
    }
    return this.vfsDatabase.transaction(
      tx => tx.savepoint(sp => fn(this.withTransaction(sp))),
      { behavior: 'deferred' },
    );
  }

  get config(): MemoryConfig { return this._config; }
  get decisionBreaker(): FactDecisionBreaker { return this.engine.decisionBreaker; }
  get hostContext(): Context { return this.engine.hostCtx; }
  get vfsDatabase(): DatabaseHandle { return this.engine.vfsDatabase; }
  get deps(): MemoryVfsDependencies { return this.engine.deps; }
  get db(): SqlExecutor { return this.txExecutor ?? this.engine.vfsDatabase; }
  get maintenance() { return this.engine.maintenance; }
  get isDisposed(): boolean { return this.engine.isDisposed; }
  inOuterTransaction(): boolean { return this.txExecutor !== null; }

  dispose(): void { this.engine.dispose(); }
  warn(message: string): void { this.engine.warn(message); }
  info(message: string): void { this.engine.info(message); }
  debug(message: string): void { this.engine.debug(message); }
  warnOnce(key: string, message: string): void { this.engine.warnOnce(key, message); }

  /** Rust `mark_pending` is best-effort at every call site. */
  markPendingBestEffort(resourceId: string): void {
    try { markPending(this.deps, this.db, resourceId); }
    catch (error) { this.warn(`[Memory] Failed to mark pending for indexing: ${errorText(error)}`); }
  }
  markDisabledBestEffort(resourceId: string, reason: string): void {
    try { markDisabled(this.deps, this.db, resourceId, reason); }
    catch (error) { this.warn(`[Memory] Failed to mark index disabled for ${resourceId}: ${errorText(error)}`); }
  }

  // ---------------------------------------------------------------- config & audit

  getAutoExtractFrequency() { return this._config.getAutoExtractFrequency(); }
  getEvolutionTuning() { return this._config.getEvolutionTuning(); }
  isPrivacyMode() { return this._config.isPrivacyMode(); }
  isAutoCreateSubfolders() { return this._config.isAutoCreateSubfolders(); }
  getDefaultCategory() { return this._config.getDefaultCategory(); }
  setPrivacyMode(enabled: boolean) { this._config.setPrivacyMode(enabled); }
  setAutoCreateSubfolders(enabled: boolean) { this._config.setAutoCreateSubfolders(enabled); }
  setDefaultCategory(category: string) { this._config.setDefaultCategory(category); }
  setAutoExtractFrequency(frequency: AutoExtractFrequency) { this._config.setAutoExtractFrequency(frequency); }
  setConfigValue(key: string, value: string): void { this._config.set(key, value); }

  queryAuditLogs(limit: number, offset: number, source: string | null,
    operation: string | null, success: boolean | null) {
    return queryAuditLogs(this.db, limit, offset, source, operation, success);
  }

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

  // ---------------------------------------------------------------- namespace & folders

  resolveReadNamespace(scopeOverride?: MemoryOperationScope | null): ResolvedMemoryNamespace {
    const effectiveScope = scopeOverride !== undefined ? scopeOverride : this.activeScope;
    return resolveMemoryNamespaceReadOnly({
      deps: this.deps,
      db: this.db,
      configuredGlobalRootId: this._config.getConfiguredRootFolderIdWithRepair(),
      scope: effectiveScope,
      lookupGroup: spaceId => this.engine.lookupSpaceGroup(spaceId),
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

  extractionTargets() { return collectExtractionTargets(this); }
  captureExtractionEpoch() { return captureExtractionEpoch(this); }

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
    return digestFields([
      readGuard(this.db, 'authority'), spaceGuard(this.db, scope?.spaceId), root,
      scope?.spaceId, scope?.workspaceId, scope?.targetPool, scope?.memoryScope,
      scope?.namespaceFolderId, this.namespaceKey,
    ]);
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
      getOrCreateGlobalRoot: conn => this._config.getOrCreateRootFolder(conn),
      scope: this.activeScope,
      lookupGroup: spaceId => this.engine.lookupSpaceGroup(spaceId),
    });
  }

  assertWriteFolder(rootId: string, folderId: string): void { assertWriteFolder(this, rootId, folderId); }
  ensureFolder(rootId: string, path: string): string { return ensureFolder(this, rootId, path); }
  resolveFolderId(rootId: string, path: string): string | null { return resolveFolderId(this, rootId, path); }
  validateFolderPath(path: string | null | undefined): void { validateFolderPath(path); }
  inspectWriteFolder(folderPath: string | null | undefined) { return inspectWriteFolder(this, folderPath); }
  resolveWriteTargetFolderId(folderPath: string | null | undefined, strictMissing: boolean): string {
    return resolveWriteTargetFolderId(this, folderPath, strictMissing);
  }
  isNoteInMemoryRoot(noteId: string, rootId: string): boolean { return isNoteInMemoryRoot(this.db, noteId, rootId); }
  isNoteWritableInActiveScope(noteId: string): boolean { return isNoteWritableInActiveScope(this, noteId); }
  ensureNoteReadable(noteId: string): VfsNote {
    return ensureNoteReadableInNamespace(this.deps, this.db, noteId, this.resolveReadNamespace());
  }
  ensureNoteWritable(noteId: string): VfsNote {
    return ensureNoteWritableInNamespace(
      this.deps, this.db, noteId, this.resolveReadNamespace(), this.activeScope?.targetPool,
    );
  }
  ensureNoteInMemoryRoot(noteId: string): VfsNote { return this.ensureNoteReadable(noteId); }
  noteRelativeFolderPath(noteId: string, ownerRootId?: string | null): string {
    return noteRelativeFolderPath(this, noteId, ownerRootId);
  }
  findSystemFolderId(rootId: string): string | null { return findSystemFolderId(this.db, rootId); }
  ensureSystemFolderId(): string { return ensureSystemFolderId(this); }

  // ---------------------------------------------------------------- daily log

  findDailyLogFolderId(): string | null { return this.dailyLog.findDailyLogFolderId(); }
  dailyLogSnapshot(date: string): { noteId: string; updatedAt: string; content: string } | null {
    return this.dailyLog.dailyLogSnapshot(date);
  }
  appendDailyLog(
    date: string,
    entry: string,
    beforeFirstCommit?: () => void,
    provenanceTags?: readonly string[],
  ): DailyLogAppendOutcome {
    return this.dailyLog.appendDailyLog(date, entry, beforeFirstCommit, provenanceTags);
  }
  listRecentDailyLogs(days: number): DailyLogRecord[] { return this.dailyLog.listRecent(days); }

  // ---------------------------------------------------------------- learner profile & hard rules

  loadProfile(scopeOverride?: MemoryOperationScope | null): LearnerProfile | null {
    return scopeOverride !== undefined
      ? this.scoped(scopeOverride).profiles.loadProfile()
      : this.profiles.loadProfile();
  }
  renderLearnerProfile(profile: LearnerProfile): string { return renderLearnerProfile(profile); }
  isProfileContentEmpty(profile: LearnerProfile): boolean { return isProfileContentEmpty(profile); }
  loadProfileHistory(): LearnerProfile[] { return this.profiles.loadProfileHistory(); }
  profileHistorySnapshot(): { noteId: string; updatedAt: string; content: string } | null {
    return this.profiles.profileHistorySnapshot();
  }
  applyProfileUpdate(update: LearnerProfileUpdate, options: ProfileUpdateOptions): LearnerProfileApplyOutcome {
    return this.profiles.applyProfileUpdate(update, options);
  }
  applyProfilePromotionUpdate(
    update: LearnerProfileUpdate,
    fingerprint: string,
    options: ProfileUpdateOptions,
  ): LearnerProfileApplyOutcome {
    return this.profiles.applyProfilePromotionUpdate(update, fingerprint, options);
  }
  upsertWeakPointFromMastery(concept: string, evidence: MasteryWeakPointEvidence): void {
    this.profiles.upsertWeakPointFromMastery(concept, evidence);
  }
  removeWeakPointFromMastery(concept: string): void {
    this.profiles.removeWeakPointFromMastery(concept);
  }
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

  // ---------------------------------------------------------------- read/write & delete hook

  read(noteId: string): MemoryReadOutput | null { return this.writes.read(noteId); }
  readWithAbsoluteFolderPath(noteId: string): MemoryReadOutput | null {
    return readWithAbsoluteFolderPath(this, noteId);
  }
  write(folderPath: string | null | undefined, title: string, content: string, mode: WriteMode): MemoryWriteOutput {
    return this.writes.write(folderPath, title, content, mode);
  }
  appendById(noteId: string, title: string, content: string): MemoryWriteOutput {
    return this.writes.appendById(noteId, title, content);
  }
  updateById(
    noteId: string,
    title: string | null,
    content: string | null,
    source: 'handler' | 'tool_call' | 'semantic_dedup' = 'handler',
  ): MemoryWriteOutput {
    return this.writes.updateById(noteId, title, content, source);
  }
  async delete(noteId: string, source: 'handler' | 'tool_call' | 'semantic_dedup' = 'handler'): Promise<void> {
    return this.writes.delete(noteId, source);
  }

  /**
   * Rust `MemoryNoteDeleteHook::capture_delete`
   * (`dstu-memory/src/memory/delete_hook.rs:92`).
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
      if (!ns.allMemoryFolderIds.has(location.folderId)) return null;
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

  // ---------------------------------------------------------------- search & recall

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

  async search(
    query: string,
    topK: number,
    signal: AbortSignal | null = null,
    scopeOverride?: MemoryOperationScope | null,
  ): Promise<MemorySearchResult[]> {
    return this.searchStore.search(query, topK, signal, scopeOverride);
  }

  getRootFolderId(): string | null {
    if (this.activeScope === undefined || this.activeScope === null) {
      return this._config.getRootFolderId();
    }
    return this.activeWriteRootId();
  }

  async compress(query: string, results: MemorySearchResult[]): Promise<CompressedRetrievalMemory[]> {
    const guarded = requiresRecallCheck(results);
    const rows = [...results];
    if (guarded && !currentRecallRows(rows)) return [];
    const compressed = await compressMemoryResults(
      () => this.memoryDecisionCompletion(), query, rows, message => this.warn(message),
    );
    // Summaries cannot be redacted reliably when even one constituent changed.
    return guarded && !currentRecallRows(rows) ? [] : compressed;
  }

  async searchWithRerank(
    query: string,
    topK: number,
    useQueryRewrite: boolean,
    scopeOverride?: MemoryOperationScope | null,
    signal: AbortSignal | null = null,
  ): Promise<MemorySearchResult[]> {
    return this.searchStore.searchWithRerank(query, topK, useQueryRewrite, scopeOverride, signal);
  }

  async searchWithEmbeddingForPurpose(
    query: string,
    queryEmbedding: readonly number[],
    topK: number,
    purpose: 'user_retrieval' | 'internal_dedup',
  ): Promise<MemorySearchResult[]> {
    return this.searchStore.searchWithEmbeddingForPurpose(query, queryEmbedding, topK, purpose);
  }

  async searchWithEmbedding(query: string, queryEmbedding: readonly number[], topK: number): Promise<MemorySearchResult[]> {
    return this.searchStore.searchWithEmbedding(query, queryEmbedding, topK);
  }

  async searchForPurpose(
    query: string,
    topK: number,
    purpose: 'user_retrieval' | 'internal_dedup' | 'management',
    signal: AbortSignal | null = null,
    scopeOverride?: MemoryOperationScope | null,
  ): Promise<MemorySearchResult[]> {
    return this.searchStore.searchForPurpose(query, topK, purpose, signal, scopeOverride);
  }

  searchForDedup(content: string): Promise<MemorySearchResult[]> {
    return this.searchStore.searchForPurpose(content, 15, 'internal_dedup');
  }

  // ---------------------------------------------------------------- insight projection & maintenance

  refreshInsightProjection(insightId: string, card: InsightProjectionCard | null, refreshJobId: string | null): void {
    const owner = this.engine.insightProjectionOwner;
    if (!owner) return;
    try {
      this.hostContext.storage.database('mistakes').transaction(tx => {
        projectInsightCard(tx, card, insightId, () => owner, false);
      }, { behavior: 'immediate' });
      if (refreshJobId) completeNewRefreshWithConn(this.vfsDatabase, refreshJobId);
    } catch (error) {
      this.warn(`[InsightJobs] deferred projection refresh for ${insightId}: ${String(error)}`);
    }
  }

  runInsightJobs(batchSize: number): number {
    const worker = new InsightJobWorker({
      vfs: this.vfsDatabase,
      mistakes: this.hostContext.storage.database('mistakes'),
      todos: this.deps.repos.todos,
      warn: message => this.warn(message),
      projectionOwner: () => {
        if (this.engine.insightProjectionOwner === null) {
          throw new Error('anki owner service is not available for insight projection');
        }
        return this.engine.insightProjectionOwner;
      },
    });
    return worker.runOnce(batchSize);
  }

  triggerImmediateIndex(resourceId: string): Promise<void> {
    return this.searchStore.triggerImmediateIndex(resourceId);
  }

  spawnPostWriteMaintenance(): Promise<void> {
    return this.engine.maintenance.spawn(this.rootView);
  }

  scheduleAfterWrite(resourceIds: readonly (string | null | undefined)[]): void {
    if (this.isDisposed) return;
    for (const resourceId of resourceIds) {
      if (resourceId !== null && resourceId !== undefined && resourceId !== '') {
        void this.triggerImmediateIndex(resourceId);
      }
    }
    void this.spawnPostWriteMaintenance();
  }

  // ---------------------------------------------------------------- listing, tree & projections

  list(folderPath: string | null | undefined, limit: number, offset: number): MemoryListItem[] {
    return listMemoryItems(this, folderPath, limit, offset);
  }
  getTree(userView = false): Record<string, unknown> | null { return getMemoryTree(this, userView); }
  listShallow(folderPath: string | null | undefined, limit: number, offset: number): MemoryListItem[] {
    return listShallowMemoryItems(this, folderPath, limit, offset);
  }
  exportAll(): MemoryExportItem[] { return exportAllMemories(this); }
  listCategorySummaries(scopeOverride?: MemoryOperationScope | null): MemoryProfileSection[] {
    return listCategorySummaries(this, scopeOverride);
  }
  listCategorySummariesWithMembers(scopeOverride?: MemoryOperationScope | null): MemoryCategorySummary[] {
    return listCategorySummariesWithMembers(this, scopeOverride);
  }
  getProfileSummary(scopeOverride?: MemoryOperationScope | null): string | null {
    return getProfileSummary(this, scopeOverride);
  }
  buildProfileSummary(): string | null { return buildProfileSummary(this); }
  refreshProfileSummary(): void { refreshProfileSummary(this); }
  getProfile(): MemoryProfileSection[] { return getProfileSections(this); }
  toAnkiDocument(
    folderPath: string | null | undefined,
    purposeFilter: string | null | undefined,
    limit: number,
  ): MemoryAnkiDocument {
    return buildAnkiDocument(this, folderPath, purposeFilter, limit);
  }

  // ---------------------------------------------------------------- relations, tags & moves

  addRelation(noteIdA: string, noteIdB: string): void {
    const noteA = this.ensureNoteWritable(noteIdA);
    const noteB = this.ensureNoteWritable(noteIdB);
    this.addRelationWithOcc(noteIdA, noteA.updatedAt, noteIdB, noteB.updatedAt);
  }
  addRelationWithOcc(
    noteIdA: string,
    expectedA: string,
    noteIdB: string,
    expectedB: string,
    source: SmartWriteSource = 'handler',
    sessionId: string | null = null,
  ) {
    return addRelationWithOcc(this, noteIdA, expectedA, noteIdB, expectedB, source, sessionId);
  }
  removeRelation(noteIdA: string, noteIdB: string): void {
    const noteA = this.ensureNoteWritable(noteIdA);
    const noteB = this.ensureNoteWritable(noteIdB);
    this.removeRelationWithOcc(noteIdA, noteA.updatedAt, noteIdB, noteB.updatedAt);
  }
  removeRelationWithOcc(
    noteIdA: string,
    expectedA: string,
    noteIdB: string,
    expectedB: string,
    source: SmartWriteSource = 'handler',
    sessionId: string | null = null,
  ) {
    return removeRelationWithOcc(this, noteIdA, expectedA, noteIdB, expectedB, source, sessionId);
  }
  getRelated(noteId: string): string[] { return getRelatedNoteIds(this, noteId); }
  getRelatedIds(noteId: string): string[] { return this.getRelated(noteId); }
  getTags(noteId: string): string[] { return this.ensureNoteReadable(noteId).tags; }

  updateTags(noteId: string, userTags: readonly string[]): void { this.writes.updateTags(noteId, userTags); }
  updateTagsWithOcc(
    noteId: string,
    expectedUpdatedAt: string,
    userTags: readonly string[],
    source: SmartWriteSource = 'handler',
    sessionId: string | null = null,
  ): [VfsNote, VfsNote] {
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
  moveToFolderWithOcc(
    noteId: string,
    expectedUpdatedAt: string,
    targetFolderPath: string,
    source: SmartWriteSource = 'handler',
    sessionId: string | null = null,
  ): [VfsNote, string] {
    return this.writes.moveToFolderWithOcc(noteId, expectedUpdatedAt, targetFolderPath, source, sessionId);
  }
  async batchDelete(noteIds: readonly string[]): Promise<BatchOperationResult & { changedIds: string[] }> {
    return this.writes.batchDelete(noteIds);
  }
  batchMove(noteIds: readonly string[], targetFolderPath: string): BatchOperationResult & { changedIds: string[] } {
    return this.writes.batchMove(noteIds, targetFolderPath);
  }

  // ---------------------------------------------------------------- smart writes & extraction

  writeSmart(
    folderPath: string | null | undefined,
    title: string,
    content: string,
    memoryType: MemoryType,
    purpose: MemoryPurpose | null,
    idempotencyKey: string | null | undefined,
    source: 'handler' | 'tool_call' | 'auto_extract' = 'handler',
    sessionId: string | null = null,
    correctionContext?: string,
  ): Promise<SmartWriteOutput> {
    return this.writes.writeSmart(
      folderPath, title, content, memoryType, purpose,
      idempotencyKey, source, sessionId, correctionContext,
    );
  }

  memoryDecisionCompletion(): MemoryDecisionCompletion {
    if (this.parentView !== null) return this.parentView.memoryDecisionCompletion();
    return this.engine.memoryDecisionCompletion();
  }

  private flushTarget(scope?: MemoryOperationScope | null): MemoryServiceImpl {
    if (this.activeScope && (scope === undefined || scope === this.activeScope)) return this;
    // Do not give an automatic operation the unscoped administrator view.
    return this.scoped(scope ?? { spaceId: null, memoryScope: 'global_only' });
  }

  extractCompactionSegment(
    segmentText: string,
    signal?: AbortSignal | null,
    scope?: MemoryOperationScope | null,
    queuedPolicy?: string,
  ): Promise<FlushExtraction> {
    return this.flushTarget(scope).extraction.extractCompactionSegment(segmentText, signal, queuedPolicy);
  }

  hasFlushRevocation(): boolean { return hasFlushRevocation(this.db); }

  applyFlushExtraction(extraction: FlushExtraction, options: FlushApplyOptions): Promise<FlushApplyResult> {
    return this.flushTarget(options.scope).extraction.applyFlushExtraction(extraction, options);
  }

  flushSegment(
    segmentText: string,
    sessionId: string | null,
    _segmentId: string | null = null,
    signal?: AbortSignal | null,
    scope?: MemoryOperationScope | null,
  ): Promise<FlushReport> {
    return this.flushTarget(scope).extraction.flushSegment(segmentText, sessionId, signal);
  }

  queryFlushReceipts(segmentId: string): FlushReceipt[] { return listFlushReceipts(this.db, segmentId); }
  getFlushReceipt(segmentId: string, index: number): FlushReceipt | undefined {
    return readFlushReceipt(this.db, segmentId, index);
  }
  cleanupFlushReceipts(segmentId: string): number { return deleteFlushReceipts(this.db, segmentId); }
  tryReserveFlushReceiptWithConn(conn: SqlExecutor, idempotencyKey: string): FlushReceiptReservation | null {
    return tryReserve(conn, idempotencyKey) ?? null;
  }
  renewFlushReceiptWithConn(conn: SqlExecutor, reservation: FlushReceiptReservation): void {
    renewReservation(conn, reservation);
  }
  cacheFlushReceiptWithConn(conn: SqlExecutor, reservation: FlushReceiptReservation, output: SmartWriteOutput): void {
    cacheResult(conn, reservation, output);
  }
  clearFlushReceiptWithConn(conn: SqlExecutor, reservation: FlushReceiptReservation): void {
    clearReservation(conn, reservation);
  }
  listFlushReceiptsWithConn(conn: SqlExecutor, segmentId: string): FlushReceipt[] {
    return listFlushReceipts(conn, segmentId);
  }
  getFlushReceiptWithConn(conn: SqlExecutor, segmentId: string, index: number): FlushReceipt | undefined {
    return readFlushReceipt(conn, segmentId, index);
  }
  cleanupFlushReceiptsWithConn(conn: SqlExecutor, segmentId: string): number {
    return deleteFlushReceipts(conn, segmentId);
  }

  extractMemoryCandidates(
    userContent: string,
    assistantContent: string,
    existingProfile: string | null,
    signal?: AbortSignal | null,
  ): Promise<ExtractionResult> {
    return this.extraction.extractMemoryCandidates(userContent, assistantContent, existingProfile, signal);
  }

  extractAndStoreMemory(
    userContent: string,
    assistantContent: string,
    signal?: AbortSignal | null,
    provenance?: MemoryExtractionProvenance | null,
  ): Promise<number> {
    return this.extraction.extractAndStoreMemory(userContent, assistantContent, signal, provenance);
  }

  writeExplicit(
    folderPath: string | null | undefined,
    title: string,
    content: string,
    memoryType: MemoryType,
    purpose: MemoryPurpose | null,
  ): SmartWriteOutput {
    return this.writes.writeExplicit(folderPath, title, content, memoryType, purpose);
  }

  writeBatch(
    items: readonly {
      title: string; content: string; folderPath?: string | null; memoryType?: string | null;
      memoryPurpose?: string | null; idempotencyKey?: string | null;
    }[],
    defaultFolderPath: string | null | undefined,
    defaultMemoryType: string | null | undefined,
    defaultMemoryPurpose: string | null | undefined,
  ) {
    return this.writes.writeBatch(items, defaultFolderPath, defaultMemoryType, defaultMemoryPurpose);
  }

  // ---------------------------------------------------------------- audit & usage signals

  audit(entry: Partial<AuditEntryInput> & Pick<AuditEntryInput, 'operation' | 'success'>): void {
    insertAuditLog(this.db, {
      source: 'handler', noteId: null, title: null, contentPreview: null, folder: null,
      event: null, confidence: null, reason: null, sessionId: null, durationMs: null,
      extraJson: null, ...entry,
    }, message => this.warn(message));
  }

  auditWriteSmart(
    source: 'handler' | 'tool_call' | 'auto_extract',
    title: string,
    content: string,
    folder: string | null | undefined,
    output: SmartWriteOutput,
    sessionId: string | null,
    durationMs: number,
  ): void {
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

  recordInjectionPresence(noteIds: readonly string[]): void {
    if (noteIds.length === 0) return;
    const nowMs = Date.now();
    try {
      this.runInTransaction(
        txView => recordInjectionPresenceNotes(txView.deps, txView.db, noteIds, nowMs, message => txView.warn(message)),
        'immediate',
      );
    } catch (error) {
      this.warn(`[Memory] Failed to commit injection presence transaction: ${errorText(error)}`);
    }
  }

  recordUsed(noteIds: readonly string[]): void {
    if (noteIds.length === 0) return;
    const nowMs = Date.now();
    try {
      this.runInTransaction(
        txView => recordUsedNotes(txView.deps, txView.db, noteIds, nowMs, message => txView.warn(message)),
        'immediate',
      );
    } catch (error) {
      this.warn(`[Memory] Failed to commit usage signal transaction: ${errorText(error)}`);
    }
  }

  nextNoteUpdatedAt(current: string): string { return nextUpdatedAt(current); }
  addItem(folderId: string | null, itemType: string, itemId: string): void {
    addItemToFolder(this.deps, this.db, folderId, itemType, itemId);
  }
}
