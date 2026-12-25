/**
 * Unit tests for memory core composition, transaction isolation, and lifecycle:
 * - Explicit constructor-backed scoped views sharing a single `MemoryEngine`
 * - Explicit transaction-bound views isolating concurrent SQLite transactions
 * - Lifecycle-safe maintenance coalescing, `AbortSignal` cancellation,
 *   and bounded LRU space-throttle pruning
 * - `LocalMemoryProvider.dispose()` timer cleanup
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFolder } from '../repository/vfs.ts';
import type { MemoryOperationScope } from '../api.ts';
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
    const { host } = await setup({
      memoryDecision: () => new Promise<string>(resolve => {
        releases.push(() => resolve(JSON.stringify({
          event: 'ADD', target_note_id: null, confidence: 0.95, reason: 'distinct',
        })));
      }),
    });
    const root = serviceOf(host);
    const scope1 = root.scoped({ spaceId: null, sessionId: 's1', memoryScope: 'global_only' });
    const scope2 = root.scoped({ spaceId: null, sessionId: 's2', memoryScope: 'global_only' });

    // Seed one fact so dedup triggers the async LLM decision call.
    root.write('偏好', '初始偏好', '喜欢简洁清晰的推导步骤', 'create');

    const p1 = scope1.writeSmart('偏好', '偏好一', '喜欢工程类比来理解概念', 'fact', null, 'k-concurrent-1');
    const p2 = scope2.writeSmart('偏好', '偏好二', '喜欢每轮结束附带自测题', 'fact', null, 'k-concurrent-2');

    // Wait for both async writes to reach the LLM decision gate (or complete if no hit).
    await new Promise(resolve => setTimeout(resolve, 20));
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
