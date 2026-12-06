/**
 * useAsyncCanvasLayout 与 mindmapLayout.worker 双轨调度单元测试
 *
 * 覆盖：
 * 1. < 1500 展开节点走主线程同步快轨：首帧 0 延迟产出结果，不实例化 Worker；
 * 2. >= 1500 节点但在折叠后可见节点 < 1500 时仍保持同步快轨；
 * 3. >= 1500 展开节点走单例复用 Worker 异步卸载：计算期间保留上一帧稳定布局并置位 isLayoutComputing=true，
 *    完成后原子切换至新布局；
 * 4. 连续快速变更产生多个并发请求时，通过单调递增 requestId 自动丢弃乱序/过期的旧请求结果；
 * 5. Worker 抛错或不可用时自动降级回主线程同步计算，绝不卡死在 computing 状态。
 */

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MindMapNode } from '../../types';
import { DEFAULT_LAYOUT_CONFIG } from '../../constants';
import {
  executeMindMapLayoutWorkerTask,
  type MindMapLayoutWorkerRequest,
  type MindMapLayoutWorkerResponse,
} from '../../workers/mindmapLayout.worker';
import {
  countExpandedNodesUpTo,
  resetSharedLayoutWorker,
  useAsyncCanvasLayout,
  type LayoutWorkerLike,
} from '../useAsyncCanvasLayout';

function buildBushyTree(totalNodes: number, fanout = 6, prefix = 'n'): MindMapNode {
  let seq = 0;
  const root: MindMapNode = {
    id: `${prefix}_${seq++}`,
    text: `Root ${prefix}`,
    children: [],
  };
  const queue: MindMapNode[] = [root];
  while (seq < totalNodes && queue.length > 0) {
    const parent = queue.shift()!;
    const count = Math.min(fanout, totalNodes - seq);
    for (let i = 0; i < count; i++) {
      const child: MindMapNode = {
        id: `${prefix}_${seq++}`,
        text: `Topic ${prefix} ${seq}`,
        children: [],
      };
      parent.children.push(child);
      queue.push(child);
    }
  }
  return root;
}

class ControlledMockWorker implements LayoutWorkerLike {
  onmessage: ((event: MessageEvent<MindMapLayoutWorkerResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent | Event) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  inbox: MindMapLayoutWorkerRequest[] = [];
  terminated = false;

  postMessage = vi.fn((req: MindMapLayoutWorkerRequest) => {
    this.inbox.push(req);
  });

  terminate = vi.fn(() => {
    this.terminated = true;
  });

  /** 使用真实 mindmapLayout.worker 计算核心完成指定索引的任务并回调给主线程 */
  flushAt(index: number): void {
    const req = this.inbox[index];
    if (!req) {
      throw new Error(`No queued worker request at index ${index}`);
    }
    const response = executeMindMapLayoutWorkerTask(req);
    this.onmessage?.({ data: response } as MessageEvent<MindMapLayoutWorkerResponse>);
  }

  flushErrorAt(index: number, message: string): void {
    const req = this.inbox[index];
    if (!req) {
      throw new Error(`No queued worker request at index ${index}`);
    }
    this.onmessage?.({
      data: { requestId: req.requestId, error: message },
    } as MessageEvent<MindMapLayoutWorkerResponse>);
  }
}

describe('useAsyncCanvasLayout dual-track pipeline', () => {
  beforeEach(() => {
    resetSharedLayoutWorker();
  });

  afterEach(() => {
    resetSharedLayoutWorker();
    vi.restoreAllMocks();
  });

  it('computes synchronously on frame 0 without spawning Worker when expanded nodes < 1500 (including collapsed large trees)', () => {
    const smallTree = buildBushyTree(120, 5, 'small');
    const factory = vi.fn(() => new ControlledMockWorker());

    const { result, rerender } = renderHook(
      ({ root }) =>
        useAsyncCanvasLayout({
          root,
          layoutId: 'tree',
          direction: 'right',
          config: { ...DEFAULT_LAYOUT_CONFIG },
          workerFactory: factory,
        }),
      { initialProps: { root: smallTree } },
    );

    expect(result.current.nodes).toHaveLength(120);
    expect(result.current.isLayoutComputing).toBe(false);
    expect(result.current.usedWorker).toBe(false);
    expect(factory).not.toHaveBeenCalled();

    // 构造总节点 2,000 但一级分支全部折叠的树：展开节点仅 7 个 < 1500，仍走同步 0 延迟快轨
    const collapsedHuge = buildBushyTree(2000, 6, 'collapsed');
    for (const branch of collapsedHuge.children) {
      branch.collapsed = true;
    }
    expect(countExpandedNodesUpTo(collapsedHuge, 1500)).toBe(1 + collapsedHuge.children.length);

    rerender({ root: collapsedHuge });
    expect(result.current.nodes).toHaveLength(1 + collapsedHuge.children.length);
    expect(result.current.isLayoutComputing).toBe(false);
    expect(result.current.usedWorker).toBe(false);
    expect(factory).not.toHaveBeenCalled();
  });

  it('offloads >= 1500 expanded nodes to a reused singleton Worker while preserving previous stable layout snapshot', () => {
    const seedTree = buildBushyTree(80, 4, 'seed');
    const largeTreeA = buildBushyTree(1600, 6, 'largeA');
    const largeTreeB = buildBushyTree(1650, 6, 'largeB');

    const createdWorkers: ControlledMockWorker[] = [];
    const factory = vi.fn(() => {
      const w = new ControlledMockWorker();
      createdWorkers.push(w);
      return w;
    });

    const { result, rerender } = renderHook(
      ({ root, layoutId }) =>
        useAsyncCanvasLayout({
          root,
          layoutId,
          direction: 'right',
          config: { ...DEFAULT_LAYOUT_CONFIG },
          workerFactory: factory,
        }),
      { initialProps: { root: seedTree, layoutId: 'tree' } },
    );

    // 初始 80 节点已同步就绪
    expect(result.current.nodes).toHaveLength(80);
    const seedFirstNodeId = result.current.nodes[0].id;

    // 切换至 1,600 节点大图：立即进入异步状态，保留上一帧 80 节点稳定布局不闪白
    rerender({ root: largeTreeA, layoutId: 'tree' });
    expect(result.current.isLayoutComputing).toBe(true);
    expect(result.current.nodes).toHaveLength(80);
    expect(result.current.nodes[0].id).toBe(seedFirstNodeId);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(createdWorkers[0].inbox).toHaveLength(1);

    // Worker 完成计算并回传
    act(() => {
      createdWorkers[0].flushAt(0);
    });

    expect(result.current.isLayoutComputing).toBe(false);
    expect(result.current.usedWorker).toBe(true);
    expect(result.current.nodes).toHaveLength(1600);
    expect(result.current.nodes[0].id).toBe('largeA_0');

    // 再次更新至 1,650 节点且切为水平组织图：严格复用同一个单例 Worker（factory 调用次数仍为 1）
    rerender({ root: largeTreeB, layoutId: 'orgchart-horizontal' });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(result.current.isLayoutComputing).toBe(true);
    // 计算期间继续保留上一帧 1,600 节点的稳定快照
    expect(result.current.nodes).toHaveLength(1600);

    act(() => {
      createdWorkers[0].flushAt(1);
    });

    expect(result.current.isLayoutComputing).toBe(false);
    expect(result.current.usedWorker).toBe(true);
    expect(result.current.nodes).toHaveLength(1650);
    expect(result.current.nodes[0].id).toBe('largeB_0');
  });

  it('discards stale intermediate Worker responses via monotonic requestId', () => {
    const tree1 = buildBushyTree(1520, 6, 'v1');
    const tree2 = buildBushyTree(1540, 6, 'v2');
    const tree3 = buildBushyTree(1560, 6, 'v3');

    const worker = new ControlledMockWorker();
    const factory = vi.fn(() => worker);

    const { result, rerender } = renderHook(
      ({ root }) =>
        useAsyncCanvasLayout({
          root,
          layoutId: 'balanced',
          direction: 'both',
          config: { ...DEFAULT_LAYOUT_CONFIG },
          workerFactory: factory,
        }),
      { initialProps: { root: tree1 } },
    );

    rerender({ root: tree2 });
    rerender({ root: tree3 });

    expect(worker.inbox).toHaveLength(3);
    expect(worker.inbox[0].requestId).toBeLessThan(worker.inbox[1].requestId);
    expect(worker.inbox[1].requestId).toBeLessThan(worker.inbox[2].requestId);

    // 旧请求 v1、v2 先返回：必须被静默丢弃，不得覆盖状态或提前结束 computing
    act(() => {
      worker.flushAt(0);
      worker.flushAt(1);
    });
    expect(result.current.isLayoutComputing).toBe(true);
    expect(result.current.nodes).toHaveLength(0);

    // 最新请求 v3 返回：立即生效
    act(() => {
      worker.flushAt(2);
    });
    expect(result.current.isLayoutComputing).toBe(false);
    expect(result.current.usedWorker).toBe(true);
    expect(result.current.nodes).toHaveLength(1560);
    expect(result.current.nodes[0].id).toBe('v3_0');
  });

  it('gracefully falls back to synchronous main-thread layout when Worker returns error or environment lacks Worker', () => {
    const largeTree = buildBushyTree(1550, 6, 'errFallback');
    const worker = new ControlledMockWorker();
    const factory = vi.fn(() => worker);

    const { result } = renderHook(() =>
      useAsyncCanvasLayout({
        root: largeTree,
        layoutId: 'tree',
        direction: 'right',
        config: { ...DEFAULT_LAYOUT_CONFIG },
        workerFactory: factory,
      }),
    );

    expect(result.current.isLayoutComputing).toBe(true);

    act(() => {
      worker.flushErrorAt(0, 'Simulated worker failure');
    });

    expect(result.current.isLayoutComputing).toBe(false);
    expect(result.current.usedWorker).toBe(false);
    expect(result.current.nodes).toHaveLength(1550);

    // 默认单测环境（未注入 workerFactory 且未开启 enableWorkerInTests）对 >= 1500 节点同样保持 0 延迟同步确定性
    const { result: defaultTestEnvResult } = renderHook(() =>
      useAsyncCanvasLayout({
        root: largeTree,
        layoutId: 'tree',
        direction: 'right',
      }),
    );
    expect(defaultTestEnvResult.current.isLayoutComputing).toBe(false);
    expect(defaultTestEnvResult.current.nodes).toHaveLength(1550);
  });
});
