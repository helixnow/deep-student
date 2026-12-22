import React, { useEffect, useRef, useState } from 'react';
import { CaretDown, Cards, ChatsCircle, CircleNotch, NotePencil, Sparkle } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { Textarea } from '@/components/ui/shad/Textarea';
import { SaveAsNoteFolderPicker, useSaveAsNoteFlow } from '@/shared/notes/useSaveAsNoteFlow';
import { useSelectionTargetSessionId } from '@/shared/selection/SelectionTargetSessionContext';
import { getErrorMessage } from '@/utils/errorUtils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { requestOfficeRewrite } from './officeSelectionRewrite';
import {
  officeSelectionLocation, officeSelectionNote, officeSelectionSource, type OfficeSelection,
} from './officeSelectionSource';

export interface OfficeSelectionActionsProps extends OfficeSelection {
  editing: boolean;
  readOnly?: boolean;
  version?: number;
  selectionAfterInput?: () => Promise<{ selection: string; version: number }>;
  onApply: (original: string, replacement: string) => Promise<void>;
}

function sameCells(before: string, after: string) {
  const rows = before.split(/\r?\n/);
  const changed = after.split(/\r?\n/);
  return rows.length === changed.length &&
    rows.every((row, index) => row.split('\t').length === changed[index].split('\t').length);
}

/** One button in the native toolbar. All actions use the selection frozen when the user opened it. */
export function OfficeSelectionActions({ editing, onApply, readOnly = false, selectionAfterInput, ...current }: OfficeSelectionActionsProps) {
  const { t } = useTranslation(['chatV2', 'learningHub']);
  const label = (key: string) => t(`learningHub:officeSelection.${key}`);
  const targetSessionId = useSelectionTargetSessionId();
  const save = useSaveAsNoteFlow({ openSource: 'office-selection' });
  const [snapshot, setSnapshot] = useState<typeof current>();
  const [instruction, setInstruction] = useState('');
  const [replacement, setReplacement] = useState<string>();
  const [pending, setPending] = useState<'ask' | 'cards' | 'rewrite' | 'apply'>();
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const focusPreview = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const passage = snapshot ?? current;
  const text = passage.selection;
  const changed = passage.resourceId !== current.resourceId || passage.fileName !== current.fileName ||
    passage.format !== current.format || passage.part !== current.part ||
    passage.locator !== current.locator || passage.version !== current.version || text !== current.selection;

  const stop = () => {
    request.current?.abort();
    request.current = null;
    setPending(undefined);
  };
  const setOpen = (open: boolean) => {
    if (pending === 'apply' || pending === 'ask' || pending === 'cards') return;
    stop();
    if (open && selectionAfterInput) {
      void selectionAfterInput().then(passage => setSnapshot({ ...current, ...passage }));
    } else {
      setSnapshot(open ? current : undefined);
    }
    setError('');
    setInstruction('');
    setReplacement(undefined);
  };
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if ((changed || readOnly) && pending === 'rewrite') stop();
    if (readOnly) setReplacement(undefined);
  }, [changed, readOnly, pending]);
  useEffect(() => {
    if (!snapshot || !text.trim()) return;
    if (replacement !== undefined) focusPreview.current?.focus({ preventScroll: true });
    else if (!pending && window.matchMedia?.('(pointer: fine)')?.matches) field.current?.focus({ preventScroll: true });
  }, [snapshot, replacement, text, pending]);

  const finish = () => {
    setSnapshot(undefined);
    trigger.current?.focus({ preventScroll: true });
  };
  const learn = async (action: 'ask' | 'cards') => {
    if (!snapshot || pending || changed) return;
    setPending(action);
    setError('');
    try {
      const chat = await import('@/features/chat');
      if (action === 'ask') {
        if (text.length > chat.MAX_SELECTION_TEXT_CHARS) {
          setError(label('tooLong'));
          return;
        }
        const result = await chat.selectionToChat({
          text, targetSessionId, source: officeSelectionSource(passage),
        });
        if (result.success) finish();
      } else {
        const result = await chat.generateCardsFromSelection({
          selectedText: text, t,
          sourceRef: passage.resourceId ? {
            kind: 'resource', id: passage.resourceId, title: passage.fileName, quote: text.slice(0, 120),
          } : undefined,
        });
        if (result.ok) finish();
      }
    } catch (reason) {
      setError(getErrorMessage(reason));
    } finally {
      setPending(undefined);
    }
  };

  const rewrite = async () => {
    if (readOnly || !snapshot || pending || changed || !instruction.trim()) return;
    const controller = new AbortController();
    request.current = controller;
    setPending('rewrite');
    setError('');
    try {
      const next = await requestOfficeRewrite({ instruction, text, format: passage.format }, controller.signal);
      if (controller.signal.aborted) return;
      if (!next) setError(label('invalid'));
      else if (next === text) setError(label('same'));
      else if (passage.format === 'xlsx' && !sameCells(text, next)) setError(label('shape'));
      else setReplacement(next);
    } catch (reason) {
      if (!controller.signal.aborted) setError(getErrorMessage(reason));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending(undefined);
      }
    }
  };

  const apply = async () => {
    if (readOnly || !snapshot || !replacement || pending || changed) return;
    setPending('apply');
    setError('');
    try {
      // The editor rechecks its live selection and performs the native edit in one transaction.
      await onApply(text, replacement);
      finish();
    } catch (reason) {
      setError(getErrorMessage(reason));
    } finally {
      setPending(undefined);
    }
  };
  const disabled = Boolean(pending || changed);
  const location = officeSelectionLocation(passage);
  const excerptClass = 'whitespace-pre-wrap [overflow-wrap:anywhere] text-sm leading-relaxed select-text';
  return (
    <>
      <Popover open={Boolean(snapshot)} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <DsButton ref={trigger} size="sm" variant="ghost" aria-label={label('actions')} aria-haspopup="dialog"
            data-testid="office-selection-actions" className="shrink-0 gap-1 px-2 text-xs"
            onMouseDown={event => event.preventDefault()}>
            <Sparkle size={15} aria-hidden />
            <span className="hidden [@container_(min-width:420px)]:inline">{label('trigger')}</span>
            <CaretDown size={12} aria-hidden />
          </DsButton>
        </PopoverTrigger>
        <PopoverContent side="bottom" align="end" fitToTriggerSide collisionPadding={16}
          aria-label={label('actions')} data-testid="office-selection-panel"
          className="flex max-h-[min(72dvh,32rem,var(--popover-available-height,100dvh))] w-[23rem] max-w-[calc(100vw-32px)] flex-col gap-2.5 overscroll-contain p-3 shadow-lg">
          {!text.trim() ? <p className="text-sm text-muted-foreground">{label('empty')}</p> : (
            <>
              <div className="flex min-w-0 shrink-0 items-center gap-2 text-xs text-muted-foreground">
                <span className="min-w-0 flex-1 truncate" title={passage.fileName}>{passage.fileName}</span>
                <span className="max-w-[58%] truncate tabular-nums text-foreground" title={location}>{location}</span>
              </div>
              {readOnly || replacement === undefined ? (
                <>
                  <p className="line-clamp-2 shrink-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{text}</p>
                  <div className={`flex shrink-0 items-center gap-1${readOnly ? '' : ' border-b border-border/50 pb-2'}`}>
                    <DsButton size="sm" variant="ghost" className="min-w-0 flex-1 gap-1 !px-1 text-xs"
                      disabled={disabled} onClick={() => void learn('ask')}>
                      <ChatsCircle size={15} aria-hidden />{label('ask')}
                    </DsButton>
                    <DsButton size="sm" variant="ghost" className="min-w-0 flex-1 gap-1 !px-1 text-xs"
                      disabled={disabled || save.isSaving} onClick={() => {
                        finish();
                        save.start(officeSelectionNote(passage));
                      }}>
                      <NotePencil size={15} aria-hidden />{label('note')}
                    </DsButton>
                    <DsButton size="sm" variant="ghost" className="min-w-0 flex-1 gap-1 !px-1 text-xs"
                      disabled={disabled} onClick={() => void learn('cards')}>
                      <Cards size={15} aria-hidden />{label('cards')}
                    </DsButton>
                  </div>
                  {!readOnly && <label className="flex shrink-0 flex-col gap-1.5 text-xs font-medium">
                    {label('rewrite')}
                    <Textarea ref={field} rows={2} value={instruction} aria-label={label('instruction')}
                      placeholder={label('placeholder')} className="min-h-16 resize-none text-sm font-normal"
                      disabled={disabled} onChange={event => {
                        setInstruction(event.target.value);
                        setError('');
                      }} onKeyDown={event => {
                        if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || isComposingKeyEvent(event)) return;
                        event.preventDefault();
                        void rewrite();
                      }} />
                  </label>}
                </>
              ) : (
                <div className="min-h-0 space-y-2 overflow-auto overscroll-contain" data-testid="office-rewrite-review">
                  <h4 className="text-xs font-medium text-muted-foreground">{label('before')}</h4>
                  <p className={excerptClass}>{text}</p>
                  <h4 tabIndex={-1} ref={focusPreview} className="border-t border-border/50 pt-2 text-xs font-medium text-primary">{label('after')}</h4>
                  <p className={excerptClass}>{replacement}</p>
                </div>
              )}
              {(changed || error) && <p role="alert" className="shrink-0 text-xs text-destructive [overflow-wrap:anywhere]">
                {changed ? label('changed') : error}
              </p>}
              {!readOnly && <div className="flex shrink-0 items-center justify-end gap-2">
                {replacement !== undefined ? (
                  <>
                    <DsButton size="sm" variant="ghost" disabled={Boolean(pending)}
                      onClick={() => { setReplacement(undefined); setError(''); }}>{label('reject')}</DsButton>
                    <DsButton size="sm" variant="primary" disabled={disabled} onClick={() => void apply()}>
                      {label(pending === 'apply' ? 'applying' : editing ? 'apply' : 'editAndApply')}
                    </DsButton>
                  </>
                ) : pending === 'rewrite' ? (
                  <>
                    <span role="status" className="mr-auto flex items-center gap-1 text-xs text-muted-foreground">
                      <CircleNotch size={14} className="animate-spin motion-reduce:animate-none" aria-hidden />{label('generating')}
                    </span>
                    <DsButton size="sm" variant="ghost" onClick={stop}>{label('cancel')}</DsButton>
                  </>
                ) : (
                  <DsButton size="sm" variant="primary" disabled={disabled || !instruction.trim()}
                    onClick={() => void rewrite()}>{label('preview')}</DsButton>
                )}
              </div>}
            </>
          )}
        </PopoverContent>
      </Popover>
      <SaveAsNoteFolderPicker {...save.pickerProps} />
    </>
  );
}
