import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowClockwise,
  CheckCircle,
  CircleNotch,
  Clock,
  Database,
  Export,
  FolderOpen,
  HardDrive,
  ShieldCheck,
  Warning,
} from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';

import { DsButton } from '@/components/ui/DsButton';
import { GroupTitle } from '@/components/settings/settingsTabPrimitives';
import { useComponentReasonText } from '@/components/system-status/useComponentReasonText';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/shad/Tabs';
import { cn } from '@/lib/utils';
import { formatBytes } from '@/types/dataGovernance';
import { getMaintenanceStatus } from '@/api/dataGovernance';
import { getErrorMessage } from '@/utils/errorUtils';
import { isMobilePlatform } from '@/utils/platform';
import type { StartupComponentIssue } from '@/stores/systemStatusStore';
import {
  exportStartupRecoveryIncident,
  exportStartupRecoveryReport,
  getStartupRecoveryStatus,
  listStartupRecoveryIncidents,
  openStartupRecoveryIncidentFolder,
  resolveStartupRecovery,
  retryRecoveryStartup,
  retryStartupRecoveryPreflight,
  restartAfterRecovery,
  type RecoveryCandidateId,
  type RecoveryCandidateSummary,
  type ResolveStartupRecoveryResponse,
  type StartupRecoveryStatus,
} from './dataRecoveryApi';

interface RecoveryCenterProps {
  mode?: 'startup' | 'settings';
  initialStatus?: StartupRecoveryStatus | null;
  debugPreview?: boolean;
  onDebugExit?: () => void;
}

function candidateTitle(id: RecoveryCandidateId, t: ReturnType<typeof useTranslation>['t']) {
  if (id === 'legacy') return t('data:recovery.candidate_legacy');
  if (id === 'slotA') return t('data:recovery.candidate_slot_a');
  return t('data:recovery.candidate_slot_b');
}

function formatDate(value: string | null, locale?: string) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale);
}

interface WorkspaceRecoveryFile {
  workspaceId: string;
  name: string | null;
  path: string;
  size: number;
  mtime: number;
  source: 'snapshot' | 'late_commit' | 'original';
  main: 'missing' | 'present' | 'unknown';
}

function recoveryFile(line: string): WorkspaceRecoveryFile | null {
  try {
    const file = JSON.parse(line);
    if (typeof file?.workspaceId === 'string' && typeof file.path === 'string'
      && (file.name === null || typeof file.name === 'string')
      && Number.isFinite(file.size) && Number.isFinite(file.mtime) && Math.abs(file.mtime) <= 8.64e15
      && ['snapshot', 'late_commit', 'original'].includes(file.source)
      && ['missing', 'present', 'unknown'].includes(file.main)) return file;
  } catch {
    // Earlier hosts return plain paths. Keep these visible without guessing the source.
  }
  return null;
}

function WorkspaceRecoveryNotice({ issue }: { issue: StartupComponentIssue }) {
  const { t, i18n } = useTranslation('data');
  const copies = issue.component === 'workspace_conflicts';
  return (
    <section className="space-y-2 rounded-[var(--radius-shell-panel)] border border-warning/30 bg-warning/5 p-5">
      <h3 className="font-semibold text-foreground">
        {copies ? t('recovery.workspace_conflicts') : t('recovery.workspace_recovery')}
      </h3>
      <p className="text-sm leading-6 text-muted-foreground">
        {!issue.reason ? t('recovery.workspace_scan_failed')
          : copies ? t('recovery.workspace_copy_hint') : t('recovery.workspace_group_hint')}
      </p>
      <ul className="max-h-80 space-y-3 overflow-auto text-sm">
        {issue.reason?.split('\n').map(line => {
          const file = recoveryFile(line);
          if (!file) return <li key={line} className="select-text break-all">{line}</li>;
          return (
            <li key={file.path} className="space-y-1">
              <strong>{file.name || file.workspaceId}</strong>
              <div>
                {t(`recovery.workspace_${file.source}`)} · {new Date(file.mtime).toISOString()}
                {' · '}{t('recovery.workspace_bytes', { size: file.size.toLocaleString(i18n.language) })}
              </div>
              <code className="block select-text break-all text-xs">{file.path}</code>
              <p>{t(`recovery.workspace_main_${file.main}`)}</p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

const CandidateCard: React.FC<{
  candidate: RecoveryCandidateSummary;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}> = ({ candidate, selected, disabled, onSelect }) => {
  const { t, i18n } = useTranslation(['data']);
  const unavailable = !candidate.selectable;

  return (
    <button
      type="button"
      disabled={disabled || unavailable}
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        'group min-w-0 rounded-[var(--radius-shell-panel)] border p-4 text-left ui-state-colors',
        'bg-[color:var(--surface-panel)] shadow-[var(--shadow-shell-soft)]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--input-shell-focus)]',
        selected
          ? 'border-[color:var(--accent-primary)] bg-[color:var(--surface-panel-strong)]'
          : 'border-[color:var(--shell-workspace-border)] hover:border-[color:var(--button-utility-border)] hover:bg-[color:var(--surface-panel-strong)]',
        unavailable && 'cursor-not-allowed opacity-50',
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className={cn(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-shell-control)]',
            selected ? 'bg-primary/12 text-primary' : 'bg-muted text-muted-foreground',
          )}>
            <Database size={18} weight={selected ? 'fill' : 'regular'} />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
              {candidateTitle(candidate.id, t)}
            </div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {candidate.has_database
                ? t('data:recovery.database_count', { count: candidate.database_files.length })
                : t('data:recovery.no_database')}
            </div>
          </div>
        </div>
        {candidate.recommended && candidate.selectable && (
          <span className="shrink-0 rounded-full bg-primary/10 px-2 py-1 text-2xs font-medium text-primary">
            {t('data:recovery.recommended')}
          </span>
        )}
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3 border-t border-border/60 pt-3 text-xs">
        <div>
          <div className="text-muted-foreground">{t('data:recovery.size')}</div>
          <div className="mt-1 font-medium text-foreground">{formatBytes(candidate.size_bytes)}</div>
        </div>
        <div>
          <div className="text-muted-foreground">{t('data:recovery.last_modified')}</div>
          <div className="mt-1 font-medium text-foreground [overflow-wrap:anywhere]">
            {formatDate(candidate.latest_modified_at, i18n.language)}
          </div>
        </div>
      </div>

      {unavailable && (
        <p className="mt-3 text-xs leading-5 text-warning">
          {t('data:recovery.candidate_no_core_database')}
        </p>
      )}

      {candidate.recommended && candidate.selectable && (
        <p className="mt-3 text-xs leading-5 text-muted-foreground">
          {t('data:recovery.recommended_reason')}
        </p>
      )}
    </button>
  );
};

export const RecoveryCenter: React.FC<RecoveryCenterProps> = ({
  mode = 'settings',
  initialStatus = null,
  debugPreview = false,
  onDebugExit,
}) => {
  const { t } = useTranslation(['data', 'common']);
  const reasonText = useComponentReasonText();
  // 移动端没有可打开的文件管理器入口（后端也会拒绝），只保留导出 ZIP 取数据。
  const canOpenIncidentFolder = !isMobilePlatform();
  const [status, setStatus] = useState<StartupRecoveryStatus | null>(initialStatus);
  const [loading, setLoading] = useState(initialStatus == null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<RecoveryCandidateId | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [result, setResult] = useState<ResolveStartupRecoveryResponse | null>(null);
  const [componentIssues, setComponentIssues] = useState<StartupComponentIssue[]>([]);
  const [history, setHistory] = useState<StartupRecoveryStatus['incident'][]>([]);
  const [retryingPreflight, setRetryingPreflight] = useState(false);
  const [recoveryAction, setRecoveryAction] = useState<string | null>(null);
  const [recoveryActionError, setRecoveryActionError] = useState<string | null>(null);
  const refreshId = useRef(0);
  const needsRestart = Boolean(result) || (mode === 'startup' && status?.recovery_required === false);

  const refresh = useCallback(async (previousIncidentId?: string) => {
    const id = ++refreshId.current;
    setLoading(true);
    setLoadError(null);
    try {
      const [next, maintenance, incidents] = await Promise.all([
        getStartupRecoveryStatus(),
        mode === 'settings' ? getMaintenanceStatus().catch(() => null) : Promise.resolve(null),
        mode === 'settings' ? listStartupRecoveryIncidents().catch(() => []) : Promise.resolve([]),
      ]);
      if (refreshId.current !== id) return;
      setStatus(next);
      setHistory(incidents);
      setComponentIssues(
        maintenance?.component_issues
        ?? maintenance?.component_health?.components?.filter((entry) => entry.status !== 'healthy')
        ?? [],
      );
      const incident = next.incident;
      const recommended = incident?.candidates.find(
        (candidate) => candidate.recommended && candidate.selectable,
      );
      setSelected((current) =>
        incident?.id === previousIncidentId &&
        incident?.candidates.some((candidate) => candidate.id === current && candidate.selectable)
          ? current
          : recommended?.id ?? null,
      );
    } catch (error) {
      if (refreshId.current === id) setLoadError(getErrorMessage(error));
    } finally {
      if (refreshId.current === id) setLoading(false);
    }
  }, [mode]);

  useRefreshOnReturn(
    () => refresh(status?.incident?.id),
    !debugPreview && !needsRestart && !loading && !confirming && !resolving && !retryingPreflight && !recoveryAction,
  );

  useEffect(() => {
    if (initialStatus) {
      const recommended = initialStatus.incident?.candidates.find(
        (candidate) => candidate.recommended && candidate.selectable,
      );
      setSelected(recommended?.id ?? null);
      return;
    }
    void refresh();
  }, [initialStatus, refresh]);

  const selectedCandidate = useMemo(
    () => status?.incident?.candidates.find((candidate) => candidate.id === selected && candidate.selectable) ?? null,
    [selected, status],
  );

  const handleResolve = useCallback(async () => {
    if (!selected || !selectedCandidate || resolving || retryingPreflight || result) return;
    setResolving(true);
    setResolveError(null);
    try {
      const next = debugPreview
        ? {
            resolved: true,
            restart_required: true,
            selected_candidate: selected,
            incident_id: status?.incident?.id ?? 'debug-preview',
          }
        : await resolveStartupRecovery(selected);
      if (!next.resolved || next.incident_id !== status?.incident?.id || next.selected_candidate !== selected) {
        setLoadError('');
        setConfirming(false);
        return;
      }
      setResult(next);
      setConfirming(false);
      if (debugPreview) return;
      try {
        localStorage.setItem('deep-student.pending-recovery-receipt', '1');
      } catch {
        // Navigation receipt is best-effort; the durable incident remains on disk.
      }
    } catch (error) {
      setResolveError(getErrorMessage(error));
      setConfirming(false);
      // Selection may already have been journaled before the failure.
      await refresh(status?.incident?.id);
    } finally {
      setResolving(false);
    }
  }, [debugPreview, refresh, resolving, result, retryingPreflight, selected, selectedCandidate, status?.incident?.id]);

  const handleRetryPreflight = useCallback(async () => {
    if (retryingPreflight || resolving) return;
    setRetryingPreflight(true);
    setRecoveryActionError(null);
    try {
      if (debugPreview) {
        setStatus({ recovery_required: false, incident: null });
        return;
      }
      if (status?.incident?.retry_requires_restart) {
        await retryRecoveryStartup();
        return;
      }
      const next = await retryStartupRecoveryPreflight();
      setStatus(next);
      setResolveError(null);
      setConfirming(false);
      const recommended = next.incident?.candidates.find(
        (candidate) => candidate.recommended && candidate.selectable,
      );
      setSelected(recommended?.id ?? null);
    } catch (error) {
      setRecoveryActionError(getErrorMessage(error));
    } finally {
      setRetryingPreflight(false);
    }
  }, [debugPreview, resolving, retryingPreflight, status?.incident?.retry_requires_restart]);

  const runRecoveryAction = useCallback(async (key: string, action: () => Promise<unknown>) => {
    if (recoveryAction) return;
    setRecoveryAction(key);
    setRecoveryActionError(null);
    try {
      await action();
    } catch (error) {
      setRecoveryActionError(getErrorMessage(error));
    } finally {
      setRecoveryAction(null);
    }
  }, [recoveryAction]);

  if (loading) {
    return (
      <div role="status" aria-busy="true" className="flex min-h-[280px] items-center justify-center text-sm text-muted-foreground">
        <CircleNotch className="mr-2 animate-spin" size={18} />
        {t('data:recovery.scanning')}
      </div>
    );
  }

  if (loadError !== null || (status?.recovery_required && !status.incident)) {
    return (
      <div role="alert" className="rounded-[var(--radius-shell-panel)] border border-destructive/30 bg-destructive/5 p-5">
        <div className="flex items-center gap-2 font-medium text-destructive">
          <Warning size={18} />
          {t('data:recovery.scan_failed')}
        </div>
        {loadError && (
          <p className="mt-2 break-words text-sm text-muted-foreground">{loadError}</p>
        )}
        <DsButton className="mt-4" variant="secondary" size="sm" onClick={() => void refresh(status?.incident?.id)}>
          <ArrowClockwise size={15} className="mr-1.5" />
          {t('common:actions.retry')}
        </DsButton>
      </div>
    );
  }

  const renderIncidentActions = (incidentId: string) => (
    <>
      {canOpenIncidentFolder && (
        <DsButton
          size="sm"
          variant="ghost"
          className="max-w-full !whitespace-normal"
          disabled={Boolean(recoveryAction) || resolving || retryingPreflight}
          onClick={() => void runRecoveryAction(
            `open-${incidentId}`,
            () => openStartupRecoveryIncidentFolder(incidentId),
          )}
        >
          <FolderOpen size={14} className="mr-1.5" />
          {t('data:recovery.open_incident_folder')}
        </DsButton>
      )}
      <DsButton
        size="sm"
        variant="secondary"
        className="max-w-full !whitespace-normal"
        disabled={Boolean(recoveryAction) || resolving || retryingPreflight}
        onClick={() => void runRecoveryAction(
          `export-${incidentId}`,
          () => exportStartupRecoveryIncident(incidentId),
        )}
      >
        <Export size={14} className="mr-1.5" />
        {t('data:recovery.export_incident')}
      </DsButton>
    </>
  );

  if (needsRestart) {
    const restarting = recoveryAction === 'restart';
    return (
      <div className="rounded-[var(--radius-shell-panel)] border border-success/30 bg-success/5 p-5">
        <div className="flex items-start gap-3">
          <CheckCircle className="mt-0.5 shrink-0 text-success" size={21} weight="fill" />
          <div className="min-w-0 flex-1">
            <div role="status">
              <h2 className="font-semibold text-foreground">
                {t(result ? 'data:recovery.resolved_title' : 'data:recovery.retry_startup')}
              </h2>
              {result && (
                <p className="mt-1 text-sm font-medium">
                  {t('data:recovery.selected_timeline', { name: candidateTitle(result.selected_candidate, t) })}
                </p>
              )}
              <p className="mt-1 text-sm leading-6 text-muted-foreground">
                {t(result ? 'data:recovery.resolved_description' : 'common:maintenance.recovery_required')}
              </p>
            </div>
            <DsButton
              autoFocus
              className="mt-4"
              disabled={restarting}
              onClick={() => {
                if (debugPreview) onDebugExit?.();
                else void runRecoveryAction('restart', result ? restartAfterRecovery : retryRecoveryStartup);
              }}
            >
              <ArrowClockwise size={16} className={cn('mr-1.5', restarting && 'animate-spin')} />
              {debugPreview ? t('data:recovery.debug_exit_preview')
                : t(restarting ? 'data:recovery.retrying_startup' : 'data:recovery.restart_now')}
            </DsButton>
            {recoveryActionError && (
              <p role="alert" className="mt-2 break-words text-sm text-destructive">
                {t('common:maintenance.restart_failed')} {recoveryActionError}
              </p>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (!status?.recovery_required || !status.incident) {
    const isWorkspaceIssue = (issue: StartupComponentIssue) =>
      issue.component === 'workspace_conflicts' || issue.component === 'workspace_recovery';
    const databaseIssues = componentIssues.filter(issue => !isWorkspaceIssue(issue));
    const workspaceNotices = componentIssues.filter(isWorkspaceIssue).map(issue => (
      <WorkspaceRecoveryNotice key={issue.component} issue={issue} />
    ));
    if (databaseIssues.length > 0) {
      return (
        <div className="space-y-4">
          <div className="rounded-[var(--radius-shell-panel)] border border-warning/30 bg-warning/5 p-5">
            <div className="flex items-start gap-3">
              <Warning className="mt-0.5 shrink-0 text-warning" size={20} />
              <div>
                <h3 className="font-semibold text-foreground">
                  {t('data:recovery.component_recovery_title')}
                </h3>
                <p className="mt-1 text-sm leading-6 text-muted-foreground">
                  {t('data:recovery.partial_component_description')}
                </p>
              </div>
            </div>
          </div>
          <div className="space-y-2">
            {databaseIssues.map((issue) => (
              <div
                key={issue.component}
                className="rounded-[var(--radius-shell-panel)] border border-[color:var(--shell-workspace-border)] bg-[color:var(--surface-panel)] p-4"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">{issue.component}</span>
                  <span className="rounded-full bg-warning/10 px-2 py-0.5 text-2xs font-medium text-warning">
                    {issue.status}
                  </span>
                </div>
                <p className="mt-1 break-words text-sm leading-6 text-muted-foreground">
                  {reasonText(issue.reason) ?? t('data:recovery.component_unknown_reason')}
                </p>
              </div>
            ))}
          </div>
          {workspaceNotices}
        </div>
      );
    }

    return (
      <div className="space-y-5">
        {workspaceNotices.length > 0 ? workspaceNotices : (
          <div className="rounded-[var(--radius-shell-panel)] border border-success/25 bg-success/5 p-6">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-success/10 text-success">
                <ShieldCheck size={21} weight="fill" />
              </div>
              <div>
                <h3 className="text-base font-semibold text-foreground">
                  {t('data:recovery.healthy_title')}
                </h3>
                <p className="mt-1 text-sm leading-6 text-muted-foreground">
                  {t('data:recovery.healthy_description')}
                </p>
              </div>
            </div>
          </div>
        )}

        {history.length > 0 && (
          <section className="min-w-0">
            <GroupTitle
              title={t('data:recovery.history_title')}
              description={t('data:recovery.history_description')}
            />
            <div className="space-y-2 rounded-2xl bg-muted p-4">
              {history.map((item) => item && (
                <div
                  key={item.id}
                  className="flex flex-col gap-3 rounded-[var(--radius-shell-panel)] border border-[color:var(--shell-workspace-border)] bg-[color:var(--surface-panel)] p-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">
                        {item.selected_candidate
                          ? candidateTitle(item.selected_candidate, t)
                          : t('data:recovery.history_unresolved')}
                      </span>
                      <span className={cn(
                        'rounded-full px-2 py-0.5 text-2xs font-medium',
                        item.status === 'resolved'
                          ? 'bg-success/10 text-success'
                          : 'bg-warning/10 text-warning',
                      )}>
                        {item.status === 'resolved'
                          ? t('data:recovery.history_resolved')
                          : t('data:recovery.awaiting_selection')}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {formatDate(item.resolved_at || item.created_at)}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {renderIncidentActions(item.id)}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
        {recoveryActionError && (
          <p role="alert" className="break-words text-sm text-destructive">{recoveryActionError}</p>
        )}
      </div>
    );
  }

  const incident = status.incident;
  // A journaled selection can only be resumed by preflight. Choosing again would
  // send a conflicting request while the previous files may still be in transit.
  const canChoose = !incident.selected_candidate && !incident.retry_requires_restart && incident.candidates.length > 0;
  const actionError = recoveryActionError && (
    <p role="alert" className="break-words text-sm text-destructive">{recoveryActionError}</p>
  );
  const preflight = (!canChoose || incident.recovery_error) && (
    <div className="rounded-[var(--radius-shell-panel)] border border-destructive/30 bg-destructive/5 p-5">
      <div className="flex items-start gap-3">
        <Warning className="mt-0.5 shrink-0 text-destructive" size={20} />
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold text-foreground">
            {t('data:recovery.preflight_failed_title')}
          </h2>
          <p className="mt-1 text-sm leading-6 text-muted-foreground">
            {t('data:recovery.preflight_failed_description')}
          </p>
          {incident.selected_candidate && (
            <p className="mt-2 text-sm font-medium">
              {t('data:recovery.selected_timeline', { name: candidateTitle(incident.selected_candidate, t) })}
            </p>
          )}
          {incident.recovery_error && (
            <p role="alert" className="mt-2 rounded-[var(--radius-shell-control)] bg-background/60 px-3 py-2 font-mono text-xs text-destructive [overflow-wrap:anywhere]">
              {incident.recovery_error}
            </p>
          )}
          <div className="mt-4 flex flex-wrap gap-2">
            <DsButton
              className="max-w-full !whitespace-normal"
              variant="secondary"
              disabled={retryingPreflight || resolving || Boolean(recoveryAction)}
              onClick={() => void handleRetryPreflight()}
            >
              <ArrowClockwise size={15} className={cn('mr-1.5', retryingPreflight && 'animate-spin')} />
              {incident.retry_requires_restart ? t('data:recovery.retry_startup') : t('data:recovery.retry_preflight')}
            </DsButton>
            {!debugPreview && !canChoose && incident.selected_candidate && renderIncidentActions(incident.id)}
            {!debugPreview && (
              <DsButton
                className="max-w-full !whitespace-normal"
                variant="ghost"
                disabled={retryingPreflight || resolving || Boolean(recoveryAction)}
                onClick={() => void runRecoveryAction('report', exportStartupRecoveryReport)}
              >
                <Export size={15} className="mr-1.5" />
                {t('data:recovery.export_diagnostic')}
              </DsButton>
            )}
          </div>
        </div>
      </div>
    </div>
  );
  if (!canChoose) return <div className="space-y-5">{preflight}{actionError}</div>;

  return (
    <div className="space-y-5">
      {mode === 'startup' && (
        <div className="mb-7 max-w-3xl">
          <p className="text-xs font-medium uppercase tracking-[0.16em] text-primary">
            {t('data:recovery.eyebrow')}
          </p>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
            {t('data:recovery.startup_title')}
          </h1>
          <p className="mt-3 text-sm leading-6 text-muted-foreground sm:text-base">
            {t('data:recovery.startup_description')}
          </p>
        </div>
      )}
      {preflight}
      <div className="rounded-[var(--radius-shell-panel)] border border-warning/30 bg-warning/5 p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-warning/12 text-warning">
            <ShieldCheck size={21} weight="fill" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">
                {t('data:recovery.protected_title')}
              </h2>
              <span className="rounded-full border border-warning/25 bg-background/50 px-2 py-0.5 text-2xs text-warning">
                {t('data:recovery.awaiting_selection')}
              </span>
            </div>
            <p className="mt-1 text-sm leading-6 text-muted-foreground">
              {t('data:recovery.protected_description', {
                count: incident.quarantined_entry_count,
              })}
            </p>
          </div>
        </div>
      </div>

      <Tabs defaultValue="choose">
        <TabsList aria-orientation="horizontal" aria-label={t('data:recovery.shell_title')}>
          <TabsTrigger value="choose">{t('data:recovery.tab_choose')}</TabsTrigger>
          <TabsTrigger value="safety">{t('data:recovery.tab_safety')}</TabsTrigger>
        </TabsList>

        <TabsContent value="choose" className="space-y-5">
          <GroupTitle
            title={t('data:recovery.choose_title')}
            description={t('data:recovery.choose_description')}
          />

          <div className="grid gap-3 lg:grid-cols-3">
            {incident.candidates.map((candidate) => (
              <CandidateCard
                key={candidate.id}
                candidate={candidate}
                disabled={resolving || retryingPreflight}
                selected={candidate.id === selected}
                onSelect={() => {
                  setSelected(candidate.id);
                  setConfirming(false);
                  setResolveError(null);
                }}
              />
            ))}
          </div>

          {selectedCandidate && (
            <div className="rounded-[var(--radius-shell-panel)] border border-[color:var(--shell-workspace-border)] bg-[color:var(--surface-panel)] p-4">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">
                    {t('data:recovery.selected_timeline', {
                      name: candidateTitle(selectedCandidate.id, t),
                    })}
                  </div>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    {t('data:recovery.selection_preserves_others')}
                  </p>
                </div>
                {!confirming && (
                  <DsButton disabled={retryingPreflight} className="max-w-full !whitespace-normal" onClick={() => setConfirming(true)}>
                    {t('data:recovery.continue')}
                  </DsButton>
                )}
              </div>

              {confirming && (
                <div className="mt-4 border-t border-border/60 pt-4">
                  <div className="flex items-start gap-2 text-sm text-foreground">
                    <Warning className="mt-0.5 shrink-0 text-warning" size={16} />
                    <span>
                      {t('data:recovery.confirm_inline', {
                        name: candidateTitle(selectedCandidate.id, t),
                      })}
                    </span>
                  </div>
                  <div className="mt-4 flex flex-wrap gap-2">
                    <DsButton
                      className="max-w-full !whitespace-normal"
                      disabled={resolving || retryingPreflight}
                      onClick={() => void handleResolve()}
                    >
                      {resolving && <CircleNotch size={16} className="mr-1.5 animate-spin" />}
                      {t('data:recovery.confirm_activate')}
                    </DsButton>
                    <DsButton
                      autoFocus
                      variant="ghost"
                      className="max-w-full !whitespace-normal"
                      disabled={resolving}
                      onClick={() => setConfirming(false)}
                    >
                      {t('common:actions.cancel')}
                    </DsButton>
                  </div>
                </div>
              )}

              {resolveError && (
                <p role="alert" className="mt-3 break-words text-sm text-destructive">{resolveError}</p>
              )}
            </div>
          )}
        </TabsContent>

        <TabsContent value="safety">
          <div className="grid gap-3 md:grid-cols-3">
            {[
              [ShieldCheck, 'data:recovery.safety_isolated_title', 'data:recovery.safety_isolated_desc'],
              [HardDrive, 'data:recovery.safety_preserved_title', 'data:recovery.safety_preserved_desc'],
              [Clock, 'data:recovery.safety_reversible_title', 'data:recovery.safety_reversible_desc'],
            ].map(([Icon, titleKey, descriptionKey]) => {
              const SafetyIcon = Icon as typeof ShieldCheck;
              return (
                <div
                  key={String(titleKey)}
                  className="rounded-[var(--radius-shell-panel)] border border-[color:var(--shell-workspace-border)] bg-[color:var(--surface-panel)] p-4"
                >
                  <SafetyIcon size={19} className="text-primary" />
                  <h3 className="mt-3 text-sm font-semibold text-foreground">
                    {t(String(titleKey))}
                  </h3>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    {t(String(descriptionKey))}
                  </p>
                </div>
              );
            })}
          </div>
          <p className="mt-4 text-xs leading-5 text-muted-foreground">
            {mode === 'startup'
              ? t('data:recovery.startup_safety_note')
              : t('data:recovery.settings_safety_note')}
          </p>
          {!debugPreview && <div className="mt-4 flex flex-wrap gap-2">
            {renderIncidentActions(incident.id)}
            <DsButton
              size="sm"
              variant="secondary"
              className="max-w-full !whitespace-normal"
              disabled={Boolean(recoveryAction) || resolving || retryingPreflight}
              onClick={() => void runRecoveryAction('report', exportStartupRecoveryReport)}
            >
              <Export size={14} className="mr-1.5" />
              {t('data:recovery.export_diagnostic')}
            </DsButton>
          </div>}
        </TabsContent>
      </Tabs>
      {actionError}
    </div>
  );
};

export default RecoveryCenter;
