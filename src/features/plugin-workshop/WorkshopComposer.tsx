import { useId, useLayoutEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createStore, useStore, type StoreApi } from 'zustand';
import { Info, ShieldChevron, Sparkle } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Textarea } from '@/components/ui/shad/Textarea';
import { cn } from '@/lib/utils';
import type { PluginManagerWorkshop } from '@/features/plugin-manager/workshop';
import { getErrorMessage } from '@/utils/errorUtils';

export interface WorkshopComposerProps {
  workshop?: PluginManagerWorkshop;
  disabled?: boolean;
  safeMode?: boolean;
  disabledReason?: string;
  onDirtyChange?: (dirty: boolean) => void;
}

// The same workshop is hosted by the workbench and by the mobile plugin page.
// Keep its in-flight request with that binding, without storing prompts on disk.
interface WorkshopDraft {
  prompt: string;
  sending: boolean;
  error?: string;
}
const drafts = new WeakMap<PluginManagerWorkshop, StoreApi<WorkshopDraft>>();

function getDraft(workshop?: PluginManagerWorkshop) {
  const existing = workshop && drafts.get(workshop);
  if (existing) return existing;
  const draft = createStore<WorkshopDraft>(() => ({ prompt: '', sending: false }));
  if (workshop) drafts.set(workshop, draft);
  return draft;
}

/** The user's own send action delegates the request; example prompts remain editable drafts. */
export function WorkshopComposer({ workshop, disabled = false, safeMode = false, disabledReason, onDirtyChange }: WorkshopComposerProps) {
  const { t } = useTranslation('plugin_manager');
  const id = useId();
  const statusId = useId();
  const draft = useMemo(() => getDraft(workshop), [workshop]);
  const { prompt, sending, error } = useStore(draft);
  const dirty = prompt.length > 0;
  useLayoutEffect(() => {
    if (!dirty || !onDirtyChange) return;
    onDirtyChange(true);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  const hasSubmit = Boolean(workshop?.onSubmit);
  const canSubmit = !disabled && hasSubmit;
  const inputDisabled = sending || !canSubmit;

  const statusKind: 'safe-mode' | 'disabled' | 'unavailable' | 'submit-unavailable' | null = disabled
    ? (safeMode ? 'safe-mode' : 'disabled')
    : !workshop
      ? 'unavailable'
      : !hasSubmit
        ? 'submit-unavailable'
        : null;

  const statusMessage = statusKind === null
    ? undefined
    : disabled && disabledReason
      ? disabledReason
      : statusKind === 'safe-mode'
        ? t('workshop.composer.safeModeDisabled')
        : statusKind === 'disabled'
          ? t('workshop.composer.disabled')
          : statusKind === 'unavailable'
            ? t('workshop.composer.unavailable')
            : t('workshop.composer.submitUnavailable');

  const submit = async () => {
    const text = prompt.trim();
    if (!text || !workshop?.onSubmit || draft.getState().sending || disabled) return;
    draft.setState({ sending: true, error: undefined });
    try {
      await workshop.onSubmit(text);
      if (draft.getState().prompt.trim() === text) draft.setState({ prompt: '' });
    } catch (cause) {
      const raw = getErrorMessage(cause);
      draft.setState({ error: workshop.describeError?.(raw) ?? raw });
    } finally { draft.setState({ sending: false }); }
  };

  const [focused, setFocused] = useState(false);
  const expanded = focused || prompt.trim().length > 0 || Boolean(error);

  return (
    <form
      className={cn(
        'rounded-xl border border-border/60 bg-background transition-colors',
        expanded ? 'space-y-2.5 p-3' : 'p-2',
      )}
      data-testid="workshop-composer"
      onSubmit={event => { event.preventDefault(); void submit(); }}
    >
      <label htmlFor={id} className="sr-only">{t('workshop.composer.title')}</label>
      {statusMessage ? (
        <div
          id={statusId}
          aria-live="polite"
          data-testid="workshop-composer-status"
          data-reason={statusKind ?? undefined}
          className={cn(
            'mb-2 flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-xs leading-relaxed',
            statusKind === 'safe-mode'
              ? 'border-warning/30 bg-warning/10 text-warning'
              : 'border-border/60 bg-muted/50 text-muted-foreground',
          )}
        >
          {statusKind === 'safe-mode'
            ? <ShieldChevron className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            : <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
          <span className={cn('min-w-0 break-words', statusKind === 'safe-mode' && 'text-foreground/90')}>
            {statusMessage}
          </span>
        </div>
      ) : null}
      <div className={cn('flex gap-2', expanded ? 'flex-col' : 'items-center')}>
        <Textarea
          id={id}
          data-testid="workshop-request"
          value={prompt}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={event => draft.setState({ prompt: event.target.value })}
          placeholder={t('workshop.composer.placeholder')}
          rows={expanded ? 3 : 1}
          disabled={inputDisabled}
          aria-describedby={statusMessage ? statusId : undefined}
          className={cn(
            'min-w-0 flex-1 resize-none border-transparent bg-muted/35 text-sm focus-visible:border-border focus-visible:bg-background',
            !expanded && 'min-h-8 py-1.5',
          )}
          onKeyDown={event => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void submit(); } }}
        />
        <div className={cn('flex items-center gap-3', expanded ? 'flex-wrap justify-between' : 'shrink-0')}>
          {expanded && (
            <p className="max-w-xl text-xs leading-relaxed text-muted-foreground">{t('workshop.composer.description')}</p>
          )}
          <DsButton
            type="submit"
            variant="primary"
            size="sm"
            disabled={!prompt.trim() || !canSubmit || sending}
            aria-describedby={statusMessage ? statusId : undefined}
            data-testid="workshop-submit"
          >
            <Sparkle className="mr-1 size-3.5" aria-hidden="true" />
            {t(sending ? 'workshop.composer.sending' : 'workshop.composer.submit')}
          </DsButton>
        </div>
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </form>
  );
}
