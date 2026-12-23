import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowClockwise, Play, Trash, ListChecks } from '@phosphor-icons/react';
import { onPracticeSubmitted, practiceApi, type PracticeDraft, type PracticeSummary } from '@/api/practiceApi';
import { formatTime } from '@/utils/formatUtils';
import { DsButton } from '@/components/ui/DsButton';
import { isMenuControl, useLongPressMenu } from '@/hooks/mobile/useLongPressMenu';
import { registerVisibilityGuardedBackHandler } from '@/app/navigation/androidBackCoordinator';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { isMobilePlatform } from '@/utils/platform';
import { getErrorMessage } from '@/utils/errorUtils';
import { hasUngradedDraft, removeUngradedDraft } from './ungradedDraft';

function RecordRow({ children, requestDelete }: {
  children: React.ReactNode;
  requestDelete?: () => void;
}) {
  const press = useLongPressMenu(requestDelete, !requestDelete);
  return (
    <div
      className="flex flex-wrap items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs sm:text-sm transition-colors hover:bg-foreground/[0.035]"
      {...(requestDelete ? press : undefined)}
      onContextMenu={(event) => {
        if (!requestDelete || isMenuControl(event)) return;
        press.onContextMenu(event);
        if (event.isPropagationStopped()) return;
        event.preventDefault();
        event.stopPropagation();
        requestDelete();
      }}
    >
      {children}
    </div>
  );
}

const revealConfirmation = (element: HTMLDivElement | null) => {
  element?.scrollIntoView?.({ block: 'nearest' });
};

interface Props {
  scopeId: string;
  onOpen: (id: string, submitted: boolean) => void;
  onResumeDrill?: (draft: PracticeDraft) => void;
  paperId?: string;
  readOnly?: boolean;
}
export default function PracticeRecords(props: Props) {
  // A failed or slow fetch must never expose rows from the previous paper.
  const scope = JSON.stringify([props.scopeId, props.paperId, Boolean(props.readOnly)]);
  return <PracticeRecordList key={scope} {...props} />;
}

function PracticeRecordList({ scopeId, onOpen, onResumeDrill, paperId, readOnly }: Props) {
  const { t } = useTranslation('practice');
  const touchMenus = useMediaQuery('(pointer: coarse)') || isMobilePlatform();
  const [drafts, setDrafts] = useState<PracticeSummary[]>([]);
  const [attempts, setAttempts] = useState<PracticeSummary[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const opening = useRef<string | null>(null);
  useEffect(() => () => { opening.current = null; }, []);
  const openRecord = async (row: PracticeSummary, submitted: boolean) => {
    setConfirmation(null);
    opening.current = null;
    if (submitted || row.mode !== 'immediate') return onOpen(row.id, submitted);
    opening.current = row.id;
    try {
      const saved = await practiceApi.getDraft(row.id);
      if (opening.current !== row.id) return;
      if (!onResumeDrill || saved.scope_id !== scopeId || saved.mode !== 'immediate' || !saved.immediate_results) {
        setError(t('batch.drillUnavailable'));
        return;
      }
      if (saved.questions.length > 0 && saved.questions.length === saved.immediate_results.length) {
        setConfirmation({ row, finishRevision: saved.revision });
        return;
      }
      onResumeDrill(saved);
    } catch (error) {
      if (opening.current === row.id) setError(getErrorMessage(error));
    }
  };
  useEffect(() => onPracticeSubmitted(scopeId, () => setRevision(value => value + 1)), [scopeId]);
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<{ row: PracticeSummary; finishRevision?: number } | null>(null);
  const requestDelete = (row: PracticeSummary) => {
    opening.current = null;
    setConfirmation({ row });
  };
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!confirmation) return;
    return registerVisibilityGuardedBackHandler(sectionRef, () => {
      setConfirmation(null);
      return true;
    });
  }, [confirmation]);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  useEffect(() => {
    setConfirmation(null);
    let cancelled = false;
    void Promise.all([practiceApi.list(scopeId, false), practiceApi.list(scopeId, true)])
      .then(([drafts, attempts]) => {
        if (!cancelled) {
          setDrafts(readOnly ? [] : drafts.filter((d) => !paperId || d.paper_id === paperId));
          setAttempts(attempts.filter((a) => !paperId || a.paper_id === paperId));
          setError(null);
        }
      })
      .catch((error) => {
        if (!cancelled) setError(getErrorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [scopeId, paperId, revision, readOnly]);
  const confirm = async (row: PracticeSummary, submitted: boolean) => {
    if (readOnly || confirmation?.row !== row || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      if (confirmation.finishRevision != null) {
        const attempt = await practiceApi.submit(row.id, confirmation.finishRevision);
        if (opening.current === row.id) onOpen(attempt.id, true);
        return;
      }
      await practiceApi.remove(row.id, submitted);
      setConfirmation(null);
      setRevision((r) => r + 1);
      if (submitted) removeUngradedDraft(row.id);
    } catch (error) {
      setError(getErrorMessage(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  if (!error && drafts.length === 0 && attempts.length === 0) {
    return null;
  }
  const row = (record: PracticeSummary, submitted: boolean) => (
    <RecordRow
      key={record.id}
      requestDelete={touchMenus && !readOnly && !saving ? () => requestDelete(record) : undefined}
    >
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-foreground">{record.title}</p>
        {submitted && !readOnly && hasUngradedDraft(record.id, scopeId) && (
          <p className="text-xs text-warning">{t('batch.localDraftLabel')}</p>
        )}
        <p className="font-mono text-xs tabular-nums text-muted-foreground">
          {new Date(record.updated_at).toLocaleString()} ·{' '}
          {t('batch.progress', { answered: record.answered_count, total: record.question_count })}
          {submitted && ` · ${t('batch.correctCount', { count: record.correct_count })}`}
          {record.mode === 'immediate' && ` · ${t('batch.gradeImmediately')}`}
          {submitted && record.elapsed_seconds != null && ` · ${formatTime(record.elapsed_seconds)}`}
        </p>
        {submitted && record.pending_count > 0 && (
          <span
            data-testid="practice-record-pending-pill"
            className="mt-1 inline-flex items-center gap-1 rounded-full border border-warning/35 bg-warning/[0.08] px-2 py-0.5 text-[11px] font-medium text-warning"
          >
            {record.status === 'grading'
              ? t('batch.aiGradingInProgress', { count: record.pending_count })
              : t('batch.pendingCount', { count: record.pending_count })}
          </span>
        )}
      </div>
      <DsButton
        variant="outline"
        size="sm"
        data-long-press-target=""
        className="!px-2.5 text-xs lg:!h-7"
        disabled={saving}
        onClick={() => { void openRecord(record, submitted); }}
      >
        {submitted ? <ListChecks size={14} /> : <Play size={14} />}
        {t(submitted ? 'batch.viewResult' : 'batch.continue')}
      </DsButton>
      {!readOnly && <DsButton
        variant="ghost"
        size="icon"
        iconOnly
        disabled={saving}
        title={t('common:delete')}
        aria-label={t('common:delete')}
        onClick={() => requestDelete(record)}
        className={touchMenus ? 'sr-only focus-visible:not-sr-only' : '!h-7 !w-7 text-muted-foreground hover:text-destructive'}
      >
        <Trash size={15} />
      </DsButton>}
      {!readOnly && confirmation?.row === record && (
        <div ref={revealConfirmation} className="flex w-full scroll-my-2 items-center justify-end gap-2">
          <span className="mr-auto text-xs text-muted-foreground">{t(confirmation.finishRevision != null ? 'batch.drillFinishRemoved' : 'batch.deleteRecord')}</span>
          <DsButton variant="ghost" size="sm" disabled={saving} onClick={() => setConfirmation(null)}>
            {t('common:cancel')}
          </DsButton>
          <DsButton variant={confirmation.finishRevision != null ? 'default' : 'danger'} size="sm" disabled={saving} onClick={() => void confirm(record, submitted)}>
            {t(confirmation.finishRevision != null ? 'batch.confirmSubmit' : 'common:delete')}
          </DsButton>
        </div>
      )}
    </RecordRow>
  );
  return (
    <section ref={sectionRef} className="space-y-1.5 border-b border-border/35 pb-3">
      {error && (
        <div className="flex items-center gap-2 text-sm text-destructive" role="alert">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            aria-label={t('common:actions.retry')}
            onClick={() => setRevision((r) => r + 1)}
          >
            <ArrowClockwise size={16} />
          </DsButton>
        </div>
      )}
      {!!drafts.length && (
        <div className="space-y-1">
          <h3 className="px-1 text-xs font-medium text-muted-foreground">{t('batch.continue')}</h3>
          {drafts.map((d) => row(d, false))}
        </div>
      )}
      {!!attempts.length && (
        <div className="space-y-1">
          <DsButton
            variant="ghost"
            size="sm"
            aria-expanded={historyOpen}
            onClick={() => { setConfirmation(null); setHistoryOpen((v) => !v); }}
            className="!h-7 !px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <ListChecks size={14} />
            {t('batch.history')} ({attempts.length})
          </DsButton>
          {historyOpen && attempts.every(a => a.elapsed_seconds != null) && (
            <p className="px-2 text-xs text-muted-foreground">
              {t('batch.recordedTime', { time: formatTime(attempts.reduce((sum, a) => sum + (a.elapsed_seconds ?? 0), 0)) })}
            </p>
          )}
          {historyOpen && attempts.map((a) => row(a, true))}
        </div>
      )}
    </section>
  );
}
