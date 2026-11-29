/**
 * 文本框选区气泡：mouseup 后若有选区则弹出 BlankActionPopup（加粗 + 标记挖空）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import type { BlankRange } from '../types';
import { BlankActionPopup } from '../components/shared/BlankActionPopup';

export interface TextSelectionBubbleState {
  x: number;
  y: number;
  start: number;
  end: number;
  isAlreadyBlanked: boolean;
  overlappingRangeIndex: number;
}

type SelectionBubbleCloser = () => void;

/**
 * 全局单一选区气泡协调器：保证整个导图/大纲页面同一时刻至多存在一个激活的
 * BlankActionPopup（`toolbar: 挖空`），避免连续点击多个节点时气泡在 body 底部堆叠。
 */
let activeSelectionBubbleCloser: SelectionBubbleCloser | null = null;

export function claimActiveSelectionBubble(closeSelf: SelectionBubbleCloser): void {
  if (activeSelectionBubbleCloser && activeSelectionBubbleCloser !== closeSelf) {
    const previous = activeSelectionBubbleCloser;
    activeSelectionBubbleCloser = closeSelf;
    previous();
    return;
  }
  activeSelectionBubbleCloser = closeSelf;
}

export function releaseActiveSelectionBubble(closeSelf: SelectionBubbleCloser): void {
  if (activeSelectionBubbleCloser === closeSelf) {
    activeSelectionBubbleCloser = null;
  }
}

export function dismissActiveSelectionBubble(): void {
  if (!activeSelectionBubbleCloser) return;
  const current = activeSelectionBubbleCloser;
  activeSelectionBubbleCloser = null;
  current();
}

function findOverlappingBlank(
  start: number,
  end: number,
  blankedRanges?: BlankRange[],
): { isAlreadyBlanked: boolean; overlappingRangeIndex: number } {
  if (!blankedRanges?.length) {
    return { isAlreadyBlanked: false, overlappingRangeIndex: -1 };
  }
  for (let i = 0; i < blankedRanges.length; i++) {
    const br = blankedRanges[i];
    if (start < br.end && end > br.start) {
      return { isAlreadyBlanked: true, overlappingRangeIndex: i };
    }
  }
  return { isAlreadyBlanked: false, overlappingRangeIndex: -1 };
}

/** 镜像 div 需要复制的排版相关样式（决定换行与字符定位） */
const MIRROR_STYLE_PROPS = [
  'boxSizing',
  'width',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant',
  'lineHeight', 'letterSpacing', 'wordSpacing', 'textTransform', 'textIndent',
  'whiteSpace', 'wordBreak', 'overflowWrap', 'tabSize', 'direction', 'textAlign',
] as const;

/**
 * 镜像 div 测量选区矩形：把 textarea/input 的排版样式复制到隐藏 div，
 * 选区部分用 span 包裹后测量其相对位置，再映射回控件视口坐标。
 * 比字符宽度启发式准确（正确处理换行、CJK/西文混排、字号样式）。
 */
export function measureSelectionByMirror(
  el: HTMLTextAreaElement | HTMLInputElement,
  start: number,
  end: number,
): { x: number; y: number; bottom: number } | null {
  const doc = el.ownerDocument;
  const computed = window.getComputedStyle(el);
  const mirror = doc.createElement('div');
  const mirrorStyle = mirror.style;

  mirrorStyle.position = 'fixed';
  mirrorStyle.top = '0';
  mirrorStyle.left = '-9999px';
  mirrorStyle.visibility = 'hidden';
  mirrorStyle.pointerEvents = 'none';
  mirrorStyle.overflow = 'hidden';
  for (const prop of MIRROR_STYLE_PROPS) {
    mirrorStyle[prop as 'width'] = computed[prop as 'width'];
  }
  const isInput = el instanceof HTMLInputElement;
  if (isInput) {
    // 单行输入框不换行
    mirrorStyle.whiteSpace = 'pre';
  } else if (mirrorStyle.whiteSpace === 'normal' || !mirrorStyle.whiteSpace) {
    // textarea 内容按 pre-wrap 排版
    mirrorStyle.whiteSpace = 'pre-wrap';
  }

  const value = el.value;
  mirror.textContent = value.slice(0, start);
  const marker = doc.createElement('span');
  marker.textContent = value.slice(start, end) || '\u200b';
  mirror.appendChild(marker);
  // 选区后的文本也要保留，避免最后一行排版差异
  mirror.appendChild(doc.createTextNode(value.slice(end)));

  doc.body.appendChild(mirror);
  try {
    const mirrorRect = mirror.getBoundingClientRect();
    const markerRect = marker.getBoundingClientRect();
    if (markerRect.width === 0 && markerRect.height === 0) return null;
    const elRect = el.getBoundingClientRect();
    // 镜像 div 挂在 body 下（未缩放），而 el 位于画布缩放子树内；
    // 按实际视口缩放系数（elRect.width / el.offsetWidth）把镜像偏移与滚动量换算回视口坐标。
    const rawZoom = el.offsetWidth > 0 ? elRect.width / el.offsetWidth : 1;
    const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
    const scrollLeft = isInput ? el.scrollLeft : (el as HTMLTextAreaElement).scrollLeft;
    const localX = (markerRect.left - mirrorRect.left) + markerRect.width / 2 - scrollLeft;
    const localY = (markerRect.top - mirrorRect.top) - el.scrollTop;
    const x = elRect.left + localX * zoom;
    const y = elRect.top + localY * zoom;
    const bottom = y + markerRect.height * zoom;
    // 钳位到控件可视范围内，滚出可视区时贴边
    const minX = Math.min(elRect.left + 4, elRect.left + elRect.width / 2);
    const maxX = Math.max(elRect.right - 4, elRect.left + elRect.width / 2);
    return {
      x: Math.min(Math.max(x, minX), maxX),
      y: Math.min(Math.max(y, elRect.top), elRect.bottom),
      bottom: Math.min(Math.max(bottom, elRect.top), elRect.bottom),
    };
  } finally {
    doc.body.removeChild(mirror);
  }
}

/**
 * 触屏下气泡改弹到选区下方：系统文本选择菜单/选择柄占据选区上方同一位置，
 * 上方弹出会与之叠加竞争。BlankActionPopup 内部按 `y - 36` 定位，
 * 因此下方锚点需补偿 36px 并留 8px 间距。
 */
const BELOW_ANCHOR_OFFSET = 44;

function isCoarsePointerNow(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)')?.matches;
}

function selectionPopupPoint(
  el: HTMLTextAreaElement | HTMLInputElement,
  start: number,
  end: number,
  preferBelow: boolean,
): { x: number; y: number } {
  const rect = el.getBoundingClientRect();
  // 优先用当前选区 client rect（部分浏览器可直接拿到 textarea 内部选区）
  try {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
      const range = sel.getRangeAt(0);
      if (el.contains(range.commonAncestorContainer) || el === range.commonAncestorContainer) {
        const r = range.getBoundingClientRect();
        if (r.width > 0 || r.height > 0) {
          return { x: r.left + r.width / 2, y: preferBelow ? r.bottom + BELOW_ANCHOR_OFFSET : r.top };
        }
      }
    }
  } catch {
    /* ignore */
  }
  // 镜像 div 测量（准确处理换行与混排）
  try {
    const measured = measureSelectionByMirror(el, start, end);
    if (measured) {
      return { x: measured.x, y: preferBelow ? measured.bottom + BELOW_ANCHOR_OFFSET : measured.y };
    }
  } catch {
    /* ignore */
  }
  // 最终兜底：控件顶部/底部中点
  return { x: rect.left + rect.width / 2, y: preferBelow ? rect.bottom + BELOW_ANCHOR_OFFSET : rect.top };
}

export function useTextSelectionBubble(options: {
  blankedRanges?: BlankRange[];
  isBold?: boolean;
  /** 提交当前编辑框文本（挖空前对齐索引）；应保留已有挖空或由调用方随后写入 */
  onCommitLiveText?: (text: string) => void;
  onAddBlank?: (range: BlankRange) => void;
  onRemoveBlank?: (rangeIndex: number) => void;
  onToggleBold?: () => void;
}) {
  const { blankedRanges, isBold, onCommitLiveText, onAddBlank, onRemoveBlank, onToggleBold } =
    options;
  const [popup, setPopup] = useState<TextSelectionBubbleState | null>(null);
  const lastCompositionEndAtRef = useRef<number>(0);
  const sourceElRef = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);
  const closeSelfRef = useRef<SelectionBubbleCloser>(() => {});
  closeSelfRef.current = () => {
    setPopup(null);
  };

  const close = useCallback(() => {
    releaseActiveSelectionBubble(closeSelfRef.current);
    setPopup(null);
  }, []);

  // 失去可用动作（例如切入背诵态）或卸载时清理气泡并释放全局占位
  useEffect(() => {
    if (!onAddBlank && !onToggleBold) {
      releaseActiveSelectionBubble(closeSelfRef.current);
      setPopup(null);
    }
  }, [onAddBlank, onToggleBold]);

  useEffect(() => {
    return () => {
      releaseActiveSelectionBubble(closeSelfRef.current);
    };
  }, []);

  // 气泡打开时在 document capture 阶段优先拦截 Escape，并监听跨节点外部点击：
  // 1. Escape 先关闭选区气泡并阻断传播，避免穿透到节点 textarea 误退编辑并丢弃未保存修改；
  // 2. capture 阶段 mousedown 保证即使相邻节点 stopPropagation，旧气泡也会立刻收起，不发生堆叠。
  useEventRegistry(
    popup
      ? [
          {
            target: 'document',
            type: 'compositionend',
            options: true,
            listener: () => {
              lastCompositionEndAtRef.current = Date.now();
            },
          },
          {
            target: 'document',
            type: 'keydown',
            options: true,
            listener: (event) => {
              const e = event as KeyboardEvent;
              if (e.key !== 'Escape') return;
              if (e.isComposing || e.keyCode === 229) return;
              if (Date.now() - lastCompositionEndAtRef.current < 100) return;
              e.preventDefault();
              e.stopPropagation();
              e.stopImmediatePropagation?.();
              close();
            },
          },
          {
            target: 'document',
            type: 'mousedown',
            options: true,
            listener: (event) => {
              const target = (event as MouseEvent).target;
              if (target instanceof Element) {
                if (target.closest('[role="toolbar"].mindmap-container')) return;
                if (
                  sourceElRef.current &&
                  (target === sourceElRef.current || sourceElRef.current.contains(target))
                ) {
                  return;
                }
              }
              close();
            },
          },
        ]
      : [],
    [popup, close],
  );

  // mouseup / touchend 共用：触屏上 selection 在 touchend 后一拍才稳定，
  // 统一延迟到下一宏任务读取，两种输入都取到最终选区。
  const handleMouseUp = useCallback(
    (e: React.SyntheticEvent<HTMLTextAreaElement | HTMLInputElement>) => {
      if (!onAddBlank && !onToggleBold) return;
      const el = e.currentTarget;
      sourceElRef.current = el;
      window.setTimeout(() => {
        if (!el.isConnected) return;
        const start = el.selectionStart ?? 0;
        const end = el.selectionEnd ?? 0;
        if (start >= end) {
          close();
          return;
        }
        const overlap = findOverlappingBlank(start, end, blankedRanges);
        // 触屏：弹到选区下方，避开系统文本选择菜单
        const point = selectionPopupPoint(el, start, end, isCoarsePointerNow());
        claimActiveSelectionBubble(closeSelfRef.current);
        setPopup({
          x: point.x,
          y: point.y,
          start,
          end,
          ...overlap,
        });
      }, 0);
    },
    [blankedRanges, close, onAddBlank, onToggleBold],
  );

  const bubble =
    popup && (onAddBlank || onToggleBold) ? (
      <BlankActionPopup
        x={popup.x}
        y={popup.y}
        isAlreadyBlanked={popup.isAlreadyBlanked}
        mode="edit"
        isBold={isBold}
        onBlank={() => {
          const sourceEl = sourceElRef.current?.isConnected ? sourceElRef.current : null;
          const active = document.activeElement;
          const inputEl =
            sourceEl ??
            (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement
              ? active
              : null);
          let start = popup.start;
          let end = popup.end;
          if (inputEl) {
            const liveStart = inputEl.selectionStart;
            const liveEnd = inputEl.selectionEnd;
            if (
              typeof liveStart === 'number' &&
              typeof liveEnd === 'number' &&
              liveStart < liveEnd
            ) {
              start = liveStart;
              end = liveEnd;
            }
            onCommitLiveText?.(inputEl.value);
          }
          onAddBlank?.({ start, end });
          close();
        }}
        onUnblank={() => {
          if (popup.overlappingRangeIndex >= 0) {
            onRemoveBlank?.(popup.overlappingRangeIndex);
          }
          close();
        }}
        onToggleBold={
          onToggleBold
            ? () => {
                onToggleBold();
                close();
              }
            : undefined
        }
        onClose={close}
      />
    ) : null;

  return { handleMouseUp, bubble, close };
}
