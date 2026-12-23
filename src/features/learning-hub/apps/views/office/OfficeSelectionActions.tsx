import React, { useEffect, useRef, useState } from 'react';
import { CaretDown, Cards, ChatsCircle, Check, CircleNotch, Copy, NotePencil, Sparkle } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { Textarea } from '@/components/ui/shad/Textarea';
import { SaveAsNoteFolderPicker, useSaveAsNoteFlow } from '@/shared/notes/useSaveAsNoteFlow';
import { useSelectionTargetSessionId } from '@/shared/selection/SelectionTargetSessionContext';
import { getErrorMessage } from '@/utils/errorUtils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { splitFilenameForMiddleEllipsis } from '@/utils/splitFilenameForMiddleEllipsis';
import { requestOfficeRewrite, sameCells } from './officeSelectionRewrite';
import {
  officeSelectionCardSource, officeSelectionLocation, officeSelectionNote, officeSelectionSource, type OfficeSelection,
} from './officeSelectionSource';

export interface OfficeSelectionActionsProps extends OfficeSelection {
  editing: boolean;
  readOnly?: boolean;
  version?: number;
  selectionAfterInput?: () => Promise<{ selection: string; version: number } & Partial<Pick<OfficeSelection, 'part' | 'partName' | 'params'>>>;
  onLightweight?: () => void;
  onApply: (original: string, replacement: string) => Promise<void>;
}

type Action = 'read' | 'ask' | 'cards' | 'copy' | 'rewrite' | 'apply';

/** One button in the native toolbar. All actions use the selection frozen when the user opened it. */
export function OfficeSelectionActions({ editing, onApply, readOnly = false, selectionAfterInput, onLightweight, ...current }: OfficeSelectionActionsProps) {
  const { t } = useTranslation(['chatV2', 'learningHub']);
  const label = (key: string) => t(`learningHub:officeSelection.${key}`);
  const targetSessionId = useSelectionTargetSessionId();
  const save = useSaveAsNoteFlow({ openSource: 'office-selection' });
  const [visible, setVisible] = useState(false);
  const [snapshot, setSnapshot] = useState<typeof current & { targetSessionId?: string }>();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [replacement, setReplacement] = useState<string>();
  const [pending, setPending] = useState<Action>();
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const focusPreview = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const passage = snapshot ?? current;
  const text = passage.selection;
  const changed = Boolean(snapshot && (snapshot.targetSessionId !== targetSessionId ||
    passage.resourceId !== current.resourceId || passage.fileName !== current.fileName ||
    passage.format !== current.format || (!passage.params?.rect && (passage.part !== current.part || passage.partName !== current.partName)) ||
    passage.locator !== current.locator || passage.version !== current.version || text !== current.selection));

  const begin = (action: Action) => {
    const controller = new AbortController();
    request.current = controller;
    setPending(action);
    setError('');
    setCopied(false);
    return controller;
  };
  const end = (controller: AbortController) => {
    if (request.current !== controller) return;
    request.current = null;
    setPending(undefined);
  };
  const stop = () => {
    request.current?.abort();
    request.current = null;
    setPending(undefined);
  };
  const read = async () => {
    const controller = begin('read');
    try {
      // A final drag input can still be waiting on the native paint queue.
      const settled = selectionAfterInput ? await selectionAfterInput() : current;
      if (!controller.signal.aborted) setSnapshot({ ...current, ...settled, targetSessionId });
    } catch (reason) {
      if (!controller.signal.aborted) setError(getErrorMessage(reason) || label('readFailed'));
    } finally {
      end(controller);
    }
  };
  const setOpen = (open: boolean) => {
    if (pending === 'apply') return;
    stop();
    setVisible(open);
    if (!open) return;
    setSnapshot(undefined);
    setExpanded(false);
    setError('');
    setInstruction('');
    setReplacement(undefined);
    void read();
  };
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (changed && pending && pending !== 'read' && pending !== 'apply') stop();
    if (readOnly && pending === 'rewrite') stop();
    if (readOnly) setReplacement(undefined);
  }, [changed, readOnly, pending]);
  useEffect(() => {
    if (!visible || !snapshot || !text.trim() || changed) return;
    if (replacement !== undefined) focusPreview.current?.focus({ preventScroll: true });
    else if (window.matchMedia?.('(pointer: fine)')?.matches) field.current?.focus({ preventScroll: true });
  }, [visible, snapshot, replacement, text, changed]);

  const finish = () => {
    setVisible(false);
    trigger.current?.focus({ preventScroll: true });
  };
  const copy = async () => {
    if (!snapshot || request.current || changed) return;
    const controller = begin('copy');
    try {
      const success = await copyTextToClipboard(replacement ?? text);
      if (controller.signal.aborted) return;
      if (success) setCopied(true);
      else setError(label('copyFailed'));
    } catch {
      if (!controller.signal.aborted) setError(label('copyFailed'));
    } finally {
      end(controller);
    }
  };
  const learn = async (action: 'ask' | 'cards') => {
    if (!snapshot || request.current || changed) return;
    const controller = begin(action);
    try {
      const chat = await import('@/features/chat');
      if (controller.signal.aborted) return;
      if (action === 'ask') {
        if (text.length > chat.MAX_SELECTION_TEXT_CHARS) {
          setError(label('tooLong'));
          return;
        }
        const result = await chat.selectionToChat({
          text, targetSessionId, source: officeSelectionSource(passage),
        });
        if (controller.signal.aborted) return;
        if (result.success) finish();
        else setError(result.error || label('attachFailed'));
      } else {
        const result = await chat.generateCardsFromSelection({
          selectedText: text, t,
          sourceRef: officeSelectionCardSource(passage),
        });
        if (controller.signal.aborted) return;
        if (result.ok === false) setError(result.error || label(result.reason === 'too_short' ? 'tooShort' : 'cardsFailed'));
        else finish();
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(getErrorMessage(reason));
    } finally {
      end(controller);
    }
  };

  const rewrite = async () => {
    if (readOnly || !snapshot || request.current || changed || !instruction.trim()) return;
    const controller = begin('rewrite');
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
      end(controller);
    }
  };

  const apply = async () => {
    if (readOnly || !snapshot || !replacement || request.current || changed) return;
    const controller = begin('apply');
    try {
      // The editor rechecks its live selection and performs the native edit in one transaction.
      await onApply(text, replacement);
      if (!controller.signal.aborted) finish();
    } catch (reason) {
      if (!controller.signal.aborted) setError(getErrorMessage(reason));
    } finally {
      end(controller);
    }
  };
  const disabled = Boolean(pending || changed);
  const location = officeSelectionLocation(passage);
  const filename = splitFilenameForMiddleEllipsis(passage.fileName);
  const copyLabel = label(copied ? 'copied' : replacement !== undefined ? 'copyResult' : 'copy');
  const excerptClass = 'whitespace-pre-wrap [overflow-wrap:anywhere] text-sm leading-relaxed select-text';
  const wordHint = passage.format === 'docx' && (
    <div className="text-xs leading-relaxed text-muted-foreground">
      <p>{label(text.trim() ? 'wordHint' : 'wordEmpty')}</p>
      {onLightweight && (
        <DsButton size="sm" variant="ghost" className="!px-0 text-xs text-primary underline" onClick={() => { finish(); onLightweight(); }}>
          {t('learningHub:officeEditor.lightweight')}
        </DsButton>
      )}
    </div>
  );
  return (
    <>
      <Popover open={visible} onOpenChange={setOpen}>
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
          className="@container flex max-h-[min(72dvh,32rem,var(--popover-available-height,100dvh))] w-[23rem] max-w-[calc(100vw-32px)] flex-col gap-2 overscroll-contain p-3 shadow-lg">
          {!snapshot ? (
            error ? (
              <div className="flex items-center justify-between gap-2">
                <p role="alert" className="min-w-0 text-sm text-destructive [overflow-wrap:anywhere]">{error}</p>
                <DsButton size="sm" variant="ghost" onClick={() => void read()}>{label('retry')}</DsButton>
              </div>
            ) : <p role="status" className="text-sm text-muted-foreground">{label('reading')}</p>
          ) : !text.trim() ? wordHint || <p className="text-sm text-muted-foreground">{label('empty')}</p> : (
            <>
              <div className="flex min-w-0 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                <DsButton variant="ghost" size="sm" className="min-w-0 !shrink flex-1 !justify-start !px-0 text-xs"
                  aria-expanded={expanded} aria-label={`${passage.fileName} · ${location}`}
                  onClick={() => setExpanded(value => !value)}>
                  <span className="flex min-w-0 flex-1">
                    <span className="min-w-0 truncate">{filename?.head ?? passage.fileName}</span>
                    {filename && <span className="shrink-0">{filename.tail}</span>}
                  </span>
                  <span className="max-w-[52%] truncate tabular-nums text-foreground">{location}</span>
                  <CaretDown size={12} aria-hidden className={expanded ? 'rotate-180' : undefined} />
                </DsButton>
                <DsButton size="icon" iconOnly variant="ghost" aria-label={copyLabel} title={copyLabel}
                  className="shrink-0 lg:h-8 lg:w-8" disabled={disabled} onClick={() => void copy()}>
                  {copied ? <Check size={16} className="text-success" aria-hidden /> : <Copy size={16} aria-hidden />}
                </DsButton>
                <span role="status" className="sr-only">{copied ? copyLabel : ''}</span>
              </div>
              {expanded && <p className="max-h-16 overflow-auto text-xs text-muted-foreground [overflow-wrap:anywhere]">{passage.fileName} · {location}</p>}
              {readOnly || replacement === undefined ? (
                <div className="min-h-0 space-y-2 overflow-auto overscroll-contain">
                  <p className={expanded ? excerptClass : `line-clamp-2 ${excerptClass}`}>{text}</p>
                  {wordHint}
                  <div className={`flex shrink-0 items-center gap-1${readOnly ? '' : ' border-b border-border/50 pb-2'}`}>
                    <DsButton size="sm" variant="ghost" className="min-w-0 flex-1 gap-1 !px-1 text-xs"
                      disabled={disabled} onClick={() => void learn('ask')}>
                      {pending === 'ask' ? <CircleNotch size={15} className="animate-spin motion-reduce:animate-none" aria-hidden />
                        : <ChatsCircle size={15} className="hidden @[310px]:inline" aria-hidden />}{label('ask')}
                    </DsButton>
                    <DsButton size="sm" variant="ghost" className="min-w-0 flex-1 gap-1 !px-1 text-xs"
                      disabled={disabled || save.isSaving} onClick={() => {
                        finish();
                        save.start(officeSelectionNote(passage));
                      }}>
                      <NotePencil size={15} className="hidden @[310px]:inline" aria-hidden />{label('note')}
                    </DsButton>
                    <DsButton size="sm" variant="ghost" className="min-w-0 flex-1 gap-1 !px-1 text-xs"
                      disabled={disabled} onClick={() => void learn('cards')}>
                      {pending === 'cards' ? <CircleNotch size={15} className="animate-spin motion-reduce:animate-none" aria-hidden />
                        : <Cards size={15} className="hidden @[310px]:inline" aria-hidden />}{label('cards')}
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
                </div>
              ) : (
                <div className="grid min-h-0 grid-rows-2 gap-2" data-testid="office-rewrite-review">
                  <section className="flex min-h-0 flex-col gap-1">
                    <h4 className="text-xs font-medium text-muted-foreground">{label('before')}</h4>
                    <p tabIndex={0} className={`min-h-0 overflow-auto overscroll-contain ${excerptClass}`}>{text}</p>
                  </section>
                  <section className="flex min-h-0 flex-col gap-1 border-t border-border/50 pt-2">
                    <h4 tabIndex={-1} ref={focusPreview} className="text-xs font-medium text-primary">{label('after')}</h4>
                    <p tabIndex={0} className={`min-h-0 overflow-auto overscroll-contain ${excerptClass}`}>{replacement}</p>
                  </section>
                </div>
              )}
              {(changed || error) && pending !== 'apply' && <p role="alert" className="max-h-20 shrink-0 overflow-y-auto text-xs text-destructive [overflow-wrap:anywhere]">
                {changed ? label('changed') : error}
              </p>}
              {!readOnly && <div className="flex shrink-0 items-center justify-end gap-2">
                {replacement !== undefined ? (
                  <>
                    <DsButton size="sm" variant="ghost" disabled={Boolean(pending)}
                      onClick={() => { setReplacement(undefined); setCopied(false); setError(''); }}>{label('reject')}</DsButton>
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
