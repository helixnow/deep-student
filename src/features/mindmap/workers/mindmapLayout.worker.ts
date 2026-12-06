/**
 * 思维导图重型布局计算 Web Worker
 *
 * 接收主线程发来的 `{ requestId, root, layoutId, direction, config }`，
 * 在独立后台线程内调用内置 7 大布局引擎完成全树排版、碰撞消除与轮廓紧凑，
 * 返回 `{ requestId, result }`，避免万级展开节点阻塞主线程 UI 帧率。
 */

import type { LayoutConfig, LayoutResult, MindMapNode } from '../types';
import type { LayoutDirection } from '../registry/types';
import { LayoutRegistry } from '../registry';
import { registerBuiltinLayouts } from '../layouts';
import { DEFAULT_LAYOUT_CONFIG } from '../constants';
import { applySpacingTierToConfig } from '../utils/layout/helpers';

export interface MindMapLayoutWorkerRequest {
  requestId: number;
  root: MindMapNode;
  layoutId: string;
  direction: LayoutDirection;
  config: LayoutConfig;
}

export interface MindMapLayoutWorkerSuccessResponse {
  requestId: number;
  result: LayoutResult;
}

export interface MindMapLayoutWorkerErrorResponse {
  requestId: number;
  error: string;
}

export type MindMapLayoutWorkerResponse =
  | MindMapLayoutWorkerSuccessResponse
  | MindMapLayoutWorkerErrorResponse;

function ensureWorkerLayoutsRegistered(): void {
  if (LayoutRegistry.size < 8 || !LayoutRegistry.has('fishbone')) {
    registerBuiltinLayouts();
  }
}

/**
 * 纯函数执行单次布局请求（同时供 Dedicated Worker 消息入口与单测消息桥直接调用）
 */
export function executeMindMapLayoutWorkerTask(
  request: MindMapLayoutWorkerRequest,
): MindMapLayoutWorkerResponse {
  const { requestId, root, layoutId, direction, config } = request;
  try {
    ensureWorkerLayoutsRegistered();
    const engine = LayoutRegistry.get(layoutId) ?? LayoutRegistry.get('tree');
    if (!engine) {
      return {
        requestId,
        error: `Layout engine "${layoutId}" is not registered`,
      };
    }
    const effectiveConfig = applySpacingTierToConfig(config ?? DEFAULT_LAYOUT_CONFIG);
    const validDirection = engine.directions.includes(direction)
      ? direction
      : engine.defaultDirection;
    const result = engine.calculate(root, effectiveConfig, validDirection);
    return { requestId, result };
  } catch (err) {
    return {
      requestId,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface DedicatedWorkerScopeLike {
  onmessage: ((event: MessageEvent<MindMapLayoutWorkerRequest>) => void) | null;
  postMessage: (response: MindMapLayoutWorkerResponse) => void;
}

declare const WorkerGlobalScope: (new (...args: never[]) => unknown) | undefined;

const isDedicatedWorkerContext =
  (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) ||
  (typeof window === 'undefined' &&
    typeof self !== 'undefined' &&
    typeof (self as unknown as DedicatedWorkerScopeLike).postMessage === 'function');

if (isDedicatedWorkerContext) {
  const workerScope = self as unknown as DedicatedWorkerScopeLike;
  workerScope.onmessage = (event: MessageEvent<MindMapLayoutWorkerRequest>) => {
    const response = executeMindMapLayoutWorkerTask(event.data);
    workerScope.postMessage(response);
  };
}
