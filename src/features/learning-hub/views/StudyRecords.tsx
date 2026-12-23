import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowSquareOut, LockSimple, Notebook, SpinnerGap, WarningCircle } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { DsButton } from '@/components/ui/DsButton';
import { addTypedEventListener } from '@/events';
import { STUDY_SPACE_CHANGED_EVENT } from '@/shared/study-space/types';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { manageStudyRecords, openStudySource, type StudyChange, type StudyPage, type StudyRecord } from '@/api/memoryApi';

const current = () => sessionManager.getCurrentSessionId();
const subscribe = (onChange: () => void) => sessionManager.subscribe(onChange);

function compact(value: string) {
  return value.length > 15 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value;
}

function sourceRows(sources: StudyRecord['sources'], label: (key: string) => string) {
  const rows = sources.map(source => {
    const type = label(source.sourceType || source.kind);
    const primary = source.title || type;
    const shortId = source.id.length > 15 ? compact(source.id) : '…' + source.id.slice(1).slice(-6);
    return { source, type, primary, shortId };
  });
  const named = rows.map(({ source, type, primary, shortId }) => {
    const peers = rows.filter(row => row.primary === primary);
    if (source.title && peers.length === 1) return { source, type, name: primary };
    // Multiple verified excerpts may share a document ID.
    const useLocation = peers.some(row => row.source !== source && row.shortId === shortId);
    const name = [
      primary, shortId,
      useLocation && source.page != null && `${label('page')} ${source.page}`,
      useLocation && source.offset != null && `${label('byte')} ${source.offset}`,
    ].filter(Boolean).join(' ');
    return { source, type, name, shortId };
  });
  // Compare the final names too. A literal title can equal another row's generated name.
  return named.map((row, index) => {
    const ambiguous = named.some((other, i) => i !== index &&
      (row.name === other.name || row.name === `${other.name} #${i + 1}`));
    const ordinal = ambiguous ? '#' + (index + 1) : undefined;
    return { ...row, ordinal, name: ordinal ? row.name + ' ' + ordinal : row.name };
  });
}

function RestrictedRecordId({ id, items }: { id: string; items: StudyPage['items'] }) {
  const shortId = compact(id);
  const ambiguous = items.some(other =>
    other.content === null && other.id !== id && compact(other.id) === shortId
  );
  const displayId = ambiguous ? id : shortId;
  return (
    <code className="min-w-0 break-all" title={displayId === id ? undefined : id}>
      {displayId}
    </code>
  );
}

export function StudyRecords() {
  const session = useSyncExternalStore(subscribe, current, () => null);
  return session ? <RecordsForSession key={session} session={session} /> : null;
}

function RecordsForSession({ session }: { session: string }) {
  const { t } = useTranslation();
  const label = (key: string) => t('learningHub:memory.study.' + key);
  const [page, setPage] = useState<StudyPage | null>(null);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [showBusy, setShowBusy] = useState(false);
  const [error, setError] = useState<'loadError' | 'error' | null>(null);
  const [edit, setEdit] = useState<{ id: string; text: string; remove: boolean } | null>(null);
  const sequence = useRef(0);
  const navigation = useRef<AbortController | null>(null);
  const panel = useRef<HTMLDetailsElement>(null);
  const [opening, setOpening] = useState<{ id: string; index: number } | null>(null);
  const [feedback, setFeedback] = useState<'sourceChanged' | {
    id: string; index: number; message: 'openError' | 'openedOnly';
  } | null>(null);

  function cancelNavigation() {
    navigation.current?.abort();
    navigation.current = null;
    setOpening(null);
  }

  useEffect(() => {
    const off = addTypedEventListener(STUDY_SPACE_CHANGED_EVENT, () => {
      if (!panel.current?.open) return;
      setPage(null);
      setEdit(null);
      void load(0);
    });
    return () => {
      off();
      sequence.current++;
      navigation.current?.abort();
    };
  }, [session]);

  useEffect(() => {
    if (!busy) {
      setShowBusy(false);
      return;
    }
    const timer = window.setTimeout(() => setShowBusy(true), 300);
    return () => window.clearTimeout(timer);
  }, [busy]);

  async function load(next = offset, change: StudyChange = { action: 'list' }) {
    cancelNavigation();
    setFeedback(null);
    const seq = ++sequence.current;
    setBusy(true);
    try {
      const result = await manageStudyRecords(session, next, change);
      if (seq !== sequence.current || current() !== session) return;
      setPage(result);
      setOffset(next);
      setEdit(null);
      setError(null);
    } catch {
      if (seq !== sequence.current || current() !== session) return;
      setPage(null);
      setEdit(null);
      // Retry reads the requested page, never replays a rejected mutation.
      if (change.action === 'list') setOffset(next);
      setError(change.action === 'list' ? 'loadError' : 'error');
    } finally {
      if (seq === sequence.current) setBusy(false);
    }
  }

  async function openSource(item: StudyRecord, index: number) {
    if (busy || current() !== session || (opening?.id === item.id && opening.index === index)) return;
    navigation.current?.abort();
    const controller = new AbortController();
    navigation.current = controller;
    const { signal } = controller;
    const isCurrent = () => !signal.aborted && current() === session && panel.current?.open;
    const row = { id: item.id, index };
    setOpening(row);
    setFeedback(null);
    try {
      const result = await openStudySource(session, item.id, item.revision, index);
      if (!isCurrent()) return;
      if (result.ok === false) {
        if (result.reason === 'unavailable') {
          setFeedback({ ...row, message: 'openError' });
        } else {
          // Clear revoked content immediately, even if the next page read fails.
          setPage(null);
          setEdit(null);
          void load();
          setFeedback('sourceChanged');
        }
        return;
      }
      const reveal = await getAppKernel().anchors.reveal(result.target, {
        splitIfClosed: true, pulse: true, signal,
      });
      if (!isCurrent()) return;
      if (reveal.ok && reveal.outcome === 'opened-via-host') setFeedback({ ...row, message: 'openedOnly' });
      else if (!reveal.ok || !['revealed-in-open-pane', 'opened-and-revealed'].includes(reveal.outcome)) {
        setFeedback({ ...row, message: 'openError' });
      }
    } catch {
      if (isCurrent()) setFeedback({ ...row, message: 'openError' });
    } finally {
      if (navigation.current === controller) {
        navigation.current = null;
        setOpening(null);
      }
    }
  }

  return (
    <details
      ref={panel}
      className="min-w-0 text-xs [overflow-wrap:anywhere] [@media(pointer:coarse)]:[&_button]:min-w-11 [@media(pointer:coarse)]:[&_summary]:min-w-11 [@media(pointer:coarse)]:[&_summary]:min-h-11"
      onToggle={e => {
        if (e.target !== e.currentTarget) return;
        if (e.currentTarget.open) {
          void load(0);
        } else {
          sequence.current++;
          cancelNavigation();
          setFeedback(null);
          setPage(null);
          setOffset(0);
          setEdit(null);
          setBusy(false);
          setError(null);
        }
      }}
    >
      <summary className="cursor-pointer py-1 font-medium">
        {label('title')}
      </summary>
      <div className="flex items-center gap-2 text-muted-foreground">
        <span className="min-w-0 flex-1">{page?.scope || label('scope')}</span>
        <div className="size-4 shrink-0">
          {busy && showBusy && (
            <span role="status" title={label('busy')}>
              <SpinnerGap size={16} className="motion-safe:animate-spin" aria-hidden="true" />
              <span className="sr-only">{label('busy')}</span>
            </span>
          )}
        </div>
        <DsButton variant="ghost" size="sm" disabled={busy} onClick={() => void load()}>
          {label('refresh')}
        </DsButton>
      </div>
      {feedback === 'sourceChanged' && (
        <p role="status" className="py-2 text-muted-foreground">{label(feedback)}</p>
      )}
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 py-3">
          <WarningCircle size={20} weight="duotone" className="text-destructive" aria-hidden="true" />
          <p className="min-w-0 flex-1">{label(error)}</p>
          <DsButton size="sm" disabled={busy} onClick={() => void load()}>{label('retry')}</DsButton>
        </div>
      )}
      {page?.items.length === 0 && (
        <div aria-live="polite" className="flex items-start gap-2 py-4 text-muted-foreground">
          <Notebook size={20} weight="duotone" className="shrink-0" aria-hidden="true" />
          <div>
            <p className="font-medium text-foreground">{label('empty')}</p>
            <p className="mt-1">{label('emptyHint')}</p>
          </div>
        </div>
      )}
      <div aria-busy={busy} className="min-w-0 divide-y divide-border/60">
        {page?.items.map(item => (
          <section className="min-w-0 space-y-2 py-4" key={item.id}>
            {item.content === null ? (
              <div className="flex items-start gap-2 rounded-md bg-muted p-3">
                <LockSimple size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                <div>
                  <p className="font-medium">{label('review')}</p>
                  <p className="mt-1 text-muted-foreground">{label('reviewHint')}</p>
                </div>
              </div>
            ) : (
              <p className="min-w-0 whitespace-pre-wrap break-words text-base leading-6 text-foreground">
                {item.content}
              </p>
            )}
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 tabular-nums text-muted-foreground">
              <span>{label(item.kind)}</span>
              <span>v{item.revision}</span>
              {item.content === null ? (
                <RestrictedRecordId id={item.id} items={page.items} />
              ) : (
                <span>{t('learningHub:memory.study.sourceCount', { count: item.sources.length })}</span>
              )}
            </div>
            {item.content !== null && (
              <details className="min-w-0 text-muted-foreground">
                <summary className="w-fit max-w-full cursor-pointer py-1 [@media(hover:hover)]:hover:text-foreground">
                  {label('why')}
                </summary>
                <ul className="divide-y divide-border/60">
                  {sourceRows(item.sources, label).map(({ source: s, type, name, shortId, ordinal }, i) => {
                    const checking = opening?.id === item.id && opening.index === i;
                    const showKind = s.sourceType && (s.kind === 'event' || s.kind === 'claim');
                    const action = label(checking ? 'opening' : 'openSource');
                    return (
                      <li key={i} className="min-w-0 py-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="min-w-0 flex-1 basis-40">
                            {s.title && <p dir="auto" className="text-sm font-medium text-foreground">{s.title}</p>}
                            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                              <span>{showKind ? label(s.kind) + ' · ' : ''}{type}</span>
                              {shortId && <code className="min-w-0 break-all">{shortId}</code>}
                              {s.page != null && (
                                <span className="whitespace-nowrap tabular-nums">{label('page')} {s.page}</span>
                              )}
                              {s.offset != null && (
                                <span className="whitespace-nowrap tabular-nums">{label('byte')} {s.offset}</span>
                              )}
                              {ordinal && <span className="tabular-nums">{ordinal}</span>}
                            </div>
                          </div>
                          {s.canOpen && (
                            <DsButton variant="outline" size="sm" disabled={busy} aria-disabled={checking}
                              aria-busy={checking}
                              aria-label={[action, name].join(' ')}
                              onClick={() => void openSource(item, i)}>
                              {checking
                                ? <SpinnerGap size={16} className="motion-safe:animate-spin" aria-hidden="true" />
                                : <ArrowSquareOut size={16} aria-hidden="true" />}
                              <span aria-live="polite" className="grid">
                                {checking && (
                                  <span aria-hidden="true" className="invisible col-start-1 row-start-1">
                                    {label('openSource')}
                                  </span>
                                )}
                                <span className="col-start-1 row-start-1">{action}</span>
                              </span>
                            </DsButton>
                          )}
                        </div>
                        {feedback && feedback !== 'sourceChanged' && feedback.id === item.id && feedback.index === i && (
                          <p role="status" className="mt-1">{label(feedback.message)}</p>
                        )}
                        <details>
                          <summary className="w-fit cursor-pointer py-1">
                            {label('sourceId')}
                          </summary>
                          <code className="break-all">{s.id}</code>
                        </details>
                      </li>
                    );
                  })}
                </ul>
                <details>
                  <summary className="w-fit cursor-pointer py-1">
                    {label('recordId')}
                  </summary>
                  <code className="break-all">{item.id}</code>
                </details>
              </details>
            )}
            {edit?.id === item.id ? (
              <>
                {edit.remove ? (
                  <div>
                    <p>{label('recordId')} <code className="break-all">{item.id}</code></p>
                    <p>{label('confirm')}</p>
                  </div>
                ) : (
                  <textarea
                    aria-label={label('edit')}
                    className="min-h-20 w-full rounded border bg-background p-2 text-base"
                    maxLength={2400}
                    disabled={busy}
                    value={edit.text}
                    onChange={e => setEdit({ ...edit, text: e.target.value })}
                  />
                )}
                <div className="flex flex-wrap justify-end gap-2">
                  <DsButton variant="ghost" size="sm" disabled={busy} onClick={() => setEdit(null)}>
                    {label('cancel')}
                  </DsButton>
                  <DsButton
                    size="sm"
                    variant={edit.remove ? 'danger' : 'default'}
                    aria-label={edit.remove ? `${label('withdraw')} ${item.id}` : undefined}
                    disabled={busy || (!edit.remove && !edit.text.trim())}
                    onClick={() => void load(0, edit.remove
                      ? { action: 'withdraw', id: item.id, revision: item.revision }
                      : { action: 'edit', id: item.id, revision: item.revision, content: edit.text })}
                  >
                    {label(edit.remove ? 'withdraw' : 'save')}
                  </DsButton>
                </div>
              </>
            ) : (
              <div className="flex flex-wrap justify-end gap-2">
                {item.content !== null && (
                  <DsButton variant="ghost" size="sm" disabled={busy}
                    onClick={() => setEdit({ id: item.id, text: item.content ?? '', remove: false })}>
                    {label('edit')}
                  </DsButton>
                )}
                <DsButton variant="ghost" size="sm" disabled={busy}
                  aria-label={`${label('startWithdraw')} ${item.id}`}
                  onClick={() => setEdit({ id: item.id, text: '', remove: true })}>
                  {label('startWithdraw')}
                </DsButton>
              </div>
            )}
          </section>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        {offset > 0 && (
          <DsButton variant="ghost" size="sm" disabled={busy} onClick={() => void load(offset - 8)}>
            {label('prev')}
          </DsButton>
        )}
        {page?.more && (
          <DsButton variant="ghost" size="sm" disabled={busy} onClick={() => void load(offset + 8)}>
            {label('next')}
          </DsButton>
        )}
      </div>
    </details>
  );
}
