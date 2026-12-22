import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Cards, FileText, Highlighter } from '@phosphor-icons/react';
import { AppMenu, AppMenuContent, AppMenuItem, AppMenuTrigger } from '@/components/ui/app-menu';
import { DsButton } from '@/components/ui/DsButton';
import { browserApi, useBrowserSessionStore } from '@/features/browser';
import { buildTextFragmentHighlightUrl, sourcePage } from './browserSource';
import {
  createBrowserFlashcardAndEnqueue,
  saveBrowserExcerptAsNote,
  type BrowserExcerptInput,
} from './browserStudyActions';

export function RemoteExcerptMenu({ sessionId, pageUrl }: { sessionId: string; pageUrl: string }) {
  const { t } = useTranslation('workbench');
  const [open, setOpen] = useState(false);
  const [excerpt, setExcerpt] = useState<BrowserExcerptInput | null>(null);
  const [status, setStatus] = useState<'loading' | 'empty' | 'ready' | 'saving' | 'failed'>('loading');
  const seq = useRef(0);
  const snapshot = useRef<Awaited<ReturnType<typeof browserApi.readVisibleSelection>>>(null);
  useEffect(() => () => { seq.current += 1; }, []);

  const read = async (id: number) => {
    snapshot.current = null;
    setStatus('loading');
    setExcerpt(null);
    const before = useBrowserSessionStore.getState();
    const selected = await browserApi.readVisibleSelection(sessionId).catch(() => null);
    if (seq.current !== id) return;
    const current = useBrowserSessionStore.getState();
    if (!selected?.documentToken || before.documentRevision !== current.documentRevision || !sourcePage(pageUrl) || sourcePage(selected.pageUrl) !== sourcePage(pageUrl) ||
        current.sessionId !== sessionId || current.activeTabId !== before.activeTabId ||
        current.currentUrl !== pageUrl || current.controlMode !== 'user' || current.loading) {
      setStatus('empty');
      return;
    }
    snapshot.current = selected;
    const longest = selected.preformatted
      ? Math.max(2, ...(selected.selectionText.match(/`+/g) ?? []).map(run => run.length)) : 2;
    const fence = '`'.repeat(longest + 1);
    const semanticMarkdown = selected.preformatted
      ? fence + '\n' + selected.selectionText + '\n' + fence
      : selected.formula ? '$' + selected.formula + '$' : undefined;
    setExcerpt({ ...selected, semanticMarkdown });
    setStatus('ready');
  };
  const toggle = (next: boolean) => {
    const id = ++seq.current;
    setOpen(next);
    if (next) void read(id);
    else setExcerpt(null);
  };
  const save = async (asCard: boolean) => {
    if (!excerpt || status === 'saving') return;
    const id = seq.current;
    setStatus('saving');
    // Recheck the exact selection on this explicit save gesture. The page
    // can replace its own document even when its URL and title stay the same.
    const before = useBrowserSessionStore.getState();
    const fresh = await browserApi.readVisibleSelection(sessionId).catch(() => undefined);
    if (seq.current !== id) return;
    const live = useBrowserSessionStore.getState();
    if (fresh === undefined) {
      setStatus('failed');
      return;
    }
    if (!fresh?.documentToken || JSON.stringify(fresh) !== JSON.stringify(snapshot.current) ||
        live.documentRevision !== before.documentRevision || live.activeTabId !== before.activeTabId ||
        live.sessionId !== sessionId || live.currentUrl !== pageUrl || live.loading || live.controlMode !== 'user') {
      setExcerpt(null);
      setStatus('empty');
      return;
    }
    const persisted = asCard
      ? await createBrowserFlashcardAndEnqueue(excerpt).then(result => result.persisted, () => false)
      : await saveBrowserExcerptAsNote(excerpt).then(result => result.ok, () => false);
    if (seq.current !== id) return;
    if (persisted) toggle(false);
    else setStatus('failed');
  };
  const pageOnly = excerpt && buildTextFragmentHighlightUrl(pageUrl, excerpt.semanticMarkdown, excerpt) === sourcePage(pageUrl);
  return (
    <AppMenu open={open} onOpenChange={toggle}>
      <AppMenuTrigger asChild>
        <DsButton size="sm" variant="ghost" className="wb-browser-excerpt" data-testid="wb-browser-excerpt">
          <Highlighter size={15} aria-hidden />{t('browser.excerpt')}
        </DsButton>
      </AppMenuTrigger>
      <AppMenuContent align="end" className="wb-browser-excerpt-menu">
        <div role="status" className="wb-browser-excerpt-preview">
          {excerpt && <div className="truncate" title={excerpt.pageTitle}>{excerpt.pageTitle}</div>}
          {excerpt && <blockquote>{excerpt.selectionText}</blockquote>}
          {status !== 'ready' ? t('browser.excerptState.' + status) : pageOnly ? t('browser.pageOnlyHint') : null}
        </div>
        {excerpt && <>
          <AppMenuItem disabled={status === 'saving'} icon={<FileText size={15} />}
            onClick={event => { event.preventDefault(); void save(false); }}>
            {t('browser.excerptNote')}
          </AppMenuItem>
          <AppMenuItem disabled={status === 'saving'} icon={<Cards size={15} />}
            onClick={event => { event.preventDefault(); void save(true); }}>
            {t('browser.excerptCard')}
          </AppMenuItem>
        </>}
      </AppMenuContent>
    </AppMenu>
  );
}
