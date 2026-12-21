import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import type { Dispatch, SetStateAction } from 'react';
import { addTypedEventListener } from '@/events';
import type { ThemeMode, ThemePalette } from '@/hooks/useTheme';
import type { ApiConfig, ModelAssignments } from '@/types';
import { normalizeConfigFromWire } from '@/utils/configApi';
import type { ModelLoadState } from './ModelSettingsLoadState';
import { readAssignments } from './settingsModelAssignments';
import { normalizeMcpToolList } from './mcpUtils';
import type { SystemConfig } from './types';

const isTauri = typeof window !== 'undefined' && (window as any).__TAURI_INTERNALS__;
const invoke = isTauri ? tauriInvoke : null;

/**
 * Settings 外壳的配置来源同步：后端 ApiConfig 列表、模型分配、主题与 MCP 工具列表。
 *
 * 这些 effect 只维护「配置从哪来 / 何时覆盖」这一件事，不包含任何分区 UI 状态，
 * 因此从 Settings.tsx 下沉为独立 hook；执行顺序与改造前一致（同一个外壳位置注册）。
 * auto-save 依赖 handleSave，仍留在外壳，避免本 hook 反向依赖配置加载器。
 */
export function useSettingsConfigSources({
  config,
  setConfig,
  modelAssignments,
  themeMode,
  themePalette,
}: {
  config: SystemConfig;
  setConfig: Dispatch<SetStateAction<SystemConfig>>;
  modelAssignments: ModelAssignments;
  themeMode: ThemeMode;
  themePalette: ThemePalette;
}) {
  // 目录和分配的读请求可分别乱序返回；失败时保留上一次成功值，不能伪装成空目录。
  const [catalogState, setCatalogState] = useState<ModelLoadState>(invoke ? 'loading' : 'ready');
  const [assignmentState, setAssignmentState] = useState<ModelLoadState>(invoke ? 'loading' : 'ready');
  const reads = useRef({ catalog: 0, assignments: 0 });

  const refreshApiConfigsFromBackend = useCallback(async () => {
    if (!invoke) return;
    const request = ++reads.current.catalog;
    try {
      const result = await invoke<ApiConfig[]>('get_api_configurations');
      if (request !== reads.current.catalog) return;
      const apiConfigs = result.map(api => normalizeConfigFromWire(api));
      setConfig(prev => ({ ...prev, apiConfigs }));
      setCatalogState('ready');
    } catch {
      if (request === reads.current.catalog) setCatalogState('failed');
    }
  }, [setConfig]);

  const applyAssignments = useCallback((values: ModelAssignments) => {
    setConfig(prev => ({
      ...prev,
      model2ConfigId: values.model2_config_id || '',
      ankiCardModelConfigId: values.anki_card_model_config_id || '',
      qbank_ai_grading_model_config_id: values.qbank_ai_grading_model_config_id || '',
      qbank_ai_generation_model_config_id:
        values.qbank_ai_generation_model_config_id || '',
      rerankerModelConfigId: values.reranker_model_config_id || '',
      exam_sheet_ocr_model_config_id: values.exam_sheet_ocr_model_config_id || '',
      translation_model_config_id: values.translation_model_config_id || '',
      chat_title_model_config_id: values.chat_title_model_config_id || '',
      // 多模态知识库模型（嵌入模型通过维度管理设置）
      vl_reranker_model_config_id: values.vl_reranker_model_config_id || '',
      memory_decision_model_config_id: values.memory_decision_model_config_id || '',
      voice_input_asr_model_config_id: values.voice_input_asr_model_config_id || '',
      image_generation_model_config_id: values.image_generation_model_config_id || '',
      compaction_model_config_id: values.compaction_model_config_id || '',
      translation_display_mode: (values.translation_display_mode === 'streaming' ? 'streaming' : 'aligned'),
    }));
  }, [setConfig]);

  // 宿主模式下只使用带序号的读取，避免 useVendorModels 的旧快照覆盖新分配。
  useEffect(() => {
    if (!invoke) applyAssignments(modelAssignments);
  }, [modelAssignments, applyAssignments]);

  const refreshAssignments = useCallback(async () => {
    if (!invoke) return;
    const request = ++reads.current.assignments;
    try {
      const values = await readAssignments();
      if (request !== reads.current.assignments) return;
      applyAssignments(values);
      setAssignmentState('ready');
    } catch {
      if (request === reads.current.assignments) setAssignmentState('failed');
    }
  }, [applyAssignments]);

  const refreshModels = useCallback(() => {
    void refreshApiConfigsFromBackend();
    void refreshAssignments();
  }, [refreshApiConfigsFromBackend, refreshAssignments]);

  useEffect(() => {
    if (!invoke) return;
    const currentReads = reads.current;
    refreshModels();
    const offCatalog = addTypedEventListener('api_configurations_changed', refreshModels);
    const offAssignments = addTypedEventListener('model_assignments_changed', refreshAssignments);
    return () => {
      currentReads.catalog++;
      currentReads.assignments++;
      offCatalog();
      offAssignments();
    };
  }, [refreshModels, refreshAssignments]);

  useEffect(() => {
    setConfig(prev => {
      if (prev.theme === themeMode && prev.themePalette === themePalette) {
        return prev;
      }
      return {
        ...prev,
        theme: themeMode,
        themePalette,
      };
    });
  }, [themeMode, themePalette, setConfig]);

  useEffect(() => {
    if (!Array.isArray(config.mcpTools)) {
      const normalized = normalizeMcpToolList(config.mcpTools);
      setConfig(prev => ({ ...prev, mcpTools: normalized }));
    }
  }, [config.mcpTools, setConfig]);

  const modelLoadState: ModelLoadState = catalogState === 'failed' || assignmentState === 'failed'
    ? 'failed'
    : catalogState === 'loading' || assignmentState === 'loading' ? 'loading' : 'ready';

  const retryModels = useCallback(() => {
    setCatalogState('loading');
    setAssignmentState('loading');
    refreshModels();
  }, [refreshModels]);

  return { refreshApiConfigsFromBackend, modelLoadState, retryModels };
}
