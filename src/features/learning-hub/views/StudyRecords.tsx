import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { LockSimple, Notebook, SpinnerGap, WarningCircle } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { DsButton } from '@/components/ui/DsButton';
import { manageStudyRecords, type StudyChange, type StudyPage } from '@/api/memoryApi';

const current = () => sessionManager.getCurrentSessionId();
const subscribe = (onChange: () => void) => sessionManager.subscribe(onChange);

function RestrictedRecordId({ id, items }: { id: string; items: StudyPage['items'] }) {
  const compact = (value: string) =>
    value.length > 15 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value;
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

  useEffect(() => () => { sequence.current++; }, []);
  useEffect(() => {
    if (!busy) {
      setShowBusy(false);
      return;
    }
    const timer = window.setTimeout(() => setShowBusy(true), 300);
    return () => window.clearTimeout(timer);
  }, [busy]);

  async function load(next = offset, change: StudyChange = { action: 'list' }) {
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

  return (
    <details
      className="min-w-0 text-xs [overflow-wrap:anywhere] [@media(pointer:coarse)]:[&_button]:min-w-11"
      onToggle={e => {
        if (e.target !== e.currentTarget) return;
        if (e.currentTarget.open) {
          void load(0);
        } else {
          sequence.current++;
          setPage(null);
          setOffset(0);
          setEdit(null);
          setBusy(false);
          setError(null);
        }
      }}
    >
      <summary className="cursor-pointer py-1 font-medium [@media(pointer:coarse)]:min-h-11">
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
                <summary className="w-fit max-w-full cursor-pointer py-1 hover:text-foreground [@media(pointer:coarse)]:min-h-11">
                  {label('why')}
                </summary>
                <p>{label('recordId')} <code className="break-all">{item.id}</code></p>
                <ul className="space-y-2">
                  {item.sources.map((s, i) => (
                    <li key={i} className="min-w-0">
                      <div className="flex flex-wrap gap-x-3">
                        <span>{label(s.kind)}</span>
                        {s.page !== null && s.page !== undefined && (
                          <span className="whitespace-nowrap tabular-nums">{label('page')} {s.page}</span>
                        )}
                        {s.offset !== null && s.offset !== undefined && (
                          <span className="whitespace-nowrap tabular-nums">{label('byte')} {s.offset}</span>
                        )}
                      </div>
                      <code className="break-all">{s.id}</code>
                    </li>
                  ))}
                </ul>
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
