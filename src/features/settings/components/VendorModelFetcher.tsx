import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, DownloadSimple, LockSimple, MagnifyingGlass, Minus, Spinner, Stack } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { ProviderIcon } from '@/components/ui/ProviderIcon';
import { Input } from '@/components/ui/shad/Input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { cn } from '@/lib/utils';
import { getModelDisplayLabel } from './builtinVendorDisplay';
import { groupByModelFamily } from './modelFamily';
import { ModelRemovalDialog } from './ModelRemovalDialog';
import { SettingsVirtualList, type SettingsVirtualItem } from './SettingsVirtualList';
import type { ModelLibraryActions, ModelRemoval } from './VendorSettingsContext';
import { fetchModelsFromVendor, formatVendorModelFetchError } from './vendorModelService';
import type { FetchedModel, VendorModelAddPayload } from './vendorModelService';
import type { ModelProfile, VendorConfig } from '@/types';

/** Codex OAuth requires a native authenticated transport, not the generic API-key fetcher. */
export function supportsModelFetching(providerType?: string | null): boolean {
  return providerType?.trim().toLowerCase() !== 'openai_codex';
}

interface VendorModelFetcherProps {
  vendor: VendorConfig;
  existingModelIds: string[];
  existingProfiles?: ModelProfile[];
  modelLibrary?: ModelLibraryActions;
  autoFetch?: number;
  onAddModels: (vendor: VendorConfig, models: VendorModelAddPayload[]) => Promise<void>;
}

const modelKey = (id: string) => id.trim().toLowerCase();

function distinctModels(models: FetchedModel[]) {
  const seen = new Set<string>();
  const unique: FetchedModel[] = [];
  for (const model of models) {
    const id = typeof model?.id === 'string' ? model.id.trim() : '';
    if (!id || seen.has(modelKey(id))) continue;
    seen.add(modelKey(id));
    unique.push({ ...model, id, label: typeof model.label === 'string' ? model.label.trim() || id : id });
  }
  return unique;
}

function toggleItems(current: Set<string>, ids: string[], checked: boolean) {
  const next = new Set(current);
  for (const id of ids) {
    if (checked) next.add(id);
    else next.delete(id);
  }
  return next;
}

function Choice({ checked, disabled, label, onChange, children, className }: {
  checked: boolean | 'mixed';
  disabled: boolean;
  label?: string;
  onChange: (checked: boolean) => void;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <DsButton
      variant="ghost" size="sm" role="checkbox" aria-checked={checked} aria-label={label}
      disabled={disabled} onClick={() => onChange(checked !== true)}
      className={cn('!h-auto min-h-[var(--touch-target-size)] !justify-start !whitespace-normal text-left !text-ui !leading-snug [@media(pointer:fine)]:min-h-9', className)}
    >
      <span aria-hidden="true" className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded border [&_svg]:!size-3',
        checked ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/70 bg-background'
      )}>
        {checked === 'mixed' ? <Minus size={12} weight="bold" /> : checked && <Check size={12} weight="bold" />}
      </span>
      {children}
    </DsButton>
  );
}

function ModelIdentity({ id, label }: Pick<FetchedModel, 'id' | 'label'>) {
  return (
    <>
      <ProviderIcon modelId={id} size={16} showTooltip={false} variant="color" />
      <span className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]">
        {label && label !== id && <span className="block text-foreground">{label}</span>}
        <span className={cn('block font-mono', label !== id && 'text-muted-foreground')}>{id}</span>
      </span>
    </>
  );
}

type Changes = { additions: VendorModelAddPayload[]; removal?: ModelRemoval };

export function VendorModelFetcher({
  vendor, existingModelIds, existingProfiles = [], modelLibrary, autoFetch = 0, onAddModels,
}: VendorModelFetcherProps) {
  const { t } = useTranslation(['settings', 'common']);
  const [models, setModels] = useState<FetchedModel[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState('');
  const [search, setSearch] = useState('');
  const [imported, setImported] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [removed, setRemoved] = useState<Set<string>>(() => new Set());
  const [confirming, setConfirming] = useState<Changes | null>(null);
  const [saving, setSaving] = useState(false);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const generation = useRef(0);
  const requested = useRef(false);
  const savingRef = useRef(false);

  const keys = [vendor.apiKey ?? '', ...(vendor.apiKeys ?? [])].map(key => key.trim()).filter(Boolean);
  // Native credentials may be masked; the provider command resolves them itself.
  const keyless = vendor.authMode === 'none' || vendor.noApiKey === true;
  const fallbackKey = keyless ? '' : keys.find(key => !/^\*+$/.test(key)) ?? '';
  const hasKey = keyless || keys.length > 0;
  const setupHint = !vendor.baseUrl?.trim()
    ? t('settings:vendor_model_fetcher.need_base_url')
    : !hasKey ? t('settings:vendor_model_fetcher.need_api_key') : null;

  // A saved provider ID can outlive its account. Never restore a directory
  // cached by ID alone or accept a late response from an earlier connection.
  // With masked credentials a backup key change can be visible only as a count.
  useLayoutEffect(() => {
    const active = generation.current;
    requested.current = false;
    savingRef.current = false;
    setModels(null);
    setLoading(false);
    setFetchError('');
    setSelected(new Set());
    setRemoved(new Set());
    setSearch('');
    setImported(false);
    setConfirming(null);
    setSaving(false);
    return () => { generation.current = active + 1; };
  }, [vendor.id, vendor.baseUrl, vendor.providerType, vendor.authMode, vendor.noApiKey,
    vendor.apiKey, keys.length, fallbackKey, autoFetch]);

  const refresh = useCallback(async (automatic: boolean) => {
    requested.current = true;
    const current = generation.current;
    setLoading(true);
    setFetchError('');
    try {
      const list = distinctModels(await fetchModelsFromVendor(vendor, fallbackKey));
      if (current !== generation.current) return;
      setModels(list);
      const ids = new Set(list.map(model => model.id));
      setSelected(previous => new Set([...previous].filter(id => ids.has(id))));
      if (!automatic) showGlobalNotification('success', t('settings:vendor_model_fetcher.fetch_success', { count: list.length }));
    } catch (error) {
      if (current !== generation.current) return;
      const detail = formatVendorModelFetchError(error, t);
      debugLog.warn('[VendorModelFetcher] ' + detail);
      const message = t('settings:vendor_model_fetcher.fetch_failed', { error: detail });
      setFetchError(message);
      if (!automatic) showGlobalNotification('error', message);
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, [vendor, fallbackKey, t]);

  useEffect(() => {
    if (!autoFetch || setupHint || requested.current) return;
    const timer = window.setTimeout(() => {
      if (!requested.current) void refresh(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [autoFetch, setupHint, refresh]);

  useEffect(() => {
    if (viewport) viewport.scrollTop = 0;
  }, [viewport, imported, search]);

  const profiles = existingProfiles.filter(profile => profile.vendorId === vendor.id);
  const existing = new Set([...existingModelIds, ...profiles.map(p => p.model)].map(modelKey));
  const available = (models ?? []).filter(model => !existing.has(modelKey(model.id)));
  const query = search.trim().toLowerCase();
  const matches = (id: string, label: string) => !query || modelKey(id).includes(query) || label.toLowerCase().includes(query);
  const visible = available.filter(model => matches(model.id, model.label));
  const groups = groupByModelFamily(visible, model => model.id);
  const pendingAdd = available.filter(model => selected.has(model.id));
  const pendingRemove = profiles.filter(p => !p.isBuiltin && !p.isReadOnly && removed.has(p.id));
  const dirty = pendingAdd.length + pendingRemove.length > 0;
  const busy = loading || saving;
  const current = profiles.map(profile => ({
    key: profile.id, id: profile.model, label: getModelDisplayLabel(profile.label || profile.model, t),
    locked: !modelLibrary || !!profile.isBuiltin || !!profile.isReadOnly,
  }));
  if (!existingProfiles.length) {
    for (const model of models ?? []) {
      if (existing.has(modelKey(model.id))) current.push({ key: model.id, id: model.id, label: model.label, locked: true });
    }
  }
  const visibleCurrent = current.filter(model => matches(model.id, model.label));

  async function commit({ additions, removal }: Changes) {
    if (savingRef.current || (!additions.length && !removal)) return;
    const currentGeneration = generation.current;
    savingRef.current = true;
    setSaving(true);
    try {
      if (removal) {
        if (!modelLibrary) return;
        await modelLibrary.sync(additions, removal);
      } else if (modelLibrary) {
        await modelLibrary.sync(additions);
      } else {
        await onAddModels(vendor, additions);
      }
      if (currentGeneration !== generation.current) return;
      setSelected(previous => toggleItems(previous, additions.map(item => item.modelId), false));
      if (removal) setRemoved(new Set());
      showGlobalNotification('success', removal
        ? t('settings:vendor_model_import.success', { add: additions.length, remove: removal.profileIds.length })
        : t('settings:vendor_model_fetcher.add_success', { count: additions.length }));
    } catch (error) {
      if (currentGeneration === generation.current) {
        showGlobalNotification('error', t('settings:vendor_model_import.failed', { error: formatVendorModelFetchError(error, t) }));
      }
    } finally {
      if (currentGeneration === generation.current) {
        savingRef.current = false;
        setSaving(false);
        setConfirming(null);
      }
    }
  }

  function submit(allVisible = false) {
    if (busy || confirming) return;
    const additions = (allVisible ? visible : pendingAdd).map(({ id, label, contextWindow, maxOutputTokens }) =>
      ({ modelId: id, label, contextWindow, maxOutputTokens }));
    // The add-all shortcut is additive only, even if another tab has pending removals.
    if (!allVisible && pendingRemove.length && modelLibrary) {
      const removal = modelLibrary.prepareRemoval(pendingRemove.map(profile => profile.id));
      setConfirming({ additions, removal });
      return;
    }
    void commit({ additions });
  }

  function selectGroup(list: FetchedModel[], label: string, family?: string) {
    const count = list.filter(model => selected.has(model.id)).length;
    return (
      <Choice
        checked={count === list.length ? true : count ? 'mixed' : false}
        disabled={busy} label={family ? t('settings:vendor_model_import.family', { family }) : label}
        onChange={checked => setSelected(previous => toggleItems(previous, list.map(model => model.id), checked))}
        className={family ? 'w-full rounded-none bg-muted/50 px-3 py-1 font-medium' : 'px-1'}
      >
        {label}
        {family && <span className="ml-auto tabular-nums text-muted-foreground">{count} / {list.length}</span>}
      </Choice>
    );
  }

  const rows: SettingsVirtualItem[] = [];
  if (imported) {
    for (const model of visibleCurrent) {
      const deleting = !model.locked && removed.has(model.key);
      rows.push({
        key: 'existing:' + model.key, estimateSize: 48,
        render: () => (
          <Choice checked={!deleting} disabled={busy || model.locked}
            className={cn('w-full rounded-none px-3 py-2 font-normal', model.locked && 'disabled:opacity-100', deleting && 'bg-destructive/5')}
            onChange={checked => setRemoved(previous => toggleItems(previous, [model.key], !checked))}>
            <ModelIdentity id={model.id} label={model.label} />
            {model.locked && <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
              <LockSimple size={14} aria-hidden="true" />{t('settings:vendor_model_import.protected')}
            </span>}
            {deleting && <span className="shrink-0 text-[color:color-mix(in_srgb,hsl(var(--destructive))_50%,hsl(var(--foreground)))]">{t('settings:vendor_model_import.pending_remove')}</span>}
          </Choice>
        ),
      });
    }
  } else {
    for (const { family, items } of groups) {
      const name = family.id === 'other' ? t('settings:vendor_model_import.other') : family.label;
      rows.push({ key: 'family:' + family.id, estimateSize: 40, render: () => selectGroup(items, name, name) });
      for (const model of items) {
        const checked = selected.has(model.id);
        rows.push({
          key: 'new:' + model.id, estimateSize: 48,
          render: () => (
            <Choice checked={checked} disabled={busy}
              className={cn('w-full rounded-none px-3 py-2 font-normal', checked && 'bg-primary/5')}
              onChange={next => setSelected(previous => toggleItems(previous, [model.id], next))}>
              <ModelIdentity id={model.id} label={model.label} />
            </Choice>
          ),
        });
      }
    }
  }

  const showList = !setupHint && (!!models?.length || current.length > 0);
  function emptyMessage() {
    if (imported || query) return t('settings:vendor_model_fetcher.no_match');
    if (loading) return t('settings:vendor_model_fetcher.fetching');
    if (!models) return t('settings:vendor_model_fetcher.click_fetch');
    return t(models.length ? 'settings:vendor_model_import.all_imported' : 'settings:vendor_model_fetcher.empty_result');
  }
  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-background">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        {showList ? (
          <div className="relative min-w-0 flex-[1_1_8rem]">
            <MagnifyingGlass aria-hidden="true" size={15} className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <Input type="search" value={search} onChange={event => setSearch(event.target.value)}
              placeholder={t('settings:vendor_model_fetcher.search_placeholder')}
              aria-label={t('settings:vendor_model_fetcher.search_placeholder')}
              className="pl-8 placeholder:!text-muted-foreground" />
          </div>
        ) : (
          <p className="min-w-0 flex-[1_1_8rem] text-xs text-muted-foreground">
            {setupHint || (!fetchError && !loading && t(models ? 'settings:vendor_model_fetcher.empty_result' : 'settings:vendor_model_fetcher.click_fetch'))}
          </p>
        )}
        {!setupHint && (
          <DsButton variant="outline" size="sm" onClick={() => void refresh(false)} disabled={busy}>
            {loading ? <Spinner size={14} className="motion-safe:animate-spin" /> : <DownloadSimple size={14} aria-hidden="true" />}
            {t(loading ? 'settings:vendor_model_fetcher.fetching' : models ? 'settings:vendor_model_fetcher.refresh' : 'settings:vendor_model_fetcher.fetch_button')}
          </DsButton>
        )}
      </div>
      {fetchError && <div role="alert" data-testid="vendor-model-fetcher-error"
        className="break-words border-l-2 border-destructive bg-destructive/5 px-3 py-2 text-ui text-foreground [overflow-wrap:anywhere]">{fetchError}</div>}

      {showList && (
        <>
          <div role="group" aria-label={t('settings:vendor_model_import.sections')}
            className="flex flex-wrap items-center gap-1 border-y border-border/60 px-2 py-1">
            {[false, true].map(active => (
              <DsButton key={String(active)} variant="ghost" size="sm" aria-pressed={active === imported}
                className="min-w-0 whitespace-normal aria-pressed:bg-muted aria-pressed:text-foreground"
                onClick={() => setImported(active)}>
                {t(active ? 'settings:vendor_model_import.imported' : 'settings:vendor_model_import.available',
                  { count: active ? visibleCurrent.length : visible.length })}
              </DsButton>
            ))}
            {models && <span className="ml-auto flex items-center gap-1 px-1 text-xs tabular-nums text-muted-foreground">
              <Stack className="h-3 w-3" aria-hidden="true" />
              {t('settings:vendor_model_fetcher.model_count', { count: models.length })}
            </span>}
          </div>
          {!imported && visible.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-1 px-2 py-1">
              {selectGroup(visible, t('settings:vendor_model_import.select_current'))}
              <DsButton variant="outline" size="sm" disabled={busy} onClick={() => submit(true)}>
                {t('settings:vendor_model_fetcher.add_all_new', { count: visible.length })}
              </DsButton>
            </div>
          )}
          {imported && <p className="px-3 py-2 text-xs text-muted-foreground">{t('settings:vendor_model_import.uncheck')}</p>}
          <ScrollArea className="h-60" viewportRef={setViewport} viewportClassName="overscroll-contain">
            {rows.length ? (
              <SettingsVirtualList items={rows} scrollElement={viewport} threshold={50} />
            ) : (
              <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                {emptyMessage()}
              </p>
            )}
          </ScrollArea>
          <div className="flex flex-wrap items-center justify-end gap-1 border-t border-border px-3 py-2">
            <span role="status" className="mr-auto text-xs tabular-nums text-muted-foreground">
              {dirty ? t('settings:vendor_model_import.summary', { add: pendingAdd.length, remove: pendingRemove.length })
                : t('settings:vendor_model_import.choose')}
            </span>
            <div className="flex flex-wrap justify-end gap-1">
              {dirty && <DsButton variant="ghost" size="sm" disabled={busy} onClick={() => {
                setSelected(new Set());
                setRemoved(new Set());
              }}>{t('settings:vendor_model_import.clear')}</DsButton>}
              <DsButton size="sm" disabled={!dirty || busy} className="enabled:font-semibold enabled:text-foreground" onClick={() => submit()}>
                {t(saving ? 'settings:vendor_model_import.saving'
                  : pendingRemove.length ? 'settings:vendor_model_import.apply' : 'settings:vendor_model_import.import')}
              </DsButton>
            </div>
          </div>
        </>
      )}
      {confirming && <ModelRemovalDialog summary={confirming.removal ?? null} additions={confirming.additions.length}
        busy={saving} onCancel={() => setConfirming(null)} onConfirm={() => commit(confirming)} />}
    </div>
  );
}
