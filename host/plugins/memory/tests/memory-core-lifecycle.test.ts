/**
 * Unit tests for memory core composition, transaction isolation, and lifecycle:
 * - Explicit constructor-backed scoped views sharing a single `MemoryEngine`
 * - Explicit transaction-bound views isolating concurrent SQLite transactions
 * - Lifecycle-safe maintenance coalescing, `AbortSignal` cancellation,
 *   and bounded LRU space-throttle pruning
 * - `LocalMemoryProvider.dispose()` timer cleanup
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFolder, createNote } from '../repository/vfs.ts';
import type { MemoryOperationScope, MemorySearchResult } from '../api.ts';
import {
  CATEGORY_FINGERPRINT_KEY_PREFIX, categoryNoteTitle, encodeCategoryKey,
} from '../src/category-manager.ts';
import {
  EvolutionThrottle, runThrottledEvolution, type EvolutionCycleHost,
} from '../src/evolution-cycle.ts';
import {
  withLifecycleCompletion, type MaintenanceTarget,
} from '../src/maintenance-coordinator.ts';
import {
  PromotionThrottle, runPromotionThrottled, type PromotionPassHost,
} from '../src/promotion-pass.ts';
import { emptyProfile } from '../src/learner-profile.ts';
import {
  createSemanticDedupHost, runSemanticDedupThrottled, SemanticDedupThrottle,
} from '../src/semantic-dedup.ts';
import {
  MemoryMaintenanceCoordinator, MemoryServiceImpl,
} from '../src/service.ts';
import { LocalMemoryProvider, type LocalMemoryProviderHost } from '../src/memory-provider.ts';
import { setupMemoryHost, type MemoryHost } from './support.ts';

let current: MemoryHost | undefined;
afterEach(async () => {
  await current?.dispose();
  current = undefined;
});

async function setup(opts?: Parameters<typeof setupMemoryHost>[0]) {
  current = await setupMemoryHost(opts);
  return current;
}

function serviceOf(host: MemoryHost['host']): MemoryServiceImpl {
  return host.ctx.memory as unknown as MemoryServiceImpl;
}

describe('MemoryServiceImpl explicit composition & transaction isolation', () => {
  it('constructs real MemoryServiceImpl scoped views sharing engine state without mutating siblings', async () => {
    const { host, db, deps } = await setup();
    const root = serviceOf(host);
    const rootFolderA = createFolder(deps, db, 'SpaceA Root', null).id;
    const rootFolderB = createFolder(deps, db, 'SpaceB Root', null).id;

    const scopeA: MemoryOperationScope = {
      spaceId: 'space_a',
      rootFolderId: rootFolderA,
      sessionId: 'sess_a',
      memoryScope: 'space_isolated',
    };
    const scopeB: MemoryOperationScope = {
      spaceId: 'space_b',
      rootFolderId: rootFolderB,
      sessionId: 'sess_b',
      memoryScope: 'space_isolated',
    };

    const viewA = root.scoped(scopeA, { namespaceKey: 'space:space_a' });
    const viewB = root.scoped(scopeB, { namespaceKey: 'space:space_b' });

    expect(viewA).toBeInstanceOf(MemoryServiceImpl);
    expect(viewB).toBeInstanceOf(MemoryServiceImpl);
    expect(viewA).not.toBe(root);
    expect(viewB).not.toBe(viewA);
    expect(root.scoped(undefined)).toBe(root);

    // Scoped metadata stays strictly isolated while engine singletons are shared.
    expect(root.isScopedView).toBe(false);
    expect(viewA.isScopedView).toBe(true);
    expect(viewB.isScopedView).toBe(true);
    expect(viewA.activeScope?.spaceId).toBe('space_a');
    expect(viewB.activeScope?.spaceId).toBe('space_b');
    expect(viewA.namespaceKey).toBe('space:space_a');
    expect(viewB.namespaceKey).toBe('space:space_b');
    expect(viewA.decisionBreaker).toBe(root.decisionBreaker);
    expect(viewB.decisionBreaker).toBe(root.decisionBreaker);
    expect(viewA.deps).toBe(root.deps);
    expect(viewA.maintenance).toBe(root.maintenance);

    // Concurrent scoped writes across spaces never cross-contaminate.
    const [noteA1, noteB1, noteA2, noteB2] = await Promise.all([
      Promise.resolve().then(() => viewA.write('偏好', 'A1', '空间A第一条', 'create')),
      Promise.resolve().then(() => viewB.write('偏好', 'B1', '空间B第一条', 'create')),
      Promise.resolve().then(() => viewA.write('偏好', 'A2', '空间A第二条', 'create')),
      Promise.resolve().then(() => viewB.write('偏好', 'B2', '空间B第二条', 'create')),
    ]);

    expect(viewA.list(null, 20, 0).map(n => n.id).sort()).toEqual([noteA1.noteId, noteA2.noteId].sort());
    expect(viewB.list(null, 20, 0).map(n => n.id).sort()).toEqual([noteB1.noteId, noteB2.noteId].sort());
    expect(viewA.read(noteB1.noteId)).toBeNull();
    expect(viewB.read(noteA1.noteId)).toBeNull();
    expect(viewA.getTags(noteA1.noteId)).toEqual(expect.arrayContaining(['_space:space_a', '_session:sess_a']));
    expect(viewB.getTags(noteB1.noteId)).toEqual(expect.arrayContaining(['_space:space_b', '_session:sess_b']));
  });

  it('binds transactions immutably via withTransaction/runInTransaction without mutating root or sibling views', async () => {
    const { host, db } = await setup();
    const root = serviceOf(host);
    const globalView = root.scoped({ spaceId: null, memoryScope: 'global_only' });
    root.getOrCreateRootFolder();

    expect(root.inOuterTransaction()).toBe(false);
    expect(globalView.inOuterTransaction()).toBe(false);

    let capturedTxView: MemoryServiceImpl | undefined;
    expect(() => {
      root.runInTransaction(txView => {
        capturedTxView = txView;
        expect(txView).toBeInstanceOf(MemoryServiceImpl);
        expect(txView).not.toBe(root);
        expect(txView.inOuterTransaction()).toBe(true);
        expect(txView.isScopedView).toBe(false);
        expect(txView.scoped(undefined)).toBe(txView);
        expect(txView.scoped(undefined).isScopedView).toBe(false);
        // Critical concurrency guarantee: root and sibling views are NEVER mutated!
        expect(root.inOuterTransaction()).toBe(false);
        expect(globalView.inOuterTransaction()).toBe(false);
        expect(root.db).toBe(root.vfsDatabase);
        expect(globalView.db).toBe(root.vfsDatabase);
        expect(txView.db).not.toBe(root.vfsDatabase);

        // Mutations made through txView (including config + note writes) roll back atomically.
        txView.setConfigValue('tx_probe_key', 'rolled_back_value');
        txView.write('偏好', '事务中笔记', '应当被回滚', 'create');
        expect(txView.config.get('tx_probe_key')).toBe('rolled_back_value');

        throw new Error('force-tx-rollback');
      }, 'immediate');
    }).toThrow('force-tx-rollback');

    expect(capturedTxView).toBeDefined();
    expect(root.inOuterTransaction()).toBe(false);
    expect(globalView.inOuterTransaction()).toBe(false);
    expect(root.config.get('tx_probe_key')).toBeNull();
    expect(root.list(null, 20, 0)).toEqual([]);

    // Nested savepoint inside an outer transaction rolls back only the inner change.
    const noteA = root.write(null, 'RelA', 'alpha', 'create');
    const noteB = root.write(null, 'RelB', 'beta', 'create');
    const versionA = root.read(noteA.noteId)!.updatedAt;
    const versionB = root.read(noteB.noteId)!.updatedAt;

    db.transaction(tx => {
      const txSvc = root.withTransaction(tx);
      expect(txSvc.inOuterTransaction()).toBe(true);
      expect(root.inOuterTransaction()).toBe(false);

      txSvc.setConfigValue('outer_tx_kept', 'yes');
      expect(() => {
        txSvc.runInSavepoint(spView => {
          spView.setConfigValue('inner_sp_reverted', 'no');
          throw new Error('inner-savepoint-abort');
        });
      }).toThrow('inner-savepoint-abort');

      const rel = txSvc.addRelationWithOcc(noteA.noteId, versionA, noteB.noteId, versionB);
      expect(rel.changed).toBe(true);
    }, { behavior: 'immediate' });

    expect(root.config.get('outer_tx_kept')).toBe('yes');
    expect(root.config.get('inner_sp_reverted')).toBeNull();
    expect(root.getRelated(noteA.noteId)).toEqual([noteB.noteId]);
    expect(root.getRelated(noteB.noteId)).toEqual([noteA.noteId]);
  });

  it('prevents async crosstalk between concurrent writeSmart and sibling scoped views', async () => {
    const releases: Array<() => void> = [];
    const { host, retrieval } = await setup({
      memoryDecision: () => new Promise<string>(resolve => {
        releases.push(() => resolve(JSON.stringify({
          event: 'ADD', target_note_id: null, confidence: 0.95, reason: 'distinct',
        })));
      }),
    });
    const root = serviceOf(host);
    const scope1 = root.scoped({ spaceId: null, sessionId: 's1', memoryScope: 'global_only' });
    const scope2 = root.scoped({ spaceId: null, sessionId: 's2', memoryScope: 'global_only' });

    // Seed one fact and return it from retrieval so both concurrent writes deterministically
    // overlap at the async LLM decision gate.
    const seed = root.write('偏好', '初始偏好', '喜欢简洁清晰的推导步骤', 'create');
    retrieval.responder = async request => ({
      capabilitySnapshot: {} as never,
      plan: { queryModality: 'text', topK: request.topK, routes: [], imageFallbackChain: [] },
      result: {
        hits: [{
          hit: {
            identity: { resourceId: seed.resourceId, chunkIndex: 0, pageIndex: null, timeRange: null },
            embeddingId: '', text: '喜欢简洁清晰的推导步骤', title: '初始偏好', resourceType: 'note',
            sourceId: null, folderId: null, blobHash: null, imageUrl: null, rawScore: null, metadata: null,
          },
          rrfScore: 1, normalizedScore: null, rerankScore: null, provenance: [],
        }],
        failures: [],
      },
      queryDerivations: [],
    });

    const p1 = scope1.writeSmart('偏好', '偏好一', '喜欢工程类比来理解概念', 'fact', null, 'k-concurrent-1');
    const p2 = scope2.writeSmart('偏好', '偏好二', '喜欢每轮结束附带自测题', 'fact', null, 'k-concurrent-2');

    await vi.waitFor(() => { expect(releases).toHaveLength(2); });
    expect(root.inOuterTransaction()).toBe(false);
    expect(scope1.inOuterTransaction()).toBe(false);
    expect(scope2.inOuterTransaction()).toBe(false);

    while (releases.length > 0) releases.shift()!();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.event).toBe('ADD');
    expect(r2.event).toBe('ADD');
    expect(scope1.getTags(r1.noteId)).toContain('_session:s1');
    expect(scope2.getTags(r2.noteId)).toContain('_session:s2');
    expect(scope1.getTags(r1.noteId)).not.toContain('_session:s2');
    expect(scope2.getTags(r2.noteId)).not.toContain('_session:s1');
  });
});

describe('MemoryMaintenanceCoordinator lifecycle, coalescing, and bounded throttles', () => {
  it('coalesces concurrent maintenance bursts into at most one in-flight and one pending pass', async () => {
    let llmCallCount = 0;
    let releaseFirstCall: (() => void) | null = null;
    const { host } = await setup({
      memoryDecision: () => {
        llmCallCount += 1;
        if (llmCallCount === 1) {
          return new Promise<string>(resolve => {
            releaseFirstCall = () => resolve('- 第一轮摘要');
          });
        }
        return '- 后续摘要';
      },
    });
    const service = serviceOf(host);
    service.write('偏好', '作息', '喜欢早起复习', 'create');

    // Start pass 1 (blocks on the first LLM call).
    const first = service.spawnPostWriteMaintenance();
    await vi.waitFor(() => { expect(releaseFirstCall).not.toBeNull(); });

    // Mutate note while pass 1 is in-flight and burst 8 maintenance spawns.
    const note = service.list('偏好', 10, 0)[0]!;
    service.updateById(note.id, '作息', '改为晚上集中复习');
    const burst = Array.from({ length: 8 }, () => service.spawnPostWriteMaintenance());

    // All 8 burst calls coalesce onto the exact same pending promise.
    for (const promise of burst) {
      expect(promise).toBe(burst[0]);
    }

    releaseFirstCall!();
    await Promise.all([first, ...burst]);

    // Exactly 2 passes ran: pass 1 saw the initial note; the single coalesced pass 2 saw the updated note.
    expect(llmCallCount).toBe(2);
    expect(service.listCategorySummaries()).toEqual([{ category: '偏好', content: '- 后续摘要' }]);
  });

  it('aborts in-flight maintenance via AbortSignal and drops queued work on plugin dispose()', async () => {
    const receivedSignals: AbortSignal[] = [];
    let markStarted: (() => void) | null = null;
    const started = new Promise<void>(resolve => { markStarted = resolve; });

    const fx = await setup({
      memoryDecision: (_prompt, signal) => {
        if (signal) receivedSignals.push(signal);
        markStarted?.();
        return new Promise<string>((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('aborted by dispose');
            err.name = 'AbortError';
            reject(err);
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    });
    const service = serviceOf(fx.host);
    service.write('偏好', '学习时间', '每天晚上八点背单词', 'create');

    const first = service.spawnPostWriteMaintenance();
    await started;
    // Queue a coalesced follow-up while the first pass is blocked on LLM.
    const queued = service.spawnPostWriteMaintenance();

    expect(receivedSignals).toHaveLength(1);
    expect(receivedSignals[0]!.aborted).toBe(false);

    // Disposing the host triggers ctx.effect -> engine.dispose() -> maintenance abort.
    await fx.dispose();
    current = undefined;

    expect(service.isDisposed).toBe(true);
    expect(receivedSignals[0]!.aborted).toBe(true);

    // Both in-flight and queued promises settle cleanly without rejection or extra LLM calls.
    await expect(first).resolves.toBeUndefined();
    await expect(queued).resolves.toBeUndefined();
    expect(receivedSignals).toHaveLength(1);

    // Spawning after dispose is an immediate no-op.
    await expect(service.spawnPostWriteMaintenance()).resolves.toBeUndefined();
    expect(receivedSignals).toHaveLength(1);
    expect(service.maintenance.spaceThrottleCount).toBe(0);
  });

  it('stops category refresh immediately on service.dispose() without touching subsequent categories, SQLite, or re-caching deps', async () => {
    let llmCalls = 0;
    let markStarted: (() => void) | null = null;
    const started = new Promise<void>(resolve => { markStarted = resolve; });

    const fx = await setup({
      memoryDecision: (_prompt, signal) => {
        llmCalls += 1;
        markStarted?.();
        return new Promise<string>((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('aborted mid-category');
            err.name = 'AbortError';
            reject(err);
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    });
    const service = serviceOf(fx.host);
    // Populate two seed categories and plant a stale summary note in an empty seed category
    // ('经历/学科状态') that would be deleted if iteration continued past category 1.
    service.write('偏好', '偏好记录', '偏好图解推导', 'create');
    service.write('偏好/个人背景', '背景记录', '计算机专业研究生', 'create');
    const systemFolderId = service.ensureSystemFolderId();
    const staleEmptyCategoryTitle = categoryNoteTitle(encodeCategoryKey('学科状态', '经历/学科状态'));
    const staleSummary = createNote(fx.deps, fx.db, {
      title: staleEmptyCategoryTitle,
      content: '- 旧学科状态摘要',
      tags: ['_system'],
    }, systemFolderId);

    const listShallowSpy = vi.spyOn(service, 'listShallow');
    const maintenancePromise = service.spawnPostWriteMaintenance();
    await started;

    // Dispose the service directly while SQLite and notes remain open (simulating plugin unload).
    service.dispose();
    await expect(maintenancePromise).resolves.toBeUndefined();

    // Only category 1 ('偏好') was read and dispatched before abort stopped the loop.
    expect(llmCalls).toBe(1);
    expect(listShallowSpy.mock.calls.map(([folder]) => folder)).toEqual(['偏好']);

    // Stale summary note in category 3 was NOT deleted and no category notes/fingerprints were written.
    const staleStillAlive = fx.db.get<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM notes WHERE id = ?1',
      [staleSummary.id],
    );
    expect(staleStillAlive?.deleted_at).toBeNull();
    const categoryNoteTitles = fx.db.all<{ title: string }>(
      "SELECT title FROM notes WHERE title LIKE '__cat_%' AND deleted_at IS NULL",
    ).map(row => row.title);
    expect(categoryNoteTitles).toEqual([staleEmptyCategoryTitle]);
    const persistedFingerprints = fx.db.all<{ key: string }>(
      'SELECT key FROM memory_config WHERE key LIKE ?1',
      [`${CATEGORY_FINGERPRINT_KEY_PREFIX}%`],
    );
    expect(persistedFingerprints).toEqual([]);
    expect(fx.warnings).toEqual([]);

    // MemoryEngine.deps refuses to re-populate depsCache after disposal.
    expect(() => service.deps).toThrow('Memory service has been disposed');
  });

  it('aborts semantic dedup pass immediately across multiple candidates without reading subsequent candidates or writing DB state', async () => {
    const controller = new AbortController();
    const pendingLlm: { resolve?: (value: string) => void } = {};
    const seenSearchSignals: Array<AbortSignal | null | undefined> = [];
    let llmCalls = 0;

    const fx = await setup({
      memoryDecision: (_prompt, signal) => {
        llmCalls += 1;
        return new Promise<string>((resolve, reject) => {
          pendingLlm.resolve = resolve;
          const onAbort = () => {
            const err = new Error('dedup aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    });
    const service = serviceOf(fx.host);
    const cand1 = service.write('偏好', '候选一', '喜欢手写笔记整理公式', 'create').noteId;
    const cand2 = service.write('偏好', '候选二', '喜欢用闪卡复习定义', 'create').noteId;
    const cand3 = service.write('偏好', '候选三', '喜欢每周做错题复盘', 'create').noteId;
    const peer = service.write('偏好', '相似项', '习惯手写整理数学公式', 'create').noteId;
    for (const id of [cand1, cand2, cand3]) {
      fx.db.run(
        'UPDATE notes SET tags = ?1 WHERE id = ?2',
        [JSON.stringify(['_type:fact', '_needs_dedup_review']), id],
      );
    }

    const baseHost = createSemanticDedupHost(service, { signal: controller.signal });
    const readIds: string[] = [];
    const updateSpy = vi.fn(baseHost.updateById);
    const deleteSpy = vi.fn(baseHost.delete);
    const setConfigSpy = vi.fn(baseHost.setConfigValue!);
    const dedupHost = {
      ...baseHost,
      read: (id: string) => {
        readIds.push(id);
        return baseHost.read(id);
      },
      searchForPurpose: async (
        _query: string,
        _topK: number,
        _purpose: 'internal_dedup',
        signal?: AbortSignal | null,
      ): Promise<MemorySearchResult[]> => {
        seenSearchSignals.push(signal);
        return [{ noteId: peer, noteTitle: '相似项', folderPath: '偏好', chunkText: '习惯手写整理数学公式', score: 0.9, updatedAt: null }];
      },
      updateById: updateSpy,
      delete: deleteSpy,
      setConfigValue: setConfigSpy,
      nowMs: () => 1_700_000_000_000,
    };

    const throttle = new SemanticDedupThrottle();
    const runPromise = runSemanticDedupThrottled(dedupHost, 'balanced', throttle);
    await vi.waitFor(() => { expect(llmCalls).toBe(1); });

    // Abort mid-LLM call on candidate 1.
    controller.abort();
    pendingLlm.resolve?.(JSON.stringify({ action: 'merge', keep_note_id: peer, merged_content: '不应写入' }));
    const report = await runPromise;

    expect(report).toBeNull();
    expect(seenSearchSignals).toEqual([controller.signal]);
    expect(llmCalls).toBe(1);
    // Only candidate 1 (initial read + stillCurrent re-read) and its peer were ever read;
    // candidate 2 and candidate 3 were completely untouched.
    expect(readIds).toEqual([cand1, cand1, peer]);
    expect(readIds).not.toContain(cand2);
    expect(readIds).not.toContain(cand3);
    expect(updateSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(setConfigSpy).not.toHaveBeenCalled();
    expect(throttle.lastSemanticDedupMs).toBe(0);
    expect(fx.warnings).toEqual([]);
  });

  it('aborts promotion pass and evolution cycle without post-abort commits or subsequent loop iterations', async () => {
    // 1. Promotion pass: even if the LLM resolves after abort, no profile commit or config write occurs,
    //    and promotionOptions passes a live isCancelled predicate reflecting host.signal.
    const promoController = new AbortController();
    let resolvePromoLlm: ((value: { assistant_message: string }) => void) | null = null;
    const applyProfileSpy = vi.fn();
    const setConfigSpy = vi.fn();
    const promoWarnings: string[] = [];
    const promoHost: PromotionPassHost = {
      signal: promoController.signal,
      listRecentDailyLogs: () => [{ noteId: 'log_1', date: '2026-12-24', content: '- 练习了微积分分部积分' }],
      getConfig: () => null,
      setConfig: setConfigSpy,
      loadProfile: () => null,
      applyProfilePromotionUpdate: applyProfileSpy,
      completion: () => ({
        callMemoryDecisionRawPrompt: () => new Promise(resolve => { resolvePromoLlm = resolve; }),
      }),
      log: {
        info: () => undefined,
        warn: msg => promoWarnings.push(msg),
        debug: () => undefined,
      },
      nowMs: () => 1_700_000_000_000,
    };

    const promoThrottle = new PromotionThrottle();
    const promoPromise = runPromotionThrottled(promoHost, 30 * 60_000, promoThrottle);
    await vi.waitFor(() => { expect(resolvePromoLlm).not.toBeNull(); });
    promoController.abort();
    resolvePromoLlm!({ assistant_message: JSON.stringify({ identity_append: ['考研数学'] }) });

    await expect(promoPromise).resolves.toBeNull();
    expect(applyProfileSpy).not.toHaveBeenCalled();
    expect(setConfigSpy).not.toHaveBeenCalled();
    expect(promoThrottle.lastPromotionMs).toBe(0);
    expect(promoWarnings).toEqual([]);

    // Verify promotionOptions passes live isCancelled tied to host.signal.
    const liveController = new AbortController();
    let capturedIsCancelled: (() => boolean) | undefined;
    const repairHost: PromotionPassHost = {
      ...promoHost,
      signal: liveController.signal,
      getConfig: () => null,
      loadProfile: () => emptyProfile(),
      applyProfilePromotionUpdate: (_update, _fp, options) => {
        capturedIsCancelled = options.isCancelled;
        return {
          profile: { ...emptyProfile(), version: 1 },
          changed: false,
        };
      },
      completion: () => ({
        callMemoryDecisionRawPrompt: async () => ({ assistant_message: '{}' }),
      }),
    };
    const repairReport = await runPromotionThrottled(repairHost, 30 * 60_000, new PromotionThrottle());
    expect(repairReport).not.toBeNull();
    expect(capturedIsCancelled).toBeTypeOf('function');
    expect(capturedIsCancelled!()).toBe(false);
    liveController.abort();
    expect(capturedIsCancelled!()).toBe(true);

    // 2. Evolution cycle: aborting during disableIndex in archiveDormantMemories stops immediately
    //    without archiving subsequent dormant notes, writing post-abort audits, or entering Phase 5.
    const fx = await setup();
    const service = serviceOf(fx.host);
    const oldDate = new Date(Date.now() - 400 * 86_400_000).toISOString().replace('Z', '+00:00');
    const dormant1 = service.write(null, '休眠一', '长期未使用一', 'create').noteId;
    const dormant2 = service.write(null, '休眠二', '长期未使用二', 'create').noteId;
    for (const id of [dormant1, dormant2]) {
      fx.db.run(
        'UPDATE notes SET tags = ?1, updated_at = ?2 WHERE id = ?3',
        [JSON.stringify(['_type:fact', '_stale', '_hits:0']), oldDate, id],
      );
    }

    const evoController = new AbortController();
    const disabledResources: string[] = [];
    const auditSpy = vi.fn();
    let listShallowAfterAbort = 0;
    const listShallowSpy = vi.fn((folderPath: string | null | undefined, limit: number, offset: number) => {
      if (evoController.signal.aborted) listShallowAfterAbort += 1;
      return service.listShallow(folderPath, limit, offset);
    });
    const evoHost: EvolutionCycleHost = {
      db: service.vfsDatabase,
      deps: service.deps,
      tuning: service.getEvolutionTuning(),
      signal: evoController.signal,
      list: (folderPath, limit, offset) => service.list(folderPath, limit, offset),
      listShallow: listShallowSpy,
      getTree: () => service.getTree(),
      markPending: () => undefined,
      disableIndex: async resourceId => {
        disabledResources.push(resourceId);
        evoController.abort();
      },
      audit: auditSpy,
      log: { info: () => undefined, warn: () => undefined, debug: () => undefined },
      nowMs: () => Date.now(),
    };

    const evoThrottle = new EvolutionThrottle();
    const evoResult = await runThrottledEvolution(evoHost, 60_000, evoThrottle);
    expect(evoResult).toBeNull();
    expect(disabledResources).toHaveLength(1);
    expect(auditSpy).not.toHaveBeenCalled();
    expect(evoThrottle.lastEvolutionMs).toBe(0);
    // Exactly one dormant note was archived before disableIndex triggered abort; the second remained untouched.
    const archivedIds = [dormant1, dormant2].filter(id => {
      const tags = JSON.parse(
        fx.db.pluck<string>('SELECT tags FROM notes WHERE id = ?1', [id]) ?? '[]',
      ) as string[];
      return tags.includes('_archived');
    });
    expect(archivedIds).toHaveLength(1);
    // Phase 3 ran before abort, and Phase 5 (enforceCategoryQuota) never invoked listShallow after abort.
    expect(listShallowSpy.mock.calls.length).toBeGreaterThan(0);
    expect(listShallowAfterAbort).toBe(0);
  });

  it('survives a throwing warn callback during a failing maintenance pass without unhandled rejections or wedging spawn()', async () => {
    const controller = new AbortController();
    const warnSpy = vi.fn(() => {
      throw new Error('logger already torn down');
    });
    const coordinator = new MemoryMaintenanceCoordinator({
      signal: controller.signal,
      warn: warnSpy,
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    try {
      const failingTarget = {
        config: {
          getRootFolderId: () => { throw new Error('simulated pass failure'); },
        },
      } as unknown as MaintenanceTarget;

      await expect(coordinator.spawn(failingTarget)).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(coordinator.hasInFlightWork).toBe(false);

      // Subsequent spawn() must NOT be wedged by the previous throwing warn.
      const fx = await setup();
      const service = serviceOf(fx.host);
      service.getOrCreateRootFolder();
      const refreshSpy = vi.spyOn(service, 'refreshProfileSummary');
      await expect(coordinator.spawn(service)).resolves.toBeUndefined();
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(coordinator.hasInFlightWork).toBe(false);

      // Allow any microtasks to flush before checking unhandled rejections.
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('checks lifecycleSignal.aborted lazily in withLifecycleCompletion before invoking getCompletion()', async () => {
    const controller = new AbortController();
    const getCompletion = vi.fn(() => {
      throw new Error('L02 service does not expose callMemoryDecisionRawPrompt');
    });
    const factory = withLifecycleCompletion(getCompletion, controller.signal);

    // Constructing the completion wrapper does not resolve getCompletion eagerly.
    const completion = factory();
    expect(getCompletion).not.toHaveBeenCalled();

    // When non-aborted, missing L02 still surfaces its error as a rejected promise.
    await expect(completion.callMemoryDecisionRawPrompt('hello')).rejects.toThrow(
      'L02 service does not expose callMemoryDecisionRawPrompt',
    );
    expect(getCompletion).toHaveBeenCalledTimes(1);

    // After abort, AbortError takes precedence and getCompletion is never invoked.
    controller.abort();
    await expect(completion.callMemoryDecisionRawPrompt('hello after abort')).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(getCompletion).toHaveBeenCalledTimes(1);
  });

  it('bounds space throttle entries with LRU eviction and prunes inactive spaces', () => {
    const controller = new AbortController();
    const coordinator = new MemoryMaintenanceCoordinator({
      signal: controller.signal,
      warn: () => undefined,
      maxSpaceThrottles: 3,
    });

    const t1 = coordinator.getOrCreateSpaceThrottles('s1');
    const t2 = coordinator.getOrCreateSpaceThrottles('s2');
    const t3 = coordinator.getOrCreateSpaceThrottles('s3');
    expect(coordinator.spaceThrottleCount).toBe(3);

    // Touch s1 so s2 becomes the least recently used entry.
    expect(coordinator.getOrCreateSpaceThrottles('s1')).toBe(t1);
    const t4 = coordinator.getOrCreateSpaceThrottles('s4');
    expect(coordinator.spaceThrottleCount).toBe(3);

    // s2 was evicted; s1, s3, s4 remain.
    expect(coordinator.getOrCreateSpaceThrottles('s1')).toBe(t1);
    expect(coordinator.getOrCreateSpaceThrottles('s3')).toBe(t3);
    expect(coordinator.getOrCreateSpaceThrottles('s4')).toBe(t4);
    expect(coordinator.getOrCreateSpaceThrottles('s2')).not.toBe(t2);

    // Pruning inactive spaces drops every space not in the active set.
    const removed = coordinator.pruneSpaceThrottles(new Set(['s2']));
    expect(removed).toBe(2);
    expect(coordinator.spaceThrottleCount).toBe(1);

    // Dispose clears remaining throttle state cleanly.
    coordinator.dispose();
    expect(coordinator.spaceThrottleCount).toBe(0);
  });

  it('cancels pending LocalMemoryProvider injection presence timers on dispose()', async () => {
    const recordInjectionPresence = vi.fn();
    const hostDouble: LocalMemoryProviderHost = {
      isPrivacyMode: () => false,
      getRootFolderId: () => 'root_1',
      loadHardRules: () => ({ version: 0, updated_at: '', rules: [] }),
      upsertHardRule: () => { throw new Error('unexpected'); },
      removeHardRule: () => { throw new Error('unexpected'); },
      getHardRulesMaxChars: () => 2000,
      getLearnerProfileKernelMaxChars: () => 2000,
      setConfigValue: () => undefined,
      loadProfile: () => null,
      loadProfileHistory: () => [],
      applyProfileUpdate: () => { throw new Error('unexpected'); },
      rollbackProfileToVersion: () => { throw new Error('unexpected'); },
      list: () => [{
        id: 'note_pref_1',
        title: '学习偏好',
        folderPath: '偏好',
        updatedAt: '2026-12-01T00:00:00Z',
        hits: 0,
        isImportant: true,
        isStale: false,
        isArchived: false,
        needsDedupReview: false,
        memoryType: 'fact',
        memoryPurpose: 'internalized',
      }],
      read: () => ({
        noteId: 'note_pref_1',
        title: '学习偏好',
        content: '每次讲完概念后固定出 1 道自测题',
        folderPath: '偏好',
      }),
      getTags: () => ['_important', '_type:fact', '_purpose:internalized'],
      listCategorySummariesWithMembers: () => [],
      getProfileSummary: () => null,
      recordInjectionPresence,
      warn: () => undefined,
    };

    const provider = new LocalMemoryProvider(hostDouble);
    const snap = provider.buildSessionSnapshot({ sessionId: 'sess_dispose', memoryEnabled: true });
    expect(snap.includedLegacyNoteIds).toEqual(['note_pref_1']);

    // Dispose before the queued 0ms timer fires.
    provider.dispose();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(recordInjectionPresence).not.toHaveBeenCalled();
  });
});
