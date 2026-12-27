import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { VendorConfig, ModelProfile, ApiConfig, ModelAssignments } from '@/types';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { dispatchTypedEvent } from '@/events';
import { getErrorMessage } from '@/utils/errorUtils';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { GENERAL_DEFAULT_MIN_P, GENERAL_DEFAULT_TOP_K, initialModelForm } from './ShadApiEditModal';
import {
  convertProfileToApiConfig,
  convertApiConfigToProfile,
  defaultApiProtocolForProvider,
  getAllowedApiProtocolsForProviderType,
  inferProviderTypeFromBaseUrl,
  isModelProfileEnabled,
  normalizeApiProtocolForProviderType,
  normalizeBaseUrl,
  providerTypeFromConfig,
} from './modelConverters';
import {
  providerSupportsOpenAiResponses,
  resolveOfficialNativeProtocol,
} from '@/utils/providerProtocolRegistry';
import { inferCapabilities, getModelDefaultParameters, applyProviderSpecificAdjustments } from '@/utils/modelCapabilities';
import { inferApiCapabilities } from '@/utils/apiCapabilityEngine';
import { announceCredentialChange } from './VendorApiKeyField';
import type { VendorModelAddPayload } from './vendorModelService';
import { type UnifiedModelInfo } from '@/components/shared/UnifiedModelSelector';
import { isEnteredCredential, safeParseOrigin, vendorCredentialChange } from './vendorProtocolFormUtils';
import { ConfigEditConflict, getModelProfiles, getVendorConfigs } from '@/utils/configApi';
import type { ModelSettingsSession } from './modelSettingsSession';
import type { InlineEditState } from './VendorSettingsContext';
import type { UseSettingsVendorStateDeps } from './hookDepsTypes';
import { buildVendorOrderMap, sortApiConfigsByVendorOrder, sortVendorsBySettingsOrder } from '@/utils/modelSorting';
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import type { ConnectionTestOutcome } from '@/utils/settingsApi';
import {
  getVisibleVoiceInputApis,
  type VoiceInputSelectableApi,
} from '@/voice-input/modelSelection';
import { isImageGenerationApi, readAssignments, runAssignmentWrite } from './settingsModelAssignments';
import { isChatGenerationModel } from '@/utils/chatModelEligibility';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;
const isTauri = typeof window !== 'undefined' && (window as any).__TAURI_INTERNALS__;
const invoke = isTauri ? tauriInvoke : null;

function modelReferenceKeys(assignments: ModelAssignments, profileId: string) {
  return (Object.keys(assignments) as Array<keyof ModelAssignments>).filter(
    (key): key is Exclude<keyof ModelAssignments, 'translation_display_mode'> =>
      key !== 'translation_display_mode' && assignments[key] === profileId,
  );
}

// A form displays inherited defaults, and cannot represent every legacy field.
// Apply only the fields that changed in this editor to the freshly read row.
// The host checks the same read again when it serializes concurrent writers.
function applyModelEdits(original: ModelProfile, initial: ApiConfig, submitted: ApiConfig, current: ModelProfile) {
  const before = convertApiConfigToProfile(initialModelForm(initial), original.vendorId);
  const after = convertApiConfigToProfile(submitted, original.vendorId);
  const merged = { ...current };
  const apply = <K extends keyof ModelProfile>(key: K) => {
    if (key === 'enabled' || key === 'status' || key === 'isFavorite') return;
    if (before[key] === after[key] || (before[key] == null && after[key] == null)) return;
    if (original[key] !== current[key] && after[key] !== current[key]) throw new ConfigEditConflict();
    merged[key] = after[key];
  };
  for (const key of Object.keys(after) as (keyof ModelProfile)[]) apply(key);
  if (!isModelProfileEnabled(current)) {
    merged.enabled = false;
    merged.status = 'disabled';
  }
  return merged;
}

export function useSettingsVendorState(deps: UseSettingsVendorStateDeps) {
  // P2-13：closeRightPanel 单一来源——直接使用 Settings.tsx 传入的实现，不再本地重复定义
  const { resolvedApiConfigs, vendorLoading, vendorSaving, vendors, modelProfiles, modelAssignments, config, t, loading, upsertVendor: persistVendor, upsertModelProfile, persistAssignments, persistModelProfiles, persistVendors, refreshVendors, refreshProfiles, refreshApiConfigsFromBackend, isSmallScreen, setScreenPosition, setRightPanelType, activeTab, deleteVendorById: deleteVendor, closeRightPanel } = deps;

  const apiConfigsForApisTab = resolvedApiConfigs;
  const [selectedVendorId, setSelectedVendorId] = useState<string | null>(null);
  const [vendorModalOpen, setVendorModalOpen] = useState(false);
  const [editingVendor, setEditingVendor] = useState<VendorConfig | null>(null);
  const [isEditingVendor, setIsEditingVendor] = useState(false);
  const [vendorFormData, setVendorFormData] = useState<Partial<VendorConfig>>({});
  const [modelEditor, setModelEditor] = useState<{ vendor: VendorConfig; profile?: ModelProfile; api: ApiConfig } | null>(null);
  const savingLockRef = useRef(false);
  // Keep one inline editor per provider in this settings window. Never render
  // the previous provider's form during the render before selection effects run.
  const [inlineEditors, setInlineEditors] = useState(() => new Map<string, InlineEditState & { adding?: boolean; profile?: ModelProfile }>());
  const [modelDeleteDialog, setModelDeleteDialog] = useState<{
    profile: ModelProfile;
    referencingKeys: Array<keyof ModelAssignments>;
  } | null>(null);
  const [vendorDeleteDialog, setVendorDeleteDialog] = useState<VendorConfig | null>(null);
  const [testingApi, setTestingApi] = useState<string | null>(null);
  const [updatingReferences, setUpdatingReferences] = useState(false);
  const [modelSave, setModelSave] = useState<ModelSettingsSession['modelSave']>(null);
  const vendorBusy = vendorLoading || vendorSaving || updatingReferences || modelSave?.status === 'saving';
  const sortedVendors = useMemo(() => {
    return sortVendorsBySettingsOrder(vendors);
  }, [vendors]);
  const vendorOrderMap = useMemo(() => buildVendorOrderMap(vendors), [vendors]);
  const profileCountByVendor = useMemo(() => {
    const map = new Map<string, number>();
    modelProfiles.forEach(profile => {
      map.set(profile.vendorId, (map.get(profile.vendorId) ?? 0) + 1);
    });
    return map;
  }, [modelProfiles]);
  // 首次打开设置页时优先默认选中「已配置且有可用模型」的供应商，避免预配置环境落到未配置的空模板
  const defaultVendor = useMemo(() => {
    if (sortedVendors.length === 0) return null;
    const configuredWithModels = sortedVendors.find(
      v => Boolean((v.apiKey || '').trim()) && (profileCountByVendor.get(v.id) ?? 0) > 0,
    );
    if (configuredWithModels) return configuredWithModels;
    const configured = sortedVendors.find(v => Boolean((v.apiKey || '').trim()));
    return configured ?? sortedVendors[0];
  }, [sortedVendors, profileCountByVendor]);
  const selectedVendor = useMemo(() => {
    if (sortedVendors.length === 0) {
      return null;
    }
    if (!selectedVendorId) {
      return defaultVendor;
    }
    return sortedVendors.find(v => v.id === selectedVendorId) ?? defaultVendor;
  }, [sortedVendors, selectedVendorId, defaultVendor]);
  const owner = selectedVendor?.id;
  const inlineEditState = owner ? inlineEditors.get(owner) ?? null : null;
  const isAddingNewModel = Boolean(inlineEditState?.adding);
  const setInlineEditState = (next: InlineEditState | null) => {
    if (!owner) return;
    setInlineEditors(current => {
      if (next) {
        const profile = modelProfiles.find(row => row.vendorId === owner && row.id === next.profileId);
        return new Map(current).set(owner, { ...next, profile });
      }
      if (current.get(owner) !== inlineEditState) return current;
      const remaining = new Map(current);
      remaining.delete(owner);
      return remaining;
    });
  };
  const setIsAddingNewModel = (adding: boolean) => {
    if (!owner) return;
    setInlineEditors(current => {
      const editor = current.get(owner);
      if (!editor || Boolean(editor.adding) === adding) return current;
      return new Map(current).set(owner, { ...editor, adding });
    });
  };

  const editors = useRef({ modelEditor, inlineEditState, vendorFormData, owner });
  React.useLayoutEffect(() => {
    editors.current = { modelEditor, inlineEditState, vendorFormData, owner };
    return () => {
      editors.current = { modelEditor: null, inlineEditState: null, vendorFormData: {}, owner: undefined };
    };
  }, [modelEditor, inlineEditState, vendorFormData, owner]);
  const isEditorOpen = (api: ApiConfig) =>
    editors.current.modelEditor?.api === api || editors.current.inlineEditState?.api === api;

  const mobileTrigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (modelEditor || vendorBusy || !mobileTrigger.current) return;
    const trigger = mobileTrigger.current;
    mobileTrigger.current = null;
    const active = trigger.ownerDocument.activeElement;
    if (isSmallScreen && activeTab === 'apis' && trigger.isConnected && !trigger.closest('[inert]') &&
        (active === trigger.ownerDocument.body || active?.closest('[data-mobile-shell="header"]'))) {
      trigger.focus({ preventScroll: true });
    }
  }, [modelEditor, vendorBusy, isSmallScreen, activeTab]);

  // Release the failed draft once its editor has been cancelled or replaced.
  useEffect(() => {
    if (modelSave && modelSave.status !== 'saving' && modelEditor?.api !== modelSave.api &&
        !Array.from(inlineEditors.values()).some(editor => editor.api === modelSave.api)) {
      if (modelSave.status === 'conflict') void refreshProfiles?.();
      setModelSave(null);
    }
  }, [inlineEditors, modelEditor, modelSave, refreshProfiles]);

  useEffect(() => {
    setInlineEditors(current => {
      if (!current.size) return current;
      const valid = new Map(current);
      for (const [id, editor] of current) {
        if (!vendors.some(v => v.id === id) || (!editor.adding &&
            !modelProfiles.some(p => p.vendorId === id && p.id === editor.profileId))) {
          valid.delete(id);
        }
      }
      return valid.size === current.size ? current : valid;
    });
  }, [vendors, modelProfiles]);

  const selectedVendorProfiles = useMemo(
    () => (selectedVendor ? modelProfiles.filter(mp => mp.vendorId === selectedVendor.id) : []),
    [modelProfiles, selectedVendor]
  );
  const selectedVendorModels = useMemo(() => {
    if (!selectedVendor) return [];
    const seenIds = new Set<string>();
    const seenModels = new Set<string>();
    const rows: Array<{ profile: ModelProfile; api: ApiConfig }> = [];
    for (const profile of selectedVendorProfiles) {
      const trimmedModel = (profile.model ?? '').trim();
      if (!trimmedModel) continue;
      const normalizedLabel = (profile.label ?? '').trim().toLowerCase() || trimmedModel.toLowerCase();
      const normalizedEffort = (profile.reasoningEffort ?? '').trim().toLowerCase();
      const modelKey = `${trimmedModel.toLowerCase()}\u0000${normalizedLabel}\u0000${normalizedEffort}`;
      if (seenIds.has(profile.id) || seenModels.has(modelKey)) continue;
      const api = convertProfileToApiConfig(profile, selectedVendor);
      if (!api) continue;
      seenIds.add(profile.id);
      seenModels.add(modelKey);
      rows.push({ profile, api });
    }
    // 收藏的模型置顶
    return rows.sort((a, b) => {
      if (a.profile.isFavorite && !b.profile.isFavorite) return -1;
      if (!a.profile.isFavorite && b.profile.isFavorite) return 1;
      return 0;
    });
  }, [selectedVendorProfiles, selectedVendor]);
  const selectedVendorIsSiliconflow = ((selectedVendor?.providerType ?? '').toLowerCase() === 'siliconflow');
  useEffect(() => {
    // Saving a new provider starts an asynchronous catalog reload. The
    // previous catalog cannot tell us whether the selected ID still exists.
    if (vendorLoading) return;
    if (sortedVendors.length === 0) {
      setSelectedVendorId(null);
      return;
    }
    if (!selectedVendorId || !sortedVendors.some(v => v.id === selectedVendorId)) {
      setSelectedVendorId((defaultVendor ?? sortedVendors[0]).id);
    }
  }, [vendorLoading, sortedVendors, selectedVendorId, defaultVendor]);

  // Connection fields (including credentials) never follow a provider change.
  useEffect(() => {
    setIsEditingVendor(false);
    setVendorFormData({});
  }, [owner]);

  const testRequest = useRef({ sequence: 0 });
  React.useLayoutEffect(() => {
    const request = testRequest.current;
    setTestingApi(null);
    return () => { request.sequence++; };
  }, [selectedVendorModels, activeTab]);

  const testApiConnection = async (api: ApiConfig) => {
    if (!invoke) {
      showGlobalNotification('info', t('settings:api.modal.test_connection_unavailable'));
      return;
    }
    if (api.isBuiltin) {
      // 内置模型同样允许测试（后端可通过 vendor_id 从安全存储读取真实密钥）
      showGlobalNotification('info', t('settings:notifications.api_test_start', { name: api.name }));
    }

    // 注意：API 密钥可能是 *** 占位符（安全遮蔽），后端会从安全存储获取真实密钥
    // 前端只检查是否完全没有配置（空字符串且没有 vendorId）
    const apiKeyTrimmed = (api.apiKey || '').trim();
    const hasVendorId = !!api.vendorId;
    const usesNoApiKey = api.authMode === 'none';
    
    // 如果 apiKey 是空且没有 vendorId，才报错（占位符如 *** 由后端处理）
    if (!usesNoApiKey && !apiKeyTrimmed && !hasVendorId) {
      showGlobalNotification('error', t('settings:notifications.api_key_required'));
      return;
    }

    if (!api.model.trim()) {
      showGlobalNotification('error', t('common:model_name_required'));
      return;
    }

    const sequence = ++testRequest.current.sequence;
    setTestingApi(api.id);
    const testStartedAt = performance.now();

    try {
      // 使用用户指定的模型名称进行测试
      // 传递 vendor_id 以便后端从安全存储获取真实密钥
      const vendorId = api.vendorId;
      // 键名以 contracts/ipc test_api_connection 为准（Rust 参数 supports_openai_responses → supportsOpenaiResponses）。
      const outcome = await invoke<ConnectionTestOutcome>('test_api_connection', {
        apiKey: api.apiKey,
        apiBase: api.baseUrl,
        apiProtocol: api.apiProtocol,
        supportsOpenaiResponses: api.supportsOpenAIResponses,
        providerType: api.providerType,
        providerScope: api.providerScope,
        authMode: api.authMode,
        modelAdapter: api.modelAdapter,
        model: api.model, // 传递用户指定的模型名称
        vendorId, // 传递供应商 ID 以便后端获取真实密钥
        headers: api.headers,
        // 能力字段透传：后端据此构造与生产一致的探测请求（推理方言/思考开关/模型类型）
        isEmbedding: api.isEmbedding,
        isReranker: api.isReranker,
        isImageGeneration: api.isImageGeneration,
        isReasoning: api.isReasoning,
        supportsReasoning: api.supportsReasoning,
        enableThinking: api.enableThinking,
        thinkingBudget: api.thinkingBudget,
        includeThoughts: api.includeThoughts,
        reasoningEffort: api.reasoningEffort,
        maxOutputTokens: api.maxOutputTokens,
        maxTokensLimit: api.maxTokensLimit,
        geminiApiVersion: api.geminiApiVersion,
      });

      if (sequence !== testRequest.current.sequence) return;
      if (outcome?.ok) {
        const latencyMs = outcome.latencyMs ?? Math.round(performance.now() - testStartedAt);
        showGlobalNotification(
          'success',
          t('settings:notifications.api_test_success', { name: api.name, model: api.model }),
          outcome.warning ?? t('settings:notifications.api_test_latency', { latency: latencyMs})
        );
      } else {
        showGlobalNotification(
          'error',
          t('settings:notifications.api_test_failed', { name: api.name, model: api.model }),
          outcome?.message
        );
      }
    } catch {
      if (sequence !== testRequest.current.sequence) return;
      showGlobalNotification('error', t('settings:notifications.api_test_failed', { name: api.name, model: api.model }));
    } finally {
      if (sequence === testRequest.current.sequence) setTestingApi(null);
    }
  };

  // A successful credential rotation can read back as the same mask. Invalidate
  // its directory immediately, even if a later profile or assignment save fails.
  const upsertVendor = useCallback(async (draft: VendorConfig) => {
    const saved = await persistVendor(draft);
    if (draft.providerType?.toLowerCase() === 'siliconflow' || saved.id === 'builtin-siliconflow') {
      const previous = vendors.find(vendor => vendor.id === saved.id);
      const primary = draft.apiKey?.trim() ?? '';
      const backups = draft.apiKeys ?? [];
      const oldBackups = previous?.apiKeys ?? [];
      if (primary !== (previous?.apiKey?.trim() ?? '') || backups.length !== oldBackups.length ||
          backups.some((value, index) => value !== oldBackups[index])) {
        announceCredentialChange(saved.id, Boolean(primary || backups.some(value => value.trim())));
      }
    }
    return saved;
  }, [persistVendor, vendors]);

  const ensureVendorForConfig = useCallback(
    async (configData: Omit<ApiConfig, 'id'>, catalog = vendors) => {
      const normalizedBase = normalizeBaseUrl(configData.baseUrl || '');
      const normalizedKey = (configData.apiKey || '').trim();
      const providerType = providerTypeFromConfig(configData.providerType, configData.modelAdapter);
      const existing =
        catalog.find(
          vendor =>
            (!configData.vendorId || vendor.id === configData.vendorId) &&
            normalizeBaseUrl(vendor.baseUrl || '') === normalizedBase &&
            (vendor.providerType === providerType || (!vendor.providerType && providerType === 'openai'))
        ) ?? null;
      if (existing) {
        let needsUpdate = false;
        const updated: VendorConfig = { ...existing };
        if (normalizedKey && normalizedKey !== (existing.apiKey || '').trim()) {
          updated.apiKey = normalizedKey;
          needsUpdate = true;
        }
        if (configData.vendorName && configData.vendorName !== existing.name) {
          updated.name = configData.vendorName;
          needsUpdate = true;
        }
        if (needsUpdate) {
          return upsertVendor(updated);
        }
        return existing;
      }
      if (configData.vendorId) throw new Error(t('settings:mcp.vendor_not_found'));
      const newVendor: VendorConfig = {
        id: '',
        name: configData.vendorName || configData.name || `${providerType.toUpperCase()} Vendor`,
        providerType,
        apiProtocol:
          configData.apiProtocol ??
          defaultApiProtocolForProvider(providerType, {
            model: configData.model,
            baseUrl: configData.baseUrl,
            adapter: configData.modelAdapter,
          }),
        baseUrl: configData.baseUrl,
        apiKey: configData.apiKey,
        headers: configData.headers ?? {},
        rateLimitPerMinute: undefined,
        defaultTimeoutMs: undefined,
        notes: undefined,
        isBuiltin: false,
        isReadOnly: false,
      };
      return upsertVendor(newVendor);
    },
    [t, upsertVendor, vendors]
  );

  const maskApiKey = (key?: string | null) => {
    if (!key) return '***';
    const length = key.length;
    if (length <= 6) {
      return `${'*'.repeat(Math.max(length - 2, 0))}${key.slice(-2)}`;
    }
    return `${key.slice(0, 3)}****${key.slice(-3)}`;
  };

  const getProviderDisplayName = useCallback(
    (providerType?: string | null) =>
      t(`settings:vendor_modal.providers.${providerType ?? 'openai'}`, {
        defaultValue: providerType ?? 'openai',
      }),
    [t]
  );

  const handleOpenVendorModal = (vendor?: VendorConfig | null) => {
    if (!vendor) {
      setEditingVendor(null);
      setVendorFormData({});
      setIsEditingVendor(false);
      setVendorModalOpen(true);
      if (isSmallScreen) {
        setRightPanelType('vendorConfig');
        setScreenPosition('right');
      }
      return;
    }
    setEditingVendor(vendor ?? null);
    setVendorModalOpen(true);
    // 移动端：使用右侧滑动面板
    if (isSmallScreen) {
      setRightPanelType('vendorConfig');
      setScreenPosition('right');
    }
  };

  const handleStartEditVendor = (vendor: VendorConfig) => {
    setVendorFormData({
      ...vendor,
      headers: vendor.headers || {},
    });
    setIsEditingVendor(true);
  };

  const handleCancelEditVendor = () => {
    setIsEditingVendor(false);
    setVendorFormData({});
  };

  const handleSaveEditVendor = async () => {
    if (savingLockRef.current) return;
    savingLockRef.current = true;
    try {
      if (!selectedVendor) return;
      if (!vendorFormData.name?.trim()) {
        showGlobalNotification('error', t('settings:vendor_modal.validation_name'));
        return;
      }
      if (!vendorFormData.baseUrl?.trim()) {
        showGlobalNotification('error', t('settings:vendor_modal.validation_base_url'));
        return;
      }

      const mergedVendor: VendorConfig = {
        ...selectedVendor,
        ...vendorFormData,
        id: selectedVendor.id,
      } as VendorConfig;
      const change = vendorCredentialChange(selectedVendor, mergedVendor.baseUrl);
      if (change) {
        if (!change.origin) {
          showGlobalNotification('error', t('settings:vendor_panel.complete_address'));
          return;
        }
        if (
          (change.primary && !isEnteredCredential(mergedVendor.apiKey)) ||
          !(mergedVendor.apiKeys ?? []).every(isEnteredCredential) ||
          !Object.values(mergedVendor.headers ?? {}).every(isEnteredCredential)
        ) {
          showGlobalNotification('warning', t('settings:vendor_panel.reenter_credentials'));
          return;
        }
      }
      const officialNativeProtocol = resolveOfficialNativeProtocol(mergedVendor.baseUrl);
      const inferredProvider = inferProviderTypeFromBaseUrl(mergedVendor.baseUrl);
      const effectiveProvider = inferredProvider ?? mergedVendor.providerType;
      const baseUrlChanged =
        normalizeBaseUrl(selectedVendor.baseUrl ?? '') !== normalizeBaseUrl(mergedVendor.baseUrl ?? '');
      const hostAllowsResponses =
        !officialNativeProtocol &&
        getAllowedApiProtocolsForProviderType(effectiveProvider).includes('openai_responses');
      const inferredResponsesSupport = officialNativeProtocol
        ? false
        : providerSupportsOpenAiResponses({
            providerType: effectiveProvider,
            baseUrl: mergedVendor.baseUrl,
            supportsOpenAIResponses:
              vendorFormData.supportsOpenAIResponses !== undefined
                ? vendorFormData.supportsOpenAIResponses
                : baseUrlChanged
                  ? undefined
                  : mergedVendor.supportsOpenAIResponses,
          });
      const normalizedProtocol = officialNativeProtocol
        ?? normalizeApiProtocolForProviderType(
          baseUrlChanged && vendorFormData.apiProtocol === undefined && (Boolean(inferredProvider) || !inferredResponsesSupport)
            ? undefined
            : mergedVendor.apiProtocol,
          effectiveProvider,
          {
            baseUrl: mergedVendor.baseUrl,
            supportsOpenAIResponses: inferredResponsesSupport,
          },
        );
      const nextSupportsOpenAiResponses =
        normalizedProtocol === 'openai_responses'
          ? true
          : !hostAllowsResponses
            ? false
            : vendorFormData.supportsOpenAIResponses !== undefined
              ? Boolean(vendorFormData.supportsOpenAIResponses)
              : inferredResponsesSupport;
      const saved = await upsertVendor({
        ...mergedVendor,
        apiProtocol: normalizedProtocol,
        supportsOpenAIResponses: nextSupportsOpenAiResponses,
        ...(mergedVendor.enablePromptCacheKey !== undefined
          ? { enablePromptCacheKey: mergedVendor.enablePromptCacheKey }
          : {}),
      });
      if (editors.current.vendorFormData === vendorFormData) {
        setIsEditingVendor(false);
        setVendorFormData({});
      }
      showGlobalNotification('success', t('common:config_saved'));
      // noApiKey 供应商：编辑保存后自动获取模型列表
      if (saved.authMode === 'none' || saved.noApiKey) {
        triggerPostSaveAutoFlow(saved);
      }
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      showGlobalNotification('error', t('settings:notifications.vendor_save_failed', { error: errorMessage }));
    } finally {
      savingLockRef.current = false;
    }
  };

  const handleSaveVendorModal = async (vendorData: VendorConfig) => {
    try {
      const saved = await upsertVendor({
        ...vendorData,
        sortOrder: vendorData.sortOrder ?? (!vendorData.id ? vendors.length : vendorData.sortOrder),
      });
      setVendorModalOpen(false);
      setEditingVendor(null);
      setSelectedVendorId(saved.id);
      // 移动端：关闭右侧面板
      if (isSmallScreen) {
        closeRightPanel();
      }
      showGlobalNotification('success', t('common:config_saved'));
      // noApiKey 供应商：创建后自动获取模型列表
      if (saved.authMode === 'none' || saved.noApiKey) {
        triggerPostSaveAutoFlow(saved);
      }
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      showGlobalNotification('error', t('settings:notifications.vendor_save_failed', { error: errorMessage }));
    }
  };

  const handleDeleteVendor = (vendor: VendorConfig, options?: { skipConfirm?: boolean }) => {
    if (vendor.isBuiltin) {
      showGlobalNotification('error', t('settings:vendor_panel.cannot_delete_builtin'));
      return;
    }
    // 移动端行内二次确认路径：确认已在行内完成，直接执行删除（P0-5）
    if (options?.skipConfirm) {
      return performDeleteVendor(vendor);
    }
    setVendorDeleteDialog(vendor);
  };

  const handleSaveVendorApiKey = async (vendorId: string, apiKey: string) => {
    try {
      const vendor = vendors.find(v => v.id === vendorId);
      if (!vendor) {
        throw new Error(t('settings:mcp.vendor_not_found'));
      }
      const updated = { ...vendor, apiKey };
      await upsertVendor(updated);
      // 保存 Key 后：该供应商所有模型 → 启用滑块
      const vendorProfiles = modelProfiles.filter(p => p.vendorId === vendorId);
      if (vendorProfiles.length > 0) {
        const nextProfiles = modelProfiles.map(p =>
          p.vendorId === vendorId && !p.enabled
            ? { ...p, enabled: true, status: 'enabled' as const }
            : p
        );
        await persistModelProfiles(nextProfiles);
      }
      // SiliconFlow 由 SiliconFlowSection (variant="models") 独立负责拉取模型列表与错误提示，
      // 跳过通用 post-save 自动流以避免同一 401 触发多次重复通知。
      const isSiliconFlowVendor =
        (vendor.providerType ?? '').toLowerCase() === 'siliconflow' ||
        vendor.id === 'builtin-siliconflow';
      if (!isSiliconFlowVendor) {
        // 保存成功后触发自动获取模型 + 自动分配（fire-and-forget）
        triggerPostSaveAutoFlow(updated);
      }
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      throw new Error(errorMessage);
    }
  };

  const handleSaveVendorBaseUrl = async (vendorId: string, baseUrl: string): Promise<boolean> => {
    try {
      const vendor = vendors.find(v => v.id === vendorId);
      if (!vendor) {
        throw new Error(t('settings:mcp.vendor_not_found'));
      }
      // A path-only quick edit must keep the same protocol and capabilities as the full editor.
      const origin = safeParseOrigin(baseUrl);
      if (origin && origin === safeParseOrigin(vendor.baseUrl)) {
        await upsertVendor({ ...vendor, baseUrl });
        return true;
      }
      const officialNativeProtocol = resolveOfficialNativeProtocol(baseUrl);
      const inferredProvider = inferProviderTypeFromBaseUrl(baseUrl);
      const effectiveProvider = inferredProvider ?? vendor.providerType;
      const baseUrlChanged = normalizeBaseUrl(vendor.baseUrl ?? '') !== normalizeBaseUrl(baseUrl);
      const hostSupportsResponses = officialNativeProtocol
        ? false
        : inferredProvider
          ? providerSupportsOpenAiResponses({
              providerType: inferredProvider,
              baseUrl,
            })
          : baseUrlChanged
            ? providerSupportsOpenAiResponses({
                providerType: vendor.providerType,
                baseUrl,
              })
            : Boolean(vendor.supportsOpenAIResponses);
      const nextProtocol = officialNativeProtocol
        ?? (vendor.apiProtocol || inferredProvider
          ? normalizeApiProtocolForProviderType(
              baseUrlChanged && (Boolean(inferredProvider) || !hostSupportsResponses)
                ? undefined
                : vendor.apiProtocol,
              effectiveProvider,
              {
                baseUrl,
                supportsOpenAIResponses: hostSupportsResponses,
              },
            )
          : undefined);
      const nextSupportsOpenAiResponses =
        nextProtocol === 'openai_responses' ? true : hostSupportsResponses;
      const updated: VendorConfig = {
        ...vendor,
        baseUrl,
        ...(nextProtocol ? { apiProtocol: nextProtocol } : {}),
        supportsOpenAIResponses: nextSupportsOpenAiResponses,
      };
      await upsertVendor(updated);
      return true;
    } catch {
      showGlobalNotification('error', t('settings:vendor_panel.base_url_save_failed'));
      return false;
    }
  };

  const handleClearVendorApiKey = async (vendorId: string) => {
    try {
      const vendor = vendors.find(v => v.id === vendorId);
      if (!vendor) {
        throw new Error(t('settings:mcp.vendor_not_found'));
      }
      const updated = { ...vendor, apiKey: '' };
      await upsertVendor(updated);

      // 仅清除主 key；仍有备用 key 时供应商依然可用，不应禁用模型或清空分配。
      if (vendor.apiKeys?.some(key => key.trim())) {
        return;
      }

      // 清空 Key 后：禁用该供应商所有模型 + 清除模型分配 + 重新分配
      const vendorProfileIds = new Set(
        modelProfiles.filter(p => p.vendorId === vendorId).map(p => p.id)
      );
      if (vendorProfileIds.size > 0) {
        // 禁用模型
        const updatedProfiles = modelProfiles.map(p =>
          vendorProfileIds.has(p.id)
            ? { ...p, enabled: false, status: 'disabled' as const }
            : p
        );
        await persistModelProfiles(updatedProfiles);

        // 清除涉及该供应商模型的分配
        const clearedAssignments: ModelAssignments = { ...modelAssignments };
        let assignmentChanged = false;
        for (const key of Object.keys(clearedAssignments) as Array<keyof ModelAssignments>) {
          const val = clearedAssignments[key];
          if (typeof val === 'string' && vendorProfileIds.has(val)) {
            clearedAssignments[key] = null;
            assignmentChanged = true;
          }
        }
        if (assignmentChanged) {
          await persistAssignments(clearedAssignments);
        }
      }

      // 尝试自动重新分配：用其他供应商的可用模型填补空槽位
      try {
        const { autoAssignAllModels } = await import(
          '@/features/chat/readiness/autoAssignModel'
        );
        const result = await autoAssignAllModels();
        if (result.assigned) {
          console.log(
            `[clearKey] Auto-reassigned ${result.assignedCount} model(s): ${result.assignedModelNames.join(', ')}`
          );
        } else {
          console.log(
            `[clearKey] Auto-reassign skipped: ${result.reason ?? 'no available models'}`
          );
        }
      } catch (err) {
        console.error('[clearKey] Auto-reassign failed:', err);
      }
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      throw new Error(errorMessage);
    }
  };

  const handleReorderVendors = async (reorderedVendors: VendorConfig[]) => {
    try {
      // 更新所有供应商的 sortOrder
      const updatedVendors = reorderedVendors.map((v, index) => ({
        ...v,
        sortOrder: index,
      }));
      await persistVendors?.(updatedVendors);
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      console.error('保存供应商排序失败:', errorMessage);
      showGlobalNotification('error', t('settings:vendor_panel.reorder_failed'));
    }
  };

  // 供应商删除的实际执行体（桌面对话框确认 / 移动行内二次确认共用）
  const performDeleteVendor = async (vendor: VendorConfig) => {
    try {
      await deleteVendor(vendor.id, vendor);
      showGlobalNotification('success', t('settings:notifications.vendor_deleted'));
      if (editors.current.owner !== vendor.id) return false;
      setSelectedVendorId(null);
      return true;
    } catch (error) {
      if (error instanceof ConfigEditConflict) {
        void refreshProfiles?.();
        showGlobalNotification('error', t('settings:api.config_conflict'));
      } else {
        showGlobalNotification('error', t('settings:notifications.vendor_delete_failed', { error: getErrorMessage(error) }));
      }
      return false;
    }
  };

  const confirmDeleteVendor = async () => {
    if (!vendorDeleteDialog) return;
    const vendor = vendorDeleteDialog;
    setVendorDeleteDialog(null);
    await performDeleteVendor(vendor);
  };

  const handleOpenModelEditor = (vendor: VendorConfig, profile?: ModelProfile) => {
    const baseAdapter = providerTypeFromConfig(vendor.providerType, vendor.providerType);
    const isGeneralAdapter = baseAdapter === 'general';
    const draftApi: ApiConfig = profile
      ? { ...convertProfileToApiConfig(profile, vendor), apiProtocol: profile.apiProtocol ?? undefined }
      : {
          id: `model_${Date.now()}`,
          name: `${vendor.name} Model`,
          vendorId: vendor.id,
          vendorName: vendor.name,
          providerType: vendor.providerType,
          supportsOpenAIResponses: vendor.supportsOpenAIResponses,
          enablePromptCacheKey: vendor.enablePromptCacheKey,
          apiKey: vendor.apiKey ?? '',
          baseUrl: vendor.baseUrl,
          model: '',
          isMultimodal: false,
          isReasoning: false,
          isEmbedding: false,
          isReranker: false,
          enabled: true,
          modelAdapter: baseAdapter,
          maxOutputTokens: 8192,
          temperature: 0.7,
          supportsTools: true,
          geminiApiVersion: 'v1',
          isBuiltin: false,
          isReadOnly: profile?.isBuiltin ?? false,
          reasoningEffort: undefined,
          thinkingEnabled: false,
          thinkingBudget: undefined,
          includeThoughts: false,
          enableThinking: false,
          minP: isGeneralAdapter ? GENERAL_DEFAULT_MIN_P : undefined,
          topK: isGeneralAdapter ? GENERAL_DEFAULT_TOP_K : undefined,
          supportsReasoning: false,
          headers: vendor.headers,
        };
    setModelEditor({ vendor, profile, api: draftApi });
    // 移动端：同步切到三屏右侧面板（不依赖 useEffect 时序，避免 Sheet/Dialog 抢层）
    if (isSmallScreen) {
      const active = document.activeElement;
      mobileTrigger.current = active instanceof HTMLButtonElement ? active : null;
      setInlineEditState(null);
      setIsAddingNewModel(false);
      setRightPanelType('modelEditor');
      setScreenPosition('right');
    }
  };

  // 手动添加/启用模型后，自动为空模型槽位补齐默认分配（不覆盖用户已选模型）
  const autoAssignEmptySlotsAfterModelAdded = useCallback(async () => {
    try {
      const result = await runAssignmentWrite(async () => {
        const { autoAssignAllModels } = await import('@/features/chat/readiness/autoAssignModel');
        return autoAssignAllModels();
      });
      if (result.assigned && result.assignedCount > 0) {
        showGlobalNotification(
          'info',
          t('settings:notifications.auto_assigned_slots', {
            count: result.assignedCount,
            models: [...new Set(result.assignedModelNames)].join('、'),
          }),
        );
      }
    } catch (error) {
      console.warn('[useSettingsVendorState] Auto-assign after model add skipped:', error);
    }
  }, [t]);

  // A fresh IPC read can differ from this render. In standalone mode the
  // persistence callback already owns the same local snapshot.
  const saveReadAssignments = (next: ModelAssignments, base: ModelAssignments) =>
    invoke ? persistAssignments(next, base) : persistAssignments(next);

  // 宿主负责在档案事务中清除引用。替换引用和独立存储仍需分两次写入。
  const changeProfileReferences = async (
    profileId: string,
    replacement: string | null,
    saveProfiles: () => Promise<unknown>,
  ) => {
    setUpdatingReferences(true);
    try {
      return await runAssignmentWrite(async () => {
        const current = await readAssignments(modelAssignments);
        const keys = modelReferenceKeys(current, profileId);
        if (invoke && replacement === null && modelProfiles.some(item => item.id === profileId)) {
          await saveProfiles();
          dispatchTypedEvent('model_assignments_changed');
          return keys.length > 0;
        }
        const next = { ...current };
        for (const key of keys) next[key] = replacement;
        if (keys.length) await saveReadAssignments(next, current);
        try {
          await saveProfiles();
        } catch (error) {
          if (keys.length) {
            const latest = await readAssignments(next);
            const restored = { ...latest };
            let changed = false;
            for (const key of keys) {
              if (latest[key] === replacement) {
                restored[key] = profileId;
                changed = true;
              }
            }
            if (changed) await saveReadAssignments(restored, latest);
          }
          throw error;
        }
        return keys.length > 0;
      });
    } finally {
      setUpdatingReferences(false);
    }
  };

  /**
   * 校验并保存单条模型配置：
   * - 拒绝空/全空白的 model ID，避免落库后在模型选择器出现空白行；
   * - 按 (vendorId, model.trim().toLowerCase()) 去重，避免同一供应商重复条目污染收藏分区。
   */
  const persistValidatedModelProfile = async (
    vendorId: string,
    api: ApiConfig,
    initial: ApiConfig,
    original?: ModelProfile,
  ): Promise<ModelProfile | null> => {
    const existingProfileId = original?.id;
    const trimmedModel = (api.model ?? '').trim();
    if (!trimmedModel) {
      showGlobalNotification('error', t('common:model_name_required'));
      return null;
    }
    // Validate against a fresh catalog and use that same snapshot as the
    // edit base. Another window can still save between this read and write.
    const [accounts, profiles] = invoke
      ? await Promise.all([getVendorConfigs(), getModelProfiles()])
      : [vendors, modelProfiles];
    // Back or unmount may have dismissed this exact draft while IPC was
    // reading. Do not start a write for a form that has already been closed.
    if (!isEditorOpen(initial)) return null;
    if (!Array.isArray(accounts) || !Array.isArray(profiles)) {
      throw new Error(t('settings:developer.load_failed'));
    }
    if (!accounts.some(account => account.id === vendorId)) {
      throw new Error(t('settings:mcp.vendor_not_found'));
    }
    const existing = existingProfileId
      ? profiles.find(profile => profile.id === existingProfileId && profile.vendorId === vendorId)
      : undefined;
    if (existingProfileId && !existing) {
      throw new ConfigEditConflict();
    }
    const explicitCustomName = (api.name ?? '').trim();
    const normalizedApi: ApiConfig = {
      ...api,
      // 开关和收藏由模型行单独保存，表单里没有这两个字段的编辑入口。
      ...(existing && {
        enabled: isModelProfileEnabled(existing),
        isFavorite: existing.isFavorite,
      }),
      model: trimmedModel,
      name: explicitCustomName || trimmedModel,
    };
    const edited = original && existing
      ? applyModelEdits(original, initial, normalizedApi, existing)
      : convertApiConfigToProfile(normalizedApi, vendorId);
    const duplicate = profiles.find(
      profile =>
        profile.vendorId === vendorId
        && profile.id !== edited.id
        && profile.model.trim().toLowerCase() === edited.model.trim().toLowerCase()
        && (profile.label ?? profile.model).trim().toLowerCase() === edited.label.trim().toLowerCase()
        && (profile.reasoningEffort ?? '') === (edited.reasoningEffort ?? '')
    );
    const toSave = duplicate ? {
      ...edited,
      id: duplicate.id,
      // A disabled alias must not disable another profile that is still in use.
      enabled: edited.enabled || isModelProfileEnabled(duplicate),
      status: edited.enabled || isModelProfileEnabled(duplicate) ? 'enabled' : 'disabled',
      isFavorite: edited.isFavorite || duplicate.isFavorite,
    } : edited;

    if (duplicate && existingProfileId && existingProfileId !== duplicate.id) {
      const nextProfiles = profiles
        .filter(profile => profile.id !== existingProfileId && profile.id !== duplicate.id);
      nextProfiles.push(toSave);
      await changeProfileReferences(existingProfileId, toSave.enabled ? duplicate.id : null,
        () => invoke ? persistModelProfiles(nextProfiles, profiles) : persistModelProfiles(nextProfiles));
      return toSave;
    }

    if (invoke) {
      await persistModelProfiles([...profiles.filter(profile => profile.id !== toSave.id), toSave], profiles);
    } else {
      await upsertModelProfile(toSave);
    }
    return toSave;
  };

  const saveEditor = async (
    target: ApiConfig,
    vendorId: string,
    api: ApiConfig,
    original: ModelProfile | undefined,
    close: () => void,
  ) => {
    if (vendorBusy || savingLockRef.current || (api.vendorId && api.vendorId !== vendorId) ||
        (original && original.id !== api.id)) return;
    savingLockRef.current = true;
    setModelSave({ api: target, status: 'saving' });
    try {
      const saved = await persistValidatedModelProfile(vendorId, api, target, original);
      setModelSave(null);
      if (!saved) return;
      showGlobalNotification('success', t('common:config_saved'));
      close();
      if (saved.enabled) void autoAssignEmptySlotsAfterModelAdded();
    } catch (error) {
      if (!isEditorOpen(target)) {
        setModelSave(null);
        return;
      }
      const conflict = error instanceof ConfigEditConflict;
      setModelSave({ api: target, status: conflict ? 'conflict' : 'failed' });
      showGlobalNotification('error', t(conflict ? 'settings:api.model_save_conflict' : 'settings:api.model_save_failed'));
    } finally {
      savingLockRef.current = false;
    }
  };

  const handleSaveModelProfile = async (api: ApiConfig) => {
    if (!modelEditor || editors.current.modelEditor !== modelEditor) return;
    await saveEditor(modelEditor.api, modelEditor.vendor.id, api, modelEditor.profile, () => {
      if (editors.current.modelEditor === modelEditor) handleCloseModelEditor();
    });
  };

  const handleSaveInlineEdit = async (api: ApiConfig) => {
    if (!selectedVendor || !inlineEditState || editors.current.inlineEditState !== inlineEditState ||
        api.id !== inlineEditState.profileId) return;
    await saveEditor(inlineEditState.api, selectedVendor.id, api,
      isAddingNewModel ? undefined : inlineEditState.profile, () => setInlineEditState(null));
  };

  // 桌面端内联新增模型
  const handleAddModelInline = (vendor: VendorConfig) => {
    // 移动端：新增模型走统一三屏右侧面板，而非桌面 inline Sheet
    if (isSmallScreen) {
      handleOpenModelEditor(vendor);
      return;
    }
    if (isAddingNewModel || vendor.id !== owner) return;
    const baseAdapter = providerTypeFromConfig(vendor.providerType, vendor.providerType);
    const isGeneralAdapter = baseAdapter === 'general';
    const tempId = `new_model_${Date.now()}`;
    const draftApi: ApiConfig = {
      id: tempId,
      name: `${vendor.name} Model`,
      vendorId: vendor.id,
      vendorName: vendor.name,
      providerType: vendor.providerType,
      supportsOpenAIResponses: vendor.supportsOpenAIResponses,
      enablePromptCacheKey: vendor.enablePromptCacheKey,
      apiKey: vendor.apiKey ?? '',
      baseUrl: vendor.baseUrl,
      model: '',
      isMultimodal: false,
      isReasoning: false,
      isEmbedding: false,
      isReranker: false,
      enabled: true,
      modelAdapter: baseAdapter,
      maxOutputTokens: 8192,
      temperature: 0.7,
      supportsTools: true,
      geminiApiVersion: 'v1',
      isBuiltin: false,
      isReadOnly: false,
      reasoningEffort: undefined,
      thinkingEnabled: false,
      thinkingBudget: undefined,
      includeThoughts: false,
      enableThinking: false,
      minP: isGeneralAdapter ? GENERAL_DEFAULT_MIN_P : undefined,
      topK: isGeneralAdapter ? GENERAL_DEFAULT_TOP_K : undefined,
      supportsReasoning: false,
      headers: vendor.headers,
    };
    setInlineEditState({ profileId: tempId, api: draftApi });
    setIsAddingNewModel(true);
  };

  // ===== 移动端三屏布局相关 hooks =====
  // 当打开编辑器时自动切换到右侧面板
  useEffect(() => {
    if (isSmallScreen && modelEditor) {
      setRightPanelType('modelEditor');
      setScreenPosition('right');
    }
  }, [isSmallScreen, modelEditor]);

  // 关闭编辑器时返回中间视图
  const handleCloseModelEditor = useCallback(() => {
    setModelEditor(null);
    if (isSmallScreen) {
      closeRightPanel();
    }
  }, [isSmallScreen, closeRightPanel]);

  // Mobile and desktop close the originating editor only after persistence succeeds.
  const handleSaveModelProfileAndClose = handleSaveModelProfile;

  // 模型删除的实际执行体（桌面对话框确认 / 移动行内二次确认共用）
  const performDeleteModelProfile = async (profile: ModelProfile) => {
    try {
      if (invoke && modelProfiles.some(item => item.id === profile.id)) {
        // L02 checks the confirmed row and clears references in one transaction.
        await deps.deleteModelProfile(profile.id, profile);
      } else {
        // Standalone stores and dangling references have no host-side cascade.
        await changeProfileReferences(profile.id, null,
          () => persistModelProfiles(modelProfiles.filter(item => item.id !== profile.id)));
      }
      showGlobalNotification('success', t('settings:notifications.api_deleted'));
    } catch (error) {
      if (error instanceof ConfigEditConflict) {
        void refreshProfiles?.();
        showGlobalNotification('error', t('settings:api.config_conflict'));
        return;
      }
      const errorMessage = getErrorMessage(error);
      showGlobalNotification('error', t('settings:notifications.api_delete_failed', { error: errorMessage }));
    }
  };

  const handleDeleteModelProfile = (profile: ModelProfile, options?: { skipConfirm?: boolean }) => {
    if (profile.isBuiltin) {
      showGlobalNotification('error', t('settings:common_labels.builtin_cannot_delete'));
      return;
    }
    const referencingKeys = modelReferenceKeys(modelAssignments, profile.id);
    // 移动端行内二次确认路径：确认已在行内完成，直接执行删除（P0-5）
    if (options?.skipConfirm) {
      void performDeleteModelProfile(profile);
      return;
    }
    setModelDeleteDialog({ profile, referencingKeys });
  };

  const confirmDeleteModelProfile = async () => {
    if (!modelDeleteDialog) return;
    const { profile } = modelDeleteDialog;
    setModelDeleteDialog(null);
    await performDeleteModelProfile(profile);
  };

  const handleToggleModelProfile = async (profile: ModelProfile, enabled: boolean) => {
    try {
      const save = () => upsertModelProfile({
        ...profile,
        enabled,
        status: enabled ? 'enabled' : 'disabled',
      });
      if (enabled) {
        await save();
        void autoAssignEmptySlotsAfterModelAdded();
      } else if (await changeProfileReferences(profile.id, null, save)) {
        void autoAssignEmptySlotsAfterModelAdded();
      }
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      showGlobalNotification('error', t('settings:notifications.model_save_failed', { error: errorMessage }));
    }
  };

  const handleToggleFavorite = useCallback(async (profile: ModelProfile) => {
    try {
      await upsertModelProfile({
        ...profile,
        isFavorite: !profile.isFavorite,
      });
      // 收藏操作不再显示toast，避免打扰用户
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      showGlobalNotification('error', t('settings:notifications.model_save_failed', { error: errorMessage }));
    }
  }, [upsertModelProfile, t]);

  const handleSiliconFlowConfig = async (configData: Omit<ApiConfig, 'id'>): Promise<string | null> => {
    try {
      const trimmedModel = (configData.model ?? '').trim();
      if (!trimmedModel) {
        showGlobalNotification('error', t('common:model_name_required'));
        return null;
      }
      const vendor = await ensureVendorForConfig(configData);
      const duplicate = modelProfiles.find(
        profile =>
          profile.vendorId === vendor.id
          && profile.model.trim().toLowerCase() === trimmedModel.toLowerCase()
      );
      const newProfile = convertApiConfigToProfile(
        {
          ...configData,
          id: duplicate?.id ?? `sf_${Date.now()}`,
          model: trimmedModel,
          name: (configData.name ?? '').trim() || trimmedModel,
          isFavorite: configData.isFavorite || duplicate?.isFavorite,
        } as ApiConfig,
        vendor.id
      );
      newProfile.enabled = configData.enabled ?? true;
      newProfile.status = newProfile.enabled ? 'enabled' : 'disabled';
      const saved = await upsertModelProfile(newProfile);
      return saved.id;
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      showGlobalNotification('error', t('settings:notifications.model_save_failed', { error: errorMessage }));
      return null;
    }
  };

  // 通用供应商模型批量添加（由 VendorModelFetcher 调用）
  const handleAddVendorModels = useCallback(async (
    vendor: VendorConfig,
    models: VendorModelAddPayload[]
  ) => {
    const nextProfiles = [...modelProfiles];
    let changed = false;
    for (const { modelId, label, contextWindow, maxOutputTokens } of models) {
      const trimmedModelId = (modelId ?? '').trim();
      if (!trimmedModelId) continue;
      const normalizedModel = trimmedModelId.toLowerCase();
      const existingIdx = nextProfiles.findIndex(
        p => p.vendorId === vendor.id && p.model.trim().toLowerCase() === normalizedModel
      );
      if (existingIdx >= 0) {
        // 已存在但被禁用 → 重新启用
        const existingProfile = nextProfiles[existingIdx];
        if (!existingProfile.enabled) {
          nextProfiles[existingIdx] = { ...existingProfile, enabled: true, status: 'enabled' };
          changed = true;
        }
        continue;
      }

      const trimmedLabel = (label ?? '').trim() || trimmedModelId;
      const caps = inferCapabilities({ id: trimmedModelId, providerScope: vendor.providerType, name: trimmedLabel });
      const extCaps = inferApiCapabilities({ id: trimmedModelId, name: trimmedLabel, providerScope: vendor.providerType });
      const defaults = getModelDefaultParameters(trimmedModelId, { providerScope: vendor.providerType });
      const isNvidiaProvider = vendor.providerType?.toLowerCase() === 'nvidia';

      const effectiveSupportsReasoning =
        caps.supportsReasoning ||
        extCaps.reasoning ||
        extCaps.supportsReasoningEffort ||
        extCaps.supportsThinkingTokens ||
        extCaps.supportsHybridReasoning;

      const enableThinkingDefault = effectiveSupportsReasoning && !isNvidiaProvider
        ? defaults.enableThinking ?? (extCaps.supportsThinkingTokens || extCaps.supportsHybridReasoning || caps.isReasoning)
        : false;

      // 「选 Google 类型获取模型 404」修复：google 与 gemini 均按 Gemini 原生适配器处理
      const vendorProviderTypeLower = vendor.providerType?.toLowerCase();
      const isGoogleVendor = vendorProviderTypeLower === 'gemini' || vendorProviderTypeLower === 'google';
      const modelAdapter = isGoogleVendor ? 'google' : caps.modelAdapter;
      const geminiApiVersion = isGoogleVendor ? 'v1beta' : undefined;

      const profile: ModelProfile = {
        id: `vm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        vendorId: vendor.id,
        label: trimmedLabel,
        model: trimmedModelId,
        modelAdapter,
        isMultimodal: caps.isMultimodal,
        isReasoning: effectiveSupportsReasoning,
        isEmbedding: caps.isEmbedding,
        isReranker: caps.isReranker,
        supportsTools: caps.supportsTools,
        supportsReasoning: effectiveSupportsReasoning,
        status: 'enabled',
        enabled: true,
        // 供应商回填 > 显式默认表 > 注册表确认值（方案 E）> 8192 兜底
        maxOutputTokens: maxOutputTokens ?? defaults.maxOutputTokens ?? extCaps.maxOutputTokens ?? 8192,
        temperature: defaults.temperature ?? 0.7,
        thinkingEnabled: enableThinkingDefault,
        includeThoughts: effectiveSupportsReasoning && !isNvidiaProvider ? (defaults.includeThoughts ?? extCaps.supportsThinkingTokens) : false,
        enableThinking: enableThinkingDefault,
        thinkingBudget: effectiveSupportsReasoning && !isNvidiaProvider ? defaults.thinkingBudget : undefined,
        reasoningEffort: effectiveSupportsReasoning ? defaults.reasoningEffort : undefined,
        minP: defaults.minP,
        topK: defaults.topK,
        contextWindow: contextWindow ?? extCaps.contextWindow,
        geminiApiVersion,
        isBuiltin: false,
      };

      // 供应商特定调整
      const adjustments = applyProviderSpecificAdjustments({
        modelId: trimmedModelId,
        supportsTools: caps.supportsTools,
        supportsReasoning: caps.supportsReasoning,
      });
      if (adjustments.enableThinking !== undefined) {
        profile.enableThinking = adjustments.enableThinking;
        profile.thinkingEnabled = adjustments.enableThinking;
      }
      if (adjustments.includeThoughts !== undefined) profile.includeThoughts = adjustments.includeThoughts;
      if (adjustments.thinkingBudget !== undefined) profile.thinkingBudget = adjustments.thinkingBudget;

      nextProfiles.push(profile);
      changed = true;
    }
    if (changed) {
      await persistModelProfiles(nextProfiles);
      void autoAssignEmptySlotsAfterModelAdded();
    }
  }, [modelProfiles, persistModelProfiles, autoAssignEmptySlotsAfterModelAdded]);

  // ===== 自动流程编排（保存 Key → 获取模型 → 自动分配） =====

  /** 保存 API Key 后的自动流程：获取模型 → 添加模型 → 自动分配槽位 */
  const triggerPostSaveAutoFlow = useCallback(
    async (vendor: VendorConfig) => {
      try {
        const existingModelIds = modelProfiles
          .filter(p => p.vendorId === vendor.id)
          .map(p => p.model);
        const { autoPostSaveFlow } = await import('./vendorModelService');
        await autoPostSaveFlow(vendor, {
          existingModelIds,
          onAddModels: handleAddVendorModels,
        });
      } catch (error) {
        console.warn('[useSettingsVendorState] Post-save auto-flow failed:', error);
      }
    },
    [modelProfiles, handleAddVendorModels]
  );

  // 获取所有启用的对话模型，支持包含当前已分配但被禁用的模型
  const getAllEnabledApis = (currentValue?: string) => {
    const enabledApis = config.apiConfigs.filter(api => api.enabled && isChatGenerationModel(api));
    let candidates: (ApiConfig & { _isDisabledInList?: boolean })[] = enabledApis;
    if (currentValue && !enabledApis.some(api => api.id === currentValue)) {
      const disabledApi = config.apiConfigs.find(api => api.id === currentValue && isChatGenerationModel(api));
      if (disabledApi) {
        candidates = [...enabledApis, { ...disabledApi, _isDisabledInList: true }];
      }
    }
    return sortApiConfigsByVendorOrder(candidates, vendors);
  };

  // 获取嵌入模型，支持包含当前已分配但被禁用的模型
  const getEmbeddingApis = (currentValue?: string) => {
    // 只返回嵌入模型，不包含重排序模型（优先级：isEmbedding 且非 isReranker）
    const enabledApis = config.apiConfigs.filter(api => api.enabled && api.isEmbedding === true && api.isReranker !== true);
    let candidates: (ApiConfig & { _isDisabledInList?: boolean })[] = enabledApis;
    if (currentValue && !enabledApis.some(api => api.id === currentValue)) {
      const disabledApi = config.apiConfigs.find(api => api.id === currentValue && api.isEmbedding === true && api.isReranker !== true);
      if (disabledApi) {
        candidates = [...enabledApis, { ...disabledApi, _isDisabledInList: true }];
      }
    }
    return sortApiConfigsByVendorOrder(candidates, vendors);
  };

  // 获取重排序模型，支持包含当前已分配但被禁用的模型
  const getRerankerApis = (currentValue?: string) => {
    // 只返回重排序模型（优先级：isReranker）
    const enabledApis = config.apiConfigs.filter(api => api.enabled && api.isReranker === true);
    let candidates: (ApiConfig & { _isDisabledInList?: boolean })[] = enabledApis;
    if (currentValue && !enabledApis.some(api => api.id === currentValue)) {
      const disabledApi = config.apiConfigs.find(api => api.id === currentValue && api.isReranker === true);
      if (disabledApi) {
        candidates = [...enabledApis, { ...disabledApi, _isDisabledInList: true }];
      }
    }
    return sortApiConfigsByVendorOrder(candidates, vendors);
  };

  // 获取语音输入 ASR 模型目录：可用模型可直接选择，暂不支持/已禁用模型保留可见并给出原因
  const getAsrApis = (currentValue?: string) => {
    const candidates = getVisibleVoiceInputApis(config.apiConfigs, currentValue);
    return sortApiConfigsByVendorOrder(candidates, vendors);
  };

  // 获取生图模型，支持包含当前已分配但被禁用的模型
  const getImageGenerationApis = (currentValue?: string) => {
    const enabledApis = config.apiConfigs.filter(api => api.enabled && isImageGenerationApi(api));
    let candidates: (ApiConfig & { _isDisabledInList?: boolean })[] = enabledApis;
    if (currentValue && !enabledApis.some(api => api.id === currentValue)) {
      const disabledApi = config.apiConfigs.find(api => api.id === currentValue && isImageGenerationApi(api));
      if (disabledApi) {
        candidates = [...enabledApis, { ...disabledApi, _isDisabledInList: true }];
      }
    }
    return sortApiConfigsByVendorOrder(candidates, vendors);
  };

  // 转换 ApiConfig 到 UnifiedModelInfo 格式
  const toUnifiedModelInfo = (
    apis: (ApiConfig & {
      _isDisabledInList?: boolean;
      _voiceInputDisabledReason?: VoiceInputSelectableApi['_voiceInputDisabledReason'];
    })[]
  ): UnifiedModelInfo[] => {
    return apis.map(api => ({
      disabledTone:
        api._voiceInputDisabledReason === 'provider-unavailable'
          ? 'warning'
          : api._isDisabledInList
          ? 'destructive'
          : undefined,
      disabledLabel:
        api._voiceInputDisabledReason === 'provider-unavailable'
          ? t('settings:voice_input.labels.coming_soon', 'Coming soon')
          : api._isDisabledInList
          ? t('common:disabled', 'Disabled')
          : undefined,
      disabledReason:
        api._voiceInputDisabledReason === 'provider-unavailable'
          ? t(
              'settings:voice_input.labels.provider_unavailable_reason',
              'This model only offers realtime streaming or asynchronous file jobs, or its provider has no OpenAI-compatible recognition API, so it cannot transcribe yet.'
            )
          : api._voiceInputDisabledReason === 'model-disabled'
          ? t(
              'settings:voice_input.labels.disabled_model_reason',
              'Enable this ASR model before assigning it to voice input.'
            )
          : undefined,
      id: api.id,
      name: api.name,
      model: api.model,
      vendorId: api.vendorId,
      vendorName: api.vendorName,
      providerType: api.providerType,
      vendorSortOrder: api.vendorId ? vendorOrderMap.get(api.vendorId) : undefined,
      isMultimodal: api.isMultimodal,
      isReasoning: api.isReasoning,
      supportsTools: api.supportsTools,
      isDisabled: api._isDisabledInList || false,
      isFavorite: api.isFavorite || false,
      isImageGeneration: api.isImageGeneration,
      reasoningEffort: api.reasoningEffort,
    }));
  };

  // 批量创建硅基流动配置，一次性保存多条
  const handleBatchCreateConfigs = async (
    configs: Array<Omit<ApiConfig, 'id'> & { tempId: string }>
  ): Promise<{ success: boolean; idMap: { [tempId: string]: string } }> => {
    const idMap: { [tempId: string]: string } = {};
    try {
      let nextProfiles = [...modelProfiles];
      // The hook's catalog still reflects the snapshot before this batch's first write.
      const catalog = new Map(vendors.map(vendor => [vendor.id, vendor]));
      let changed = false;
      for (const configItem of configs) {
        const trimmedModel = (configItem.model ?? '').trim();
        if (!trimmedModel) continue;
        const vendor = await ensureVendorForConfig(configItem, [...catalog.values()]);
        catalog.set(vendor.id, vendor);
        const normalizedModel = trimmedModel.toLowerCase();
        const existingProfile = nextProfiles.find(
          profile =>
            profile.vendorId === vendor.id && profile.model.trim().toLowerCase() === normalizedModel
        );
        if (existingProfile) {
          idMap[configItem.tempId] = existingProfile.id;
          continue;
        }
        const profile = convertApiConfigToProfile(
          {
            ...configItem,
            id: configItem.tempId,
            model: trimmedModel,
            name: (configItem.name ?? '').trim() || trimmedModel,
          } as ApiConfig,
          vendor.id
        );
        profile.enabled = configItem.enabled ?? true;
        profile.status = profile.enabled ? 'enabled' : 'disabled';
        nextProfiles = nextProfiles.filter(mp => mp.id !== profile.id);
        nextProfiles.push(profile);
        idMap[configItem.tempId] = profile.id;
        changed = true;
      }
      if (changed) {
        await persistModelProfiles(nextProfiles);
      }
      return { success: true, idMap };
    } catch {
      // The one-click action owns the single failure notification.
      return { success: false, idMap };
    }
  };
  const persistPreset = (assignments: ModelAssignments) => runAssignmentWrite(async () => {
    const current = await readAssignments(modelAssignments);
    const selected = Object.fromEntries(Object.entries(assignments).filter(([, value]) => value));
    await saveReadAssignments({ ...current, ...selected }, current);
  });

  const handleApplyPreset = async (assignments: ModelAssignments) => {
    try {
      await persistPreset(assignments);
      showGlobalNotification('success', t('settings:mcp_descriptions.preset_applied_saved'));
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      console.error('应用预设失败:', error);
      showGlobalNotification('error', t('settings:messages.preset_apply_failed', { error: errorMessage }));
    }
  };

  // 批量创建完成后，自动更新模型分配
  const handleBatchConfigsCreated = (mapping: { [key: string]: string }) => {
    const assignments: ModelAssignments = {
      model2_config_id: mapping[t('settings:mapping_keys.model2_configured')] || null,
      anki_card_model_config_id: mapping[t('settings:mapping_keys.anki_configured')] || null,
      qbank_ai_grading_model_config_id: mapping[t('settings:mapping_keys.qbank_ai_grading_configured')] || null,
      qbank_ai_generation_model_config_id:
        mapping[t('settings:mapping_keys.qbank_ai_generation_configured')] || null,
      // 嵌入模型通过维度管理设置，不在此处分配
      embedding_model_config_id: null,
      reranker_model_config_id: mapping[t('settings:mapping_keys.reranker_configured')] || null,
      chat_title_model_config_id: mapping[t('settings:mapping_keys.chat_title_configured')] || null,
      exam_sheet_ocr_model_config_id: mapping[t('settings:mapping_keys.exam_sheet_ocr_configured')] || null,
      translation_model_config_id: mapping[t('settings:mapping_keys.translation_configured')] || null,
      // 多模态知识库模型（嵌入模型通过维度管理设置）
      vl_embedding_model_config_id: null,
      vl_reranker_model_config_id: null,
      memory_decision_model_config_id: mapping[t('settings:mapping_keys.memory_decision_configured')] || null,
      review_analysis_model_config_id: null,
      voice_input_asr_model_config_id: mapping[t('settings:mapping_keys.voice_input_asr_configured')] || null,
      image_generation_model_config_id: mapping[t('settings:mapping_keys.image_generation_configured')] || null,
      // 压缩专用模型不属于供应商映射，保持现状不变
      compaction_model_config_id: null,
      // 显示模式不属于供应商映射，保持现状不变（持久化层 #[serde(default)] 兜底为 null）
      translation_display_mode: null,
    };
    return persistPreset(assignments);
  };
  // 检查键是否为敏感键
  const isSensitiveKey = (key: string): boolean => {
    const sensitivePatterns = [
      'web_search.api_key.',
      'api_configs',
      'mcp.transport.',
      '.api_key',
      '.secret',
      '.password',
      '.token'
    ];
    return sensitivePatterns.some(pattern => key.includes(pattern));
  };

  return { selectedVendorId, setSelectedVendorId, vendorModalOpen, setVendorModalOpen, editingVendor, setEditingVendor, isEditingVendor, vendorFormData, setVendorFormData, modelEditor, setModelEditor, inlineEditState, setInlineEditState, isAddingNewModel, setIsAddingNewModel, modelDeleteDialog, setModelDeleteDialog, vendorDeleteDialog, setVendorDeleteDialog, testingApi, vendorBusy, modelSave, sortedVendors, selectedVendor, selectedVendorModels, profileCountByVendor, selectedVendorIsSiliconflow, testApiConnection, handleOpenVendorModal, handleStartEditVendor, handleCancelEditVendor, handleSaveEditVendor, handleSaveVendorModal, handleDeleteVendor, handleSaveVendorApiKey, handleSaveVendorBaseUrl, handleReorderVendors, confirmDeleteVendor, handleOpenModelEditor, handleSaveModelProfile, handleSaveInlineEdit, handleAddModelInline, handleCloseModelEditor, handleSaveModelProfileAndClose, handleDeleteModelProfile, confirmDeleteModelProfile, handleToggleModelProfile, handleToggleFavorite, handleSiliconFlowConfig, handleAddVendorModels, getAllEnabledApis, getEmbeddingApis, getRerankerApis, getAsrApis, getImageGenerationApis, toUnifiedModelInfo, handleBatchCreateConfigs, handleApplyPreset, handleBatchConfigsCreated, handleClearVendorApiKey, triggerPostSaveAutoFlow, isSensitiveKey, maskApiKey, apiConfigsForApisTab };
}
