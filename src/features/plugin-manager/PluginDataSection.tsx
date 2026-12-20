// 「它存了什么 / 清空它的数据」 for a workshop plugin (F20): what its UI half keeps in `ctx.ui.storage`
// (local keys under `ds:plugin:<id>:`, the only plugin storage the app can enumerate), and a way to clear it.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Trash } from '@phosphor-icons/react';

import { DsButton } from '@/components/ui/DsButton';
import { pluginStoragePrefix } from '@/ui-kernel/services/storage';
import { usePluginManagerWorkshop } from './workshop';

export interface PluginStoredData { keys: string[]; bytes: number }

function localStore(): Storage | null {
  try { return typeof window !== 'undefined' ? window.localStorage : null; } catch { return null; }
}

/** The plugin's stored keys (without the prefix) and their total size. */
export function pluginStoredData(pluginId: string, storage: Storage | null = localStore()): PluginStoredData {
  if (!storage) return { keys: [], bytes: 0 };
  const prefix = pluginStoragePrefix(pluginId);
  const keys: string[] = [];
  let bytes = 0;
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key?.startsWith(prefix)) continue;
    keys.push(key.slice(prefix.length));
    bytes += (key.length + (storage.getItem(key)?.length ?? 0)) * 2;
  }
  return { keys: keys.sort(), bytes };
}

/** Removes every key of the plugin; returns how many were removed. */
export function clearPluginStoredData(pluginId: string, storage: Storage | null = localStore()): number {
  if (!storage) return 0;
  const prefix = pluginStoragePrefix(pluginId);
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter((key): key is string => Boolean(key?.startsWith(prefix)));
  for (const key of keys) storage.removeItem(key);
  return keys.length;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function PluginDataSection({ pluginId, name }: { pluginId: string; name: string }) {
  const { t } = useTranslation('plugin_manager');
  const workshop = usePluginManagerWorkshop();
  const [localData, setLocalData] = useState<PluginStoredData | null>(null);
  const [readState, setReadState] = useState<'loading' | 'failed' | 'ready'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [hostData, setHostData] = useState<{ readonly keys: readonly string[]; readonly bytes: number } | null>(null);
  const [clearing, setClearing] = useState(false);
  const [cleared, setCleared] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  // Two-step inline confirmation (no window.confirm): first click asks, second click clears.
  const [confirming, setConfirming] = useState(false);
  const warningId = useId();
  const clearButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const restoreAfterCancel = useRef(false);
  const cancelClear = () => {
    restoreAfterCancel.current = true;
    setConfirming(false);
  };
  useLayoutEffect(() => {
    if (confirming) cancelButton.current?.focus();
    else if (restoreAfterCancel.current) {
      restoreAfterCancel.current = false;
      clearButton.current?.focus();
    }
  }, [confirming]);

  useEffect(() => {
    const storage = localStore();
    let local: PluginStoredData | null = null;
    try { if (storage) local = pluginStoredData(pluginId, storage); } catch { /* Keep the host readable. */ }
    setLocalData(local);
    setReadState(workshop?.storedData ? 'loading' : local ? 'ready' : 'failed');
    setHostData(null);
    setConfirming(false);
    if (!workshop?.storedData) return undefined;
    let cancelled = false;
    void workshop.storedData(pluginId)
      .then((next) => { if (!cancelled) { setHostData(next); setReadState(local ? 'ready' : 'failed'); } })
      .catch(() => { if (!cancelled) setReadState('failed'); });
    return () => { cancelled = true; };
  }, [pluginId, workshop, attempt]);

  const data = useMemo(() => ({
    keys: Array.from(new Set([...(localData?.keys ?? []), ...(hostData?.keys ?? [])])).sort(),
    bytes: (localData?.bytes ?? 0) + (hostData?.bytes ?? 0),
  }), [localData, hostData]);

  const clear = useCallback(async () => {
    setConfirming(false);
    setClearing(true);
    setCleared(false);
    setClearError(null);
    try {
      const storage = localStore();
      if (!storage) throw new Error(t('workshop.dataUnavailable'));
      clearPluginStoredData(pluginId, storage);
      await workshop?.clearStoredData?.(pluginId);
      setCleared(true);
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      setClearError(workshop?.describeError?.(raw) ?? t('workshop.dataClearFailed'));
    } finally {
      // The clear may have succeeded even if the subsequent read fails.
      // Drop the old list and use the same read-only retry as initial load.
      setLocalData(null);
      setHostData(null);
      setReadState('loading');
      setClearing(false);
      setAttempt(n => n + 1);
    }
  }, [pluginId, workshop, t]);

  return (
    <div className="space-y-2" data-testid="plugin-detail-data" aria-busy={clearing || readState === 'loading'}>
      {readState === 'loading' && <p className="text-sm text-muted-foreground" role="status">{t('workshop.dataLoading')}</p>}
      {readState === 'failed' && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          {cleared ? t('workshop.dataReadAfterClearFailed') :
            t(!localData && !hostData ? 'workshop.dataUnavailable' : localData ? 'workshop.dataHostFailed' : 'workshop.dataLocalFailed')}
          <DsButton size="sm" variant="outline" onClick={() => setAttempt(n => n + 1)}>{t('common:actions.retry')}</DsButton>
        </div>
      )}
      {data.keys.length ? (
        <>
          <p className="text-sm text-foreground/80">{t('workshop.dataItems', { count: data.keys.length, size: formatSize(data.bytes) })}</p>
          <p className="min-w-0 break-all font-mono text-xs text-muted-foreground" data-testid="plugin-detail-data-keys">
            {data.keys.slice(0, 12).join(', ')}{data.keys.length > 12 ? ' …' : ''}
          </p>
          {confirming ? (
            <div
              className="flex flex-wrap items-center gap-2"
              data-testid="plugin-detail-data-confirm"
              onKeyDown={event => {
                if (event.key !== 'Escape') return;
                event.stopPropagation();
                event.preventDefault();
                cancelClear();
              }}
            >
              <p id={warningId} className="text-xs text-foreground/80">{t('workshop.dataClearConfirm', { name })}</p>
              <DsButton ref={cancelButton} aria-describedby={warningId} variant="default" size="sm" disabled={clearing || readState !== 'ready'} onClick={cancelClear}>{t('common:cancel', { defaultValue: '取消' })}</DsButton>
              <DsButton aria-describedby={warningId} variant="danger" size="sm" disabled={clearing || readState !== 'ready'} className="gap-1.5" data-testid="plugin-detail-data-clear-confirm" onClick={clear}>
                <Trash className="size-4" aria-hidden="true" />{t('workshop.dataClearAction')}
              </DsButton>
            </div>
          ) : (
            <DsButton ref={clearButton} variant="outline" size="sm" disabled={clearing || readState !== 'ready'} className="gap-1.5 !text-destructive" data-testid="plugin-detail-data-clear" onClick={() => setConfirming(true)}>
              <Trash className="size-4" aria-hidden="true" />{t('workshop.dataClear')}
            </DsButton>
          )}
        </>
      ) : readState === 'ready' && <p className="text-xs text-muted-foreground">{t(cleared ? 'workshop.dataCleared' : 'workshop.dataEmpty')}</p>}
      {clearError ? <p role="alert" className="text-xs text-destructive" data-testid="plugin-detail-data-error">{clearError}</p> : null}
    </div>
  );
}
