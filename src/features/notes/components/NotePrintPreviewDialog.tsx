import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowClockwise, Printer } from '@phosphor-icons/react';
import {
  DsDialog,
  DsDialogHeader,
  DsDialogTitle,
} from '@/components/ui/DsDialog';
import { DsButton } from '@/components/ui/DsButton';
import { Checkbox } from '@/components/ui/shad/Checkbox';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { loadKatexSandboxCss } from '@/components/anki/utils/katexSandboxCss';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  A4_WIDTH_MM,
  PRINT_FONT_SIZE_PRESETS,
  PRINT_MARGIN_PRESETS,
  buildNotePrintDocumentHtml,
  estimateA4PageCount,
  extractPrintableBodyHtml,
  getA4PrintableHeightPx,
  loadNoteForPrint,
  prepareNoteMarkdownForPrint,
  printNoteHtmlDocument,
  type PrintFontSizePreset,
  type PrintMarginPreset,
} from '../notePrintExport';
import '../styles/note-print-preview.css';

const LazyMarkdownRenderer = React.lazy(() =>
  import('@/features/chat')
    .then((mod) => mod.loadMarkdownRenderer())
    .then((MarkdownRenderer) => ({ default: MarkdownRenderer })),
);

const MARGIN_ORDER: readonly PrintMarginPreset[] = ['standard', 'compact', 'cram'];
const FONT_SIZE_ORDER: readonly PrintFontSizePreset[] = ['sm', 'md', 'lg'];

export interface PageGuideItem {
  offsetPx: number;
  page: number;
}

export interface ComputePageGuideOffsetsOptions {
  pageHeightPx: number;
  paddingTopPx: number;
  totalHeightPx: number;
  /** 开启手动 --- 分页时每段逻辑内容高度（与 estimateA4PageCount 同源） */
  sectionHeightsPx?: number[];
  /** 每段在纸张内容流中的精确起止像素区间（扣除 <hr> 自身外边距/高度） */
  segmentRanges?: Array<{ start: number; end: number }>;
}

/**
 * 计算预览纸张上的分页引导线偏移（同时响应自动超页与手动 --- 分页）。
 */
export function computePageGuideOffsets(options: ComputePageGuideOffsetsOptions): PageGuideItem[] {
  const { pageHeightPx, paddingTopPx, totalHeightPx, sectionHeightsPx, segmentRanges } = options;
  if (!Number.isFinite(pageHeightPx) || pageHeightPx <= 0 || totalHeightPx <= 0) {
    return [];
  }

  let ranges: Array<{ start: number; end: number }>;
  if (segmentRanges && segmentRanges.length > 0) {
    ranges = segmentRanges;
  } else if (sectionHeightsPx && sectionHeightsPx.length > 0) {
    ranges = [];
    let cursor = 0;
    for (const rawHeight of sectionHeightsPx) {
      const safeHeight = Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : 1;
      ranges.push({ start: cursor, end: cursor + safeHeight });
      cursor += safeHeight;
    }
  } else {
    ranges = [{ start: 0, end: totalHeightPx }];
  }

  const guides: PageGuideItem[] = [];
  let currentPage = 1;
  for (let segIdx = 0; segIdx < ranges.length; segIdx += 1) {
    const { start, end } = ranges[segIdx];
    const segHeight = sectionHeightsPx?.[segIdx] ?? Math.max(0, end - start);
    let localOffset = pageHeightPx;
    while (localOffset < segHeight - 12 && guides.length < 40) {
      guides.push({
        offsetPx: Math.round(paddingTopPx + start + localOffset),
        page: currentPage,
      });
      currentPage += 1;
      localOffset += pageHeightPx;
    }
    if (segIdx < ranges.length - 1) {
      currentPage += 1;
    }
  }
  return guides;
}

export interface NotePrintPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  noteId?: string;
  noteTitle?: string;
  windowId?: string;
  /** 可选直接传入 Markdown（测试或离线场景跳过异步读取） */
  initialMarkdown?: string;
}

export const NotePrintPreviewDialog: React.FC<NotePrintPreviewDialogProps> = ({
  open,
  onOpenChange,
  noteId,
  noteTitle,
  windowId,
  initialMarkdown,
}) => {
  const { t, i18n } = useTranslation(['notes', 'common']);
  const titleId = useId();
  const hrToggleId = useId();

  const [marginPreset, setMarginPreset] = useState<PrintMarginPreset>('standard');
  const [fontSizePreset, setFontSizePreset] = useState<PrintFontSizePreset>('md');
  const [hrAsPageBreak, setHrAsPageBreak] = useState<boolean>(true);

  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [resolvedTitle, setResolvedTitle] = useState<string>(noteTitle ?? '');
  const [rawMarkdown, setRawMarkdown] = useState<string>(initialMarkdown ?? '');
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const [printing, setPrinting] = useState<boolean>(false);
  const [estimatedPages, setEstimatedPages] = useState<number>(1);
  const [pageGuides, setPageGuides] = useState<PageGuideItem[]>([]);

  const paperRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  const marginConfig = PRINT_MARGIN_PRESETS[marginPreset];
  const fontConfig = PRINT_FONT_SIZE_PRESETS[fontSizePreset];

  useEffect(() => {
    if (!open) return;

    if (initialMarkdown !== undefined) {
      setRawMarkdown(initialMarkdown);
      setResolvedTitle((noteTitle ?? '').trim());
      setLoadError(null);
      setLoading(false);
      return;
    }

    if (!noteId) {
      setRawMarkdown('');
      setResolvedTitle((noteTitle ?? '').trim());
      setLoadError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setLoadError(null);

    void loadNoteForPrint(noteId, noteTitle, windowId)
      .then((loaded) => {
        if (cancelled) return;
        setResolvedTitle(loaded.title);
        setRawMarkdown(loaded.markdown);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoadError(getErrorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, noteId, noteTitle, windowId, initialMarkdown, reloadNonce]);

  const preparedMarkdown = useMemo(
    () => prepareNoteMarkdownForPrint(rawMarkdown, resolvedTitle),
    [rawMarkdown, resolvedTitle],
  );

  const hasPrintableContent = Boolean(resolvedTitle.trim() || preparedMarkdown.trim());

  const recalculateLayout = useCallback(() => {
    const contentEl = contentRef.current;
    const paperEl = paperRef.current;
    if (!contentEl || !paperEl) {
      setEstimatedPages(1);
      setPageGuides([]);
      return;
    }

    // 先按固定 A4 尺寸排版，再缩放整张纸。分页始终使用未缩放的 CSS 像素。
    const frame = paperEl.parentElement;
    const scale = frame?.clientWidth && paperEl.offsetWidth
      ? Math.min(1, frame.clientWidth / paperEl.offsetWidth)
      : 1;
    paperEl.style.transform = `scale(${scale})`;
    if (frame) frame.style.height = `${Math.ceil(paperEl.offsetHeight * scale)}px`;
    const contentWidthPx = contentEl.clientWidth || undefined;
    const totalHeightPx = contentEl.scrollHeight;
    const pageHeightPx = getA4PrintableHeightPx(marginConfig.marginMm, contentWidthPx);

    const hrNodes = Array.from(contentEl.querySelectorAll<HTMLHRElement>('hr'));
    const breakMarkerText = t('notes:printPreview.page_break_marker');
    for (const hr of hrNodes) {
      if (hrAsPageBreak) {
        hr.setAttribute('data-page-break-label', breakMarkerText);
      } else {
        hr.removeAttribute('data-page-break-label');
      }
    }

    let sectionHeightsPx: number[] | undefined;
    const segmentRanges: Array<{ start: number; end: number }> = [];
    if (hrAsPageBreak && hrNodes.length > 0 && totalHeightPx > 0) {
      const containerTop = contentEl.getBoundingClientRect().top;
      const hrBounds = hrNodes
        .map((hr) => {
          const rect = hr.getBoundingClientRect();
          const top = Math.max(0, (rect.top - containerTop) / scale);
          const bottom = Math.max(top, (rect.bottom - containerTop) / scale);
          return { top, bottom };
        })
        .filter((b) => Number.isFinite(b.top) && Number.isFinite(b.bottom))
        .sort((a, b) => a.top - b.top);

      const segments: number[] = [];
      let prevEnd = 0;
      for (const bound of hrBounds) {
        const seg = Math.max(1, bound.top - prevEnd);
        segments.push(seg);
        segmentRanges.push({ start: prevEnd, end: bound.top });
        prevEnd = Math.max(prevEnd, bound.bottom);
      }
      const tail = Math.max(1, totalHeightPx - prevEnd);
      segments.push(tail);
      segmentRanges.push({ start: prevEnd, end: totalHeightPx });
      sectionHeightsPx = segments;
    } else if (totalHeightPx > 0) {
      segmentRanges.push({ start: 0, end: totalHeightPx });
    }

    const pages = estimateA4PageCount({
      contentHeightPx: totalHeightPx,
      marginMm: marginConfig.marginMm,
      contentWidthPx,
      sectionHeightsPx,
    });
    setEstimatedPages(pages);

    const paddingTop = Number.parseFloat(getComputedStyle(paperEl).paddingTop) || 0;
    setPageGuides(
      computePageGuideOffsets({
        pageHeightPx,
        paddingTopPx: paddingTop,
        totalHeightPx,
        sectionHeightsPx,
        segmentRanges,
      }),
    );
  }, [hrAsPageBreak, marginConfig.marginMm, t]);

  useEffect(() => {
    if (!open || loading || loadError) return;
    const contentEl = contentRef.current;
    if (!contentEl) return;

    const rafId = window.requestAnimationFrame(recalculateLayout);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(() => {
        recalculateLayout();
      });
      ro.observe(contentEl);
      if (paperRef.current) {
        ro.observe(paperRef.current);
        if (paperRef.current.parentElement) ro.observe(paperRef.current.parentElement);
      }
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [open, loading, loadError, preparedMarkdown, resolvedTitle, marginPreset, fontSizePreset, hrAsPageBreak, recalculateLayout]);

  const handlePrint = useCallback(async () => {
    if (printing || loading || !hasPrintableContent) return;
    const contentEl = contentRef.current;
    if (!contentEl) return;

    setPrinting(true);
    try {
      const hasMath = Boolean(contentEl.querySelector('.katex'));
      const katexCss = hasMath
        ? await loadKatexSandboxCss().catch(() => '')
        : '';
      const bodyHtml = extractPrintableBodyHtml(contentEl);
      const html = buildNotePrintDocumentHtml({
        title: resolvedTitle || t('notes:canvas.untitled'),
        bodyHtml,
        marginMm: marginConfig.marginMm,
        fontSizePt: fontConfig.fontSizePt,
        lineHeight: fontConfig.lineHeight,
        hrAsPageBreak,
        katexCss,
        lang: i18n.resolvedLanguage ?? i18n.language ?? 'zh-CN',
      });
      await printNoteHtmlDocument(html);
    } catch (error: unknown) {
      showGlobalNotification('error', getErrorMessage(error), t('notes:printPreview.print_failed'));
    } finally {
      setPrinting(false);
    }
  }, [
    printing,
    loading,
    hasPrintableContent,
    resolvedTitle,
    t,
    marginConfig.marginMm,
    fontConfig.fontSizePt,
    fontConfig.lineHeight,
    hrAsPageBreak,
    i18n.resolvedLanguage,
    i18n.language,
  ]);

  return (
    <DsDialog
      open={open}
      onOpenChange={onOpenChange}
      maxWidth="max-w-5xl"
      className="h-[min(94dvh,920px)]"
      aria-labelledby={titleId}
    >
      <DsDialogHeader className="flex flex-row items-center justify-between gap-3 border-b border-border/60 py-2 pr-12">
        <DsDialogTitle id={titleId} className="flex min-w-0 items-center gap-2 text-base">
          <Printer size={17} className="shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 truncate">{t('notes:printPreview.title')}</span>
        </DsDialogTitle>
        <div
          className="shrink-0 rounded-md border border-border/60 bg-muted/40 px-2.5 py-0.5 text-xs font-medium text-foreground tabular-nums"
          data-testid="note-print-estimated-pages"
          aria-live="polite"
        >
          {t('notes:printPreview.estimated_pages', { count: estimatedPages })}
        </div>
      </DsDialogHeader>

      <div className="note-print-workspace min-h-0 flex-1">
        {/* A4 白底纸张实时预览主舞台（收紧外框留白，最大化纸面可视净高度占比） */}
        <div className="note-print-stage min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2.5 sm:px-5 sm:py-3">
          {loading ? (
            <div className="mx-auto w-full max-w-[794px] space-y-4 rounded bg-card p-8 border border-border/60" aria-busy="true">
              <div className="h-6 w-2/5 rounded bg-muted" />
              <div className="h-3.5 w-full rounded bg-muted/70" />
              <div className="h-3.5 w-11/12 rounded bg-muted/70" />
              <div className="h-3.5 w-4/5 rounded bg-muted/70" />
              <div className="h-24 w-full rounded bg-muted/50" />
              <p className="text-xs text-muted-foreground">{t('notes:printPreview.loading')}</p>
            </div>
          ) : loadError ? (
            <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-12 text-center">
              <p className="text-sm font-medium text-foreground">{t('notes:printPreview.load_failed')}</p>
              <p className="text-xs text-muted-foreground break-words [overflow-wrap:anywhere]">{loadError}</p>
              <DsButton variant="ghost" size="sm" onClick={() => setReloadNonce((n) => n + 1)}>
                <ArrowClockwise size={15} aria-hidden="true" />
                <span>{t('notes:printPreview.retry')}</span>
              </DsButton>
            </div>
          ) : !hasPrintableContent ? (
            <div className="mx-auto max-w-md py-16 text-center text-sm text-muted-foreground">
              {t('notes:printPreview.empty')}
            </div>
          ) : (
            <div className="note-print-frame">
              <div
                ref={paperRef}
                className="note-print-paper"
                data-testid="note-print-paper"
                data-hr-page-break={hrAsPageBreak ? 'true' : 'false'}
                style={{
                  width: `${A4_WIDTH_MM}mm`,
                  padding: `${marginConfig.marginMm}mm`,
                  fontSize: `${fontConfig.fontSizePt}pt`,
                  lineHeight: fontConfig.lineHeight,
                }}
              >
                {pageGuides.map((guide) => (
                  <div
                    key={`${guide.page}:${guide.offsetPx}`}
                    className="note-print-page-guide"
                    style={{ top: `${guide.offsetPx}px` }}
                    aria-hidden="true"
                    data-print-hide="true"
                  >
                    <span className="note-print-page-guide-label">
                      {t('notes:printPreview.page_end_guide', { page: guide.page })}
                    </span>
                  </div>
                ))}
                <div ref={contentRef} className="note-print-content">
                  {resolvedTitle.trim() && (
                    <h1 className="note-print-doc-title">{resolvedTitle.trim()}</h1>
                  )}
                  {preparedMarkdown && (
                    <React.Suspense
                      fallback={
                        <div className="space-y-2 py-4 text-xs text-muted-foreground">
                          {t('notes:printPreview.loading')}
                        </div>
                      }
                    >
                      <LazyMarkdownRenderer content={preparedMarkdown} enableCitations={false} />
                    </React.Suspense>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 右置排版控制栏（窄视口回落顶部紧凑控制带，释放纸面净高度） */}
        <aside
          className="note-print-inspector text-xs"
          data-testid="note-print-controls"
        >
          <div className="note-print-inspector-fields">
            <div className="flex flex-col gap-1.5" role="group" aria-label={t('notes:printPreview.margins_label')}>
              <span className="font-medium text-muted-foreground">{t('notes:printPreview.margins_label')}</span>
              <div className="grid grid-cols-3 gap-1 rounded-md border border-border/60 bg-muted/30 p-0.5">
                {MARGIN_ORDER.map((preset) => {
                  const active = marginPreset === preset;
                  return (
                    <DsButton
                      key={preset}
                      variant="ghost"
                      size="sm"
                      aria-pressed={active}
                      onClick={() => setMarginPreset(preset)}
                      className={cn(
                        'border-transparent px-1.5 text-xs',
                        active && 'bg-background font-medium text-foreground shadow-sm hover:bg-background',
                      )}
                    >
                      {t(`notes:printPreview.margin_${preset}`)}
                    </DsButton>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-col gap-1.5" role="group" aria-label={t('notes:printPreview.font_size_label')}>
              <span className="font-medium text-muted-foreground">{t('notes:printPreview.font_size_label')}</span>
              <div className="grid grid-cols-3 gap-1 rounded-md border border-border/60 bg-muted/30 p-0.5">
                {FONT_SIZE_ORDER.map((preset) => {
                  const active = fontSizePreset === preset;
                  return (
                    <DsButton
                      key={preset}
                      variant="ghost"
                      size="sm"
                      aria-pressed={active}
                      onClick={() => setFontSizePreset(preset)}
                      className={cn(
                        'border-transparent px-1.5 text-xs',
                        active && 'bg-background font-medium text-foreground shadow-sm hover:bg-background',
                      )}
                    >
                      {t(`notes:printPreview.font_${preset}`)}
                    </DsButton>
                  );
                })}
              </div>
            </div>

            <label
              htmlFor={hrToggleId}
              className="inline-flex cursor-pointer items-center gap-2 rounded-md py-1 select-none text-foreground/90"
            >
              <Checkbox
                id={hrToggleId}
                data-testid="note-print-hr-page-break"
                checked={hrAsPageBreak}
                onCheckedChange={(checked) => setHrAsPageBreak(checked === true)}
              />
              <span className="leading-snug">{t('notes:printPreview.hr_page_break')}</span>
            </label>
          </div>

          <div className="note-print-inspector-actions">
            <DsButton
              variant="primary"
              size="sm"
              disabled={loading || printing || Boolean(loadError) || !hasPrintableContent}
              aria-busy={printing || undefined}
              className="w-full justify-center"
              onClick={() => { void handlePrint(); }}
            >
              <Printer size={15} aria-hidden="true" />
              <span>{printing ? t('notes:printPreview.printing') : t('notes:printPreview.print_action')}</span>
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              className="w-full justify-center text-muted-foreground"
              onClick={() => onOpenChange(false)}
            >
              {t('common:cancel', { defaultValue: '取消' })}
            </DsButton>
          </div>
        </aside>
      </div>
    </DsDialog>
  );
};

export default NotePrintPreviewDialog;
