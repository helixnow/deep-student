/**
 * Vendor API Key Management Section
 * 通用供应商API密钥管理组件
 */

import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FloppyDisk, Spinner, Trash } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { cn } from '@/lib/utils';
import type { VendorConfig } from '@/types';
import { type SaveStatus, VendorApiKeyField, VendorApiKeyStatus, useVendorConfigAction } from './VendorApiKeyField';

interface VendorApiKeySectionProps {
  vendor: VendorConfig;
  onSave: (apiKey: string) => Promise<void> | void;
  onClear: () => Promise<void> | void;
  showMessage?: (type: 'success' | 'error' | 'info', message: string) => void;
}

const TEMPORARY_API_KEY_REVEAL_MS = 8000;

export const VendorApiKeySection: React.FC<VendorApiKeySectionProps> = props => (
  <VendorApiKeyEditor key={props.vendor.id} {...props} />
);

const VendorApiKeyEditor: React.FC<VendorApiKeySectionProps> = ({
  vendor,
  onSave,
  onClear,
  showMessage,
}) => {
  const { t } = useTranslation(['settings', 'common']);
  const { isSmallScreen } = useBreakpoint();
  const [apiKey, setApiKey] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const { activeAction, busy, runConfigAction } = useVendorConfigAction(vendor.id);
  const [hasConfiguredApiKey, setHasConfiguredApiKey] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [pasted, setPasted] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [viewingStoredKey, setViewingStoredKey] = useState(false);

  const lastSavedKeyRef = useRef('');
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearStatusTimer = () => {
    if (statusTimerRef.current) {
      clearTimeout(statusTimerRef.current);
      statusTimerRef.current = null;
    }
  };

  const clearRevealTimer = () => {
    if (revealTimerRef.current) {
      clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
  };

  const hideRevealedApiKey = () => {
    clearRevealTimer();
    setShowApiKey(false);
    setViewingStoredKey(false);
    setApiKey(current => (
      current.trim() && current.trim() === lastSavedKeyRef.current
        ? ''
        : current
    ));
  };

  const scheduleRevealHide = () => {
    clearRevealTimer();
    revealTimerRef.current = setTimeout(() => {
      hideRevealedApiKey();
    }, TEMPORARY_API_KEY_REVEAL_MS);
  };

  const scheduleStatusReset = (nextStatus: 'saved' | 'error', timeoutMs = 2200) => {
    clearStatusTimer();
    setSaveStatus(nextStatus);
    statusTimerRef.current = setTimeout(() => {
      setSaveStatus('idle');
      statusTimerRef.current = null;
    }, timeoutMs);
  };

  const isMaskedKey = (value: string | undefined | null) => {
    if (!value) return false;
    const trimmed = value.trim();
    if (!trimmed) return false;
    if (trimmed === '***') return true;
    return trimmed.split('').every(c => c === '*');
  };

  useEffect(() => {
    const masked = isMaskedKey(vendor.apiKey);
    const nextApiKey = masked ? '' : vendor.apiKey?.trim() ?? '';
    const nextHasConfiguredApiKey = masked || Boolean(nextApiKey);
    setHasConfiguredApiKey(nextHasConfiguredApiKey);
    setConfirmingClear(false);
    if (!masked) lastSavedKeyRef.current = nextApiKey;
    if ((apiKey.trim() && !viewingStoredKey) || (nextHasConfiguredApiKey && saveStatus === 'saved')) return;

    setApiKey('');
    setShowApiKey(false);
    setViewingStoredKey(false);
    setPasted(false);
    setSaveStatus('idle');
    clearStatusTimer();
    clearRevealTimer();
  }, [vendor.apiKey, vendor.id]);

  useEffect(() => {
    return () => {
      clearStatusTimer();
      clearRevealTimer();
    };
  }, []);

  const handleSaveApiKey = () => runConfigAction('save', async () => {
    const trimmed = apiKey.trim();
    if (!trimmed || trimmed === lastSavedKeyRef.current) {
      return;
    }

    try {
      clearStatusTimer();
      setSaveStatus('saving');
      await onSave(trimmed);
      lastSavedKeyRef.current = trimmed;
      setHasConfiguredApiKey(true);
      setApiKey('');
      setShowApiKey(false);
      setViewingStoredKey(false);
      setPasted(false);
      clearRevealTimer();
      scheduleStatusReset('saved');
      if (showMessage) {
        showMessage('success', t('settings:vendor_panel.api_key_saved'));
      }
    } catch (error: unknown) {
      console.error('保存API密钥失败:', error);
      scheduleStatusReset('error', 3200);
      if (showMessage) {
        showMessage('error', t('settings:vendor_panel.api_key_save_failed'));
      }
    }
  });

  const handleApiKeyChange = (value: string) => {
    const trimmed = value.trim();
    setApiKey(value);
    setConfirmingClear(false);
    clearStatusTimer();
    setViewingStoredKey(false);

    if (!trimmed) {
      setShowApiKey(false);
      clearRevealTimer();
    }

    const isDirty = trimmed && trimmed !== lastSavedKeyRef.current;
    setSaveStatus(isDirty ? 'dirty' : 'idle');

  };

  const handleClearApiKey = () => runConfigAction('clear', async () => {
    try {
      await onClear();
      setApiKey('');
      lastSavedKeyRef.current = '';
      setHasConfiguredApiKey(false);
      setConfirmingClear(false);
      setShowApiKey(false);
      setViewingStoredKey(false);
      setPasted(false);
      clearStatusTimer();
      clearRevealTimer();
      setSaveStatus('idle');
      if (showMessage) {
        showMessage('success', t('settings:vendor_panel.api_key_cleared'));
      }
    } catch (error: unknown) {
      console.error('清除API密钥失败:', error);
      if (showMessage) {
        showMessage('error', t('settings:vendor_panel.api_key_clear_failed'));
      }
    }
  });

  const handleRevealToggle = () => {
    if (showApiKey) {
      hideRevealedApiKey();
      return;
    }

    const savedApiKey = lastSavedKeyRef.current;
    if (!apiKey.trim() && savedApiKey) {
      setApiKey(savedApiKey);
      setViewingStoredKey(true);
    } else {
      setViewingStoredKey(false);
    }
    setShowApiKey(true);
    scheduleRevealHide();
  };

  const canRevealApiKey = apiKey.trim().length > 0 || lastSavedKeyRef.current.length > 0;
  const canSave = apiKey.trim().length > 0 && apiKey.trim() !== lastSavedKeyRef.current && !busy;
  const canClearStoredKey = !busy && hasConfiguredApiKey;

  return (
    <div className="space-y-3">
      <VendorApiKeyField
        value={apiKey}
        pending={activeAction !== null}
        onChange={handleApiKeyChange}
        onPasted={() => setPasted(true)}
        onSave={handleSaveApiKey}
        placeholder={
          hasConfiguredApiKey && !apiKey.trim()
            ? t('settings:vendor_panel.api_key_configured')
            : t('settings:vendor_panel.api_key_placeholder')
        }
        inputClassName="font-mono"
        revealed={showApiKey}
        canReveal={canRevealApiKey}
        onToggle={handleRevealToggle}
        showLabel={t('settings:vendor_panel.show_api_key')}
        hideLabel={t('settings:vendor_panel.hide_api_key')}
      />
      <VendorApiKeyStatus
        status={saveStatus}
        pasted={pasted}
        stored={hasConfiguredApiKey && !apiKey.trim()}
        revealed={showApiKey && viewingStoredKey}
      />
      <div className="flex flex-wrap gap-2 pt-1">
        {/* 移动端去纯色大按钮：描边+彩色文字，桌面保持实心；清除的 armed 确认态保持实心红。
            移动端两按钮 flex-1 等宽对称（armed 态文本变长会打破对称，属可接受的强调信号） */}
        <DsButton
          variant={isSmallScreen ? 'outline' : 'primary'}
          size="sm"
          className={cn(isSmallScreen && 'flex-1 text-primary', '[@media(pointer:coarse)]:!min-h-11')}
          onClick={() => {
            void handleSaveApiKey();
          }}
          disabled={!canSave}
          title={t('settings:vendor_panel.save_api_key')}
        >
          {saveStatus === 'saving' ? <Spinner className="h-3.5 w-3.5 animate-spin" /> : <FloppyDisk className="h-3.5 w-3.5" />}
          {t('settings:vendor_panel.save_api_key')}
        </DsButton>
        <DsButton
          variant={isSmallScreen && !confirmingClear ? 'outline' : 'danger'}
          size="sm"
          className={isSmallScreen && !confirmingClear
            ? 'flex-1 !text-[color:color-mix(in_srgb,hsl(var(--destructive))_50%,hsl(var(--foreground)))]'
            : 'bg-destructive'}
          onClick={() => {
            if (confirmingClear) void handleClearApiKey();
            else setConfirmingClear(true);
          }}
          disabled={!canClearStoredKey}
          title={t('settings:vendor_panel.clear_api_key_title')}
        >
          <Trash className="h-3.5 w-3.5" />
          {confirmingClear
            ? t('settings:vendor_panel.clear_api_key_confirm')
            : t('settings:vendor_panel.clear_api_key')}
        </DsButton>
      </div>
    </div>
  );
};
