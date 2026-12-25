/**
 * Post-write maintenance coordinator for `dstu.memory`.
 *
 * Owns:
 * - Single-flight coalesced serialization (at most one active pass + one queued
 *   follow-up pass, preventing unbounded promise-chain growth under write bursts).
 * - Lifecycle `AbortSignal` cancellation so plugin teardown aborts in-flight LLM
 *   maintenance calls and drops queued passes cleanly.
 * - Bounded LRU per-space throttle registry with automatic pruning of inactive
 *   Study Space bindings.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import type {
  AutoExtractFrequency, EvolutionTuning, MemoryConfigOutput, MemoryDecisionCompletion,
  MemoryListItem, MemoryOperationScope,
} from '../api.ts';
import { insertAuditLog, type AuditEntryInput } from '../repository/audit.ts';
import { countActiveMemories } from '../repository/dedup-readiness.ts';
import {
  folderExists, listActiveSpaceMemoryBindings, type MemoryVfsDependencies,
} from '../repository/vfs.ts';
import type { VfsIndexService } from '../../vfs-index/api.ts';
import { refreshAllCategories, type CategoryRefreshHost } from './category-manager.ts';
import { evolutionIntervalMs, shouldRefreshCategories, type MemoryConfig } from './config.ts';
import type { DailyLogRecord } from './evolution.ts';
import {
  EvolutionThrottle, runThrottledEvolution, type EvolutionCycleHost,
} from './evolution-cycle.ts';
import type { LearnerProfile, LearnerProfileUpdate } from './learner-profile.ts';
import type { MemoryDecisionCallOptions } from './llm-decision.ts';
import { errorText, ctxGet } from './memory-utils.ts';
import type { LearnerProfileApplyOutcome, ProfileUpdateOptions } from './profile-store.ts';
import {
  PromotionThrottle, runPromotionThrottled, type PromotionPassHost,
} from './promotion-pass.ts';
import {
  SemanticDedupThrottle, createSemanticDedupHost, runSemanticDedupThrottled,
  type SemanticDedupService,
} from './semantic-dedup.ts';

export const DEFAULT_MAX_SPACE_THROTTLES = 256;

export interface SpaceThrottleBundle {
  readonly evolution: EvolutionThrottle;
  readonly promotion: PromotionThrottle;
  readonly dedup: SemanticDedupThrottle;
}

export interface MaintenanceTarget extends SemanticDedupService {
  readonly db: SqlExecutor;
  readonly vfsDatabase: DatabaseHandle;
  readonly hostContext: Context;
  readonly deps: MemoryVfsDependencies;
  readonly config: MemoryConfig;
  readonly namespaceKey: string | undefined;
  scoped(
    scope: MemoryOperationScope | null | undefined,
    opts?: { namespaceKey?: string; revalidateToolScope?: () => void },
  ): MaintenanceTarget;
  getRootFolderId(): string | null;
  getTree(userView?: boolean): Record<string, unknown> | null;
  listShallow(folderPath: string | null | undefined, limit: number, offset: number): MemoryListItem[];
  findSystemFolderId(rootId: string): string | null;
  ensureSystemFolderId(): string;
  listRecentDailyLogs(days: number): DailyLogRecord[];
  loadProfile(): LearnerProfile | null;
  applyProfilePromotionUpdate(
    update: LearnerProfileUpdate,
    fingerprint: string,
    options: ProfileUpdateOptions,
  ): LearnerProfileApplyOutcome;
  refreshProfileSummary(): void;
  markPendingBestEffort(resourceId: string): void;
  markDisabledBestEffort(resourceId: string, reason: string): void;
  getConfig(): MemoryConfigOutput;
  getEvolutionTuning(): EvolutionTuning;
  getAutoExtractFrequency(): AutoExtractFrequency;
  isPrivacyMode(): boolean;
  audit(entry: Partial<AuditEntryInput> & Pick<AuditEntryInput, 'operation' | 'success'>): void;
  memoryDecisionCompletion(): MemoryDecisionCompletion;
}

export interface MaintenanceCoordinatorOptions {
  readonly signal: AbortSignal;
  readonly warn: (message: string) => void;
  readonly maxSpaceThrottles?: number;
}

function maintenanceAbortError(): Error {
  const error = new Error('Memory maintenance aborted');
  error.name = 'AbortError';
  return error;
}

export function withLifecycleCompletion(
  getCompletion: () => MemoryDecisionCompletion,
  lifecycleSignal: AbortSignal,
): () => MemoryDecisionCompletion {
  return () => ({
    callMemoryDecisionRawPrompt: (
      prompt: string,
      callerSignal?: AbortSignal,
      opts?: MemoryDecisionCallOptions,
    ) => {
      if (lifecycleSignal.aborted) {
        return Promise.reject(maintenanceAbortError());
      }
      let inner: MemoryDecisionCompletion;
      try {
        inner = getCompletion();
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
      const effectiveSignal = callerSignal === undefined || callerSignal === lifecycleSignal
        ? lifecycleSignal
        : AbortSignal.any([lifecycleSignal, callerSignal]);
      return opts === undefined
        ? inner.callMemoryDecisionRawPrompt(prompt, effectiveSignal)
        : inner.callMemoryDecisionRawPrompt(prompt, effectiveSignal, opts);
    },
  });
}

export class MemoryMaintenanceCoordinator {
  private readonly lifecycleSignal: AbortSignal;
  private readonly warn: (message: string) => void;
  private readonly maxSpaceThrottles: number;
  private readonly globalThrottles: SpaceThrottleBundle = {
    evolution: new EvolutionThrottle(),
    promotion: new PromotionThrottle(),
    dedup: new SemanticDedupThrottle(),
  };
  private readonly spaceThrottles = new Map<string, SpaceThrottleBundle>();
  private inFlight: Promise<void> | null = null;
  private pending: Promise<void> | null = null;
  private pendingTarget: MaintenanceTarget | null = null;
  private pendingResolve: (() => void) | null = null;
  private disposed = false;

  constructor(options: MaintenanceCoordinatorOptions) {
    this.lifecycleSignal = options.signal;
    this.warn = options.warn;
    this.maxSpaceThrottles = Math.max(1, options.maxSpaceThrottles ?? DEFAULT_MAX_SPACE_THROTTLES);
  }

  get isDisposed(): boolean {
    return this.disposed || this.lifecycleSignal.aborted;
  }

  get spaceThrottleCount(): number {
    return this.spaceThrottles.size;
  }

  get hasInFlightWork(): boolean {
    return this.inFlight !== null || this.pending !== null;
  }

  dispose(): void {
    this.disposed = true;
    this.pendingTarget = null;
    if (this.pendingResolve !== null) {
      const resolve = this.pendingResolve;
      this.pending = null;
      this.pendingResolve = null;
      resolve();
    }
    this.spaceThrottles.clear();
  }

  /**
   * Serialized, coalesced post-write maintenance runner.
   *
   * - If idle: starts a maintenance pass immediately.
   * - If busy with no queued follow-up: schedules one follow-up pass after the active pass.
   * - If busy with a queued follow-up that has not started yet: coalesces onto that pending pass.
   * - If disposed: resolves immediately without touching storage or LLM services.
   */
  spawn(rootTarget: MaintenanceTarget): Promise<void> {
    if (this.isDisposed) return Promise.resolve();
    if (this.inFlight === null) {
      return this.startWorker(rootTarget);
    }
    this.pendingTarget = rootTarget;
    if (this.pending === null) {
      let resolvePending!: () => void;
      this.pending = new Promise<void>(resolve => { resolvePending = resolve; });
      this.pendingResolve = resolvePending;
    }
    return this.pending;
  }

  private safeWarn(message: string): boolean {
    try {
      this.warn(message);
      return true;
    } catch {
      return false;
    }
  }

  private startWorker(initialTarget: MaintenanceTarget): Promise<void> {
    if (this.isDisposed) return Promise.resolve();
    let resolveFirst!: () => void;
    const firstPromise = new Promise<void>(resolve => { resolveFirst = resolve; });
    this.inFlight = firstPromise;

    const drive = async (): Promise<void> => {
      let target: MaintenanceTarget | null = initialTarget;
      let resolveBatch: (() => void) | null = resolveFirst;
      try {
        while (target !== null && !this.isDisposed) {
          try {
            await this.executePass(target);
          } catch (error) {
            if (!this.isDisposed) {
              this.safeWarn(`[Memory] Post-write maintenance chain failed: ${errorText(error)}`);
            }
          }
          const finishCurrent = resolveBatch;
          resolveBatch = null;
          finishCurrent?.();
          if (this.pendingTarget !== null && !this.isDisposed) {
            target = this.pendingTarget;
            resolveBatch = this.pendingResolve;
            this.inFlight = this.pending;
            this.pending = null;
            this.pendingTarget = null;
            this.pendingResolve = null;
          } else {
            target = null;
          }
        }
      } catch (error) {
        if (!this.isDisposed) {
          this.safeWarn(`[Memory] Post-write maintenance worker failed unexpectedly: ${errorText(error)}`);
        }
      } finally {
        resolveBatch?.();
        this.inFlight = null;
        if (this.pendingResolve !== null) {
          const resolve = this.pendingResolve;
          this.pending = null;
          this.pendingTarget = null;
          this.pendingResolve = null;
          resolve();
        }
      }
    };

    void drive();
    return firstPromise;
  }

  getOrCreateSpaceThrottles(spaceId: string): SpaceThrottleBundle {
    const existing = this.spaceThrottles.get(spaceId);
    if (existing !== undefined) {
      // Refresh LRU order.
      this.spaceThrottles.delete(spaceId);
      this.spaceThrottles.set(spaceId, existing);
      return existing;
    }
    const created: SpaceThrottleBundle = {
      evolution: new EvolutionThrottle(),
      promotion: new PromotionThrottle(),
      dedup: new SemanticDedupThrottle(),
    };
    this.spaceThrottles.set(spaceId, created);
    while (this.spaceThrottles.size > this.maxSpaceThrottles) {
      const oldestKey = this.spaceThrottles.keys().next().value;
      if (oldestKey === undefined) break;
      this.spaceThrottles.delete(oldestKey);
    }
    return created;
  }

  pruneSpaceThrottles(activeSpaceIds: ReadonlySet<string>): number {
    let removed = 0;
    for (const key of this.spaceThrottles.keys()) {
      if (!activeSpaceIds.has(key)) {
        this.spaceThrottles.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  private async executePass(root: MaintenanceTarget): Promise<void> {
    if (this.isDisposed) return;
    const globalRootId = root.config.getRootFolderId();
    const bindings = listActiveSpaceMemoryBindings(root.db).filter(
      b => b.memoryFolderId !== null && folderExists(root.db, b.memoryFolderId),
    );
    const activeSpaceIds = new Set(bindings.map(b => b.spaceId));
    this.pruneSpaceThrottles(activeSpaceIds);

    if (globalRootId !== null && folderExists(root.db, globalRootId)) {
      const globalTarget = bindings.length > 0
        ? root.scoped({ spaceId: null, memoryScope: 'global_only' })
        : root;
      await this.runNamespaceMaintenancePass(root, globalTarget, globalRootId, this.globalThrottles);
    }

    for (const binding of bindings) {
      if (this.isDisposed) return;
      const spaceId = binding.spaceId;
      const spaceFolderId = binding.memoryFolderId!;
      const throttles = this.getOrCreateSpaceThrottles(spaceId);
      const spaceTarget = root.scoped(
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
      await this.runNamespaceMaintenancePass(root, spaceTarget, spaceFolderId, throttles);
    }
  }

  private async runNamespaceMaintenancePass(
    root: MaintenanceTarget,
    target: MaintenanceTarget,
    rootFolderId: string,
    throttles: SpaceThrottleBundle,
  ): Promise<void> {
    if (this.isDisposed) return;
    try {
      target.refreshProfileSummary();
    } catch (error) {
      if (this.isDisposed) return;
      root.warn(`[Memory] Post-write profile refresh failed: ${errorText(error)}`);
    }

    if (this.isDisposed) return;
    const frequency = root.config.getAutoExtractFrequency();
    const privacyMode = root.config.isPrivacyMode();
    if (!privacyMode) {
      let shouldRefresh = false;
      try {
        shouldRefresh = shouldRefreshCategories(frequency, countActiveMemories(root.db, rootFolderId));
      } catch (error) {
        if (this.isDisposed) return;
        root.debug(`[Memory] Failed to count active memories before category refresh: ${errorText(error)}`);
      }
      if (shouldRefresh && !this.isDisposed) {
        try {
          await refreshAllCategories(this.buildCategoryRefreshHost(target));
        } catch (error) {
          if (this.isDisposed) return;
          root.warn(`[Memory] Post-write category refresh failed: ${errorText(error)}`);
        }
      }
    }

    if (this.isDisposed) return;
    await runThrottledEvolution(this.buildEvolutionCycleHost(target), evolutionIntervalMs(frequency), throttles.evolution);

    if (!privacyMode && !this.isDisposed) {
      await runPromotionThrottled(this.buildPromotionPassHost(target), evolutionIntervalMs(frequency), throttles.promotion);
      if (this.isDisposed) return;
      await runSemanticDedupThrottled(this.buildSemanticDedupHost(target), frequency, throttles.dedup);
    }
  }

  private maintenanceLog(target: MaintenanceTarget) {
    return {
      info: (message: string) => { if (!this.isDisposed) target.info(message); },
      warn: (message: string) => { if (!this.isDisposed) target.warn(message); },
      debug: (message: string) => { if (!this.isDisposed) target.debug(message); },
    };
  }

  private buildCategoryRefreshHost(target: MaintenanceTarget): CategoryRefreshHost {
    return {
      get db() { return target.db; },
      get deps() { return target.deps; },
      namespaceKey: target.namespaceKey,
      signal: this.lifecycleSignal,
      getTree: () => target.getTree(),
      listShallow: (folderPath, limit, offset) => target.listShallow(folderPath, limit, offset),
      findSystemFolderId: () => {
        const rid = target.getRootFolderId();
        return rid === null ? null : target.findSystemFolderId(rid);
      },
      systemFolderId: () => target.ensureSystemFolderId(),
      completion: withLifecycleCompletion(() => target.memoryDecisionCompletion(), this.lifecycleSignal),
      log: this.maintenanceLog(target),
    };
  }

  private buildPromotionPassHost(target: MaintenanceTarget): PromotionPassHost {
    return {
      namespaceKey: target.namespaceKey,
      signal: this.lifecycleSignal,
      listRecentDailyLogs: days => target.listRecentDailyLogs(days),
      getConfig: key => target.config.get(key),
      setConfig: (key, value) => target.config.set(key, value),
      loadProfile: () => target.loadProfile(),
      applyProfilePromotionUpdate: (update, fingerprint, options) =>
        target.applyProfilePromotionUpdate(update, fingerprint, options),
      completion: withLifecycleCompletion(() => target.memoryDecisionCompletion(), this.lifecycleSignal),
      log: this.maintenanceLog(target),
      nowMs: () => Date.now(),
    };
  }

  private buildEvolutionCycleHost(target: MaintenanceTarget): EvolutionCycleHost {
    return {
      get db() { return target.vfsDatabase; },
      get deps() { return target.deps; },
      tuning: target.config.getEvolutionTuning(),
      signal: this.lifecycleSignal,
      list: (folderPath, limit, offset) => target.list(folderPath ?? null, limit, offset),
      listShallow: (folderPath, limit, offset) => target.listShallow(folderPath, limit, offset),
      getTree: () => target.getTree(),
      markPending: resourceId => {
        if (!this.isDisposed) target.markPendingBestEffort(resourceId);
      },
      disableIndex: (resourceId, reason) => this.disableIndexForEvolution(target, resourceId, reason),
      audit: entry => {
        if (!this.isDisposed) insertAuditLog(target.db, entry, message => target.warn(message));
      },
      log: this.maintenanceLog(target),
      nowMs: () => Date.now(),
    };
  }

  private buildSemanticDedupHost(target: MaintenanceTarget) {
    return createSemanticDedupHost(target, {
      signal: this.lifecycleSignal,
      completion: withLifecycleCompletion(() => target.memoryDecisionCompletion(), this.lifecycleSignal),
      log: this.maintenanceLog(target),
    });
  }

  /** Rust `MemoryEvolution::remove_resource_from_index`. */
  private async disableIndexForEvolution(
    target: MaintenanceTarget,
    resourceId: string,
    reason: string,
  ): Promise<void> {
    if (this.isDisposed) return;
    const index = ctxGet(target.hostContext, 'vfsIndex') as VfsIndexService | undefined;
    if (index !== undefined) {
      try {
        await index.indexing.deleteResourceIndex(resourceId);
      } catch (error) {
        if (!this.isDisposed) {
          target.warn(`[MemoryEvolution] Failed to delete vector chunks for ${resourceId}: ${errorText(error)}`);
        }
      }
    }
    if (!this.isDisposed) {
      target.markDisabledBestEffort(resourceId, reason);
    }
  }
}
