import React, { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  FileText,
  Play,
  Download,
  PencilSimple,
  Trash,
  Plus,
  ArrowLeft,
  CircleNotch,
} from '@phosphor-icons/react';
import { onPracticeSubmitted, practiceApi, type PracticeSummary } from '@/api/practiceApi';
import type { GeneratedPaper } from '@/stores/questionBankStore';
import { DsButton } from '@/components/ui/DsButton';
import { AppMenu, AppMenuTrigger, AppMenuContent, AppMenuItem } from '@/components/ui/app-menu/AppMenu';
import { registerVisibilityGuardedBackHandler } from '@/app/navigation/androidBackCoordinator';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { isMobilePlatform } from '@/utils/platform';
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import { MarkdownRenderer } from '@/features/chat/components/renderers';
import { QuestionMaterialView } from '@/components/QuestionMaterialView';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import PracticeRecords from './PracticeRecords';

const PaperGenerator = lazy(() => import('./PaperGenerator'));

// A row at the bottom can grow beyond the viewport when editing or confirming.
const revealPaperAction = (row: HTMLDivElement | null) => {
  row?.scrollIntoView?.({ block: 'nearest' });
};

interface Props {
  examId: string;
  readOnly?: boolean;
  onStartPaper: (paper: GeneratedPaper) => void;
  onOpenPractice: (id: string, submitted: boolean) => void;
}
export default function PaperLibrary({ examId, readOnly, onStartPaper, onOpenPractice }: Props) {
  const { t } = useTranslation('practice');
  const touchMenus = useMediaQuery('(pointer: coarse)') || isMobilePlatform();
  const [papers, setPapers] = useState<GeneratedPaper[]>([]);
  const [records, setRecords] = useState<PracticeSummary[]>([]);
  const [revision, setRevision] = useState(0);
  useEffect(() => onPracticeSubmitted(examId, () => setRevision(value => value + 1)), [examId]);
  const [selected, setSelected] = useState<GeneratedPaper | null>(null);
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const exportingBusyRef = useRef(false);
  const [renamingBusy, setRenamingBusy] = useState(false);
  const renamingBusyRef = useRef(false);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const deletingBusyRef = useRef(false);
  const showingPaper = Boolean(selected);
  const libraryRef = useRef<HTMLDivElement>(null);
  const renameFormRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!renaming && !deleting && !creating && !showingPaper) return;
    return registerVisibilityGuardedBackHandler(libraryRef, () => {
      if (renaming || deleting) {
        setRenaming(null);
        setDeleting(null);
      } else {
        setCreating(false);
        setSelected(null);
      }
      return true;
    });
  }, [renaming, deleting, creating, showingPaper]);
  useEffect(() => {
    if (!renaming) return;
    const viewport = window.visualViewport ?? window;
    const reveal = () => renameFormRef.current?.scrollIntoView?.({ block: 'nearest' });
    viewport.addEventListener('resize', reveal);
    return () => viewport.removeEventListener('resize', reveal);
  }, [renaming]);

  const openPaper = (paper: GeneratedPaper) => {
    setRenaming(null);
    setDeleting(null);
    setSelected(paper);
  };
  const format = selected?.config?.export_format;
  const exportFormat = format === 'word' || format === 'markdown' ? format : 'pdf';
  const updateExport = (changes: Partial<GeneratedPaper['config']>) => {
    setSelected(paper => paper && { ...paper, config: { ...paper.config, ...changes } });
  };
  useEffect(() => {
    setSelected(null);
    setCreating(false);
    setRenaming(null);
    setTitle('');
    setDeleting(null);
    setError(null);
  }, [examId]);
  useEffect(() => {
    let cancelled = false;
    void Promise.all([practiceApi.papers(examId), practiceApi.list(examId, false), practiceApi.list(examId, true)])
      .then(([papers, drafts, attempts]) => {
        if (!cancelled) {
          setPapers(papers);
          setRecords([...drafts, ...attempts]);
          setError(null);
        }
      })
      .catch((error) => {
        if (!cancelled) setError(getErrorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [examId, revision]);
  const exportPaper = async (paper: GeneratedPaper) => {
    if (exportingBusyRef.current) return;
    exportingBusyRef.current = true;
    setBusy(true);
    try {
      const { exportPaperToFile } = await import('./paperExport');
      await exportPaperToFile(paper, {
        format: exportFormat,
        includeAnswers: paper.config?.include_answers === true,
        includeExplanations: paper.config?.include_explanations === true,
      });
    } catch (error) {
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      exportingBusyRef.current = false;
      setBusy(false);
    }
  };
  return (
    <ScrollArea
      ref={libraryRef}
      className="h-full"
      viewportClassName="h-full space-y-4 p-4"
      applyDefaultViewportClassName={false}
    >
      <div className="mx-auto flex w-full max-w-[52rem] flex-wrap items-center gap-2">
        {(creating || selected) && (
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            aria-label={t('common:back')}
            onClick={() => {
              setCreating(false);
              setSelected(null);
            }}
          >
            <ArrowLeft size={18} />
          </DsButton>
        )}
        <h3 className="min-w-0 flex-1 truncate text-sm font-medium">
          {selected?.title ?? t('batch.papers')}
        </h3>
        {!readOnly && !creating && (
          <DsButton size="sm" variant="outline" onClick={() => { setRenaming(null); setDeleting(null); setCreating(true); }}>
            <Plus size={16} />
            {t('paper.generate')}
          </DsButton>
        )}
      </div>
      {error && (
        <p role="alert" className="mx-auto max-w-[52rem] break-words text-sm text-destructive">
          {error}
        </p>
      )}
      {creating ? (
        <Suspense fallback={<CircleNotch className="animate-spin motion-reduce:animate-none" />}>
          <PaperGenerator
            examId={examId}
            embedded
            onGenerate={(paper) => {
              setSelected(paper);
              setCreating(false);
              setRevision((r) => r + 1);
            }}
          />
        </Suspense>
      ) : selected ? (
        <>
          <div className="mx-auto flex w-full max-w-[52rem] flex-wrap items-center gap-3 border-b border-border/35 pb-3">
            {!readOnly && (
              <DsButton size="sm" onClick={() => onStartPaper(selected)}>
                <Play size={16} />
                {t('batch.start')}
              </DsButton>
            )}
            <select
              aria-label={t('paper.exportFormat')}
              value={exportFormat}
              onChange={(e) => updateExport({ export_format: e.target.value as typeof exportFormat })}
              disabled={busy}
              className="min-h-[var(--touch-target-size)] sm:min-h-8 rounded-lg border border-border/50 bg-background px-2.5 text-base sm:text-xs"
            >
              {['pdf', 'word', 'markdown'].map((f) => (
                <option key={f} value={f}>
                  {t(`paper.format.${f}`)}
                </option>
              ))}
            </select>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={selected.config?.include_answers === true}
                onChange={(e) => updateExport({ include_answers: e.target.checked })}
                disabled={busy}
              />
              {t('paper.includeAnswers')}
            </label>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={selected.config?.include_explanations === true}
                onChange={(e) => updateExport({ include_explanations: e.target.checked })}
                disabled={busy}
              />
              {t('paper.includeExplanations')}
            </label>
            <DsButton
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void exportPaper(selected)}
            >
              {busy ? <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" /> : <Download size={16} />}
              {busy ? t('batch.exporting') : t('paper.export')}
            </DsButton>
          </div>
          <div className="mx-auto w-full max-w-[52rem]">
            <PracticeRecords scopeId={examId} paperId={selected.id} onOpen={onOpenPractice} readOnly={readOnly} />
          </div>
          <div className="mx-auto w-full max-w-[52rem] rounded-xl border border-border/45 bg-card/50 px-5 shadow-sm divide-y divide-border/35">
            {selected.questions.map((q, index) => (
              <section key={q.id} className="space-y-3 py-5">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-medium tabular-nums text-muted-foreground">
                    {index + 1}.
                  </span>
                  <span className="rounded-md bg-foreground/[0.04] px-2 py-0.5 text-xs text-muted-foreground">
                    {t(`questionType.${q.question_type}`)}
                  </span>
                </div>
                {!!q.materials?.length && <QuestionMaterialView materials={q.materials} />}
                <div className="max-w-[50rem] text-base leading-[1.72] text-foreground [&_.katex]:leading-normal">
                  <MarkdownRenderer content={q.content} />
                </div>
                {q.options?.map((o) => (
                  <div key={o.key} className="flex items-start gap-2.5 text-sm leading-relaxed">
                    <span className="font-mono text-xs font-medium text-muted-foreground pt-0.5">{o.key}.</span>
                    <MarkdownRenderer content={o.content} />
                  </div>
                ))}
              </section>
            ))}
          </div>
        </>
      ) : (
        <div className="mx-auto w-full max-w-[52rem] space-y-2">
          {!papers.length && (
            <div className="py-12 text-center text-sm text-muted-foreground">
              <FileText size={28} className="mx-auto mb-3 opacity-40" />
              {t('batch.noPapers')}
            </div>
          )}
          <div className="space-y-2">
            {papers.map((paper) => {
              const rename = () => {
                setDeleting(null);
                setRenaming(paper.id);
                setTitle(paper.title);
              };
              const requestDelete = () => {
                setRenaming(null);
                setDeleting(paper.id);
              };
              const attempts = records.filter((record) => record.paper_id === paper.id);
              const latest = attempts.filter((record) => record.status !== 'draft')
                .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
              const metadata = (
                <>
                  <span className="block font-mono text-xs font-normal tabular-nums text-muted-foreground">
                    {paper.questions.length} {t('paper.questions')} ·{' '}
                    {new Date(paper.created_at).toLocaleString()}
                  </span>
                  <span className="block font-mono text-xs font-normal tabular-nums text-muted-foreground">
                    {attempts.some((record) => record.status === 'draft') ? t('batch.inProgress') : latest ? t('batch.viewResult') : t('batch.notStarted')}
                    {latest && ` · ${t('batch.lastResult', { correct: latest.correct_count, total: latest.question_count })}`}
                  </span>
                </>
              );
              const paperLink = (
                <DsButton
                  variant="ghost"
                  className="!h-auto w-full !justify-start gap-3 !whitespace-normal !px-0 !text-left leading-normal text-foreground"
                  aria-label={paper.title}
                  onClick={() => openPaper(paper)}
                >
                  <FileText size={18} className="shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{paper.title}</span>
                    {metadata}
                  </span>
                </DsButton>
              );
              return (
                <div
                  key={paper.id}
                  ref={renaming === paper.id || deleting === paper.id ? revealPaperAction : undefined}
                  className="flex scroll-my-2 flex-wrap items-center gap-3 rounded-xl border border-border/40 bg-card/30 px-4 py-3 transition-colors hover:border-border/70 hover:bg-foreground/[0.03]"
                >
                  {renaming === paper.id ? (
                    <form
                      ref={renameFormRef}
                      className="flex w-full flex-wrap gap-2"
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const trimmedTitle = title.trim();
                        if (!trimmedTitle || renamingBusyRef.current) return;
                        renamingBusyRef.current = true;
                        setRenamingBusy(true);
                        try {
                          await practiceApi.updatePaper(paper.id, trimmedTitle, false);
                          setRenaming(null);
                          setRevision((r) => r + 1);
                        } catch (error) {
                          setError(getErrorMessage(error));
                        } finally {
                          renamingBusyRef.current = false;
                          setRenamingBusy(false);
                        }
                      }}
                    >
                      <input
                        aria-label={t('paper.paperTitle')}
                        className="min-h-11 w-full min-w-0 rounded-lg border border-border/50 bg-background px-2.5 py-1 text-base sm:min-h-8 sm:flex-1 sm:text-sm"
                        value={title}
                        maxLength={200}
                        disabled={renamingBusy}
                        onChange={(e) => setTitle(e.target.value)}
                      />
                      <DsButton type="submit" size="sm" disabled={renamingBusy || !title.trim()}>
                        {t('common:save')}
                      </DsButton>
                      <DsButton variant="ghost" size="sm" disabled={renamingBusy} onClick={() => setRenaming(null)}>
                        {t('common:cancel')}
                      </DsButton>
                    </form>
                  ) : touchMenus && !readOnly && deleting !== paper.id ? (
                    <AppMenu mode="context" className="w-full min-w-0">
                      <AppMenuTrigger asChild longPress aria-keyshortcuts="Shift+F10">
                        {paperLink}
                      </AppMenuTrigger>
                      <AppMenuContent collisionPadding={16} width={192}>
                        <AppMenuItem
                          disabled={renamingBusy || deletingBusy}
                          icon={<PencilSimple size={16} />}
                          onClick={rename}
                        >
                          {t('batch.rename')}
                        </AppMenuItem>
                        <AppMenuItem
                          destructive
                          disabled={renamingBusy || deletingBusy}
                          icon={<Trash size={16} />}
                          onClick={requestDelete}
                        >
                          {t('common:delete')}
                        </AppMenuItem>
                      </AppMenuContent>
                    </AppMenu>
                  ) : (
                    <div className="min-w-0 flex-1">{paperLink}</div>
                  )}
                  {!touchMenus && renaming !== paper.id && (
                    <DsButton variant="outline" size="sm" onClick={() => openPaper(paper)}>
                      <FileText size={16} />
                      {t('batch.openPaper')}
                    </DsButton>
                  )}
                  {!touchMenus && !readOnly && renaming !== paper.id && (
                    <>
                      <DsButton
                        variant="ghost"
                        size="icon"
                        iconOnly
                        disabled={renamingBusy || deletingBusy}
                        aria-label={t('batch.rename')}
                        title={t('batch.rename')}
                        onClick={rename}
                      >
                        <PencilSimple size={16} />
                      </DsButton>
                      <DsButton
                        variant="ghost"
                        size="icon"
                        iconOnly
                        disabled={renamingBusy || deletingBusy}
                        aria-label={t('common:delete')}
                        title={t('common:delete')}
                        onClick={requestDelete}
                      >
                        <Trash size={16} />
                      </DsButton>
                    </>
                  )}
                  {deleting === paper.id && (
                    <div className="flex w-full items-center justify-end gap-2">
                      <span className="mr-auto text-xs text-muted-foreground">
                        {t('batch.deletePaper')}
                      </span>
                      <DsButton variant="ghost" size="sm" disabled={deletingBusy} onClick={() => setDeleting(null)}>
                        {t('common:cancel')}
                      </DsButton>
                      <DsButton
                        variant="danger"
                        size="sm"
                        disabled={deletingBusy}
                        onClick={async () => {
                          if (deletingBusyRef.current) return;
                          deletingBusyRef.current = true;
                          setDeletingBusy(true);
                          try {
                            await practiceApi.updatePaper(paper.id, null, true);
                            setDeleting(null);
                            setRevision((r) => r + 1);
                          } catch (error) {
                            setError(getErrorMessage(error));
                          } finally {
                            deletingBusyRef.current = false;
                            setDeletingBusy(false);
                          }
                        }}
                      >
                        {t('common:delete')}
                      </DsButton>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </ScrollArea>
  );
}
