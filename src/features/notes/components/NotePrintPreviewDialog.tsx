import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowClockwise, Printer } from '@phosphor-icons/react';
import {
  DsDialog,
  DsDialogBody,
  DsDialogFooter,
  DsDialogHeader,
  DsDialogTitle,
} from '@/components/ui/DsDialog';
import { DsButton } from '@/components/ui/DsButton';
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
  const [pageGuideOffsets, setPageGuideOffsets] = useState<number[]>([]);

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
      setPageGuideOffsets([]);
      return;
    }

    const contentRect = contentEl.getBoundingClientRect();
    const contentWidthPx = contentRect.width || contentEl.clientWidth || undefined;
    const totalHeightPx = contentEl.scrollHeight || contentRect.height || 0;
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
    if (hrAsPageBreak && hrNodes.length > 0 && totalHeightPx > 0) {
      const containerTop = contentRect.top;
      const splitYs = hrNodes
        .map((hr) => Math.max(0, hr.getBoundingClientRect().top - containerTop))
        .filter((y) => Number.isFinite(y))
        .sort((a, b) => a - b);

      const segments: number[] = [];
      let prevY = 0;
      for (const y of splitYs) {
        const seg = Math.max(1, y - prevY);
        segments.push(seg);
        prevY = y;
      }
      const tail = Math.max(1, totalHeightPx - prevY);
      segments.push(tail);
      sectionHeightsPx = segments;
    }

    const pages = estimateA4PageCount({
      contentHeightPx: totalHeightPx,
      marginMm: marginConfig.marginMm,
      contentWidthPx,
      sectionHeightsPx,
    });
    setEstimatedPages(pages);

    if (pageHeightPx > 0 && totalHeightPx > pageHeightPx) {
      const paddingTop = Number.parseFloat(getComputedStyle(paperEl).paddingTop) || 0;
      const guides: number[] = [];
      let cursor = pageHeightPx;
      while (cursor < totalHeightPx - 12 && guides.length < 30) {
        guides.push(Math.round(paddingTop + cursor));
        cursor += pageHeightPx;
      }
      setPageGuideOffsets(guides);
    } else {
      setPageGuideOffsets([]);
    }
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
      if (paperRef.current) ro.observe(paperRef.current);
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

  const paperPaddingPercent = `${((marginConfig.marginMm / A4_WIDTH_MM) * 100).toFixed(2)}%`;

  return (
    <DsDialog
      open={open}
      onOpenChange={onOpenChange}
      maxWidth="max-w-5xl"
      className="h-[min(85vh,720px)]"
      aria-labelledby={titleId}
    >
      <DsDialogHeader className="pb-2.5">
        <DsDialogTitle id={titleId} className="flex items-center gap-2">
          <Printer size={18} className="shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 truncate">{t('notes:printPreview.title')}</span>
        </DsDialogTitle>
      </DsDialogHeader>

      {/* 单行紧凑排版控制栏（窄容器自动折行，绝不叠罗汉） */}
      <div
        className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border/60 bg-muted/20 px-5 py-2.5 text-xs"
        data-testid="note-print-controls"
      >
        <div className="flex items-center gap-1.5" role="group" aria-label={t('notes:printPreview.margins_label')}>
          <span className="shrink-0 text-muted-foreground">{t('notes:printPreview.margins_label')}</span>
          <div className="inline-flex items-center rounded-md border border-border/70 bg-background p-0.5">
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
                    'border-transparent px-2',
                    active && 'bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground',
                  )}
                >
                  {t(`notes:printPreview.margin_${preset}`)}
                </DsButton>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-1.5" role="group" aria-label={t('notes:printPreview.font_size_label')}>
          <span className="shrink-0 text-muted-foreground">{t('notes:printPreview.font_size_label')}</span>
          <div className="inline-flex items-center rounded-md border border-border/70 bg-background p-0.5">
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
                    'border-transparent px-2',
                    active && 'bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground',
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
          className="inline-flex cursor-pointer items-center gap-1.5 select-none text-foreground/90"
        >
          <input
            id={hrToggleId}
            type="checkbox"
            data-testid="note-print-hr-page-break"
            checked={hrAsPageBreak}
            onChange={(event) => setHrAsPageBreak(event.target.checked)}
            className="h-3.5 w-3.5 rounded border-border accent-primary"
          />
          <span>{t('notes:printPreview.hr_page_break')}</span>
        </label>

        <div
          className="ml-auto shrink-0 rounded-md border border-border/70 bg-background px-2.5 py-1 text-xs font-medium text-foreground tabular-nums"
          data-testid="note-print-estimated-pages"
          aria-live="polite"
        >
          {t('notes:printPreview.estimated_pages', { count: estimatedPages })}
        </div>
      </div>

      {/* A4 白底纸张实时预览舞台 */}
      <DsDialogBody className="note-print-stage py-5">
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
          <div
            ref={paperRef}
            className="note-print-paper"
            data-testid="note-print-paper"
            data-hr-page-break={hrAsPageBreak ? 'true' : 'false'}
            style={{
              padding: paperPaddingPercent,
              fontSize: `${fontConfig.fontSizePt}pt`,
              lineHeight: fontConfig.lineHeight,
            }}
          >
            {pageGuideOffsets.map((offsetPx, idx) => (
              <div
                key={offsetPx}
                className="note-print-page-guide"
                style={{ top: `${offsetPx}px` }}
                aria-hidden="true"
                data-print-hide="true"
              >
                <span className="note-print-page-guide-label">
                  {t('notes:printPreview.page_end_guide', { page: idx + 1 })}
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
        )}
      </DsDialogBody>

      <DsDialogFooter className="flex-wrap justify-between gap-2 py-3">
        <span className="min-w-0 text-xs text-muted-foreground">
          {t('notes:printPreview.save_pdf_hint')}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          <DsButton variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            {t('common:cancel', { defaultValue: '取消' })}
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            disabled={loading || printing || Boolean(loadError) || !hasPrintableContent}
            aria-busy={printing || undefined}
            className="border-primary bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
            onClick={() => { void handlePrint(); }}
          >
            <Printer size={15} aria-hidden="true" />
            <span>{printing ? t('notes:printPreview.printing') : t('notes:printPreview.print_action')}</span>
          </DsButton>
        </div>
      </DsDialogFooter>
    </DsDialog>
  );
};

export default NotePrintPreviewDialog;
