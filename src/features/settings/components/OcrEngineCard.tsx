/**
 * OCR 引擎配置区域
 *
 * 支持多引擎优先级排序 + 启用/禁用开关：
 * - 按 priority 从上到下排列，上面的优先使用
 * - 拖拽调整优先级（通过上移/下移按钮）
 * - 每个引擎可独立启用/禁用
 * - 支持将任意多模态模型添加为 OCR 引擎
 * - 引擎故障时自动熔断到下一个
 */

import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { CaretUp, CaretDown, X } from '@phosphor-icons/react';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { Switch } from '@/components/ui/shad/Switch';
import { excludeOpenCodeGo } from '@/utils/opencodeGo';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { invoke } from '@tauri-apps/api/core';
import { OcrEngineTestPanel } from './OcrEngineTestPanel';
import { formatOcrEngineDisplayName } from './ocrEngineDisplayName';
import { cn } from '@/lib/utils';
import { GroupTitle } from './settingsTabPrimitives';
import { UnifiedModelSelector } from '@/components/shared/UnifiedModelSelector';
import type { ApiConfig } from '@/types';

interface AvailableOcrModel {
  configId: string;
  model: string;
  engineType: string;
  name: string;
  isFree: boolean;
  description?: string;
  supportsGrounding: boolean;
  enabled: boolean;
  priority: number;
}

interface OcrEngineInfo {
  engineType: string;
  name: string;
  description: string;
  recommendedModel: string;
  supportsGrounding: boolean;
  isFree: boolean;
}

interface UnifiedModelInfo {
  id: string;
  name: string;
  model?: string;
  isMultimodal?: boolean;
  isReasoning?: boolean;
}

interface OcrEngineCardProps {
  className?: string;
  onConfiguredChange?: (configured: boolean) => void;
  apiConfigs: ApiConfig[];
  toUnifiedModelInfo: (apis: ApiConfig[]) => UnifiedModelInfo[];
  getAllEnabledApis: (currentId?: string) => ApiConfig[];
}

/**
 * OCR 引擎候选：已启用、多模态、尚未添加为引擎的模型配置。
 *
 * OpenCode Go 只允许用于 Agent 对话（`src/utils/opencodeGo.ts` 的规则），
 * 因此不能出现在 OCR 引擎候选里；后端也会拒绝这类调用，放进候选只会让用户白点。
 */
export function filterOcrEngineCandidateApis(
  apis: readonly ApiConfig[],
  engines: readonly { configId: string }[],
): ApiConfig[] {
  const added = new Set(engines.map((engine) => engine.configId));
  return excludeOpenCodeGo(apis).filter((config) => config.isMultimodal && !added.has(config.id));
}

export const OcrEngineCard: React.FC<OcrEngineCardProps> = ({ className, apiConfigs, toUnifiedModelInfo, getAllEnabledApis, onConfiguredChange }) => {
  const { t } = useTranslation(['settings', 'common', 'forms']);
  
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [engines, setEngines] = useState<AvailableOcrModel[]>([]);
  const [builtinEngines, setBuiltinEngines] = useState<OcrEngineInfo[]>([]);
  const [showTestPanel, setShowTestPanel] = useState(false);
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [thinkingEnabled, setThinkingEnabled] = useState(false);

  // ★ 删除确认对话框状态（替代 window.confirm）
  const [deleteTarget, setDeleteTarget] = useState<{ configId: string; name: string } | null>(null);

  const loadEngines = useCallback(async () => {
    try {
      const result = await invoke<AvailableOcrModel[]>('get_available_ocr_models');
      setEngines(result);
    } catch (error: unknown) {
      console.error('加载已配置 OCR 模型失败:', error);
    }
  }, []);

  const loadBuiltinEngines = useCallback(async () => {
    try {
      const result = await invoke<OcrEngineInfo[]>('get_ocr_engines');
      setBuiltinEngines(result);
    } catch (error: unknown) {
      console.error('加载内置 OCR 引擎失败:', error);
    }
  }, []);

  const loadThinkingSetting = useCallback(async () => {
    try {
      const enabled = await invoke<boolean>('get_ocr_thinking_enabled');
      setThinkingEnabled(enabled);
    } catch { /* 默认关闭 */ }
  }, []);

  useRefreshOnReturn(loadEngines, !loading);

  useEffect(() => {
    const load = async () => {
      setLoading(true);
      await Promise.all([loadEngines(), loadBuiltinEngines(), loadThinkingSetting()]);
      setLoading(false);
    };
    load();
  }, [loadEngines, loadBuiltinEngines, loadThinkingSetting]);

  const handleToggleEnabled = useCallback(async (configId: string) => {
    const updated = engines.map((e) =>
      e.configId === configId ? { ...e, enabled: !e.enabled } : e
    );
    setEngines(updated);

    try {
      setSaving(true);
      await invoke('update_ocr_engine_priority', {
        engineList: updated.map((e) => ({ configId: e.configId, enabled: e.enabled })),
      });
    } catch (error: unknown) {
      console.error('更新 OCR 引擎状态失败:', error);
      showGlobalNotification('error', `${t('settings:ocr.switch_failed')}: ${String(error)}`);
      await loadEngines();
    } finally {
      setSaving(false);
    }
  }, [engines, loadEngines, t]);

  const handleMoveUp = useCallback(async (index: number) => {
    if (index <= 0) return;
    const updated = [...engines];
    [updated[index - 1], updated[index]] = [updated[index], updated[index - 1]];
    updated.forEach((e, i) => { e.priority = i; });
    setEngines(updated);

    try {
      setSaving(true);
      await invoke('update_ocr_engine_priority', {
        engineList: updated.map((e) => ({ configId: e.configId, enabled: e.enabled })),
      });
    } catch (error: unknown) {
      console.error('更新 OCR 引擎优先级失败:', error);
      showGlobalNotification('error', getErrorMessage(error));
      await loadEngines();
    } finally {
      setSaving(false);
    }
  }, [engines, loadEngines]);

  const handleMoveDown = useCallback(async (index: number) => {
    if (index >= engines.length - 1) return;
    const updated = [...engines];
    [updated[index], updated[index + 1]] = [updated[index + 1], updated[index]];
    updated.forEach((e, i) => { e.priority = i; });
    setEngines(updated);

    try {
      setSaving(true);
      await invoke('update_ocr_engine_priority', {
        engineList: updated.map((e) => ({ configId: e.configId, enabled: e.enabled })),
      });
    } catch (error: unknown) {
      console.error('更新 OCR 引擎优先级失败:', error);
      showGlobalNotification('error', getErrorMessage(error));
      await loadEngines();
    } finally {
      setSaving(false);
    }
  }, [engines, loadEngines]);

  const handleRemoveEngine = useCallback(async (configId: string) => {
    try {
      setSaving(true);
      await invoke('remove_ocr_engine', { configId });
      await loadEngines();
      showGlobalNotification('success', t('settings:ocr.engine_removed'));
    } catch (error: unknown) {
      console.error('移除 OCR 引擎失败:', error);
      showGlobalNotification('error', String(error));
    } finally {
      setSaving(false);
    }
  }, [loadEngines, t]);

  const multimodalModels = useMemo(() => {
    return toUnifiedModelInfo(filterOcrEngineCandidateApis(getAllEnabledApis(), engines));
  }, [getAllEnabledApis, toUnifiedModelInfo, engines]);

  const handleAddEngineById = useCallback(async (modelId: string) => {
    if (!modelId) return;
    const config = apiConfigs.find((c) => c.id === modelId);
    if (!config) return;
    try {
      setSaving(true);
      await invoke('add_ocr_engine', {
        configId: config.id,
        model: config.model,
        name: config.name,
      });
      await loadEngines();
      setShowAddDialog(false);
      showGlobalNotification('success', t('settings:ocr.engine_added'));
    } catch (error: unknown) {
      console.error('添加 OCR 引擎失败:', error);
      showGlobalNotification('error', String(error));
    } finally {
      setSaving(false);
    }
  }, [apiConfigs, loadEngines, t]);


  const enabledCount = engines.filter((e) => e.enabled).length;
  // Report the same enabled list shown below, not the default engine type.
  useEffect(() => {
    if (!loading && !saving) onConfiguredChange?.(enabledCount > 0);
  }, [enabledCount, loading, saving, onConfiguredChange]);
  const firstEnabledIndex = engines.findIndex((e) => e.enabled);

  return (
    <section className={cn("text-left overflow-hidden min-w-0", className)}>
      <GroupTitle
        title={t('settings:cards.exam_sheet_ocr_title')}
        description={t('settings:ocr.priority_desc')}
      />

      <div className="rounded-2xl bg-muted px-3 py-3 sm:px-4 flex flex-col gap-2">
        <div className="space-y-px">
          {loading ? (
            <div className="flex items-center justify-center py-6">
              <div className="w-4 h-4 border-2 border-muted-foreground/30 border-t-primary rounded-full animate-spin" />
            </div>
          ) : engines.length > 0 ? (
            engines.map((engine, index) => {
              const displayName = formatOcrEngineDisplayName(engine.engineType, engine.name, t);
              return (
              <div
                key={engine.configId}
                role="group"
                aria-label={displayName}
                className={cn(
                  "group flex items-center gap-2 py-1.5 px-1.5 rounded transition-colors duration-200",
                  engine.enabled ? "" : "opacity-50"
                )}
              >
                {/* 优先级序号 */}
                <span className="w-4 text-center text-2xs text-muted-foreground/50 shrink-0 tabular-nums">
                  {index + 1}
                </span>

                {/* 启用/禁用开关 */}
                <Switch
                  size="sm"
                  checked={engine.enabled}
                  aria-label={displayName}
                  onCheckedChange={() => handleToggleEnabled(engine.configId)}
                  disabled={saving}
                  title={engine.enabled ? t('settings:ocr.click_to_disable') : t('settings:ocr.click_to_enable')}
                  className="shrink-0"
                />

                {/* 引擎信息 */}
                <div className="flex-1 min-w-0 space-y-0">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className={cn(
                      "text-sm truncate",
                      engine.enabled ? "text-foreground" : "text-foreground/50"
                    )}>
                      {displayName}
                    </span>
                    
                    {engine.isFree && (
                      <span className="text-2xs text-success shrink-0">
                        {t('settings:ocr.free')}
                      </span>
                    )}

                    {engine.engineType === 'system_ocr' && (
                      <span className="text-2xs text-primary/80 shrink-0">
                        {t('settings:ocr.offline')}
                      </span>
                    )}
                    
                    {engine.supportsGrounding && (
                      <span className="text-2xs text-info shrink-0">
                        {t('settings:ocr.coordinate_positioning')}
                      </span>
                    )}

                    {index === firstEnabledIndex && engine.enabled && (
                      <span className="text-2xs text-primary/85 shrink-0">
                        {t('settings:ocr.primary')}
                      </span>
                    )}
                  </div>
                  
                  <p className="text-2xs text-muted-foreground/50 leading-relaxed line-clamp-1">
                    {engine.engineType === 'system_ocr'
                      ? t('forms:ocr.system_engine_description')
                      : engine.engineType === 'generic_vlm'
                        ? engine.model
                        : (engine.description || engine.model)}
                  </p>
                </div>

                {/* 操作按钮(触屏常显) */}
                <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100 transition-opacity shrink-0">
                  {/* 触屏下放大到 ≥40px 触控目标，避免 20px 排序/删除按钮误触 */}
                  <DsButton variant="ghost" size="icon" iconOnly onClick={() => handleMoveUp(index)} disabled={index === 0 || saving} className="!h-5 !w-5 !p-0 [@media(pointer:coarse)]:!h-10 [@media(pointer:coarse)]:!w-10 text-muted-foreground/40 hover:text-foreground disabled:invisible" title={t('settings:ocr.move_up')} aria-label={`${t('settings:ocr.move_up')} ${displayName}`}>
                    <CaretUp size={12} weight="bold" />
                  </DsButton>
                  <DsButton variant="ghost" size="icon" iconOnly onClick={() => handleMoveDown(index)} disabled={index === engines.length - 1 || saving} className="!h-5 !w-5 !p-0 [@media(pointer:coarse)]:!h-10 [@media(pointer:coarse)]:!w-10 text-muted-foreground/40 hover:text-foreground disabled:invisible" title={t('settings:ocr.move_down')} aria-label={`${t('settings:ocr.move_down')} ${displayName}`}>
                    <CaretDown size={12} weight="bold" />
                  </DsButton>
                  {engine.engineType !== 'system_ocr' && (
                    <DsButton variant="ghost" size="icon" iconOnly onClick={() => setDeleteTarget({ configId: engine.configId, name: engine.name })} disabled={saving} className="!h-5 !w-5 !p-0 [@media(pointer:coarse)]:!h-10 [@media(pointer:coarse)]:!w-10 text-muted-foreground/30 hover:text-destructive ml-0.5" title={t('common:delete')} aria-label={`${t('settings:a11y.delete')} ${displayName}`}>
                      <X size={12} weight="bold" />
                    </DsButton>
                  )}
                </div>
              </div>
              );
            })
          ) : (
            <div className="mx-1 my-1.5 py-3 px-2">
              <p className="text-xs text-muted-foreground/60">{t('settings:ocr.no_engines')}</p>
              <p className="text-xs text-warning mt-1">
                {t('settings:ocr.siliconflow_hint')}
              </p>
            </div>
          )}
        </div>

        {/* VLM 推理开关 */}
        {!loading && engines.length > 0 && (
          <div className="flex items-center justify-between px-1.5 py-1.5 rounded bg-muted/20">
            <div className="space-y-0">
              <span className="text-xs text-muted-foreground/80">
                {t('settings:ocr.thinking_label')}
              </span>
              <p className="text-2xs text-muted-foreground/50 leading-tight">
                {t('settings:ocr.thinking_desc')}
              </p>
            </div>
            <Switch
              size="sm"
              checked={thinkingEnabled}
              onCheckedChange={async (next) => {
                setThinkingEnabled(next);
                try {
                  await invoke('set_ocr_thinking_enabled', { enabled: next });
                } catch (error: unknown) {
                  setThinkingEnabled(!next);
                  showGlobalNotification('error', getErrorMessage(error));
                }
              }}
              disabled={saving}
              title={thinkingEnabled ? t('settings:ocr.thinking_on') : t('settings:ocr.thinking_off')}
              className="shrink-0"
            />
          </div>
        )}

        {/* 底部操作栏 */}
        {!loading && (
          <div className="flex items-center justify-between px-1 pt-1 border-t border-border/20">
            <div className="flex items-center gap-2">
              <DsButton variant="outline" size="sm" onClick={() => setShowAddDialog(true)} className="text-primary">
                + {t('settings:ocr.add_engine')}
              </DsButton>
              {enabledCount > 1 && (
                <span className="text-2xs text-muted-foreground/40">
                  {t('settings:ocr.fallback_hint', { count: enabledCount })}
                </span>
              )}
            </div>

            {engines.length >= 1 && (
              <DsButton variant="outline" size="sm" onClick={() => setShowTestPanel(!showTestPanel)}>
                {showTestPanel ? t('settings:ocr.collapse_test') : (engines.length >= 2 ? t('settings:ocr.engine_comparison_test') : t('settings:ocr.engine_test'))}
              </DsButton>
            )}
          </div>
        )}

        {/* 添加引擎 - 使用统一模型选择器 */}
        {showAddDialog && (
          <div className="mx-1 mt-1 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium">{t('settings:ocr.select_multimodal_model')}</span>
              <DsButton variant="ghost" size="icon" iconOnly onClick={() => setShowAddDialog(false)} className="!h-5 !w-5 !p-0 [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11 text-muted-foreground/40 hover:text-foreground" aria-label={t('settings:a11y.close')}>
                <X size={12} weight="bold" />
              </DsButton>
            </div>
            <UnifiedModelSelector
              models={multimodalModels}
              value=""
              onChange={handleAddEngineById}
              variant="full"
              placeholder={t('settings:ocr.select_multimodal_model')}
              className="bg-transparent hover:bg-[var(--interactive-hover)] transition-colors"
              popoverClassName="w-[280px]"
            />
            {multimodalModels.length === 0 && (
              <p className="text-xs text-muted-foreground/50 py-1">
                {t('settings:ocr.no_multimodal_available')}
              </p>
            )}
          </div>
        )}

        {/* 引擎对比测试 */}
        {showTestPanel && engines.length >= 1 && (
          <div className="pt-2">
            <OcrEngineTestPanel
              availableModels={engines}
            />
          </div>
        )}
      </div>

      {/* ★ 删除确认对话框 - 替代原生 window.confirm */}
      <DsAlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={t('common:delete')}
        description={deleteTarget ? t('settings:ocr.confirm_remove', { name: deleteTarget.name }) : undefined}
        confirmText={t('common:delete')}
        cancelText={t('common:cancel')}
        confirmVariant="danger"
        loading={saving}
        disabled={saving}
        onConfirm={async () => {
          if (!deleteTarget) return;
          const id = deleteTarget.configId;
          setDeleteTarget(null);
          await handleRemoveEngine(id);
        }}
      />
    </section>
  );
};

export default OcrEngineCard;
