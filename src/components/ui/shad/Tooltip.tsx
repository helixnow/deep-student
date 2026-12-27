import React, { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Z_INDEX } from '@/config/zIndex';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { registerBackHandler } from '@/platform/navigation/backHandlers';
import { isBackTargetActive, isMouseBack } from '@/platform/navigation/backTarget';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { readCssDurationMs, useMotionPresence } from '@/hooks/useMotionPresence';
import { useOverlayCoordinator } from '../../shared/OverlayCoordinator';
import { overlaySpace } from '../menuBounds';
import { alignedEdge, clamp, overlayPortal, trackOverlay } from '../overlayPlacement';
import { getVisualViewportSize } from '../visualViewport';
import './Tooltip.css';

/**
 * 统一 Tooltip 实现（shadcn 兼容 API）。
 *
 * 2026-10 组件统一：CommonTooltip 已并入本文件，二者共用同一套
 * 定位 / 延迟 / 动效 / 层级 / 无障碍逻辑。
 * - `Tooltip` 只提供 context，不再包 `<span class="relative inline-flex">`：
 *   气泡走 `position: fixed` + portal 定位，包裹层既无用又会打乱调用点的
 *   flex / grid 排布（工具栏密集布局尤其明显）。
 * - 保留 2026-07 移动端审计 M-2 修复：触屏 tap 切换、键盘 focus 可见、
 *   层级用 Z_INDEX.tooltip、Provider 的 delayDuration 真正生效。
 * - 滚动改为跟随重定位（与 Popover / 菜单一致，也和旧的 CommonTooltip 一致），
 *   需要"滚动即关"时传 `closeOnScroll`。
 *
 * @example
 * ```tsx
 * <Tooltip>
 *   <TooltipTrigger asChild><DsButton iconOnly aria-label="刷新" /></TooltipTrigger>
 *   <TooltipContent side="bottom" shortcut="⌘R">刷新</TooltipContent>
 * </Tooltip>
 * ```
 */

const DEFAULT_DELAY_MS = 500;

const TooltipDelayContext = React.createContext<number>(DEFAULT_DELAY_MS);

export type TooltipSide = 'top' | 'bottom' | 'left' | 'right';
export type TooltipAlign = 'start' | 'center' | 'end';
export type TooltipTheme = 'dark' | 'light' | 'auto';

export const TooltipProvider: React.FC<{
  children: React.ReactNode;
  delayDuration?: number;
}>
  = ({ children, delayDuration = DEFAULT_DELAY_MS }) => (
    <TooltipDelayContext.Provider value={delayDuration}>{children}</TooltipDelayContext.Provider>
  );

interface TooltipContextValue {
  open: boolean;
  setOpen: (value: boolean) => void;
  /** 主动收起（Escape / 浮层打开 / 触发器激活时由内容与触发器共用）。 */
  dismiss: () => void;
  triggerElRef: React.MutableRefObject<HTMLElement | null>;
  delayDuration: number;
  /** 气泡 id：触发器用它写 aria-describedby。 */
  contentId: string;
}

const TooltipContext = React.createContext<TooltipContextValue | null>(null);

export interface TooltipProps {
  children: React.ReactNode;
  /** 单例覆盖 Provider 的 delayDuration。 */
  delayDuration?: number;
  /** 整体关闭提示（菜单展开等场景可由调用方显式关掉）。 */
  disabled?: boolean;
}

export const Tooltip: React.FC<TooltipProps>
  = ({ children, delayDuration, disabled = false }) => {
    const [open, setOpen] = useState(false);
    const triggerElRef = useRef<HTMLElement | null>(null);
    const inheritedDelay = useContext(TooltipDelayContext);
    const resolvedDelay = delayDuration ?? inheritedDelay;
    const contentId = useId();
    const { tooltipsSuppressed, tooltipDismissVersion } = useOverlayCoordinator();

    const dismiss = useCallback(() => setOpen(false), []);

    // 交互浮层（AppMenu / Popover）打开或触发器显式 disabled 时立即收起并清零 open，
    // 防止浮层关闭（disabled 恢复 false）后残留的旧 open=true 状态重新弹出孤立 tooltip。
    useEffect(() => {
      if (disabled || tooltipsSuppressed) dismiss();
    }, [disabled, dismiss, tooltipsSuppressed]);

    // 响应浮层侧的主动收起（AppMenu / Popover 打开会 bump dismissTooltips）。
    // 这里只消费不回调：调用 dismissTooltips 会再次 bump version，形成死循环。
    useEffect(() => {
      dismiss();
    }, [dismiss, tooltipDismissVersion]);

    const effectiveOpen = open && !disabled && !tooltipsSuppressed;

    const value = useMemo(
      () => ({
        open: effectiveOpen,
        setOpen,
        dismiss,
        triggerElRef,
        delayDuration: resolvedDelay,
        contentId,
      }),
      [contentId, dismiss, effectiveOpen, resolvedDelay],
    );
    return <TooltipContext.Provider value={value}>{children}</TooltipContext.Provider>;
  };

export interface TooltipTriggerProps extends React.HTMLAttributes<HTMLElement> {
  asChild?: boolean;
}

export const TooltipTrigger: React.FC<TooltipTriggerProps>
  = ({ children, asChild, onMouseEnter, onMouseLeave, onPointerDown, onClick, onFocus, onBlur, ...props }) => {
    const context = useContext(TooltipContext);
    const { dismissTooltips, tooltipDismissVersion, tooltipsSuppressed } = useOverlayCoordinator();
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const isHoveredRef = useRef(false);
    const lastPointerDownAtRef = useRef(0);
    // 触屏 tap 会合成 mouseenter/mouseleave，需要按 pointerType 分流
    const lastPointerTypeRef = useRef('');

    const clearTimer = useCallback(() => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }, []);
    useEffect(() => clearTimer, [clearTimer]);

    useEffect(() => {
      if (tooltipsSuppressed) {
        clearTimer();
        isHoveredRef.current = false;
      }
    }, [clearTimer, tooltipsSuppressed]);

    useEffect(() => {
      clearTimer();
      isHoveredRef.current = false;
    }, [clearTimer, tooltipDismissVersion]);

    const show = useCallback((el: HTMLElement) => {
      if (!context || !el.isConnected) return;
      context.triggerElRef.current = el;
      context.setOpen(true);
    }, [context]);

    const hide = useCallback(() => {
      isHoveredRef.current = false;
      clearTimer();
      context?.setOpen(false);
    }, [clearTimer, context]);

    // asChild 时子元素自身可能已有点击行为；触屏上此类触发器不做 tap 切换
    const childOwnProps = asChild && React.isValidElement(children)
      ? (children.props as React.HTMLAttributes<HTMLElement>)
      : undefined;
    const childHasOwnClick = typeof childOwnProps?.onClick === 'function';

    // 触发器被激活（按下 / 键盘确认）时立刻收起提示并取消挂起中的延迟计时器：
    // 气泡是指路用的，用户已经动手就不该在 500ms 后又孤立弹出来。
    const activate = useCallback(() => {
      isHoveredRef.current = false;
      clearTimer();
      context?.dismiss();
      dismissTooltips();
    }, [clearTimer, context, dismissTooltips]);

    const handleMouseEnter = (event: React.MouseEvent<HTMLElement>) => {
      if (lastPointerTypeRef.current !== 'touch') {
        const el = event.currentTarget as HTMLElement;
        isHoveredRef.current = true;
        clearTimer();
        const delay = context?.delayDuration ?? DEFAULT_DELAY_MS;
        if (delay > 0) {
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            if (!isHoveredRef.current || !el.isConnected) return;
            show(el);
          }, delay);
        } else {
          show(el);
        }
      }
      (onMouseEnter ?? childOwnProps?.onMouseEnter)?.(event);
    };
    const handleMouseLeave = (event: React.MouseEvent<HTMLElement>) => {
      if (lastPointerTypeRef.current !== 'touch') hide();
      (onMouseLeave ?? childOwnProps?.onMouseLeave)?.(event);
    };
    const handlePointerDown = (event: React.PointerEvent<HTMLElement>) => {
      lastPointerTypeRef.current = event.pointerType;
      lastPointerDownAtRef.current = Date.now();
      // 触屏点击纯提示元素时不立即关闭（交由 click 切换显示）
      // 后退侧键稍后在 mousedown 统一分发，不能在 pointerdown 提前移除提示。
      if (!isMouseBack(event.nativeEvent) && !(event.pointerType === 'touch' && !childHasOwnClick)) {
        activate();
      }
      (onPointerDown ?? childOwnProps?.onPointerDown)?.(event);
    };
    const handleClick = (event: React.MouseEvent<HTMLElement>) => {
      if (lastPointerTypeRef.current === 'touch') {
        if (childHasOwnClick) {
          // 触发器有自身动作：tap 执行动作即可，别让 tooltip sticky 打开
          hide();
        } else if (context?.open) {
          hide();
        } else {
          show(event.currentTarget as HTMLElement);
        }
      }
      (onClick ?? childOwnProps?.onClick)?.(event);
      // 键盘激活（按钮 Enter/Space、菜单 ArrowDown）同样视为"已经动手"。
      if (event.detail === 0) activate();
    };
    const handleFocus = (event: React.FocusEvent<HTMLElement>) => {
      // 键盘可达性：仅 :focus-visible（键盘焦点）立即显示，不套用 hover 延迟。
      // 指针（触屏/鼠标）点按引发的 focus 或刚关闭 Popover 归还的焦点不在此显示，
      // 防止鼠标点击/关闭弹层后孤立 tooltip 悬浮不散。
      if (Date.now() - lastPointerDownAtRef.current < 400) {
        (onFocus ?? childOwnProps?.onFocus)?.(event);
        return;
      }
      const el = event.currentTarget as HTMLElement;
      let isKeyboardFocus = true;
      try {
        isKeyboardFocus = el.matches(':focus-visible');
      } catch {
        // 旧内核不支持 :focus-visible 选择器时退回"总是显示"
      }
      if (isKeyboardFocus) show(el);
      (onFocus ?? childOwnProps?.onFocus)?.(event);
    };
    const handleBlur = (event: React.FocusEvent<HTMLElement>) => {
      hide();
      (onBlur ?? childOwnProps?.onBlur)?.(event);
    };

    const handlers = {
      onMouseEnter: handleMouseEnter,
      onMouseLeave: handleMouseLeave,
      onPointerDown: handlePointerDown,
      onClick: handleClick,
      onFocus: handleFocus,
      onBlur: handleBlur,
    };

    if (asChild && React.isValidElement(children)) {
      return React.cloneElement(children, {
        ...props,
        ...handlers,
        'aria-describedby': context?.open ? context.contentId : undefined,
      } as any);
    }

    return (
      <span
        {...props}
        {...handlers}
        aria-describedby={context?.open ? context.contentId : undefined}
      >
        {children}
      </span>
    );
  };

interface TooltipPosition {
  top: number;
  left: number;
  side: TooltipSide;
  anchor: number;
  origin: string;
  maxWidth?: number;
  maxHeight: number;
}

const VIEWPORT_PADDING = 8;
const opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' } as const;
const isVertical = (side: TooltipSide) => side === 'top' || side === 'bottom';

export interface TooltipContentProps extends React.HTMLAttributes<HTMLDivElement> {
  side?: TooltipSide;
  align?: TooltipAlign;
  sideOffset?: number;
  alignOffset?: number;
  /** 快捷键角标：在文案右侧渲染 kbd 键位（如 "⌘K" 或 ["⌘", "K"]）。 */
  shortcut?: string | string[];
  /** 箭头朝向气泡外侧；默认显示。 */
  arrow?: boolean;
  /** 气泡主题；默认与 shad 气泡同源的 dark（反色）外观。 */
  theme?: TooltipTheme;
  /** 最大宽度（px 或任意 CSS 长度）。 */
  maxWidth?: number | string;
  /** 滚动时直接关闭，而不是跟随重定位。 */
  closeOnScroll?: boolean;
}

// 着色 / 圆角 / 字号走 utility，动效走 ui-motion 的 data-side 感知类。
// ds-tooltip-* 结构层见同目录 Tooltip.css。
const getBaseClasses = (exiting: boolean) =>
  `ds-tooltip rounded-md border border-border/40 font-medium leading-none text-ui shadow-none ui-tooltip-${
    exiting ? 'out' : 'in'
  }`;

export const TooltipContent: React.FC<TooltipContentProps>
  = ({
    children,
    className,
    side = 'top',
    align = 'center',
    sideOffset = 8,
    alignOffset = 0,
    shortcut,
    arrow = true,
    theme = 'dark',
    maxWidth,
    closeOnScroll = false,
    style,
    ...props
  }) => {
    const context = useContext(TooltipContext);
    const contentRef = useRef<HTMLDivElement>(null);
    const [position, setPosition] = useState<TooltipPosition | null>(null);
    const presence = useMotionPresence(!!context?.open, {
      exitMs: readCssDurationMs('--dropdown-close-dur', 150),
      enter: 'animation',
    });

    const dismiss = context?.dismiss;
    const trigger = context?.triggerElRef;
    useLayoutEffect(() => {
      const target = trigger?.current;
      const content = contentRef.current;
      if (!context?.open || !presence.mounted || !target || !content) return;

      const update = () => {
        const bounds = overlaySpace(content, getVisualViewportSize(), VIEWPORT_PADDING);
        const rect = bounds.rect(target);
        const width = Math.min(content.offsetWidth, bounds.width);
        const height = Math.min(content.offsetHeight, bounds.height);
        const room = {
          top: rect.top - bounds.top - sideOffset,
          bottom: bounds.bottom - rect.bottom - sideOffset,
          left: rect.left - bounds.left - sideOffset,
          right: bounds.right - rect.right - sideOffset,
        };
        // On narrow screens a side hint can be wider than both horizontal gaps.
        const cross: TooltipSide = isVertical(side) ? 'right' : 'top';
        const candidates = [side, opposite[side], cross, opposite[cross]];
        const resolved = candidates.find(edge => room[edge] >= (isVertical(edge) ? height : width))
          ?? (room[side] >= room[opposite[side]] ? side : opposite[side]);
        const vertical = isVertical(resolved);
        const left = clamp(
          vertical ? alignedEdge(rect.left, rect.right, width, align) + alignOffset
            : resolved === 'left' ? rect.left - width - sideOffset : rect.right + sideOffset,
          bounds.left, bounds.right - width,
        );
        const top = clamp(
          !vertical ? alignedEdge(rect.top, rect.bottom, height, align) + alignOffset
            : resolved === 'top' ? rect.top - height - sideOffset : rect.bottom + sideOffset,
          bounds.top, bounds.bottom - height,
        );

        // The arrow lives inside the border, the zoom origin is in border-box coordinates.
        const size = vertical ? width : height;
        const center = vertical ? (rect.left + rect.right) / 2 - left : (rect.top + rect.bottom) / 2 - top;
        const inset = Math.min(VIEWPORT_PADDING, size / 2);
        const point = clamp(center, inset, size - inset);
        const anchor = point - (vertical ? content.clientLeft : content.clientTop);
        const origin = vertical ? `${point}px ${opposite[resolved]}` : `${opposite[resolved]} ${point}px`;
        const limit = content.offsetWidth >= bounds.width ? bounds.width : undefined;
        const maxHeight = Math.max(0, bounds.height - (content.offsetHeight - content.clientHeight));
        setPosition(current => (
          current?.top === top && current.left === left && current.side === resolved
          && current.anchor === anchor && current.origin === origin
          && current.maxWidth === limit && current.maxHeight === maxHeight
            ? current
            : { top, left, side: resolved, anchor, origin, maxWidth: limit, maxHeight }
        ));
      };
      return trackOverlay(target, content, update, { dismiss, closeOnScroll });
    }, [align, alignOffset, closeOnScroll, context?.open, dismiss, presence.mounted, side, sideOffset, trigger]);

    // DsDialog 会让行给打开的提示。系统返回也要在此结束，不能继续退出背景页面。
    useEffect(() => {
      if (!context?.open || !dismiss || !trigger) return;
      return registerBackHandler(() => {
        if (!isBackTargetActive(trigger.current) || !isBackTargetActive(contentRef.current)) return false;
        dismiss();
        return true;
      });
    }, [context?.open, dismiss, trigger]);

    useEventRegistry(
      context?.open
        ? [
            // 抽屉在 document 捕获 Escape。可见提示先接手，避免一次关闭两层。
            {
              target: 'window',
              type: 'keydown',
              options: { capture: true },
              listener: ((event: KeyboardEvent) => {
                if (event.key !== 'Escape' || event.defaultPrevented || isComposingKeyEvent(event)) return;
                if (!isBackTargetActive(trigger?.current ?? null) || !isBackTargetActive(contentRef.current)) return;
                event.preventDefault();
                event.stopPropagation();
                dismiss?.();
              }) as EventListener,
            },
            // 触屏：点按触发器以外的任意位置关闭（tooltip 自身 pointer-events: none）
            {
              target: 'window',
              type: 'pointerdown',
              listener: ((event: PointerEvent) => {
                if (isMouseBack(event)) return;
                const target = event.target as Node | null;
                if (target && context?.triggerElRef.current?.contains(target)) return;
                dismiss?.();
              }) as EventListener,
            },
          ]
        : [],
      [context?.open, dismiss, trigger],
    );

    if (!context || !presence.mounted) return null;

    const resolvedSide = position?.side ?? side;
    const shellClassName = [
      getBaseClasses(presence.exiting),
      theme === 'light' ? 'ds-tooltip-light' : '',
      className ?? '',
    ]
      .filter(Boolean)
      .join(' ');

    const body = (
      <div className="ds-tooltip-viewport">
        {shortcut ? (
          <span className="ds-tooltip-row">
            <span>{children}</span>
            <span className="ds-tooltip-shortcut" aria-hidden="true">
              {(Array.isArray(shortcut) ? shortcut : [shortcut]).map((key, index) => (
                <kbd key={index} className="ds-tooltip-kbd">{key}</kbd>
              ))}
            </span>
          </span>
        ) : (
          children
        )}
      </div>
    );

    const node = (
      <div
        ref={contentRef}
        className={shellClassName}
        data-state={presence.exiting ? 'closed' : 'open'}
        role="tooltip"
        id={context.contentId}
        data-side={resolvedSide}
        // 退场动画期间对 AT 立即隐藏：视觉上还在淡出，但不该再被读屏播报。
        aria-hidden={presence.exiting}
        style={{
          position: 'fixed',
          top: position?.top ?? -9999,
          left: position?.left ?? -9999,
          visibility: position ? 'visible' : 'hidden',
          pointerEvents: 'none',
          ...(position && {
            '--tooltip-anchor': `${position.anchor}px`,
            '--tooltip-available-height': `${position.maxHeight}px`,
            transformOrigin: position.origin,
          }),
          ...(maxWidth === undefined
            ? null
            : { maxWidth: typeof maxWidth === 'number' ? `${maxWidth}px` : maxWidth }),
          // 曾为 z-50：弹窗(3000)内使用时 tooltip 被盖住（M-2/H-2）
          zIndex: Z_INDEX.tooltip,
          ...style,
          ...(position?.maxWidth !== undefined && { maxWidth: position.maxWidth }),
        }}
        {...props}
      >
        {body}
        {arrow && <div className="ds-tooltip-arrow" />}
      </div>
    );

    return createPortal(node, overlayPortal(trigger?.current));
  };
