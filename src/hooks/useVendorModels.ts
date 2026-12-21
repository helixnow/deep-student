import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TauriAPI } from '../utils/tauriApi';
import type { VendorConfig, ModelProfile, ApiConfig, ModelAssignments } from '../types';
import { getErrorMessage } from '../utils/errorUtils';
import { vendorHasUsableCredentials } from '../utils/vendorAuth';
import { useEventRegistry } from './useEventRegistry';

const DEFAULT_ASSIGNMENTS: ModelAssignments = {
  model2_config_id: null,
  anki_card_model_config_id: null,
  qbank_ai_grading_model_config_id: null,
  qbank_ai_generation_model_config_id: null,
  embedding_model_config_id: null,
  reranker_model_config_id: null,
  chat_title_model_config_id: null,
  exam_sheet_ocr_model_config_id: null,
  translation_model_config_id: null,
  // 多模态知识库模型
  vl_embedding_model_config_id: null,
  vl_reranker_model_config_id: null,
  memory_decision_model_config_id: null,
  review_analysis_model_config_id: null,
  voice_input_asr_model_config_id: null,
  image_generation_model_config_id: null,
  compaction_model_config_id: null,
  translation_display_mode: null,
};

const normalizeAssignments = (input?: Partial<ModelAssignments>): ModelAssignments => ({
  ...DEFAULT_ASSIGNMENTS,
  ...(input ?? {}),
});

const broadcastModelAssignmentsChange = () => {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('model_assignments_changed'));
    }
  } catch (err: unknown) {
    console.warn('broadcast model assignments change failed', err);
  }
};

const getUuid = () => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `vendor-${Math.random().toString(36).slice(2)}`;
};

interface OpenAICodexAvailabilityStatus {
  hasUsableSession?: unknown;
  has_usable_session?: unknown;
  phase?: unknown;
  state?: unknown;
}

export const codexStatusHasUsableSession = (
  status: OpenAICodexAvailabilityStatus | null | undefined,
): boolean => {
  if (!status) return false;
  const explicit = typeof status.hasUsableSession === 'boolean'
    ? status.hasUsableSession
    : status.has_usable_session;
  if (typeof explicit === 'boolean') return explicit;
  return status.phase === 'authenticated'
    || status.phase === 'refreshing'
    || status.state === 'signed_in';
};

export const buildResolvedConfigs = (
  vendors: VendorConfig[],
  profiles: ModelProfile[],
  openAICodexAuthenticated = false,
): ApiConfig[] => {
  const vendorMap = new Map<string, VendorConfig>();
  vendors.forEach(v => {
    vendorMap.set(v.id, v);
  });

  return profiles
    .map(profile => {
      const vendor = vendorMap.get(profile.vendorId);
      if (!vendor) {
        return null;
      }
      const hasCredentials = vendorHasUsableCredentials(vendor, openAICodexAuthenticated);
      const profileEnabled = Boolean(profile.enabled) && profile.status !== 'disabled' && hasCredentials;
      
      return {
        id: profile.id,
        name: profile.label,
        vendorId: vendor.id,
        vendorName: vendor.name,
        providerType: vendor.providerType,
        authMode: vendor.authMode,
        apiProtocol: profile.apiProtocol ?? vendor.apiProtocol,
        supportsOpenAIResponses: vendor.supportsOpenAIResponses,
        enablePromptCacheKey: vendor.enablePromptCacheKey,
        apiKey: vendor.apiKey ?? '',
        baseUrl: vendor.baseUrl,
        model: profile.model,
        // 确保布尔值正确转换（后端可能返回 0/1 或其他类型）
        isMultimodal: Boolean(profile.isMultimodal),
        isReasoning: Boolean(profile.isReasoning),
        isEmbedding: Boolean(profile.isEmbedding),
        isReranker: Boolean(profile.isReranker),
        isImageGeneration: Boolean(profile.isImageGeneration),
        enabled: profileEnabled,
        modelAdapter: profile.modelAdapter,
        maxOutputTokens: profile.maxOutputTokens ?? 0,
        temperature: profile.temperature ?? 0.7,
        supportsTools: profile.supportsTools ?? false,
        geminiApiVersion: profile.geminiApiVersion ?? 'v1',
        isBuiltin: profile.isBuiltin ?? false,
        isReadOnly: vendor.isReadOnly ?? false,
        reasoningEffort: profile.reasoningEffort,
        thinkingEnabled: profile.thinkingEnabled,
        thinkingBudget: profile.thinkingBudget,
        includeThoughts: profile.includeThoughts,
        enableThinking: profile.enableThinking,
        minP: profile.minP,
        topK: profile.topK,
        supportsReasoning: profile.supportsReasoning ?? profile.isReasoning,
        headers: vendor.headers,
        contextWindow: profile.contextWindow,
      } as ApiConfig;
    })
    .filter((cfg): cfg is ApiConfig => Boolean(cfg));
};

// A successful edit may have merged with another window. The existing change
// listener reloads the committed, masked catalog. Never publish a stale draft.
const dispatchVendorModelChange = () => {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  try {
    window.dispatchEvent(new CustomEvent('api_configurations_changed'));
  } catch (error: unknown) {
    console.warn('broadcast vendor/model change failed:', error);
  }
};

export const useVendorModels = () => {
  const [vendors, setVendors] = useState<VendorConfig[]>([]);
  const [modelProfiles, setModelProfiles] = useState<ModelProfile[]>([]);
  const [modelAssignments, setModelAssignments] = useState<ModelAssignments>(DEFAULT_ASSIGNMENTS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openAICodexAuthenticated, setOpenAICodexAuthenticated] = useState(false);
  const loadSequenceRef = useRef(0);
  // A slot-only refresh can finish while a catalog read is waiting for
  // providers. Both paths publish assignments to the same state.
  const assignmentSequenceRef = useRef(0);

  const loadAll = useCallback(async () => {
    const sequence = ++loadSequenceRef.current;
    const assignmentSequence = ++assignmentSequenceRef.current;
    setLoading(true);
    try {
      const [vendorData, profileData, assignmentData, codexStatus] = await Promise.all([
        TauriAPI.getVendorConfigs(),
        TauriAPI.getModelProfiles(),
        TauriAPI.getModelAssignments(),
        typeof TauriAPI.invoke === 'function'
          ? TauriAPI.invoke<OpenAICodexAvailabilityStatus>('openai_codex_auth_status').catch(() => null)
          : Promise.resolve(null),
      ]);
      if (sequence !== loadSequenceRef.current) return;
      setVendors(vendorData ?? []);
      setModelProfiles(profileData ?? []);
      if (assignmentSequence === assignmentSequenceRef.current) {
        setModelAssignments(normalizeAssignments(assignmentData ?? undefined));
      }
      setOpenAICodexAuthenticated(codexStatusHasUsableSession(codexStatus));
      setError(null);
    } catch (err: unknown) {
      if (sequence !== loadSequenceRef.current) return;
      console.error('[useVendorModels] Failed to load vendor/model configs:', err);
      setError(getErrorMessage(err));
    } finally {
      if (sequence === loadSequenceRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const reload = useCallback((event: Event) => {
    const detail = (event as CustomEvent<{
      source?: unknown;
      status?: OpenAICodexAvailabilityStatus;
    }>).detail;
    if (detail?.source === 'openai_codex_auth') {
      setOpenAICodexAuthenticated(codexStatusHasUsableSession(detail.status));
    }
    void loadAll();
  }, [loadAll]);
  useEventRegistry(
    [
      { target: 'window', type: 'api_configurations_changed', listener: reload },
      { target: 'window', type: 'siliconflow-apikey-changed', listener: reload },
    ],
    [reload],
  );

  // 监听外部模型分配变更（Chat V2 修改默认模型后广播），仅刷新 assignments 避免过时状态
  const reloadAssignments = useCallback(async () => {
    const sequence = ++assignmentSequenceRef.current;
    try {
      const fresh = await TauriAPI.getModelAssignments();
      if (sequence !== assignmentSequenceRef.current) return;
      setModelAssignments(normalizeAssignments(fresh ?? undefined));
    } catch {}
  }, []);
  useEventRegistry(
    [{ target: 'window', type: 'model_assignments_changed', listener: reloadAssignments }],
    [reloadAssignments],
  );

  const persistVendors = useCallback(
    async (next: VendorConfig[], base = vendors) => {
      setSaving(true);
      try {
        await TauriAPI.saveVendorConfigs(next, base);
        dispatchVendorModelChange();
        setError(null);
      } catch (err: unknown) {
        console.error('[useVendorModels] Failed to save vendor configs:', err);
        setError(getErrorMessage(err));
        throw err;
      } finally {
        setSaving(false);
      }
    },
    [vendors]
  );

  const persistModelProfiles = useCallback(
    async (next: ModelProfile[], base = modelProfiles) => {
      setSaving(true);
      try {
        await TauriAPI.saveModelProfiles(next, base);
        dispatchVendorModelChange();
        setError(null);
      } catch (err: unknown) {
        console.error('[useVendorModels] Failed to save model profiles:', err);
        setError(getErrorMessage(err));
        throw err;
      } finally {
        setSaving(false);
      }
    },
    [modelProfiles]
  );

  const upsertVendor = useCallback(
    async (vendor: VendorConfig) => {
      const sanitized = { ...vendor, id: vendor.id || getUuid() };
      const next = vendors.filter(v => v.id !== sanitized.id);
      next.push(sanitized);
      await persistVendors(next);
      return sanitized;
    },
    [vendors, persistVendors]
  );

  const deleteVendor = useCallback(
    async (vendorId: string, confirmed?: VendorConfig) => {
      // The host removes this account's current profiles and assignments in
      // the same transaction, including models added since this window opened.
      const base = confirmed ? vendors.map(v => v.id === vendorId ? confirmed : v) : vendors;
      await persistVendors(vendors.filter(v => v.id !== vendorId), base);
      broadcastModelAssignmentsChange();
    },
    [vendors, persistVendors]
  );

  const upsertModelProfile = useCallback(
    async (profile: ModelProfile) => {
      const sanitized = {
        ...profile,
        id: profile.id || getUuid(),
        vendorId: profile.vendorId,
        isFavorite: profile.isFavorite,
      };
      const next = modelProfiles.filter(mp => mp.id !== sanitized.id);
      next.push(sanitized);
      await persistModelProfiles(next);
      return sanitized;
    },
    [modelProfiles, persistModelProfiles]
  );

  const deleteModelProfile = useCallback(
    async (profileId: string, confirmed?: ModelProfile) => {
      const next = modelProfiles.filter(mp => mp.id !== profileId);
      // A directory refresh while the confirmation is open must not change
      // which version of this row the user agreed to remove.
      const base = confirmed ? modelProfiles.map(p => p.id === profileId ? confirmed : p) : modelProfiles;
      await persistModelProfiles(next, base);
      broadcastModelAssignmentsChange();
    },
    [modelProfiles, persistModelProfiles]
  );

  const saveModelAssignments = useCallback(
    async (assignments: ModelAssignments, base = modelAssignments) => {
      await TauriAPI.saveModelAssignments(assignments, base);
      broadcastModelAssignmentsChange();
    },
    [modelAssignments]
  );

  const resolvedApiConfigs = useMemo(
    () => buildResolvedConfigs(vendors, modelProfiles, openAICodexAuthenticated),
    [vendors, modelProfiles, openAICodexAuthenticated]
  );

  return {
    vendors,
    modelProfiles,
    modelAssignments,
    resolvedApiConfigs,
    openAICodexAuthenticated,
    loading,
    saving,
    error,
    loadAll,
    refreshVendors: loadAll,
    refreshProfiles: loadAll,
    upsertVendor,
    deleteVendor,
    upsertModelProfile,
    deleteModelProfile,
    saveModelAssignments,
    persistVendors,
    persistModelProfiles,
  };
};
