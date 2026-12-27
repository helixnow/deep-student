/**
 * workbenchBus — 三分打开语义（launch / activate / project）+ legacy 降级
 *
 * 主责 P1（可完善内部实现），接口冻结。
 * 业务模块只 import { workbenchBus } from '@/features/workbench'。
 *
 * legacy 降级：workbench 未启用时，launch/activate 转发为现有 CustomEvent
 * 导航（映射表由接线代理 P11 补全 registerLegacyFallback）。
 */
import type {
  ActivateRequest,
  ActivationHandlerResult,
  ActivationResult,
  AgentActRequest,
  AgentAppContext,
  AgentWaitForRequest,
  AgentWindowTarget,
  DisplayMode,
  LaunchRequest,
  ProjectRequest,
  Size,
} from './types';
import { appRegistry } from './appRegistry';
import { beginActivation } from './appContributions';
import { notifyWorkbenchHostChanged } from '@/shared/workbenchHost';
import { planBesidePlacement } from './besidePlacement';
import { tilingPairKey } from './tiling';
import {
  actOnAgentWindow,
  getAgentCapabilities,
  observeAgentWindow,
  revertAgentUndo,
  waitForAgentCondition,
  type AgentRuntimeOptions,
} from './agentRuntime';
import { useWindowStore } from './windowStore';
import { clearChatPreviewOrigin } from '@/shared/selection/chatPreviewOrigin';
import { recomputeLifecycles } from './scheduler';
import { confirmWindowClose } from './windowCloseGuard';
import {
  activateWorkspaceResource,
  requestWorkspaceResource,
  type NotesWorkspaceResourceRef,
} from '../apps/notes/workspaceRegistry';
import {
  requestResourceWorkspace,
  type ResourceWorkspaceType,
} from '../apps/content/resourceWorkspaceRegistry';

export type LegacyFallbackHandler = (req: LaunchRequest | ActivateRequest, kind: 'launch' | 'activate') => void;

let enabled = Boolean(import.meta.hot?.data?.enabled);
let legacyFallback: LegacyFallbackHandler | null =
  (import.meta.hot?.data?.legacyFallback as LegacyFallbackHandler | null) ?? null;

if (import.meta.hot) {
  import.meta.hot.dispose((data) => {
    data.enabled = enabled;
    data.legacyFallback = legacyFallback;
  });
}

/** 最近一次 activate 的 onActivation 结构化回执（供 StageManager app_command） */
let lastActivationResult: ActivationResult | null = null;

const activationReadiness = new Map<string, boolean>();
interface ActivationWaiter {
  resolve: (ready: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}
const activationWaiters = new Map<string, Set<ActivationWaiter>>();
const ACTIVATION_READY_TIMEOUT_MS = 10_000;
const NOTES_WORKSPACE_TYPE_ID = 'notes';
const RESOURCE_WORKSPACE_TYPE_IDS = new Set(['exam', 'essay', 'translation']);
const BESIDE_FALLBACK_MIN_SIZE: Size = { w: 420, h: 320 };

function toWorkspaceResource(typeId: string, resourceId?: string): NotesWorkspaceResourceRef | null {
  if ((typeId !== 'note' && typeId !== 'mindmap') || !resourceId?.trim()) return null;
  return { type: typeId, id: resourceId.trim() };
}

export interface ActivationDispatchResult {
  /** false 表示目标不存在、未能挂载，或指令未送达处理器。 */
  delivered: boolean;
  result: ActivationResult;
}

/**
 * R5（Agent 结合-1）：支持按页跳转的应用 typeId——activation 通道
 * `gotoPage` 最终都落到 apps/content/pdfFocusAck.requestPdfPageFocus
 * （pdf-ref:focus + viewer ack + 超时 + stale 防双跳）。
 */
export const PDF_PAGE_ACTIVATION_TYPE_IDS = ['textbook', 'file', 'file-preview'] as const;
export type PdfPageActivationTypeId = (typeof PDF_PAGE_ACTIVATION_TYPE_IDS)[number];

export interface OpenNoteAnchorRequest {
  /** 笔记资源 ID（note_xxx） */
  noteId: string;
  /** 目标标题文本（必填；无锚点的「仅打开笔记」请直接走 launch/activate openResource） */
  heading: string;
  /** 标题级别 1–6，可选；越界值按未提供处理 */
  level?: number;
  /** 笔记宿主未打开时是否自动打开（默认 true） */
  fallbackLaunch?: boolean;
}

export interface OpenPdfPageRequest {
  typeId: PdfPageActivationTypeId;
  resourceId: string;
  /** 1-based 页码；非整数向下取整（与 file-preview parsePage 口径一致） */
  page: number;
  /** 目标窗口未打开时是否自动打开（默认 true） */
  fallbackLaunch?: boolean;
}

function invalidArgsResult(hint: string): ActivationDispatchResult {
  return { delivered: false, result: { handled: false, code: 'INVALID_ARGS', hint } };
}

function settleActivationWaiters(windowId: string, ready: boolean): void {
  const waiters = activationWaiters.get(windowId);
  if (!waiters) return;
  activationWaiters.delete(windowId);
  for (const waiter of waiters) {
    clearTimeout(waiter.timer);
    waiter.resolve(ready);
  }
}

/** WindowBody 在 Suspense fallback 提交时标记 pending。 */
export function markWindowActivationPending(windowId: string): void {
  activationReadiness.set(windowId, false);
}

/** lazy App 真正提交、其子树 effects 已安装后标记 ready 并冲刷等待请求。 */
export function markWindowActivationReady(windowId: string): void {
  activationReadiness.set(windowId, true);
  settleActivationWaiters(windowId, true);
}

/**
 * WindowBody 宿主卸载（关窗 / 冻结卸载 App 子树）时收口：删除 readiness
 * 条目并以 not-ready 冲刷 waiters，避免留下 stale `false` 让后续
 * waitForActivationTarget 白等 10s 超时。
 */
export function clearWindowActivation(windowId: string): void {
  activationReadiness.delete(windowId);
  settleActivationWaiters(windowId, false);
}

async function waitForActivationTarget(windowId: string): Promise<boolean> {
  // 刚 launch 的窗口尚未经过一次 React commit；先让 WindowBody 有机会登记 pending。
  if (!activationReadiness.has(windowId)) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  if (!useWindowStore.getState().windows[windowId]) return false;
  const readiness = activationReadiness.get(windowId);
  // unknown 表示无 WindowBody 宿主（core/legacy 场景），保持旧契约直接送达。
  if (readiness !== false) return true;
  return new Promise<boolean>((resolve) => {
    const waiter: ActivationWaiter = {
      resolve,
      timer: setTimeout(() => {
        const set = activationWaiters.get(windowId);
        set?.delete(waiter);
        if (set?.size === 0) activationWaiters.delete(windowId);
        resolve(false);
      }, ACTIVATION_READY_TIMEOUT_MS),
    };
    const set = activationWaiters.get(windowId) ?? new Set<ActivationWaiter>();
    set.add(waiter);
    activationWaiters.set(windowId, set);
    // ready 可能在创建 waiter 前一刻到达，二次确认封住竞态窗口。
    if (activationReadiness.get(windowId) === true) {
      settleActivationWaiters(windowId, true);
    }
  });
}

// ready 唤醒 waiter 到调用处理器之间还有微任务间隙，原实例可能已经关闭或卸载。
function activationTargetFailure(
  target: Pick<AgentAppContext, 'windowId' | 'typeId' | 'instanceKey'>,
  ready: boolean,
): ActivationResult | null {
  const { windowId, typeId, instanceKey } = target;
  const state = useWindowStore.getState();
  const win = state.windows[windowId];
  if (!win || win.typeId !== typeId || win.instanceKey !== instanceKey ||
      state.transientPhases?.[windowId] === 'closing') {
    return { handled: false, code: 'WINDOW_NOT_FOUND', hint: '原目标窗口已关闭，请重新选择窗口' };
  }
  if (!ready || activationReadiness.get(windowId) === false) {
    return { handled: false, code: 'ACTIVATION_NOT_READY', hint: '目标窗口内容未能完成挂载，请稍后重试' };
  }
  return null;
}

useWindowStore.subscribe((state, prev) => {
  if (state.windows === prev.windows) return;
  for (const windowId of activationReadiness.keys()) {
    if (state.windows[windowId]) continue;
    activationReadiness.delete(windowId);
    settleActivationWaiters(windowId, false);
  }
});

function normalizeActivationResult(raw: ActivationHandlerResult): ActivationResult {
  if (raw === false) return { handled: false };
  if (raw && typeof raw === 'object' && 'handled' in raw) {
    return {
      handled: Boolean(raw.handled),
      ...('acknowledged' in raw && typeof raw.acknowledged === 'boolean'
        ? { acknowledged: raw.acknowledged }
        : {}),
      code: typeof raw.code === 'string' ? raw.code : undefined,
      hint: typeof raw.hint === 'string' ? raw.hint : undefined,
      message: typeof raw.message === 'string' ? raw.message : undefined,
    };
  }
  return { handled: true };
}

async function executeLegacyAgentAction(
  ctx: AgentAppContext,
  action: { name: string; args?: unknown; targetRef?: string },
): Promise<ActivationHandlerResult> {
  const def = appRegistry.get(ctx.typeId);
  if (!def?.onActivation) return false;
  const failure = activationTargetFailure(ctx, await waitForActivationTarget(ctx.windowId));
  if (failure) return failure;
  return def.onActivation({
    windowId: ctx.windowId,
    instanceKey: ctx.instanceKey,
    action: action.name,
    payload: action.args ?? (action.targetRef ? { targetRef: action.targetRef } : undefined),
  });
}

function withLegacyAgentExecutor(options: AgentRuntimeOptions): AgentRuntimeOptions {
  return {
    ...options,
    executeLegacy: options.executeLegacy ?? executeLegacyAgentAction,
  };
}

/** launch 去重口径（同 windowStore.openWindow）：已存在的窗口只聚焦，不参与落位 */
function findExistingLaunchTarget(typeId: string, instanceKey: string | null): string | null {
  const windows = Object.values(useWindowStore.getState().windows);
  if (instanceKey != null) {
    const hit = windows.find((win) => win.typeId === typeId && win.instanceKey === instanceKey);
    if (hit) return hit.id;
  }
  if (appRegistry.get(typeId)?.instanceMode === 'single') {
    return windows.find((win) => win.typeId === typeId)?.id ?? null;
  }
  return null;
}

/**
 * placement:'beside'（L1）：新建的资源窗开在来源窗旁边。资源窗已存在 → 只聚焦
 * （调用方随后跳页），绝不挪动用户已经摆好的窗口。
 */
function launchBeside(req: LaunchRequest): string {
  const store = useWindowStore.getState();
  const instanceKey = req.instanceKey ?? null;
  const base = { typeId: req.typeId, instanceKey, payload: req.payload, background: req.background };
  if (findExistingLaunchTarget(req.typeId, instanceKey)) return store.openWindow(base);
  const anchorId = req.placement?.anchorWindowId
    || store.focusStack[store.focusStack.length - 1]
    || null;
  const anchor = anchorId ? store.windows[anchorId] : undefined;
  const plan = planBesidePlacement({
    anchor,
    desktopSize: store.desktopSize,
    resourceMinSize: appRegistry.get(req.typeId)?.minSize ?? BESIDE_FALLBACK_MIN_SIZE,
    anchorMinSize: (anchor && appRegistry.get(anchor.typeId)?.minSize) || BESIDE_FALLBACK_MIN_SIZE,
  });
  const id = store.openWindow({
    ...base,
    ...(plan?.resourceFrame ? { initialFrame: plan.resourceFrame } : {}),
  });
  if (!plan || !anchor) return id;
  const entries: Array<{ id: string; mode: DisplayMode }> = [{ id, mode: plan.resourceMode }];
  if (plan.anchorMode) entries.push({ id: anchor.id, mode: plan.anchorMode });
  const latest = useWindowStore.getState();
  if (latest.batchSetDisplayModes) latest.batchSetDisplayModes(entries);
  else for (const entry of entries) latest.setDisplayMode(entry.id, entry.mode);
  if (plan.ratio != null && plan.anchorMode === 'tiled-left') {
    latest.setTilingRatio(tilingPairKey(anchor.id, id), plan.ratio);
  }
  return id;
}

export const workbenchBus = {
  /** 由设置层（P10）在开关变化时调用 */
  setEnabled(value: boolean): void {
    if (enabled === value) return;
    enabled = value;
    notifyWorkbenchHostChanged();
  },

  isEnabled(): boolean {
    return enabled;
  },

  /** 由接线代理（P11）注册：开关关闭时把请求翻译回现有 CustomEvent 导航 */
  registerLegacyFallback(handler: LegacyFallbackHandler): void {
    legacyFallback = handler;
  },

  /** 打开应用：multi+同 instanceKey → focus 已有；single → focus 或新建 */
  launch(req: LaunchRequest): string | null {
    if (!enabled) {
      legacyFallback?.(req, 'launch');
      return null;
    }
    const store = useWindowStore.getState();
    const ensureFocusedVisible = (windowId: string | null): string | null => {
      if (windowId) {
        // A launch can reuse the same physical reader from a different chat or from Files.
        // Only a chat-originated open will bind a new destination after this launch.
        clearChatPreviewOrigin(windowId);
        const fresh = useWindowStore.getState();
        const win = fresh.windows[windowId];
        const phase = fresh.transientPhases?.[windowId];
        if (win && (win.minimized || phase === 'closing' || phase === 'minimizing')) {
          fresh.focusWindow(windowId);
        }
        recomputeLifecycles();
      }
      return windowId;
    };

    const open = (target: LaunchRequest) => {
      const instanceKey = target.instanceKey ?? null;
      // A background launch must not briefly publish the target as foreground.
      if (target.background) {
        const existing = findExistingLaunchTarget(target.typeId, instanceKey);
        if (existing) {
          store.focusWindow(existing, { background: true });
          return ensureFocusedVisible(existing);
        }
      }
      return ensureFocusedVisible(
        target.placement?.mode === 'beside' && !target.dropPoint
          ? launchBeside(target)
          : store.openWindow({
            typeId: target.typeId,
            instanceKey,
            payload: target.payload,
            dropPoint: target.dropPoint,
            background: target.background,
          }),
      );
    };
    const workspaceResource = toWorkspaceResource(req.typeId, req.instanceKey);
    if (workspaceResource && appRegistry.get(NOTES_WORKSPACE_TYPE_ID)) {
      const windowId = open({
        ...req,
        typeId: NOTES_WORKSPACE_TYPE_ID,
        instanceKey: undefined,
        payload: { resourceType: workspaceResource.type, resourceId: workspaceResource.id },
      });
      if (windowId) {
        void requestWorkspaceResource(workspaceResource, windowId).catch((error) => {
          console.warn('[workbench:notes] failed to open resource:', error);
        });
      }
      return windowId;
    }
    if (RESOURCE_WORKSPACE_TYPE_IDS.has(req.typeId)) {
      const resourceId = req.instanceKey?.trim() || null;
      const windowId = open({
        ...req, instanceKey: undefined, payload: resourceId ? { resourceId } : req.payload,
      });
      if (resourceId) requestResourceWorkspace(req.typeId as ResourceWorkspaceType, resourceId);
      return windowId;
    }
    return open(req);
  },

  /** 读取并清空最近一次 activate 的结构化回执 */
  consumeLastActivationResult(): ActivationResult | null {
    const r = lastActivationResult;
    lastActivationResult = null;
    return r;
  },

  /** Discover semantic capabilities without opening or focusing a window. */
  getAgentCapabilities(target: AgentWindowTarget = {}) {
    return getAgentCapabilities(target);
  },

  /** Structured, bounded observation of one internal application window. */
  observeAgent(
    target: AgentWindowTarget = {},
    options: AgentRuntimeOptions = {},
  ) {
    return observeAgentWindow(target, options);
  },

  /** Optimistic-concurrency checked semantic action batch. */
  actAgent(
    request: AgentActRequest,
    options: AgentRuntimeOptions = {},
  ) {
    return actOnAgentWindow(request, withLegacyAgentExecutor(options));
  },

  /** Bounded polling wait over structured observation conditions. */
  waitForAgent(
    request: AgentWaitForRequest,
    options: AgentRuntimeOptions = {},
  ) {
    return waitForAgentCondition(request, options);
  },

  /** Replay a serializable inverse descriptor from the bounded undo journal. */
  revertAgentAction(
    undoToken: string,
    options: AgentRuntimeOptions = {},
  ) {
    return revertAgentUndo(undoToken, withLegacyAgentExecutor(options));
  },

  /** 对已存在窗口发一次性指令；不存在且有 fallbackLaunch 则先 launch */
  async activateDetailed(req: ActivateRequest): Promise<ActivationDispatchResult> {
    lastActivationResult = null;
    if (!enabled) {
      legacyFallback?.(req, 'activate');
      lastActivationResult = {
        handled: false,
        code: 'WORKBENCH_DISABLED',
        hint: '桌面模式未开启',
      };
      return { delivered: false, result: lastActivationResult };
    }
    const store = useWindowStore.getState();
    const workspaceResource = toWorkspaceResource(req.typeId, req.instanceKey);
    if (workspaceResource && appRegistry.get(NOTES_WORKSPACE_TYPE_ID)) {
      let workspaceWindow = Object.values(store.windows).find(
        (window) => window.typeId === NOTES_WORKSPACE_TYPE_ID,
      );
      if (!workspaceWindow && req.fallbackLaunch) {
        const windowId = workbenchBus.launch({
          ...req.fallbackLaunch,
          typeId: req.typeId,
          instanceKey: req.instanceKey,
        });
        workspaceWindow = windowId
          ? useWindowStore.getState().windows[windowId]
          : undefined;
      }
      if (!workspaceWindow) {
        lastActivationResult = {
          handled: false,
          code: 'WINDOW_NOT_FOUND',
          hint: '笔记应用未打开；可带 fallbackLaunch 自动打开',
        };
        return { delivered: false, result: lastActivationResult };
      }
      useWindowStore.getState().focusWindow(workspaceWindow.id);
      const activation = await activateWorkspaceResource(
        workspaceResource,
        req.action,
        req.payload,
        workspaceWindow.id,
      );
      lastActivationResult = activation.result;
      return {
        delivered: activation.windowId != null,
        result: activation.result,
      };
    }
    // R2-04：single 按 typeId；multi 精确 instanceKey；空 key 回落焦点窗/同 type 首窗
    const def = appRegistry.get(req.typeId);
    const fallback = req.fallbackLaunch;
    const targetKey = def?.instanceMode === 'multi' && req.instanceKey ? req.instanceKey : undefined;
    // 缺省 key 可继承目标；显式冲突不能静默改写后执行，尤其是向窗口写入草稿的指令。
    if (fallback && (fallback.typeId !== req.typeId ||
        (targetKey && fallback.instanceKey != null && fallback.instanceKey !== targetKey))) {
      const invalid = invalidArgsResult('fallbackLaunch 与激活目标不一致');
      lastActivationResult = invalid.result;
      return invalid;
    }
    let win: (typeof store.windows)[string] | undefined;
    if (def?.instanceMode === 'single') {
      win = Object.values(store.windows).find((w) => w.typeId === req.typeId);
    } else if (req.instanceKey) {
      win = Object.values(store.windows).find(
        (w) => w.typeId === req.typeId && w.instanceKey === req.instanceKey,
      );
    } else {
      const focusedId = store.focusStack[store.focusStack.length - 1];
      const focused = focusedId ? store.windows[focusedId] : undefined;
      if (focused?.typeId === req.typeId) {
        win = focused;
      } else {
        win = Object.values(store.windows).find((w) => w.typeId === req.typeId);
      }
    }
    const activation = def && beginActivation(def, req);
    try {
      if (!win && fallback) {
        const id = workbenchBus.launch({
          ...fallback,
          instanceKey: fallback.instanceKey ?? targetKey,
        });
        win = id ? useWindowStore.getState().windows[id] : undefined;
      }
      if (!win) {
        lastActivationResult = {
          handled: false,
          code: 'WINDOW_NOT_FOUND',
          hint: '目标窗口未打开；可先 open_app 或带 fallbackLaunch',
        };
        return { delivered: false, result: lastActivationResult };
      }
      useWindowStore.getState().focusWindow(win.id);
      // 冻结窗口要先重新挂载，不能在调度器的下一帧之前把指令发给已卸载的应用。
      if (def?.onActivation) {
        if (store.lifecycles[win.id] === 'frozen') recomputeLifecycles();
        const ready = await waitForActivationTarget(win.id);
        const failure = enabled
          ? activationTargetFailure({ windowId: win.id, typeId: win.typeId, instanceKey: win.instanceKey }, ready)
          : { handled: false, code: 'WORKBENCH_DISABLED', hint: '桌面模式未开启' };
        if (failure) {
          lastActivationResult = failure;
          return { delivered: false, result: failure };
        }
      }
      // 补齐登记时尚未确定的目标，保留同一请求对象供应用识别。
      const request = activation?.request ?? req;
      const raw = await def?.onActivation?.(Object.assign(activation?.request ?? {}, {
        windowId: win.id,
        // Single resource workspaces keep a null window instanceKey. Preserve the
        // caller's exact resource target so activation can switch/validate it.
        instanceKey: def?.instanceMode === 'multi' ? win.instanceKey : req.instanceKey ?? win.instanceKey,
        action: request.action,
        payload: request.payload,
      }));
      const detail = normalizeActivationResult(raw);
      lastActivationResult = detail;
      return { delivered: true, result: detail };
    } finally {
      activation?.release();
    }
  },

  /** 兼容布尔交付语义；需要无竞态结构化回执的调用方使用 activateDetailed。 */
  async activate(req: ActivateRequest): Promise<boolean> {
    try {
      return (await workbenchBus.activateDetailed(req)).delivered;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastActivationResult = {
        handled: false,
        code: 'ACTIVATION_FAILED',
        hint: '目标应用拒绝了激活指令',
        message,
      };
      console.warn('[workbench] activation failed:', error);
      return false;
    }
  },

  /**
   * 薄封装（R5 Agent 结合-1）：打开指定笔记并滚动到标题锚点。
   *
   * 纯接线、零新协议：委托 activateDetailed('note', 'scrollToHeading') →
   * workspaceRegistry.activateWorkspaceResource → editor.scrollToHeading，
   * ack / 幂等 / ACTIVATION_NOT_READY 语义均由既有链路提供。
   * 能力表见 agent/integrationManifest.ts（open_note_anchor）。
   */
  async openNoteAnchor(req: OpenNoteAnchorRequest): Promise<ActivationDispatchResult> {
    const noteId = req.noteId?.trim();
    if (!noteId) return invalidArgsResult('openNoteAnchor 需要 noteId');
    const heading = req.heading?.trim();
    if (!heading) {
      return invalidArgsResult('openNoteAnchor 需要 heading；无锚点打开请直接 launch');
    }
    const level = typeof req.level === 'number'
      && Number.isInteger(req.level)
      && req.level >= 1
      && req.level <= 6
      ? req.level
      : undefined;
    return workbenchBus.activateDetailed({
      typeId: 'note',
      instanceKey: noteId,
      action: 'scrollToHeading',
      payload: level != null ? { heading, level } : { heading },
      ...(req.fallbackLaunch === false
        ? {}
        : {
            fallbackLaunch: {
              typeId: 'note',
              instanceKey: noteId,
              reason: 'api' as const,
            },
          }),
    });
  },

  /**
   * 薄封装（R5 Agent 结合-1）：打开 PDF 类资源并跳到指定页。
   *
   * 纯接线：委托 activateDetailed(typeId, 'gotoPage', { page }) →
   * apps/content/pdfFocusAck.requestPdfPageFocus（pdf-ref:focus + viewer ack
   * + 超时 + stale 防双跳——回执说失败就不会再发生迟到跳页）。
   * 能力表见 agent/integrationManifest.ts（open_pdf_page）。
   */
  async openPdfPage(req: OpenPdfPageRequest): Promise<ActivationDispatchResult> {
    if (!(PDF_PAGE_ACTIVATION_TYPE_IDS as readonly string[]).includes(req.typeId)) {
      return invalidArgsResult(
        `openPdfPage 仅支持 typeId=${PDF_PAGE_ACTIVATION_TYPE_IDS.join('/')}`,
      );
    }
    const resourceId = req.resourceId?.trim();
    if (!resourceId) return invalidArgsResult('openPdfPage 需要 resourceId');
    const page = typeof req.page === 'number' && Number.isFinite(req.page) && req.page >= 1
      ? Math.floor(req.page)
      : null;
    if (page == null) return invalidArgsResult('openPdfPage 需要 page ≥ 1');
    return workbenchBus.activateDetailed({
      typeId: req.typeId,
      instanceKey: resourceId,
      action: 'gotoPage',
      payload: { page },
      ...(req.fallbackLaunch === false
        ? {}
        : {
            fallbackLaunch: {
              typeId: req.typeId,
              instanceKey: resourceId,
              reason: 'api' as const,
            },
          }),
    });
  },

  /** 长活业务实例投射：实例出现 → 保证有窗；结束由宿主 closeWindow */
  project(req: ProjectRequest): string | null {
    if (!enabled) return null;
    const store = useWindowStore.getState();
    const existing = Object.values(store.windows).find(
      (w) => w.typeId === req.typeId && w.instanceKey === req.instanceKey,
    );
    if (existing) return existing.id;
    return store.openWindow({
      typeId: req.typeId,
      instanceKey: req.instanceKey,
      title: req.title,
      initialFrame: req.initialFrame,
      background: req.background,
    });
  },

  /** 关闭（走 canClose 拦截） */
  async closeWindow(id: string): Promise<boolean> {
    const store = useWindowStore.getState();
    if (!store.windows[id]) return true;
    if (!(await confirmWindowClose(id))) return false;
    if (!useWindowStore.getState().windows[id]) return true;
    useWindowStore.getState().closeWindow(id);
    return true;
  },
};
