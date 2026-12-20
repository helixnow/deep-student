import * as React from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence, useDragControls } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import { X } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { Z_INDEX } from '@/config/zIndex';
import { DsButton, type DsButtonVariant, type DsButtonSize } from './DsButton';
import { CustomScrollArea } from '../custom-scroll-area';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useKeyboardHeight, getLayoutViewportObscuredHeight } from '@/hooks/useKeyboardHeight';
import { springSheet } from '@/styles/motion-springs';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { useOverlayCoordinator } from '@/components/shared/OverlayCoordinator';

function isVisibleOpenOverlayElement(el: Element): boolean {
  if (!el.isConnected) return false;
  if (el.getAttribute('data-state') === 'closed') return false;
  if (el.closest('[aria-hidden="true"], [inert], [hidden]')) return false;
  if (typeof window !== 'undefined' && el instanceof HTMLElement) {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

function isInsideOrAfterOverlay(overlayContainer: HTMLElement | null, el: Element): boolean {
  if (!overlayContainer) return true;
  if (overlayContainer.contains(el)) return true;
  return Boolean(overlayContainer.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/**
 * 探测当前是否存在应优先消费 Escape 的内层打开浮层（Radix popper / Tooltip /
 * AppMenu / AppSelect / Popover / 上下文菜单 / 弹出 listbox）。
 *
 * 返回值区分两类事件流时机：
 * - `'capture-or-tooltip'`：Radix 浮层（capture 阶段已处理 Escape）或 Tooltip
 *   （window 阶段监听且不检查 defaultPrevented）——DsDialog 需 preventDefault
 *   防止窗口级 focus-mode 误退，同时不关闭自身；
 * - `'bubble'`：挂载在 document 冒泡阶段的内层菜单/浮层/弹出 listbox——DsDialog
 *   不得 preventDefault，让紧随其后的内层 document 监听先关掉浮层。
 *
 * 注意：静态常驻的 `[role="listbox"]`（如背景 FinderFileList 或
 * FinderMoveFolderDialog 内的平铺列表）不得误命中，否则弹窗按 Esc 无法关闭。
 */
function detectOpenInnerOverlay(
  overlayContainer: HTMLElement | null,
): 'capture-or-tooltip' | 'bubble' | null {
  if (typeof document === 'undefined') return null;

  // 1. Radix popper（Select / Popover / DropdownMenu / ContextMenu 等）
  const radixPoppers = document.querySelectorAll('[data-radix-popper-content-wrapper]');
  for (let i = 0; i < radixPoppers.length; i++) {
    const wrapper = radixPoppers[i];
    if (!isVisibleOpenOverlayElement(wrapper)) continue;
    const hasOpenState = Boolean(wrapper.querySelector('[data-state="open"]'));
    const hasClosedState = Boolean(wrapper.querySelector('[data-state="closed"]'));
    if (hasOpenState || !hasClosedState) {
      return 'capture-or-tooltip';
    }
  }

  // 2. 打开中的 Tooltip（role="tooltip" + data-state="open"）
  const openTooltips = document.querySelectorAll('[role="tooltip"][data-state="open"]');
  for (let i = 0; i < openTooltips.length; i++) {
    if (isVisibleOpenOverlayElement(openTooltips[i])) {
      return 'capture-or-tooltip';
    }
  }

  // 3. 明确带有 data-state="open" 的菜单 / 下拉列表（AppMenu / Radix Menu / Select Listbox）
  const explicitOpenPopups = document.querySelectorAll(
    '[data-state="open"][role="menu"], [data-state="open"][role="listbox"]',
  );
  for (let i = 0; i < explicitOpenPopups.length; i++) {
    const el = explicitOpenPopups[i];
    if (el !== overlayContainer && isVisibleOpenOverlayElement(el)) {
      return 'bubble';
    }
  }

  // 4. 非模态 Popover（shad/Popover：role="dialog" + data-state="open" 且非 aria-modal）
  const openPopovers = document.querySelectorAll(
    '[data-state="open"][role="dialog"]:not([aria-modal="true"])',
  );
  for (let i = 0; i < openPopovers.length; i++) {
    const el = openPopovers[i];
    if (
      el !== overlayContainer &&
      isVisibleOpenOverlayElement(el) &&
      isInsideOrAfterOverlay(overlayContainer, el)
    ) {
      return 'bubble';
    }
  }

  // 5. 条件挂载的右键菜单 / 下拉菜单（无 data-state="open"，如 DesktopContextMenu / TextContextMenu）
  const openMenus = document.querySelectorAll('[role="menu"]:not([data-state="closed"])');
  for (let i = 0; i < openMenus.length; i++) {
    const el = openMenus[i];
    if (
      el !== overlayContainer &&
      isVisibleOpenOverlayElement(el) &&
      isInsideOrAfterOverlay(overlayContainer, el)
    ) {
      return 'bubble';
    }
  }

  // 6. 弹出式 [role="listbox"]（排除对话框自身静态列表与背景 FinderFileList）：
  //    仅匹配 portal 到对话内容区外/后方的 listbox，或由弹窗内已展开的 combobox/listbox 触发器控制的 listbox。
  const dialogPanel = overlayContainer?.querySelector('[role="dialog"], [role="alertdialog"]') ?? null;
  const hasExpandedListboxTrigger = Boolean(
    overlayContainer?.querySelector(
      '[role="combobox"][aria-expanded="true"], [aria-haspopup="listbox"][aria-expanded="true"]',
    ),
  );
  const openListboxes = document.querySelectorAll('[role="listbox"]:not([data-state="closed"])');
  for (let i = 0; i < openListboxes.length; i++) {
    const el = openListboxes[i];
    if (!isVisibleOpenOverlayElement(el) || !isInsideOrAfterOverlay(overlayContainer, el)) {
      continue;
    }
    const isPortaledOutsidePanel = dialogPanel ? !dialogPanel.contains(el) : false;
    const isControlledByExpanded = Boolean(
      el.id &&
      typeof CSS !== 'undefined' &&
      typeof CSS.escape === 'function' &&
      overlayContainer?.querySelector(`[aria-expanded="true"][aria-controls="${CSS.escape(el.id)}"]`),
    );
    if (isPortaledOutsidePanel || isControlledByExpanded || hasExpandedListboxTrigger) {
      return 'bubble';
    }
  }

  return null;
}

/**
 * Android 系统返回键接入：DsDialog 是 framer-motion 自绘弹窗（非 Radix），
 * 没有 data-state="open"，androidBackCoordinator 的 Radix Escape 兜底匹配不到，
 * 必须显式注册 overlay 级返回 handler，否则移动端按返回键会穿透到底层导航。
 * 用 ref 保持注册稳定，避免回调变化导致注销重注、破坏多层弹窗的栈语义。
 */
function useAndroidBackClose(
  open: boolean,
  close: () => void,
  overlayContainerRef: React.RefObject<HTMLDivElement | null>,
) {
  const closeRef = React.useRef(close);
  closeRef.current = close;
  React.useEffect(() => {
    if (!open) return;
    return registerBackHandler(() => {
      if (detectOpenInnerOverlay(overlayContainerRef.current) === 'capture-or-tooltip') {
        return false;
      }
      closeRef.current();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [open, overlayContainerRef]);
}

/**
 * ESC 关闭（栈语义，L-7 + U07 分层防穿透）：每个实例各挂 document keydown 会导致
 * 多层弹窗或内嵌浮层叠开时一次 Escape 全部关闭。这里同时接入模块级 dialog 栈、
 * OverlayCoordinator 分层栈与内层 Radix/DOM 浮层探测，确保一次 Escape 只关最顶层。
 */
const escapeStack: symbol[] = [];

function useEscapeClose(
  open: boolean,
  close: () => void,
  overlayContainerRef: React.RefObject<HTMLDivElement | null>,
) {
  const closeRef = React.useRef(close);
  closeRef.current = close;
  const { registerEscapeLayer, hasEscapeLayerAbove } = useOverlayCoordinator();
  const hasEscapeLayerAboveRef = React.useRef(hasEscapeLayerAbove);
  hasEscapeLayerAboveRef.current = hasEscapeLayerAbove;

  React.useEffect(() => {
    if (!open) return;
    const token = Symbol('card-dialog-esc');
    escapeStack.push(token);
    const unregisterCoordinatorLayer = registerEscapeLayer({
      id: token,
      kind: 'dialog',
    });
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || isComposingKeyEvent(e)) return;
      if (escapeStack[escapeStack.length - 1] !== token) return;
      // 若 OverlayCoordinator 栈中在本弹窗之上存在更新打开的浮层（Popover / AppMenu /
      // AppSelect / TextContextMenu 等），交由顶层浮层先消费本次 Escape。
      if (hasEscapeLayerAboveRef.current(token)) return;
      // 若 DOM 中存在尚未关闭的内层 Radix popper / Tooltip / 菜单 / 弹出 listbox，先让其收起。
      const innerOverlay = detectOpenInnerOverlay(overlayContainerRef.current);
      if (innerOverlay === 'capture-or-tooltip') {
        e.preventDefault();
        return;
      }
      if (innerOverlay === 'bubble') {
        return;
      }
      // Window-level hosts use defaultPrevented to keep the same Escape from
      // also leaving focus mode. Inner popovers may consume Escape first.
      e.preventDefault();
      closeRef.current();
    };
    document.addEventListener('keydown', handler);
    return () => {
      const index = escapeStack.indexOf(token);
      if (index >= 0) escapeStack.splice(index, 1);
      unregisterCoordinatorLayer();
      document.removeEventListener('keydown', handler);
    };
  }, [open, registerEscapeLayer, overlayContainerRef]);
}

// ============================================================================
// 动画变体
// ============================================================================

const overlayVariants = {
  hidden: { opacity: 0 },
  visible: { opacity: 1, transition: { duration: 0.25, ease: [0.22, 1, 0.36, 1] as const } },
  exit: { opacity: 0, transition: { duration: 0.15, ease: [0.22, 1, 0.36, 1] as const } },
};

const contentVariants = {
  hidden: { opacity: 0, scale: 0.96, y: 8 },
  visible: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: springSheet,
  },
  exit: { opacity: 0, scale: 0.96, y: 8, transition: { duration: 0.15, ease: [0.22, 1, 0.36, 1] as const } },
};

/** 移动端 bottom sheet 形态：从底部整体滑入/滑出（iOS/Material 范式） */
const sheetContentVariants = {
  hidden: { y: '100%' },
  visible: {
    // An open dialog can cross the breakpoint. Explicitly override the
    // desktop initial state so its sheet stays visible and interactive.
    opacity: 1,
    scale: 1,
    y: 0,
    transition: springSheet,
  },
  exit: { y: '100%', transition: { duration: 0.35, ease: [0.22, 1, 0.36, 1] as const } },
};

const alertContentVariants = {
  hidden: { opacity: 0, scale: 0.96, y: 8 },
  visible: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: springSheet,
  },
  exit: { opacity: 0, scale: 0.96, y: 8, transition: { duration: 0.15, ease: [0.22, 1, 0.36, 1] as const } },
};

// ============================================================================
// Portal 容器
// ============================================================================

function ModalPortal({
  children,
  open,
  onExitComplete,
  overlayContainerRef,
}: {
  children: React.ReactNode;
  open: boolean;
  onExitComplete?: () => void;
  overlayContainerRef?: React.MutableRefObject<HTMLDivElement | null>;
}) {
  const [ready, setReady] = React.useState(false);
  const internalContentRef = React.useRef<HTMLDivElement | null>(null);
  const contentRef = overlayContainerRef ?? internalContentRef;
  const openerRef = React.useRef<HTMLElement | null>(null);
  React.useLayoutEffect(() => {
    // Mount the content only after recording the opener: an autoFocus input
    // otherwise steals focus before an effect can record the return target.
    if (open) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && !contentRef.current?.contains(active)) {
        openerRef.current = active;
      }
    }
    setReady(open);
  }, [open, contentRef]);
  React.useEffect(() => {
    if (!open) return;
    const opener = openerRef.current;
    return () => {
      // Restore after React's commit-time focus restoration, not during its
      // layout cleanup (which would be overwritten by the exiting input).
      const active = document.activeElement;
      const focusLostOrInsideDialog =
        !active ||
        active === document.body ||
        active === document.documentElement ||
        !active.isConnected ||
        Boolean(contentRef.current?.contains(active));
      if (opener?.isConnected && opener !== document.body && focusLostOrInsideDialog) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open, contentRef]);
  return createPortal(
    <AnimatePresence mode="wait" onExitComplete={onExitComplete}>{open && ready && <DialogFocusScope contentRef={contentRef}>{children}</DialogFocusScope>}</AnimatePresence>,
    document.body,
  );
}

function DialogFocusScope({ children, contentRef }: {
  children: React.ReactNode;
  contentRef: React.MutableRefObject<HTMLDivElement | null>;
}) {
  // The portal content mounts later than DsDialog. Bind the trap here so an
  // initially-open dialog also receives keyboard focus and a working Tab loop.
  // Presence is owned by AnimatePresence, which keeps this mounted through the
  // exit animation, so the trap stays active for its whole lifetime.
  const trapRef = useFocusTrap<HTMLDivElement>(true, { restoreFocus: false });
  const setRef = React.useCallback((node: HTMLDivElement | null) => {
    trapRef.current = node;
    // React detaches refs before effect cleanup. Keep the last node
    // through that cleanup so focus still inside the exiting layer is detected.
    if (node) contentRef.current = node;
  }, [trapRef, contentRef]);
  return React.cloneElement(children as React.ReactElement<React.HTMLAttributes<HTMLDivElement> & React.RefAttributes<HTMLDivElement>>, {
    ref: setRef,
    tabIndex: -1,
  });
}

// ============================================================================
// DsDialog — 通用模态框
// ============================================================================

export interface DsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
  /** 点击遮罩关闭，默认 true */
  closeOnOverlay?: boolean;
  /** 显示右上角关闭按钮，默认 true */
  showClose?: boolean;
  /** 内容区最大宽度 class，默认 max-w-lg */
  maxWidth?: string;
  className?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
}

export function DsDialog({
  open,
  onOpenChange,
  children,
  closeOnOverlay = true,
  showClose = true,
  maxWidth = 'max-w-lg',
  className,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
}: DsDialogProps) {
  const { t } = useTranslation('common');
  const overlayContainerRef = React.useRef<HTMLDivElement | null>(null);

  // ESC 关闭（栈语义 + 内层浮层探测：仅最顶层弹窗响应）
  useEscapeClose(open, () => onOpenChange(false), overlayContainerRef);

  // Android 返回键 = 关闭弹窗（与 ESC 同语义）
  useAndroidBackClose(open, () => onOpenChange(false), overlayContainerRef);

  // 移动端（<768，与 App shell 同源）切换为 bottom sheet 形态，
  // 视觉规格对齐全局移动设置 Sheet（rounded-t-[24px] + 顶部把手 + 贴底全宽）
  const isMobileSheet = useIsMobile();

  // Android 键盘避让（#113 bug 2）：键盘弹出时居中形态改为顶部对齐防压缩，
  // sheet 形态补偿非 adjustResize 模式下被键盘遮挡的布局高度。
  // 非 Android 平台 keyboardHeight 恒为 0，无行为变化。
  const keyboardHeight = useKeyboardHeight();
  const keyboardAvoid = keyboardHeight > 0;
  // 非 adjustResize 模式下键盘遮挡的布局高度（keyboardHeight 变化触发重渲染时重新读取）
  const obscuredHeight = keyboardAvoid ? getLayoutViewportObscuredHeight() : 0;

  // 移动 sheet 下滑关闭（M-5）：顶部把手视觉暗示可拖拽，此前没有对应手势。
  // 拖拽只从把手区启动（dragListener=false），不与内容区滚动抢手势。
  const dragControls = useDragControls();
  const canDragToClose = isMobileSheet && (showClose || closeOnOverlay);

  return (
    <ModalPortal open={open} overlayContainerRef={overlayContainerRef}>
      <motion.div
        data-overlay-container="true"
        onPointerDown={(e) => e.stopPropagation()}
        className={cn(
          'pointer-events-auto fixed inset-0 flex',
          isMobileSheet ? 'items-end justify-center p-0' : 'items-center justify-center p-4 sm:p-6',
        )}
        style={{
          zIndex: Z_INDEX.modal,
          ...(keyboardAvoid
            ? {
                ...(isMobileSheet ? {} : { alignItems: 'flex-start', paddingTop: '12px' }),
                // adjustResize 下为 0；非 resize 模式下补偿键盘遮挡区域
                paddingBottom: `${obscuredHeight}px`,
              }
            : {}),
        }}
        initial="hidden"
        animate="visible"
        exit="exit"
      >
        {/* 遮罩 */}
        <motion.div
          className="fixed inset-0 bg-black/30 backdrop-blur-[2px]"
          variants={overlayVariants}
          onClick={() => closeOnOverlay && onOpenChange(false)}
/>
        {/* 内容 */}
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          tabIndex={-1}
          variants={isMobileSheet ? sheetContentVariants : contentVariants}
          drag={canDragToClose ? 'y' : false}
          dragControls={dragControls}
          dragListener={false}
          dragConstraints={{ top: 0, bottom: 0 }}
          dragElastic={{ top: 0, bottom: 0.6 }}
          onDragEnd={(_, info) => {
            if (info.offset.y > 96 || info.velocity.y > 600) {
              onOpenChange(false);
            }
          }}
          className={cn(
            'relative border bg-background text-foreground',
            'flex flex-col overflow-hidden',
            isMobileSheet
              ? 'w-full max-w-none rounded-b-none rounded-t-[24px] border-x-0 border-b-0'
              : cn('w-[92vw] rounded-[var(--radius-shell-dialog)]', maxWidth),
            className,
          )}
          style={{
            zIndex: Z_INDEX.modal + 1,
            // 键盘弹出（非 adjustResize）时 sheet 高度需扣除键盘遮挡区，否则内容被键盘盖住
            maxHeight: isMobileSheet
              ? (keyboardAvoid
                  ? `min(86dvh, calc(100dvh - ${obscuredHeight}px - 0.5rem))`
                  : 'min(86dvh, calc(100dvh - 0.5rem))')
              : 'min(85vh, 720px)',
            paddingBottom: isMobileSheet
              ? 'var(--android-safe-area-bottom, env(safe-area-inset-bottom, 0px))'
              : undefined,
            background: 'var(--dialog-shell-surface)',
            borderColor: 'var(--dialog-shell-border)',
            boxShadow: 'var(--shadow-shell-floating)',
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {canDragToClose && (
            <div
              aria-hidden
              className="flex h-6 shrink-0 cursor-grab touch-none items-center justify-center active:cursor-grabbing"
              onPointerDown={(e) => dragControls.start(e)}
            >
              <div className="h-1 w-12 rounded-full bg-[color:var(--mobile-sheet-handle,var(--border))]" />
            </div>
          )}
          {showClose && (
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={t('actions.close')}
              className={cn(
                'absolute z-10 text-muted-foreground/50 hover:text-foreground',
                // 移动 sheet 形态：触控目标放大到 44px（右上角命中区）
                // 非 sheet 形态：≥768 触屏平板（coarse）同样放大到 44px，
                // 锚定 top-0/right-0 使图标视觉中心与 fine 指针位置一致（22px）
                isMobileSheet
                  ? 'right-2 top-2 h-11 w-11'
                  : 'w-6 h-6 top-2.5 right-2.5 [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11 [@media(pointer:coarse)]:!top-0 [@media(pointer:coarse)]:!right-0',
              )}
              onClick={() => onOpenChange(false)}
            >
              <X size={16} />
            </DsButton>
          )}
          {children}
        </motion.div>
      </motion.div>
    </ModalPortal>
  );
}

// ---- 子组件 ----

export function DsDialogHeader({ className, children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
      <div className={cn('min-w-0 flex-shrink-0 px-5 pt-5 pb-3 pr-10 space-y-1 border-b border-transparent', className)} style={{ borderColor: 'var(--dialog-shell-border)' }} {...props}>
        {children}
      </div>
  );
}

export function DsDialogTitle({ className, children, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return (
    <h3 className={cn('min-w-0 text-base font-semibold leading-tight text-foreground break-words [overflow-wrap:anywhere]', className)} {...props}>
      {children}
    </h3>
  );
}

export function DsDialogDescription({ className, children, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  return (
    <p className={cn('min-w-0 text-ui font-normal text-muted-foreground leading-relaxed break-words [overflow-wrap:anywhere]', className)} {...props}>
      {children}
    </p>
  );
}

export interface DsDialogBodyProps extends React.HTMLAttributes<HTMLDivElement> {
  /**
   * 启用 OverlayScrollbars（自研滚动条）。默认 false — 使用原生滚动。
   *
   * **最佳实践**：弹窗内一律使用原生滚动。原因：
   *  1. DsDialog 入场动画是 scale + translateY，OverlayScrollbars 的
   *     `defer` 初始化在动画期间会读到错误的几何尺寸，可能导致 scrollbar
   *     不激活、内容被裁掉而无法滚动（见 PrivacyPolicyDialog 历史问题）。
   *  2. Modal 是 portal + overflow-hidden 容器，再嵌一层拦截 wheel 的滚动
   *     库容易出现事件吞掉、滚动锁失效等边界问题。
   *  3. 原生滚动在 trackpad 惯性、PgDn / 箭头键、辅助技术上更可靠。
   *
   * 仅在弹窗内嵌入超长虚拟列表、需要 click-track 跳转等极少数场景下才考虑
   * 开启此选项。
   */
  overlayScroll?: boolean;
}

export function DsDialogBody({ className, children, overlayScroll = false, ...props }: DsDialogBodyProps) {
  if (overlayScroll) {
    return (
      <CustomScrollArea className={cn('flex-1 min-h-0', className)} viewportClassName="px-5" {...props}>
        {children}
      </CustomScrollArea>
    );
  }
  return (
    <div
      className={cn(
        // 关键：min-h-0 让 flex 子元素能正确收缩，否则会撑爆父容器导致无法滚动
        'flex-1 min-h-0 overflow-y-auto overscroll-contain px-5',
        // macOS 风格细滚动条，与 OverlayScrollbars 视觉接近，零运行时成本
        'scroll-area--native',
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

export function DsDialogFooter({ className, children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
      <div
      className={cn('flex-shrink-0 flex items-center justify-end gap-2 px-5 py-4 border-t border-transparent', className)}
      style={{ borderColor: 'var(--dialog-shell-border)' }}
      {...props}
    >
      {children}
    </div>
  );
}

// ============================================================================
// DsAlertDialog — 确认模态框
// ============================================================================

export interface DsAlertDialogProps {
  open: boolean;
  /** 退出动画完成、焦点范围释放后，调用方可将焦点移至提交后的新内容。 */
  onExitComplete?: () => void;
  onOpenChange: (open: boolean) => void;
  /** 标题 */
  title: React.ReactNode;
  /** 描述 */
  description?: React.ReactNode;
  /** 图标（标题前） */
  icon?: React.ReactNode;
  /** 确认按钮文字，默认 "确认" */
  confirmText?: string;
  /** 取消按钮文字，默认 "取消" */
  cancelText?: string;
  /** 确认按钮变体，默认 danger */
  confirmVariant?: DsButtonVariant;
  /** 确认按钮尺寸，默认 sm */
  confirmSize?: DsButtonSize;
  /** 确认回调 */
  onConfirm?: () => void;
  /** 取消回调（不传则关闭弹窗） */
  onCancel?: () => void;
  /** 次要动作按钮文字（如「保存并关闭」）；不传则不渲染第三个按钮 */
  secondaryText?: string;
  /** 次要动作回调 */
  onSecondary?: () => void;
  /** 次要动作按钮变体，默认 primary */
  secondaryVariant?: DsButtonVariant;
  /** 确认按钮 loading */
  loading?: boolean;
  /** 确认按钮 disabled */
  disabled?: boolean;
  /** 额外内容（显示在描述下方） */
  children?: React.ReactNode;
  className?: string;
}

export function DsAlertDialog({
  open,
  onExitComplete,
  onOpenChange,
  title,
  description,
  icon,
  confirmText,
  cancelText,
  confirmVariant = 'danger',
  confirmSize = 'sm',
  onConfirm,
  onCancel,
  secondaryText,
  onSecondary,
  secondaryVariant = 'primary',
  loading = false,
  disabled = false,
  children,
  className,
}: DsAlertDialogProps) {
  const { t } = useTranslation('common');
  const resolvedConfirmText = confirmText ?? t('actions.confirm');
  const resolvedCancelText = cancelText ?? t('actions.cancel');
  // P3-9：role=alertdialog 需要可访问名——标题/描述经 id 接线
  const titleId = React.useId();
  const descriptionId = React.useId();

  const overlayContainerRef = React.useRef<HTMLDivElement | null>(null);

  const handleCancel = React.useCallback(() => {
    onCancel?.();
    onOpenChange(false);
  }, [onCancel, onOpenChange]);

  // ESC 关闭（栈语义 + 内层浮层探测：仅最顶层弹窗响应）
  useEscapeClose(open, handleCancel, overlayContainerRef);

  // Android 返回键 = 取消（确认框不可遮罩关闭，但返回键应等同"取消"，与 ESC 一致）
  useAndroidBackClose(open, handleCancel, overlayContainerRef);

  // Android 键盘避让：与 DsDialog 同一套 useKeyboardHeight 机制（children 内含输入框时生效）
  const keyboardHeight = useKeyboardHeight();
  const keyboardAvoid = keyboardHeight > 0;
  const obscuredHeight = keyboardAvoid ? getLayoutViewportObscuredHeight() : 0;

  return (
    <ModalPortal open={open} onExitComplete={onExitComplete} overlayContainerRef={overlayContainerRef}>
      <motion.div
        data-overlay-container="true"
        onPointerDown={(e) => e.stopPropagation()}
        className="pointer-events-auto fixed inset-0 flex items-center justify-center p-4"
        style={{
          zIndex: Z_INDEX.modal,
          ...(keyboardAvoid
            ? {
                alignItems: 'flex-start',
                paddingTop: '12px',
                // adjustResize 下为 0；非 resize 模式下补偿键盘遮挡区域
                paddingBottom: `${obscuredHeight}px`,
              }
            : {}),
        }}
        initial="hidden"
        animate="visible"
        exit="exit"
      >
        {/* 遮罩 — 确认框不可点击遮罩关闭 */}
        <motion.div className="fixed inset-0 bg-black/35 backdrop-blur-[2px]" variants={overlayVariants} />
        {/* 内容 */}
        <motion.div
          role="alertdialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={description ? descriptionId : undefined}
          tabIndex={-1}
          variants={alertContentVariants}
          className={cn(
            // 宽度对齐移动端契约上限 calc(100vw-32px)；内容可变长（如 zip 装前确认）时
            // 整体限高 + 内容区滚动，防止小屏溢出导致按钮不可达
            'relative flex max-h-[85dvh] w-[calc(100vw-32px)] max-w-md flex-col rounded-[var(--radius-shell-dialog)] border p-5 text-foreground',
            className,
          )}
          style={{
            zIndex: Z_INDEX.modal + 1,
            background: 'var(--dialog-shell-surface)',
            borderColor: 'var(--dialog-shell-border)',
            boxShadow: 'var(--shadow-shell-floating)',
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {/* 标题行 */}
          <div className="flex shrink-0 items-start gap-3">
            {icon && <span className="flex-shrink-0 mt-0.5">{icon}</span>}
            <div className="flex-1 min-w-0 space-y-1.5">
              <h3 id={titleId} className="text-base font-semibold leading-tight text-foreground break-words [overflow-wrap:anywhere]">{title}</h3>
              {description && (
                <p id={descriptionId} className="text-ui font-normal text-muted-foreground leading-relaxed break-words [overflow-wrap:anywhere]">{description}</p>
              )}
            </div>
          </div>

          {/* 额外内容 */}
          {children && <div className="mt-3 min-h-0 min-w-0 overflow-y-auto overscroll-contain break-words [overflow-wrap:anywhere]">{children}</div>}

          {/* 按钮行 */}
          <div className="mt-5 flex shrink-0 flex-wrap items-center justify-end gap-2">
            <DsButton
              variant="ghost"
              size={confirmSize}
              className="[@media(pointer:coarse)]:!min-h-11"
              onClick={handleCancel}
              disabled={loading}
            >
              {resolvedCancelText}
            </DsButton>
            {secondaryText && (
              <DsButton
                variant={secondaryVariant}
                size={confirmSize}
                onClick={onSecondary}
                disabled={disabled || loading}
              >
                {secondaryText}
              </DsButton>
            )}
            <DsButton
              variant={confirmVariant}
              size={confirmSize}
              className="[@media(pointer:coarse)]:!min-h-11"
              onClick={onConfirm}
              disabled={disabled || loading}
            >
              {loading && (
                <svg className="w-3.5 h-3.5 animate-spin mr-1" viewBox="0 0 24 24" fill="none">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
              )}
              {resolvedConfirmText}
            </DsButton>
          </div>
        </motion.div>
      </motion.div>
    </ModalPortal>
  );
}
