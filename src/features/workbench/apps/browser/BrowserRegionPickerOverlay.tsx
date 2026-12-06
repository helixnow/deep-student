/**
 * BrowserRegionPickerOverlay — 冻结静帧画布 Point & Prompt 选区组件
 *
 * 严守 RT-B3 / AGENTS.md §2–§3：
 * - 不向目标网页 DOM 注入任何悬浮条或光标，仅在隐藏原生视图后于纯 React <canvas>
 *   静帧上以 60fps 零闪烁完成矩形框选或单点拾取；
 * - 按 Esc 立即退出并恢复原生浏览器视图；
 * - 裁切图自动压缩至 <=1024px，通过 `browser:point-prompt-selected` 事件回传给对话区。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Cards, ChatCircleText, Crosshair, NotePencil, X } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import type { BrowserCaptureRegionRect, BrowserRegionCaptureResult } from '@/features/browser/types';
import { useEventRegistry } from '@/hooks/useEventRegistry';

export const BROWSER_POINT_PROMPT_SELECTED_EVENT = 'browser:point-prompt-selected';

export type BrowserPointPromptRect = BrowserCaptureRegionRect;

export type BrowserRegionPickerAction = 'ask_ai' | 'save_to_note' | 'create_flashcard';

export interface BrowserPointPromptPayload {
  kind: 'region' | 'point';
  pageUrl: string;
  pageTitle: string;
  rect: BrowserPointPromptRect;
  imageDataUrl: string;
  viewportWidth: number;
  viewportHeight: number;
  capturedAt: string;
  semanticMarkdown?: string;
  rawTexList?: string[];
  codeBlocks?: string[];
  nodeSummary?: string | null;
  /** 由对话区接收方同步调用以确认已挂载选区图片芯片，杜绝假成功。 */
  acknowledge?: (accepted: boolean) => void;
}

export interface BrowserRegionPickerOverlayProps {
  open: boolean;
  imageDataUrl: string | null;
  viewportWidth: number;
  viewportHeight: number;
  pageUrl: string;
  pageTitle: string;
  onCancel: () => void;
  onConfirm: (payload: BrowserPointPromptPayload, acknowledged: boolean) => void;
  onSaveToNote?: (payload: BrowserPointPromptPayload) => void | Promise<void>;
  onCreateFlashcard?: (payload: BrowserPointPromptPayload) => void | Promise<void>;
  onResolveRegionCapture?: (
    rect: BrowserPointPromptRect,
  ) => Promise<BrowserRegionCaptureResult | null>;
}

const MAX_EXPORT_EDGE = 1024;
const MIN_REGION_DRAG_PX = 8;

function clampRect(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  maxW: number,
  maxH: number,
): BrowserPointPromptRect {
  const x0 = Math.max(0, Math.min(maxW, Math.min(startX, endX)));
  const y0 = Math.max(0, Math.min(maxH, Math.min(startY, endY)));
  const x1 = Math.max(0, Math.min(maxW, Math.max(startX, endX)));
  const y1 = Math.max(0, Math.min(maxH, Math.max(startY, endY)));
  return {
    x: Math.round(x0),
    y: Math.round(y0),
    width: Math.round(x1 - x0),
    height: Math.round(y1 - y0),
  };
}

function cropFrozenImage(
  source: HTMLImageElement | null,
  fallbackDataUrl: string,
  rect: BrowserPointPromptRect,
  viewportWidth: number,
  viewportHeight: number,
): string {
  if (!source || !source.naturalWidth || !source.naturalHeight || typeof document === 'undefined') {
    return fallbackDataUrl;
  }
  const scaleX = source.naturalWidth / Math.max(1, viewportWidth);
  const scaleY = source.naturalHeight / Math.max(1, viewportHeight);
  const sx = Math.max(0, Math.round(rect.x * scaleX));
  const sy = Math.max(0, Math.round(rect.y * scaleY));
  const sw = Math.max(1, Math.min(source.naturalWidth - sx, Math.round(rect.width * scaleX)));
  const sh = Math.max(1, Math.min(source.naturalHeight - sy, Math.round(rect.height * scaleY)));

  const downscale = Math.min(1, MAX_EXPORT_EDGE / Math.max(sw, sh));
  const outW = Math.max(1, Math.round(sw * downscale));
  const outH = Math.max(1, Math.round(sh * downscale));

  const offscreen = document.createElement('canvas');
  offscreen.width = outW;
  offscreen.height = outH;
  const ctx = offscreen.getContext('2d');
  if (!ctx) return fallbackDataUrl;
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, outW, outH);
  try {
    const webp = offscreen.toDataURL('image/webp', 0.88);
    if (webp.startsWith('data:image/')) return webp;
  } catch {
    // Fallback to PNG when WebP encoder is unavailable.
  }
  try {
    return offscreen.toDataURL('image/png');
  } catch {
    return fallbackDataUrl;
  }
}

export const BrowserRegionPickerOverlay: React.FC<BrowserRegionPickerOverlayProps> = ({
  open,
  imageDataUrl,
  viewportWidth,
  viewportHeight,
  pageUrl,
  pageTitle,
  onCancel,
  onConfirm,
  onSaveToNote,
  onCreateFlashcard,
  onResolveRegionCapture,
}) => {
  const { t } = useTranslation('workbench');
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const dragOriginRef = useRef<{ x: number; y: number } | null>(null);
  const [selection, setSelection] = useState<BrowserPointPromptRect | null>(null);
  const [selectionKind, setSelectionKind] = useState<'region' | 'point'>('region');
  const [imageReady, setImageReady] = useState(false);
  const [submittingAction, setSubmittingAction] = useState<BrowserRegionPickerAction | null>(null);

  const safeW = Math.max(1, viewportWidth);
  const safeH = Math.max(1, viewportHeight);

  useEffect(() => {
    if (!open) {
      setSelection(null);
      dragOriginRef.current = null;
    }
  }, [open]);

  useEventRegistry(
    open
      ? [
          {
            target: 'window',
            type: 'keydown',
            options: true,
            listener: (rawEvent) => {
              const event = rawEvent as KeyboardEvent;
              if (event.isComposing || event.keyCode === 229) return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onCancel();
              }
            },
          },
        ]
      : [],
    [onCancel, open],
  );

  useEffect(() => {
    if (!open || !imageDataUrl) {
      imageRef.current = null;
      setImageReady(false);
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      imageRef.current = img;
      setImageReady(true);
    };
    img.onerror = () => {
      if (cancelled) return;
      imageRef.current = null;
      setImageReady(false);
    };
    img.src = imageDataUrl;
    return () => {
      cancelled = true;
    };
  }, [imageDataUrl, open]);

  const drawFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (canvas.width !== safeW || canvas.height !== safeH) {
      canvas.width = safeW;
      canvas.height = safeH;
    }
    ctx.clearRect(0, 0, safeW, safeH);
    if (imageRef.current && imageReady) {
      ctx.drawImage(imageRef.current, 0, 0, safeW, safeH);
    }

    ctx.fillStyle = 'hsla(0, 0%, 0%, 0.28)';
    ctx.fillRect(0, 0, safeW, safeH);

    if (selection) {
      if (selectionKind === 'region' && selection.width > 0 && selection.height > 0) {
        if (imageRef.current && imageReady) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(selection.x, selection.y, selection.width, selection.height);
          ctx.clip();
          ctx.drawImage(imageRef.current, 0, 0, safeW, safeH);
          ctx.restore();
        } else {
          ctx.clearRect(selection.x, selection.y, selection.width, selection.height);
        }
        ctx.strokeStyle = 'hsl(212, 92%, 56%)';
        ctx.lineWidth = 2;
        ctx.strokeRect(selection.x + 1, selection.y + 1, Math.max(0, selection.width - 2), Math.max(0, selection.height - 2));
      } else {
        ctx.strokeStyle = 'hsl(212, 92%, 56%)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(selection.x, selection.y, 8, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }, [imageReady, safeH, safeW, selection, selectionKind]);

  useEffect(() => {
    if (!open) return;
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(drawFrame);
      return () => cancelAnimationFrame(id);
    }
    drawFrame();
  }, [drawFrame, open]);

  const toCanvasCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const x = ((clientX - rect.left) / rect.width) * safeW;
      const y = ((clientY - rect.top) / rect.height) * safeH;
      return {
        x: Math.max(0, Math.min(safeW, x)),
        y: Math.max(0, Math.min(safeH, y)),
      };
    },
    [safeH, safeW],
  );

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const coords = toCanvasCoords(event.clientX, event.clientY);
      if (!coords) return;
      dragOriginRef.current = coords;
      setSelectionKind('point');
      setSelection({ x: Math.round(coords.x), y: Math.round(coords.y), width: 0, height: 0 });
    },
    [toCanvasCoords],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const origin = dragOriginRef.current;
      if (!origin) return;
      const coords = toCanvasCoords(event.clientX, event.clientY);
      if (!coords) return;
      const next = clampRect(origin.x, origin.y, coords.x, coords.y, safeW, safeH);
      if (next.width >= MIN_REGION_DRAG_PX || next.height >= MIN_REGION_DRAG_PX) {
        setSelectionKind('region');
        setSelection(next);
      }
    },
    [safeH, safeW, toCanvasCoords],
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const origin = dragOriginRef.current;
      if (!origin) return;
      dragOriginRef.current = null;
      const coords = toCanvasCoords(event.clientX, event.clientY) ?? origin;
      const next = clampRect(origin.x, origin.y, coords.x, coords.y, safeW, safeH);
      if (next.width >= MIN_REGION_DRAG_PX && next.height >= MIN_REGION_DRAG_PX) {
        setSelectionKind('region');
        setSelection(next);
      } else {
        setSelectionKind('point');
        setSelection({ x: Math.round(coords.x), y: Math.round(coords.y), width: 0, height: 0 });
      }
    },
    [safeH, safeW, toCanvasCoords],
  );

  const runPickerAction = useCallback(
    async (action: BrowserRegionPickerAction) => {
      if (!selection || !imageDataUrl || submittingAction) return;
      setSubmittingAction(action);
      try {
        const cropRect: BrowserPointPromptRect =
          selectionKind === 'region' &&
          selection.width >= MIN_REGION_DRAG_PX &&
          selection.height >= MIN_REGION_DRAG_PX
            ? selection
            : clampRect(
                selection.x - 160,
                selection.y - 120,
                selection.x + 160,
                selection.y + 120,
                safeW,
                safeH,
              );
        const localCropped = cropFrozenImage(
          imageRef.current,
          imageDataUrl,
          cropRect,
          safeW,
          safeH,
        );
        let enriched: BrowserRegionCaptureResult | null = null;
        if (onResolveRegionCapture) {
          try {
            enriched = await onResolveRegionCapture(cropRect);
          } catch {
            enriched = null;
          }
        }
        const finalImage = enriched?.ok && enriched.dataUrl ? enriched.dataUrl : localCropped;

        if (action === 'ask_ai') {
          let acknowledged = false;
          const acknowledge = (accepted: boolean) => {
            if (accepted) acknowledged = true;
          };
          const payload: BrowserPointPromptPayload = {
            kind: selectionKind,
            pageUrl,
            pageTitle,
            rect: enriched?.snappedRect ?? cropRect,
            imageDataUrl: finalImage,
            viewportWidth: safeW,
            viewportHeight: safeH,
            capturedAt: new Date().toISOString(),
            ...(enriched?.semanticMarkdown ? { semanticMarkdown: enriched.semanticMarkdown } : {}),
            ...(enriched?.rawTexList ? { rawTexList: enriched.rawTexList } : {}),
            ...(enriched?.codeBlocks ? { codeBlocks: enriched.codeBlocks } : {}),
            ...(enriched?.nodeSummary !== undefined ? { nodeSummary: enriched.nodeSummary } : {}),
            acknowledge,
          };
          try {
            window.dispatchEvent(
              new CustomEvent(BROWSER_POINT_PROMPT_SELECTED_EVENT, { detail: payload }),
            );
          } catch {
            // Ignore event dispatch failure in isolated test sandboxes.
          }
          onConfirm(payload, acknowledged);
          return;
        }

        const studyPayload: BrowserPointPromptPayload = {
          kind: selectionKind,
          pageUrl,
          pageTitle,
          rect: enriched?.snappedRect ?? cropRect,
          imageDataUrl: finalImage,
          viewportWidth: safeW,
          viewportHeight: safeH,
          capturedAt: new Date().toISOString(),
          ...(enriched?.semanticMarkdown ? { semanticMarkdown: enriched.semanticMarkdown } : {}),
          ...(enriched?.rawTexList ? { rawTexList: enriched.rawTexList } : {}),
          ...(enriched?.codeBlocks ? { codeBlocks: enriched.codeBlocks } : {}),
          ...(enriched?.nodeSummary !== undefined ? { nodeSummary: enriched.nodeSummary } : {}),
        };
        if (action === 'save_to_note') {
          await onSaveToNote?.(studyPayload);
          onCancel();
        } else {
          await onCreateFlashcard?.(studyPayload);
          onCancel();
        }
      } finally {
        setSubmittingAction(null);
      }
    },
    [
      imageDataUrl,
      onCancel,
      onConfirm,
      onCreateFlashcard,
      onResolveRegionCapture,
      onSaveToNote,
      pageTitle,
      pageUrl,
      safeH,
      safeW,
      selection,
      selectionKind,
      submittingAction,
    ],
  );

  if (!open) return null;

  return (
    <div
      className="wb-browser-picker-overlay"
      role="region"
      aria-label={t('browser.regionPicker.title', { defaultValue: '框选页面区域' })}
      data-testid="wb-browser-region-picker"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <canvas
        ref={canvasRef}
        className="wb-browser-picker-canvas"
        data-testid="wb-browser-region-picker-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      />
      <div className="wb-browser-picker-bar" role="toolbar">
        <span className="wb-browser-picker-hint">
          <Crosshair size={14} weight="bold" aria-hidden />
          <span className="min-w-0 truncate">
            {t('browser.regionPicker.hint', {
              defaultValue: '拖拽框选区域或单击目标元素，按 Esc 取消',
            })}
          </span>
        </span>
        <div className="wb-browser-picker-actions">
          <DsButton
            variant="ghost"
            size="sm"
            disabled={!selection || submittingAction !== null}
            onClick={() => void runPickerAction('ask_ai')}
            className="wb-browser-picker-confirm"
            data-testid="wb-browser-picker-ask-ai"
          >
            <ChatCircleText size={14} weight="bold" aria-hidden />
            {t('browser.regionPicker.askAi', { defaultValue: '问 AI' })}
          </DsButton>
          {onSaveToNote ? (
            <DsButton
              variant="ghost"
              size="sm"
              disabled={!selection || submittingAction !== null}
              onClick={() => void runPickerAction('save_to_note')}
              data-testid="wb-browser-picker-save-note"
            >
              <NotePencil size={14} weight="bold" aria-hidden />
              {t('browser.regionPicker.saveToNote', { defaultValue: '记入笔记' })}
            </DsButton>
          ) : null}
          {onCreateFlashcard ? (
            <DsButton
              variant="ghost"
              size="sm"
              disabled={!selection || submittingAction !== null}
              onClick={() => void runPickerAction('create_flashcard')}
              data-testid="wb-browser-picker-make-flashcard"
            >
              <Cards size={14} weight="bold" aria-hidden />
              {t('browser.regionPicker.makeFlashcard', { defaultValue: '制作闪卡' })}
            </DsButton>
          ) : null}
          <DsButton
            variant="ghost"
            size="sm"
            disabled={submittingAction !== null}
            onClick={onCancel}
            aria-label={t('browser.regionPicker.cancel', { defaultValue: '取消' })}
          >
            <X size={14} weight="bold" aria-hidden />
            {t('browser.regionPicker.cancel', { defaultValue: '取消' })}
          </DsButton>
        </div>
      </div>
    </div>
  );
};
