/**
 * Shared plugin-lifetime engine for `dstu.memory`.
 *
 * Holds all stateful singletons that must be shared across root, scoped, and
 * transaction-bound `MemoryServiceImpl` views without prototype cloning or
 * mutable instance overrides:
 * - Cordis `Context`, lazy VFS dependency cache, optional Anki projection owner
 * - Shared `FactDecisionBreaker`, extraction queue state, repaired-root cache
 * - Bounded warning deduplication set
 * - Lifecycle `AbortController` + `MemoryMaintenanceCoordinator`
 */
import type { Context } from '@deepseek-ai/cordis';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type { LogService } from '../../../platform/log/api.ts';
import type { AnkiService } from '../../anki/api.ts';
import type { NotesService } from '../../notes/api.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
import type { MemoryDecisionCompletion } from '../api.ts';
import { vfsDependencies, type MemoryVfsDependencies } from '../repository/vfs.ts';
import {
  createExtractionQueueState, type ExtractionQueueState,
} from './extraction-store.ts';
import { FactDecisionBreaker } from './fact-decision.ts';
import type { MemoryDecisionCallOptions, MemoryDecisionRawPromptFn } from './llm-decision.ts';
import {
  MemoryMaintenanceCoordinator, type MaintenanceCoordinatorOptions,
} from './maintenance-coordinator.ts';
import { LOG_TARGET, ctxGet } from './memory-utils.ts';
import type { SpaceGroupLookupResult } from './namespace-scope.ts';

const MAX_WARNED_KEYS = 256;

export interface MemoryEngineOptions {
  readonly maxSpaceThrottles?: MaintenanceCoordinatorOptions['maxSpaceThrottles'];
}

export class MemoryEngine {
  readonly hostCtx: Context;
  readonly decisionBreaker = new FactDecisionBreaker();
  readonly extractionQueue: ExtractionQueueState = createExtractionQueueState();
  readonly repairedRoots = new Set<string>();
  readonly maintenance: MemoryMaintenanceCoordinator;
  private readonly lifecycle = new AbortController();
  private readonly warnedKeys = new Set<string>();
  private depsCache: MemoryVfsDependencies | null = null;
  private projectionOwner: AnkiService | null = null;
  private disposed = false;

  constructor(ctx: Context, options?: MemoryEngineOptions) {
    this.hostCtx = ctx;
    this.maintenance = new MemoryMaintenanceCoordinator({
      signal: this.lifecycle.signal,
      warn: message => this.warn(message),
      maxSpaceThrottles: options?.maxSpaceThrottles,
    });
    // L16 is only needed by SRS projection jobs; other memory commands may start without it.
    ctx.inject(['anki'], scoped => {
      this.projectionOwner = scoped.anki;
      scoped.effect(() => () => { this.projectionOwner = null; });
    });
    ctx.effect(() => () => { this.dispose(); });
  }

  get signal(): AbortSignal {
    return this.lifecycle.signal;
  }

  get isDisposed(): boolean {
    return this.disposed || this.lifecycle.signal.aborted;
  }

  get vfsDatabase(): DatabaseHandle {
    return this.hostCtx.storage.database('vfs');
  }

  get insightProjectionOwner(): AnkiService | null {
    return this.projectionOwner;
  }

  /**
   * ARCHITECTURE 附录 A names are preferred; the legacy `@1` keys stay readable
   * until the providing lanes rename their `ctx.provide` calls.
   */
  get deps(): MemoryVfsDependencies {
    if (this.disposed) {
      throw new Error('Memory service has been disposed');
    }
    if (this.depsCache !== null) return this.depsCache;
    const notes = ctxGet(this.hostCtx, 'notes') as NotesService | undefined;
    const repos = ctxGet(this.hostCtx, 'vfsRepo') as VfsReposService | undefined;
    if (notes === undefined) throw new Error('notes service is not available');
    if (repos === undefined) throw new Error('vfsRepo service is not available');
    this.depsCache = vfsDependencies(notes, repos);
    return this.depsCache;
  }

  private logger() {
    if (this.disposed) return null;
    const logService = ctxGet(this.hostCtx, 'log') as LogService | undefined;
    return logService ? logService.logger(LOG_TARGET) : null;
  }

  warn(message: string): void {
    this.logger()?.warn(message);
  }

  info(message: string): void {
    this.logger()?.info(message);
  }

  debug(message: string): void {
    this.logger()?.debug(message);
  }

  warnOnce(key: string, message: string): void {
    if (this.warnedKeys.has(key)) return;
    if (this.warnedKeys.size >= MAX_WARNED_KEYS) {
      const oldest = this.warnedKeys.values().next().value;
      if (oldest !== undefined) this.warnedKeys.delete(oldest);
    }
    this.warnedKeys.add(key);
    this.warn(message);
  }

  lookupSpaceGroup(spaceId: string): SpaceGroupLookupResult | null {
    if (this.disposed) return null;
    try {
      const scopePort = this.hostCtx.get('chatRetrievalScope');
      return scopePort?.inspectSpaceGroup?.(spaceId) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * L02 `LLMManager::call_memory_decision_raw_prompt` is the only external
   * dependency; tests may provide an `llm` double but the L17 write/idempotency
   * path always stays real (`writeSmart` + `memory_write_idempotency`).
   */
  memoryDecisionCompletion(): MemoryDecisionCompletion {
    const llm = ctxGet(this.hostCtx, 'llmRawPrompt') as
      { callMemoryDecisionRawPrompt?: MemoryDecisionRawPromptFn } | undefined;
    const call = llm?.callMemoryDecisionRawPrompt;
    if (llm === undefined || typeof call !== 'function') {
      throw new Error('L02 service does not expose callMemoryDecisionRawPrompt '
        + '(memory decision role); memory model operation cannot run');
    }
    return {
      callMemoryDecisionRawPrompt: (
        prompt: string,
        signal?: AbortSignal,
        opts?: MemoryDecisionCallOptions,
      ) => (
        opts === undefined
          ? call.call(llm, prompt, signal)
          : call.call(llm, prompt, signal, opts)
      ),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.maintenance.dispose();
    if (!this.lifecycle.signal.aborted) {
      this.lifecycle.abort(new Error('Memory service disposed'));
    }
    this.projectionOwner = null;
    this.depsCache = null;
    this.warnedKeys.clear();
  }
}
