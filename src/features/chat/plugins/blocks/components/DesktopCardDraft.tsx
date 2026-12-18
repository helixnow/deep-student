import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { BookOpen, Cards, CaretLeft, CaretRight, CheckCircle, PencilSimple } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { ankiApiAdapter } from '@/services/ankiApiAdapter';
import type { AnkiCard } from '@/types';
import type { ChatToolResultProps } from '@/ui-kernel/contracts/chat';
import { buildAnkiGenerationOptions } from './ankiCardsBlockFields';

type Format = 'basic' | 'cloze';
interface Card {
  question: string;
  cloze?: string;
  answer: string;
  quote: string;
  location: string;
}
interface Draft {
  deck: string;
  format: Format;
  cards: Card[];
  source: string;
  matched: boolean[];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

/** The host confirms the source and excerpt match. A model-supplied label never establishes either. */
export function readDraft(input: Record<string, unknown>, output: unknown): Draft | null {
  const receipt = record(record(output).result ?? output);
  if (receipt.sharingEnded !== true || typeof receipt.source !== 'string' ||
    !Array.isArray(receipt.matched) || typeof input.deck !== 'string' ||
    (input.format !== 'basic' && input.format !== 'cloze') ||
    !Array.isArray(input.cards) || !input.cards.length ||
    receipt.matched.length !== input.cards.length ||
    !input.cards.every(card => ['question', 'answer', 'quote', 'location'].every(key => typeof record(card)[key] === 'string'))) {
    return null;
  }
  return { deck: input.deck, format: input.format, cards: input.cards, source: receipt.source,
    matched: receipt.matched.map(value => value === true) };
}

function editableCard(card: Card) {
  // Keep the question as context even if the answer covers the whole source sentence.
  const cloze = typeof card.cloze === 'string' && card.cloze.trim() ? card.cloze.trim() : card.question + ' ___';
  return { ...card, cloze, selected: true };
}
type EditableCard = ReturnType<typeof editableCard>;

function validCard(card: EditableCard, format: Format) {
  const prompt = format === 'cloze' ? card.cloze : card.question;
  return !!card.answer.trim() && !!prompt.trim() && !prompt.includes('{{c') &&
    (format === 'basic' || (prompt.split('___').length === 2 && !card.answer.includes('}}') && !card.answer.includes('::')));
}

export function toLibraryCard(card: EditableCard, format: Format, id: string, deck: string, source: string): AnkiCard {
  const answer = card.answer.trim();
  const front = format === 'cloze' ? card.cloze.trim().replace('___', () => '{{c1::' + answer + '}}') : card.question.trim();
  const fields = { _deck: deck, Source: [source, card.location].filter(Boolean).join(' · '), Quote: card.quote };
  return {
    id, front, back: answer, tags: [], images: [],
    ...(format === 'cloze'
      ? { text: front, fields: { ...fields, Text: front, Extra: answer, AnkiCardOrd: '0' } }
      : { fields: { ...fields, Front: front, Back: answer } }),
  };
}

export function DesktopCardDraft({ block, toolInput, toolOutput, store }: ChatToolResultProps) {
  const { t } = useTranslation('chatV2');
  const draft = readDraft(toolInput, toolOutput);
  if (!draft) return <p className="text-ui text-muted-foreground">{t('desktop.noDraft')}</p>;
  return <CardReview key={block.id} draft={draft} blockId={block.id} sessionId={store?.getState().sessionId} />;
}

const fieldStyle = 'w-full min-w-0 rounded-lg border border-border bg-background px-2.5 py-2 text-ui text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const primary = 'bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground';

function CardReview({ draft, blockId, sessionId }: { draft: Draft; blockId: string; sessionId?: string }) {
  const { t } = useTranslation('chatV2');
  const [cards, setCards] = useState(() => draft.cards.map(editableCard));
  const [page, setPage] = useState(0);
  const [deck, setDeck] = useState(draft.deck);
  const [format, setFormat] = useState<Format>(draft.format);
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showSaved, setShowSaved] = useState(false);
  const [reviewRemaining, setReviewRemaining] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [saved, setSaved] = useState<AnkiCard[] | null>(null);
  const [checking, setChecking] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<'readError' | 'saveError' | 'duplicateCard' | null>(null);
  const inFlight = useRef(false);
  // Use the existing card store as the source of truth when a message is restored or virtualized.
  const documentId = 'desktop-cards-' + blockId;
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let live = true;
    setChecking(true);
    setError(null);
    void invoke<AnkiCard[]>('get_document_cards', { documentId })
      .then(rows => { if (live) setSaved(rows); })
      .catch(() => { if (live) setError('readError'); })
      .finally(() => { if (live) setChecking(false); });
    return () => { live = false; };
  }, [documentId, reload]);

  // Keep the original index even when the user skips cards or a previous save was partial.
  // The card store can map identical contents to an existing ID. Never count that as a new card.
  const stored = new Set(saved?.map(row => row.id));
  const remaining = cards.map((item, i) => ({ item, i, id: documentId + '-' + i }))
    .filter(({ id }) => !stored.has(id));
  const chosen = remaining.filter(({ item }) => item.selected);
  const valid = deck.trim() && chosen.length && chosen.every(({ item }) => validCard(item, format));
  const deckName = saved?.[0]?.extra_fields?._deck || deck;
  const save = async () => {
    if (inFlight.current || !valid || !saved || checking || error === 'readError') return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    const payload = chosen.map(({ item, id }) =>
      toLibraryCard(item, format, id, deckName.trim(), draft.source));
    let duplicate = false;
    try {
      const result = await ankiApiAdapter.saveAnkiCards({
        blockId, documentId, businessSessionId: sessionId, cards: payload,
        options: buildAnkiGenerationOptions({ note_type: format === 'cloze' ? 'Cloze' : 'Basic' }, deckName.trim()),
      });
      duplicate = result.cardIdMappings?.some(m => m.inputId && m.inputId !== m.persistedId) ?? false;
    } catch {
      // The write could have committed before the response failed. Read back before enabling another save.
      setError('saveError');
    }
    try {
      const rows = await invoke<AnkiCard[]>('get_document_cards', { documentId });
      setSaved(rows);
      const ids = new Set(rows.map(row => row.id));
      const missing = chosen.find(({ id }) => !ids.has(id));
      setReviewRemaining(!!missing);
      setEditing(false);
      setShowSaved(false);
      if (missing) {
        setPage(remaining.filter(({ id }) => !ids.has(id)).findIndex(({ id }) => id === missing.id));
        setError(duplicate ? 'duplicateCard' : 'saveError');
      } else {
        setPage(0);
        setError(null);
      }
    } catch {
      setError('readError');
    } finally {
      setSaving(false);
      inFlight.current = false;
    }
  };

  if (checking) return <p role="status" className="text-xs text-muted-foreground">{t('desktop.checking')}</p>;
  const alert = error && <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
    {t('desktop.' + error)}
    {error === 'readError' && <DsButton size="sm" onClick={() => setReload(n => n + 1)}>{t('desktop.checkSaved')}</DsButton>}
  </div>;
  if (!saved || error === 'readError') return alert;
  const showDraft = remaining.length > 0 && (!saved.length || reviewRemaining);
  const receipt = saved.length > 0 && (
      <section className="min-w-0 space-y-2 rounded-xl border border-border p-3 [overflow-wrap:anywhere]" data-testid="desktop-cards-saved">
        <div className="flex flex-wrap items-center justify-between gap-2 text-ui">
          <span className="flex min-w-0 items-center gap-2 font-medium">
            <CheckCircle size={18} className="shrink-0 text-primary" />{t('desktop.saved', { count: saved.length, deck: deckName })}
          </span>
          <DsButton size="sm" aria-expanded={showSaved} onClick={() => setShowSaved(v => !v)}>
            {t(showSaved ? 'desktop.hideCards' : 'desktop.openCards')}
          </DsButton>
        </div>
        {!showDraft && remaining.length > 0 && (
          <DsButton size="sm" onClick={() => { setReviewRemaining(true); setShowSaved(false); }}>
            {t('desktop.reviewRemaining', { count: remaining.length })}
          </DsButton>
        )}
        {showSaved && saved.map(row => (
          <div className="space-y-1 border-t border-border py-2 text-ui" key={row.id}>
            <p className="whitespace-pre-wrap font-medium">{row.front.replace(/\{\{c1::[\s\S]*?\}\}/g, '___')}</p>
            <p className="whitespace-pre-wrap">{row.back}</p>
            <p className="text-xs text-muted-foreground">{row.extra_fields?.Source}</p>
            <blockquote className="text-xs text-muted-foreground">{row.extra_fields?.Quote}</blockquote>
          </div>
        ))}
      </section>
  );
  if (!showDraft) return receipt || null;
  if (dismissed) return (
    <>
      {receipt}
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {t('desktop.discarded')}
        <DsButton size="sm" onClick={() => setDismissed(false)}>{t('desktop.restore')}</DsButton>
      </div>
    </>
  );
  const index = Math.min(page, remaining.length - 1);
  const { item: card, i: originalIndex } = remaining[index]!;
  const patch = (change: Partial<EditableCard>) => {
    setError(null);
    setCards(current => current.map((item, i) => i === originalIndex ? { ...item, ...change } : item));
  };

  return (
    <section className="min-w-0 space-y-3 rounded-2xl border border-border bg-background p-4 text-ui [overflow-wrap:anywhere] max-sm:p-3"
      aria-label={t('desktop.draft')} data-testid="desktop-card-draft">
      {receipt}
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium"><Cards size={20} className="text-primary" />{t('desktop.draft')}</div>
        <span className="flex flex-wrap items-center gap-1 rounded-lg bg-muted p-1">
          {(['basic', 'cloze'] as const).map(kind => <DsButton key={kind} size="sm" aria-pressed={format === kind}
            data-testid={'desktop-format-' + kind} disabled={saving} onClick={() => setFormat(kind)}
            className={format === kind ? 'bg-background text-foreground shadow-sm' : ''}>{t('desktop.' + kind)}</DsButton>)}
        </span>
      </header>
      <p className="text-xs leading-relaxed text-muted-foreground">{t('desktop.draftIntro')}</p>
      <div className="rounded-xl border border-border">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-2">
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <input type="checkbox" className="size-4 accent-primary" checked={card.selected} disabled={saving}
              onChange={e => patch({ selected: e.target.checked })} />
            {t('desktop.include')}
          </label>
          <div className="flex items-center gap-1.5">
            <DsButton iconOnly size="sm" aria-label={t('desktop.prev')} disabled={index === 0 || saving}
              onClick={() => setPage(index - 1)}><CaretLeft size={15} /></DsButton>
            <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">{index + 1} / {remaining.length}</span>
            <DsButton iconOnly size="sm" aria-label={t('desktop.next')} disabled={index + 1 === remaining.length || saving}
              onClick={() => setPage(index + 1)}><CaretRight size={15} /></DsButton>
          </div>
        </div>
        <div className="flex flex-wrap gap-3 p-3">
          <div className="min-w-0 flex-[1_1_15rem] space-y-3">
            {editing ? (
              <>
                <label className="block text-xs text-muted-foreground">{t('desktop.front')}
                  <textarea className={fieldStyle} rows={3} maxLength={600} disabled={saving}
                    value={format === 'basic' ? card.question : card.cloze}
                    onChange={e => patch(format === 'basic' ? { question: e.target.value } : { cloze: e.target.value })} />
                </label>
                <label className="block text-xs text-muted-foreground">{t('desktop.back')}
                  <textarea className={fieldStyle} rows={2} maxLength={500} value={card.answer} disabled={saving}
                    onChange={e => patch({ answer: e.target.value })} />
                </label>
                {format === 'cloze' && <p className="text-xs text-muted-foreground">{t('desktop.clozeHint')}</p>}
              </>
            ) : (
              <>
                <p className="whitespace-pre-wrap text-sm font-medium leading-relaxed">{format === 'basic' ? card.question : card.cloze}</p>
                <div className="whitespace-pre-wrap rounded-lg bg-muted/60 p-3 leading-relaxed">{card.answer}</div>
              </>
            )}
            {format === 'cloze' && !validCard(card, format) && <p role="alert" className="text-xs text-destructive">{t('desktop.clozeInvalid')}</p>}
          </div>
          {expanded && (
            <aside className="min-w-0 flex-[1_1_13rem] space-y-2 rounded-lg bg-primary/5 p-3" data-testid="desktop-card-source">
              <div className="space-y-1 text-xs text-muted-foreground">
                <p>{draft.source}</p>
                {card.location && <p>{card.location}</p>}
              </div>
              <blockquote className="whitespace-pre-wrap border-l-2 border-primary/50 pl-2 leading-relaxed">{card.quote}</blockquote>
              <p className="text-xs text-muted-foreground">{t(draft.matched[originalIndex] ? 'desktop.matched' : 'desktop.unmatched')}</p>
            </aside>
          )}
        </div>
        <div className="flex flex-wrap justify-between gap-1 px-2 pb-2">
          <DsButton size="sm" aria-expanded={expanded} onClick={() => setExpanded(v => !v)} data-testid="desktop-source">
            <BookOpen size={15} />{t(expanded ? 'desktop.hideSource' : 'desktop.source')}
          </DsButton>
          <DsButton size="sm" onClick={() => setEditing(v => !v)} disabled={saving} data-testid="desktop-edit-card">
            <PencilSimple size={15} />{t(editing ? 'desktop.review' : 'desktop.draftEdit')}
          </DsButton>
        </div>
      </div>
      <footer className="flex flex-wrap items-center justify-end gap-2">
        <label className="mr-auto flex min-w-0 flex-[1_1_10rem] items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0">{t('desktop.deck')}</span>
          <input className={fieldStyle} value={deckName} maxLength={120} data-testid="desktop-deck" disabled={saving || !!saved.length}
            onChange={e => setDeck(e.target.value)} />
        </label>
        <DsButton size="sm" disabled={saving} onClick={() => saved.length ? setReviewRemaining(false) : setDismissed(true)}>
          {t(saved.length ? 'desktop.closeRemaining' : 'desktop.discard')}
        </DsButton>
        <DsButton className={primary} size="sm" disabled={!valid || saving}
          data-testid="desktop-save-cards" onClick={() => void save()}>
          {saving ? t('desktop.saving') : t('desktop.saveCards', { count: chosen.length })}
        </DsButton>
      </footer>
      {alert}
    </section>
  );
}
