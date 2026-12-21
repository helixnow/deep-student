/**
 * 移动端软键盘检测基建（Android + iOS 统一，对应社区 issue/PR #113 的三个键盘 bug）
 *
 * 背景：
 * - Android Activity 默认 adjustResize 行为下，键盘弹出会压缩整个 WebView：
 *   居中定位的 Dialog 被压到极小；键盘引发的 resize/focus/blur 连锁可能误触全局导航。
 * - iOS WKWebView 的键盘是 overlay 行为：布局视口不变、仅 visualViewport 缩小，
 *   docked 输入栏需要额外的 bottom inset 才能浮在键盘上方。
 *
 * 本模块用 visualViewport 维护一个模块级键盘状态单例：
 * - React 组件用 useKeyboardHeight() / useIsKeyboardShown() / useKeyboardInset() 订阅；
 * - 普通事件处理器（如 App.tsx 的导航守卫）用 getKeyboardHeight() /
 *   shouldBlockMobileNavigation() 同步读取，无需 hook。
 *
 * 两个核心值的区别：
 * - keyboardHeight：键盘占用的视觉高度（基线高度 - 当前 visualViewport 高度），
 *   用于「键盘是否弹出」的判定与 Dialog 压缩补偿；
 * - keyboardInset：布局视口被键盘遮挡的高度（layout viewport - visualViewport），
 *   用于 docked 输入栏的 bottom 避让。Android adjustResize 下布局视口随键盘
 *   收缩，inset ≈ 0（容器本身已避开键盘，避免双重抬升）；iOS overlay 键盘下
 *   inset ≈ 键盘高度。调用方无需区分平台。
 *
 * 实现要点：
 * - Android + iOS 都走 visualViewport 通用路径（桌面端不启用，避免窗口缩放误判）；
 * - 未聚焦时跟随视口，编辑时保留当前宽度下的最大高度。旋转后若仍存在
 *   overlay 遮挡，可从布局高度直接恢复，无需等键盘先收起再打开；
 * - 高度差回落到阈值内时归零，键盘收起后状态不会卡在"弹出"。
 */
import { useSyncExternalStore } from 'react';
import { readShellPlatform } from '@/ui-kernel/services/shell-platform';
import { isAndroid } from '@/utils/platform';
import { registerEventEntries } from './useEventRegistry';

/** 键盘判定阈值（px）：视口高度差超过该值视为键盘弹出 */
const KEYBOARD_THRESHOLD = 150;
/** Android adjustResize 瞬时过渡拦截窗（ms）：仅屏蔽键盘弹起/收起当帧的坐标抖动误触，不长期死锁导航 */
const KEYBOARD_TRANSITION_GUARD_MS = 200;

type Listener = () => void;

/** 写入 document root 的键盘 inset CSS 变量名（契约见 transitions-dev.css） */
export const KEYBOARD_INSET_CSS_VAR = '--keyboard-inset';

let trackingStarted = false;
let shellTracking = false;
let detachTracking: (() => void) | undefined;
let keyboardHeight = 0;
let keyboardInset = 0;
let observedHeight = 0;
let baselineWidth = 0;
// Remember a known full height only across a rotation within one editing session.
let editingBaseline: { width: number; height: number } | null = null;
let lastKeyboardTransitionAt = 0;
const listeners = new Set<Listener>();
const hidden = { height: 0, inset: 0 };
let snapshot = hidden;

/** 把当前 inset 同步到 document root，供纯 CSS 消费（面板 max-height 等） */
function writeInsetCssVar(): void {
  if (typeof document === 'undefined') return;
  document.documentElement.style.setProperty(KEYBOARD_INSET_CSS_VAR, `${keyboardInset}px`);
}

/** iOS / iPadOS 检测（含桌面 UA 的 iPad：MacIntel + 多点触控） */
function isIOSLike(): boolean {
  const shell = readShellPlatform();
  if (shell) return shell.os === 'ios';
  if (typeof navigator === 'undefined') return false;
  const ua = (navigator.userAgent || '').toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return true;
  return (
    (navigator.platform || '') === 'MacIntel' &&
    typeof navigator.maxTouchPoints === 'number' &&
    navigator.maxTouchPoints > 1
  );
}

function emit(): void {
  // Dialog 订阅高度后还会同步读取遮挡。即使高度不变，仅 offsetTop 变化也要重渲染。
  snapshot = { height: keyboardHeight, inset: keyboardInset };
  listeners.forEach((listener) => listener());
}

type KeyboardViewport = Pick<VisualViewport, 'width' | 'height' | 'offsetTop' | 'scale'>;

/** 用同一缩放基准比较视口大小，避免把捏合手势或亚像素宽度漂移当成旋转。 */
function readViewport(): KeyboardViewport | null {
  const vv = window.visualViewport;
  if (!vv || !Number.isFinite(vv.width) || !Number.isFinite(vv.height) || vv.width <= 0 || vv.height <= 0) {
    return null;
  }
  const scale = Number.isFinite(vv.scale) && vv.scale > 0 ? vv.scale : 1;
  return {
    width: Math.round(vv.width * scale),
    height: vv.height * scale,
    offsetTop: Number.isFinite(vv.offsetTop) ? Math.max(0, vv.offsetTop) : 0,
    scale,
  };
}

function handleViewportChange(event?: Event): void {
  const vv = readViewport();
  const editing = isEditableElementFocused();
  if (!vv) {
    // 后台切换时视口可暂时为零，仍在编辑就保留上次读数，真正失焦则释放占位。
    if (!editing) resetMeasurements();
    return;
  }

  let changed = false;
  // 弹层常先聚焦关闭按钮，随后才把焦点交给搜索框。中途不要清空旧基线。
  if (event?.type === 'focusin' && !editing) return;
  const layoutHeight = editing ? document.documentElement.clientHeight : 0;

  // Never carry a portrait keyboard height into landscape. For adjustResize the
  // new full height may be unknowable until dismissal. On return to the original
  // width, the same focused editor can reuse its measured, unobstructed height.
  if (vv.width !== baselineWidth) {
    if (!editing) editingBaseline = null;
    else if (keyboardHeight > 0 && !editingBaseline) {
      editingBaseline = { width: baselineWidth, height: observedHeight };
    }
    baselineWidth = vv.width;
    observedHeight = Math.max(vv.height, editingBaseline?.width === vv.width ? editingBaseline.height : 0);
    if (Math.max(layoutHeight, observedHeight) - vv.height <= KEYBOARD_THRESHOLD) {
      if (keyboardHeight !== 0 || keyboardInset !== 0) {
        keyboardHeight = 0;
        keyboardInset = 0;
        writeInsetCssVar();
        emit();
      }
      return;
    }
  }

  // 同宽分屏、系统栏和地址栏变化也会引起 resize。没有输入焦点时直接重建基线。
  if (!editing || vv.height > observedHeight) observedHeight = vv.height;
  // 初次订阅或重新聚焦时，键盘可能已覆盖视口，随后才发生 Android adjustResize。
  if (!event || event.type === 'focusin') observedHeight = Math.max(observedHeight, layoutHeight);
  // iOS 的 overlay 不改变布局高度，分屏后以新的布局为准，不能保留全屏高度。
  const baselineHeight = layoutHeight && !isAndroid() ? layoutHeight : Math.max(observedHeight, layoutHeight);
  const diff = baselineHeight - vv.height;
  const nextHeight = diff > KEYBOARD_THRESHOLD ? Math.round(diff) : 0;
  if (nextHeight !== keyboardHeight) {
    // 只保护首次弹起。输入法候选栏伸缩不应反复吞掉用户主动点击的导航项。
    if (!keyboardHeight) lastKeyboardTransitionAt = Date.now();
    keyboardHeight = nextHeight;
    changed = true;
  }

  // 布局视口被遮挡的实时 inset（键盘未判定弹出时归零，避免地址栏收缩等噪声）
  const nextInset = nextHeight > 0 ? computeLayoutViewportObscuredHeight(vv) : 0;
  if (nextInset !== keyboardInset) {
    keyboardInset = nextInset;
    writeInsetCssVar();
    changed = true;
  }

  if (changed) emit();
}

function computeLayoutViewportObscuredHeight(vv: KeyboardViewport): number {
  const layoutHeight = document.documentElement.clientHeight;
  if (vv.scale !== 1) {
    // 缩放后的 CSS 补偿最多是键盘本身的高度，且不能超过平移后实际被遮住的部分。
    const keyboard = (layoutHeight - vv.height) / vv.scale;
    const obscured = layoutHeight - vv.height / vv.scale - vv.offsetTop;
    return Math.max(0, Math.round(Math.min(keyboard, obscured)));
  }
  return Math.max(0, Math.round(layoutHeight - vv.height - vv.offsetTop));
}

function ensureTracking(): void {
  if (trackingStarted || typeof window === 'undefined') return;
  trackingStarted = true;

  // 无论平台先写一次 0px，保证 CSS 消费方的 var() 始终有定义
  writeInsetCssVar();

  const vv = window.visualViewport;
  // 仅移动端平台启用：桌面端窗口高度变化不应被判定为键盘
  if (!vv || (!isAndroid() && !isIOSLike())) return;

  handleViewportChange();
  vv.addEventListener('resize', handleViewportChange);
  // iOS 键盘弹出时 visualViewport 可能只触发 scroll（offsetTop 变化），一并监听
  vv.addEventListener('scroll', handleViewportChange);
  let blurFrame: number | undefined;
  const onBlur = () => {
    editingBaseline = null;
    // 从一个输入框移到另一个输入框时，等本轮焦点交接结束再判断键盘是否收起。
    if (blurFrame !== undefined) return;
    blurFrame = requestAnimationFrame(() => {
      blurFrame = undefined;
      handleViewportChange();
    });
  };
  const removeEvents = registerEventEntries([
    // Android WebView 可能先缩视觉视口，布局视口随后才完成 adjustResize。
    { target: 'window', type: 'resize', listener: handleViewportChange },
    { target: 'window', type: 'pageshow', listener: handleViewportChange },
    { target: 'document', type: 'focusin', listener: handleViewportChange },
    { target: 'document', type: 'focusout', listener: onBlur },
  ]);
  detachTracking = () => {
    if (blurFrame !== undefined) cancelAnimationFrame(blurFrame);
    vv.removeEventListener('resize', handleViewportChange);
    vv.removeEventListener('scroll', handleViewportChange);
    removeEvents();
  };
}

function resetMeasurements(): void {
  editingBaseline = null;
  observedHeight = baselineWidth = lastKeyboardTransitionAt = 0;
  if (!keyboardHeight && !keyboardInset) return;
  keyboardHeight = keyboardInset = 0;
  writeInsetCssVar();
  emit();
}

function stopTracking(): void {
  detachTracking?.();
  detachTracking = undefined;
  trackingStarted = false;
  resetMeasurements();
}

/**
 * 显式启动键盘追踪（App 壳层启动时调用一次）。
 *
 * ensureTracking 本身是惰性的：只有首个 hook 订阅者 / 非 hook 读取方出现时才
 * 开始监听 visualViewport 并记录基线高度。Android adjustResize 完成后布局与
 * 视觉视口都已收缩，首次订阅无法反推原高度。壳层提前启动并在路由间保持跟踪。
 */
export function ensureKeyboardTracking(): void {
  shellTracking = true;
  ensureTracking();
}

function subscribe(listener: Listener): () => void {
  ensureTracking();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    // 应用壳显式启动时 CSS 仍需跨路由更新，独立挂载的组件则随最后一个订阅清理。
    if (!listeners.size && !shellTracking) stopTracking();
  };
}

function getHeightSnapshot() {
  return snapshot;
}

function getInsetSnapshot(): number {
  return keyboardInset;
}

function getServerSnapshot(): number {
  return 0;
}

/** 当前软键盘占用的视觉高度（px），键盘收起 / 非移动端时为 0 */
export function useKeyboardHeight(): number {
  return useSyncExternalStore(subscribe, getHeightSnapshot, () => hidden).height;
}

/**
 * docked 输入栏应补偿的实时键盘 inset（px）。
 *
 * Android adjustResize：布局视口已随键盘收缩 → 返回 0（避免双重抬升）；
 * iOS overlay 键盘：布局视口不变 → 返回被遮挡高度（≈ 键盘高度）。
 */
export function useKeyboardInset(): number {
  return useSyncExternalStore(subscribe, getInsetSnapshot, getServerSnapshot);
}

/** 键盘是否弹出的快捷 Hook */
export function useIsKeyboardShown(): boolean {
  return useSyncExternalStore(subscribe, () => keyboardHeight > 0, () => false);
}

/** 非 hook 版本：供普通事件处理器同步读取键盘高度 */
export function getKeyboardHeight(): number {
  ensureTracking();
  return keyboardHeight;
}

/** 非 hook 版本：同步读取当前键盘 inset（语义同 useKeyboardInset） */
export function getKeyboardInset(): number {
  ensureTracking();
  return keyboardInset;
}

/**
 * 布局视口被键盘遮挡的高度（px）。
 *
 * adjustResize 生效时 WebView 布局视口随键盘缩小，返回 0（fixed inset-0 容器
 * 本身已避开键盘）；若 softInputMode 为非 resize 模式（布局视口不变、
 * 仅 visualViewport 缩小，如 iOS），返回被遮挡的差值，供 Dialog 等 fixed 容器补偿
 * paddingBottom。两种模式下调用方无需区分。
 */
export function getLayoutViewportObscuredHeight(): number {
  if (typeof window === 'undefined') return 0;
  const vv = readViewport();
  if (!vv) return 0;
  return computeLayoutViewportObscuredHeight(vv);
}

/** 判断元素是否可编辑（input/textarea/select/contenteditable） */
export function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (el.disabled || el.readOnly || el.inputMode === 'none') return false;
    return !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(el.type);
  }
  if (el instanceof HTMLSelectElement) return !el.disabled;
  return el instanceof HTMLElement && el.isContentEditable;
}

/** 当前焦点是否在可编辑元素上（input/textarea/contenteditable） */
export function isEditableElementFocused(): boolean {
  if (typeof document === 'undefined') return false;
  return isEditableElement(document.activeElement);
}

/**
 * 移动端全局导航守卫（App.tsx 侧边栏导航事件用）：
 * 仅在 Android 键盘刚触发视口高度跃变的极短过渡窗内拦截（防止 adjustResize 坐标抖动误触）；
 * 其余时刻用户主动点击导航项时安全收起可编辑元素焦点以关闭软键盘，不再死锁拦截导航。
 */
export function shouldBlockMobileNavigation(): boolean {
  if (!isAndroid()) return false;
  const keyboardShown = getKeyboardHeight() > 0;
  if (keyboardShown && lastKeyboardTransitionAt > 0 && Date.now() - lastKeyboardTransitionAt < KEYBOARD_TRANSITION_GUARD_MS) {
    return true;
  }
  if (isEditableElementFocused() && document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  return false;
}
