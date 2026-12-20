import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Input } from '@/components/ui/shad/Input';
import { DsButton } from '@/components/ui/DsButton';
import { SettingSection } from './SettingsCommon';
import { SettingRow, SwitchRow, GroupTitle } from './settingsTabPrimitives';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { DEFAULT_CHAT_STREAM_TIMEOUT_SECONDS, MAX_CHAT_STREAM_TIMEOUT_SECONDS } from './constants';
import type { SettingsExtra } from './hookDepsTypes';

interface ParamsTabProps {
  extra: SettingsExtra;
  setExtra: React.Dispatch<React.SetStateAction<SettingsExtra>>;
  invoke: ((cmd: string, args?: any) => Promise<any>) | null;
  handleSaveChatStreamTimeout: (value?: string) => Promise<void>;
  handleToggleChatStreamAutoCancel: (checked: boolean) => Promise<void>;
  retryLoadParams?: () => void;
}

export const ParamsTab: React.FC<ParamsTabProps> = ({
  extra,
  setExtra,
  invoke,
  handleSaveChatStreamTimeout,
  handleToggleChatStreamAutoCancel,
  retryLoadParams,
}) => {
  const { t } = useTranslation(['settings', 'common']);
  const paramsLoaded = extra.paramsLoaded === true;

  const handleFtsToggle = useCallback(async (v: boolean) => {
    if (!paramsLoaded || !invoke || extra.chatSemanticFtsSaving) return;
    const previous = extra.chatSemanticFtsPrefilter;
    setExtra(prev => ({ ...prev, chatSemanticFtsPrefilter: v, chatSemanticFtsSaving: true }));
    try {
      // 只写当前键，旧键 search.chat.semantic.fts_prefilter.enabled 仅读取时回退兼容。
      await invoke('save_setting', { key: 'rag.hybrid.fts_prefilter.enabled', value: v ? '1' : '0' });
      showGlobalNotification('success', t('settings:notifications.semantic_fts_save_success'));
    } catch (error: unknown) {
      showGlobalNotification('error', t('settings:notifications.semantic_fts_save_error', { error: getErrorMessage(error) }));
      // 保存失败时回滚
      setExtra(prev => ({ ...prev, chatSemanticFtsPrefilter: previous }));
    } finally {
      setExtra(prev => ({ ...prev, chatSemanticFtsSaving: false }));
    }
  }, [paramsLoaded, invoke, extra.chatSemanticFtsSaving, extra.chatSemanticFtsPrefilter, setExtra, t]);

  if (extra.paramsLoadFailed) {
    return (
      <div role="alert" className="flex items-center gap-3 py-6 text-sm">
        {t('settings:notifications.params_load_failed')}
        {invoke && retryLoadParams && (
          <DsButton size="sm" variant="outline" onClick={retryLoadParams}>{t('common:retry')}</DsButton>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-1 pb-10 text-left ui-fade-in-slow">
      <SettingSection
        title=""
        className="overflow-visible"
        dataTourId="params-chat-stream-section"
        hideHeader
      >
        <div>
          <GroupTitle title={t('common:settings.chat_stream.card_title')} />
          <div className="rounded-2xl bg-muted px-3 py-3 sm:px-4"><div className="space-y-px">
            <SettingRow
              title={t('common:settings.chat_stream.timeout_label')}
              description={t('common:settings.chat_stream.timeout_hint', { defaultSeconds: DEFAULT_CHAT_STREAM_TIMEOUT_SECONDS })}
            >
              <Input
                type="number"
                aria-label={t('common:settings.chat_stream.timeout_label')}
                disabled={!paramsLoaded}
                min={0}
                max={MAX_CHAT_STREAM_TIMEOUT_SECONDS}
                step={1}
                value={extra.chatStreamTimeoutSeconds ?? ''}
                onChange={e => {
                  const value = e.currentTarget.value;
                  setExtra(prev => ({ ...prev, chatStreamTimeoutSeconds: value, chatStreamTimeoutSaveFailed: false }));
                }}
                onBlur={e => {
                  if (e.currentTarget.validity.badInput) {
                    showGlobalNotification('error', t('common:settings.chat_stream.invalid_timeout', { max: MAX_CHAT_STREAM_TIMEOUT_SECONDS }));
                    return;
                  }
                  void handleSaveChatStreamTimeout(e.currentTarget.value);
                }}
                placeholder={t('common:settings.chat_stream.timeout_placeholder') ?? ''}
                className="!w-32 md:!w-28 [@media(pointer:coarse)]:min-h-11"
              />
              {extra.chatStreamTimeoutSaveFailed && (
                <DsButton size="sm" variant="outline" onClick={() => void handleSaveChatStreamTimeout()}>
                  {t('common:retry')}
                </DsButton>
              )}
            </SettingRow>

            <SwitchRow
              title={t('common:settings.chat_stream.auto_cancel_label')}
              description={t('common:settings.chat_stream.auto_cancel_hint')}
              checked={extra.chatStreamAutoCancel ?? true}
              loading={!paramsLoaded}
              disabled={extra.chatStreamAutoCancelSaving}
              onCheckedChange={checked => {
                if (!paramsLoaded) return;
                void handleToggleChatStreamAutoCancel(checked);
              }}
            />
          </div></div>
        </div>

        <div className="mt-8">
          <GroupTitle title={t('settings:cards.search_settings_title')} />
          <div className="rounded-2xl bg-muted px-3 py-3 sm:px-4"><div className="space-y-px">
            <SwitchRow
              title={t('settings:field_labels.semantic_search_fts_filter')}
              description={t('settings:sections.semantic_fts_desc')}
              checked={extra.chatSemanticFtsPrefilter ?? true}
              loading={!paramsLoaded}
              disabled={extra.chatSemanticFtsSaving}
              onCheckedChange={(checked) => {
                if (!paramsLoaded) return;
                void handleFtsToggle(checked);
              }}
            />
          </div></div>
        </div>

      </SettingSection>
    </div>
  );
};

export default ParamsTab;
