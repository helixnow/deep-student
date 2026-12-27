import React, { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Star } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Checkbox } from '@/components/ui/shad/Checkbox';
import type { VendorConfig } from '@/types';
import { cn } from '@/utils/cn';
import { getModelDisplayLabel } from './builtinVendorDisplay';
import { BulkModelEditDialog } from './BulkModelEditDialog';
import { isModelProfileEnabled } from './modelConverters';
import { planModelFavorites } from './modelFavorites';
import { ModelRemovalDialog } from './ModelRemovalDialog';
import { SettingsVirtualList } from './SettingsVirtualList';
import type { ModelBatchPatch, ModelLibraryActions, ModelRemoval } from './VendorSettingsContext';

interface ModelBatchManagerProps {
  vendor: VendorConfig;
  library: ModelLibraryActions;
  scrollElement: HTMLElement | null;
  busy: boolean;
  onDone: () => void;
}

export function ModelBatchManager({ vendor, library, scrollElement, busy, onDone }: ModelBatchManagerProps) {
  const { t } = useTranslation(['settings', 'common']);
  const [selection, setSelection] = useState<Set<string>>(() => new Set());
  const [editing, setEditing] = useState(false);
  const [removal, setRemoval] = useState<ModelRemoval | null>(null);
  const done = useRef<HTMLButtonElement>(null);
  const action = useRef<HTMLButtonElement | null>(null);
  // Keep selection independent of row order, visibility and virtualized mounts.
  const profiles = library.profiles;
  const selected = profiles.filter(profile => selection.has(profile.id));
  const ids = selected.map(profile => profile.id);
  const all = selected.length > 0 && selected.length === profiles.length;
  const { shouldUnfavorite } = planModelFavorites(profiles, selection, vendor.id);
  const hasEditable = selected.some(profile => !profile.isBuiltin && !profile.isReadOnly);
  const disabled = busy || !selected.length;

  function update(trigger: HTMLButtonElement, patch: ModelBatchPatch) {
    action.current = trigger;
    void library.update(ids, patch);
  }

  // Disabling the toolbar during a save drops keyboard focus in browsers.
  useLayoutEffect(() => {
    if (busy || !action.current) return;
    const trigger = action.current;
    action.current = null;
    if (trigger.isConnected && document.activeElement === document.body) {
      trigger.focus({ preventScroll: true });
    }
  }, [busy]);

  return (
    <div
      className="@container/batch"
      role="group"
      aria-label={t('settings:model_management.manage')}
      aria-busy={busy}
    >
      <div className="sticky top-0 z-10 border-b border-border/50 bg-[color:var(--shell-workspace-panel)] py-2 [@media(max-height:320px)]:static [@media(pointer:coarse)]:[&_button]:!min-h-12 [@media(pointer:coarse)]:[&_button]:!min-w-12">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <DsButton
            autoFocus
            size="sm"
            disabled={busy || !profiles.length}
            onClick={() => setSelection(new Set(all ? [] : profiles.map(profile => profile.id)))}
          >
            {t(all ? 'settings:model_management.none' : 'settings:model_management.all')}
          </DsButton>
          <span role="status" className="text-ui font-medium tabular-nums text-foreground">
            {t('settings:model_management.selected', { count: selected.length, total: profiles.length })}
          </span>
          <DsButton ref={done} size="sm" disabled={busy} className="text-primary" onClick={onDone}>
            {t('settings:model_management.done')}
          </DsButton>
        </div>
        <div className="mt-1 grid grid-cols-6 gap-1 @[460px]/batch:flex @[460px]/batch:flex-wrap [&_button]:col-span-2 [&_button]:px-1 @[460px]/batch:[&_button]:px-3">
          <DsButton size="sm" disabled={disabled} onClick={event => update(event.currentTarget, { enabled: true })}>
            {t('settings:model_management.enable')}
          </DsButton>
          <DsButton size="sm" disabled={disabled} onClick={event => update(event.currentTarget, { enabled: false })}>
            {t('settings:model_management.disable')}
          </DsButton>
          <DsButton size="sm" disabled={disabled} onClick={event => update(event.currentTarget, { isFavorite: !shouldUnfavorite })}>
            {t(shouldUnfavorite ? 'settings:model_management.unfavorite' : 'settings:model_management.favorite')}
          </DsButton>
          <DsButton size="sm" className="!col-span-3" disabled={busy || !hasEditable} onClick={() => setEditing(true)}>
            {t('settings:model_management.edit')}
          </DsButton>
          <DsButton
            size="sm"
            className="!col-span-3 text-destructive hover:text-destructive"
            disabled={busy || !hasEditable}
            onClick={() => setRemoval(library.prepareRemoval(ids))}
          >
            {t('common:actions.delete')}
          </DsButton>
        </div>
      </div>
      {selected.length > 0 && !hasEditable && (
        <p className="py-2 text-ui text-muted-foreground">{t('settings:model_management.protected_hint')}</p>
      )}
      <SettingsVirtualList
        scrollElement={scrollElement}
        threshold={8}
        items={profiles.map(profile => {
          const checked = selection.has(profile.id);
          const label = getModelDisplayLabel(profile.label || profile.model, t);
          return {
            key: profile.id,
            estimateSize: 64,
            render: () => (
              <label className={cn(
                'flex min-h-12 cursor-pointer items-center gap-3 rounded-lg px-4 py-3 hover:bg-muted',
                checked && 'bg-primary/5',
                busy && 'cursor-wait',
              )}>
                <Checkbox
                  className="scroll-mt-48"
                  checked={checked}
                  disabled={busy}
                  onCheckedChange={value => setSelection(previous => {
                    const next = new Set(previous);
                    if (value) next.add(profile.id);
                    else next.delete(profile.id);
                    return next;
                  })}
                />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <span className="text-sm font-medium text-foreground">{label}</span>
                    {profile.isFavorite && <Star weight="fill" className="h-4 w-4 text-warning" aria-label={t('settings:model_management.favorite')} />}
                    {!isModelProfileEnabled(profile) && <span>{t('settings:status.disabled')}</span>}
                    {(profile.isBuiltin || profile.isReadOnly) && <span>{t('settings:model_management.protected')}</span>}
                  </span>
                  {label !== profile.model && (
                    <span className="block font-mono text-xs text-muted-foreground">{profile.model}</span>
                  )}
                </span>
              </label>
            ),
          };
        })}
      />
      <BulkModelEditDialog
        open={editing}
        onOpenChange={setEditing}
        profiles={selected}
        vendor={vendor}
        busy={busy}
        onApply={patch => library.update(ids, patch)}
      />
      <ModelRemovalDialog
        summary={removal}
        busy={busy}
        onCancel={() => setRemoval(null)}
        onConfirm={async () => {
          if (!removal) return;
          const removed = await library.remove(removal);
          // A rejected save can mean assignments changed. Recompute before retrying.
          setRemoval(null);
          if (removed) setSelection(new Set());
        }}
        onExitComplete={() => {
          if (!profiles.length) onDone();
          else if (!selected.length) done.current?.focus({ preventScroll: true });
        }}
      />
    </div>
  );
}
