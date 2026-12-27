import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { BookOpen, Cards, CaretLeft, CaretRight, CheckCircle, PencilSimple } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { ankiApiAdapter } from '@/services/ankiApiAdapter';
import type { AnkiCard } from '@/types';
import type { ChatToolResultProps } from '@/ui-kernel/contracts/chat';
import { buildAnkiGenerationOptions } from './ankiCardsBlockFields';
import { getAnkiBlockUiState, patchAnkiBlockUiState, type DesktopDraftSnapshot } from './ankiCardsBlockState';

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

function editableCard(card: Card, matched: boolean) {
  // Keep the question as context even if the answer covers the whole source sentence.
  const cloze = typeof card.cloze === 'string' && card.cloze.trim() ? card.cloze.trim() : card.question + ' ___';
  return { ...card, cloze, matched, selected: matched };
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
  const fields = {
    _deck: deck, Source: [source, card.location].filter(Boolean).join(' · '), Quote: card.quote,
    _source_quote_status: card.matched ? 'matched' : 'unverified',
  };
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
  const sessionId = store?.getState().sessionId;
  const scope = JSON.stringify([sessionId, block.id]);
  return <CardReview key={scope} scope={scope} draft={draft} blockId={block.id} sessionId={sessionId} />;
}

const fieldStyle = 'w-full min-w-0 rounded-lg border border-border bg-background px-2.5 py-2 text-ui text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]';
const warningStyle = 'border-l-2 border-warning pl-2 text-foreground';
const errorStyle = 'border-l-2 border-destructive pl-2 text-foreground';
const primary = 'bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground';

type SaveUpdate = 'saving' | 'readError' | { preflightFailed: DesktopDraftSnapshot['owner'] } | {
  rows: AnkiCard[];
  missingPage: number;
  duplicate: boolean;
  askUnlocked: boolean;
  preflightOnly?: DesktopDraftSnapshot['owner'];
};
type SaveScope = { pending: boolean; listeners: Set<(update: SaveUpdate) => void> };
// A write and its verification outlive virtualized rows. Keep only mounted or pending scopes.
const saveScopes = new Map<string, SaveScope>();

async function withDraftLock(documentId: string, commit: (locked: boolean) => Promise<AnkiCard[]>) {
  let started = false;
  try {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (locks) return await locks.request('deepstudent:' + documentId, () => {
      started = true;
      return commit(true);
    });
  } catch (error) {
    // Some WebViews expose locks but deny access. Never repeat an attempted commit.
    if (started || !(error instanceof DOMException && error.name === 'SecurityError')) throw error;
  }
  return commit(false);
}

function cachedDrafts(scope: string): DesktopDraftSnapshot[] {
  const { desktopDraft, desktopPeers = [] } = getAnkiBlockUiState(scope);
  return desktopDraft ? [desktopDraft, ...desktopPeers] : desktopPeers;
}

// An initial read may return after a newer view has manually reselected a removed card.
let readSequence = 0;

// The host can finish a write or read after every editor has unmounted.
// Preserve only observed IDs. Attempted or skipped input IDs may never have existed.
function recordStoredIds(scope: string, ids: string[], read = Infinity) {
  if (!ids.length) return;
  for (const { owner } of cachedDrafts(scope)) {
    const newer = ids.filter(id => read > (owner.selectedAfterRead?.[id] ?? 0));
    owner.storedIds = [...new Set([...owner.storedIds, ...newer])];
  }
  const known = getAnkiBlockUiState(scope).desktopStoredIds ?? [];
  patchAnkiBlockUiState(scope, { desktopStoredIds: [...new Set([...known, ...ids])] });
}

async function readStoredCards(scope: string, documentId: string) {
  const read = ++readSequence;
  const rows = await invoke<AnkiCard[]>('get_document_cards', { documentId });
  recordStoredIds(scope, rows.map(row => row.id), read);
  return rows;
}

type ReviewProps = { scope: string; draft: Draft; blockId: string; sessionId?: string };
type ViewSlot = { owner: DesktopDraftSnapshot['owner']; restored?: DesktopDraftSnapshot };

function CardReview(props: ReviewProps) {
  const { scope } = props;
  const [slot, setSlot] = useState<ViewSlot>();
  useLayoutEffect(() => {
    // Claim a parked view only after commit. Concurrent renders must not share an editor.
    const parked = cachedDrafts(scope).filter(view => !view.owner.active);
    const restored = parked.find(view => !view.dismissed && Object.keys(view.edits).length) ??
      parked.find(view => view.dismissed) ?? parked[0];
    const owner = restored?.owner ?? {
      active: false, storedIds: getAnkiBlockUiState(scope).desktopStoredIds ?? [],
    };
    owner.active = true;
    setSlot({ owner, restored });
    return () => { owner.active = false; };
  }, [scope]);
  return slot ? <ReviewView {...props} {...slot} /> : null;
}

function ReviewView({ scope, draft, blockId, sessionId, restored, owner }: ReviewProps & ViewSlot) {
  const { t } = useTranslation('chatV2');
  const [edits, setEdits] = useState(() => restored?.edits ?? {});
  const cards = draft.cards.map((card, i) => ({ ...editableCard(card, draft.matched[i]), ...edits[i] }));
  const [page, setPage] = useState(0);
  const [deck, setDeck] = useState(restored?.deck ?? draft.deck);
  const [format, setFormat] = useState<Format>(restored?.format ?? draft.format);
  const [dismissed, setDismissed] = useState(restored?.dismissed ?? false);
  useEffect(() => {
    // Keep independent edits from overlapping views when the last editor saves first.
    // Even without text edits a parked view can own a deck, format, or deletion history.
    const peers = cachedDrafts(scope).filter(view => view.owner !== owner);
    patchAnkiBlockUiState(scope, {
      desktopDraft: { edits, format, deck, dismissed, owner }, desktopPeers: peers,
    });
  }, [scope, deck, edits, format, dismissed, owner]);
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showSaved, setShowSaved] = useState(false);
  const [reviewRemaining, setReviewRemaining] = useState(false);
  const [saved, setSaved] = useState<AnkiCard[] | null>(null);
  const [review, setReview] = useState(() => getAnkiBlockUiState(scope).desktopReview);
  const [askUnlocked, setAskUnlocked] = useState(false);
  const [checking, setChecking] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<'readError' | 'saveError' | 'duplicateCard' | null>(null);
  const inFlight = useRef(false);
  const activeIndex = useRef(-1);
  const retryIndex = useRef<number | undefined>(undefined);
  const include = useRef<HTMLInputElement>(null);
  const focusInclude = useRef(false);
  // Use the existing card store as the source of truth when a message is restored or virtualized.
  const documentId = 'desktop-cards-' + blockId;
  const [reload, setReload] = useState(0);
  const cardCount = draft.cards.length;
  useEffect(() => {
    // Keep stale click handlers locked until React commits the verified state.
    if (saving) return;
    inFlight.current = false;
    if (focusInclude.current) {
      focusInclude.current = false;
      if (document.activeElement === document.body || include.current?.closest('section')?.contains(document.activeElement)) {
        include.current?.focus();
      }
    }
  }, [saving, saved, error]);
  useEffect(() => {
    const group: SaveScope = saveScopes.get(scope) ?? { pending: false, listeners: new Set() };
    saveScopes.set(scope, group);
    let live = true;
    let hasRows = false;
    const applyRows = (rows: AnkiCard[]) => {
      const ids = new Set(rows.map(row => row.id));
      // A parked view can miss a deletion already observed by a sibling.
      const previous = owner.storedIds;
      owner.storedIds = [...ids];
      // A removed card must not silently rejoin a retry of a different selection.
      const removed = previous.filter(id => !ids.has(id));
      if (removed.length) {
        setEdits(current => {
          const next = { ...current };
          for (let i = 0; i < cardCount; i++) {
            if (removed.includes(documentId + '-' + i)) next[i] = { ...next[i], selected: false };
          }
          return next;
        });
      }
      // Recompute the visible card's position when a retry returns a different list.
      const pageFor = (target: string) => Array.from({ length: cardCount }, (_, i) => documentId + '-' + i)
        .filter(id => !ids.has(id)).indexOf(target);
      // A read can also verify a previously submitted batch. Its first missing card
      // takes precedence over the card being browsed before the read failed.
      const missingId = owner.verifyIds?.find(id => !ids.has(id) && !removed.includes(id));
      if (missingId) {
        if (missingId !== documentId + '-' + activeIndex.current) setEditing(false);
        setPage(Math.max(0, pageFor(missingId)));
        setReviewRemaining(true);
        setError('saveError');
      } else if (retryIndex.current !== undefined) {
        const page = pageFor(documentId + '-' + retryIndex.current);
        setPage(Math.max(0, page));
        if (page < 0) {
          setEditing(false);
          setReviewRemaining(false);
        } else if (!owner.verifyIds?.length) {
          setReviewRemaining(true);
        }
      }
      retryIndex.current = undefined;
      owner.verifyIds = undefined;
      hasRows = true;
      setSaved(rows);
      return { ids, missingId };
    };
    const onSave = (update: SaveUpdate) => {
      live = false; // A read started before this save must never overwrite its receipt.
      setSaving(update === 'saving');
      if (update === 'saving') {
        inFlight.current = true;
        return;
      }
      if (typeof update === 'object' && 'preflightFailed' in update) {
        if (update.preflightFailed === owner) {
          if (include.current) retryIndex.current = activeIndex.current;
          setChecking(false);
          setError('readError');
        } else {
          // No write to verify. A peer whose initial read was interrupted still needs one.
          inFlight.current = false;
          if (hasRows) setChecking(false);
          else setReload(n => n + 1);
        }
        return;
      }
      const latest = getAnkiBlockUiState(scope).desktopReview;
      setReview(latest);
      setAskUnlocked(typeof update === 'object' && update.preflightOnly === owner && update.askUnlocked);
      setChecking(false);
      if (update === 'readError') {
        if (include.current) retryIndex.current = activeIndex.current;
        setError('readError');
        return;
      }
      setError(null);
      const { rows, missingPage, duplicate } = update;
      const { ids, missingId } = applyRows(rows);
      if (missingId) return;
      const unsaved = Array.from({ length: cardCount }, (_, i) => i).filter(i => !ids.has(documentId + '-' + i));
      const current = unsaved.indexOf(activeIndex.current);
      // A sibling's preflight may change the list, but it did not submit this editor's draft.
      if (update.preflightOnly && update.preflightOnly !== owner) {
        // Keep the same card even while the draft is collapsed. Only keep open editors visible.
        setPage(Math.max(0, current));
        if (current < 0) {
          setEditing(false);
          setReviewRemaining(false);
        } else if (include.current) {
          setReviewRemaining(true);
        }
        return;
      }
      const skipped = latest?.adjustment?.skipped ?? [];
      const skippedPage = unsaved.findIndex(i => skipped.includes(i));
      const reviewSkipped = skippedPage >= 0 && !latest?.adjustment?.sent && missingPage < 0;
      const stay = reviewSkipped && current >= 0 && skipped.includes(activeIndex.current);
      setReviewRemaining(missingPage >= 0 || reviewSkipped);
      if (!stay) setEditing(false);
      setShowSaved(false);
      setPage(stay ? current : missingPage >= 0 ? missingPage : Math.max(0, skippedPage));
      setError(missingPage < 0 || update.askUnlocked ? null : duplicate ? 'duplicateCard' : 'saveError');
    };
    group.listeners.add(onSave);
    if (group.pending) {
      onSave('saving');
    } else {
      setChecking(true);
      setError(null);
      void readStoredCards(scope, documentId)
        .then(rows => { if (live) applyRows(rows); })
        .catch(() => { if (live) setError('readError'); })
        .finally(() => { if (live) setChecking(false); });
    }
    return () => {
      live = false;
      group.listeners.delete(onSave);
      if (!group.pending && !group.listeners.size) saveScopes.delete(scope);
    };
  }, [scope, documentId, reload, cardCount, owner]);

  // Keep the original index even when the user skips cards or a previous save was partial.
  // The card store can map identical contents to an existing ID. Never count that as a new card.
  const stored = new Set(saved?.map(row => row.id));
  const remaining = cards.map((item, i) => ({ item, i, id: documentId + '-' + i }))
    .filter(({ id }) => !stored.has(id));
  const visibleIndex = remaining[Math.min(page, remaining.length - 1)]?.i ?? -1;
  useLayoutEffect(() => { activeIndex.current = visibleIndex; }, [visibleIndex]);
  const chosen = remaining.filter(({ item }) => item.selected);
  const valid = deck.trim() && chosen.length && chosen.every(({ item }) => validCard(item, format));
  const savedDeck = saved?.[0]?.extra_fields?._deck;
  const changeDeck = !!savedDeck && savedDeck !== deck.trim() && remaining.length > 0;
  const save = async (acceptUnlocked = false) => {
    const group = saveScopes.get(scope);
    if (!group || group.pending || inFlight.current || !valid || !saved || checking || changeDeck || error === 'readError') return;
    const deckName = deck.trim();
    const payload = chosen.map(({ item, id }) => toLibraryCard(item, format, id, deckName, draft.source));
    const previous = getAnkiBlockUiState(scope).desktopReview;
    let adjustment: NonNullable<typeof previous>['adjustment'];
    let submitted = { ...previous?.submitted };
    for (const { i } of chosen) submitted[i] = { deck: deckName, format, edits: edits[i] };
    const remember = (warning = previous?.warning) => patchAnkiBlockUiState(scope, {
      desktopReview: { submitted, warning, adjustment },
    });
    group.pending = true;
    group.listeners.forEach(notify => notify('saving'));
    const duplicates = new Set<string>();
    let confirmUnlocked = false;
    let sent: AnkiCard[] | undefined;
    // The host updates existing IDs. Check again while holding the same-origin document lock.
    const commit = async (locked: boolean) => {
      const current = await readStoredCards(scope, documentId);
      const existing = new Set(current.map(row => row.id));
      // Another view may already have seen a card come and go. A stale default
      // selection does not authorize recreating it, even if it is now absent.
      const fresh = payload.filter(card => !existing.has(card.id) && !owner.storedIds.includes(card.id));
      const currentDeck = current[0]?.extra_fields?._deck;
      const requiresDeck = !!currentDeck && currentDeck !== deckName;
      confirmUnlocked = !!fresh.length && !requiresDeck && !locked && !acceptUnlocked;
      const waiting = !!fresh.length && (requiresDeck || confirmUnlocked);
      // Keep skipped numbers through confirmation, excluding any explicit reselections.
      const pending = previous?.adjustment?.waitingFor === owner ? previous.adjustment.skipped : [];
      const freshIds = new Set(fresh.map(card => card.id));
      const skipped = [...new Set([...pending, ...chosen.map(({ i }) => i)])]
        .filter(i => !freshIds.has(documentId + '-' + i)).sort((a, b) => a - b);
      if (skipped.length) {
        adjustment = { skipped, sent: waiting ? 0 : fresh.length, waitingFor: waiting ? owner : undefined };
        focusInclude.current = !fresh.length && skipped.some(i => !existing.has(documentId + '-' + i));
      }
      remember();
      if (!fresh.length || waiting) return current;
      // Keep the warning even if an uncoordinated write commits and its reply is lost.
      if (!locked) remember('saveUnverified');
      sent = fresh;
      try {
        const result = await ankiApiAdapter.saveAnkiCards({
          blockId, documentId, businessSessionId: sessionId, cards: fresh,
          options: buildAnkiGenerationOptions({ note_type: format === 'cloze' ? 'Cloze' : 'Basic' }, deckName),
        });
        recordStoredIds(scope, [
          ...result.savedIds,
          ...(result.duplicatedIds ?? []),
          ...(result.cardIdMappings ?? []).map(mapping => mapping.persistedId),
        ]);
        const inserted = new Set(result.savedIds);
        if (adjustment) adjustment = { ...adjustment, inserted: inserted.size };
        submitted = { ...submitted };
        for (const { id, i } of chosen) {
          if (inserted.has(id)) submitted[i] = { ...submitted[i], inserted: true };
        }
        remember(result.duplicatedIds?.length ? 'saveOverlap' : locked ? previous?.warning : 'saveUnverified');
        for (const { inputId, persistedId } of result.cardIdMappings ?? []) {
          if (inputId && inputId !== persistedId) duplicates.add(inputId);
        }
      } catch {
        // An identical read-back cannot distinguish a new insert from an overwritten row.
        remember('saveUnverified');
        const rows = await readStoredCards(scope, documentId);
        if (locked && !fresh.some(card => rows.some(row => row.id === card.id))) remember();
        return rows;
      }
      return readStoredCards(scope, documentId);
    };
    let update: SaveUpdate;
    try {
      const rows = await withDraftLock(documentId, commit);
      const ids = new Set(rows.map(row => row.id));
      // Ignore an existing row deleted between the preflight and verification.
      const missing = (sent ?? payload).find(({ id }) => !ids.has(id) && !owner.storedIds.includes(id));
      const missingPage = cards.map((_, i) => documentId + '-' + i)
        .filter(id => !ids.has(id)).findIndex(id => id === missing?.id);
      const duplicate = !!missing && duplicates.has(missing.id);
      update = { rows, missingPage, duplicate, askUnlocked: confirmUnlocked, preflightOnly: sent ? undefined : owner };
    } catch {
      update = sent ? 'readError' : { preflightFailed: owner };
    }
    // Only a submitted batch can supersede an earlier verification.
    if (sent) {
      const verifyIds = update === 'readError' ? sent.map(card => card.id) : undefined;
      for (const view of cachedDrafts(scope)) view.owner.verifyIds = verifyIds;
    }
    group.pending = false;
    group.listeners.forEach(notify => notify(update));
    if (!group.listeners.size) saveScopes.delete(scope);
  };

  // Include parked views too. A submission in another view must not hide private edits.
  const variants = [{ edits, deck, format }, ...cachedDrafts(scope).filter(view =>
    view.owner !== owner && !view.owner.active && !view.dismissed)];
  const conflicts = draft.cards.flatMap((original, i) => {
    const id = documentId + '-' + i;
    const row = saved?.find(item => item.id === id);
    if (!row) return [];
    const base = editableCard(original, draft.matched[i]);
    const fields = row.extra_fields ?? row.fields;
    const prior = review?.submitted[i];
    return variants.flatMap((view, variant) => {
      const local = view.edits[i];
      // Editing a field produces a new immutable entry. Switching another card's format does not.
      const submitted = prior && prior.edits === local ? prior : undefined;
      const item = { ...base, ...local };
      const changedBasic = item.question !== base.question;
      const changedCloze = item.cloze !== base.cloze;
      if (!submitted && !changedBasic && !changedCloze && item.answer === base.answer) return [];
      const kind = submitted?.format ?? local?.editedFormat ?? view.format;
      const card = toLibraryCard(item, kind, id, submitted?.deck ?? view.deck.trim(), draft.source);
      const hiddenChange = !submitted?.inserted && (kind === 'basic' ? changedCloze : changedBasic);
      const sameFields = ['_deck', 'Source', 'Quote', '_source_quote_status']
        .every(key => fields?.[key] === card.fields?.[key]);
      if (!hiddenChange && sameFields && row.front === card.front && row.back === card.back &&
        (row.text ?? '') === (card.text ?? '')) return [];
      return [{ key: id + '-' + variant, item, card, changedBasic, changedCloze, kind }];
    });
  });

  if (checking) return <p role="status" className="text-xs text-muted-foreground">{t('desktop.checking')}</p>;
  const alert = error && !(changeDeck && error === 'saveError') && <div role="alert" className={`flex flex-wrap items-center gap-2 text-xs ${errorStyle}`}>
    {t('desktop.' + error)}
    {error === 'readError' && <DsButton size="sm" onClick={() => setReload(n => n + 1)}>{t('desktop.checkSaved')}</DsButton>}
  </div>;
  if (!saved || error === 'readError') return alert;
  const showDraft = remaining.length > 0 && (!saved.length || reviewRemaining);
  const receipt = saved.length > 0 && (
      <section className="min-w-0 space-y-2 rounded-xl border border-border bg-background p-3 [overflow-wrap:anywhere]" data-testid="desktop-cards-saved">
        <div className="flex flex-wrap items-center justify-between gap-2 text-ui">
          {conflicts.length || review?.warning ? (
            <div role="alert" className={`min-w-0 space-y-2 ${warningStyle}`}>
              {conflicts.length > 0 && <p>{t('desktop.saveConflict')}</p>}
              {review?.warning && <p>{t('desktop.' + review.warning)}</p>}
              {conflicts.map(({ key, item, card, changedBasic, changedCloze, kind }) => (
                <div key={key} className="whitespace-pre-wrap">
                  <p>{card.fields?._deck}</p>
                  {(kind === 'basic' || changedBasic) && <p>{t('desktop.basic')} · {item.question}</p>}
                  {(kind === 'cloze' || changedCloze) && <p>{t('desktop.cloze')} · {item.cloze}</p>}
                  <p>{item.answer}</p>
                  <p>{card.fields?.Source}</p>
                  <blockquote>{t(item.matched ? 'desktop.matchShort' : 'desktop.unverifiedShort')} · {item.quote}</blockquote>
                </div>
              ))}
            </div>
          ) : (
            <span className="flex min-w-0 items-center gap-2 font-medium">
              <CheckCircle size={18} className="shrink-0 text-primary" />{t('desktop.saved', { count: saved.length, deck: savedDeck || deck })}
            </span>
          )}
          <DsButton size="sm" aria-expanded={showSaved} onClick={() => setShowSaved(v => !v)}>
            {t(showSaved ? 'desktop.hideCards' : 'desktop.openCards')}
          </DsButton>
        </div>
        {changeDeck && savedDeck && (
          <div role="alert" className={`space-y-1 text-ui ${warningStyle}`}>
            <p>{t('desktop.deckChanged')}</p>
            <p>{deck} → {savedDeck}</p>
            <DsButton size="sm" data-testid="desktop-confirm-deck" disabled={saving}
              onClick={() => { setDeck(savedDeck); setError(null); setReviewRemaining(true); }}>
              {t('desktop.useSavedDeck')}
            </DsButton>
          </div>
        )}
        {!showDraft && remaining.length > 0 && (
          <DsButton size="sm" onClick={() => { setReviewRemaining(true); setShowSaved(false); }}>
            {t('desktop.reviewRemaining', { count: remaining.length })}
          </DsButton>
        )}
        {showSaved && saved.map(row => (
          <div className="space-y-1 border-t border-border py-2 text-ui" key={row.id}>
            {conflicts.length > 0 && <p>{row.extra_fields?._deck}</p>}
            <p className="whitespace-pre-wrap font-medium">{row.front.replace(/\{\{c1::[\s\S]*?\}\}/g, '___')}</p>
            <p className="whitespace-pre-wrap">{row.back}</p>
            <p className="text-xs text-muted-foreground">{row.extra_fields?.Source}</p>
            {row.extra_fields?.Quote && (
              <blockquote className="text-xs text-muted-foreground">
                {t(row.extra_fields._source_quote_status === 'matched' ? 'desktop.matchShort' : 'desktop.unverifiedShort')}
                {' · '}{row.extra_fields.Quote}
              </blockquote>
            )}
          </div>
        ))}
      </section>
  );
  if (dismissed) return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {t('desktop.discarded')}
      <DsButton size="sm" onClick={() => setDismissed(false)}>{t('desktop.restore')}</DsButton>
    </div>
  );
  const pendingOwner = review?.adjustment?.waitingFor;
  const adjustment = pendingOwner && pendingOwner !== owner ? undefined : review?.adjustment;
  const skipped = (present: boolean) => adjustment?.skipped
    .filter(i => stored.has(documentId + '-' + i) === present).map(i => i + 1).join(', ');
  const existing = skipped(true);
  const removed = skipped(false);
  const summary = adjustment && (
    <div role="status" className="space-y-1 text-ui text-foreground" data-testid="desktop-save-summary">
      <p>{!adjustment.sent ? t('desktop.noCardsWritten')
        : adjustment.inserted === undefined ? t('desktop.submittedThisTime', { count: adjustment.sent })
        : t('desktop.addedThisTime', { count: adjustment.inserted })}</p>
      {existing && <p>{t('desktop.skippedExisting', { numbers: existing })}</p>}
      {removed && <p className={warningStyle}>{t('desktop.skippedRemoved', { numbers: removed })}</p>}
    </div>
  );
  if (!showDraft) return <>{summary}{receipt}</>;
  const index = Math.min(page, remaining.length - 1);
  const { item: card, i: originalIndex } = remaining[index]!;
  const patch = (change: Partial<Pick<EditableCard, 'question' | 'answer' | 'cloze' | 'selected'>>, i = originalIndex) => {
    setError(null);
    if (change.selected === true) {
      const id = documentId + '-' + i;
      owner.storedIds = owner.storedIds.filter(storedId => storedId !== id);
      owner.selectedAfterRead = { ...owner.selectedAfterRead, [id]: readSequence };
    }
    const textEdit = change.question !== undefined || change.answer !== undefined || change.cloze !== undefined;
    setEdits(current => ({
      ...current, [i]: { ...current[i], ...change, ...(textEdit ? { editedFormat: format } : {}) },
    }));
  };

  return (
    <section className="min-w-0 space-y-3 rounded-2xl border border-border bg-background p-4 text-ui [overflow-wrap:anywhere] max-sm:p-3"
      aria-label={t('desktop.draft')} data-testid="desktop-card-draft">
      {summary}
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
      {remaining.length > 1 && (
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{t('desktop.candidates', { count: remaining.length })}</span>
            <span aria-live="polite">{t('desktop.selected', { count: chosen.length })}</span>
          </div>
          <ol className="max-h-48 min-w-0 divide-y divide-border overflow-y-auto rounded-xl border border-border">
            {remaining.map(({ item, i, id }, position) => (
              <li key={id} className={index === position ? 'flex items-center bg-primary/5' : 'flex items-center'}>
                <DsButton
                  iconOnly size="sm" disabled={saving} aria-pressed={item.selected}
                  aria-label={t('desktop.selectCandidate', { index: i + 1 })}
                  onClick={() => patch({ selected: !item.selected }, i)}
                  className="mx-1 size-9 shrink-0 text-primary"
                >
                  {item.selected
                    ? <CheckCircle size={18} weight="fill" className="text-primary" />
                    : <span className="size-4 rounded-full border border-muted-foreground/70" />}
                </DsButton>
                <DsButton
                  disabled={saving} aria-current={index === position ? 'step' : undefined}
                  onClick={() => { setPage(position); setEditing(false); }}
                  className="h-auto min-w-0 flex-1 justify-start py-2 pl-0 pr-2 text-left text-foreground lg:h-auto"
                >
                  <span className="block min-w-0 flex-1 space-y-0.5">
                    <span className="block truncate text-ui leading-5">{i + 1}. {format === 'basic' ? item.question : item.cloze}</span>
                    <span className="flex min-w-0 items-center gap-2 text-xs font-normal leading-5 text-muted-foreground">
                      <span className={item.matched ? 'shrink-0' : 'shrink-0 font-medium text-foreground'}>
                        {t(item.matched ? 'desktop.matchShort' : 'desktop.unverifiedShort')}
                      </span>
                      <span className="truncate">{item.quote}</span>
                    </span>
                  </span>
                </DsButton>
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="rounded-xl border border-border">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-2">
          <label className="flex cursor-pointer items-center gap-2 text-xs [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]">
            <input ref={include} type="checkbox" className="size-4 shrink-0 accent-primary" checked={card.selected} disabled={saving}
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
        <div className="px-3 pt-2 text-xs leading-relaxed text-muted-foreground">
          <span className="font-medium">{draft.source}</span>
          {card.location && <span> · {t('desktop.suggestedLocation', { location: card.location })}</span>}
          {!card.matched && (
            <p className={`mt-1 ${warningStyle}`}>{t('desktop.unmatched')}</p>
          )}
        </div>
        <div className="flex flex-wrap gap-3 p-3">
          <div className="min-w-0 flex-[1_1_15rem] space-y-3">
            {editing ? (
              <>
                <label className="block text-xs text-muted-foreground">{t('desktop.front')}
                  <textarea className={fieldStyle} rows={3} maxLength={600} readOnly={saving}
                    value={format === 'basic' ? card.question : card.cloze}
                    onChange={e => patch(format === 'basic' ? { question: e.target.value } : { cloze: e.target.value })} />
                </label>
                <label className="block text-xs text-muted-foreground">{t('desktop.back')}
                  <textarea className={fieldStyle} rows={2} maxLength={500} value={card.answer} readOnly={saving}
                    onChange={e => patch({ answer: e.target.value })} />
                </label>
                {format === 'cloze' && <p className="text-xs text-muted-foreground">{t('desktop.clozeHint')}</p>}
              </>
            ) : (
              <>
                <p className="whitespace-pre-wrap text-sm font-medium leading-relaxed">{format === 'basic' ? card.question : card.cloze}</p>
                <div className="rounded-lg bg-muted/60 p-3 leading-relaxed">
                  <p className="mb-1 text-xs text-muted-foreground">
                    {t(edits[originalIndex]?.answer === undefined ? 'desktop.aiAnswer' : 'desktop.editedAnswer')}
                  </p>
                  <p className="whitespace-pre-wrap">{card.answer}</p>
                </div>
              </>
            )}
            {format === 'cloze' && !validCard(card, format) && <p role="alert" className={`text-xs ${errorStyle}`}>{t('desktop.clozeInvalid')}</p>}
          </div>
          {(expanded || !card.matched) && (
            <aside className="min-w-0 flex-[1_1_13rem] space-y-2 rounded-lg bg-primary/5 p-3" data-testid="desktop-card-source">
              <p className="text-xs text-muted-foreground">{t(card.matched ? 'desktop.matched' : 'desktop.unverifiedShort')}</p>
              <blockquote className="whitespace-pre-wrap border-l-2 border-primary/50 pl-2 leading-relaxed">{card.quote}</blockquote>
            </aside>
          )}
        </div>
        <div className="flex flex-wrap justify-between gap-1 px-2 pb-2">
          {card.matched && (
            <DsButton size="sm" aria-expanded={expanded} onClick={() => setExpanded(v => !v)} data-testid="desktop-source">
              <BookOpen size={15} />{t(expanded ? 'desktop.hideSource' : 'desktop.source')}
            </DsButton>
          )}
          <DsButton size="sm" onClick={() => setEditing(v => !v)} disabled={saving} data-testid="desktop-edit-card">
            <PencilSimple size={15} />{t(editing ? 'desktop.review' : 'desktop.draftEdit')}
          </DsButton>
        </div>
      </div>
      <footer className="flex flex-wrap items-center justify-end gap-2">
        <label className="mr-auto flex min-w-0 flex-[1_1_10rem] items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0">{t('desktop.deck')}</span>
          <input className={fieldStyle} value={deck} maxLength={120} data-testid="desktop-deck" disabled={saving || !!saved.length}
            onChange={e => setDeck(e.target.value)} />
        </label>
        <DsButton size="sm" disabled={saving} onClick={() => saved.length ? setReviewRemaining(false) : setDismissed(true)}>
          {t(saved.length ? 'desktop.closeRemaining' : 'desktop.discard')}
        </DsButton>
        <DsButton className={primary} size="sm" disabled={!valid || saving || changeDeck || askUnlocked}
          data-testid="desktop-save-cards" onClick={() => void save()}>
          {saving ? t('desktop.saving') : t('desktop.saveCards', { count: chosen.length })}
        </DsButton>
      </footer>
      {askUnlocked && !changeDeck && (
        <div role="alert" className={`space-y-1 text-ui ${warningStyle}`}>
          <p>{t('desktop.saveWithoutLock')}</p>
          <DsButton size="sm" data-testid="desktop-save-unlocked" disabled={!valid || saving}
            onClick={() => void save(true)}>{t('desktop.confirmUnlocked')}</DsButton>
        </div>
      )}
      {alert}
    </section>
  );
}
