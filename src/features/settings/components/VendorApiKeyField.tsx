import { type ComponentProps, useCallback, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Spinner, WarningCircle } from '@phosphor-icons/react';
import { dispatchTypedEvent } from '@/events';
import { normalizePastedApiKey } from '../utils/apiKeyValidation';
import { ApiKeyField } from './ApiKeyField';

type ConfigAction = 'save' | 'clear' | 'assign' | 'fetch' | 'create';

// Writes outlive their panel. Track only the account and whether the credential
// was committed before any subsequent profile or assignment writes.
const pendingAccounts = new Map<string, boolean>();
const listeners = new Set<() => void>();

export function credentialCommitted(vendorId: string) {
  return pendingAccounts.get(vendorId) === true;
}

export function announceCredentialChange(vendorId: string, hasKey: boolean) {
  if (pendingAccounts.has(vendorId)) pendingAccounts.set(vendorId, true);
  dispatchTypedEvent('siliconflow-apikey-changed', { vendorId, hasKey });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useVendorConfigAction(vendorId: string) {
  const pending = useSyncExternalStore(subscribe, () => pendingAccounts.has(vendorId), () => false);
  const [activeAction, setActiveAction] = useState<ConfigAction | null>(null);
  const runConfigAction = useCallback(async <T,>(action: ConfigAction, run: () => Promise<T>) => {
    if (pendingAccounts.has(vendorId)) return;
    pendingAccounts.set(vendorId, false);
    setActiveAction(action);
    listeners.forEach(notify => notify());
    try {
      return await run();
    } finally {
      pendingAccounts.delete(vendorId);
      setActiveAction(null);
      listeners.forEach(notify => notify());
    }
  }, [vendorId]);
  return { activeAction, busy: pending || activeAction !== null, runConfigAction };
}

interface VendorApiKeyFieldProps extends Omit<ComponentProps<typeof ApiKeyField>, 'onChange' | 'onPaste' | 'onKeyDown'> {
  pending: boolean;
  onChange: (value: string) => void;
  onPasted: () => void;
  onSave: () => Promise<void>;
}

export function VendorApiKeyField({ pending, onChange, onPasted, onSave, ...props }: VendorApiKeyFieldProps) {
  const { t } = useTranslation('settings');
  return (
    <ApiKeyField
      {...props}
      aria-label={t('settings:vendor_panel.api_key')}
      aria-busy={pending}
      readOnly={pending}
      className="[@media(pointer:coarse)]:!min-h-[calc(var(--touch-target-size)+2px)]"
      onChange={event => onChange(event.target.value)}
      onPaste={event => {
        // A normalized paste writes the draft directly, even on a read-only input.
        if (pending) return;
        const raw = event.clipboardData.getData('text');
        const pasted = normalizePastedApiKey(raw);
        onPasted();
        if (pasted !== raw) {
          event.preventDefault();
          onChange(pasted);
        }
      }}
      onKeyDown={event => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          if (!pending) void onSave();
        }
      }}
    />
  );
}

export type SaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

export function VendorApiKeyStatus({ status, pasted, stored, revealed }: {
  status: SaveStatus;
  pasted?: boolean;
  stored?: boolean;
  revealed?: boolean;
}) {
  const { t } = useTranslation('settings');
  const message = status === 'saving' ? t('settings:vendor_panel.api_key_saving')
    : status === 'saved' ? t('settings:vendor_panel.api_key_saved')
    : status === 'error' ? t('settings:vendor_panel.api_key_save_failed')
    : status === 'dirty' ? (pasted ? t('settings:vendor_panel.api_key_pasted_ready') : t('settings:vendor_panel.api_key_unsaved'))
    : revealed ? t('settings:vendor_panel.hide_api_key')
    : stored ? t('settings:vendor_panel.api_key_securely_stored')
    : t('settings:vendor_panel.api_key_manual_save_hint');

  return (
    <div className="flex items-center gap-2 text-xs text-foreground" aria-live="polite">
      {status === 'saving' && <Spinner className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />}
      {status === 'saved' && <Check className="h-3.5 w-3.5 text-success" />}
      {status === 'error' && <WarningCircle className="h-3.5 w-3.5 text-destructive" />}
      <span className={status === 'dirty' ? 'font-medium' : undefined}>{message}</span>
    </div>
  );
}
