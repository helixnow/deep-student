/**
 * 所有返回入口共享一份处理栈。键鼠和命令仅退到当前视图，
 * 系统和 popstate 还会尝试应用注册的页面导航兜底。
 */
import { getKeyboardHeight, isEditableElement } from '@/hooks/useKeyboardHeight';
import { isBackTargetActive } from './backTarget';

export type BackHandler = () => boolean;

/** 优先级约定：数值越大越先处理 */
export const BACK_PRIORITY = {
  /**
   * 模态层：Dialog/Sheet/抽屉等。
   *
   * 同档共存登记（2026-08 Wave2-C back 链静态核对）：
   * AppMenu（AppMenu.tsx，菜单打开时注册）与 Chat 组合面板
   * （InputBarUI.tsx，附件/模型/技能/MCP/对话控制等面板打开时注册）
   * 都以 overlay 档注册，不靠数值区分先后——同优先级后注册者先执行
   * （栈语义，见 dispatchToLayers 对 seq 的降序比较）。因此
   * 「面板开 → 再开菜单 → back 先关菜单（面板仍开）→ 再 back 关面板」
   * 由注册时序天然保证。新增同档浮层沿用该约定即可，
   * 不要为个别浮层引入 overlay±1 之类的魔法数值。
   */
  overlay: 100,
  /** 视图内部导航（如 Learning Hub 内部历史） */
  view: 50,
  /** 应用级视图历史 fallback */
  navigation: 0,
} as const;

interface RegisteredHandler {
  handler: BackHandler;
  cancelGesture?: () => void;
  priority: number;
  seq: number;
}

let seqCounter = 0;
const handlers: RegisteredHandler[] = [];

/**
 * 注册返回键处理器。
 * handler 返回 true 表示事件已消费（native 不再处理）。
 * 同优先级后注册者先执行（栈语义，符合「最后打开的 overlay 最先关闭」）。
 * cancelGesture 只中止未提交的拖动，不参与返回消费。键盘或上层先消费时同样需要执行。
 */
export function registerBackHandler(
  handler: BackHandler,
  priority: number = BACK_PRIORITY.overlay,
  cancelGesture?: () => void,
): () => void {
  const entry: RegisteredHandler = { handler, priority, cancelGesture, seq: seqCounter++ };
  handlers.push(entry);
  return () => {
    const idx = handlers.indexOf(entry);
    if (idx >= 0) handlers.splice(idx, 1);
  };
}

/** 与 React ref 兼容的元素容器（框架无关，只要求 .current） */
export interface BackHandlerElementRef {
  readonly current: Element | null;
}

/**
 * 元素可见性守卫（2026-08 Wave2-C R5，扫描台账 03 V1 机制化）：
 * 保活但不可见的实例（ViewLayerRenderer keep-alive 隐藏层 / 后台标签页）
 * 不得吞掉当前活跃页面的系统返回键。注意 visibility:hidden 不清除布局盒
 * （getClientRects 仍有返回值），必须单独查 computed visibility。
 */
export function isElementVisibleForBack(el: Element | null): boolean {
  return isBackTargetActive(el) && el.getClientRects().length > 0;
}

/**
 * 带可见性守卫的返回键注册：宿主元素（通常是组件根 containerRef）不可见时
 * handler 直接让行（返回 false），事件继续沿栈下发。
 *
 * 供挂在同一保活视图体系内的浮层组件共用（EnhancedPdfViewer /
 * PdfSelectionActions 等），避免各处手抄 isConnected/getClientRects/visibility
 * 三重检查。排序与栈语义与 registerBackHandler 完全一致（内部就是它）。
 */
export function registerVisibilityGuardedBackHandler(
  elementRef: BackHandlerElementRef,
  handler: BackHandler,
  priority: number = BACK_PRIORITY.overlay,
): () => void {
  return registerBackHandler(() => {
    if (!isElementVisibleForBack(elementRef.current)) return false;
    return handler();
  }, priority);
}

/**
 * Radix 系浮层兜底探测：Dialog/AlertDialog/Menu/Popover/Select 打开时，
 * 向 document 派发 Escape 让 Radix 自行关闭。
 * 仅匹配明确的 overlay 角色，避免误伤 accordion/collapsible 等非浮层 data-state。
 */
const OPEN_OVERLAY_SELECTOR = [
  '[role="dialog"][data-state="open"]',
  '[role="alertdialog"][data-state="open"]',
  '[data-radix-popper-content-wrapper] [role="menu"][data-state="open"]',
  '[data-radix-popper-content-wrapper] [role="listbox"][data-state="open"]',
  '[data-radix-popper-content-wrapper] [role="dialog"]:not([data-state])',
].join(', ');

/**
 * 是否存在 excluded 之外的打开中 Radix 浮层。
 * 供「自身就是 Radix dialog 的全屏容器」（如移动端 Settings Sheet）使用：
 * 这类容器必须以 overlay 档注册返回 handler（view 档永远轮不到——容器自身
 * 常驻命中 Escape 兜底探测），但其上方还可能叠着未显式注册的 Radix 浮层
 * （shad/Select 下拉等），此时容器 handler 应返回 false 让行，交给兜底探测
 * 先关最上层浮层，维持「先关浮层再退页面」的层级语义。
 */
export function hasOpenRadixOverlayBesides(excluded: Element | null): boolean {
  return findOpenOverlay(excluded) !== null;
}

function findOpenOverlay(excluded: Element | null): Element | null {
  const overlays = document.querySelectorAll(OPEN_OVERLAY_SELECTOR);
  for (let i = overlays.length - 1; i >= 0; i--) {
    const overlay = overlays[i];
    if (overlay !== excluded && isBackTargetActive(overlay)) return overlay;
  }
  return null;
}

/** 交由目标已有的 Escape 处理器取消行内编辑或关闭浮层。 */
export function dispatchBackEscape(target: Element): void {
  target.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape',
    code: 'Escape',
    keyCode: 27,
    bubbles: true,
    cancelable: true,
  }));
}

function dismissUnregisteredOverlay(): boolean {
  const openOverlay = findOpenOverlay(null);
  if (!openOverlay) return false;
  const focus = document.activeElement;
  // Radix 在 document 捕获 keydown。焦点交接尚未完成时不可把 Escape 发给下层编辑器。
  dispatchBackEscape(focus && openOverlay.contains(focus) ? focus : openOverlay);
  return true;
}

let dispatchingBack = false;

/** 页栈只对按钮点击去抖，系统的每次独立返回都要处理。 */
export function isDispatchingBack(): boolean {
  return dispatchingBack;
}

/** 键鼠与命令有各自的页级回调，先分发当前视图及其浮层，避免再次执行导航兜底。 */
export function handleBackWithinView(): boolean {
  return dispatchBack(false);
}

export function dispatchBack(includeNavigation: boolean): boolean {
  // blur / Escape 回调可能同步再次派发返回，不能在同一调用栈里越过正在关闭的层。
  if (dispatchingBack) return true;
  dispatchingBack = true;
  try {
    return dispatchToLayers(includeNavigation);
  } finally {
    dispatchingBack = false;
  }
}

function dispatchToLayers(includeNavigation: boolean): boolean {
  // 桥可能早于 touchcancel。即使本次只收输入法，也不能让迟到的 touchend 再切屏。
  for (const entry of handlers) {
    if (!entry.cancelGesture) continue;
    try {
      entry.cancelGesture();
    } catch (err) {
      console.error('[AndroidBack] gesture cancellation failed:', err);
    }
  }

  // 系统通常先收起 IME。若桥在键盘仍显示时收到返回，只让正在编辑的控件失焦。
  // adjustResize 下 inset 可以为零。失焦后即使视口还未恢复，下一次返回仍可继续。
  const focus = document.activeElement;
  if (window.visualViewport && focus instanceof HTMLElement && isEditableElement(focus)
    && getKeyboardHeight() > 0 && isBackTargetActive(focus)) {
    focus.blur();
    return true;
  }

  // 显式 handler：高优先级在前，同优先级后注册在前。
  // Radix 浮层 Escape 兜底夹在 overlay 档与更低优先级档之间执行：
  // 显式 overlay handler（含 DsDialog/AppMenu 等自绘弹层）保持最先，
  // 未显式接入的 Radix 浮层其次，view / navigation handler 只有在没有任何
  // 打开的浮层时才会拿到事件，保证「先关浮层再退页面」。
  const sorted = handlers.filter(entry => includeNavigation || entry.priority > BACK_PRIORITY.navigation)
    .sort((a, b) => (b.priority - a.priority) || (b.seq - a.seq));
  let checkedOverlays = false;

  for (const entry of sorted) {
    // 上层在让行时可能同步卸载下层。快照中已经注销的回调不再有权消费。
    if (!handlers.includes(entry)) continue;
    const { handler, priority } = entry;
    if (!checkedOverlays && priority < BACK_PRIORITY.overlay) {
      checkedOverlays = true;
      if (dismissUnregisteredOverlay()) return true;
    }
    try {
      if (handler()) return true;
    } catch (err) {
      console.error('[AndroidBack] handler threw:', err);
    }
  }

  // 全部 handler 都是 overlay 档（或没有 handler）时，兜底探测在循环后补跑
  if (!checkedOverlays && dismissUnregisteredOverlay()) return true;

  return false;
}
