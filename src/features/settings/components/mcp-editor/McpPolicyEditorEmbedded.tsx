import { useId, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { mcpPolicySettings } from './utils';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { DsButton } from '@/components/ui/DsButton';
import { McpPolicyInput, useMcpPolicyNumbers } from './McpPolicyInput';
import { Checkbox } from '@/components/ui/shad/Checkbox';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import type { UseMcpEditorSectionDeps } from '../hookDepsTypes';
import { invoke } from './runtime';
import type { McpPolicyModalState } from './types';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

/** 移动端嵌入式 MCP 策略编辑器的渲染所需的 useMcpEditorSection 作用域值 */
export interface McpPolicyEditorEmbeddedContext {
  setConfig: UseMcpEditorSectionDeps['setConfig'];
  isSmallScreen: boolean;
  t: UseMcpEditorSectionDeps['t'];
  closeRightPanel: () => void;
  mcpPolicySaveRef: MutableRefObject<(() => Promise<void>) | null>;
  mcpPolicyModal: McpPolicyModalState;
  setMcpPolicyModal: Dispatch<SetStateAction<McpPolicyModalState>>;
}

export function renderMcpPolicyEditorEmbedded(ctx: McpPolicyEditorEmbeddedContext) {
  if (!ctx.mcpPolicyModal.open) {
    return (
      <div className="h-full flex items-center justify-center text-muted-foreground">
        <p className="text-sm">{ctx.t('settings:sections.select_policy_to_edit')}</p>
      </div>
    );
  }
  return <McpPolicyEditorEmbeddedView {...ctx} />;
}

function McpPolicyEditorEmbeddedView({
  setConfig, isSmallScreen, t, closeRightPanel, mcpPolicySaveRef, mcpPolicyModal, setMcpPolicyModal,
}: McpPolicyEditorEmbeddedContext) {
  const advertiseId = useId();
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const savingRef = useRef(false);
  const numbers = useMcpPolicyNumbers(mcpPolicyModal, setMcpPolicyModal, t);

  const handleClose = () => {
    if (savingRef.current) return;
    setMcpPolicyModal(prev => ({ ...prev, open: false }));
    closeRightPanel();
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    const values = numbers.read();
    if (!values) return;
    const { timeoutMs, rateLimit, cacheMax, cacheTtlMs } = values;
    setMcpPolicyModal(prev => ({ ...prev, timeoutMs, rateLimit, cacheMax, cacheTtlMs }));

    const nextPolicy = {
      mcpAdvertiseAll: mcpPolicyModal.advertiseAll,
      mcpWhitelist: mcpPolicyModal.whitelist,
      mcpBlacklist: mcpPolicyModal.blacklist,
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
      setMcpPolicyModal(prev => ({ ...prev, open: false }));
      closeRightPanel();
    } catch (err) {
      setSaveFailed(true);
      console.error('保存MCP安全策略失败:', err);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  // 移动端保存出口上收统一顶栏（P1-7 同模型编辑器）：顶栏 Check 经此 ref 触发提交
  mcpPolicySaveRef.current = handleSave;

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background [&_input]:min-h-11"
      style={{
        paddingBottom: 'var(--android-safe-area-bottom, env(safe-area-inset-bottom, 0px))',
      }}
    >
      <CustomScrollArea className="min-h-0 flex-1" viewportClassName="px-4 py-4">
        <fieldset disabled={saving} aria-busy={saving} className="min-w-0 space-y-4">
          {/* 广告所有工具 */}
          <div className="flex items-center gap-2 [@media(pointer:coarse)]:min-h-11">
            <Checkbox
              id={advertiseId}
              checked={mcpPolicyModal.advertiseAll}
              onCheckedChange={(checked) => setMcpPolicyModal(prev => ({ ...prev, advertiseAll: checked === true }))}
              className="relative [@media(pointer:coarse)]:before:content-[''] [@media(pointer:coarse)]:before:absolute [@media(pointer:coarse)]:before:-inset-3.5"
            />
            <label htmlFor={advertiseId} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
              {t('settings:sections.advertise_all')}
            </label>
          </div>
          <p className="text-xs text-muted-foreground">
            {t('settings:mcp_descriptions.advertise_all_hint')}
          </p>

          {/* 白名单 */}
          {!mcpPolicyModal.advertiseAll && (
            <div className="space-y-2">
              <McpPolicyInput
                label={t('settings:mcp_descriptions.whitelist_label')}
                labelClassName="text-sm font-medium"
                value={mcpPolicyModal.whitelist}
                onChange={(e) => setMcpPolicyModal(prev => ({ ...prev, whitelist: e.target.value }))}
                placeholder="read_file, write_file, list_directory"
              />
            </div>
          )}

          {/* 黑名单 */}
          <div className="space-y-2">
            <McpPolicyInput
              label={t('settings:mcp_descriptions.blacklist_label')}
              labelClassName="text-sm font-medium"
              value={mcpPolicyModal.blacklist}
              onChange={(e) => setMcpPolicyModal(prev => ({ ...prev, blacklist: e.target.value }))}
              placeholder="delete_file, execute_command, rm, sudo"
            />
          </div>

          {/* 性能参数（<sm 单列，避免 400px 标签换行挤压） */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-2">
              <McpPolicyInput
                label={t('settings:mcp_descriptions.timeout_label')}
                labelClassName="text-sm font-medium"
                {...numbers.timeoutMs}
              />
            </div>
            <div className="space-y-2">
              <McpPolicyInput
                label={t('settings:mcp_descriptions.rate_limit_label')}
                labelClassName="text-sm font-medium"
                {...numbers.rateLimit}
              />
            </div>
            <div className="space-y-2">
              <McpPolicyInput
                label={t('settings:mcp_descriptions.cache_max_label')}
                labelClassName="text-sm font-medium"
                {...numbers.cacheMax}
              />
            </div>
            <div className="space-y-2">
              <McpPolicyInput
                label={t('settings:mcp_descriptions.cache_ttl_label')}
                labelClassName="text-sm font-medium"
                {...numbers.cacheTtlMs}
              />
            </div>
          </div>
        </fieldset>
      </CustomScrollArea>
      {saveFailed && (
        <p role="alert" className="px-4 py-2 text-sm text-destructive">{t('settings:mcp_descriptions.policy_save_failed')}</p>
      )}

      {/* 移动端：保存唯一出口在统一顶栏 Check（P1-7），底栏不再重复；桌面右侧面板保留 */}
      {!isSmallScreen && (
      <div className="flex flex-shrink-0 gap-2 border-t border-border px-4 py-3">
        <DsButton variant="ghost" disabled={saving} onClick={handleClose} className="min-h-11 flex-1">{t('common:actions.cancel')}</DsButton>
        <DsButton variant="primary" disabled={saving} onClick={() => void handleSave()} className="min-h-11 flex-1">{saving ? t('common:actions.saving') : t('common:actions.save')}</DsButton>
      </div>
      )}
    </div>
  );
}
