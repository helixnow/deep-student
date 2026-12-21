/**
 * SiliconFlow Quick Configuration Section
 * 硅基流动快速配置组件
 */

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Brain, Check, Clock, Cpu, DownloadSimple, FloppyDisk, GearSix, Image, Lightning, LinkSimple, Minus, Plus, Spinner, Stack, Trash, WarningCircle } from '@phosphor-icons/react';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http'; // 使用Tauri v2 http插件
import { invoke } from '@tauri-apps/api/core';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { SiliconFlowLogo } from '@/components/ui/SiliconFlowLogo';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/shad/Card';
import { DsButton } from '@/components/ui/DsButton';
import { addTypedEventListener } from '@/events';
import { Label } from '@/components/ui/shad/Label';
import { Badge } from '@/components/ui/shad/Badge';
import { CollapsibleModelSelector, type CollapsibleModelOption } from '@/components/ui/shad/CollapsibleModelSelector';
import { TauriAPI } from '@/utils/tauriApi';
import { getErrorMessage } from '@/utils/errorUtils';
import { inferCapabilities, getModelDefaultParameters, applyProviderSpecificAdjustments } from '@/utils/modelCapabilities';
import { inferApiCapabilities } from '@/utils/apiCapabilityEngine';
import { cn } from '@/utils/cn';
import { serializeConfigForWire } from '@/utils/configApi';
import { vfsUnifiedIndexApi } from '@/api/vfsUnifiedIndexApi';
import type { VendorConfig } from '@/types';
import { ApiKeyField } from './ApiKeyField';
import { formatVendorModelFetchError, type FetchedModel } from './vendorModelService';
import { normalizePastedApiKey } from '../utils/apiKeyValidation';

interface SiliconFlowModel {
  id: string;
  object: string;
  created: number;
  owned_by: string;
  permission: any[];
  status: string; // Added for filtering
  name: string; // Added for model name
  supported_features: string[]; // Added for model capabilities
}

interface ApiConfig {
  name: string;
  apiKey: string;
  baseUrl: string;
  model: string;
  providerType?: string;
  isMultimodal: boolean;
  isReasoning: boolean;
  isEmbedding: boolean;
  isReranker: boolean;
  enabled: boolean;
  modelAdapter: string;
  maxOutputTokens?: number;
  temperature?: number;
  geminiApiVersion?: string;
  isBuiltin?: boolean;
  isReadOnly?: boolean;
  reasoningEffort?: string;
  thinkingEnabled?: boolean;
  thinkingBudget?: number;
  includeThoughts?: boolean;
  enableThinking?: boolean;
  minP?: number;
  topK?: number;
  supportsReasoning?: boolean;
  supportsTools?: boolean;
  contextWindow?: number;
  repetitionPenalty?: number;
  reasoningSplit?: boolean;
  effort?: string;
  verbosity?: string;
}

type SiliconFlowSectionVariant = 'full' | 'quick' | 'models' | 'inline';
const TEMPORARY_API_KEY_REVEAL_MS = 8000;

const isMaskedKey = (value: string | undefined | null): boolean => {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed === '***') return true;
  return trimmed.split('').every(c => c === '*');
};

interface SiliconFlowSectionProps {
  vendor?: VendorConfig | null;
  onSave?: (apiKey: string) => Promise<void> | void;
  onClear?: () => Promise<void> | void;
  onCreateConfig: (config: Omit<ApiConfig, 'id'>) => Promise<string | null | undefined> | void;
  showMessage?: (type: 'success' | 'error', text: string) => void;
  onBatchConfigsCreated?: (configIds: { [key: string]: string }) => void;
  onBatchCreateConfigs?: (configs: Array<Omit<ApiConfig, 'id'> & { tempId: string }>) => Promise<{ success: boolean; idMap: { [tempId: string]: string } }> | void | undefined;
  variant?: SiliconFlowSectionVariant;
}

export const SiliconFlowSection: React.FC<SiliconFlowSectionProps> = ({
  vendor,
  onSave,
  onClear,
  onCreateConfig,
  showMessage,
  onBatchConfigsCreated,
  onBatchCreateConfigs,
  variant = 'full',
}) => {
  const { t } = useTranslation(['common', 'settings']);
  const [apiKey, setApiKey] = useState('');
  const [models, setModels] = useState<SiliconFlowModel[]>([]);
  const [selectedModel, setSelectedModel] = useState('');
  const [loading, setLoading] = useState(false);
  const [isExpanded, setIsExpanded] = useState(true);
  const [availableModels, setAvailableModels] = useState<SiliconFlowModel[]>([]); // New state for available models
  const [error, setError] = useState<string | null>(null); // New state for error message
  const [showApiKey, setShowApiKey] = useState(false);
  const [confirmingClearApiKey, setConfirmingClearApiKey] = useState(false);
  const [savingApiKey, setSavingApiKey] = useState(false);
  const [hasConfiguredApiKey, setHasConfiguredApiKey] = useState(() =>
    Boolean(vendor && (isMaskedKey(vendor.apiKey) || Boolean(vendor.apiKey?.trim()) || Boolean(vendor.apiKeys?.some(k => k.trim()))))
  );
  const [apiKeyStatus, setApiKeyStatus] = useState<'idle' | 'dirty' | 'saving' | 'saved' | 'error'>('idle');
  const [apiKeyPasted, setApiKeyPasted] = useState(false);
  const [viewingStoredKey, setViewingStoredKey] = useState(false);
  // 一键分配后的嵌入维度创建结果（内联展示，避免静默失败）
  const [dimensionSetupResult, setDimensionSetupResult] = useState<{ tone: 'success' | 'error'; message: string } | null>(null);
  const [lastFetchTime, setLastFetchTime] = useState<number | null>(null); // 上次获取时间
  const [isFromCache, setIsFromCache] = useState(false); // 是否来自缓存
  const lastSavedApiKeyRef = useRef(
    vendor && !isMaskedKey(vendor.apiKey) ? (vendor.apiKey?.trim() ?? '') : ''
  );
  const lastVendorIdRef = useRef(vendor?.id);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchModelsRef = useRef<(forceRefresh?: boolean) => Promise<void>>(async () => undefined);

  const notify = useCallback((type: 'success' | 'error', text: string) => {
    if (showMessage) {
      showMessage(type, text);
    } else {
      showGlobalNotification(type, text);
    }
  }, [showMessage]);

  const clearStatusTimer = useCallback(() => {
    if (statusTimerRef.current) {
      clearTimeout(statusTimerRef.current);
      statusTimerRef.current = null;
    }
  }, []);

  const clearRevealTimer = useCallback(() => {
    if (revealTimerRef.current) {
      clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
  }, []);

  const hideRevealedApiKey = useCallback(() => {
    clearRevealTimer();
    setShowApiKey(false);
    setViewingStoredKey(false);
    setApiKey(current => (
      current.trim() && current.trim() === lastSavedApiKeyRef.current
        ? ''
        : current
    ));
  }, [clearRevealTimer]);

  const scheduleRevealHide = useCallback(() => {
    clearRevealTimer();
    revealTimerRef.current = setTimeout(() => {
      hideRevealedApiKey();
    }, TEMPORARY_API_KEY_REVEAL_MS);
  }, [clearRevealTimer, hideRevealedApiKey]);

  const scheduleStatusReset = useCallback((nextStatus: 'saved' | 'error', timeoutMs = 2200) => {
    clearStatusTimer();
    setApiKeyStatus(nextStatus);
    statusTimerRef.current = setTimeout(() => {
      setApiKeyStatus('idle');
      statusTimerRef.current = null;
    }, timeoutMs);
  }, [clearStatusTimer]);

  const getModelCapabilities = useCallback((modelLike: SiliconFlowModel | string | null | undefined) => {
    const model = typeof modelLike === 'string' ? models.find(m => m.id === modelLike) : modelLike ?? undefined;
    const desc = model ? { id: model.id, supported_features: model.supported_features } : (typeof modelLike === 'string' ? modelLike : '');
    return inferCapabilities({ ...(desc as any), providerScope: 'siliconflow' });
  }, [models]);

  const selectedModelData = useMemo(() => models.find(m => m.id === selectedModel) ?? null, [models, selectedModel]);

  // 格式化时间显示
  const formatLastFetchTime = useCallback((timestamp: number | null) => {
    if (!timestamp) return t('common:siliconflow.never_fetched');

    const now = Date.now();
    const diff = now - timestamp;

    // 小于1分钟
    if (diff < 60000) {
      return t('common:siliconflow.just_now');
    }

    // 小于1小时
    if (diff < 3600000) {
      const minutes = Math.floor(diff / 60000);
      return t('common:siliconflow.minutes_ago', { minutes });
    }

    // 小于1天
    if (diff < 86400000) {
      const hours = Math.floor(diff / 3600000);
      return t('common:siliconflow.hours_ago', { hours });
    }

    // 大于1天，显示具体日期
    const date = new Date(timestamp);
    return date.toLocaleString();
  }, [t]);

  // 从缓存加载模型列表
  const loadCachedModels = useCallback(async () => {
    try {
      const cached = await TauriAPI.getSetting('siliconflow.cached_models');
      const cachedTime = await TauriAPI.getSetting('siliconflow.cached_models_time');

      if (cached && cachedTime) {
        const modelsData = JSON.parse(cached);
        const timestamp = parseInt(cachedTime);

        if (Array.isArray(modelsData)) {
          // 检查缓存的模型列表是否为空，如果为空则返回false触发自动获取
          if (modelsData.length === 0) {
            console.log('缓存的模型列表为空，将自动获取最新数据');
            return false;
          }

          setModels(modelsData);
          setLastFetchTime(timestamp);
          setIsFromCache(true);

          // 提取可用模型
          const availableModels = modelsData.filter((model: SiliconFlowModel) =>
            model.status === 'available' &&
            !model.name.includes('dev') &&
            !model.name.includes('test')
          );
          setAvailableModels(availableModels);

          return true;
        }
      }
    } catch (error: unknown) {
      console.warn('加载缓存模型列表失败:', error);
    }
    return false;
  }, []);

  // 保存模型列表到缓存
  const saveCachedModels = useCallback(async (modelsData: SiliconFlowModel[]) => {
    try {
      await TauriAPI.saveSetting('siliconflow.cached_models', JSON.stringify(modelsData));
      await TauriAPI.saveSetting('siliconflow.cached_models_time', Date.now().toString());
      setLastFetchTime(Date.now());
    } catch (error: unknown) {
      console.warn('保存缓存模型列表失败:', error);
    }
  }, []);

  // 清除缓存
  const clearCachedModels = useCallback(async () => {
    try {
      await TauriAPI.deleteSetting('siliconflow.cached_models');
      await TauriAPI.deleteSetting('siliconflow.cached_models_time');
      setLastFetchTime(null);
      setIsFromCache(false);
    } catch (error: unknown) {
      console.warn('清除缓存模型列表失败:', error);
    }
  }, []);

  // 合并基础能力和扩展能力，用于模型预览显示
  const selectedModelCapabilities = useMemo(() => {
    const baseCaps = getModelCapabilities(selectedModelData ?? selectedModel);
    const modelId = selectedModelData?.id ?? selectedModel;
    if (!modelId) return baseCaps;

    const extCaps = inferApiCapabilities({ id: modelId, name: selectedModelData?.name, providerScope: 'siliconflow' });
    // 合并：如果扩展能力检测到推理支持，覆盖基础能力
    return {
      ...baseCaps,
      isReasoning: baseCaps.isReasoning || extCaps.reasoning || extCaps.supportsThinkingTokens || extCaps.supportsHybridReasoning,
      supportsReasoning: baseCaps.supportsReasoning || extCaps.supportsReasoningEffort || extCaps.supportsThinkingTokens || extCaps.supportsHybridReasoning,
    };
  }, [getModelCapabilities, selectedModelData, selectedModel]);

  const hasVendorKey = Boolean(
    vendor && (
      isMaskedKey(vendor.apiKey)
      || Boolean(vendor.apiKey?.trim())
      || Boolean(vendor.apiKeys?.some(k => k.trim()))
    )
  );
  const hasStoredKey = hasConfiguredApiKey || hasVendorKey;
  const hasConfiguredKey = hasStoredKey || Boolean(apiKey.trim());
  const showModelControls = variant === 'full' || variant === 'models';

  const persistApiKey = useCallback(async (value: string): Promise<boolean> => {
    try {
      const trimmed = value.trim();
      const targetId = vendor?.id || 'builtin-siliconflow';
      if (trimmed) {
        if (onSave) {
          await onSave(trimmed);
        } else {
          const existingVendors = await invoke<VendorConfig[]>('get_vendor_configs');
          const vendorsList = Array.isArray(existingVendors) ? existingVendors : [];
          const hasTarget = vendorsList.some(v => v.id === targetId);
          const nextVendors: VendorConfig[] = hasTarget
            ? vendorsList.map(v => (v.id === targetId ? { ...v, apiKey: trimmed } : v))
            : [
                ...vendorsList,
                {
                  id: targetId,
                  name: vendor?.name || 'SiliconFlow',
                  providerType: vendor?.providerType || 'siliconflow',
                  baseUrl: vendor?.baseUrl || 'https://api.siliconflow.cn/v1',
                  apiKey: trimmed,
                  apiKeys: vendor?.apiKeys ?? [],
                  headers: vendor?.headers ?? {},
                  isBuiltin: targetId.startsWith('builtin-'),
                  isReadOnly: false,
                },
              ];
          await invoke('save_vendor_configs', {
            configs: nextVendors.map(serializeConfigForWire),
            base: vendorsList.map(serializeConfigForWire),
          });
        }
      } else {
        if (onClear) {
          await onClear();
        } else {
          const existingVendors = await invoke<VendorConfig[]>('get_vendor_configs');
          const vendorsList = Array.isArray(existingVendors) ? existingVendors : [];
          const nextVendors = vendorsList.map(v =>
            v.id === targetId ? { ...v, apiKey: '' } : v
          );
          await invoke('save_vendor_configs', {
            configs: nextVendors.map(serializeConfigForWire),
            base: vendorsList.map(serializeConfigForWire),
          });
        }
        if (typeof window !== 'undefined') {
          try {
            window.localStorage?.removeItem('siliconflow_api_key');
          } catch (error: unknown) {
            console.warn('移除旧版 SiliconFlow Key 失败:', error);
          }
        }
      }
      // Broadcast the change so other views refresh immediately.
      // 事件 detail 不携带明文 Key，仅广播 hasKey 状态。
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('siliconflow-apikey-changed', { detail: { hasKey: Boolean(trimmed) } })
        );
        window.dispatchEvent(new CustomEvent('api_configurations_changed'));
      }
      return true;
    } catch (error: unknown) {
      console.error('Failed to save SiliconFlow API key:', error);
      return false;
    }
  }, [onClear, onSave, vendor]);

  // 同步外部传入的 vendor 凭据配置态（与 VendorApiKeySection 保持一致，不读取通用设置键）
  useEffect(() => {
    if (vendor === undefined) return;
    const vendorChanged = lastVendorIdRef.current !== vendor?.id;
    lastVendorIdRef.current = vendor?.id;

    const masked = isMaskedKey(vendor?.apiKey);
    const nextPlainKey = masked ? '' : (vendor?.apiKey?.trim() ?? '');
    const nextConfigured = Boolean(
      masked || nextPlainKey || vendor?.apiKeys?.some(k => k.trim())
    );
    const currentDraft = apiKey.trim();
    const shouldPreserveDraft = !vendorChanged && (
      apiKeyStatus === 'dirty' ||
      (masked && currentDraft.length > 0 && currentDraft === lastSavedApiKeyRef.current)
    );

    setHasConfiguredApiKey(nextConfigured || (!vendorChanged && lastSavedApiKeyRef.current.length > 0));
    setConfirmingClearApiKey(false);

    if (shouldPreserveDraft) {
      return;
    }

    if (nextPlainKey) {
      lastSavedApiKeyRef.current = nextPlainKey;
      setApiKey('');
    } else {
      setApiKey('');
      if (vendorChanged || !masked) {
        lastSavedApiKeyRef.current = '';
      }
    }

    setShowApiKey(false);
    setViewingStoredKey(false);
    setApiKeyPasted(false);
    setApiKeyStatus('idle');
    clearStatusTimer();
    clearRevealTimer();
  }, [vendor?.id, vendor?.apiKey, vendor?.apiKeys]); // eslint-disable-line react-hooks/exhaustive-deps

  // 独立渲染（未传入 vendor prop）时，通过 get_vendor_configs 推导配置态并迁移旧 localStorage
  useEffect(() => {
    if (vendor !== undefined) return;
    let mounted = true;
    (async () => {
      try {
        let configured = false;
        let plainKey = '';
        try {
          const vendorsList = await invoke<VendorConfig[]>('get_vendor_configs');
          if (Array.isArray(vendorsList)) {
            const sfVendor = vendorsList.find(
              v => v.id === 'builtin-siliconflow' || (v.providerType ?? '').toLowerCase() === 'siliconflow'
            );
            if (sfVendor) {
              const masked = isMaskedKey(sfVendor.apiKey);
              const trimmed = masked ? '' : (sfVendor.apiKey?.trim() ?? '');
              configured = masked || Boolean(trimmed) || Boolean(sfVendor.apiKeys?.some(k => k.trim()));
              plainKey = trimmed;
            }
          }
        } catch (error: unknown) {
          debugLog.warn('[SiliconFlowSection] Standalone get_vendor_configs check failed:', error);
        }

        if (!configured && typeof window !== 'undefined' && window.localStorage) {
          const legacy = window.localStorage.getItem('siliconflow_api_key')?.trim();
          if (legacy) {
            const migrated = await persistApiKey(legacy);
            if (migrated) {
              configured = true;
              plainKey = legacy;
              try {
                window.localStorage.removeItem('siliconflow_api_key');
              } catch (error: unknown) {
                console.error('移除旧版 SiliconFlow Key 失败:', error);
              }
            }
          }
        }

        if (mounted) {
          setHasConfiguredApiKey(configured);
          if (plainKey) {
            lastSavedApiKeyRef.current = plainKey;
          }
        }
      } catch (error: unknown) {
        console.error('加载SiliconFlow API Key状态失败:', error);
      }
    })();
    return () => {
      mounted = false;
    };
  }, [persistApiKey, vendor]);

  // 监听其他实例的 API Key 变化（如 inline 与 models 同步），仅使用事件携带的 hasKey 状态
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const cleanup = addTypedEventListener<{ hasKey?: boolean }>('siliconflow-apikey-changed', (detail) => {
      const hasKey = Boolean(detail?.hasKey);
      setHasConfiguredApiKey(hasKey);
      setConfirmingClearApiKey(false);
      clearStatusTimer();
      setApiKeyStatus('idle');
      setApiKeyPasted(false);
      if (!hasKey) {
        setApiKey('');
        lastSavedApiKeyRef.current = '';
        setShowApiKey(false);
        setViewingStoredKey(false);
        clearRevealTimer();
      }
    });
    return cleanup;
  }, [clearRevealTimer, clearStatusTimer]);

  useEffect(() => {
    return () => {
      clearStatusTimer();
      clearRevealTimer();
    };
  }, [clearRevealTimer, clearStatusTimer]);

  // API密钥已配置后自动加载缓存的模型列表（仅承载模型控件的实例执行，避免 inline 与 models 并发重复请求）
  useEffect(() => {
    if (!showModelControls) return;
    if (hasStoredKey) {
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      // 自动加载缓存的模型列表，如果缓存为空或不存在则自动获取
      void (async () => {
        const loadedFromCache = await loadCachedModels();
        if (cancelled) return;
        if (!loadedFromCache) {
          debugLog.log('没有有效的缓存，将自动获取模型列表');
          timer = setTimeout(() => {
            if (!cancelled) {
              void fetchModelsRef.current(true);
            }
          }, 0);
        }
      })();
      return () => {
        cancelled = true;
        if (timer) clearTimeout(timer);
      };
    }
    // 如果没有已保存的 API key，清空模型列表和缓存状态
    setModels([]);
    setAvailableModels([]);
    setLastFetchTime(null);
    setIsFromCache(false);
  }, [showModelControls, hasStoredKey, vendor?.id, loadCachedModels]);

  const handleApiKeyChange = (value: string) => {
    const trimmed = value.trim();
    setApiKey(value);
    setConfirmingClearApiKey(false);
    clearStatusTimer();
    setViewingStoredKey(false);
    if (!trimmed) {
      setShowApiKey(false);
      clearRevealTimer();
    }
    const isDirty = Boolean(trimmed) && trimmed !== lastSavedApiKeyRef.current;
    setApiKeyStatus(isDirty ? 'dirty' : 'idle');
  };

  const handleRevealToggle = () => {
    if (showApiKey) {
      hideRevealedApiKey();
      return;
    }
    const savedApiKey = lastSavedApiKeyRef.current;
    if (!apiKey.trim() && savedApiKey) {
      setApiKey(savedApiKey);
      setViewingStoredKey(true);
    } else {
      setViewingStoredKey(false);
    }
    setShowApiKey(true);
    scheduleRevealHide();
  };

  const handleSaveApiKey = useCallback(async () => {
    const trimmed = apiKey.trim();
    if (!trimmed || trimmed === lastSavedApiKeyRef.current) {
      return;
    }

    try {
      setSavingApiKey(true);
      clearStatusTimer();
      setApiKeyStatus('saving');
      const persisted = await persistApiKey(trimmed);
      if (!persisted) {
        scheduleStatusReset('error', 3200);
        notify('error', t('settings:vendor_panel.api_key_save_failed'));
        return;
      }
      lastSavedApiKeyRef.current = trimmed;
      setHasConfiguredApiKey(true);
      setApiKey('');
      setShowApiKey(false);
      setViewingStoredKey(false);
      clearRevealTimer();
      scheduleStatusReset('saved');
      setApiKeyPasted(false);
      notify('success', t('settings:vendor_panel.api_key_saved'));
    } catch (error: unknown) {
      console.error('保存 SiliconFlow API 密钥失败:', error);
      scheduleStatusReset('error', 3200);
      notify('error', t('settings:vendor_panel.api_key_save_failed'));
    } finally {
      setSavingApiKey(false);
    }
  }, [apiKey, clearRevealTimer, clearStatusTimer, notify, persistApiKey, scheduleStatusReset, t]);

  // 清除保存的API密钥
  const clearSavedApiKey = async () => {
    if (!confirmingClearApiKey) {
      setConfirmingClearApiKey(true);
      return;
    }

    setConfirmingClearApiKey(false);
    const cleared = await persistApiKey('');
    if (!cleared) {
      notify('error', t('settings:vendor_panel.api_key_clear_failed'));
      return;
    }
    setApiKey('');
    lastSavedApiKeyRef.current = '';
    setHasConfiguredApiKey(false);
    setShowApiKey(false);
    setViewingStoredKey(false);
    clearRevealTimer();
    clearStatusTimer();
    setApiKeyStatus('idle');
    setApiKeyPasted(false);
    setModels([]);
    setAvailableModels([]);
    setSelectedModel('');
    setLastFetchTime(null);
    setIsFromCache(false);
    await clearCachedModels();
    notify('success', t('common:siliconflow.api_key_cleared'));
  };

  const isStreamChannelError = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes('fetch_read_body') && message.includes('streamChannel');
  };

  const fetchSiliconFlowModels = useCallback(async (forceRefresh = false) => {
    if (!hasConfiguredKey) {
      showGlobalNotification('warning', t('common:siliconflow.enter_api_key_first'));
      return;
    }

    // 如果不是强制刷新，先尝试加载缓存
    if (!forceRefresh) {
      const loadedFromCache = await loadCachedModels();
      if (loadedFromCache) {
        setIsFromCache(true);
        setLoading(false);
        return;
      }
    }

    setLoading(true);
    // 注意：刷新期间保留旧列表（如有），让 React 通过稳定 id 做增量 diff，
    // 避免出现「整列表先全部消失再重新出现」的闪烁。
    setError(null);
    setIsFromCache(false);

    try {
      const hasTauriRuntime =
        typeof window !== 'undefined' &&
        Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
      const draftKey = apiKey.trim();
      const effectivePlainKey = draftKey || lastSavedApiKeyRef.current;

      let allModels: SiliconFlowModel[];

      if (hasTauriRuntime) {
        // 若用户在输入框填写了尚未保存的新 Key，先持久化到安全存储再由后端拉取模型
        if (draftKey && draftKey !== lastSavedApiKeyRef.current) {
          const persisted = await persistApiKey(draftKey);
          if (!persisted) {
            throw new Error(t('settings:vendor_panel.api_key_save_failed'));
          }
          lastSavedApiKeyRef.current = draftKey;
          setHasConfiguredApiKey(true);
          setApiKey('');
          setShowApiKey(false);
          setViewingStoredKey(false);
          clearRevealTimer();
          setApiKeyPasted(false);
          scheduleStatusReset('saved');
        }

        const fetched = await invoke<FetchedModel[]>('fetch_vendor_models', {
          vendorId: vendor?.id || 'builtin-siliconflow',
        });
        if (!Array.isArray(fetched)) {
          throw new Error(t('common:siliconflow.invalid_response_format'));
        }
        allModels = fetched
          .filter(m =>
            typeof m?.id === 'string' &&
            m.id.trim().length > 0 &&
            !m.id.toLowerCase().includes('image') &&
            !m.id.toLowerCase().includes('tts') &&
            !m.id.toLowerCase().includes('whisper') &&
            !m.id.toLowerCase().includes('video') &&
            !m.id.toLowerCase().includes('kolors') &&
            !m.id.toLowerCase().includes('flux')
          )
          .map(m => ({
            id: m.id.trim(),
            object: 'model',
            created: 0,
            owned_by: 'siliconflow',
            permission: [],
            status: 'available',
            name: (m.label || m.id).trim(),
            supported_features: [],
          }));
      } else {
        if (!effectivePlainKey) {
          showGlobalNotification('warning', t('common:siliconflow.enter_api_key_first'));
          return;
        }
        const fetchModels = async (doFetch: typeof fetch) => {
          const response = await doFetch('https://api.siliconflow.cn/v1/models', {
            method: 'GET',
            headers: {
              'Authorization': `Bearer ${effectivePlainKey}`,
            },
          });

          if (!response.ok) {
            let errorDetails: string;
            try {
              const errJson = await response.json();
              errorDetails = JSON.stringify(errJson);
            } catch {
              errorDetails = response.statusText || `HTTP ${response.status}`;
            }
            throw new Error(t('common:siliconflow.api_request_failed', {
              status: response.status,
              statusText: errorDetails,
            }));
          }

          try {
            return await response.json() as { data?: SiliconFlowModel[] };
          } catch (error: unknown) {
            if (isStreamChannelError(error)) {
              const wrapped = new Error('TAURI_HTTP_READ_BODY_FAILED');
              (wrapped as any).cause = error;
              throw wrapped;
            }
            throw error;
          }
        };

        let data: { data?: SiliconFlowModel[] };
        try {
          data = await fetchModels(tauriFetch as typeof fetch);
        } catch (error: unknown) {
          if (isStreamChannelError(error) || (error instanceof Error && error.message === 'TAURI_HTTP_READ_BODY_FAILED')) {
            data = await fetchModels(fetch);
          } else {
            throw error;
          }
        }

        if (!data?.data || !Array.isArray(data.data)) {
          throw new Error(t('common:siliconflow.invalid_response_format'));
        }
        allModels = data.data.filter((model: SiliconFlowModel) =>
          typeof model?.id === 'string' &&
          model.id.trim().length > 0 &&
          !model.id.includes('tts') &&
          !model.id.includes('whisper') &&
          !model.id.includes('video') &&
          !model.id.includes('image') &&
          !model.id.includes('kolors') &&
          !model.id.includes('flux')
        );
      }

      setModels(allModels);

      // 提取可用模型到单独的数组
      const nextAvailableModels = allModels.filter(model =>
        model.status === 'available' &&
        !model.name.includes('dev') &&
        !model.name.includes('test')
      );

      // 保存到缓存
      await saveCachedModels(allModels);
      setAvailableModels(nextAvailableModels);

      showGlobalNotification('success', t('common:siliconflow.models_fetched_success', { count: allModels.length }));
    } catch (err: unknown) {
      const detail = formatVendorModelFetchError(err, t);
      debugLog.warn('[SiliconFlowSection] Failed to fetch models:', detail, err);
      setError(detail);
      showGlobalNotification('error', t('common:siliconflow.fetch_models_failed_message', { error: detail }));
      // 失败时保留已有数据（来自缓存或上次成功获取），避免一次失败导致用户看到空列表。
    } finally {
      setLoading(false);
    }
  }, [apiKey, clearRevealTimer, hasConfiguredKey, loadCachedModels, persistApiKey, saveCachedModels, scheduleStatusReset, t, vendor?.id]);

  fetchModelsRef.current = fetchSiliconFlowModels;

  /**
   * 获取特定模型的默认参数
   * 这里维护了不同模型的特定配置，便于统一管理
   * 
   * 维护指南：
   * 1. 精确匹配优先：在 modelSpecificConfigs 对象中添加模型的完整ID
   * 2. 模式匹配兜底：在下方的条件判断中添加通用规则
   * 3. 参数说明：
   *    - maxOutputTokens: 模型最大输出令牌数限制
   *    - temperature: 温度参数，控制输出随机性（0-2）
   * 
   * 添加新模型示例：
   * 'Pro/YourModel/Name-Version': { maxOutputTokens: 4096, temperature: 0.7 }
   */
  interface ModelDefaultParams {
    maxOutputTokens?: number;
    temperature?: number;
    enableThinking?: boolean;
    thinkingBudget?: number;
    includeThoughts?: boolean;
    minP?: number;
    topK?: number;
  }

  // 统一复用能力模块的默认参数
  const getDefaultParams = useCallback((modelId: string) => getModelDefaultParameters(modelId, { providerScope: 'siliconflow' }), []);

  const collapsibleOptions: CollapsibleModelOption[] = useMemo(() => {
    const list = availableModels.length > 0 ? availableModels : models;
    return [...list]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(m => ({ value: m.id, label: m.id, iconModelId: m.id }));
  }, [models, availableModels]);

  // 创建API配置
  const handleCreateConfig = async () => {
    if (!hasConfiguredKey) {
      showGlobalNotification('warning', t('common:siliconflow.api_key_required_create'));
      return;
    }

    if (!selectedModel) {
      showGlobalNotification('warning', t('common:siliconflow.please_select_model'));
      return;
    }

    const modelInfo = selectedModelData ?? models.find(m => m.id === selectedModel);
    if (!modelInfo) {
      showGlobalNotification('error', t('common:siliconflow.selected_model_not_exist'));
      return;
    }

    const configApiKey =
      apiKey.trim() ||
      lastSavedApiKeyRef.current ||
      (vendor?.apiKey?.trim() ?? '') ||
      (hasStoredKey ? '***' : '');

    const { isMultimodal, isReasoning, isEmbedding, isReranker, modelAdapter, supportsReasoning, supportsTools } = getModelCapabilities(modelInfo);
    const capsExt = inferApiCapabilities({ id: modelInfo.id, name: modelInfo.name, providerScope: 'siliconflow' });
    // 修复：只有当模型明确支持工具调用时才启用，避免给不支持工具调用的模型传递工具配置
    const effectiveSupportsTools = supportsTools;
    const effectiveSupportsReasoning =
      supportsReasoning ||
      capsExt.reasoning ||
      capsExt.supportsReasoningEffort ||
      capsExt.supportsThinkingTokens ||
      capsExt.supportsHybridReasoning;
    
    // 获取模型的默认参数
    const modelDefaults = getDefaultParams(selectedModel);

    const enableThinkingDefault = effectiveSupportsReasoning
      ? modelDefaults.enableThinking ?? (capsExt.supportsThinkingTokens || capsExt.supportsHybridReasoning || isReasoning)
      : false;
    const thinkingBudgetDefault = effectiveSupportsReasoning ? modelDefaults.thinkingBudget : undefined;
    const includeThoughtsDefault = effectiveSupportsReasoning
      ? modelDefaults.includeThoughts ?? capsExt.supportsThinkingTokens
      : false;

    const configData: Omit<ApiConfig, 'id'> = {
      name: t('common:siliconflow.config_name_template', { model: selectedModel }),
      // 修复：存储时也去除首尾空格，避免后续请求失败
      apiKey: configApiKey,
      baseUrl: 'https://api.siliconflow.cn/v1',
      model: selectedModel,
      providerType: 'siliconflow',
      isMultimodal,
      isReasoning: effectiveSupportsReasoning,
      isEmbedding,
      isReranker,
      enabled: true,
      modelAdapter,
      supportsReasoning: effectiveSupportsReasoning,
      supportsTools: effectiveSupportsTools,
      // 应用模型特定的默认参数，如果没有则使用全局默认值
      maxOutputTokens: modelDefaults.maxOutputTokens ?? 8192,
      temperature: modelDefaults.temperature ?? 0.7,
      thinkingEnabled: enableThinkingDefault,
      enableThinking: enableThinkingDefault,
      thinkingBudget: thinkingBudgetDefault,
      reasoningEffort: modelDefaults.reasoningEffort,
      includeThoughts: includeThoughtsDefault,
      minP: modelDefaults.minP ?? undefined,
      topK: modelDefaults.topK ?? undefined,
    };

    // 提供商特定调整：如 DeepSeek-V3 系列工具调用与思维模式互斥
    Object.assign(configData, applyProviderSpecificAdjustments({
      modelId: selectedModel,
      supportsTools: effectiveSupportsTools,
      supportsReasoning,
    }));

    try {
      const createdId = await onCreateConfig(configData);
      if (!createdId) return;
      showGlobalNotification('success', t('common:siliconflow.config_created_success', { model: selectedModel }));
      
      // 只重置选中的模型，保留API密钥和模型列表以便继续添加其他模型
      setSelectedModel('');
      // 不重置API密钥和模型列表，方便用户继续添加其他模型
      // setApiKey('');
      // setModels([]);
      // setIsExpanded(false);
    } catch (err: unknown) {
      showGlobalNotification('error', t('common:siliconflow.config_create_failed', { error: getErrorMessage(err) }));
    }
  };

  // 一键分配功能 - 预设模型配置
  // 注意：嵌入模型不再通过全局分配，而是通过维度管理
  // 目前仅预设文本嵌入（BAAI/bge-m3, 1024 维）；硅基流动暂无可确认的多模态嵌入模型，
  // 若后续上线可在此追加 modality: 'multimodal' 预设项
  interface OneClickPresetModel {
    model: string;
    name: string;
    assignmentKey: string;
    /** 嵌入模型：创建 API 配置后，还需在维度管理中创建对应维度并设为默认 */
    isDimensionModel?: boolean;
    dimension?: number;
    modality?: 'text' | 'multimodal';
  }
  const PRESET_MODELS: OneClickPresetModel[] = [
    { model: 'deepseek-ai/DeepSeek-V3.2', name: 'SiliconFlow - deepseek-ai/DeepSeek-V3.2', assignmentKey: t('settings:mapping_keys.model2_configured') },
    { model: 'deepseek-ai/DeepSeek-V3.2', name: 'SiliconFlow - deepseek-ai/DeepSeek-V3.2', assignmentKey: t('settings:mapping_keys.qbank_ai_grading_configured') },
    { model: 'Qwen/Qwen3-30B-A3B-Instruct-2507', name: 'SiliconFlow - Qwen/Qwen3-30B-A3B-Instruct-2507', assignmentKey: t('settings:mapping_keys.anki_configured') },
    // 嵌入模型将通过维度管理创建，但仍需创建 API 配置
    { model: 'BAAI/bge-m3', name: 'SiliconFlow - BAAI/bge-m3', assignmentKey: '__embedding_text__', isDimensionModel: true, dimension: 1024, modality: 'text' },
    { model: 'BAAI/bge-reranker-v2-m3', name: 'SiliconFlow - BAAI/bge-reranker-v2-m3', assignmentKey: t('settings:mapping_keys.reranker_configured') },
    { model: 'inclusionAI/Ling-mini-2.0', name: 'SiliconFlow - inclusionAI/Ling-mini-2.0', assignmentKey: t('settings:mapping_keys.chat_title_configured') },
    { model: 'tencent/Hunyuan-MT-7B', name: 'SiliconFlow - tencent/Hunyuan-MT-7B', assignmentKey: t('settings:mapping_keys.translation_configured') },
    { model: 'deepseek-ai/DeepSeek-V3.2', name: 'SiliconFlow - deepseek-ai/DeepSeek-V3.2', assignmentKey: t('settings:mapping_keys.qbank_ai_generation_configured') },
    { model: 'inclusionAI/Ling-mini-2.0', name: 'SiliconFlow - inclusionAI/Ling-mini-2.0', assignmentKey: t('settings:mapping_keys.memory_decision_configured') },
    { model: 'Qwen/Qwen3-ASR-1.7B', name: 'SiliconFlow - Qwen/Qwen3-ASR-1.7B', assignmentKey: t('settings:mapping_keys.voice_input_asr_configured') },
  ];

  // OCR 专用模型预设（支持多引擎，按优先级排列，全部默认启用）
  // 注意：这些模型会自动根据名称推断适配器类型
  // OCR-VLM（专业 OCR，快速/便宜）排在前面，通用 VLM（能力强/较贵）排在后面
  // 普通 OCR 任务自动使用前面的快速模型；题目集导入通过 VlmGroundingService
  // 按候选优先级选择（GLM 视觉模型已从预设移除：zai-org/GLM-4.6V 已下架，
  // 迁移逻辑会自动跳过停服模型并切换到下一个可用候选）。
  const PRESET_OCR_MODELS = [
    { 
      model: 'PaddlePaddle/PaddleOCR-VL-1.5', 
      name: 'SiliconFlow - PaddleOCR-VL-1.5',
      engineType: 'paddle_ocr_vl',
      description: t('settings:siliconflow_ocr.paddle_ocr_vl_15'),
      isFree: true,
    },
    { 
      model: 'PaddlePaddle/PaddleOCR-VL', 
      name: 'SiliconFlow - PaddleOCR-VL',
      engineType: 'paddle_ocr_vl_v1',
      description: t('settings:siliconflow_ocr.paddle_ocr_vl'),
      isFree: true,
    },
    { 
      model: 'deepseek-ai/DeepSeek-OCR', 
      name: 'SiliconFlow - DeepSeek-OCR',
      engineType: 'deepseek_ocr',
      description: t('settings:siliconflow_ocr.deepseek_ocr'),
      isFree: false,
    },
    {
      model: 'Qwen/Qwen3-VL-8B-Instruct',
      name: 'SiliconFlow - Qwen3-VL-8B',
      engineType: 'generic_vlm',
      description: t('settings:siliconflow_ocr.generic_vlm'),
      isFree: false,
    },
  ];
 
  // 一键分配处理函数
  const handleOneClickAssign = async () => {
    if (!hasConfiguredKey) {
      showGlobalNotification('warning', t('common:siliconflow.enter_api_key_first'));
      return;
    }

    setLoading(true);
    setDimensionSetupResult(null);

    try {
      const configApiKey =
        apiKey.trim() ||
        lastSavedApiKeyRef.current ||
        (vendor?.apiKey?.trim() ?? '') ||
        (hasStoredKey ? '***' : '');

      // 准备批量创建的配置
      const batchConfigs: Array<Omit<ApiConfig, 'id'> & { tempId: string }> = [];
      const configMapping: { [key: string]: string } = {};

      // 去重：相同 baseUrl+model+apiKey 只创建一次配置
      const createdMap: { [key: string]: string } = {};
      const baseUrl = 'https://api.siliconflow.cn/v1';

      // 创建通用模型配置的辅助函数
      const createModelConfig = (modelId: string, modelName: string, index: number) => {
        const compositeKey = `${baseUrl}|${modelId}|${configApiKey}`;
        let tempId = createdMap[compositeKey];
        if (tempId) return tempId; // 已存在，直接返回 tempId

        tempId = `${Date.now()}_${index}_${Math.random().toString(36).substr(2, 9)}`;
        createdMap[compositeKey] = tempId;

        const presetModelData = models.find(m => m.id === modelId);
        const {
          isMultimodal,
          isReasoning,
          isEmbedding,
          isReranker,
          modelAdapter,
          supportsReasoning,
          supportsTools,
        } = getModelCapabilities(presetModelData ?? modelId);
        const capsExt = inferApiCapabilities({ id: modelId, name: presetModelData?.name, providerScope: 'siliconflow' });
        const effectiveSupportsTools = supportsTools;
        const modelDefaults = getModelDefaultParameters(modelId, { providerScope: 'siliconflow' });
        const effectiveSupportsReasoning =
          supportsReasoning ||
          capsExt.reasoning ||
          capsExt.supportsReasoningEffort ||
          capsExt.supportsThinkingTokens ||
          capsExt.supportsHybridReasoning;
        const enableThinkingDefault = effectiveSupportsReasoning
          ? modelDefaults.enableThinking ?? (capsExt.supportsThinkingTokens || capsExt.supportsHybridReasoning || isReasoning)
          : false;
        const thinkingBudgetDefault = effectiveSupportsReasoning ? modelDefaults.thinkingBudget : undefined;
        const includeThoughtsDefault = effectiveSupportsReasoning
          ? modelDefaults.includeThoughts ?? capsExt.supportsThinkingTokens
          : false;

        const configData = {
          tempId,
          name: modelName,
          apiKey: configApiKey,
          baseUrl,
          model: modelId,
          providerType: 'siliconflow',
          isMultimodal,
          isReasoning: effectiveSupportsReasoning,
          isEmbedding,
          isReranker,
          enabled: true,
          modelAdapter,
          supportsReasoning: effectiveSupportsReasoning,
          supportsTools: effectiveSupportsTools,
          maxOutputTokens: modelDefaults.maxOutputTokens ?? 8192,
          temperature: modelDefaults.temperature ?? 0.7,
          isBuiltin: false,
          isReadOnly: false,
          thinkingEnabled: enableThinkingDefault,
          enableThinking: enableThinkingDefault,
          thinkingBudget: thinkingBudgetDefault,
          reasoningEffort: modelDefaults.reasoningEffort,
          includeThoughts: includeThoughtsDefault,
          minP: modelDefaults.minP ?? undefined,
          topK: modelDefaults.topK ?? undefined,
          contextWindow: capsExt.contextWindow,
        };
        Object.assign(
          configData,
          applyProviderSpecificAdjustments({
            modelId,
            supportsTools: effectiveSupportsTools,
            supportsReasoning,
          })
        );
        batchConfigs.push(configData);
        return tempId;
      };

      // 创建通用模型配置
      for (let i = 0; i < PRESET_MODELS.length; i++) {
        const presetModel = PRESET_MODELS[i];
        const tempId = createModelConfig(presetModel.model, presetModel.name, i);
        configMapping[presetModel.assignmentKey] = tempId;
      }

      // 创建 OCR 专用模型配置（支持多个 OCR 引擎）
      const ocrConfigIds: string[] = [];
      for (let i = 0; i < PRESET_OCR_MODELS.length; i++) {
        const ocrModel = PRESET_OCR_MODELS[i];
        const tempId = createModelConfig(ocrModel.model, ocrModel.name, PRESET_MODELS.length + i);
        ocrConfigIds.push(tempId);
        // 第一个 OCR 模型作为默认分配
        if (i === 0) {
          configMapping[t('settings:mapping_keys.exam_sheet_ocr_configured')] = tempId;
        }
      }

      // 批量创建所有配置
      let success = false;
      let idMap: { [tempId: string]: string } = {};
      if (onBatchCreateConfigs) {
        const result = await onBatchCreateConfigs(batchConfigs);
        if (result && typeof result === 'object') {
          success = !!result.success;
          idMap = result.idMap || {};
        }
      } else {
        // 回退到单个创建
        for (const config of batchConfigs) {
          const { tempId, ...configData } = config;
          const newId = await onCreateConfig(configData);
          if (newId) {
            idMap[tempId] = newId;
          } else {
            // 若未返回新ID，则保留原临时ID（理论上不会发生）
            idMap[tempId] = tempId;
          }
        }
        success = true;
      }

      if (success) {
        // 调用回调函数自动应用模型分配（过滤掉维度模型的 assignmentKey）
        if (onBatchConfigsCreated) {
          const finalMapping: { [key: string]: string } = {};
          Object.entries(configMapping).forEach(([assignmentKey, tempId]) => {
            // 跳过维度模型的 assignmentKey，它们不参与全局模型分配
            if (!assignmentKey.startsWith('__')) {
              finalMapping[assignmentKey] = idMap[tempId] || tempId;
            }
          });
          onBatchConfigsCreated(finalMapping);
        }

        // 创建嵌入维度并设置为默认（逐项处理，结果对用户可见，不再静默失败）
        const readyDimensions: number[] = [];
        const failedDimensions: number[] = [];
        for (const presetModel of PRESET_MODELS) {
          if (!presetModel.isDimensionModel || presetModel.dimension == null || !presetModel.modality) {
            continue;
          }
          const tempId = configMapping[presetModel.assignmentKey];
          const realConfigId = idMap[tempId] || tempId;
          const { dimension, modality } = presetModel;

          try {
            // 创建维度并绑定模型
            await vfsUnifiedIndexApi.createDimension(dimension, modality, realConfigId, presetModel.name);
          } catch (e: unknown) {
            // 维度可能已存在（重复执行一键分配）；真正的失败会在下面设默认时暴露
            console.warn(`Failed to create embedding dimension ${dimension} (${modality}):`, e);
          }

          try {
            // 设置为默认维度（决定嵌入配置是否真正可用）
            await vfsUnifiedIndexApi.setDefaultEmbeddingDimension(dimension, modality);
            readyDimensions.push(dimension);
          } catch (e: unknown) {
            console.warn(`Failed to set default embedding dimension ${dimension} (${modality}):`, e);
            failedDimensions.push(dimension);
          }
        }
        if (failedDimensions.length > 0) {
          const failedMessage = t('settings:dimension_management.preset_dimension_failed', {
            dimension: failedDimensions.join(', '),
          });
          setDimensionSetupResult({ tone: 'error', message: failedMessage });
          showGlobalNotification('warning', failedMessage);
        } else if (readyDimensions.length > 0) {
          setDimensionSetupResult({
            tone: 'success',
            message: t('settings:dimension_management.preset_dimension_success', {
              dimension: readyDimensions.join(', '),
            }),
          });
        }

        // M6 fix: 合并模式 — 保留用户已有的自定义 OCR 引擎，仅补充预设引擎
        try {
          // 先读取现有引擎列表
          let existingEngines: Array<{ configId: string; model: string; engineType: string; name: string; isFree: boolean; enabled: boolean; priority: number }> = [];
          try {
            existingEngines = await invoke<typeof existingEngines>('get_available_ocr_models');
          } catch { /* 首次使用，列表为空 */ }

          // 合并逻辑：预设引擎排在前面，已有自定义引擎追加在后
          // 匹配规则：model 或 engineType 相同视为同一引擎（处理模型 ID 升级场景，如 4.1V → 4.6V）
          const merged = [
            ...PRESET_OCR_MODELS.map((ocrModel, idx) => {
              const existing = existingEngines.find(
                e => e.model === ocrModel.model || e.engineType === ocrModel.engineType
              );
              const newConfigId = idMap[ocrConfigIds[idx]] || ocrConfigIds[idx];
              if (existing) {
                return {
                  ...existing,
                  configId: newConfigId,
                  model: ocrModel.model,
                  name: ocrModel.name,
                };
              }
              return {
                configId: newConfigId,
                model: ocrModel.model,
                engineType: ocrModel.engineType,
                name: ocrModel.name,
                isFree: ocrModel.isFree,
                enabled: true,
                priority: idx,
              };
            }),
            // 保留用户自定义引擎（非预设的 model 且非预设的 engineType），
            // 但剔除已停服模型（硅基流动已下架 zai-org/GLM-4.6V；本页操作的都是
            // 硅基流动配置，直接按模型名判断即可）
            ...existingEngines.filter(e =>
              !PRESET_OCR_MODELS.some(p => p.model === e.model || p.engineType === e.engineType)
              && !(e.model?.toLowerCase().includes('glm-4.6v') ?? false)
            ),
          ].map((e, i) => ({ ...e, priority: i }));

          await invoke('save_available_ocr_models', { models: merged });
          console.log('已合并保存 OCR 模型配置（保留自定义引擎）:', merged);
        } catch (e: unknown) {
          console.warn('保存 OCR 模型配置失败:', e);
        }

        // 弹出一键分配成功提示
        showGlobalNotification('success', t('common:siliconflow.one_click_success'));
      } else {
        showGlobalNotification('error', t('common:siliconflow.one_click_failed'));
      }
    } catch (err: unknown) {
      showGlobalNotification('error', t('common:siliconflow.one_click_error', { error: getErrorMessage(err) }));
    } finally {
      setLoading(false);
    }
  };

  const showQuickCard = variant === 'full' || variant === 'quick';
  const isInline = variant === 'inline';
  const canRevealApiKey = apiKey.trim().length > 0 || lastSavedApiKeyRef.current.length > 0;
  const canSaveApiKey = apiKey.trim().length > 0 && apiKey.trim() !== lastSavedApiKeyRef.current && !savingApiKey;
  const apiKeyStatusText =
    apiKeyStatus === 'saving'
      ? t('settings:vendor_panel.api_key_saving')
      : apiKeyStatus === 'saved'
        ? t('settings:vendor_panel.api_key_saved')
        : apiKeyStatus === 'error'
          ? t('settings:vendor_panel.api_key_save_failed')
          : apiKeyStatus === 'dirty'
            ? t('settings:vendor_panel.api_key_unsaved')
            : showApiKey && viewingStoredKey
              ? t('settings:vendor_panel.hide_api_key')
              : hasStoredKey && !apiKey.trim()
                ? t('settings:vendor_panel.api_key_securely_stored')
                : t('settings:vendor_panel.api_key_manual_save_hint');
  const apiKeyStatusToneClassName =
    apiKeyStatus === 'error'
      ? 'text-destructive'
      : apiKeyStatus === 'saved'
        ? 'text-success'
        : apiKeyStatus === 'dirty'
          ? 'text-warning'
          : 'text-muted-foreground';

  const quickBody = (
    <div className="space-y-3">
      <ApiKeyField
        value={apiKey}
        onChange={e => handleApiKeyChange(e.target.value)}
        onPaste={e => {
          const raw = e.clipboardData.getData('text');
          const pasted = normalizePastedApiKey(raw);
          setApiKeyPasted(true);
          if (pasted !== raw) {
            e.preventDefault();
            handleApiKeyChange(pasted);
          }
        }}
        onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
            e.preventDefault();
            void handleSaveApiKey();
          }
        }}
        placeholder={
          hasStoredKey && !apiKey.trim()
            ? t('settings:vendor_panel.api_key_configured')
            : t('common:siliconflow.api_key_placeholder_local')
        }
        revealed={showApiKey}
        canReveal={canRevealApiKey}
        onToggle={handleRevealToggle}
        showLabel={t('common:siliconflow.show_api_key')}
        hideLabel={t('common:siliconflow.hide_api_key')}
      />
      <div
        className={['flex items-center gap-2 text-xs transition-colors', apiKeyStatusToneClassName].join(' ')}
        aria-live="polite"
      >
        {apiKeyStatus === 'saving' && <Spinner className="h-3.5 w-3.5 animate-spin" />}
        {apiKeyStatus === 'saved' && <Check className="h-3.5 w-3.5" />}
        {apiKeyStatus === 'error' && <WarningCircle className="h-3.5 w-3.5" />}
        <span>{apiKeyStatus === 'dirty' && apiKeyPasted ? t('settings:vendor_panel.api_key_pasted_ready') : apiKeyStatusText}</span>
      </div>
      <div className="flex items-center justify-between gap-2 pt-2">
        <div className="flex flex-wrap gap-2">
          <DsButton
            variant="primary"
            size="sm"
            className="[@media(pointer:coarse)]:!min-h-11"
            onClick={() => {
              void handleSaveApiKey();
            }}
            disabled={!canSaveApiKey}
            title={t('settings:vendor_panel.save_api_key')}
          >
            {savingApiKey ? <Spinner className="h-3.5 w-3.5 animate-spin" /> : <FloppyDisk className="h-3.5 w-3.5" />}
            {t('settings:vendor_panel.save_api_key')}
          </DsButton>
        </div>
        {/* 简洁风格按钮 - 一键分配 */}
        <DsButton variant="outline" size="sm" onClick={handleOneClickAssign} disabled={loading || !hasConfiguredKey} className="!text-primary [@media(pointer:coarse)]:!min-h-11">
          <Lightning className="h-3.5 w-3.5" />
          {t('common:siliconflow.one_click_assign')}
        </DsButton>
        {/* 简洁风格按钮 - 清除 (右对齐) */}
        <DsButton variant={confirmingClearApiKey ? 'danger' : 'outline'} size="sm" onClick={clearSavedApiKey} disabled={loading || savingApiKey || !hasConfiguredKey} title={t('common:siliconflow.clear_api_key_title')} className={confirmingClearApiKey ? '[@media(pointer:coarse)]:!min-h-11' : '!text-destructive [@media(pointer:coarse)]:!min-h-11'}>
          <Trash className="h-3.5 w-3.5" />
          {confirmingClearApiKey
            ? t('common:siliconflow.clear_confirm_button')
            : t('common:siliconflow.clear_button')}
        </DsButton>
      </div>
      {/* 一键分配的嵌入维度结果反馈（成功/失败均可见） */}
      {dimensionSetupResult && (
        <div
          className={cn(
            'flex items-start gap-2 text-xs ui-drop-in',
            dimensionSetupResult.tone === 'error'
              ? 'text-destructive'
              : 'text-success'
          )}
          aria-live="polite"
        >
          {dimensionSetupResult.tone === 'error'
            ? <WarningCircle className="h-3.5 w-3.5 shrink-0 mt-px" />
            : <Check className="h-3.5 w-3.5 shrink-0 mt-px" />}
          <span className="leading-relaxed">{dimensionSetupResult.message}</span>
        </div>
      )}
    </div>
  );

  if (isInline) {
    return quickBody;
  }

  const quickContainerClass =
    variant === 'full'
      ? 'rounded-2xl bg-muted text-card-foreground'
      : 'mt-4 rounded-2xl bg-muted text-card-foreground';
  const quickHeaderPadding = variant === 'full' ? 'px-5 py-4' : 'px-4 py-3';
  const quickBodyClass =
    variant === 'full'
      ? 'border-t border-[hsl(var(--border))]/60 px-5 py-4 space-y-3'
      : 'border-t border-[hsl(var(--border))]/60 px-4 py-3 space-y-3';

  const quickCard = (
    <div className={quickContainerClass}>
      <div
        className={`flex cursor-pointer select-none items-center justify-between ${quickHeaderPadding}`}
        onClick={() => setIsExpanded(v => !v)}
        role="button"
        tabIndex={0}
      >
        <div className="flex items-center gap-3">
          <SiliconFlowLogo className="h-6" />
          <div>
            <p className="text-sm font-medium">{t('common:siliconflow.section_title')}</p>
            <p className="text-xs text-muted-foreground">{t('common:siliconflow.section_description')}</p>
          </div>
        </div>
        {isExpanded ? <Minus className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
      </div>
      {isExpanded && <div className={quickBodyClass}>{quickBody}</div>}
    </div>
  );

  const modelSelectionPreview = selectedModel && (
    <div className="rounded-md border border-border p-3 text-sm grid gap-2">
      <div className="flex items-center gap-2">
        <SiliconFlowLogo className="h-4 opacity-80" />
        <span className="font-medium">{t('common:siliconflow.model_preview_title')}</span>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="flex items-center gap-2 text-muted-foreground"><Cpu className="h-4 w-4" /> {t('common:siliconflow.model_label')}: {selectedModel}</div>
        <div className="flex items-center gap-2 text-muted-foreground"><LinkSimple className="h-4 w-4" /> {t('common:siliconflow.api_address_label')}: https://api.siliconflow.cn/v1</div>
        <div className="flex items-center gap-2 text-muted-foreground"><Image className="h-4 w-4" /> {t('common:siliconflow.multimodal_label')}: {selectedModelCapabilities.isMultimodal ? t('common:siliconflow.yes') : t('common:siliconflow.no')}</div>
        <div className="flex items-center gap-2 text-muted-foreground"><Brain className="h-4 w-4" /> {t('common:siliconflow.reasoning_model_label')}: {selectedModelCapabilities.isReasoning ? t('common:siliconflow.yes') : t('common:siliconflow.no')}</div>
        <div className="flex items-center gap-2 text-muted-foreground"><GearSix className="h-4 w-4" /> {t('common:siliconflow.embedding_model_label')}: {selectedModelCapabilities.isEmbedding ? t('common:siliconflow.yes') : t('common:siliconflow.no')}</div>
        <div className="flex items-center gap-2 text-muted-foreground"><GearSix className="h-4 w-4" /> {t('common:siliconflow.reranker_model_label')}: {selectedModelCapabilities.isReranker ? t('common:siliconflow.yes') : t('common:siliconflow.no')}</div>
        <div className="flex items-center gap-2 text-muted-foreground"><GearSix className="h-4 w-4" /> {t('common:siliconflow.thinking_params_label')}: {selectedModelCapabilities.supportsReasoning ? t('common:siliconflow.supports') : t('common:siliconflow.not_supports')}</div>
        <div className="flex items-center gap-2 text-muted-foreground"><GearSix className="h-4 w-4" /> {t('common:siliconflow.adapter_label')}: {selectedModelCapabilities.modelAdapter}</div>
        {(() => {
          const defaults = getModelDefaultParameters(selectedModel, { providerScope: 'siliconflow' });
          return (
            <>
              {defaults.maxOutputTokens && (
                <div className="flex items-center gap-2 text-muted-foreground"><GearSix className="h-4 w-4" /> {t('common:siliconflow.default_max_tokens_label')}: {defaults.maxOutputTokens}</div>
              )}
              {defaults.temperature !== undefined && (
                <div className="flex items-center gap-2 text-muted-foreground"><GearSix className="h-4 w-4" /> {t('common:siliconflow.default_temperature_label')}: {defaults.temperature}</div>
              )}
            </>
          );
        })()}
      </div>
    </div>
  );

  const modelControls = (
    <div className={variant === 'models' ? 'rounded-2xl bg-muted p-4 space-y-3' : 'space-y-3'}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <DsButton
            variant="outline"
            className="[@media(pointer:coarse)]:!min-h-11"
            onClick={() => fetchSiliconFlowModels(true)}
            disabled={loading || !hasConfiguredKey}
          >
            {loading ? <Spinner className="h-3.5 w-3.5 animate-spin" /> : <DownloadSimple className="h-3.5 w-3.5" />}
            {loading ? t('common:siliconflow.fetching_models') : t('common:siliconflow.get_model_list')}
          </DsButton>
        </div>
        <p className="inline-flex items-center gap-1.5 text-sm tabular-nums text-muted-foreground">
          <Stack className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('common:siliconflow.models_count', { count: models.length })}</span>
        </p>
      </div>
      <CollapsibleModelSelector
        value={selectedModel}
        onChange={setSelectedModel}
        options={collapsibleOptions}
        placeholder={t('common:siliconflow.select_model_placeholder')}
        searchPlaceholder={t('common:siliconflow.search_placeholder')}
        emptyText={t('common:siliconflow.no_match')}
        title={t('common:siliconflow.select_model')}
        totalCount={models.length}
        isFromCache={isFromCache}
        cacheTimeText={lastFetchTime ? formatLastFetchTime(lastFetchTime) : undefined}
      />
      {modelSelectionPreview}
      <div className="flex items-center justify-between">
        {/* 缓存状态 - 左下角 */}
        {lastFetchTime ? (
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <Clock className="h-3 w-3" />
            <span>
              {isFromCache ? t('common:siliconflow.cached_from') : t('common:siliconflow.updated_at')}: {formatLastFetchTime(lastFetchTime)}
            </span>
            {isFromCache && (
              <Badge variant="outline" className="ml-1 text-xs">
                {t('common:siliconflow.cached')}
              </Badge>
            )}
          </div>
        ) : (
          <div />
        )}
        <DsButton variant="primary" onClick={handleCreateConfig} disabled={!selectedModel || !hasConfiguredKey} className="[@media(pointer:coarse)]:!min-h-11 shrink-0 whitespace-nowrap">
          <Plus className="h-3.5 w-3.5" />
          {t('common:siliconflow.create_api_config')}
        </DsButton>
      </div>
    </div>
  );

  const modelCardDefault = (
    <Card className="w-full !rounded-2xl !border-transparent !bg-muted shadow-none">
      <CardHeader>
        <CardTitle className="text-base">{t('common:siliconflow.select_model')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">{modelControls}</CardContent>
    </Card>
  );

  return (
    <div className="w-full space-y-4">
      {showQuickCard && quickCard}
      {showModelControls && variant !== 'models' && modelCardDefault}
      {showModelControls && variant === 'models' && modelControls}
    </div>
  );
};
