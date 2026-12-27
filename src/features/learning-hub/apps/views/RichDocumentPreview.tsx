import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CustomSemanticAnchor } from '@/ui-kernel/contracts/interop';
import type { OfficeStreamSource } from './office/officeClient';
import { readWordSelection } from './office/wordSelection';

import { registerEventEntries } from '@/hooks/useEventRegistry';
import type { ContentSaveState } from '@/shared/content/contentDirtyRegistry';
import { readShellPlatform } from '@/ui-kernel/services/shell-platform';
import { isMobilePlatform, isWebUiShell } from '@/utils/platform';
import { cn } from '@/utils/cn';
import { useBreakpoint } from '@/hooks/useBreakpoint';

import { UnifiedPreviewToolbar, type ToolbarPreviewType, type SlideNavInfo } from './UnifiedPreviewToolbar';
import { ZOOM_MIN, ZOOM_MAX, stepZoom, clampNumber } from './previewUtils';

const DocxPreview = lazy(() => import('./DocxPreview'));
const XlsxPreview = lazy(() => import('./XlsxPreview'));
const PptxPreview = lazy(() => import('./PptxPreview'));
const PdfSelectionActions = lazy(() =>
  import('@/features/pdf/components/PdfSelectionActions').then((m) => ({ default: m.PdfSelectionActions })),
);

type RichDocumentKind = 'docx' | 'xlsx' | 'pptx';

export interface RichDocumentPreviewProps {
  resourceType?: 'file' | 'textbook';
  isActive?: boolean;
  isVisible?: boolean;
  readOnly?: boolean;
  focusScopeId?: string;
  onSaveStateChange?: (state: ContentSaveState) => void;
  kind: RichDocumentKind;
  base64Content: string;
  fileName: string;
  showToolbar: boolean;
  previewType: ToolbarPreviewType;
  zoomScale: number;
  fontScale: number;
  onZoomChange: (zoom: number) => void;
  onFontChange: (font: number) => void;
  onZoomReset: () => void;
  onFontReset: () => void;
  fallback?: React.ReactNode;
  rootClassName?: string;
  bodyClassName?: string;
  /** 资源 id：DOCX / PPTX 提供时启用划词（解释 / 翻译 / 存为笔记 / 制卡 / 添加到聊天） */
  resourceId?: string;
  /** 下载当前文件到本地（由宿主提供真实落盘实现） */
  onDownload?: () => void | Promise<void>;
  /** 下载进行中状态 */
  isDownloading?: boolean;
}

/** 选区所在的幻灯片 / 节（与工作台 FilePreviewAppWindow 同一口径） */
function resolveRichDocumentLocator(): string | undefined {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return undefined;
  const node = selection.getRangeAt(0).startContainer;
  const element = node instanceof Element ? node : node.parentElement;
  const slide = element?.closest('.pptx-preview-slide-wrapper');
  if (slide?.parentElement) {
    const slides = Array.from(slide.parentElement.querySelectorAll(':scope > .pptx-preview-slide-wrapper'));
    return `slide:${Math.max(1, slides.indexOf(slide) + 1)}`;
  }
  const section = element?.closest('section.docx-preview, section.docx');
  if (section?.parentElement) {
    const sections = Array.from(section.parentElement.querySelectorAll(':scope > section'));
    return `section:${Math.max(1, sections.indexOf(section) + 1)}`;
  }
  return undefined;
}

type SlideNavState = SlideNavInfo | null;

/** Ctrl+滚轮的缩放灵敏度：deltaY(px) -> 乘法缩放指数 */
const WHEEL_ZOOM_SENSITIVITY = 0.0022;

const LightweightPreview: React.FC<RichDocumentPreviewProps & {
  wordTarget?: CustomSemanticAnchor;
  slideSource?: OfficeStreamSource;
}> = ({
  kind,
  wordTarget,
  slideSource,
  focusScopeId,
  isActive,
  base64Content,
  fileName,
  showToolbar,
  previewType,
  zoomScale,
  fontScale,
  onZoomChange,
  onFontChange,
  onZoomReset,
  onFontReset,
  fallback = null,
  rootClassName,
  bodyClassName,
  resourceId,
  onDownload,
  isDownloading = false,
}) => {
  const [slideNav, setSlideNav] = useState<SlideNavState>(null);
  const { t } = useTranslation('learningHub');
  const readSelection = useCallback((range: Range, raw: string) => resourceId
    ? readWordSelection(range, raw, resourceId, fileName,
      n => t('officeSelection.section', { n }), t('officeSelection.formulaUnavailable'))
    : undefined, [resourceId, fileName, t]);
  const { isMobile: isNarrow } = useBreakpoint();
  const selectionEnabled = Boolean(resourceId) && (kind === 'docx' || kind === 'pptx');
  const handleSlideInfoChange = useCallback((info: SlideNavState) => {
    setSlideNav(info);
  }, []);

  // Ctrl+滚轮 / 触控板捏合缩放。
  // React 的 onWheel 是被动监听器，无法 preventDefault 阻止浏览器整页缩放，
  // 因此使用原生非被动监听器；用 ref 保存最新值避免反复解绑/重绑
  const rootRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef({ zoomScale, onZoomChange, onZoomReset });
  zoomRef.current = { zoomScale, onZoomChange, onZoomReset };
  const cancelGestureRef = useRef<() => void>();
  // 快捷键和工具栏选择的档位优先，不能被同帧尚未执行的滚轮缩放覆盖。
  const selectZoom = useCallback((scale?: number) => {
    cancelGestureRef.current?.();
    if (scale === undefined) zoomRef.current.onZoomReset();
    else zoomRef.current.onZoomChange(scale);
  }, []);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    // rAF 节流：一帧内累积滚轮增量，按指数曲线一次性应用，
    // 快速滚动时平滑跟手且不会每个 wheel 事件都触发一次 React 更新
    let pendingDelta = 0;
    let rafId: number | null = null;

    const applyPendingZoom = () => {
      rafId = null;
      const delta = pendingDelta;
      pendingDelta = 0;
      if (delta === 0) return;
      const { zoomScale: current, onZoomChange: change } = zoomRef.current;
      // 乘法缩放：低倍区步幅小、高倍区步幅大，视觉速度恒定
      const factor = Math.exp(-delta * WHEEL_ZOOM_SENSITIVITY);
      // 保留 4 位小数：低倍区（如 25%）乘法步幅小于 0.01，取 2 位会卡死不动
      const next = Number(clampNumber(current * factor, ZOOM_MIN, ZOOM_MAX).toFixed(4));
      if (next !== current) {
        change(next);
      }
    };

    const handleWheel = (e: WheelEvent) => {
      // ctrlKey 同时覆盖触控板捏合手势（浏览器映射为 ctrl+wheel）
      if (!e.ctrlKey || e.deltaY === 0) return;
      e.preventDefault();
      pendingDelta += e.deltaY;
      if (rafId === null) {
        rafId = requestAnimationFrame(applyPendingZoom);
      }
    };

    // 触屏双指捏合：ctrl+wheel 在触屏上不存在，捏合是唯一直觉缩放手势
    // （做法对齐 ImageContentView 的原生非 passive touchmove）。
    // 手势期间用本地值累积倍率，避免依赖 React state 回流造成跳变。
    let pinchDist = 0;
    let pinchZoom = 0;
    const getTouchDist = (touches: TouchList) =>
      Math.hypot(
        touches[1].clientX - touches[0].clientX,
        touches[1].clientY - touches[0].clientY,
      );
    const handleTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        pinchDist = getTouchDist(e.touches);
        pinchZoom = zoomRef.current.zoomScale;
      } else {
        pinchDist = 0;
      }
    };
    const handleTouchMove = (e: TouchEvent) => {
      if (pinchDist <= 0 || e.touches.length !== 2) return;
      e.preventDefault();
      const dist = getTouchDist(e.touches);
      if (dist <= 0) return;
      const factor = dist / pinchDist;
      pinchDist = dist;
      pinchZoom = clampNumber(pinchZoom * factor, ZOOM_MIN, ZOOM_MAX);
      const { zoomScale: current, onZoomChange: change } = zoomRef.current;
      const next = Number(pinchZoom.toFixed(4));
      if (next !== current) {
        change(next);
      }
    };
    const handleTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) {
        pinchDist = 0;
      }
    };

    cancelGestureRef.current = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = null;
      pendingDelta = 0;
      pinchDist = 0;
    };
    const unregister = registerEventEntries([
      { target: root, type: 'wheel', listener: handleWheel as EventListener, options: { passive: false } },
      { target: root, type: 'touchstart', listener: handleTouchStart as EventListener, options: { passive: true } },
      { target: root, type: 'touchmove', listener: handleTouchMove as EventListener, options: { passive: false } },
      { target: root, type: 'touchend', listener: handleTouchEnd as EventListener, options: { passive: true } },
      { target: root, type: 'touchcancel', listener: handleTouchEnd as EventListener, options: { passive: true } },
    ]);
    return () => {
      unregister();
      cancelGestureRef.current?.();
      cancelGestureRef.current = undefined;
    };
  // 更换资源或重新读取后，上一份内容的滚轮帧和双指手势均作废。
  }, [kind, resourceId, base64Content, slideSource]);

  // 键盘快捷键：Ctrl/⌘ + = / − 沿档位缩放，Ctrl/⌘ + 0 重置。
  // 监听 document 而非依赖容器焦点（预览区通常不含可聚焦元素），
  // 仅在指针悬停于本预览或焦点位于其内部时响应，避免多预览实例互相抢键
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // 不排除 shift：US 键盘上 Ctrl + "+" 实际是 Ctrl+Shift+=（key 为 "+"）
      if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey) return;

      const root = rootRef.current;
      if (!root) return;
      // 分屏时指针可能停在另一份文档上，键盘焦点优先。
      const focusedPreview = document.activeElement?.closest('[data-rich-document-preview]');
      if (focusedPreview ? focusedPreview !== root : !root.matches(':hover')) return;

      // 不劫持输入框中的快捷键
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }

      const { zoomScale: current } = zoomRef.current;
      switch (e.key) {
        case '=':
        case '+':
          e.preventDefault();
          selectZoom(stepZoom(current, 1));
          break;
        case '-':
        case '_':
          e.preventDefault();
          selectZoom(stepZoom(current, -1));
          break;
        case '0':
          e.preventDefault();
          selectZoom();
          break;
        default:
          break;
      }
    };

    return registerEventEntries([
      { target: 'document', type: 'keydown', listener: handleKeyDown as EventListener },
    ]);
  }, [selectZoom]);

  return (
    <div ref={rootRef} data-rich-document-preview={kind} className={cn('relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden', rootClassName)}>
      <div className={cn('min-h-0 min-w-0 flex-1 overflow-hidden', bodyClassName)}>
        <Suspense fallback={fallback}>
          {kind === 'docx' && (
            <DocxPreview
              resourceId={resourceId}
              isActive={isActive}
              focusScopeId={focusScopeId}
              wordTarget={wordTarget}
              narrowPane={isNarrow}
              base64Content={base64Content}
              fileName={fileName}
              className="h-full"
              zoomScale={zoomScale}
              fontScale={fontScale}
            />
          )}
          {kind === 'xlsx' && (
            <XlsxPreview
              base64Content={base64Content}
              fileName={fileName}
              className="h-full"
              zoomScale={zoomScale}
              fontScale={fontScale}
              onDownload={onDownload}
              isDownloading={isDownloading}
            />
          )}
          {kind === 'pptx' && (
            <PptxPreview
              base64Content={base64Content}
              slideSource={slideSource}
              fileName={fileName}
              className="h-full"
              zoomScale={zoomScale}
              onSlideInfoChange={handleSlideInfoChange}
            />
          )}
        </Suspense>
      </div>
      {showToolbar && (
        <UnifiedPreviewToolbar
          previewType={previewType}
          zoomScale={zoomScale}
          fontScale={fontScale}
          onZoomChange={selectZoom}
          onFontChange={onFontChange}
          onZoomReset={() => selectZoom()}
          onFontReset={onFontReset}
          slideNav={slideNav}
          onDownload={onDownload}
          isDownloading={isDownloading}
        />
      )}
      {selectionEnabled && (
        <Suspense fallback={null}>
          <PdfSelectionActions
            containerRef={rootRef}
            enabled
            isMobileLike={isNarrow}
            documentTitle={fileName}
            selectionSourceId={resourceId}
            selectionKind="document"
            readDocumentSelection={kind === 'docx' ? readSelection : undefined}
            resolveFallbackLocator={resolveRichDocumentLocator}
          />
        </Suspense>
      )}
    </div>
  );
};

const OfficePreview = lazy(() => import('./office/OfficePreview'));

// The inline Office IPC accepts 48 MiB before Base64 encoding.
export const OFFICE_INLINE_MAX_BYTES = 48 * 1024 * 1024;
export const isDesktopOfficePreview = () => readShellPlatform()?.kind === 'desktop' && !isMobilePlatform();

export type DocumentPreviewProps = RichDocumentPreviewProps
  | (Omit<RichDocumentPreviewProps, 'base64Content'> & {
      streamSource: OfficeStreamSource;
      streamErrorFallback?: React.ReactNode;
      streamOpenAction?: import('./PreviewStatus').PreviewStatusAction;
    });

export function RichDocumentPreview(props: DocumentPreviewProps) {
  const [wordTarget, setWordTarget] = useState<CustomSemanticAnchor>();
  const key = props.resourceId ?? props.fileName;
  const lightweight = 'streamSource' in props
    ? props.kind === 'pptx' && <LightweightPreview key={key} {...props} base64Content=""
        slideSource={props.streamSource} showToolbar={props.previewType === 'pptx'} />
    : <LightweightPreview key={key} {...props}
        wordTarget={wordTarget?.resourceId === props.resourceId ? wordTarget : undefined} />;
  // Mobile WebUI may use local PDF conversion for Word pagination, never an interactive session.
  const desktop = isDesktopOfficePreview();
  if ('base64Content' in props && ((!desktop && !(props.kind === 'docx' && isWebUiShell())) ||
      !props.base64Content || props.base64Content.length > 4 * Math.ceil(OFFICE_INLINE_MAX_BYTES / 3))) {
    return lightweight;
  }
  return (
    <Suspense fallback={props.fallback ?? null}>
      <OfficePreview key={key} {...props} allowNative={desktop}
        onWordTarget={setWordTarget} lightweight={lightweight} />
    </Suspense>
  );
}

export default RichDocumentPreview;
