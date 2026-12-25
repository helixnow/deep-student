import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GearSix, LinkSimple } from '@phosphor-icons/react';
import { DsDialog } from '@/components/ui/DsDialog';
import { DsButton } from '@/components/ui/DsButton';
import { Checkbox } from '@/components/ui/shad/Checkbox';
import { Input } from '@/components/ui/shad/Input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import type { DstuNode } from '@/dstu/types';
import { NotesAPI, type NoteHistoryRevision, type NoteHistorySummary } from '@/utils/notesApi';
import type { NoteHistoryCurrent, NoteHistoryRetention, NoteHistorySelection } from '@/utils/notesApi';
import { diffLines } from 'diff';
import { noteHostCoordinator } from './noteHostCoordinator';
import { isInternalSystemNoteTag } from './noteInputLimits';
import './styles/notes-form-controls.css';

export interface NoteHistoryPanelProps {
  noteId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 通知宿主刷新列表；不要未经草稿处理直接切换当前编辑器。 */
  onRestoredCopy?: (node: DstuNode) => void;
  /** Host must settle editor drafts before a restore may write.
   * Return false to cancel; rejection is shown without writing anything. */
  beforeOverwrite?: () => Promise<boolean>;
  /** Hold all editor instances through draft settlement, commit and refresh. */
  withOverwrite?: <T>(operation: () => Promise<T>) => Promise<T>;
  onRestoredCurrent?: (node: DstuNode) => void | Promise<void>;
}

const sources: Record<string, string> = {
  created: 'history.sources.created', baseline: 'history.sources.baseline', edit: 'history.sources.edit',
  metadata: 'history.sources.metadata', before_restore: 'history.sources.before_restore',
  restore_current: 'history.sources.restore_current',
  restore_copy: 'history.sources.restore_copy', trash_restore: 'history.sources.trash_restore',
};

function message(error: unknown): string {
  return getErrorMessage(error);
}

/** Independent modal: timeline -> immutable preview & diff -> restore as copy or overwrite. */
export function NoteHistoryPanel({ noteId, open, onOpenChange, ...host }: NoteHistoryPanelProps) {
  const { t } = useTranslation('notes');
  // Keyed content cancels stale note/open-session results, including close/reopen.
  return (
    <DsDialog open={open} onOpenChange={onOpenChange} aria-label={t('history.title')} maxWidth="max-w-5xl" className="h-[min(86dvh,780px)]">
      {open && <HistoryContent key={noteId} noteId={noteId} {...host} />}
    </DsDialog>
  );
}

function HistoryContent({ noteId, onRestoredCopy, beforeOverwrite, withOverwrite, onRestoredCurrent }: Pick<NoteHistoryPanelProps, 'noteId' | 'onRestoredCopy' | 'beforeOverwrite' | 'withOverwrite' | 'onRestoredCurrent'>) {
  const { t, i18n } = useTranslation('notes');
  const retainedOnlyId = useId();
  const selectLinesId = useId();

  const [items, setItems] = useState<NoteHistorySummary[]>([]);
  const [pageError, setPageError] = useState<string | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [selected, setSelected] = useState<NoteHistoryRevision | null>(null);
  const [loading, setLoading] = useState(true);
  const [reading, setReading] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<'copy' | 'current' | null>(null);
  const restoring = restoreTarget !== null;
  const [savingRetention, setSavingRetention] = useState(false);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [confirmRelease, setConfirmRelease] = useState(false);
  const [retentionNotice, setRetentionNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<DstuNode | null>(null);
  const [current, setCurrent] = useState<NoteHistoryCurrent | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const [selection, setSelection] = useState<NoteHistorySelection | undefined>();
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [policy, setPolicy] = useState<NoteHistoryRetention | null>(null);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [refsOpen, setRefsOpen] = useState(false);
  const [restoredCurrent, setRestoredCurrent] = useState(false);
  const active = useRef(true);
  const request = useRef(0);
  const mutationLock = useRef(false);
  const listEpoch = useRef(0);
  const [listAttempt, setListAttempt] = useState(0);
  const overwriteTrigger = useRef<HTMLButtonElement>(null);
  const releaseTrigger = useRef<HTMLButtonElement>(null);
  const cancelAction = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (confirmOverwrite || confirmRelease) cancelAction.current?.focus();
  }, [confirmOverwrite, confirmRelease]);

  useEffect(() => {
    active.current = true;
    listEpoch.current++;
    let cancelled = false;
    setLoading(true); setItems([]); setCursor(null); setPageError(null); setSelected(null);
    setReading(false); setError(null); setConfirmRelease(false); setRetentionNotice(null);
    setRestoredCurrent(false); setCreated(null);
    setConfirmOverwrite(false); setCurrent(null); setShowDiff(false); setSelection(undefined);
    NotesAPI.historyList(noteId, null, 30, pinnedOnly).then(page => {
      if (cancelled) return;
      setItems(page.items); setCursor(page.next_cursor); setPageError(null);
    }).catch(e => { if (!cancelled) setError(message(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; active.current = false; request.current++; };
  }, [noteId, pinnedOnly, listAttempt]);

  async function loadMore() {
    if (loading || cursor === null || mutationLock.current) return;
    const epoch = listEpoch.current;
    const refresh = pageError !== null;
    setLoading(true);
    try {
      // Keep the last readable page and its preview until refresh succeeds.
      const page = await NotesAPI.historyList(noteId, refresh ? null : cursor, 30, pinnedOnly);
      if (!active.current || epoch !== listEpoch.current) return;
      setItems(previous => refresh ? page.items : [...previous, ...page.items]);
      setCursor(page.next_cursor);
      setPageError(null);
    } catch (e) { if (active.current && epoch === listEpoch.current) setPageError(message(e)); }
    finally { if (active.current && epoch === listEpoch.current) setLoading(false); }
  }

  async function preview(versionId: string) {
    if (mutationLock.current) return;
    const ticket = ++request.current;
    setReading(true); setSelected(null); setError(null); setCreated(null);
    setConfirmRelease(false); setRetentionNotice(null);
    setConfirmOverwrite(false); setCurrent(null); setShowDiff(false); setSelection(undefined); setRestoredCurrent(false);
    try {
      const revision = await NotesAPI.historyGet(noteId, versionId);
      if (!active.current || ticket !== request.current) return;
      setSelected(revision);
      setItems(previous => previous.map(item => item.version_id === versionId ? { ...item, pinned: revision.pinned } : item));
    } catch (e) { if (active.current && ticket === request.current) setError(message(e)); }
    finally { if (active.current && ticket === request.current) setReading(false); }
  }

  async function setRetention(pinned: boolean) {
    if (!selected || mutationLock.current) return;
    mutationLock.current = true; setSavingRetention(true); setError(null); setRetentionNotice(null);
    try {
      const updated = await NotesAPI.historySetPinned(noteId, selected.version_id, pinned);
      if (!active.current) return;
      setSelected(previous => previous ? { ...previous, ...updated } : null);
      setItems(previous => {
        const rows = previous.map(item => item.version_id === updated.version_id ? updated : item);
        if (pinnedOnly && pinned && !rows.some(item => item.version_id === updated.version_id)) rows.push(updated);
        return rows.filter(item => !pinnedOnly || item.pinned);
      });
      setConfirmRelease(false);
      setRetentionNotice(pinned ? 'history.retention_saved' : 'history.retention_released');
      try {
        const page = await NotesAPI.historyList(noteId, null, 30, pinnedOnly);
        if (active.current) { setItems(page.items); setCursor(page.next_cursor); setPageError(null); }
      } catch { if (active.current) setError(t('history.retention_refresh_failed')); }
    } catch (e) { if (active.current) setError(message(e)); }
    finally { mutationLock.current = false; if (active.current) setSavingRetention(false); }
  }

  async function restoreCopy() {
    if (!selected || mutationLock.current) return;
    mutationLock.current = true; setRestoreTarget('copy'); setError(null); setRetentionNotice(null);
    try {
      const node = await NotesAPI.historyRestoreCopy(noteId, selected.version_id, selection);
      if (!active.current) return;
      setCreated(node);
      setSelected(previous => previous ? { ...previous, pinned: true } : null);
      onRestoredCopy?.(node);
      try {
        const page = await NotesAPI.historyList(noteId, null, 30, pinnedOnly);
        if (active.current) { setItems(page.items); setCursor(page.next_cursor); setPageError(null); }
      } catch { if (active.current) setError(t('history.refresh_failed')); }
    } catch (e) { if (active.current) setError(message(e)); }
    finally { mutationLock.current = false; if (active.current) setRestoreTarget(null); }
  }

  const selectionSource = selection ? selected?.content_md : undefined;
  const selectedLines = useMemo(() => selectionSource?.split('\n'), [selectionSource]);
  const selectedText = useMemo(() => {
    if (!selection || !selectedLines) return selected?.content_md ?? '';
    const text = selectedLines.slice(selection.start_line - 1, selection.end_line).join('\n');
    return selection.end_line < selectedLines.length ? text.replace(/\r$/, '') : text;
  }, [selection, selectedLines, selected]);
  const differences = useMemo(() => {
    if (!showDiff || !current) return [];
    // Entirely different imports can take quadratic time to compare. Fall
    // back to showing both complete bodies when a line diff is too costly.
    return diffLines(current.content_md, selectedText, { timeout: 100 }) ?? [
      { value: current.content_md, removed: true, added: false },
      { value: selectedText, removed: false, added: true },
    ];
  }, [showDiff, current, selectedText]);
  const supported = selected?.format_version === 1 && (
    (selected.content_format === 'markdown-legacy' && ['markdown-v1', 'markdown-v1+ds-columns-v1'].includes(selected.serializer_version)) ||
    (selected.content_format === 'markdown-blocks' && ['blocks-v1', 'blocks-v1+ds-columns-v1'].includes(selected.serializer_version)));
  const canSelectLines = selected?.content_format === 'markdown-legacy' && selected.serializer_version === 'markdown-v1' && supported;
  const busy = loading || reading || restoring || savingRetention || policyBusy;

  async function compareCurrent(overwrite = false) {
    if (!selected || mutationLock.current) return;
    const ticket = ++request.current;
    setReading(true); setError(null); setConfirmOverwrite(false);
    try {
      const stored = await NotesAPI.historyCurrent(noteId);
      if (!active.current || ticket !== request.current) return;
      setCurrent(stored); setShowDiff(true); setConfirmOverwrite(overwrite);
    } catch (e) { if (active.current && ticket === request.current) setError(message(e)); }
    finally { if (active.current && ticket === request.current) setReading(false); }
  }

  async function overwriteCurrent() {
    if (!selected || !current || !beforeOverwrite || !supported || mutationLock.current) return;
    mutationLock.current = true; setRestoreTarget('current'); setError(null); setRetentionNotice(null);
    try {
      const overwrite = async () => {
        if (!await beforeOverwrite() || !active.current) return;
        const node = await NotesAPI.historyRestoreCurrent(noteId, selected.version_id, current.updated_at, selection, noteHostCoordinator.getLeaseAuth(noteId));
        if (active.current) {
          setConfirmOverwrite(false); setRestoredCurrent(true); setCurrent(null); setShowDiff(false);
          setSelected(previous => previous ? { ...previous, pinned: true } : null);
        }
        await onRestoredCurrent?.(node);
        if (!active.current) return;
        const page = await NotesAPI.historyList(noteId, null, 30, pinnedOnly);
        if (active.current) { setItems(page.items); setCursor(page.next_cursor); setPageError(null); }
      };
      if (withOverwrite) await withOverwrite(overwrite);
      else await overwrite();
    } catch (e) { if (active.current) { setError(message(e)); setConfirmOverwrite(false); setCurrent(null); } }
    finally { mutationLock.current = false; if (active.current) setRestoreTarget(null); }
  }

  async function retentionPolicy(save: boolean) {
    if (mutationLock.current || (save && !policy)) return;
    mutationLock.current = true; setPolicyBusy(true); setError(null);
    try {
      const next = save ? await NotesAPI.historySetRetention(policy!) : await NotesAPI.historyGetRetention();
      if (active.current) { setPolicy(next); if (save) setRetentionNotice('history.policy_saved'); }
    } catch (e) { if (active.current) setError(message(e)); }
    finally { mutationLock.current = false; if (active.current) setPolicyBusy(false); }
  }

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-col overflow-y-auto overscroll-contain [overflow-wrap:anywhere] [&_button:not([role=checkbox])]:max-w-full [&_button]:whitespace-normal [&_button:not([role=checkbox])]:!h-auto [&_button:not([role=checkbox])]:min-h-8" aria-label={t('history.title')}>
      {/* 紧凑单行顶栏：标题 + 只看已保留筛选 + 保留策略齿轮 Popover */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/60 px-5 py-3 pr-14">
        <div className="min-w-0">
          <h2 className="text-base font-semibold leading-tight text-foreground">{t('history.title')}</h2>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {t('history.description_full', '查看完整历史与差异。默认恢复为新副本；覆盖当前笔记前会保留现有版本。预览不会自动长期保留。')}
          </p>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-3 text-xs">
          <label htmlFor={retainedOnlyId} className="inline-flex min-w-0 cursor-pointer items-center gap-2 select-none text-foreground/85">
            <Checkbox
              id={retainedOnlyId}
              checked={pinnedOnly}
              disabled={loading || restoring || savingRetention}
              onCheckedChange={(checked) => setPinnedOnly(checked === true)}
            />
            <span>{t('history.retained_only')}</span>
          </label>

          <Popover
            open={policyOpen}
            onOpenChange={(nextOpen) => {
              setPolicyOpen(nextOpen);
              if (nextOpen) {
                void retentionPolicy(false);
              }
            }}
          >
            <PopoverTrigger asChild>
              <DsButton
                variant="ghost"
                size="sm"
                disabled={busy}
                className="gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => {
                  if (!policy) void retentionPolicy(false);
                }}
              >
                <GearSix size={14} aria-hidden="true" />
                <span>{t('history.configure_retention', '配置历史保留')}</span>
              </DsButton>
            </PopoverTrigger>
            <PopoverContent align="end" sideOffset={6} className="max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-2rem)] space-y-3 overflow-y-auto p-3.5 text-xs">
              <div className="space-y-1">
                <p className="font-medium text-foreground">{t('history.retention_rules')}</p>
                <p className="leading-relaxed text-muted-foreground">{t('history.retention_help')}</p>
              </div>
              {policy && (
                <div className="space-y-2.5 border-t border-border/50 pt-2.5">
                  <label className="notes-field">
                    <span>{t('history.bucket_seconds', '合并间隔（秒，0 为不合并）')}</span>
                    <Input
                      aria-label={t('history.bucket_seconds', '合并间隔（秒，0 为不合并）')}
                      type="number"
                      min={0}
                      max={86400}
                      step={1}
                      disabled={busy}
                      value={policy.edit_bucket_seconds}
                      onChange={e => setPolicy({ ...policy, edit_bucket_seconds: Number(e.target.value) })}
                      className="notes-input tabular-nums"
                    />
                  </label>
                  <label className="notes-field">
                    <span>{t('history.max_versions', '普通编辑版本上限（0 为不限）')}</span>
                    <Input
                      aria-label={t('history.max_versions', '普通编辑版本上限（0 为不限）')}
                      type="number"
                      min={0}
                      max={100000}
                      step={1}
                      disabled={busy}
                      value={policy.max_edit_versions ?? 0}
                      onChange={e => setPolicy({ ...policy, max_edit_versions: Number(e.target.value) || null })}
                      className="notes-input tabular-nums"
                    />
                  </label>
                  <p className="leading-relaxed text-muted-foreground">
                    {t('history.policy_help', '固定版本与格式迁移基线不受此限制；修改规则不立即清理历史。')}
                  </p>
                  <div className="flex justify-end">
                    <DsButton
                      size="sm"
                      className="text-xs"
                      disabled={busy || !Number.isInteger(policy.edit_bucket_seconds) || policy.edit_bucket_seconds < 0 || policy.edit_bucket_seconds > 86400 || (policy.max_edit_versions !== null && (!Number.isInteger(policy.max_edit_versions) || policy.max_edit_versions < 1 || policy.max_edit_versions > 100000))}
                      onClick={() => void retentionPolicy(true)}
                    >
                      {t('history.save_policy', '保存保留规则')}
                    </DsButton>
                  </div>
                </div>
              )}
            </PopoverContent>
          </Popover>
        </div>
      </header>

      {(error || created || retentionNotice || restoredCurrent) && (
        <div className="space-y-1 border-b border-border/50 bg-muted/20 px-5 py-2 text-xs">
          {error && <p role="alert" className="text-destructive">{error}</p>}
          {created && <p role="status" className="text-foreground">{t('history.copy_created', { name: created.name })}</p>}
          {retentionNotice && <p role="status" className="text-foreground">{t(retentionNotice, retentionNotice === 'history.policy_saved' ? '保留规则已保存' : retentionNotice)}</p>}
          {restoredCurrent && <p role="status" className="text-foreground">{t('history.current_restored', '已恢复当前笔记，覆盖前版本已保留。')}</p>}
        </div>
      )}

      <div className="grid min-h-64 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_minmax(0,2fr)] overflow-hidden sm:min-h-48 sm:grid-cols-[232px_minmax(0,1fr)] sm:grid-rows-[minmax(0,1fr)]">
        {/* 左侧紧凑时间轴（去字节数噪音） */}
        <nav aria-label={t('history.timeline')} className="min-h-0 overflow-y-auto border-b border-border/50 p-2.5 sm:border-r sm:border-b-0">
          {!loading && error && items.length === 0 && (
            <DsButton size="sm" variant="outline" onClick={() => setListAttempt(value => value + 1)}>
              {t('common:actions.retry', '重试')}
            </DsButton>
          )}
          {!loading && !error && items.length === 0 && (
            <p className="p-2 text-xs text-muted-foreground">
              {t(pinnedOnly ? (cursor === null ? 'history.no_retained' : 'history.more_retained') : 'history.empty')}
            </p>
          )}
          <ul className="space-y-1">
            {items.map(item => (
              <li key={item.version_id}>
                <DsButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={restoring || savingRetention}
                  onClick={() => void preview(item.version_id)}
                  aria-pressed={selected?.version_id === item.version_id}
                  className="!h-auto w-full flex-col items-start justify-start gap-0.5 whitespace-normal rounded-md !border-0 p-2.5 text-left text-xs font-normal hover:bg-muted/70 aria-pressed:bg-muted aria-pressed:font-medium disabled:opacity-50"
                >
                  <time dateTime={item.created_at} className="tabular-nums text-foreground/90">
                    {new Date(item.created_at).toLocaleString(i18n.resolvedLanguage ?? i18n.language)}
                  </time>
                  <span className="block w-full truncate text-foreground">{item.title}</span>
                  <span className="text-2xs text-muted-foreground">
                    {sources[item.source] ? t(sources[item.source]) : item.source}
                    {item.pinned ? ` · ${t('history.pinned')}` : ''}
                  </span>
                </DsButton>
              </li>
            ))}
          </ul>
          {loading && <p role="status" className="p-2.5 text-xs text-muted-foreground">{t('history.loading')}</p>}
          {pageError && <p role="alert" className="p-2 text-xs text-destructive">{pageError}</p>}
          {cursor !== null && (
            <DsButton
              variant="ghost"
              size="sm"
              className="mt-1 w-full text-xs"
              disabled={loading || restoring || savingRetention}
              onClick={() => void loadMore()}
            >
              {pageError !== null ? t('history.refresh_first_page', '从第一页刷新') : t('history.load_more')}
            </DsButton>
          )}
        </nav>

        {/* 右侧渲染/差异双切预览区 */}
        <div className="min-h-0 min-w-0 space-y-3 overflow-y-auto p-4">
          {reading ? (
            <p role="status" className="text-sm text-muted-foreground">{t('history.loading_version')}</p>
          ) : selected ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 pb-2.5">
                <div className="min-w-0">
                  <h3 className="text-base font-semibold text-foreground">{selected.title}</h3>
                  {(() => {
                    const visibleTags = selected.tags.filter((tag) => !isInternalSystemNoteTag(tag));
                    return visibleTags.length > 0 ? (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {t('history.tags', { tags: visibleTags.join(t('history.tag_separator')) })}
                      </p>
                    ) : null;
                  })()}
                </div>

                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <div className="inline-flex min-w-0 flex-wrap items-center rounded-md border border-border/60 bg-muted/30 p-0.5">
                    <DsButton
                      variant="ghost"
                      size="sm"
                      aria-pressed={!showDiff}
                      onClick={() => setShowDiff(false)}
                      className={cn(
                        'px-2.5 text-xs',
                        !showDiff && 'bg-background font-medium text-foreground shadow-sm hover:bg-background',
                      )}
                    >
                      {t('history.preview_tab', '正文预览')}
                    </DsButton>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      aria-pressed={showDiff}
                      disabled={busy}
                      onClick={() => void compareCurrent()}
                      className={cn(
                        'px-2.5 text-xs',
                        showDiff && 'bg-background font-medium text-foreground shadow-sm hover:bg-background',
                      )}
                    >
                      {t('history.compare_current', '与当前笔记比较')}
                    </DsButton>
                  </div>

                  {selected.asset_refs.length > 0 && (
                    <Popover open={refsOpen} onOpenChange={setRefsOpen}>
                      <PopoverTrigger asChild>
                        <DsButton variant="ghost" size="sm" className="gap-1 px-2 text-xs text-muted-foreground">
                          <LinkSimple size={13} aria-hidden="true" />
                          <span>{t('history.references', { count: selected.asset_refs.length })}</span>
                        </DsButton>
                      </PopoverTrigger>
                      <PopoverContent align="end" sideOffset={4} className="w-72 space-y-1.5 p-3 text-xs">
                        <p className="text-muted-foreground">{t('history.references_hint')}</p>
                        <ul className="max-h-40 space-y-1 overflow-y-auto">
                          {selected.asset_refs.map(ref => (
                            <li key={`${ref.kind}:${ref.value}`} className="break-words rounded bg-muted/50 px-2 py-1 font-mono text-2xs">
                              {ref.value}
                            </li>
                          ))}
                        </ul>
                      </PopoverContent>
                    </Popover>
                  )}
                </div>
              </div>

              {selected.props && Object.keys(selected.props).length > 0 && (
                <dl className="flex flex-wrap gap-x-4 gap-y-1 rounded-md bg-muted/25 px-3 py-2 text-xs">
                  {Object.entries(selected.props).map(([key, value]) => (
                    <div key={key} className="flex items-baseline gap-1.5">
                      <dt className="text-muted-foreground">{t('history.property_label', { key })}</dt>
                      <dd className="font-medium text-foreground">{String(value)}</dd>
                    </div>
                  ))}
                </dl>
              )}

              <article
                aria-label={t('history.preview_label')}
                className={cn(
                  'whitespace-pre-wrap break-words rounded-lg border border-[var(--notes-hairline,hsl(var(--border)))] bg-card px-4 py-3.5 font-sans text-sm leading-relaxed text-foreground',
                  showDiff && current && 'hidden',
                )}
              >
                {selected.content_md || t('history.empty_content')}
              </article>

              {showDiff && current && (
                <div
                  role="region"
                  aria-label={t('history.diff_preview', '恢复差异预览')}
                  className="whitespace-pre-wrap break-words rounded-lg border border-[var(--notes-hairline,hsl(var(--border)))] bg-card p-3 font-mono text-xs leading-5"
                >
                  {differences.map((part, index) => (
                    <span
                      key={index}
                      className={cn(
                        'block px-1.5',
                        part.added && 'bg-[hsl(var(--success)/0.14)] text-foreground',
                        part.removed && 'bg-[hsl(var(--destructive)/0.12)] text-muted-foreground line-through',
                      )}
                    >
                      {part.added ? '+ ' : part.removed ? '- ' : '  '}
                      {part.value}
                    </span>
                  ))}
                </div>
              )}

              {!supported && (
                <p role="alert" className="text-xs text-destructive">
                  {t('history.unsupported_format', '此版本格式暂不支持恢复，请使用兼容版本。')}
                </p>
              )}

              {canSelectLines && (
                <div className="space-y-2 rounded-lg border border-[var(--notes-hairline,hsl(var(--border)))] bg-muted/15 p-3 text-xs">
                  <label htmlFor={selectLinesId} className="inline-flex cursor-pointer items-center gap-2 select-none font-medium text-foreground">
                    <Checkbox
                      id={selectLinesId}
                      checked={!!selection}
                      disabled={busy}
                      onCheckedChange={(checked) => {
                        setSelection(checked === true ? { start_line: 1, end_line: selected.content_md.split('\n').length } : undefined);
                        setConfirmOverwrite(false);
                        setCreated(null);
                      }}
                    />
                    <span>{t('history.select_lines', '只恢复选定行')}</span>
                  </label>
                  {selection && (
                    <div className="space-y-2 pt-1">
                      <p className="text-muted-foreground">
                        {t('history.selection_help', '请选择完整段落、列表或代码块；不能截断文档结构。')}
                      </p>
                      <div className="grid grid-cols-2 gap-3 sm:max-w-xs">
                        <label className="notes-field">
                          <span>{t('history.start_line', '起始行')}</span>
                          <Input
                            aria-label={t('history.start_line', '起始行')}
                            type="number"
                            min={1}
                            max={selection.end_line}
                            value={selection.start_line}
                            disabled={busy}
                            onChange={e => {
                              setSelection({
                                ...selection,
                                start_line: Math.max(1, Math.min(selection.end_line, Math.trunc(Number(e.target.value)))),
                              });
                              setConfirmOverwrite(false);
                              setCreated(null);
                            }}
                            className="notes-input tabular-nums"
                          />
                        </label>
                        <label className="notes-field">
                          <span>{t('history.end_line', '结束行')}</span>
                          <Input
                            aria-label={t('history.end_line', '结束行')}
                            type="number"
                            min={selection.start_line}
                            max={selectedLines?.length}
                            value={selection.end_line}
                            disabled={busy}
                            onChange={e => {
                              setSelection({
                                ...selection,
                                end_line: Math.max(selection.start_line, Math.min(selectedLines!.length, Math.trunc(Number(e.target.value)))),
                              });
                              setConfirmOverwrite(false);
                              setCreated(null);
                            }}
                            className="notes-input tabular-nums"
                          />
                        </label>
                      </div>
                      <div
                        aria-label={t('history.selection_preview', '选段恢复预览')}
                        className="w-full whitespace-pre-wrap break-words rounded-md border border-[var(--notes-hairline,hsl(var(--border)))] bg-background px-3 py-2 text-xs leading-relaxed"
                      >
                        {selectedText}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              {t('history.select_version')}
            </div>
          )}
        </div>
      </div>

      {confirmOverwrite && current && (
        <div role="group" aria-label={t('history.overwrite_title', '确认覆盖当前笔记')} className="space-y-2 border-t border-border/60 bg-muted/25 px-5 py-3 text-xs">
          <p className="font-medium"><bdi>{current.title}</bdi> → <bdi>{selected?.title}</bdi></p>
          <p className="text-foreground/90">
            {t('history.overwrite_warning', '将用上方预览内容覆盖整篇当前笔记（选段模式也替换整篇）。确认后先处理编辑草稿，并保留覆盖前的完整版本；当前内容若已变化则停止恢复。')}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <DsButton ref={cancelAction} variant="ghost" size="sm" disabled={busy} onClick={() => { setConfirmOverwrite(false); overwriteTrigger.current?.focus(); }}>
              {t('history.cancel_overwrite', '取消覆盖')}
            </DsButton>
            <DsButton size="sm" disabled={busy || !supported} aria-busy={restoreTarget === 'current'} onClick={() => void overwriteCurrent()}>
              {t('history.confirm_overwrite', '保留当前版本并覆盖')}
            </DsButton>
          </div>
        </div>
      )}

      {confirmRelease && selected && (
        <div role="group" aria-label={t('history.release_title')} className="space-y-2 border-t border-border/60 bg-muted/25 px-5 py-3 text-xs">
          <p className="text-foreground/90">{t('history.release_warning', { title: selected.title })}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <DsButton ref={cancelAction} variant="ghost" size="sm" disabled={savingRetention} onClick={() => { setConfirmRelease(false); releaseTrigger.current?.focus(); }}>
              {t('history.cancel_release')}
            </DsButton>
            <DsButton size="sm" disabled={savingRetention} onClick={() => void setRetention(false)}>
              {t('history.confirm_release')}
            </DsButton>
          </div>
        </div>
      )}

      <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/60 px-5 py-3">
        <DsButton
          ref={releaseTrigger}
          variant="ghost"
          size="sm"
          disabled={!selected || busy || confirmOverwrite}
          onClick={() => selected?.pinned ? setConfirmRelease(true) : void setRetention(true)}
        >
          {savingRetention ? t('history.saving_retention') : t(selected?.pinned ? 'history.release_retention' : 'history.keep_version')}
        </DsButton>
        <DsButton
          ref={overwriteTrigger}
          variant="ghost"
          size="sm"
          disabled={!selected || !supported || busy || confirmRelease || !beforeOverwrite || !onRestoredCurrent}
          onClick={() => void compareCurrent(true)}
          title={!beforeOverwrite ? t('history.host_required', '需要编辑器先处理未保存草稿') : undefined}
        >
          {t('history.overwrite_current', '覆盖当前笔记…')}
        </DsButton>
        <DsButton
          size="sm"
          disabled={!selected || !supported || busy || confirmRelease || confirmOverwrite || !!created}
          onClick={() => void restoreCopy()}
        >
          {restoreTarget === 'copy' ? t('history.restoring') : t('history.restore_copy')}
        </DsButton>
      </footer>
    </section>
  );
}

export default NoteHistoryPanel;
