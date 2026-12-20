import React, { useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { McpPolicyInput, useMcpPolicyNumbers } from './mcp-editor/McpPolicyInput';
import { Checkbox } from '@/components/ui/shad/Checkbox';
import { DsButton } from '@/components/ui/DsButton';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import UnifiedModal from '@/components/UnifiedModal';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { mcpPolicySettings } from './mcp-editor/utils';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import type { McpPolicyModalState } from './mcp-editor/types';
import type { SystemConfig } from './types';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

/**
 * MCP 全局安全策略模态（桌面端）。
 *
 * 表单状态仍由 useMcpEditorSection 持有（移动端右滑面板复用同一份），
 * 这里只承载桌面弹窗的渲染与保存动作；关闭/保存失败路径与改造前一致。
 */
export function SettingsMcpPolicyDialog({
  open,
  isSmallScreen,
  policy,
  setPolicy,
  invoke,
  setConfig,
  t,
}: {
  open: boolean;
  isSmallScreen: boolean;
  policy: McpPolicyModalState;
  setPolicy: Dispatch<SetStateAction<McpPolicyModalState>>;
  invoke: typeof tauriInvoke | null;
  setConfig: Dispatch<SetStateAction<SystemConfig>>;
  t: TFunction;
}) {
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const savingRef = useRef(false);
  const numbers = useMcpPolicyNumbers(policy, setPolicy, t);
  const titleId = React.useId();
  useEffect(() => { if (open) setSaveFailed(false); }, [open]);

  if (isSmallScreen || !open) return null;

  const handleClose = () => {
    if (savingRef.current) return;
    setPolicy(prev => ({ ...prev, open: false }));
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    const values = numbers.read();
    if (!values) return;
    const { timeoutMs, rateLimit, cacheMax, cacheTtlMs } = values;
    setPolicy(prev => ({ ...prev, timeoutMs, rateLimit, cacheMax, cacheTtlMs }));

    const nextPolicy = {
      mcpAdvertiseAll: policy.advertiseAll,
      mcpWhitelist: policy.whitelist,
      mcpBlacklist: policy.blacklist,
      mcpTimeoutMs: timeoutMs,
      mcpRateLimit: rateLimit,
      mcpCacheMax: cacheMax,
      mcpCacheTtlMs: cacheTtlMs,
    };

    savingRef.current = true;
    setSaving(true);
    setSaveFailed(false);
    try {
      if (invoke) {
        await mcpPolicySettings(nextPolicy).save();
      }
      setConfig(prev => ({ ...prev, ...nextPolicy }));
      showGlobalNotification('success', t('settings:mcp_descriptions.policy_saved'));
      setPolicy(prev => ({ ...prev, open: false }));
    } catch (err) {
      setSaveFailed(true);
      console.error('保存MCP安全策略失败:', err);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <UnifiedModal
      isOpen={true}
      aria-labelledby={titleId}
      onClose={handleClose}
      closeOnOverlayClick={false}
    >
      <div className="ui-rise-in relative mx-auto mt-10 flex min-h-0 max-h-[min(85dvh,720px)] w-[90%] max-w-[500px] flex-col overflow-hidden rounded-[var(--radius-shell-dialog)] bg-popover p-4 text-popover-foreground shadow-lg">
        {/* 头部（关闭按钮由外层 UnifiedModal / DsDialog 统一提供） */}
        <div className="mb-4 flex items-center justify-between pr-8">
          <h3 id={titleId} className="text-base font-semibold text-foreground">{t('settings:mcp.security_policy')}</h3>
        </div>
        {/* 矮窗口下限高滚动，避免表单被弹窗限高裁剪后按钮不可达 */}
        <CustomScrollArea
          className="min-h-0 flex-1"
          viewportClassName="pr-1"
          trackOffsetTop={4}
          trackOffsetBottom={4}
        >
          <fieldset disabled={saving} aria-busy={saving} className="grid min-w-0 gap-3">
          <label className="inline-flex items-center gap-2 cursor-pointer [@media(pointer:coarse)]:min-h-11">
            <Checkbox
              checked={policy.advertiseAll}
              onCheckedChange={(checked) => setPolicy(prev => ({ ...prev, advertiseAll: checked === true }))}
            />
            <span className="text-sm">{t('settings:mcp_policy.advertise_all')}</span>
          </label>
          <div className="text-xs text-muted-foreground">
            {t('settings:mcp_policy.whitelist_mode_hint')}
          </div>

          {!policy.advertiseAll && (
            <>
              <McpPolicyInput
                label={t('settings:mcp_policy.whitelist_label')}
                labelClassName="text-xs text-foreground"
                type="text"
                value={policy.whitelist}
                onChange={(e) => setPolicy(prev => ({ ...prev, whitelist: e.target.value }))}
                placeholder="read_file, write_file, list_directory"
              />
            </>
          )}

          <McpPolicyInput
            label={t('settings:mcp_policy.blacklist_label')}
            labelClassName="text-xs text-foreground"
            type="text"
            value={policy.blacklist}
            onChange={(e) => setPolicy(prev => ({ ...prev, blacklist: e.target.value }))}
            placeholder="delete_file, execute_command, rm, sudo"
          />
          <div className="text-xs text-muted-foreground">{t('settings:mcp_policy.danger_hint')}</div>

          <div className="two-col-grid">
            <div>
              <McpPolicyInput
                label={t('settings:mcp_policy.timeout_label')}
                labelClassName="text-xs text-foreground"
                {...numbers.timeoutMs}
                className="w-full"
              />
            </div>
            <div>
              <McpPolicyInput
                label={t('settings:mcp_policy.rate_limit_label')}
                labelClassName="text-xs text-foreground"
                {...numbers.rateLimit}
                className="w-full"
              />
            </div>
            <div>
              <McpPolicyInput
                label={t('settings:mcp_policy.cache_max_label')}
                labelClassName="text-xs text-foreground"
                {...numbers.cacheMax}
                className="w-full"
              />
            </div>
            <div>
              <McpPolicyInput
                label={t('settings:mcp_policy.cache_ttl_label')}
                labelClassName="text-xs text-foreground"
                {...numbers.cacheTtlMs}
                className="w-full"
              />
            </div>
          </div>
          </fieldset>
        </CustomScrollArea>
        {saveFailed && (
          <p role="alert" className="text-sm text-destructive">{t('settings:mcp_descriptions.policy_save_failed')}</p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <DsButton variant="ghost" disabled={saving} className="[@media(pointer:coarse)]:!min-h-11" onClick={handleClose}>{t('common:actions.cancel')}</DsButton>
          <DsButton
            variant="primary"
            disabled={saving}
            className="[@media(pointer:coarse)]:!min-h-11"
            onClick={() => void handleSave()}
          >{saving ? t('common:actions.saving') : t('common:save')}</DsButton>
        </div>
      </div>
    </UnifiedModal>
  );
}
