/**
 * BrowserRegionPickerOverlay — 冻结静帧画布选区组件
 *
 * - 不向目标网页 DOM 注入任何悬浮条或光标，仅在隐藏原生视图后于纯 React <canvas>
 *   高清静帧上零闪烁完成矩形框选或单点拾取；
 * - 按 Esc 立即退出并恢复原生浏览器视图；
 * - 裁切图自动压缩至 <=1024px，通过 `browser:point-prompt-selected` 事件回传给对话区。
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Cards, ChatCircleText, Crosshair, NotePencil, X } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import type { BrowserCaptureRegionRect, BrowserRegionCaptureResult } from '@/features/browser';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import {
  createBrowserChatHandoffId,
  markBrowserChatHandoffConsumed,
  tryDeliverBrowserChatHandoffNow,
} from '@/shared/browserChatHandoff';

export const BROWSER_POINT_PROMPT_SELECTED_EVENT = 'browser:point-prompt-selected';

export type BrowserPointPromptRect = BrowserCaptureRegionRect;

export type BrowserRegionPickerAction = 'ask_ai' | 'save_to_note' | 'create_flashcard';

export type BrowserRegionPersistenceOutcome = boolean | { ok: boolean } | void;

export interface BrowserPointPromptPayload {
  handoffId?: string;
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
  onSaveToNote?: (
    payload: BrowserPointPromptPayload,
  ) => BrowserRegionPersistenceOutcome | Promise<BrowserRegionPersistenceOutcome>;
  onCreateFlashcard?: (
    payload: BrowserPointPromptPayload,
  ) => BrowserRegionPersistenceOutcome | Promise<BrowserRegionPersistenceOutcome>;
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

function isRegionSelection(rect: BrowserPointPromptRect): boolean {
  return rect.width >= MIN_REGION_DRAG_PX || rect.height >= MIN_REGION_DRAG_PX;
}

function normalizeRegionRect(
  rect: BrowserPointPromptRect,
  maxW: number,
  maxH: number,
): BrowserPointPromptRect {
  const width = Math.max(1, Math.min(maxW, rect.width));
  const height = Math.max(1, Math.min(maxH, rect.height));
  const x = Math.max(0, Math.min(maxW - width, rect.x));
  const y = Math.max(0, Math.min(maxH - height, rect.y));
  return { x, y, width, height };
}

function didPersistenceSucceed(outcome: BrowserRegionPersistenceOutcome): boolean {
  if (outcome === false) return false;
  if (typeof outcome === 'object' && outcome !== null && outcome.ok === false) return false;
  return true;
}

function parseCssHslTriplet(raw: string): { h: string; s: string; l: string; lightness: number } | null {
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  if (!cleaned) return null;
  const parts = cleaned.split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const lightness = Number.parseFloat(parts[2]);
  if (!Number.isFinite(lightness)) return null;
  return { h: parts[0], s: parts[1], l: parts[2], lightness };
}

function resolveCanvasSemanticColors(canvas: HTMLCanvasElement): {
  strokeColor: string;
  scrimColor: string;
} {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return { strokeColor: 'Highlight', scrimColor: 'CanvasText' };
  }
  const hostStyle = window.getComputedStyle(canvas.parentElement ?? canvas);
  const rootStyle = window.getComputedStyle(document.documentElement);
  const readVar = (name: string): string =>
    hostStyle.getPropertyValue(name).trim() || rootStyle.getPropertyValue(name).trim();

  const accentRaw = readVar('--primary') || readVar('--ring');
  const accentTriplet = parseCssHslTriplet(accentRaw);
  const strokeColor = accentTriplet
    ? `hsl(${accentTriplet.h}, ${accentTriplet.s}, ${accentTriplet.l})`
    : accentRaw || hostStyle.color || 'Highlight';

  const bgTriplet = parseCssHslTriplet(readVar('--background'));
  const fgTriplet = parseCssHslTriplet(readVar('--foreground'));
  const darkerTriplet =
    bgTriplet && fgTriplet
      ? bgTriplet.lightness <= fgTriplet.lightness
        ? bgTriplet
        : fgTriplet
      : bgTriplet ?? fgTriplet;
  const scrimColor = darkerTriplet
    ? `hsla(${darkerTriplet.h}, ${darkerTriplet.s}, ${darkerTriplet.l}, 0.28)`
    : 'CanvasText';

  return { strokeColor, scrimColor };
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
  const captureGeneration = useRef(0);

  const safeW = Math.max(1, viewportWidth);
  const safeH = Math.max(1, viewportHeight);

  useLayoutEffect(() => {
    if (!open) {
      setSelection(null);
      setSubmittingAction(null);
      dragOriginRef.current = null;
    }
    return () => { captureGeneration.current += 1; };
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

    const dpr =
      typeof window !== 'undefined' &&
      Number.isFinite(window.devicePixelRatio) &&
      window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
    const img = imageRef.current;
    const naturalScale =
      img && imageReady && img.naturalWidth > 0 && img.naturalHeight > 0
        ? Math.max(img.naturalWidth / safeW, img.naturalHeight / safeH)
        : 1;
    const backingScale = Math.min(4, Math.max(1, dpr, naturalScale));
    const pixelW = Math.max(1, Math.round(safeW * backingScale));
    const pixelH = Math.max(1, Math.round(safeH * backingScale));

    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }
    if (typeof ctx.setTransform === 'function') {
      ctx.setTransform(backingScale, 0, 0, backingScale, 0, 0);
    }

    ctx.clearRect(0, 0, safeW, safeH);
    if (img && imageReady) {
      ctx.drawImage(img, 0, 0, safeW, safeH);
    }

    const { strokeColor, scrimColor } = resolveCanvasSemanticColors(canvas);

    ctx.fillStyle = scrimColor;
    ctx.fillRect(0, 0, safeW, safeH);

    if (selection) {
      if (selectionKind === 'region' && selection.width > 0 && selection.height > 0) {
        if (img && imageReady) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(selection.x, selection.y, selection.width, selection.height);
          ctx.clip();
          ctx.drawImage(img, 0, 0, safeW, safeH);
          ctx.restore();
        } else {
          ctx.clearRect(selection.x, selection.y, selection.width, selection.height);
        }
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = 2;
        ctx.strokeRect(
          selection.x + 1,
          selection.y + 1,
          Math.max(0, selection.width - 2),
          Math.max(0, selection.height - 2),
        );
      } else {
        ctx.strokeStyle = strokeColor;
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
    (
      clientX: number,
      clientY: number,
      options?: { clampOutside?: boolean },
    ): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;

      // 对齐 RemoteScreencastViewport.mapPointerCoords 的 object-fit: contain 黑边留白缩放偏移换算
      const scale = Math.min(rect.width / safeW, rect.height / safeH);
      if (!Number.isFinite(scale) || scale <= 0) return null;
      const renderedW = safeW * scale;
      const renderedH = safeH * scale;
      const offsetX = rect.left + (rect.width - renderedW) / 2;
      const offsetY = rect.top + (rect.height - renderedH) / 2;

      if (
        !options?.clampOutside &&
        (clientX < offsetX ||
          clientX > offsetX + renderedW ||
          clientY < offsetY ||
          clientY > offsetY + renderedH)
      ) {
        return null;
      }

      const x = ((clientX - offsetX) / renderedW) * safeW;
      const y = ((clientY - offsetY) / renderedH) * safeH;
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
      const coords = toCanvasCoords(event.clientX, event.clientY, { clampOutside: false });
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
      const coords = toCanvasCoords(event.clientX, event.clientY, { clampOutside: true });
      if (!coords) return;
      const next = clampRect(origin.x, origin.y, coords.x, coords.y, safeW, safeH);
      if (isRegionSelection(next)) {
        setSelectionKind('region');
        setSelection(normalizeRegionRect(next, safeW, safeH));
      }
    },
    [safeH, safeW, toCanvasCoords],
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const origin = dragOriginRef.current;
      if (!origin) return;
      dragOriginRef.current = null;
      const coords = toCanvasCoords(event.clientX, event.clientY, { clampOutside: true }) ?? origin;
      const next = clampRect(origin.x, origin.y, coords.x, coords.y, safeW, safeH);
      if (isRegionSelection(next)) {
        setSelectionKind('region');
        setSelection(normalizeRegionRect(next, safeW, safeH));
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
      const generation = captureGeneration.current;
      setSubmittingAction(action);
      try {
        const cropRect: BrowserPointPromptRect =
          selectionKind === 'region' && isRegionSelection(selection)
            ? normalizeRegionRect(selection, safeW, safeH)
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
        if (generation !== captureGeneration.current) return;
        const finalImage = enriched?.ok && enriched.dataUrl ? enriched.dataUrl : localCropped;

        if (action === 'ask_ai') {
          const handoffId = createBrowserChatHandoffId();
          const resolvedRect = enriched?.snappedRect ?? cropRect;
          const capturedAt = new Date().toISOString();
          const immediate = tryDeliverBrowserChatHandoffNow({
            handoffId,
            kind: 'point_prompt',
            selectionKind,
            pageUrl,
            pageTitle,
            rect: resolvedRect,
            imageDataUrl: finalImage,
            viewportWidth: safeW,
            viewportHeight: safeH,
            capturedAt,
            ...(enriched?.semanticMarkdown ? { semanticMarkdown: enriched.semanticMarkdown } : {}),
            ...(enriched?.rawTexList ? { rawTexList: enriched.rawTexList } : {}),
            ...(enriched?.codeBlocks ? { codeBlocks: enriched.codeBlocks } : {}),
            ...(enriched?.nodeSummary !== undefined ? { nodeSummary: enriched.nodeSummary } : {}),
          });

          let acknowledged = immediate.consumed;
          const acknowledge = (accepted: boolean) => {
            if (accepted) {
              acknowledged = true;
              markBrowserChatHandoffConsumed(handoffId);
            }
          };
          const payload: BrowserPointPromptPayload = {
            handoffId,
            kind: selectionKind,
            pageUrl,
            pageTitle,
            rect: resolvedRect,
            imageDataUrl: finalImage,
            viewportWidth: safeW,
            viewportHeight: safeH,
            capturedAt,
            ...(enriched?.semanticMarkdown ? { semanticMarkdown: enriched.semanticMarkdown } : {}),
            ...(enriched?.rawTexList ? { rawTexList: enriched.rawTexList } : {}),
            ...(enriched?.codeBlocks ? { codeBlocks: enriched.codeBlocks } : {}),
            ...(enriched?.nodeSummary !== undefined ? { nodeSummary: enriched.nodeSummary } : {}),
            acknowledge,
          };
          if (!acknowledged) {
            try {
              window.dispatchEvent(
                new CustomEvent(BROWSER_POINT_PROMPT_SELECTED_EVENT, { detail: payload }),
              );
            } catch {
              // Ignore event dispatch failure in isolated test sandboxes.
            }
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
        try {
          const outcome =
            action === 'save_to_note'
              ? await onSaveToNote?.(studyPayload)
              : await onCreateFlashcard?.(studyPayload);
          if (generation === captureGeneration.current && didPersistenceSucceed(outcome)) {
            onCancel();
          }
        } catch {
          // 保存失败时严禁强关选区浮层，完整保留用户选区供重试
        }
      } finally {
        if (generation === captureGeneration.current) setSubmittingAction(null);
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
