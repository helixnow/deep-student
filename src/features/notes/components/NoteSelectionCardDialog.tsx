import React, { useId, useState } from 'react';
import { CaretRight } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { DsDialog, DsDialogBody, DsDialogFooter, DsDialogHeader, DsDialogTitle } from '@/components/ui/DsDialog';
import { Input } from '@/components/ui/shad/Input';
import { Textarea } from '@/components/ui/shad/Textarea';
import { getErrorMessage } from '@/utils/errorUtils';
import { formatSelectionCard, type SelectionCardDraft } from '../inlineCards/selectionCard';

interface Props {
  draft: SelectionCardDraft;
  onClose: () => void;
  onSubmit: (text: string, links: Set<string>, upgrade: boolean) => Promise<boolean>;
}

const choiceClass = 'flex min-h-8 cursor-pointer items-center gap-2 py-1 text-sm leading-5 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]';

export function NoteSelectionCardDialog({ draft, onClose, onSubmit }: Props) {
  const { t } = useTranslation('notes');
  const [front, setFront] = useState('');
  const [back, setBack] = useState(draft.answer);
  const [links, setLinks] = useState(() => new Set(draft.sources.filter(item => item.selected).map(item => item.uri)));
  const [showOtherSources, setShowOtherSources] = useState(false);
  const otherSourcesId = useId();
  const currentSources = draft.sources.filter(item => item.selected);
  const otherSources = draft.sources.filter(item => !item.selected);
  const [upgrade, setUpgrade] = useState(draft.identity === 'optional');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const text = formatSelectionCard(front, back);
  const renderSource = ({ uri, label }: SelectionCardDraft['sources'][number]) => (
    <label key={uri} className={choiceClass}>
      <input type="checkbox" className="size-4 shrink-0 accent-primary" disabled={busy} checked={links.has(uri)}
        onChange={() => setLinks(current => {
          const next = new Set(current);
          if (next.has(uri)) next.delete(uri);
          else next.add(uri);
          return next;
        })} />
      <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
    </label>
  );
  const submit = async () => {
    if (busy || !text) return;
    setBusy(true);
    setError('');
    try {
      if (await onSubmit(text, links, upgrade)) onClose();
      else setError(t('inlineCards.staleSelection'));
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DsDialog open onOpenChange={open => { if (!open && !busy) onClose(); }} aria-label={t('inlineCards.createQa')}>
      <DsDialogHeader><DsDialogTitle>{t('inlineCards.createQa')}</DsDialogTitle></DsDialogHeader>
      <DsDialogBody>
        <div className="flex flex-col gap-3 text-sm">
          <label className="flex flex-col gap-1">
            {t('inlineCards.question')}
            <Input autoFocus value={front} disabled={busy} onChange={event => setFront(event.target.value)}
              placeholder={t('inlineCards.questionPrompt')} />
          </label>
          <label className="flex flex-col gap-1">
            {t('inlineCards.answer')}
            <Textarea value={back} rows={4} disabled={busy} onChange={event => setBack(event.target.value)} />
          </label>
          {front.trim() && back.trim() && !text && <p className="text-xs text-destructive">{t('inlineCards.invalidQa')}</p>}
          {draft.sources.length > 0 && (
            <fieldset className="min-w-0">
              <legend className="mb-1">
                {t('inlineCards.references')}
                <span className="ms-2 text-xs tabular-nums text-muted-foreground" aria-live="polite">
                  {t('inlineCards.selectedSources', { count: links.size })}
                </span>
              </legend>
              {currentSources.map(renderSource)}
              {otherSources.length > 0 && (
                <>
                  {!showOtherSources && otherSources.filter(item => links.has(item.uri)).map(renderSource)}
                  <DsButton type="button" variant="ghost" size="sm" disabled={busy}
                    aria-expanded={showOtherSources} aria-controls={otherSourcesId}
                    className="-ms-1 gap-1 px-1 text-muted-foreground"
                    onClick={() => setShowOtherSources(value => !value)}>
                    <CaretRight size={14} aria-hidden="true" className={showOtherSources ? 'rotate-90' : undefined} />
                    {t('inlineCards.otherSources', { count: otherSources.length })}
                  </DsButton>
                  <div id={otherSourcesId} hidden={!showOtherSources}>
                    {showOtherSources && otherSources.map(renderSource)}
                  </div>
                </>
              )}
            </fieldset>
          )}
          {draft.identity === 'optional' && (
            <label className={choiceClass}>
              <input className="size-4 shrink-0 accent-primary" type="checkbox" checked={upgrade} disabled={busy} onChange={event => setUpgrade(event.target.checked)} />
              {t('inlineCards.useStableBlocks')}
            </label>
          )}
          <p className="text-xs leading-5 text-muted-foreground">
            {draft.identity === 'stable' || upgrade ? t('inlineCards.linkedHint') : t('inlineCards.legacyHint')}
          </p>
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        </div>
      </DsDialogBody>
      <DsDialogFooter>
        <DsButton variant="ghost" disabled={busy} onClick={onClose}>{t('inlineCards.cancel')}</DsButton>
        <DsButton variant="primary" className="h-auto min-h-[var(--button-height)] min-w-0 shrink whitespace-normal py-2 leading-snug lg:h-auto" disabled={!text || busy} onClick={submit}>
          {upgrade ? t('inlineCards.upgradeAndInsert') : t('inlineCards.insert')}
        </DsButton>
      </DsDialogFooter>
    </DsDialog>
  );
}
