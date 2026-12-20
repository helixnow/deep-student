import { useEffect, useState } from 'react';
import { invoke as tauriInvoke } from '@tauri-apps/api/core';

export interface DeveloperSettingStatus<T> {
  saved: T | null;
  setSaved: (value: T) => void;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  retry?: () => void;
}

// GeneralTab 会随切页卸载。草稿、回滚基线和保存状态都应留在设置窗口中。
function useDeveloperSetting<T>(
  invoke: typeof tauriInvoke | null,
  key: string,
  parse: (raw: string) => T,
) {
  const [saved, setSaved] = useState<T | null>(null);
  const [draft, setDraft] = useState<T | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!invoke) return;
    let disposed = false;
    setFailed(false);
    (async () => {
      try {
        const raw = await invoke<string | null>('get_setting', { key });
        if (disposed) return;
        setSaved(parse(String(raw ?? '').trim()));
        setDraft(null);
      } catch {
        if (!disposed) setFailed(true);
      }
    })();
    return () => { disposed = true; };
  }, [invoke, key, parse, attempt]);

  const status: DeveloperSettingStatus<T> = {
    saved, setSaved, saving, setSaving,
    retry: failed ? () => setAttempt(n => n + 1) : undefined,
  };
  return { value: draft ?? saved, setDraft, status };
}

const readMargin = (raw: string) => raw || '0';
const readRawRequest = (raw: string) => raw === '1' || raw.toLowerCase() === 'true';

export function useSettingsGeneralSection({ invoke }: { invoke: typeof tauriInvoke | null }) {
  const margin = useDeveloperSetting(invoke, 'topbar.top_margin', readMargin);
  const request = useDeveloperSetting(invoke, 'dev.show_raw_request', readRawRequest);
  const [logTypeForOpen, setLogTypeForOpen] = useState<string>('backend');

  return {
    topbarTopMargin: margin.value ?? '',
    topbarTopMarginLoaded: margin.status.saved !== null,
    topbarMarginStatus: margin.status,
    setTopbarTopMargin: margin.setDraft,
    logTypeForOpen,
    setLogTypeForOpen,
    showRawRequest: request.value,
    rawRequestStatus: request.status,
    setShowRawRequest: request.setDraft,
  };
}
