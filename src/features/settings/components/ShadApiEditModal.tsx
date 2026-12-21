import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DsDialog } from '@/components/ui/DsDialog';
import { Input } from '@/components/ui/shad/Input';
import { DsButton } from '@/components/ui/DsButton';
import { Checkbox } from '@/components/ui/shad/Checkbox';
import { AppSelect } from '@/components/ui/app-menu';
import { Switch } from '@/components/ui/shad/Switch';
import { Label } from '@/components/ui/shad/Label';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { Badge } from '@/components/ui/shad/Badge';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/shad/Tabs';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/shad/Card';
import { useModelSettingsSession } from './modelSettingsSession';
import { ApiKeyField } from './ApiKeyField';
import { 
  Info, 
  Robot, 
  Atom, 
  Image as ImageIcon, 
  Database, 
  MagnifyingGlass, 
  Wrench,
  GearSix,
  Lightning,
  CircleNotch,
  Cpu,
  SlidersHorizontal,
  SquaresFour
} from '@phosphor-icons/react';
import type { ApiConfig as BaseApiConfig, ApiProtocol } from '@/types';
import { inferApiCapabilities } from '@/utils/apiCapabilityEngine';
import { getModelDefaultParameters } from '@/utils/modelCapabilities';
import { cn } from '@/lib/utils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { OverlayLayerProvider } from '@/components/shared/OverlayLayer';
import { Z_INDEX } from '@/config/zIndex';
import {
  coerceReasoningLevel,
  isOfficialDeepSeekEndpoint,
  resolveReasoningControl,
} from '@/utils/reasoning';
import {
  getAllowedApiProtocolsForModelAdapter,
  normalizeApiProtocolForModelAdapter,
} from './modelConverters';

// Tauri 2.x API导入（可选）
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import type { ConnectionTestOutcome } from '@/utils/settingsApi';
import { TECHNICAL_INPUT_PROPS } from '@/components/ui/shad/technicalInputProps';

const isTauri = typeof window !== 'undefined' && (window as any).__TAURI_INTERNALS__;
const invoke = isTauri ? tauriInvoke : null;

// 子适配器列表（与后端 ADAPTER_REGISTRY 保持一致）
const SUPPORTED_MODEL_ADAPTERS = [
  'general',    // 通用 OpenAI 兼容
  'google',     // Gemini
  'anthropic',  // Claude
  'deepseek',   // DeepSeek
  'qwen',       // 通义千问
  'zhipu',      // 智谱 GLM
  'doubao',     // 字节豆包
  'moonshot',   // Kimi/Moonshot
  'grok',       // xAI Grok
  'minimax',    // MiniMax
  'mimo',       // Xiaomi MiMo
  'ernie',      // 百度文心（千帆 v2）
  'mistral',    // Mistral
] as const;

const ADAPTER_DEFAULT_BASE_URL: Record<string, string> = {
  general: 'https://api.openai.com/v1',
  google: 'https://generativelanguage.googleapis.com',
  anthropic: 'https://api.anthropic.com',
  deepseek: 'https://api.deepseek.com/v1',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  doubao: 'https://ark.cn-beijing.volces.com/api/v3',
  moonshot: 'https://api.moonshot.cn/v1',
  grok: 'https://api.x.ai/v1',
  minimax: 'https://api.minimax.io/anthropic',
  mimo: 'https://api.xiaomimimo.com/v1',
  ernie: 'https://qianfan.baidubce.com/v2',
  mistral: 'https://api.mistral.ai/v1',
};

export const GENERAL_DEFAULT_MIN_P = 0.05;
export const GENERAL_DEFAULT_TOP_K = 50;

export function clampGeminiThinkingBudget(model: string, budget: number): number {
  const rounded = Math.round(budget);
  const lowerModel = model.toLowerCase();
  if (!lowerModel.includes('gemini-2.5')) {
    return Math.max(-1, Math.min(rounded, 2_147_483_647));
  }
  if (rounded <= -1) return -1;
  return lowerModel.includes('flash')
    ? Math.max(0, Math.min(rounded, 24576))
    : Math.max(128, Math.min(rounded, 32768));
}

const normalizeBaseUrlForCompare = (url: string) => url.trim().replace(/\/+$/u, '');

const normalizeAdapter = (adapter?: string): (typeof SUPPORTED_MODEL_ADAPTERS)[number] => {
  if (!adapter) return 'general';
  const lower = adapter.toLowerCase();
  // 精确匹配
  if (SUPPORTED_MODEL_ADAPTERS.includes(lower as (typeof SUPPORTED_MODEL_ADAPTERS)[number])) {
    return lower as (typeof SUPPORTED_MODEL_ADAPTERS)[number];
  }
  // 兼容旧版 'openai' 映射到 'general'
  if (lower === 'openai') return 'general';
  return 'general';
};

type EditApiConfig = BaseApiConfig & {
  temperature?: number;
  maxOutputTokens?: number;
  maxTokensLimit?: number;
  reasoningEffort?: string;
  thinkingEnabled?: boolean;
  thinkingBudget?: number;
  includeThoughts?: boolean;
  enableThinking?: boolean;
  minP?: number;
  topK?: number;
  repetitionPenalty?: number;
  reasoningSplit?: boolean;
  effort?: string;
  verbosity?: string;
};

// Compare edits against the values shown by the form. Display defaults must
// not turn into overrides when an existing profile is saved.
export function initialModelForm(api: EditApiConfig): EditApiConfig {
  const normalizedAdapter = normalizeAdapter(api.modelAdapter);
  return {
    ...api,
    isReasoning: api.isReasoning ?? false,
    isEmbedding: api.isEmbedding ?? false,
    isReranker: api.isReranker ?? false,
    isImageGeneration: api.isImageGeneration ?? false,
    modelAdapter: normalizedAdapter,
    apiProtocol: api.apiProtocol == null ? undefined : normalizeApiProtocolForModelAdapter(api.apiProtocol, normalizedAdapter, api.providerType, {
      model: api.model,
      baseUrl: api.baseUrl,
      supportsOpenAIResponses: api.supportsOpenAIResponses,
    }),
    temperature: api.temperature ?? 0.7,
    maxOutputTokens: api.maxOutputTokens ?? 8192,
    maxTokensLimit: api.maxTokensLimit,
    supportsTools: api.supportsTools ?? (!api.isEmbedding && !api.isReranker),
    reasoningEffort: api.reasoningEffort ?? undefined,
    thinkingEnabled: api.thinkingEnabled ?? false,
    thinkingBudget: api.thinkingBudget ?? undefined,
    includeThoughts: api.includeThoughts ?? false,
    enableThinking: api.enableThinking ?? api.thinkingEnabled ?? false,
    minP: api.minP ?? (normalizedAdapter === 'general' ? GENERAL_DEFAULT_MIN_P : undefined),
    topK: api.topK ?? (normalizedAdapter === 'general' ? GENERAL_DEFAULT_TOP_K : undefined),
    supportsReasoning: api.supportsReasoning ?? false,
    repetitionPenalty: api.repetitionPenalty ?? undefined,
    reasoningSplit: api.reasoningSplit ?? undefined,
    effort: api.effort ?? undefined,
    verbosity: api.verbosity ?? undefined,
  };
}

export interface ModelEditorDraft {
  formData: EditApiConfig;
  tab: string;
  tempInput: string;
  maxTokensInput: string;
  maxTokensLimitInput: string;
  contextWindowInput: string;
  defaults: { temperature: boolean; output: boolean };
  inferredModel: string | null;
}

type CapabilityKey = 'isMultimodal' | 'isReasoning' | 'isEmbedding' | 'isReranker' | 'isImageGeneration' | 'supportsTools';

// Input already supplies the scaled text-lg token on touch devices.
const modelInputClassName = 'bg-muted/30 border-transparent hover:border-border/50 focus:border-primary/30 focus:bg-muted/20 focus-visible:ring-0 focus-visible:ring-offset-0 transition-colors h-10 [@media(pointer:coarse)]:h-11';

interface ApiEditModalProps {
  api: EditApiConfig;
  onSave: (api: EditApiConfig) => void;
  onCancel: () => void;
  hideConnectionFields?: boolean;
  lockedVendorInfo?: {
    name?: string;
    baseUrl?: string;
    providerType?: string;
    apiProtocol?: ApiProtocol;
  };
  /** 嵌入模式：不使用 Dialog 包裹，直接渲染内容（用于移动端三屏布局） */
  embeddedMode?: boolean;
  /** 移动端右侧面板：取消/标题由统一顶栏承担，隐藏底部「取消」 */
  mobilePanelMode?: boolean;
}

export const ShadApiEditModal: React.FC<ApiEditModalProps> = ({
  api,
  onSave,
  onCancel,
  hideConnectionFields = false,
  lockedVendorInfo,
  embeddedMode = false,
  mobilePanelMode = false,
}) => {
  const { t } = useTranslation(['common', 'settings']);
  const testRequest = useRef({ sequence: 0 });
  const [connectionTest, setConnectionTest] = useState<
    | { state: 'idle' }
    | { state: 'testing' }
    | { state: 'success'; latencyMs: number }
    | { state: 'failed' }
  >({ state: 'idle' });
  const session = useModelSettingsSession();
  const saveStatus = session?.modelSave?.api === api ? session.modelSave.status : undefined;
  const saving = saveStatus === 'saving';
  const saveDisabled = Boolean(session?.vendorBusy);
  const drafts = hideConnectionFields ? session?.editorDrafts : undefined;
  const vendor = hideConnectionFields ? session?.vendors.find(item => item.id === api.vendorId) : undefined;
  const [draft] = useState(() => drafts?.get(api));
  const [tab, setTab] = useState(draft?.tab ?? 'general');
  const localFormRef = useRef<HTMLFormElement>(null);
  const formRef = mobilePanelMode && session ? session.mobileFormRef : localFormRef;
  const [invalidField, setInvalidField] = useState<string | null>(null);
  React.useLayoutEffect(() => {
    if (!invalidField || tab !== 'general') return;
    const input = formRef.current?.elements.namedItem(invalidField);
    if (input instanceof HTMLInputElement) input.focus();
    setInvalidField(null);
  }, [formRef, invalidField, tab]);
  const revealRequiredField = (id: string, message: string) => {
    setTab('general');
    setInvalidField(id);
    showGlobalNotification('warning', message);
  };
  const fieldIds = useMemo(
    () => ({
      name: `api-name-${api.id}`,
      baseUrl: `api-base-url-${api.id}`,
      model: `api-model-${api.id}`,
      apiKey: `api-key-${api.id}`,
      adapter: `api-adapter-${api.id}`,
      protocol: `api-protocol-${api.id}`,
      temperature: `api-temperature-${api.id}`,
      maxTokens: `api-maxTokens-${api.id}`,
      maxTokensLimit: `api-maxTokensLimit-${api.id}`,
      contextWindow: `api-contextWindow-${api.id}`,
      minP: `api-minP-${api.id}`,
      topK: `api-topK-${api.id}`,
      supportsReasoning: `api-supportsReasoning-${api.id}`,
      reasoningEffort: `api-reasoningEffort-${api.id}`,
      verbosity: `api-verbosity-${api.id}`,
      thinkingBudget: `api-thinkingBudget-${api.id}`,
      enableThinking: `api-enableThinking-${api.id}`,
      includeThoughts: `api-includeThoughts-${api.id}`,
      repetitionPenalty: `api-repetitionPenalty-${api.id}`,
      reasoningSplit: `api-reasoningSplit-${api.id}`,
    }),
    [api.id]
  );
  const [showApiKey, setShowApiKey] = useState(false);
  // 旧配置的 0 表示由适配器决定。供应商也可能返回超过手填上限的合法值。
  const minOutput = api.maxOutputTokens === 0 ? 0 : 1;
  const maxOutput = Math.max(128000, api.maxOutputTokens ?? 0);
  const minContext = Math.min(1024, api.contextWindow ?? 1024);
  const maxContext = Math.max(2000000, api.contextWindow ?? 0);
  const maxLimit = Math.max(1000000, api.maxTokensLimit ?? 0);
  const newDraftDefaults = useRef(draft?.defaults ?? {
    temperature: !api.model.trim() && (api.temperature == null || api.temperature === 0.7),
    output: !api.model.trim() && (api.maxOutputTokens == null || api.maxOutputTokens === 8192),
  });
  // 数字输入的本地字符串状态，避免直接写入 NaN 造成受控组件异常
  const [tempInput, setTempInput] = useState<string>(() => draft?.tempInput ?? String(api.temperature ?? 0.7));
  const [maxTokensInput, setMaxTokensInput] = useState<string>(() => draft?.maxTokensInput ?? String(api.maxOutputTokens ?? 8192));
  const [maxTokensLimitInput, setMaxTokensLimitInput] = useState<string>(() =>
    draft?.maxTokensLimitInput ?? (api.maxTokensLimit != null ? String(api.maxTokensLimit) : '')
  );
  const [contextWindowInput, setContextWindowInput] = useState<string>(() =>
    draft?.contextWindowInput ?? (api.contextWindow != null ? String(api.contextWindow) : '')
  );

  const [formData, setFormData] = useState<EditApiConfig>(() => draft?.formData ?? initialModelForm(api));

  // A restored model draft owns its tuning, while connection settings belong
  // to the latest saved account. Replace the entire connection together.
  React.useLayoutEffect(() => {
    if (!vendor) return;
    setFormData(prev => ({
      ...prev,
      vendorName: vendor.name,
      providerType: vendor.providerType,
      authMode: vendor.authMode,
      baseUrl: vendor.baseUrl,
      apiKey: vendor.apiKey ?? '',
      headers: vendor.headers,
      supportsOpenAIResponses: vendor.supportsOpenAIResponses,
      enablePromptCacheKey: vendor.enablePromptCacheKey,
    }));
  }, [vendor]);

  const inferredCaps = useMemo(
    () => inferApiCapabilities({ id: formData.model, name: formData.name, providerScope: formData.providerScope ?? formData.providerType }),
    [formData.model, formData.name, formData.providerScope, formData.providerType]
  );
  const inferredSupportsReasoning =
    inferredCaps.reasoning ||
    inferredCaps.supportsReasoningEffort ||
    inferredCaps.supportsThinkingTokens ||
    inferredCaps.supportsHybridReasoning;
  const usesCodexOAuth = formData.authMode === 'openai_codex_oauth';
  const isDeepSeekAdapter = formData.modelAdapter === 'deepseek';
  const effectiveSupportsReasoning = !!formData.supportsReasoning || inferredSupportsReasoning;
  const supportsDeepSeekReasoningEffort = isDeepSeekAdapter && inferredCaps.supportsReasoningEffort;
  const profileReasoningControl = useMemo(
    () =>
      resolveReasoningControl({
        model: formData.model,
        modelId: formData.model,
        // 设置页表单里用户显式选择的适配器即渠道身份（与后端 get_adapter 同源语义）
        adapterId: formData.modelAdapter,
        providerType: formData.providerType,
        providerScope: formData.providerScope,
        baseUrl: formData.baseUrl,
        supportsReasoning: formData.supportsReasoning,
      }),
    [formData.baseUrl, formData.model, formData.modelAdapter, formData.providerScope, formData.providerType, formData.supportsReasoning]
  );
  // 统一五档：档位只做合法性归一，不做能力裁剪（能力映射由后端在请求前完成）。
  const normalizedProfileReasoningSelection = useMemo(() => {
    const enableThinkingValue = profileReasoningControl.canDisable
      ? formData.enableThinking ?? formData.thinkingEnabled
      : true;
    const level = coerceReasoningLevel(formData.reasoningEffort);
    return {
      enableThinking: !!enableThinkingValue,
      reasoningEffort: enableThinkingValue ? level : undefined,
      thinkingBudget: formData.thinkingBudget,
    };
  }, [
    formData.enableThinking,
    formData.reasoningEffort,
    formData.thinkingBudget,
    formData.thinkingEnabled,
    profileReasoningControl.canDisable,
  ]);
  const profileReasoningSelectValue = profileReasoningControl.options.some(
    option => option.value === formData.reasoningEffort
  )
    ? formData.reasoningEffort
    : normalizedProfileReasoningSelection.reasoningEffort;
  const profileReasoningOptions = profileReasoningControl.options.map(option => ({
    value: option.value,
    label: t(option.labelKey, option.defaultLabel),
  }));
  const profileUsesDiscreteEffort = profileReasoningControl.kind !== 'toggle-only';
  const profileThinkingEnabled =
    !profileReasoningControl.canDisable || !!(formData.enableThinking ?? formData.thinkingEnabled);
  const miniMaxModelMajor = useMemo(() => {
    const match = formData.model.toLowerCase().match(/(?:^|[/_-])minimax-m(\d+)(?:[.\-_/]|$)/);
    return match ? Number(match[1]) : undefined;
  }, [formData.model]);
  const isModernKimiThinkingModel = useMemo(() => {
    const lower = formData.model.toLowerCase();
    const match = lower.match(/(?:^|[/_-])(?:kimi-)?k(\d+)(?:[.-](\d+))?/);
    if (!match) return false;
    const major = Number(match[1]);
    const minor = Number(match[2] ?? 0);
    return major > 2 || (major === 2 && minor >= 5);
  }, [formData.model]);
  const setProfileReasoningDepth = (value: string) => {
    setFormData(prev => {
      if (value === 'unset') {
        return { ...prev, reasoningEffort: undefined, thinkingBudget: undefined };
      }
      if (value === 'none') {
        if (!profileReasoningControl.canDisable) return prev;
        return {
          ...prev,
          enableThinking: false,
          thinkingEnabled: false,
          reasoningEffort: 'none',
          thinkingBudget: undefined,
        };
      }
      return {
        ...prev,
        enableThinking: true,
        thinkingEnabled: true,
        supportsReasoning: true,
        reasoningEffort: value,
        // 统一五档：budget 换算由后端在未开放 effort 的宿主上兜底完成。
        thinkingBudget: undefined,
      };
    });
  };
  const setProfileThinkingEnabled = (enabled: boolean) => {
    if (!enabled && !profileReasoningControl.canDisable) return;
    setFormData(prev => ({
      ...prev,
      enableThinking: enabled,
      thinkingEnabled: enabled,
      reasoningEffort: enabled ? prev.reasoningEffort : undefined,
      thinkingBudget: enabled ? prev.thinkingBudget : undefined,
    }));
  };

  const effectiveBaseUrl = formData.baseUrl || lockedVendorInfo?.baseUrl;
  const inheritedProtocol = normalizeApiProtocolForModelAdapter(
    vendor ? vendor.apiProtocol : lockedVendorInfo?.apiProtocol, formData.modelAdapter, formData.providerType, {
      model: formData.model,
      baseUrl: effectiveBaseUrl,
      supportsOpenAIResponses: formData.supportsOpenAIResponses,
    });
  const effectiveProtocol = formData.apiProtocol ?? inheritedProtocol;
  const protocolOptions = useMemo<Array<{ value: string; label: string; description?: string; disabled?: boolean }>>(() => {
    const adapterProtocols = getAllowedApiProtocolsForModelAdapter(formData.modelAdapter);
    const allowed = new Set(getAllowedApiProtocolsForModelAdapter(formData.modelAdapter, {
      providerType: formData.providerType,
      baseUrl: effectiveBaseUrl,
      supportsOpenAIResponses: formData.supportsOpenAIResponses,
      model: formData.model,
    }));
    const options = adapterProtocols.map(protocol => ({
      value: protocol,
      label: t(`settings:api.modal.protocols.${protocol}.label`, {
        defaultValue:
          protocol === 'openai_responses'
            ? 'OpenAI Responses'
            : protocol === 'google_generate_content'
              ? 'Google GenerateContent'
              : protocol === 'anthropic_messages'
                ? 'Anthropic Messages'
                : 'OpenAI Chat Completions',
      }),
      description:
        protocol === 'openai_responses' && !allowed.has(protocol)
          ? t('settings:api.modal.responses_unavailable', 'OpenAI Responses is not available for this model or provider.')
          : t(`settings:api.modal.protocols.${protocol}.description`, { defaultValue: '' }) || undefined,
      disabled: !allowed.has(protocol),
    }));
    return lockedVendorInfo ? [
      { value: 'inherit', label: t('settings:api.modal.protocol_inherit', {
        protocol: t(`settings:api.modal.protocols.${inheritedProtocol}.label`),
      }) },
      ...options,
    ] : options;
  }, [formData.modelAdapter, formData.providerType, effectiveBaseUrl, formData.supportsOpenAIResponses, formData.model, lockedVendorInfo, inheritedProtocol, t]);

  const inferenceTimeoutRef = useRef<number | null>(null);
  const lastInferredModelRef = useRef<string | null>(draft ? draft.inferredModel : api.model ?? null);
  // Opening a saved profile must respect previously disabled thinking.
  const initialThinkingSetupDone = useRef(Boolean(draft || (drafts && api.model)));

  // A lazy tab can unmount before blur. Keep raw numbers (including cleared
  // fields), manual defaults and capability inference tied to this edit only.
  React.useLayoutEffect(() => {
    drafts?.set(api, {
      formData, tab, tempInput, maxTokensInput, maxTokensLimitInput, contextWindowInput,
      defaults: { ...newDraftDefaults.current }, inferredModel: lastInferredModelRef.current,
    });
  }, [drafts, api, formData, tab, tempInput, maxTokensInput, maxTokensLimitInput, contextWindowInput]);

  // 🔧 2026-01-11 修复：组件初始化时检测 Gemini 推理模型，自动设置 include_thoughts
  // 解决编辑现有配置时 include_thoughts 不自动开启的问题
  useEffect(() => {
    // 只在首次挂载时执行
    if (initialThinkingSetupDone.current) return;
    initialThinkingSetupDone.current = true;

    const model = (formData.model || '').trim().toLowerCase();
    if (!model) return;

    // 检查是否是 Gemini 推理模型且需要自动启用思维链
    const isGemini = formData.modelAdapter === 'google' && model.includes('gemini');
    if (!isGemini) return;

    const caps = inferApiCapabilities({
      id: formData.model,
      name: formData.name,
      providerScope: formData.providerScope ?? formData.providerType,
    });
    const shouldReason = caps.reasoning || caps.supportsReasoningEffort || caps.supportsThinkingTokens || caps.supportsHybridReasoning;
    if (!shouldReason || !caps.supportsThinkingTokens) return;

    // 检查是否已经设置过思维链选项
    const hasThinkingFlags =
      !!formData.includeThoughts ||
      !!formData.thinkingEnabled ||
      !!(formData as any).enableThinking ||
      formData.thinkingBudget != null;

    if (!hasThinkingFlags) {
      console.log('[ShadApiEditModal] Auto-enabling Gemini thinking options for:', model);
      setFormData(prev => ({
        ...prev,
        includeThoughts: true,
        thinkingEnabled: true,
        enableThinking: true,
        thinkingBudget: -1,
        isReasoning: true,
        supportsReasoning: true,
      }));
    }
  }, []); // 仅在组件挂载时执行一次

  useEffect(() => {
    const model = (formData.model || '').trim();
    if (inferenceTimeoutRef.current != null && typeof window !== 'undefined') {
      window.clearTimeout(inferenceTimeoutRef.current);
      inferenceTimeoutRef.current = null;
    }
    if (!model) {
      return;
    }
    if (typeof window === 'undefined') {
      return;
    }
    inferenceTimeoutRef.current = window.setTimeout(() => {
      if (!model) return;
      if (lastInferredModelRef.current === model) return;
      setFormData(prev => {
        const currentModel = (prev.model || '').trim();
        if (!currentModel || currentModel !== model) {
          return prev;
        }
        const caps = inferApiCapabilities({
          id: currentModel,
          name: prev.name,
          providerScope: prev.providerScope ?? prev.providerType,
        });
        const shouldReason =
          caps.reasoning || caps.supportsReasoningEffort || caps.supportsThinkingTokens || caps.supportsHybridReasoning;
        let next: EditApiConfig = {
          ...prev,
          isEmbedding: caps.embedding,
          isReranker: caps.rerank,
          isImageGeneration: caps.imageModel,
          isMultimodal: caps.vision,
          isReasoning: shouldReason,
          supportsReasoning: shouldReason,
          supportsTools: caps.functionCalling && !caps.embedding && !caps.rerank && !caps.imageModel,
          contextWindow: caps.contextWindow,
          // 方案 E：注册表确认的模型最大输出直填最大输出上限（用户未手填时）
          ...(caps.maxOutputTokens
            ? { maxTokensLimit: caps.maxOutputTokens, maxOutputTokens: caps.maxOutputTokens }
            : {}),
        };
        const lowerModel = currentModel.toLowerCase();
        const isGemini = next.modelAdapter === 'google' && lowerModel.includes('gemini');
        const hasThinkingFlags =
          !!next.includeThoughts ||
          !!next.thinkingEnabled ||
          !!(next as any).enableThinking ||
          next.thinkingBudget != null;
        if (isGemini && shouldReason && caps.supportsThinkingTokens && !hasThinkingFlags) {
          next = {
            ...next,
            includeThoughts: true,
            thinkingEnabled: true,
            enableThinking: true,
            thinkingBudget: -1,
          };
        }
        const isDeepSeek = next.modelAdapter === 'deepseek';
        if (isDeepSeek && shouldReason && !hasThinkingFlags) {
          const modelDefaults = getModelDefaultParameters(currentModel, {
            providerScope: prev.providerScope ?? prev.providerType,
          });
          const deepSeekEnableThinkingDefault = true;
          // 统一五档：默认档直接采用模型默认值（合法性归一），
          // 不在此处做家族特定换算——该模型实际支持的档由后端能力表映射。
          const defaultEffort =
            coerceReasoningLevel(modelDefaults.reasoningEffort) ?? 'high';
          next = {
            ...next,
            enableThinking: deepSeekEnableThinkingDefault,
            thinkingEnabled: deepSeekEnableThinkingDefault,
            includeThoughts: modelDefaults.includeThoughts ?? deepSeekEnableThinkingDefault,
            reasoningEffort: defaultEffort,
            thinkingBudget: modelDefaults.thinkingBudget,
          };
        }
        return next;
      });
      lastInferredModelRef.current = model;
    }, 600);
    return () => {
      if (inferenceTimeoutRef.current != null && typeof window !== 'undefined') {
        window.clearTimeout(inferenceTimeoutRef.current);
        inferenceTimeoutRef.current = null;
      }
    };
  }, [formData.model, formData.name, formData.modelAdapter, formData.providerScope, formData.providerType]);

  useEffect(() => {
    setFormData(prev => {
      if (prev.apiProtocol == null) return prev;
      const normalizedProtocol = normalizeApiProtocolForModelAdapter(prev.apiProtocol, prev.modelAdapter, prev.providerType, {
        model: prev.model,
        baseUrl: prev.baseUrl || lockedVendorInfo?.baseUrl,
        supportsOpenAIResponses: prev.supportsOpenAIResponses,
      });
      if (normalizedProtocol === prev.apiProtocol) return prev;
      return { ...prev, apiProtocol: normalizedProtocol };
    });
  }, [formData.modelAdapter, formData.providerType, formData.model, formData.baseUrl, lockedVendorInfo?.baseUrl]);

  useEffect(() => {
    if (formData.modelAdapter !== 'general') return;
    setFormData(prev => {
      if (prev.modelAdapter !== 'general') return prev;
      const nextMinP = prev.minP ?? GENERAL_DEFAULT_MIN_P;
      const nextTopK = prev.topK ?? GENERAL_DEFAULT_TOP_K;
      if (nextMinP === prev.minP && nextTopK === prev.topK) return prev;
      return { ...prev, minP: nextMinP, topK: nextTopK };
    });
  }, [formData.modelAdapter]);

  const isGeminiReasoningWithThoughts = useMemo(() => {
    if (formData.modelAdapter !== 'google') return false;
    const lower = (formData.model || '').toLowerCase();
    if (!lower.includes('gemini')) return false;
    if (!inferredCaps.supportsThinkingTokens && !inferredCaps.supportsReasoningEffort && !inferredCaps.reasoning) {
      return false;
    }
    if (!formData.supportsReasoning && !inferredCaps.reasoning) {
      return false;
    }
    if (!formData.includeThoughts && !formData.thinkingEnabled && !(formData as any).enableThinking) {
      return false;
    }
    return true;
  }, [
    formData.modelAdapter,
    formData.model,
    formData.supportsReasoning,
    formData.includeThoughts,
    formData.thinkingEnabled,
    (formData as any).enableThinking,
    inferredCaps.supportsThinkingTokens,
    inferredCaps.supportsReasoningEffort,
    inferredCaps.reasoning,
  ]);

  // 互斥：DeepSeek-V3.1 工具与思维模式互斥
  const isDeepseekV31 = useMemo(() => {
    const lower = (formData.model || '').toLowerCase();
    return lower === 'deepseek-ai/deepseek-v3.1' || lower === 'pro/deepseek-ai/deepseek-v3.1';
  }, [formData.model]);

  const fallbackAdapterOptions = useMemo(
    () => [
      {
        value: 'general',
        label: t('common:api_config_modal.adapter_general'),
        description: t('common:api_config_modal.adapter_general_desc'),
      },
      {
        value: 'google',
        label: t('common:api_config_modal.adapter_google'),
        description: t('common:api_config_modal.adapter_google_desc'),
      },
      {
        value: 'anthropic',
        label: t('common:api_config_modal.adapter_anthropic'),
        description: t('common:api_config_modal.adapter_anthropic_desc'),
      },
      {
        value: 'deepseek',
        label: t('common:api_config_modal.adapter_deepseek'),
        description: t('common:api_config_modal.adapter_deepseek_desc'),
      },
      {
        value: 'qwen',
        label: t('common:api_config_modal.adapter_qwen'),
        description: t('common:api_config_modal.adapter_qwen_desc'),
      },
      {
        value: 'zhipu',
        label: t('common:api_config_modal.adapter_zhipu'),
        description: t('common:api_config_modal.adapter_zhipu_desc'),
      },
      {
        value: 'doubao',
        label: t('common:api_config_modal.adapter_doubao'),
        description: t('common:api_config_modal.adapter_doubao_desc'),
      },
      {
        value: 'moonshot',
        label: t('common:api_config_modal.adapter_moonshot'),
        description: t('common:api_config_modal.adapter_moonshot_desc'),
      },
      {
        value: 'grok',
        label: t('common:api_config_modal.adapter_grok'),
        description: t('common:api_config_modal.adapter_grok_desc'),
      },
      {
        value: 'minimax',
        label: t('common:api_config_modal.adapter_minimax'),
        description: t('common:api_config_modal.adapter_minimax_desc'),
      },
      {
        value: 'mimo',
        label: t('common:api_config_modal.adapter_mimo', 'Xiaomi MiMo'),
        description: t('common:api_config_modal.adapter_mimo_desc', 'MiMo series, supports thinking.type and reasoning_content'),
      },
      {
        value: 'ernie',
        label: t('common:api_config_modal.adapter_ernie', 'Baidu ERNIE'),
        description: t('common:api_config_modal.adapter_ernie_desc', 'ERNIE 5.x / X1.1 via Qianfan v2, reasoning_content compatible'),
      },
      {
        value: 'mistral',
        label: t('common:api_config_modal.adapter_mistral', 'Mistral'),
        description: t('common:api_config_modal.adapter_mistral_desc', 'Mistral Large/Medium/Small, reasoning_effort support'),
      },
    ],
    [t]
  );

  const [modelAdapterOptions, setModelAdapterOptions] = useState<
    Array<{ value: string; label: string; description?: string }>
  >(fallbackAdapterOptions);

  useEffect(() => {
    setModelAdapterOptions(fallbackAdapterOptions);
  }, [fallbackAdapterOptions]);

  useEffect(() => {
    (async () => {
      try {
        if (!invoke) return;
        const result: any = await invoke('get_model_adapter_options');
        if (Array.isArray(result)) {
          const allowed = new Set(SUPPORTED_MODEL_ADAPTERS);
          const mapped = result
            .map((item: any) => ({ value: item?.value, label: item?.label, description: item?.description }))
            .filter((x: any) => x && x.value && x.label)
            .filter((x: any) => allowed.has(x.value));
          if (mapped.length > 0) setModelAdapterOptions(mapped);
        }
      } catch (e: unknown) {
        // 静默失败，使用回退列表
        console.warn('加载模型适配器选项失败，使用回退列表:', e);
      }
    })();
  }, [t]);

  useEffect(() => {
    const recommended: Record<string, { temperature: number; maxOutputTokens: number }> = {
      general: { temperature: 0.7, maxOutputTokens: 8192 },
      google: { temperature: 0.7, maxOutputTokens: 8192 },
      anthropic: { temperature: 0.7, maxOutputTokens: 4096 },
      deepseek: { temperature: 0.6, maxOutputTokens: 32768 },
      mimo: { temperature: 1.0, maxOutputTokens: 32768 },
    };
    // 只有未编辑的新建草稿跟随适配器推荐值。原有配置中 0.7、8192 也可能是用户的选择。
    const defaults = recommended[formData.modelAdapter] ?? recommended.general;
    const { temperature, output } = newDraftDefaults.current;
    if (!temperature && !output) return;
    setFormData(prev => ({
      ...prev,
      ...(temperature && { temperature: defaults.temperature }),
      ...(output && { maxOutputTokens: defaults.maxOutputTokens }),
    }));
    if (temperature) setTempInput(String(defaults.temperature));
    if (output) setMaxTokensInput(String(defaults.maxOutputTokens));
  }, [formData.modelAdapter]);

  const capabilityOptions = useMemo<
    Array<{ key: CapabilityKey; title: string; description: string; icon: React.ReactNode; highlight?: boolean }>
  >(
    () => [
      {
        key: 'isMultimodal',
        title: t('settings:api.modal.capabilities.multimodal.title'),
        description: t('settings:api.modal.capabilities.multimodal.description'),
        icon: <ImageIcon className="h-5 w-5" />,
      },
      {
        key: 'isReasoning',
        title: t('settings:api.modal.capabilities.reasoning.title'),
        description: t('settings:api.modal.capabilities.reasoning.description'),
        icon: <Atom className="h-5 w-5" />,
      },
      {
        key: 'isEmbedding',
        title: t('settings:api.modal.capabilities.embedding.title'),
        description: t('settings:api.modal.capabilities.embedding.description'),
        icon: <Database className="h-5 w-5" />,
      },
      {
        key: 'isReranker',
        title: t('settings:api.modal.capabilities.reranker.title'),
        description: t('settings:api.modal.capabilities.reranker.description'),
        icon: <MagnifyingGlass className="h-5 w-5" />,
      },
      {
        key: 'isImageGeneration',
        title: t('settings:api.modal.capabilities.image_generation.title', 'Image generation'),
        description: t('settings:api.modal.capabilities.image_generation.description', 'Can generate images through an OpenAI-compatible Image API.'),
        icon: <ImageIcon className="h-5 w-5" />,
      },
      {
        key: 'supportsTools',
        title: t('settings:api.modal.capabilities.tools.title'),
        description: t('settings:api.modal.capabilities.tools.description'),
        icon: <Wrench className="h-5 w-5" />,
        highlight: true,
      },
    ],
    [t]
  );

  const handleSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (saveDisabled) return;
    if (!formData.name.trim()) {
      revealRequiredField(fieldIds.name, t('common:forms.placeholders.enter_name'));
      return;
    }
    if (!hideConnectionFields && !formData.baseUrl.trim()) {
      revealRequiredField(fieldIds.baseUrl, t('common:forms.placeholders.enter_url'));
      return;
    }
    if (!formData.model.trim()) {
      revealRequiredField(fieldIds.model, t('common:model_name_required'));
      return;
    }
    // 提交前先同步解析 4 个数字输入框的本地草稿（防止按 Enter 或点移动顶栏保存未先 blur 导致保存旧值）
    const parsedTemp = (() => {
      const raw = tempInput.trim();
      if (!raw) return formData.temperature;
      const num = Number(raw);
      return Number.isFinite(num) ? Math.max(0, Math.min(2, num)) : formData.temperature;
    })();
    const parsedMaxOutput = (() => {
      const raw = maxTokensInput.trim();
      if (!raw) return formData.maxOutputTokens;
      const num = Number(raw);
      return Number.isFinite(num) ? Math.max(minOutput, Math.min(maxOutput, Math.round(num))) : formData.maxOutputTokens;
    })();
    const parsedMaxTokensLimit = (() => {
      const raw = maxTokensLimitInput.trim();
      if (!raw) return undefined;
      const num = Number(raw);
      return Number.isFinite(num) && num > 0 ? Math.max(1, Math.min(maxLimit, Math.round(num))) : undefined;
    })();
    const parsedContextWindow = (() => {
      const raw = contextWindowInput.trim();
      if (!raw) return undefined;
      const num = Number(raw);
      if (!Number.isFinite(num) || num < 0 || (num === 0 && minContext !== 0)) return undefined;
      return Math.max(minContext, Math.min(maxContext, Math.round(num)));
    })();

    const sanitized: EditApiConfig = {
      ...formData,
      temperature:
        typeof parsedTemp === 'number' && Number.isFinite(parsedTemp)
          ? parsedTemp
          : undefined,
      maxOutputTokens:
        typeof parsedMaxOutput === 'number' && Number.isFinite(parsedMaxOutput)
          ? Math.round(parsedMaxOutput)
          : undefined,
      maxTokensLimit:
        typeof parsedMaxTokensLimit === 'number' && Number.isFinite(parsedMaxTokensLimit)
          ? Math.round(parsedMaxTokensLimit)
          : undefined,
      contextWindow:
        typeof parsedContextWindow === 'number' && Number.isFinite(parsedContextWindow)
          ? Math.round(parsedContextWindow)
          : undefined,
      thinkingBudget:
        typeof formData.thinkingBudget === 'number' && Number.isFinite(formData.thinkingBudget)
          ? (() => {
              const rounded = Math.round(formData.thinkingBudget);
              if (formData.modelAdapter === 'google') {
                return clampGeminiThinkingBudget(formData.model, rounded);
              }
              return Math.max(0, Math.min(rounded, 2_147_483_647));
            })()
          : undefined,
      enableThinking: formData.enableThinking ?? false,
      minP:
        typeof formData.minP === 'number' && Number.isFinite(formData.minP)
          ? Math.max(0, Math.min(formData.minP, 1))
          : undefined,
      topK:
        typeof formData.topK === 'number' && Number.isFinite(formData.topK)
          ? Math.max(0, Math.min(Math.round(formData.topK), 10000))
          : undefined,
      supportsReasoning: formData.supportsReasoning ?? false,
      reasoningEffort: formData.reasoningEffort?.trim() || undefined,
      repetitionPenalty:
        typeof formData.repetitionPenalty === 'number' && Number.isFinite(formData.repetitionPenalty)
          ? Math.max(0, formData.repetitionPenalty)
          : undefined,
      reasoningSplit: formData.reasoningSplit,
      effort: formData.effort,
      verbosity: formData.verbosity,
    };
    // Sanitizing untouched reasoning options would discard values from older
    // adapters on unrelated edits, including a simple rename.
    if (drafts && api.model) {
      const initial = initialModelForm(api);
      const reasoning = ['model', 'modelAdapter', 'isReasoning', 'supportsReasoning',
        'enableThinking', 'thinkingEnabled', 'thinkingBudget', 'includeThoughts', 'reasoningEffort'] as const;
      if (reasoning.every(key => formData[key] === initial[key])) {
        onSave({ ...sanitized, thinkingBudget: initial.thinkingBudget, reasoningEffort: initial.reasoningEffort });
        return;
      }
    }
    const hasThinkingDefaults =
      !!sanitized.includeThoughts ||
      !!sanitized.enableThinking ||
      sanitized.thinkingBudget !== undefined;
    if (sanitized.modelAdapter === 'deepseek') {
      if (inferredSupportsReasoning) {
        sanitized.supportsReasoning = true;
        sanitized.isReasoning = true;
      }
      // 统一五档：只做合法性归一（未知档位丢弃），不做家族特定换算。
      // DeepSeek 的档位差异（官方 none/low/high/max vs 托管 budget 方言）
      // 由后端按端点与能力表在请求前映射。
      const level = coerceReasoningLevel(sanitized.reasoningEffort);
      sanitized.reasoningEffort = level;
      sanitized.thinkingBudget = undefined;
    } else {
      if (hasThinkingDefaults) {
        // Non-DeepSeek adapters historically use this flag as the guard for provider thinking fields.
        sanitized.supportsReasoning = true;
      }
      if (profileUsesDiscreteEffort && (inferredSupportsReasoning || sanitized.supportsReasoning)) {
        sanitized.supportsReasoning = true;
        sanitized.isReasoning = sanitized.isReasoning || inferredSupportsReasoning;
        // Doubao 面板承载 'enabled' | 'disabled' | 'auto' 思考模式，保留原值；其余厂商归一至统一五档。
        const isDoubaoThinkingMode =
          sanitized.modelAdapter === 'doubao' &&
          (sanitized.reasoningEffort === 'enabled' ||
            sanitized.reasoningEffort === 'disabled' ||
            sanitized.reasoningEffort === 'auto');
        if (!isDoubaoThinkingMode) {
          // 统一五档只承载 low..max；关闭状态由 enableThinking 表达。
          const level = coerceReasoningLevel(sanitized.reasoningEffort);
          if (sanitized.enableThinking || !profileReasoningControl.canDisable) {
            sanitized.reasoningEffort = level;
          } else {
            sanitized.reasoningEffort = undefined;
          }
        }
      }
    }
    if (!profileReasoningControl.canDisable && (inferredSupportsReasoning || sanitized.supportsReasoning)) {
      sanitized.supportsReasoning = true;
      sanitized.isReasoning = sanitized.isReasoning || inferredSupportsReasoning;
      sanitized.enableThinking = true;
      sanitized.thinkingEnabled = true;
    }
    if (sanitized.modelAdapter === 'mimo') {
      sanitized.reasoningEffort = undefined;
      sanitized.thinkingBudget = undefined;
    }
    if (!sanitized.supportsReasoning) {
      sanitized.enableThinking = false;
      sanitized.includeThoughts = false;
      sanitized.thinkingBudget = undefined;
    }
    if (sanitized.supportsReasoning && sanitized.modelAdapter === 'anthropic') {
      if (sanitized.thinkingBudget && sanitized.thinkingBudget > 0 && sanitized.thinkingBudget < 1024) {
        sanitized.thinkingBudget = 1024;
      }
    }
    // 对于 Google 适配器，允许 includeThoughts 独立存在（仅当用户明确关闭 supportsReasoning 时才清理）
    if (sanitized.modelAdapter !== 'google') {
      if (!sanitized.enableThinking) {
        sanitized.includeThoughts = false;
      }
    }
    onSave(sanitized);
  };

  // A result describes a specific target. Invalidate it on target changes
  // and ignore replies that arrive after the editor has been dismissed.
  React.useLayoutEffect(() => {
    const request = testRequest.current;
    setConnectionTest(current => current.state === 'idle' ? current : { state: 'idle' });
    return () => { request.sequence++; };
  }, [vendor, formData.model, formData.modelAdapter, formData.apiKey, effectiveBaseUrl, effectiveProtocol]);

  // 测试连接：用当前表单数据实测（保存前即可验证，借鉴 Cherry 供应商连接检查）
  const handleTestConnection = async () => {
    if (!invoke) {
      showGlobalNotification('info', t('settings:api.modal.test_connection_unavailable'));
      return;
    }
    if (!formData.model.trim()) {
      revealRequiredField(fieldIds.model, t('common:model_name_required'));
      return;
    }
    const sequence = ++testRequest.current.sequence;
    // The inline editor remains mounted (and inert) during its exit transition.
    const isCurrent = () => sequence === testRequest.current.sequence && !formRef.current?.closest('[inert]');
    setConnectionTest({ state: 'testing' });
    const startedAt = performance.now();
    try {
      // 键名以 contracts/ipc test_api_connection 为准（Rust 参数 supports_openai_responses → supportsOpenaiResponses）。
      const outcome = await invoke<ConnectionTestOutcome>('test_api_connection', {
        apiKey: formData.apiKey,
        apiBase: formData.baseUrl,
        apiProtocol: effectiveProtocol,
        supportsOpenaiResponses: formData.supportsOpenAIResponses,
        providerType: formData.providerType,
        providerScope: formData.providerScope,
        authMode: formData.authMode,
        modelAdapter: formData.modelAdapter,
        model: formData.model,
        vendorId: formData.vendorId,
        headers: formData.headers,
        // 能力字段透传：后端据此构造与生产一致的探测请求（推理方言/思考开关/模型类型）
        isEmbedding: formData.isEmbedding,
        isReranker: formData.isReranker,
        isImageGeneration: formData.isImageGeneration,
        isReasoning: formData.isReasoning,
        supportsReasoning: formData.supportsReasoning,
        enableThinking: formData.enableThinking,
        thinkingBudget: formData.thinkingBudget,
        includeThoughts: formData.includeThoughts,
        reasoningEffort: formData.reasoningEffort,
        maxOutputTokens: formData.maxOutputTokens,
        maxTokensLimit: formData.maxTokensLimit,
        geminiApiVersion: formData.geminiApiVersion,
      });
      if (!isCurrent()) return;
      const latencyMs = outcome?.latencyMs ?? Math.round(performance.now() - startedAt);
      if (outcome?.ok) {
        setConnectionTest({ state: 'success', latencyMs });
        showGlobalNotification(
          'success',
          t('settings:api.modal.test_connection_success', { latency: latencyMs}),
          outcome.warning
        );
      } else {
        setConnectionTest({ state: 'failed' });
        showGlobalNotification(
          'error',
          t('settings:api.modal.test_connection_failed'),
          outcome?.message
        );
      }
    } catch {
      if (!isCurrent()) return;
      setConnectionTest({ state: 'failed' });
      showGlobalNotification('error', t('settings:api.modal.test_connection_failed'));
    }
  };

  // 在用户交互过程中保证互斥：
  useEffect(() => {
    if (isDeepseekV31) {
      // 若工具开启，则关闭思维链
      if (formData.supportsTools && (formData.enableThinking || formData.includeThoughts || formData.thinkingBudget != null)) {
        setFormData(prev => ({ ...prev, enableThinking: false, includeThoughts: false, thinkingBudget: undefined }));
      }
    }
  }, [isDeepseekV31, formData.supportsTools]);

  // 嵌入模式的内容渲染
  const editorLabel = api.model.trim()
    ? t('settings:api.edit_model_title', { name: api.name || api.model })
    : t('settings:vendor_panel.add_model_button');
  const formContent = (
    <form
      ref={formRef}
      aria-label={embeddedMode ? editorLabel : undefined}
      aria-busy={saving}
      onSubmit={handleSubmit}
      className={cn(
      "flex flex-col flex-1 min-h-0 overflow-hidden",
      embeddedMode && "h-full"
    )}>

          {/* Tabs & Content - Flex Body */}
          <fieldset disabled={saving} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <Tabs value={tab} onValueChange={setTab} className="flex-1 flex flex-col min-h-0">
            {/* 移动端两侧边距对齐详情页 16px 约定（原 px-2 仅 8px 过窄） */}
            <div className="flex-none px-4 border-b border-border/40">
              <TabsList className="w-full justify-between sm:justify-start h-auto overflow-x-auto p-0 bg-transparent gap-0 sm:gap-4">
                <TabsTrigger 
                  value="general" 
                  variant="bare"
                  className="flex-1 sm:flex-none data-[state=active]:border-b-primary data-[state=active]:text-primary border-b-2 border-b-transparent rounded-none px-1 sm:px-0.5 py-2 transition-colors font-medium text-muted-foreground text-xs sm:text-sm hover:text-foreground/80"
                >
                  {t('settings:api.modal.basic_info')}
                </TabsTrigger>
                <TabsTrigger 
                  value="capabilities" 
                  variant="bare"
                  className="flex-1 sm:flex-none data-[state=active]:border-b-primary data-[state=active]:text-primary border-b-2 border-b-transparent rounded-none px-1 sm:px-0.5 py-2 transition-colors font-medium text-muted-foreground text-xs sm:text-sm hover:text-foreground/80"
                >
                  {t('settings:api.modal.capabilities.title')}
                </TabsTrigger>
                <TabsTrigger 
                  value="params" 
                  variant="bare"
                  className="flex-1 sm:flex-none data-[state=active]:border-b-primary data-[state=active]:text-primary border-b-2 border-b-transparent rounded-none px-1 sm:px-0.5 py-2 transition-colors font-medium text-muted-foreground text-xs sm:text-sm hover:text-foreground/80"
                >
                  {t('settings:api.modal.advanced_settings')}
                </TabsTrigger>
                <TabsTrigger 
                  value="reasoning" 
                  variant="bare"
                  className="flex-1 sm:flex-none data-[state=active]:border-b-primary data-[state=active]:text-primary border-b-2 border-b-transparent rounded-none px-1 sm:px-0.5 py-2 transition-colors font-medium text-muted-foreground text-xs sm:text-sm hover:text-foreground/80"
                >
                  {t('settings:api.modal.reasoning.title')}
                </TabsTrigger>
              </TabsList>
            </div>

            <CustomScrollArea className="flex-1 min-h-0" viewportClassName="pr-1">
              {/* 移动端两侧边距对齐详情页 16px 约定（原 p-2 仅 8px 过窄） */}
              {/* The iOS input size floor uses the parent em. Match Input's coarse-pointer token. */}
              <div className="p-4 [@media(pointer:coarse)]:text-lg">
                {/* General Tab */}
                <TabsContent value="general" className="mt-0 space-y-3 focus-visible:outline-none">
                  <div className="grid gap-3">
                    <div className="space-y-2">
                      <Label htmlFor={fieldIds.name} className="text-xs font-medium text-muted-foreground/80 ml-1">
                        {t('common:api_config_modal.config_name')}
                      </Label>
                      <Input
                        id={fieldIds.name}
                        value={formData.name}
                        onChange={e => setFormData(prev => ({ ...prev, name: (e.target as HTMLInputElement).value }))}
                        placeholder={t('common:api_config_modal.config_name_placeholder')}
                        className={modelInputClassName}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor={fieldIds.model} className="text-xs font-medium text-muted-foreground/80 ml-1">
                        {t('common:api_config_modal.model_name')}
                      </Label>
                      <Input
                        {...TECHNICAL_INPUT_PROPS}
                        id={fieldIds.model}
                        value={formData.model}
                        onChange={e => setFormData(prev => ({ ...prev, model: (e.target as HTMLInputElement).value }))}
                        placeholder={t('common:api_config_modal.model_name_placeholder')}
                        className={modelInputClassName}
                      />
                      <p className="text-2xs text-muted-foreground/60 flex items-center gap-1 ml-1">
                        {t('settings:api.modal.model_name_hint')}
                      </p>
                    </div>
                    
                    <div className="space-y-2">
                      <div id={fieldIds.adapter} className="text-xs font-medium text-muted-foreground/80 ml-1">
                        {t('settings:api.modal.adapter.field_label')}
                      </div>
                      {/* 模型适配器 - 展开式列表 */}
                      <div role="group" aria-labelledby={fieldIds.adapter} className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        {modelAdapterOptions.map(option => {
                          const isSelected = formData.modelAdapter === option.value;
                          return (
                            <DsButton
                              key={option.value}
                              aria-pressed={isSelected}
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setFormData(prev => {
                                  const nextDefault = ADAPTER_DEFAULT_BASE_URL[option.value] ?? prev.baseUrl;
                                  const prevDefault = ADAPTER_DEFAULT_BASE_URL[prev.modelAdapter];
                                  const prevNormalized = normalizeBaseUrlForCompare(prev.baseUrl);
                                  const prevDefaultNormalized = prevDefault ? normalizeBaseUrlForCompare(prevDefault) : '';
                                  const shouldReplaceBase = prevNormalized.length === 0 || (prevDefaultNormalized !== '' && prevNormalized === prevDefaultNormalized);
                                  const next: EditApiConfig = {
                                    ...prev,
                                    modelAdapter: option.value,
                                    apiProtocol: prev.apiProtocol == null ? undefined : normalizeApiProtocolForModelAdapter(prev.apiProtocol, option.value, prev.providerType, {
                                      model: prev.model,
                                      baseUrl: prev.baseUrl || lockedVendorInfo?.baseUrl,
                                      supportsOpenAIResponses: prev.supportsOpenAIResponses,
                                    }),
                                  };
                                  if (shouldReplaceBase) {
                                    next.baseUrl = nextDefault ?? prev.baseUrl;
                                  }
                                  return next;
                                });
                              }}
                              className={cn(
                                '!h-auto min-w-0 !whitespace-normal [overflow-wrap:anywhere] flex-col items-center justify-center gap-1 !p-3 !rounded-lg border text-center',
                                isSelected
                                  ? 'border-primary bg-primary/10 text-foreground'
                                  : 'border-border/40 bg-muted/20 text-muted-foreground hover:border-border hover:bg-[var(--interactive-hover)] hover:text-foreground'
                              )}
                            >
                              <span className={cn('text-xs leading-tight', isSelected && 'font-medium')}>{option.label}</span>
                            </DsButton>
                          );
                        })}
                      </div>
                      {/* 当前选中适配器的描述 */}
                      {modelAdapterOptions.find(o => o.value === formData.modelAdapter)?.description && (
                        <p className="text-xs text-muted-foreground/70 text-center mt-1">
                          {modelAdapterOptions.find(o => o.value === formData.modelAdapter)?.description}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="pt-1">
                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="space-y-2 md:col-span-2">
                        <Label htmlFor={fieldIds.protocol} className="text-xs font-medium text-muted-foreground/80 ml-1">
                          {t('settings:api.modal.protocol_label')}
                        </Label>
                        <AppSelect
                          id={fieldIds.protocol}
                          ariaLabel={t('settings:api.modal.protocol_label')}
                          value={formData.apiProtocol ?? (lockedVendorInfo ? 'inherit' : effectiveProtocol)}
                          onValueChange={value =>
                            setFormData(prev => ({
                              ...prev,
                              apiProtocol: value === 'inherit' ? undefined : normalizeApiProtocolForModelAdapter(value as ApiProtocol, prev.modelAdapter, prev.providerType, {
                                model: prev.model,
                                baseUrl: prev.baseUrl || lockedVendorInfo?.baseUrl,
                                supportsOpenAIResponses: prev.supportsOpenAIResponses,
                              }),
                            }))
                          }
                          options={protocolOptions}
                          variant="outline"
                          className="font-mono text-sm bg-muted/30 border-transparent hover:border-border/50 transition-colors !h-auto min-h-10 w-full py-2 text-left [&_span]:!whitespace-normal [&_span]:[overflow-wrap:anywhere]"
                        />
                        <p className="text-2xs text-muted-foreground/70 ml-1">
                          {t('settings:api.modal.protocol_hint')}
                        </p>
                      </div>
                    </div>
                  </div>

                  {!hideConnectionFields && (
                    <div className="pt-1">
                      <div className="flex items-center gap-2 mb-2">
                        <div className="h-px flex-1 bg-border/40"></div>
                        <span className="text-xs font-medium text-muted-foreground/50 uppercase tracking-wider">{t('settings:api.modal.connection_info')}</span>
                        <div className="h-px flex-1 bg-border/40"></div>
                      </div>
                      
                      <div className="grid gap-3 md:grid-cols-2">
                        <div className="space-y-2 md:col-span-2">
                          <Label htmlFor={fieldIds.baseUrl} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                            {t('common:api_config_modal.base_url')}
                          </Label>
                          <Input
                            {...TECHNICAL_INPUT_PROPS}
                            id={fieldIds.baseUrl}
                            type="url"
                            value={formData.baseUrl}
                            onChange={e => setFormData(prev => ({ ...prev, baseUrl: (e.target as HTMLInputElement).value }))}
                            placeholder={ADAPTER_DEFAULT_BASE_URL[formData.modelAdapter] ?? t('common:api_config_modal.base_url_placeholder')}
                            className={cn('font-mono', modelInputClassName)}
                          />
                        </div>
                        <div className="space-y-2 md:col-span-2">
                          <Label htmlFor={fieldIds.apiKey} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                            {t('common:api_config_modal.api_key')}
                          </Label>
                          <ApiKeyField
                            id={fieldIds.apiKey}
                            value={formData.apiKey}
                            onChange={e => setFormData(prev => ({ ...prev, apiKey: (e.target as HTMLInputElement).value }))}
                            placeholder={t('common:api_config_modal.api_key_placeholder')}
                            className="[@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!min-h-11"
                            inputClassName="font-mono [@media(pointer:coarse)]:text-lg"
                            revealed={showApiKey}
                            canReveal={formData.apiKey.trim().length > 0}
                            onToggle={() => setShowApiKey(!showApiKey)}
                            showLabel={t('common:securePassword.showPassword')}
                            hideLabel={t('common:securePassword.hidePassword')}
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </TabsContent>

                {/* Capabilities Tab */}
                <TabsContent value="capabilities" className="mt-0 focus-visible:outline-none">
                  <div className="grid gap-2">
                    {capabilityOptions.map(option => {
                      const checked = !!(formData as any)[option.key];
                      return (
                        <DsButton
                          type="button"
                          variant="ghost"
                          key={option.key}
                          aria-label={option.title}
                          aria-pressed={checked}
                          onClick={() => {
                            const nextChecked = !checked;
                            setFormData(prev => {
                              const updated: EditApiConfig = { ...prev, [option.key]: nextChecked } as EditApiConfig;
                              if (option.key === 'isReasoning') {
                                if (nextChecked) {
                                  updated.supportsReasoning = true;
                                } else {
                                  updated.supportsReasoning = false;
                                  updated.enableThinking = false;
                                  updated.includeThoughts = false;
                                  updated.thinkingBudget = undefined;
                                }
                              }
                              if (option.key === 'isImageGeneration' && nextChecked) {
                                updated.supportsTools = false;
                                updated.isEmbedding = false;
                                updated.isReranker = false;
                              }
                              return updated;
                            });
                          }}
                          className={cn(
                            'relative flex !h-auto w-full min-w-0 cursor-pointer items-center justify-start gap-3 !whitespace-normal text-left rounded-lg border px-3 py-2.5 transition-colors duration-200 select-none group',
                            checked
                              ? 'border-primary/50 bg-primary/5'
                              : 'border-border/40 bg-card hover:border-primary/20 hover:bg-[var(--interactive-hover)]'
                          )}
                        >
                          <span className={cn("p-2 rounded-md shrink-0 transition-colors duration-200", checked ? "bg-primary text-primary-foreground" : "bg-muted/50 text-muted-foreground group-hover:text-foreground")}>
                            {option.icon}
                          </span>
                          <span className="flex-1 min-w-0">
                            <span className="font-medium text-sm flex flex-wrap items-center gap-2 [overflow-wrap:anywhere]">
                              {option.title}
                              {option.highlight && (
                                <Badge variant="secondary" className="text-2xs h-4 px-1.5 font-normal bg-primary/10 text-primary border-none">
                                  {t('settings:api.modal.capabilities.recommended')}
                                </Badge>
                              )}
                            </span>
                            <span className="mt-0.5 block text-xs font-normal leading-snug text-muted-foreground">
                              {option.description}
                            </span>
                          </span>
                          <span className={cn("w-4 h-4 rounded-full border transition-colors flex items-center justify-center shrink-0", checked ? "bg-primary border-primary" : "border-muted-foreground/30")}>
                            {checked && <span className="w-1.5 h-1.5 bg-background rounded-full" />}
                          </span>
                        </DsButton>
                      );
                    })}
                  </div>
                </TabsContent>

                {/* Params Tab */}
                <TabsContent value="params" className="mt-0 focus-visible:outline-none">
                  <div className="grid gap-3 md:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor={fieldIds.temperature} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                        {t('settings:api.modal.fields.temperature')}
                      </Label>
                      <Input
                        id={fieldIds.temperature}
                        type="number"
                        value={tempInput}
                        onChange={e => {
                          newDraftDefaults.current.temperature = false;
                          setTempInput(e.currentTarget.value);
                        }}
                        onBlur={() => {
                          const raw = tempInput.trim();
                          let next = Number(raw);
                          if (!raw) next = formData.temperature ?? 0.7;
                          if (Number.isNaN(next)) next = formData.temperature ?? 0.7;
                          next = Math.max(0, Math.min(2, next));
                          setFormData(prev => ({ ...prev, temperature: next }));
                          setTempInput(String(next));
                        }}
                        min={0}
                        max={2}
                        step="any"
                        className={modelInputClassName}
                      />
                      <p className="text-2xs text-muted-foreground/60 ml-1">
                        {t('settings:api.modal.fields.temperature_hint')}
                      </p>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor={fieldIds.maxTokens} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                        {t('settings:api.modal.fields.max_tokens')}
                      </Label>
                      <Input
                        id={fieldIds.maxTokens}
                        type="number"
                        value={maxTokensInput}
                        onChange={e => {
                          newDraftDefaults.current.output = false;
                          setMaxTokensInput(e.currentTarget.value);
                        }}
                        onBlur={() => {
                          const raw = maxTokensInput.trim();
                          let next = Number(raw);
                          if (!raw) next = formData.maxOutputTokens ?? 8192;
                          if (!Number.isFinite(next)) next = formData.maxOutputTokens ?? 8192;
                          next = Math.max(minOutput, Math.min(maxOutput, Math.round(next)));
                          setFormData(prev => ({ ...prev, maxOutputTokens: next }));
                          setMaxTokensInput(String(next));
                        }}
                        min={minOutput}
                        max={maxOutput}
                        step={1}
                        className={modelInputClassName}
                      />
                      <p className="text-2xs text-muted-foreground/60 ml-1">
                        {t('settings:api.modal.fields.max_tokens_hint')}
                      </p>
                      {formData.modelAdapter === 'general' && formData.model?.toLowerCase().includes('qwen') && (
                        <p className="text-2xs text-warning ml-1">{t('settings:api.modal.fields.qwen_hint')}</p>
                      )}
                    </div>
                  </div>

                  {/* API max_tokens 限制（可选） */}
                  <div className="space-y-2 pt-4 border-t border-border/40">
                    <Label htmlFor={fieldIds.maxTokensLimit} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                      {t('settings:api.modal.fields.max_tokens_limit')}
                    </Label>
                    <Input
                      id={fieldIds.maxTokensLimit}
                      type="number"
                      value={maxTokensLimitInput}
                      onChange={e => setMaxTokensLimitInput((e.target as HTMLInputElement).value)}
                      onBlur={() => {
                        const raw = maxTokensLimitInput.trim();
                        if (!raw) {
                          setFormData(prev => ({ ...prev, maxTokensLimit: undefined }));
                          return;
                        }
                        let next = Number(raw);
                        if (!Number.isFinite(next) || next <= 0) {
                          setFormData(prev => ({ ...prev, maxTokensLimit: undefined }));
                          setMaxTokensLimitInput('');
                          return;
                        }
                        next = Math.max(1, Math.min(maxLimit, Math.round(next)));
                        setFormData(prev => ({ ...prev, maxTokensLimit: next }));
                        setMaxTokensLimitInput(String(next));
                      }}
                      min={1}
                      max={maxLimit}
                      step={1}
                      placeholder={t('settings:api.modal.fields.max_tokens_limit_placeholder')}
                      className={modelInputClassName}
                    />
                    <p className="text-2xs text-muted-foreground/60 ml-1">
                      {t('settings:api.modal.fields.max_tokens_limit_hint')}
                    </p>
                  </div>

                  {/* 上下文窗口大小（可选） */}
                  <div className="space-y-2 pt-4 border-t border-border/40">
                    <Label htmlFor={fieldIds.contextWindow} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                      {t('settings:api.modal.fields.context_window')}
                    </Label>
                    <Input
                      id={fieldIds.contextWindow}
                      type="number"
                      value={contextWindowInput}
                      onChange={e => setContextWindowInput((e.target as HTMLInputElement).value)}
                      onBlur={() => {
                        const raw = contextWindowInput.trim();
                        if (!raw) {
                          setFormData(prev => ({ ...prev, contextWindow: undefined }));
                          return;
                        }
                        let next = Number(raw);
                        if (!Number.isFinite(next) || next < 0 || (next === 0 && minContext !== 0)) {
                          setFormData(prev => ({ ...prev, contextWindow: undefined }));
                          setContextWindowInput('');
                          return;
                        }
                        next = Math.max(minContext, Math.min(maxContext, Math.round(next)));
                        setFormData(prev => ({ ...prev, contextWindow: next }));
                        setContextWindowInput(String(next));
                      }}
                      min={minContext}
                      max={maxContext}
                      step={1}
                      placeholder={t('settings:api.modal.fields.context_window_placeholder', { defaultValue: `${t('settings:api.modal.fields.context_window_auto_inferred')}: ${inferredCaps.contextWindow.toLocaleString()}` })}
                      className={modelInputClassName}
                    />
                    <p className="text-2xs text-muted-foreground/60 ml-1">
                      {t('settings:api.modal.fields.context_window_hint')}
                      {' '}{inferredCaps.contextWindow.toLocaleString()} tokens
                    </p>
                  </div>

                  {formData.modelAdapter === 'general' && (
                    <div className="grid gap-6 md:grid-cols-2 pt-6 mt-2 border-t border-border/40">
                      <div className="space-y-2">
                        <Label htmlFor={fieldIds.minP} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">{t('settings:api.modal.fields.min_p')}</Label>
                        <Input
                          id={fieldIds.minP}
                          type="number"
                          step="any"
                          value={formData.minP ?? ''}
                          onChange={e => {
                            const raw = (e.target as HTMLInputElement).value;
                            setFormData(prev => {
                              if (!raw) return { ...prev, minP: undefined };
                              const num = Number(raw);
                              if (!Number.isFinite(num)) return prev;
                              return { ...prev, minP: Math.max(0, Math.min(num, 1)) };
                            });
                          }}
                          className={modelInputClassName}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor={fieldIds.topK} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">{t('settings:api.modal.fields.top_k')}</Label>
                        <Input
                          id={fieldIds.topK}
                          type="number"
                          min={0}
                          value={formData.topK ?? ''}
                          onChange={e => {
                            const raw = (e.target as HTMLInputElement).value;
                            setFormData(prev => {
                              if (!raw) return { ...prev, topK: undefined };
                              const num = Number(raw);
                              if (!Number.isFinite(num)) return prev;
                              return { ...prev, topK: Math.max(0, Math.min(Math.round(num), 10000)) };
                            });
                          }}
                          className={modelInputClassName}
                        />
                      </div>
                    </div>
                  )}
                </TabsContent>

                {/* Reasoning Tab */}
                <TabsContent value="reasoning" className="mt-0 focus-visible:outline-none">
                  {formData.modelAdapter === 'general' && (
                    <div className="space-y-6">
                      {/* 方案 D：generic 渠道思考强度开关 —— 打开后按档位（reasoning_effort）
                          自定义思考强度；关闭时仅保留 thinking_budget 兜底输入。 */}
                      <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", formData.supportsReasoning ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                        <div className="space-y-1">
                          <Label htmlFor={fieldIds.supportsReasoning} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">{t('settings:api.modal.reasoning.generic_effort_toggle', '思考强度支持')}</Label>
                          <p className="text-xs text-muted-foreground/70">{t('settings:api.modal.reasoning.generic_effort_toggle_hint', '开启后可为该模型选择思考强度档位（low/medium/high/xhigh，以 reasoning_effort 发送）；关闭时仅支持 thinking_budget 兜底。')}</p>
                        </div>
                        <Switch
                          id={fieldIds.supportsReasoning}
                          checked={!!formData.supportsReasoning}
                          onCheckedChange={checked => setFormData(prev => ({
                            ...prev,
                            supportsReasoning: checked,
                            reasoningEffort: checked ? prev.reasoningEffort : undefined,
                          }))}
                        />
                      </div>
                      <div className="grid gap-3 md:grid-cols-2">
                        {profileUsesDiscreteEffort && <div className="space-y-2">
                          <Label htmlFor={fieldIds.reasoningEffort} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                            {t('settings:api.modal.reasoning.openai_label')}
                          </Label>
                          <AppSelect
                            id={fieldIds.reasoningEffort}
                            ariaLabel={t('settings:api.modal.reasoning.openai_label')}
                            value={formData.reasoningEffort === 'none' && profileReasoningControl.canDisable
                              ? 'none'
                              : profileReasoningSelectValue ?? 'unset'}
                            onValueChange={setProfileReasoningDepth}
                            placeholder={t('settings:api.modal.reasoning.default_option')}
                            options={[
                              { value: 'unset', label: t('settings:api.modal.reasoning.unset_option') },
                              ...(profileReasoningControl.canDisable
                                ? [{ value: 'none', label: t('settings:api.modal.reasoning.effort.none', 'None') }]
                                : []),
                              ...profileReasoningOptions,
                            ]}
                            variant="outline"
                            className="bg-muted/30 border-transparent hover:border-border/50 transition-colors h-10"
                          />
                        </div>}
                        <div className="space-y-2">
                          <Label htmlFor={fieldIds.verbosity} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                            {t('settings:api.modal.reasoning.verbosity_label', 'Verbosity')}
                          </Label>
                          <AppSelect
                            id={fieldIds.verbosity}
                            ariaLabel={t('settings:api.modal.reasoning.verbosity_label', 'Verbosity')}
                            value={formData.verbosity ?? 'unset'}
                            onValueChange={v => setFormData(prev => ({ ...prev, verbosity: v === 'unset' ? undefined : v }))}
                            placeholder={t('settings:api.modal.reasoning.default_option')}
                            options={[
                              { value: 'unset', label: t('settings:api.modal.reasoning.unset_option') },
                              { value: 'low', label: t('settings:api.modal.reasoning.verbosity.low', 'Low') },
                              { value: 'medium', label: t('settings:api.modal.reasoning.verbosity.medium', 'Medium') },
                              { value: 'high', label: t('settings:api.modal.reasoning.verbosity.high', 'High') },
                            ]}
                            variant="outline"
                            className="bg-muted/30 border-transparent hover:border-border/50 transition-colors h-10"
                          />
                        </div>
                        {!profileUsesDiscreteEffort && <div className="space-y-2">
                          <Label htmlFor={fieldIds.thinkingBudget} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">{t('settings:api.modal.fields.thinking_budget')}</Label>
                          <Input
                            id={fieldIds.thinkingBudget}
                            type="number"
                            min={0}
                            value={formData.thinkingBudget ?? ''}
                            disabled={!formData.supportsReasoning}
                            onChange={e => {
                              const raw = (e.target as HTMLInputElement).value;
                              setFormData(prev => {
                                if (!raw) return { ...prev, thinkingBudget: undefined };
                                const num = Number(raw);
                                if (!Number.isFinite(num)) return prev;
                                return { ...prev, thinkingBudget: Math.max(0, Math.min(Math.round(num), 2_147_483_647)) };
                              });
                            }}
                            className={modelInputClassName}
                          />
                        </div>}
                      </div>
                      
                      <div className="grid gap-3 md:grid-cols-2">
                        <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", formData.enableThinking ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                          <div className="space-y-1">
                            <Label htmlFor={fieldIds.enableThinking} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">{t('settings:api.modal.reasoning.enable_thinking')}</Label>
                            <p className="text-xs text-muted-foreground/70">{t('settings:api.modal.reasoning.enable_thinking_hint')}</p>
                          </div>
                          <Switch
                            id={fieldIds.enableThinking}
                            checked={profileThinkingEnabled}
                            disabled={!effectiveSupportsReasoning || !profileReasoningControl.canDisable}
                            onCheckedChange={v => setProfileThinkingEnabled(!!v)}
                          />
                        </div>
                        <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", formData.includeThoughts ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                          <div className="space-y-1">
                            <Label htmlFor={fieldIds.includeThoughts} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">{t('settings:api.modal.reasoning.include_thoughts')}</Label>
                            <p className="text-xs text-muted-foreground/70">{t('settings:api.modal.reasoning.include_thoughts_hint')}</p>
                          </div>
                          <Switch
                            id={fieldIds.includeThoughts}
                            checked={!!formData.includeThoughts}
                            disabled={!formData.supportsReasoning}
                            onCheckedChange={v => setFormData(prev => ({ ...prev, includeThoughts: !!v }))}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Xiaomi MiMo 专用面板 */}
                  {formData.modelAdapter === 'mimo' && (
                    <div className="space-y-6">
                      <Card className="border-border/40 bg-transparent shadow-none">
                        <CardHeader className="pb-3">
                          <CardTitle className="text-sm flex items-center gap-2">
                            <Atom className="h-4 w-4 text-primary" />
                            {t('settings:api.modal.mimo.title', 'Xiaomi MiMo')}
                          </CardTitle>
                          <CardDescription className="text-xs">
                            {t('settings:api.modal.mimo.description', 'Uses thinking.type and returns reasoning_content for thinking mode.')}
                          </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                          <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", formData.enableThinking ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                            <div className="space-y-1">
                              <Label htmlFor={fieldIds.enableThinking} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
                                {t('settings:api.modal.mimo.enable_thinking', 'Thinking Mode')}
                              </Label>
                              <p className="text-xs text-muted-foreground/70">
                                {t('settings:api.modal.mimo.enable_thinking_hint', 'Maps to thinking.type enabled or disabled.')}
                              </p>
                            </div>
                            <Switch
                              id={fieldIds.enableThinking}
                              checked={!!formData.enableThinking}
                              disabled={!formData.supportsReasoning}
                              onCheckedChange={v => setFormData(prev => ({ ...prev, enableThinking: !!v, thinkingEnabled: !!v }))}
                            />
                          </div>
                          <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", formData.includeThoughts ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                            <div className="space-y-1">
                              <Label htmlFor={fieldIds.includeThoughts} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
                                {t('settings:api.modal.mimo.preserve_reasoning', 'Preserve Reasoning')}
                              </Label>
                              <p className="text-xs text-muted-foreground/70">
                                {t('settings:api.modal.mimo.preserve_reasoning_hint', 'Keeps returned reasoning_content in multi-turn tool conversations.')}
                              </p>
                            </div>
                            <Switch
                              id={fieldIds.includeThoughts}
                              checked={!!formData.includeThoughts}
                              disabled={!formData.supportsReasoning}
                              onCheckedChange={v => setFormData(prev => ({ ...prev, includeThoughts: !!v }))}
                            />
                          </div>
                        </CardContent>
                      </Card>
                    </div>
                  )}

                  {/* Repetition Penalty - for Qwen/Doubao models */}
                  {formData.modelAdapter === 'general' && (
                    <div className="space-y-2 pt-4 border-t border-border/40">
                      <Label htmlFor={fieldIds.repetitionPenalty} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                        {t('settings:api.modal.fields.repetition_penalty', 'Repetition Penalty')}
                      </Label>
                      <Input
                        id={fieldIds.repetitionPenalty}
                        type="number"
                        step={0.1}
                        min={0}
                        value={formData.repetitionPenalty ?? ''}
                        onChange={e => {
                          const raw = (e.target as HTMLInputElement).value;
                          setFormData(prev => {
                            if (!raw) return { ...prev, repetitionPenalty: undefined };
                            const num = Number(raw);
                            if (!Number.isFinite(num)) return prev;
                            return { ...prev, repetitionPenalty: Math.max(0, num) };
                          });
                        }}
                        placeholder={t('settings:api.modal.fields.repetition_penalty_placeholder', 'Qwen: >1.0, Doubao: >0')}
                        className={modelInputClassName}
                      />
                      <p className="text-2xs text-muted-foreground/60 ml-1">
                        {t('settings:api.modal.fields.repetition_penalty_hint', 'Qwen/Doubao models: penalize repeated tokens')}
                      </p>
                    </div>
                  )}

                  {/* Reasoning Split - for MiniMax models */}
                  {formData.modelAdapter === 'general' && (
                    <div className="pt-4 border-t border-border/40">
                      <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", formData.reasoningSplit ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                        <div className="space-y-1">
                          <Label htmlFor={fieldIds.reasoningSplit} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
                            {t('settings:api.modal.fields.reasoning_split', 'MiniMax Reasoning Split')}
                          </Label>
                          <p className="text-xs text-muted-foreground/70">
                            {t('settings:api.modal.fields.reasoning_split_hint', 'Separate thinking content to reasoning_details field')}
                          </p>
                        </div>
                        <Switch
                          id={fieldIds.reasoningSplit}
                          checked={!!formData.reasoningSplit}
                          onCheckedChange={v => setFormData(prev => ({ ...prev, reasoningSplit: !!v }))}
                        />
                      </div>
                    </div>
                  )}

                  {formData.modelAdapter === 'anthropic' && (
                    <div className="space-y-6">
                      <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", profileThinkingEnabled ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                        <div className="space-y-1">
                          <Label htmlFor={fieldIds.enableThinking} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">{t('settings:api.modal.anthropic.title')}</Label>
                          <p className="text-xs text-muted-foreground/70">{t('settings:api.modal.anthropic.description')}</p>
                        </div>
                        <Switch
                          id={fieldIds.enableThinking}
                          checked={profileThinkingEnabled}
                          disabled={!profileReasoningControl.canDisable}
                          onCheckedChange={v => setProfileThinkingEnabled(!!v)}
                        />
                      </div>
                      {profileUsesDiscreteEffort && (
                        <div className="space-y-2">
                          <Label htmlFor={fieldIds.reasoningEffort} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                            {t('settings:api.modal.reasoning.openai_label')}
                          </Label>
                          <AppSelect
                            id={fieldIds.reasoningEffort}
                            ariaLabel={t('settings:api.modal.reasoning.openai_label')}
                            value={profileReasoningSelectValue}
                            onValueChange={setProfileReasoningDepth}
                            options={profileReasoningOptions}
                            variant="outline"
                            className="bg-muted/30 border-transparent hover:border-border/50 transition-colors h-10"
                          />
                        </div>
                      )}
                      {!profileUsesDiscreteEffort && <div className="space-y-2">
                        <Label htmlFor={fieldIds.thinkingBudget} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">{t('settings:api.modal.anthropic.budget_label')}</Label>
                        <Input
                          id={fieldIds.thinkingBudget}
                          type="number"
                          min={0}
                          value={formData.thinkingBudget ?? ''}
                          onChange={e => {
                            const raw = (e.target as HTMLInputElement).value;
                            setFormData(prev => {
                              if (!raw) return { ...prev, thinkingBudget: undefined };
                              const num = Number(raw);
                              if (!Number.isFinite(num)) return prev;
                              return { ...prev, thinkingBudget: Math.max(0, Math.min(Math.round(num), 2_147_483_647)) };
                            });
                          }}
                          className={modelInputClassName}
                        />
                        <p className="text-2xs text-muted-foreground/60 ml-1">{t('settings:api.modal.anthropic.budget_hint')}</p>
                      </div>}
                    </div>
                  )}

                  {formData.modelAdapter === 'google' && (
                    <div className="space-y-6">
                      {profileReasoningControl.kind === 'toggle-only' && (
                        <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", profileThinkingEnabled ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                          <div className="space-y-1">
                            <Label htmlFor={fieldIds.enableThinking} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
                              {t('settings:api.modal.reasoning.enable_thinking')}
                            </Label>
                            <p className="text-xs text-muted-foreground/70">
                              {t('settings:api.modal.reasoning.enable_thinking_hint')}
                            </p>
                          </div>
                          <Switch
                            id={fieldIds.enableThinking}
                            checked={profileThinkingEnabled}
                            disabled={!profileReasoningControl.canDisable}
                            onCheckedChange={v => setProfileThinkingEnabled(!!v)}
                          />
                        </div>
                      )}
                      <div className="grid gap-3 md:grid-cols-2">
                        {profileUsesDiscreteEffort && <div className="space-y-2">
                          <Label htmlFor={fieldIds.reasoningEffort} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">{t('settings:api.modal.google.effort_label')}</Label>
                          <AppSelect
                            id={fieldIds.reasoningEffort}
                            ariaLabel={t('settings:api.modal.google.effort_label')}
                            value={profileReasoningSelectValue}
                            onValueChange={setProfileReasoningDepth}
                            placeholder={t('settings:api.modal.reasoning.default_option')}
                            options={profileReasoningOptions}
                            variant="outline"
                            className="bg-muted/30 border-transparent hover:border-border/50 transition-colors h-10"
                          />
                        </div>}
                        {!profileUsesDiscreteEffort && <div className="space-y-2">
                          <Label htmlFor={fieldIds.thinkingBudget} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">{t('settings:api.modal.google.thinking_budget_label')}</Label>
                          <Input
                            id={fieldIds.thinkingBudget}
                            type="number"
                            value={formData.thinkingBudget ?? ''}
                            onChange={e => {
                              const raw = (e.target as HTMLInputElement).value;
                              setFormData(prev => {
                                if (!raw) return { ...prev, thinkingBudget: undefined };
                                const num = Number(raw);
                                if (!Number.isFinite(num)) return prev;
                                return {
                                  ...prev,
                                  thinkingBudget: clampGeminiThinkingBudget(prev.model, num),
                                };
                              });
                            }}
                            className={modelInputClassName}
                          />
                        </div>}
                      </div>
                      <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", formData.includeThoughts ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                        <div className="space-y-1">
                          <Label htmlFor={fieldIds.includeThoughts} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">{t('settings:api.modal.google.include_thoughts_label')}</Label>
                          {isGeminiReasoningWithThoughts && (
                            <p className="text-xs text-muted-foreground">{t('settings:api.modal.google.auto_thinking_hint')}</p>
                          )}
                        </div>
                        <Switch
                          id={fieldIds.includeThoughts}
                          checked={!!formData.includeThoughts}
                          onCheckedChange={v =>
                            setFormData(prev => {
                              const next = !!v;
                              const updated: EditApiConfig = { ...prev, includeThoughts: next };
                              if (next) {
                                if (
                                  !profileUsesDiscreteEffort &&
                                  updated.thinkingBudget == null
                                ) updated.thinkingBudget = -1;
                                if (!updated.thinkingEnabled) updated.thinkingEnabled = true;
                                if (!updated.enableThinking) updated.enableThinking = true;
                                if (updated.modelAdapter === 'google') (updated as any).geminiApiVersion = 'v1beta';
                              }
                              return updated;
                            })
                          }
                        />
                      </div>
                    </div>
                  )}

                  {/* DeepSeek 专用面板 */}
                  {isDeepSeekAdapter && (
                    <div className="space-y-6">
                      <Card className="border-border/40 bg-transparent shadow-none">
                        <CardHeader className="pb-3">
                          <CardTitle className="text-sm flex items-center gap-2">
                            <Atom className="h-4 w-4 text-primary" />
                            {t('settings:api.modal.deepseek.title')}
                          </CardTitle>
                          <CardDescription className="text-xs">
                            {t('settings:api.modal.deepseek.description')}
                          </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                          <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", profileThinkingEnabled ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                            <div className="space-y-1">
                              <Label htmlFor={fieldIds.enableThinking} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
                                {t('settings:api.modal.deepseek.enable_thinking')}
                              </Label>
                              <p className="text-xs text-muted-foreground/70">
                                {t('settings:api.modal.deepseek.enable_thinking_hint')}
                              </p>
                            </div>
                            <Switch
                              id={fieldIds.enableThinking}
                              checked={profileThinkingEnabled}
                              disabled={!effectiveSupportsReasoning || !profileReasoningControl.canDisable}
                              onCheckedChange={v => setProfileThinkingEnabled(!!v)}
                            />
                          </div>
                          {profileThinkingEnabled && profileUsesDiscreteEffort && (
                            <div className="space-y-2">
                              <Label htmlFor={fieldIds.reasoningEffort} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                                {t('settings:api.modal.reasoning.openai_label')}
                              </Label>
                              <AppSelect
                                id={fieldIds.reasoningEffort}
                                ariaLabel={t('settings:api.modal.reasoning.openai_label')}
                                value={profileReasoningSelectValue ?? undefined}
                                onValueChange={v =>
                                  setFormData(prev => ({
                                    ...prev,
                                    // 统一五档：记录用户原始选择，映射交由后端能力表完成。
                                    reasoningEffort: v,
                                    thinkingBudget: undefined,
                                  }))
                                }
                                placeholder={t('settings:api.modal.reasoning.default_option')}
                                options={profileReasoningOptions}
                                variant="outline"
                                className="bg-muted/30 border-transparent hover:border-border/50 transition-colors h-10"
                              />
                              <p className="text-2xs text-muted-foreground/60 ml-1">
                                {t(
                                  'settings:api.modal.reasoning.unified_levels_hint',
                                  '思考强度统一五档；该模型实际支持的档位由后端在请求前按模型能力就近映射。'
                                )}
                              </p>
                            </div>
                          )}
                          {isDeepseekV31 && formData.supportsTools && (
                            <p className="text-xs text-warning flex items-center gap-1">
                              <Info className="h-3 w-3" />
                              {t('settings:api.modal.deepseek.v31_warning')}
                            </p>
                          )}
                        </CardContent>
                      </Card>
                    </div>
                  )}

                  {/* Qwen 专用面板 */}
                  {formData.modelAdapter === 'qwen' && (
                    <div className="space-y-6">
                      <Card className="border-border/40 bg-transparent shadow-none">
                        <CardHeader className="pb-3">
                          <CardTitle className="text-sm flex items-center gap-2">
                            <Atom className="h-4 w-4 text-primary" />
                            {t('settings:api.modal.qwen.title')}
                          </CardTitle>
                          <CardDescription className="text-xs">
                            {t('settings:api.modal.qwen.description')}
                          </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                          <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", profileThinkingEnabled ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                            <div className="space-y-1">
                              <Label htmlFor={fieldIds.enableThinking} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
                                {t('settings:api.modal.qwen.enable_thinking')}
                              </Label>
                              <p className="text-xs text-muted-foreground/70">
                                {t('settings:api.modal.qwen.enable_thinking_hint')}
                              </p>
                            </div>
                            <Switch
                              id={fieldIds.enableThinking}
                              checked={profileThinkingEnabled}
                              disabled={!profileReasoningControl.canDisable}
                              onCheckedChange={v => setProfileThinkingEnabled(!!v)}
                            />
                          </div>
                          {profileUsesDiscreteEffort && (
                            <div className="space-y-2">
                              <Label htmlFor={fieldIds.reasoningEffort} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                                {t('settings:api.modal.reasoning.openai_label')}
                              </Label>
                              <AppSelect
                                id={fieldIds.reasoningEffort}
                                ariaLabel={t('settings:api.modal.reasoning.openai_label')}
                                value={profileReasoningSelectValue ?? undefined}
                                onValueChange={setProfileReasoningDepth}
                                options={profileReasoningOptions}
                                variant="outline"
                                className="bg-muted/30 border-transparent hover:border-border/50 transition-colors h-10"
                              />
                            </div>
                          )}
                          {!profileUsesDiscreteEffort && <div className="space-y-2">
                            <Label htmlFor={fieldIds.thinkingBudget} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                              {t('settings:api.modal.qwen.thinking_budget', 'Thinking Budget')}
                            </Label>
                            <Input
                              id={fieldIds.thinkingBudget}
                              type="number"
                              min={0}
                              value={formData.thinkingBudget ?? ''}
                              disabled={!formData.enableThinking}
                              onChange={e => {
                                const raw = (e.target as HTMLInputElement).value;
                                setFormData(prev => {
                                  if (!raw) return { ...prev, thinkingBudget: undefined };
                                  const num = Number(raw);
                                  if (!Number.isFinite(num)) return prev;
                                  return { ...prev, thinkingBudget: Math.max(0, Math.round(num)) };
                                });
                              }}
                              placeholder={t('settings:api.modal.qwen.thinking_budget_placeholder')}
                              className={modelInputClassName}
                            />
                          </div>}
                        </CardContent>
                      </Card>
                    </div>
                  )}

                  {/* Grok 专用面板 */}
                  {formData.modelAdapter === 'grok' && (
                    <div className="space-y-6">
                      <Card className="border-border/40 bg-transparent shadow-none">
                        <CardHeader className="pb-3">
                          <CardTitle className="text-sm flex items-center gap-2">
                            <Lightning className="h-4 w-4 text-primary" />
                            {t('settings:api.modal.grok.title')}
                          </CardTitle>
                          <CardDescription className="text-xs">
                            {t('settings:api.modal.grok.description')}
                          </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                          <div className="space-y-2">
                            <Label htmlFor={fieldIds.reasoningEffort} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                              {t('settings:api.modal.grok.reasoning_effort')}
                            </Label>
                            <AppSelect
                              id={fieldIds.reasoningEffort}
                              ariaLabel={t('settings:api.modal.grok.reasoning_effort')}
                              value={!profileThinkingEnabled && profileReasoningControl.canDisable
                                ? 'none'
                                : profileReasoningSelectValue ?? 'unset'}
                              onValueChange={setProfileReasoningDepth}
                              placeholder={t('settings:api.modal.reasoning.default_option')}
                              options={[
                                { value: 'unset', label: t('settings:api.modal.reasoning.unset_option') },
                                ...(profileReasoningControl.canDisable
                                  ? [{ value: 'none', label: t('settings:api.modal.reasoning.effort.none', 'None') }]
                                  : []),
                                ...profileReasoningOptions,
                              ]}
                              variant="outline"
                              className="bg-muted/30 border-transparent hover:border-border/50 transition-colors h-10"
                            />
                            <p className="text-2xs text-muted-foreground/60 ml-1">
                              {t('settings:api.modal.grok.reasoning_effort_hint')}
                            </p>
                          </div>
                          {formData.model?.toLowerCase().includes('grok-4') && (
                            <p className="text-xs text-warning flex items-center gap-1">
                              <Info className="h-3 w-3" />
                              {t('settings:api.modal.grok.grok4_warning')}
                            </p>
                          )}
                        </CardContent>
                      </Card>
                    </div>
                  )}

                  {/* Doubao 专用面板 */}
                  {formData.modelAdapter === 'doubao' && (
                    <div className="space-y-6">
                      <Card className="border-border/40 bg-transparent shadow-none">
                        <CardHeader className="pb-3">
                          <CardTitle className="text-sm flex items-center gap-2">
                            <Atom className="h-4 w-4 text-primary" />
                            {t('settings:api.modal.doubao.title')}
                          </CardTitle>
                          <CardDescription className="text-xs">
                            {t('settings:api.modal.doubao.description')}
                          </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                          <div className="space-y-2">
                            <Label htmlFor={fieldIds.reasoningEffort} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                              {t('settings:api.modal.doubao.thinking_mode')}
                            </Label>
                            <AppSelect
                              id={fieldIds.reasoningEffort}
                              ariaLabel={t('settings:api.modal.doubao.thinking_mode')}
                              value={formData.reasoningEffort ?? (profileThinkingEnabled ? 'enabled' : 'disabled')}
                              onValueChange={v => setFormData(prev => ({ 
                                ...prev, 
                                reasoningEffort: v,
                                enableThinking: v !== 'disabled',
                                thinkingEnabled: v !== 'disabled',
                                supportsReasoning: true,
                                isReasoning: true,
                              }))}
                              options={[
                                { value: 'enabled', label: t('settings:api.modal.doubao.mode_enabled') },
                                { value: 'disabled', label: t('settings:api.modal.doubao.mode_disabled') },
                                { value: 'auto', label: t('settings:api.modal.doubao.mode_auto') },
                              ]}
                              variant="outline"
                              className="bg-muted/30 border-transparent hover:border-border/50 transition-colors h-10"
                            />
                            <p className="text-2xs text-muted-foreground/60 ml-1">
                              {t('settings:api.modal.doubao.thinking_mode_hint')}
                            </p>
                          </div>
                        </CardContent>
                      </Card>
                    </div>
                  )}

                  {/* Zhipu 专用面板 */}
                  {formData.modelAdapter === 'zhipu' && (
                    <div className="space-y-6">
                      <Card className="border-border/40 bg-transparent shadow-none">
                        <CardHeader className="pb-3">
                          <CardTitle className="text-sm flex items-center gap-2">
                            <Atom className="h-4 w-4 text-primary" />
                            {t('settings:api.modal.zhipu.title')}
                          </CardTitle>
                          <CardDescription className="text-xs">
                            {t('settings:api.modal.zhipu.description')}
                          </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                          <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", profileThinkingEnabled ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                            <div className="space-y-1">
                              <Label htmlFor={fieldIds.enableThinking} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
                                {t('settings:api.modal.zhipu.enable_thinking')}
                              </Label>
                              <p className="text-xs text-muted-foreground/70">
                                {t('settings:api.modal.zhipu.enable_thinking_hint')}
                              </p>
                            </div>
                            <Switch
                              id={fieldIds.enableThinking}
                              checked={profileThinkingEnabled}
                              disabled={!profileReasoningControl.canDisable}
                              onCheckedChange={v => setProfileThinkingEnabled(!!v)}
                            />
                          </div>
                          {profileUsesDiscreteEffort && (
                            <div className="space-y-2">
                              <Label htmlFor={fieldIds.reasoningEffort} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                                {t('settings:api.modal.reasoning.openai_label')}
                              </Label>
                              <AppSelect
                                id={fieldIds.reasoningEffort}
                                ariaLabel={t('settings:api.modal.reasoning.openai_label')}
                                value={profileReasoningSelectValue}
                                onValueChange={setProfileReasoningDepth}
                                options={profileReasoningOptions}
                                variant="outline"
                                className="bg-muted/30 border-transparent hover:border-border/50 transition-colors h-10"
                              />
                            </div>
                          )}
                          <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", formData.includeThoughts ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                            <div className="space-y-1">
                              <Label htmlFor={fieldIds.includeThoughts} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
                                {t('settings:api.modal.zhipu.preserve_thinking')}
                              </Label>
                              <p className="text-xs text-muted-foreground/70">
                                {t('settings:api.modal.zhipu.preserve_thinking_hint')}
                              </p>
                            </div>
                            <Switch
                              id={fieldIds.includeThoughts}
                              checked={!!formData.includeThoughts}
                              onCheckedChange={v => setFormData(prev => ({ ...prev, includeThoughts: !!v }))}
                            />
                          </div>
                        </CardContent>
                      </Card>
                    </div>
                  )}

                  {(formData.modelAdapter === 'mistral' || formData.modelAdapter === 'ernie') && (
                    <div className="space-y-6">
                      <Card className="border-border/40 bg-transparent shadow-none">
                        <CardHeader className="pb-3">
                          <CardTitle className="text-sm flex items-center gap-2">
                            <Atom className="h-4 w-4 text-primary" />
                            {formData.modelAdapter === 'mistral'
                              ? t('settings:api.modal.mistral.title', 'Mistral')
                              : t('settings:api.modal.ernie.title', 'ERNIE')}
                          </CardTitle>
                        </CardHeader>
                        <CardContent className="space-y-4">
                          <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", profileThinkingEnabled ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                            <div className="space-y-1">
                              <Label htmlFor={fieldIds.enableThinking} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
                                {t('settings:api.modal.reasoning.enable_thinking')}
                              </Label>
                              <p className="text-xs text-muted-foreground/70">
                                {t('settings:api.modal.reasoning.enable_thinking_hint')}
                              </p>
                            </div>
                            <Switch
                              id={fieldIds.enableThinking}
                              checked={profileThinkingEnabled}
                              disabled={!profileReasoningControl.canDisable}
                              onCheckedChange={v => setProfileThinkingEnabled(!!v)}
                            />
                          </div>
                          {profileUsesDiscreteEffort && (
                            <div className="space-y-2">
                              <Label htmlFor={fieldIds.reasoningEffort} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                                {t('settings:api.modal.reasoning.openai_label')}
                              </Label>
                              <AppSelect
                                id={fieldIds.reasoningEffort}
                                ariaLabel={t('settings:api.modal.reasoning.openai_label')}
                                value={profileReasoningSelectValue}
                                onValueChange={setProfileReasoningDepth}
                                options={profileReasoningOptions}
                                variant="outline"
                                className="bg-muted/30 border-transparent hover:border-border/50 transition-colors h-10"
                              />
                            </div>
                          )}
                        </CardContent>
                      </Card>
                    </div>
                  )}

                  {/* Moonshot/Kimi 专用面板 */}
                  {formData.modelAdapter === 'moonshot' && (
                    <div className="space-y-6">
                      <Card className="border-border/40 bg-transparent shadow-none">
                        <CardHeader className="pb-3">
                          <CardTitle className="text-sm flex items-center gap-2">
                            <Atom className="h-4 w-4 text-primary" />
                            {t('settings:api.modal.moonshot.title')}
                          </CardTitle>
                          <CardDescription className="text-xs">
                            {t('settings:api.modal.moonshot.description')}
                          </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                          {isModernKimiThinkingModel && (
                            <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", profileThinkingEnabled ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                              <div className="space-y-1">
                                <Label htmlFor={fieldIds.enableThinking} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
                                  {t('settings:api.modal.reasoning.enable_thinking')}
                                </Label>
                                <p className="text-xs text-muted-foreground/70">
                                  {t('settings:api.modal.reasoning.enable_thinking_hint')}
                                </p>
                              </div>
                              <Switch
                                id={fieldIds.enableThinking}
                                checked={profileThinkingEnabled}
                                disabled={!profileReasoningControl.canDisable}
                                onCheckedChange={v => setProfileThinkingEnabled(!!v)}
                              />
                            </div>
                          )}
                          {profileUsesDiscreteEffort && (
                            <div className="space-y-2">
                              <Label htmlFor={fieldIds.reasoningEffort} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                                {t('settings:api.modal.reasoning.openai_label')}
                              </Label>
                              <AppSelect
                                id={fieldIds.reasoningEffort}
                                ariaLabel={t('settings:api.modal.reasoning.openai_label')}
                                value={profileReasoningSelectValue}
                                onValueChange={setProfileReasoningDepth}
                                options={profileReasoningOptions}
                                variant="outline"
                                className="bg-muted/30 border-transparent hover:border-border/50 transition-colors h-10"
                              />
                            </div>
                          )}
                          <p className="text-xs text-muted-foreground flex items-center gap-1">
                            <Info className="h-3 w-3" />
                            {t('settings:api.modal.moonshot.auto_config')}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {t('settings:api.modal.moonshot.reasoning_content')}
                          </p>
                        </CardContent>
                      </Card>
                    </div>
                  )}

                  {/* MiniMax 专用面板 */}
                  {formData.modelAdapter === 'minimax' && (
                    <div className="space-y-6">
                      <Card className="border-border/40 bg-transparent shadow-none">
                        <CardHeader className="pb-3">
                          <CardTitle className="text-sm flex items-center gap-2">
                            <Atom className="h-4 w-4 text-primary" />
                            {t('settings:api.modal.minimax.title')}
                          </CardTitle>
                          <CardDescription className="text-xs">
                            {t('settings:api.modal.minimax.description')}
                          </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                          {miniMaxModelMajor !== undefined && (
                            <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", profileThinkingEnabled ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                              <div className="space-y-1">
                                <Label htmlFor={fieldIds.enableThinking} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
                                  {t('settings:api.modal.reasoning.enable_thinking')}
                                </Label>
                                <p className="text-xs text-muted-foreground/70">
                                  {t('settings:api.modal.reasoning.enable_thinking_hint')}
                                </p>
                              </div>
                              <Switch
                                id={fieldIds.enableThinking}
                                checked={profileThinkingEnabled}
                                disabled={!profileReasoningControl.canDisable}
                                onCheckedChange={v => setProfileThinkingEnabled(!!v)}
                              />
                            </div>
                          )}
                          {profileUsesDiscreteEffort && (
                            <div className="space-y-2">
                              <Label htmlFor={fieldIds.reasoningEffort} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider ml-1">
                                {t('settings:api.modal.reasoning.openai_label')}
                              </Label>
                              <AppSelect
                                id={fieldIds.reasoningEffort}
                                ariaLabel={t('settings:api.modal.reasoning.openai_label')}
                                value={profileReasoningSelectValue}
                                onValueChange={setProfileReasoningDepth}
                                options={profileReasoningOptions}
                                variant="outline"
                                className="bg-muted/30 border-transparent hover:border-border/50 transition-colors h-10"
                              />
                            </div>
                          )}
                          <div className={cn("flex items-center justify-between p-4 rounded-xl border transition-colors duration-200", formData.reasoningSplit ? "bg-primary/5 border-primary/30" : "bg-card border-border/40 hover:border-border/60")}>
                            <div className="space-y-1">
                              <Label htmlFor={fieldIds.reasoningSplit} className="flex items-center text-sm font-medium cursor-pointer [@media(pointer:coarse)]:min-h-11">
                                {t('settings:api.modal.minimax.reasoning_split', 'Reasoning Split')}
                              </Label>
                              <p className="text-xs text-muted-foreground/70">
                                {t('settings:api.modal.minimax.reasoning_split_hint')}
                              </p>
                            </div>
                            <Switch
                              id={fieldIds.reasoningSplit}
                              checked={!!formData.reasoningSplit}
                              onCheckedChange={v => setFormData(prev => ({ ...prev, reasoningSplit: !!v }))}
                            />
                          </div>
                          {(miniMaxModelMajor === undefined || miniMaxModelMajor < 3) && (
                            <p className="text-xs text-warning flex items-center gap-1">
                              <Info className="h-3 w-3" />
                              {t('settings:api.modal.minimax.no_enable_thinking')}
                            </p>
                          )}
                        </CardContent>
                      </Card>
                    </div>
                  )}
                </TabsContent>
              </div>
            </CustomScrollArea>
          </Tabs>
          </fieldset>
          {(saveStatus === 'failed' || saveStatus === 'conflict') && (
            <p role="alert" className="px-4 py-2 text-sm text-destructive [overflow-wrap:anywhere]">
              {t(saveStatus === 'conflict' ? 'settings:api.model_save_conflict' : 'settings:api.model_save_failed')}
            </p>
          )}
          {saving && mobilePanelMode && <p role="status" className="px-4 py-2 text-sm">{t('common:actions.saving')}</p>}

          {/* Footer - Fixed & Minimal
              移动端（右滑面板）：底栏整体移除——保存唯一出口在统一顶栏 Check（P1-7），
              测试连接入口上移到模型卡片（与收藏/删除/编辑平级），底栏不再承担任何动作 */}
          {!mobilePanelMode && (
          <div
            className="flex-none px-3 pt-2 pb-8 sm:pb-2 border-t border-border/40 flex flex-wrap items-center gap-2"
          >
            <DsButton
              type="button"
              variant="outline"
              onClick={() => void handleTestConnection()}
              disabled={saveDisabled || connectionTest.state === 'testing' || Boolean(session && hideConnectionFields && !vendor)}
              className="text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]"
            >
              {connectionTest.state === 'testing' ? (
                <CircleNotch className="h-4 w-4 animate-spin motion-reduce:animate-none" />
              ) : (
                <Lightning className="h-4 w-4" />
              )}
              <span>
                {connectionTest.state === 'testing'
                  ? t('settings:api.modal.test_connection_testing')
                  : t('settings:api.modal.test_connection')}
              </span>
              {connectionTest.state === 'success' && (
                <span className="text-xs tabular-nums text-primary">{connectionTest.latencyMs} ms</span>
              )}
              {connectionTest.state === 'failed' && (
                <span className="text-xs text-destructive">{t('settings:api.modal.test_connection_failed_short')}</span>
              )}
            </DsButton>
            <div className="flex-1" />
            <DsButton type="button" variant="ghost" disabled={saving} onClick={onCancel} className="hover:bg-[var(--interactive-hover)] text-muted-foreground hover:text-foreground">
              {t('common:actions.cancel')}
            </DsButton>
            <DsButton type="submit" disabled={saveDisabled} variant="primary" className="min-w-[100px]">
              {saving ? t('common:actions.saving') : t('common:actions.save')}
            </DsButton>
          </div>
          )}
        </form>
  );

  // Menus render into the nearest overlay container. Keep them above every
  // editor surface, including the embedded responsive dialog host.
  const layeredFormContent = (
    <OverlayLayerProvider baseZ={Z_INDEX.modal}>
      {formContent}
    </OverlayLayerProvider>
  );

  // 嵌入模式：直接返回表单内容，不使用 Dialog 包裹
  if (embeddedMode) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {layeredFormContent}
      </div>
    );
  }

  // 模态框模式：使用 Dialog 包裹
  // containerSelector 限制遮罩和居中区域在主内容区域（不包含左侧边栏）
  return (
    <DsDialog
      aria-label={editorLabel}
      open={true}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      closeOnOverlay={false}
      showClose={false}
      maxWidth="max-w-[min(94vw,672px)]"
      className="w-[min(94vw,672px)] h-[min(88dvh,720px)] max-h-[min(88dvh,720px)] min-h-0 overflow-hidden p-0"
    >
      {layeredFormContent}
    </DsDialog>
  );
};

export default ShadApiEditModal;
