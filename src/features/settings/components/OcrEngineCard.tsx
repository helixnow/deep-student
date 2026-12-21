/**
 * OCR 引擎配置区域
 *
 * 支持多引擎优先级排序 + 启用/禁用开关：
 * - 任务类型决定优先类别，同类引擎按 priority 从上到下使用
 * - 通过上移/下移按钮调整优先级
 * - 每个引擎可独立启用/禁用
 * - 支持将任意多模态模型添加为 OCR 引擎
 * - 引擎故障时自动熔断到下一个
 */

import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import React, { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { CaretUp, CaretDown, X } from '@phosphor-icons/react';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { Switch } from '@/components/ui/shad/Switch';
import { excludeOpenCodeGo } from '@/utils/opencodeGo';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { ModelSettingsLoadState, type ModelLoadState } from './ModelSettingsLoadState';
import { invoke } from '@tauri-apps/api/core';
import { OcrEngineTestPanel } from './OcrEngineTestPanel';
import { formatOcrEngineDisplayName } from './ocrEngineDisplayName';
import { cn } from '@/lib/utils';
import { GroupTitle } from './settingsTabPrimitives';
import { UnifiedModelSelector } from '@/components/shared/UnifiedModelSelector';
import type { ApiConfig } from '@/types';

interface AvailableOcrModel {
  unavailable?: boolean;
  configId: string;
  model: string;
  engineType: string;
  name: string;
  isFree: boolean;
  description?: string | null;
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
  return excludeOpenCodeGo(apis).filter(config =>
    config.enabled && config.isMultimodal && config.id?.trim() && config.model?.trim()
    && !config.isEmbedding && !config.isReranker && !config.isImageGeneration
    && !config.isAudioTranscription && !added.has(config.id));
}

export const OcrEngineCard: React.FC<OcrEngineCardProps> = ({
  className, apiConfigs, toUnifiedModelInfo, onConfiguredChange,
}) => {
  const { t } = useTranslation(['settings', 'common', 'forms']);
  const [loadState, setLoadState] = useState<ModelLoadState>('loading');
  const [saving, setSaving] = useState(false);
  const [engines, setEngines] = useState<AvailableOcrModel[]>([]);
  const [builtinEngines, setBuiltinEngines] = useState<OcrEngineInfo[] | null>(null);
  const [showTestPanel, setShowTestPanel] = useState(false);
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [thinkingEnabled, setThinkingEnabled] = useState<boolean | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ engine: AvailableOcrModel; name: string } | null>(null);
  const operations = useRef({ revision: 0, saving: false, refreshAfterSave: false });
  const popupClass = `ocr-options-${React.useId()}`;
  const addButton = useRef<HTMLButtonElement>(null);
  const selector = useRef<HTMLDivElement>(null);
  const saveControl = useRef<HTMLButtonElement | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const focusAfterChange = useRef<{ id: string; index: number; control?: HTMLButtonElement } | null>(null);

  // 移动节点或禁用到达边界的按钮会让浏览器丢失焦点。按引擎 ID 恢复，
  // 删除时按原位置找相邻行。等待期间已移到其他控件的焦点不应被夺走。
  const showRows = useCallback((rows: AvailableOcrModel[], target?: { id: string; index: number }) => {
    const container = list.current;
    const control = container?.ownerDocument.activeElement;
    const row = control?.closest<HTMLElement>('[data-ocr-id]');
    if (container && row && container.contains(row) && control instanceof HTMLButtonElement) {
      focusAfterChange.current = {
        id: row.dataset.ocrId!, index: Array.from(container.children).indexOf(row), control,
      };
    } else {
      focusAfterChange.current = target ?? null;
    }
    setEngines(rows);
  }, []);

  useLayoutEffect(() => {
    const request = focusAfterChange.current;
    const container = list.current;
    focusAfterChange.current = null;
    if (!request || !container) return;
    const doc = container.ownerDocument;
    if (doc.activeElement !== doc.body && doc.activeElement !== request.control) return;
    const found = engines.findIndex(row => row.configId === request.id);
    const index = found >= 0 ? found : Math.min(request.index, engines.length - 1);
    const control = request.control;
    if (doc.activeElement === control && !control?.disabled && index === request.index) return;
    const destination = control?.isConnected && !control.disabled ? control
      : container.children[index]?.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? addButton.current;
    destination?.focus();
    destination?.scrollIntoView?.({ block: 'nearest' });
  }, [engines]);

  // Chromium 会在开关/选择器临时禁用时移走焦点。
  useLayoutEffect(() => {
    if (saving) return;
    const control = saveControl.current;
    saveControl.current = null;
    if (!control?.isConnected) return;
    const doc = control.ownerDocument;
    const closingOptions = doc.getElementsByClassName(popupClass)[0];
    if (doc.activeElement === doc.body || closingOptions?.contains(doc.activeElement)) {
      (control.disabled ? addButton.current : control)?.focus();
    }
  }, [saving, popupClass]);

  const load = useCallback(async () => {
    if (operations.current.saving) {
      operations.current.refreshAfterSave = true;
      return;
    }
    const revision = ++operations.current.revision;
    try {
      const [rows, builtin, thinking] = await Promise.all([
        invoke<AvailableOcrModel[]>('get_available_ocr_models'),
        invoke<OcrEngineInfo[]>('get_ocr_engines').catch(() => null),
        invoke<boolean>('get_ocr_thinking_enabled').catch(() => null),
      ]);
      if (revision !== operations.current.revision) return;
      if (!Array.isArray(rows)) throw new Error('Invalid OCR list');
      showRows(rows);
      setBuiltinEngines(Array.isArray(builtin) ? builtin : null);
      setThinkingEnabled(typeof thinking === 'boolean' ? thinking : null);
      setLoadState('ready');
    } catch {
      if (revision === operations.current.revision) setLoadState('failed');
    }
  }, [showRows]);

  useRefreshOnReturn(load, loadState !== 'loading');
  useEffect(() => {
    const current = operations.current;
    return () => { current.revision++; };
  }, []);
  useEffect(() => {
    void load();
  }, [load, apiConfigs]);

  // 一次只允许一项修改。打断先前的回前台刷新，失败时直接恢复快照，无需依赖第二次联网。
  type Change =
    | { kind: 'thinking'; enabled: boolean }
    | { kind: 'add' | 'remove'; configId: string }
    | { kind: 'order'; rows: AvailableOcrModel[] };
  const save = async (change: Change, write: () => Promise<boolean>) => {
    const next = change.kind === 'order' ? change.rows : undefined;
    const op = operations.current;
    if (op.saving || loadState !== 'ready') return;
    op.saving = true;
    const revision = ++op.revision;
    setSaving(true);
    if (next) showRows(next);
    if (change.kind === 'thinking') {
      const active = list.current?.ownerDocument.activeElement;
      if (active instanceof HTMLButtonElement) saveControl.current = active;
      setThinkingEnabled(change.enabled);
    } else if (change.kind === 'add') {
      saveControl.current = selector.current?.querySelector<HTMLButtonElement>('button[aria-expanded]') ?? null;
    }
    try {
      const ok = await write();
      if (revision !== op.revision) return;
      if (ok === false) throw new Error('OCR setting rejected');
      const adding = change.kind === 'add';
      const removing = change.kind === 'remove';
      if (adding || removing || (next && ok)) {
        if (adding) setShowAddDialog(false);
        // 宿主可能已合并另一窗口的开关或排序。回读失败时仅提供刷新，不重放写入。
        const rows = await invoke<AvailableOcrModel[]>('get_available_ocr_models').catch(() => null);
        if (revision !== op.revision) return;
        if (!Array.isArray(rows)) {
          setLoadState('failed');
          return;
        }
        const id = 'configId' in change ? change.configId : '';
        showRows(rows, adding || removing ? { id, index: engines.findIndex(row => row.configId === id) } : undefined);
        if (!adding && !removing) return;
        if (rows.some(row => row.configId === id) !== adding) {
          showGlobalNotification('error', t('settings:ocr.saveFailed'));
          return;
        }
        showGlobalNotification('success', adding ? t('settings:ocr.engine_added') : t('settings:ocr.engine_removed'));
      }
    } catch (error) {
      if (revision !== op.revision) return;
      if (next) showRows(engines);
      setThinkingEnabled(thinkingEnabled);
      const conflict = error && typeof error === 'object' && 'error_type' in error && error.error_type === 'Conflict';
      if (conflict) op.refreshAfterSave = true;
      showGlobalNotification('error', conflict ? t('settings:ocr.edit_conflict') : t('settings:ocr.saveFailed'));
    } finally {
      op.saving = false;
      if (revision === op.revision) {
        setSaving(false);
        if (op.refreshAfterSave) {
          op.refreshAfterSave = false;
          void load();
        }
      }
    }
  };

  const saveOrder = (rows: AvailableOcrModel[]) => {
    const next = rows.map((row, priority) => ({ ...row, priority }));
    return save({ kind: 'order', rows: next }, () => invoke<boolean>('update_ocr_engine_priority', {
      engineList: next.map(({ configId, enabled }) => ({ configId, enabled })),
      base: engines,
    }));
  };

  const move = (index: number, offset: number) => {
    const target = index + offset;
    if (!engines[target]) return;
    const next = [...engines];
    [next[index], next[target]] = [next[target], next[index]];
    void saveOrder(next);
  };

  // 对话列表有意排除了专用 OCR 模型。这里使用完整目录的图像输入能力。
  const eligible = useMemo(() => filterOcrEngineCandidateApis(apiConfigs, []), [apiConfigs]);
  const byId = new Map(eligible.map(api => [api.id, api]));
  const added = new Set(engines.map(engine => engine.configId));
  const candidates = eligible.filter(api => !added.has(api.id));
  const multimodalModels = toUnifiedModelInfo(candidates);
  const handleAddEngineById = (id: string) => {
    const config = candidates.find(candidate => candidate.id === id);
    if (!config) return;
    void save({ kind: 'add', configId: id }, () => invoke<boolean>('add_ocr_engine', {
      configId: id, model: config.model, name: config.name?.trim() || config.model,
    }));
  };

  const available = (engine: AvailableOcrModel) => {
    if (engine.unavailable || !engine.configId?.trim() || !engine.model?.trim()) return false;
    if (engine.engineType === 'system_ocr') {
      return builtinEngines !== null && (!builtinEngines.length || builtinEngines.some(e => e.engineType === 'system_ocr'));
    }
    return !apiConfigs.length || byId.has(engine.configId);
  };
  const active = engines.filter(engine => engine.enabled && available(engine));
  // 与 buildOcrRuntimeCandidates 的 FreeText 分组一致，优先专用和本机引擎。
  const primary = active.find(engine => [
    'system_ocr', 'system', 'native', 'deepseek_ocr', 'deepseek-ocr', 'deepseek',
    'paddle_ocr_vl', 'paddleocr-vl', 'paddleocr_vl', 'paddle',
    'paddle_ocr_vl_v1', 'paddleocr-vl-v1', 'paddleocr_vl_v1',
  ].includes(engine.engineType.toLowerCase())) ?? active[0];
  const names = useMemo(() => {
    const labels = engines.map(row =>
      formatOcrEngineDisplayName(row.engineType, row.name?.trim() || row.model || row.configId, t));
    const details = engines.map(row =>
      apiConfigs.find(api => api.id === row.configId)?.vendorName?.trim() || row.model);
    return new Map(engines.map((row, index) => {
      const label = labels[index];
      const duplicate = labels.some((name, i) => i !== index && name === label);
      if (!duplicate) return [row.configId, label];
      const ambiguous = labels.some((name, i) => i !== index && name === label && details[i] === details[index]);
      const detail = ambiguous ? row.configId : details[index];
      return [row.configId, `${label} · ${detail}`];
    }));
  }, [engines, apiConfigs, t]);
  const testable = active.filter(engine => engine.engineType === 'system_ocr' || byId.has(engine.configId));
  const waitingForProfile = testable.some(engine =>
    engine.engineType !== 'system_ocr' && byId.get(engine.configId)?.model !== engine.model);
  const enabledCount = active.length;
  useEffect(() => {
    if (loadState === 'ready' && !saving) onConfiguredChange?.(enabledCount > 0);
  }, [enabledCount, loadState, saving, onConfiguredChange]);

  const retry = () => {
    if (operations.current.saving) return;
    setLoadState('loading');
    void load();
  };
  const closeSelector = () => {
    setShowAddDialog(false);
    addButton.current?.focus();
  };
  // 选项渲染在 portal 中，Tab 先进入当前选择器的搜索框。
  const enterOptions = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab' || event.shiftKey || event.defaultPrevented) return;
    const trigger = event.target;
    if (!(trigger instanceof HTMLButtonElement) || trigger.getAttribute('aria-expanded') !== 'true') return;
    const panel = trigger.ownerDocument.getElementsByClassName(popupClass)[0];
    const search = panel?.querySelector<HTMLInputElement>('input[type="search"]');
    if (search) {
      event.preventDefault();
      search.focus();
    }
  };

  return (
    <section className={cn("text-left overflow-hidden min-w-0", className)}>
      <GroupTitle
        title={t('settings:cards.exam_sheet_ocr_title')}
        description={t('settings:ocr.priority_desc')}
      />

      <div className="rounded-2xl bg-muted px-3 py-3 sm:px-4 flex flex-col gap-2">
        <div ref={list} aria-busy={saving || loadState === 'loading'} className="space-y-px">
          {loadState !== 'ready' ? (
            <ModelSettingsLoadState state={loadState} retry={retry} />
          ) : engines.length > 0 ? (
            engines.map((engine, index) => {
              const usable = available(engine);
              const displayName = names.get(engine.configId)!;
              const unavailableId = usable ? undefined : `${popupClass}-unavailable-${index}`;
              return (
              <div
                key={engine.configId}
                data-ocr-id={engine.configId}
                role="group"
                aria-label={displayName}
                className="group/ocr flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5 px-1.5 rounded transition-colors duration-200 [@media(pointer:coarse)]:min-h-12"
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
                  aria-describedby={unavailableId}
                  onCheckedChange={enabled => void saveOrder(engines.map(row =>
                    row.configId === engine.configId ? { ...row, enabled } : row))}
                  disabled={!usable && !engine.enabled}
                  aria-disabled={saving || undefined}
                  title={engine.enabled ? t('settings:ocr.click_to_disable') : t('settings:ocr.click_to_enable')}
                  className="shrink-0"
                />

                {/* 引擎信息 */}
                <div className="flex-1 basis-40 min-w-0 space-y-0 [overflow-wrap:anywhere]">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className={cn(
                      "text-sm min-w-0",
                      engine.enabled ? "text-foreground" : "text-muted-foreground"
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

                    {!usable && <span id={unavailableId} className="text-xs text-warning">{t('settings:searchEngine.unavailable')}</span>}

                    {engine === primary && (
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
                <div className="ml-auto flex shrink-0 items-center gap-0.5 opacity-0 pointer-events-none group-hover/ocr:opacity-100 group-hover/ocr:pointer-events-auto group-focus-within/ocr:opacity-100 group-focus-within/ocr:pointer-events-auto [@media(pointer:coarse)]:opacity-100 [@media(pointer:coarse)]:pointer-events-auto">
                  {/* DsButton 在触屏上保留 44px 最小命中区 */}
                  <DsButton variant="ghost" size="icon" iconOnly onClick={() => move(index, -1)}
                    disabled={index === 0} aria-disabled={saving || undefined}
                    className="lg:!h-6 lg:!w-6 !p-0 text-muted-foreground hover:text-foreground disabled:invisible"
                    title={t('settings:ocr.move_up')} aria-label={`${t('settings:ocr.move_up')} ${displayName}`}>
                    <CaretUp size={12} weight="bold" />
                  </DsButton>
                  <DsButton variant="ghost" size="icon" iconOnly onClick={() => move(index, 1)}
                    disabled={index === engines.length - 1} aria-disabled={saving || undefined}
                    className="lg:!h-6 lg:!w-6 !p-0 text-muted-foreground hover:text-foreground disabled:invisible"
                    title={t('settings:ocr.move_down')} aria-label={`${t('settings:ocr.move_down')} ${displayName}`}>
                    <CaretDown size={12} weight="bold" />
                  </DsButton>
                  {engine.engineType !== 'system_ocr' && (
                    <DsButton variant="ghost" size="icon" iconOnly aria-disabled={saving || undefined}
                      onClick={() => { if (!saving) setDeleteTarget({ engine, name: displayName }); }}
                      className="lg:!h-6 lg:!w-6 !p-0 text-muted-foreground hover:text-destructive ml-0.5"
                      title={t('common:delete')} aria-label={`${t('settings:a11y.delete')} ${displayName}`}>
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
        {loadState === 'ready' && (thinkingEnabled === null || builtinEngines === null) && (
          <ModelSettingsLoadState state="failed" retry={retry} />
        )}
        {loadState === 'ready' && thinkingEnabled !== null && engines.length > 0 && (
          <div className="flex min-h-11 items-center justify-between gap-3 px-1.5 py-1.5 rounded bg-muted/20">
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
              aria-label={t('settings:ocr.thinking_label')}
              onCheckedChange={enabled => void save({ kind: 'thinking', enabled }, () => invoke<boolean>('set_ocr_thinking_enabled', { enabled }))}
              disabled={saving}
              title={thinkingEnabled ? t('settings:ocr.thinking_on') : t('settings:ocr.thinking_off')}
              className="shrink-0"
            />
          </div>
        )}

        {/* 底部操作栏 */}
        {loadState === 'ready' && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-1 pt-2 border-t border-border/20">
            <div className="contents">
              <DsButton ref={addButton} variant="outline" size="sm" disabled={saving} aria-expanded={showAddDialog}
                onClick={() => setShowAddDialog(open => !open)} className="text-primary">
                + {t('settings:ocr.add_engine')}
              </DsButton>
              {enabledCount > 1 && (
                <span className="order-last flex-auto text-2xs text-muted-foreground">
                  {t('settings:ocr.fallback_hint', { count: enabledCount })}
                </span>
              )}
            </div>

            {testable.length > 0 && (
              <DsButton variant="outline" size="sm" disabled={saving} aria-expanded={showTestPanel} onClick={() => setShowTestPanel(!showTestPanel)}>
                {showTestPanel ? t('settings:ocr.collapse_test') : (testable.length >= 2 ? t('settings:ocr.engine_comparison_test') : t('settings:ocr.engine_test'))}
              </DsButton>
            )}
          </div>
        )}

        {/* 添加引擎 - 使用统一模型选择器 */}
        {loadState === 'ready' && showAddDialog && (
          <div ref={selector} className="mx-1 mt-1 min-w-0 space-y-1.5 [&>div]:w-full" onKeyDown={enterOptions}>
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium">{t('settings:ocr.select_multimodal_model')}</span>
              <DsButton variant="ghost" size="icon" iconOnly onClick={closeSelector} disabled={saving} className="lg:!h-6 lg:!w-6 !p-0 text-muted-foreground/40 hover:text-foreground" aria-label={t('settings:a11y.close')}>
                <X size={12} weight="bold" />
              </DsButton>
            </div>
            <UnifiedModelSelector
              disabled={saving || multimodalModels.length === 0}
              models={multimodalModels}
              value=""
              onChange={handleAddEngineById}
              variant="full"
              placeholder={t('settings:ocr.select_multimodal_model')}
              className="bg-transparent hover:bg-[var(--interactive-hover)] transition-colors"
              popoverClassName={cn(popupClass, 'w-[min(280px,calc(100vw-2rem))] flex flex-col max-h-[calc(100dvh-2rem)] [&>div:last-child]:min-h-0')}
            />
            {multimodalModels.length === 0 && (
              <p className="text-xs text-muted-foreground/50 py-1">
                {t('settings:ocr.no_multimodal_available')}
              </p>
            )}
          </div>
        )}

        {/* 引擎对比测试 */}
        {loadState === 'ready' && showTestPanel && testable.length > 0 && (
          <div className="pt-2">
            <OcrEngineTestPanel
              availableModels={testable.map(row => ({
                ...row, name: names.get(row.configId)!, vendorId: byId.get(row.configId)?.vendorId,
              }))}
              disabled={saving || waitingForProfile}
              thinkingEnabled={thinkingEnabled}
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
        className="[&>div:first-child]:min-h-0 [&>div:first-child]:shrink [&>div:first-child]:overflow-y-auto"
        description={deleteTarget ? t('settings:ocr.confirm_remove', { name: deleteTarget.name }) : undefined}
        confirmText={t('common:delete')}
        cancelText={t('common:cancel')}
        confirmVariant="danger"
        loading={saving}
        disabled={saving}
        onConfirm={async () => {
          if (!deleteTarget) return;
          const base = deleteTarget.engine;
          setDeleteTarget(null);
          await save({ kind: 'remove', configId: base.configId }, () => invoke<boolean>('remove_ocr_engine', {
            configId: base.configId, base,
          }));
        }}
      />
    </section>
  );
};

export default OcrEngineCard;
