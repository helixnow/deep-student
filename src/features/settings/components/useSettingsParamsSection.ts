import { useEffect, useRef, useState } from 'react';
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import type { TFunction } from 'i18next';
import type { Dispatch, SetStateAction } from 'react';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { saveSetting } from '@/utils/settingsApi';
import { MAX_CHAT_STREAM_TIMEOUT_SECONDS } from './constants';
import type { SettingsExtra } from './hookDepsTypes';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

/**
 * 参数调整分区（params）自有的读写状态。
 *
 * 聊天流式超时/自动取消与 FTS 预筛只被 params 分区使用（MCP 分区只共享
 * extra 容器本身），因此读写逻辑下沉到这里，由外壳只保留 extra 容器。
 */
export function useSettingsParamsSection({
  extra,
  setExtra,
  invoke,
  t,
}: {
  extra: SettingsExtra;
  setExtra: Dispatch<SetStateAction<SettingsExtra>>;
  invoke: typeof tauriInvoke | null;
  t: TFunction;
}) {
  const [loadAttempt, setLoadAttempt] = useState(0);
  const pendingTimeout = useRef<{ raw: string; request: Promise<void> } | null>(null);

  useEffect(() => {
    let disposed = false;
    setExtra(prev => ({ ...prev, paramsLoaded: false, paramsLoadFailed: !invoke }));
    if (!invoke) return;
    (async () => {
      try {
        // 只有键不存在才回退到旧值或默认值。读取失败时不能用默认值作为写入基线。
        const read = (key: string) => invoke<string | null>('get_setting', { key });
        const [ftsRaw, rawTimeout, rawAutoCancel] = await Promise.all([
          read('rag.hybrid.fts_prefilter.enabled').then(value =>
            value ?? read('search.chat.semantic.fts_prefilter.enabled')),
          read('chat.stream.timeout_ms'),
          read('chat.stream.auto_cancel_on_timeout'),
        ]);
        if (disposed) return;

        const ftsEnabled = ftsRaw ? (ftsRaw === '1' || ftsRaw.toLowerCase() === 'true') : true;

        const timeoutMs = (() => {
          if (!rawTimeout) return null;
          const trimmed = String(rawTimeout).trim();
          if (!trimmed) return null;
          const parsed = Number(trimmed);
          return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
        })();
        // 与宿主 loadStreamIdleConfig 一致，正毫秒向上取整，不把亚秒值显示成默认值 0。
        const secondsString = timeoutMs != null ? String(Math.ceil(timeoutMs / 1000)) : '';

        const autoCancel = (() => {
          if (!rawAutoCancel) return true;
          const lowered = String(rawAutoCancel).trim().toLowerCase();
          if (!lowered) return true;
          return !(lowered === '0' || lowered === 'false');
        })();

        // 一次性更新全部，避免竞态
        setExtra(prev => ({
          ...prev,
          paramsLoaded: true,
          chatSemanticFtsPrefilter: ftsEnabled,
          chatStreamTimeoutSeconds: secondsString,
          chatStreamTimeoutSaveFailed: false,
          chatStreamAutoCancel: autoCancel,
          _lastSavedTimeoutSeconds: secondsString,
        }));
      } catch (error) {
        if (disposed) return;
        console.warn('[Settings] 加载参数调整设置失败:', error);
        setExtra(prev => ({ ...prev, paramsLoaded: false, paramsLoadFailed: true }));
      }
    })();
    return () => { disposed = true; };
  }, [invoke, loadAttempt, setExtra]);

  const handleSaveChatStreamTimeout = async (value = extra.chatStreamTimeoutSeconds ?? '') => {
    if (!invoke || !extra.paramsLoaded) return;
    const raw = value.trim();
    const previous = pendingTimeout.current;
    if (previous?.raw === raw) return;
    if (!previous && !extra.chatStreamTimeoutSaveFailed && raw === extra._lastSavedTimeoutSeconds) return;
    const seconds = Number(raw);
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_CHAT_STREAM_TIMEOUT_SECONDS) {
      showGlobalNotification('error', t('common:settings.chat_stream.invalid_timeout', { max: MAX_CHAT_STREAM_TIMEOUT_SECONDS }));
      return;
    }

    // 按失焦顺序提交。即便上一次失败也要写下一次，旧请求只能更新已保存值，不能覆盖新草稿。
    const write = () => saveSetting('chat.stream.timeout_ms', raw ? String(seconds * 1000) : '');
    const request = previous ? previous.request.then(write, write) : write();
    pendingTimeout.current = { raw, request };
    try {
      await request;
      const latest = request === pendingTimeout.current?.request;
      const savedValue = raw ? String(seconds) : '';
      setExtra(prev => ({
        ...prev,
        _lastSavedTimeoutSeconds: savedValue,
        ...(latest && prev.chatStreamTimeoutSeconds === raw
          ? { chatStreamTimeoutSeconds: savedValue, chatStreamTimeoutSaveFailed: false }
          : {}),
      }));
      if (latest) showGlobalNotification('success', t('common:settings.chat_stream.save_success_timeout'));
    } catch (error) {
      if (request !== pendingTimeout.current?.request) return;
      const errorMessage = getErrorMessage(error);
      console.error('[Settings] 保存聊天流式超时失败:', error);
      showGlobalNotification('error', t('common:settings.chat_stream.save_error_timeout', { error: errorMessage }));
      setExtra(prev => prev.chatStreamTimeoutSeconds === raw
        ? { ...prev, chatStreamTimeoutSaveFailed: true }
        : prev);
    } finally {
      if (request === pendingTimeout.current?.request) pendingTimeout.current = null;
    }
  };

  const handleToggleChatStreamAutoCancel = async (checked: boolean) => {
    if (!invoke || !extra.paramsLoaded || extra.chatStreamAutoCancelSaving) return;
    const previous = extra.chatStreamAutoCancel;
    setExtra(prev => ({ ...prev, chatStreamAutoCancel: checked, chatStreamAutoCancelSaving: true }));
    try {
      await saveSetting('chat.stream.auto_cancel_on_timeout', checked ? '1' : '0');
      showGlobalNotification('success', t('common:settings.chat_stream.save_success_auto_cancel'));
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      console.error('[Settings] 保存聊天流式自动取消失败:', error);
      showGlobalNotification('error', t('common:settings.chat_stream.save_error_auto_cancel', { error: errorMessage }));
      setExtra(prev => ({ ...prev, chatStreamAutoCancel: previous }));
    } finally {
      setExtra(prev => ({ ...prev, chatStreamAutoCancelSaving: false }));
    }
  };

  return {
    handleSaveChatStreamTimeout,
    handleToggleChatStreamAutoCancel,
    retryLoadParams: () => setLoadAttempt(attempt => attempt + 1),
  };
}
