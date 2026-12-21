import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { DsButton } from '@/components/ui/DsButton';
import { manageStudyRecords, type StudyChange, type StudyPage, type StudyRecord } from '@/api/memoryApi';

const current = () => sessionManager.getCurrentSessionId();
const subscribe = (onChange: () => void) => sessionManager.subscribe(onChange);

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
  const [error, setError] = useState(false);
  const [edit, setEdit] = useState<{ item: StudyRecord; text: string; remove: boolean } | null>(null);
  const sequence = useRef(0);
  useEffect(() => () => { sequence.current++; }, []);
  async function load(next = offset, change: StudyChange = { action: 'list' }) {
    const seq = ++sequence.current;
    setError(false);
    setBusy(true);
    try {
      const result = await manageStudyRecords(session, next, change);
      if (seq !== sequence.current || current() !== session) return;
      setPage(result);
      setOffset(next);
      setEdit(null);
    } catch {
      if (seq !== sequence.current) return;
      setPage(null);
      setEdit(null);
      setError(true);
    } finally {
      if (seq === sequence.current) setBusy(false);
    }
  }
  return (
    <details className="text-xs" onToggle={e => {
      if (e.currentTarget.open) void load(0);
      else { sequence.current++; setPage(null); setEdit(null); setBusy(false); setError(false); }
    }}>
      <summary className="cursor-pointer py-1 font-medium">{label('title')}</summary>
      <div className="flex items-center justify-between gap-2 text-muted-foreground">
        <span>{page?.scope || label('scope')}</span>
        <DsButton variant="ghost" size="sm" disabled={busy} onClick={() => void load()}>{label('refresh')}</DsButton>
      </div>
      {error && <p role="alert">{label('error')}</p>}
      {busy && <p role="status">{label('busy')}</p>}
      {page?.items.length === 0 && <p>{label('empty')}</p>}
      {page?.items.map(item => (
        <section className="border-t border-border/60 py-2 space-y-1.5" key={item.id}>
          <div className="text-muted-foreground">{label(item.kind)} · v{item.revision} · {item.id.slice(-6)}</div>
          <p className="whitespace-pre-wrap break-words">{item.content ?? label('review')}</p>
          {item.sources.length > 0 && (
            <details>
              <summary className="cursor-pointer text-muted-foreground">{label('why')}</summary>
              <ul>{item.sources.map((s, i) => (
                <li className="break-all" key={i}>{label(s.kind)} · {s.id}
                  {s.page !== null && ' · '+label('page')+' '+s.page}
                  {!!s.offset && ' · '+label('byte')+' '+s.offset}
                </li>
              ))}</ul>
            </details>
          )}
          {edit?.item.id === item.id ? (
            <>
              {edit.remove ? <p>{label('confirm')}</p> :
                <textarea aria-label={label('edit')} className="min-h-20 w-full rounded border bg-background p-2"
                  maxLength={2400} value={edit.text} onChange={e => setEdit({ ...edit, text: e.target.value })} />}
              <DsButton size="sm" disabled={busy || (!edit.remove && !edit.text.trim())}
                onClick={() => void load(0, edit.remove
                  ? { action: 'withdraw', id: item.id, revision: item.revision }
                  : { action: 'edit', id: item.id, revision: item.revision, content: edit.text })}>
                {label(edit.remove ? 'withdraw' : 'save')}
              </DsButton>
              <DsButton variant="ghost" size="sm" disabled={busy} onClick={() => setEdit(null)}>{label('cancel')}</DsButton>
            </>
          ) : (
            <>
              {item.content !== null && <DsButton variant="ghost" size="sm" disabled={busy}
                onClick={() => setEdit({ item, text: item.content ?? '', remove: false })}>{label('edit')}</DsButton>}
              <DsButton variant="ghost" size="sm" disabled={busy}
                onClick={() => setEdit({ item, text: '', remove: true })}>{label('withdraw')}</DsButton>
            </>
          )}
        </section>
      ))}
      {offset > 0 && <DsButton variant="ghost" size="sm" disabled={busy} onClick={() => void load(offset-8)}>{label('prev')}</DsButton>}
      {page?.more && <DsButton variant="ghost" size="sm" disabled={busy} onClick={() => void load(offset+8)}>{label('next')}</DsButton>}
    </details>
  );
}
