import React, { useEffect, useRef, useState, forwardRef, useImperativeHandle } from 'react';
import { useTranslation } from 'react-i18next';
import { Key, LinkSimple, MagnifyingGlass, NotePencil, Prohibit, Spinner, Trash } from '@phosphor-icons/react';
import { DsDialog, DsDialogHeader, DsDialogTitle, DsDialogDescription, DsDialogBody, DsDialogFooter } from '@/components/ui/DsDialog';
import { Input } from '@/components/ui/shad/Input';
import { Textarea } from '@/components/ui/shad/Textarea';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/shad/Select';
import { DsButton } from '@/components/ui/DsButton';
import { Label } from '@/components/ui/shad/Label';
import { Switch } from '@/components/ui/shad/Switch';
import { SecurePasswordInput } from '@/components/SecurePasswordInput';
import { useInputViewport } from '@/hooks/useInputViewport';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  probeGatewayProtocols,
  type GatewayProbeProtocol,
  type GatewayProtocolProbeResult,
} from '@/components/onboarding/byok/endpointProber';
import type { ApiProtocol, VendorConfig } from '@/types';
import {
  defaultApiProtocolForProvider,
  getAllowedApiProtocolsForProviderType,
  inferProviderTypeFromBaseUrl,
  normalizeApiProtocolForProviderType,
  normalizeBaseUrl,
} from './modelConverters';
import {
  fromPromptCacheRoutingMode,
  GatewayProtocolProbeStatusRow,
  localizeProtocolProbeError,
  resolveNextSupportsOpenAIResponsesFromProbe,
  resolveVendorSupportsOpenAIResponses,
  safeParseOrigin,
  toPromptCacheRoutingMode,
} from './vendorProtocolFormUtils';
import {
  isOfficialHostForProvider,
  isOfficialMultiProtocolHost,
  PROVIDER_DEFAULT_BASE_URL,
  resolveOfficialNativeProtocol,
} from '@/utils/providerProtocolRegistry';
import { TECHNICAL_INPUT_PROPS } from '@/components/ui/shad/technicalInputProps';

interface VendorConfigModalProps {
  open: boolean;
  vendor?: VendorConfig | null;
  onClose: () => void;
  onSave: (vendor: VendorConfig) => void | Promise<void>;
  /** 嵌入模式：不使用 Dialog 包裹，直接渲染内容（用于移动端三屏布局） */
  embeddedMode?: boolean;
}

/** 暴露给父组件的方法 */
export interface VendorConfigModalRef {
  save: () => void;
}

const defaultVendor: VendorConfig = {
  id: '',
  name: '',
  providerType: 'custom',
  authMode: 'api_key',
  apiProtocol: 'openai_chat_completions',
  supportsOpenAIResponses: false,
  enablePromptCacheKey: null,
  baseUrl: '',
  apiKey: '',
  headers: {},
  rateLimitPerMinute: undefined,
  defaultTimeoutMs: undefined,
  notes: '',
  isBuiltin: false,
  isReadOnly: false,
};

const KNOWN_DEFAULT_BASE_URLS = new Set(
  Object.values(PROVIDER_DEFAULT_BASE_URL).map((url) => normalizeBaseUrl(url).toLowerCase()),
);

const providerTypeOptions = [
  { value: 'custom', labelKey: 'settings:vendor_modal.providers.custom', defaultLabel: 'Custom' },
  { value: 'openai', labelKey: 'settings:vendor_modal.providers.openai', defaultLabel: 'OpenAI' },
  { value: 'deepseek', labelKey: 'settings:vendor_modal.providers.deepseek', defaultLabel: 'DeepSeek' },
  { value: 'anthropic', labelKey: 'settings:vendor_modal.providers.anthropic', defaultLabel: 'Anthropic' },
  { value: 'google', labelKey: 'settings:vendor_modal.providers.google', defaultLabel: 'Google' },
  { value: 'general', labelKey: 'settings:vendor_modal.providers.general', defaultLabel: 'General Adapter' },
  { value: 'siliconflow', labelKey: 'settings:vendor_modal.providers.siliconflow', defaultLabel: 'SiliconFlow' },
  { value: 'qwen', labelKey: 'settings:vendor_modal.providers.qwen', defaultLabel: 'Qwen' },
  { value: 'zhipu', labelKey: 'settings:vendor_modal.providers.zhipu', defaultLabel: 'Zhipu' },
  { value: 'doubao', labelKey: 'settings:vendor_modal.providers.doubao', defaultLabel: 'Doubao' },
  { value: 'minimax', labelKey: 'settings:vendor_modal.providers.minimax', defaultLabel: 'MiniMax' },
  { value: 'moonshot', labelKey: 'settings:vendor_modal.providers.moonshot', defaultLabel: 'Moonshot' },
  { value: 'nvidia', labelKey: 'settings:vendor_modal.providers.nvidia', defaultLabel: 'NVIDIA' },
  { value: 'mimo', labelKey: 'settings:vendor_modal.providers.mimo', defaultLabel: 'Xiaomi MiMo' },
  { value: 'grok', labelKey: 'settings:vendor_modal.providers.grok', defaultLabel: 'xAI (Grok)' },
  { value: 'ernie', labelKey: 'settings:vendor_modal.providers.ernie', defaultLabel: 'Baidu ERNIE' },
  { value: 'mistral', labelKey: 'settings:vendor_modal.providers.mistral', defaultLabel: 'Mistral' },
  { value: 'openrouter', labelKey: 'settings:vendor_modal.providers.openrouter', defaultLabel: 'OpenRouter' },
  { value: 'ollama', labelKey: 'settings:vendor_modal.providers.ollama', defaultLabel: 'Ollama' },
];

const parseDefaultTimeoutMs = (raw: string): number | undefined => {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Math.trunc(Number(trimmed));
  if (!Number.isFinite(parsed)) return undefined;
  return Math.min(120000, Math.max(1000, parsed));
};

export const VendorConfigModal = forwardRef<VendorConfigModalRef, VendorConfigModalProps>(({ open, vendor, onClose, onSave, embeddedMode = false }, ref) => {
  const { t } = useTranslation(['settings', 'common']);
  const [formData, setFormData] = useState<VendorConfig>(vendor ?? defaultVendor);
  const [headersInput, setHeadersInput] = useState('');
  const [apiKeysInput, setApiKeysInput] = useState('');
  const [defaultTimeoutMsDraft, setDefaultTimeoutMsDraft] = useState(
    vendor?.defaultTimeoutMs != null ? String(vendor.defaultTimeoutMs) : '',
  );
  const [, setProtocolManuallySelected] = useState(false);
  const protocolManuallySelectedRef = useRef(false);
  const updateProtocolManuallySelected = (next: boolean) => {
    protocolManuallySelectedRef.current = next;
    setProtocolManuallySelected(next);
  };
  const lastValidOriginRef = useRef<string | null>(safeParseOrigin(vendor?.baseUrl));
  const [error, setError] = useState<string | null>(null);
  const [forceClearApiKey, setForceClearApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [probingProtocols, setProbingProtocols] = useState(false);
  const [protocolProbeResult, setProtocolProbeResult] = useState<GatewayProtocolProbeResult | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);
  const isEditing = Boolean(vendor && vendor.id);
  const usesNoApiKey = formData.authMode === 'none' || formData.noApiKey === true;

  const effectiveProviderType =
    ((!formData.providerType || formData.providerType === 'custom') && formData.baseUrl.trim()
      ? inferProviderTypeFromBaseUrl(formData.baseUrl)
      : formData.providerType) ?? formData.providerType;
  const selectedProtocol = normalizeApiProtocolForProviderType(formData.apiProtocol, effectiveProviderType, {
    baseUrl: formData.baseUrl,
    supportsOpenAIResponses: formData.supportsOpenAIResponses,
  });
  const officialNativeProtocol = resolveOfficialNativeProtocol(formData.baseUrl);
  const allowedProtocols = officialNativeProtocol
    ? [officialNativeProtocol]
    : getAllowedApiProtocolsForProviderType(effectiveProviderType);
  const protocolOptions = allowedProtocols.map(protocol => ({
    value: protocol,
    label: t(`settings:vendor_modal.protocols.${protocol}`, { defaultValue: protocol }),
  }));
  const trimmedBaseUrl = formData.baseUrl.trim();
  const showProtocolProbe =
    !officialNativeProtocol &&
    protocolOptions.length > 1 &&
    (effectiveProviderType === 'custom' ||
      effectiveProviderType === 'general' ||
      (trimmedBaseUrl !== '' && !isOfficialHostForProvider(effectiveProviderType, trimmedBaseUrl)));
  const showOfficialAutoPathHint = isOfficialMultiProtocolHost(effectiveProviderType, formData.baseUrl);
  const showPromptCacheKeyControl =
    selectedProtocol === 'openai_chat_completions' || selectedProtocol === 'openai_responses';
  const baseUrlPlaceholder =
    PROVIDER_DEFAULT_BASE_URL[formData.providerType] ??
    PROVIDER_DEFAULT_BASE_URL[effectiveProviderType] ??
    'https://api.openai.com/v1';

  const cancelProtocolProbe = () => {
    if (probeAbortRef.current) {
      probeAbortRef.current.abort();
      probeAbortRef.current = null;
    }
    setProbingProtocols(false);
  };

  useEffect(() => {
    return () => {
      if (probeAbortRef.current) {
        probeAbortRef.current.abort();
        probeAbortRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    cancelProtocolProbe();
    setProtocolProbeResult(null);
  }, [formData.baseUrl, formData.providerType]);

  useEffect(() => {
    if (vendor) {
      // 如果是掩码的API密钥，清空它以便用户重新输入真实密钥
      const isMaskedKey = vendor.apiKey === '***' || /^\*+$/.test(vendor.apiKey);
      const initialProtocol = normalizeApiProtocolForProviderType(vendor.apiProtocol, vendor.providerType, {
        baseUrl: vendor.baseUrl,
        supportsOpenAIResponses: vendor.supportsOpenAIResponses,
      });
      setFormData({
        ...vendor,
        authMode: vendor.authMode ?? (vendor.noApiKey ? 'none' : 'api_key'),
        noApiKey: vendor.authMode === 'none' || vendor.noApiKey === true,
        apiProtocol: initialProtocol,
        supportsOpenAIResponses: resolveVendorSupportsOpenAIResponses({
          providerType: vendor.providerType,
          baseUrl: vendor.baseUrl,
          apiProtocol: initialProtocol,
          existingSupport: vendor.supportsOpenAIResponses,
        }),
        enablePromptCacheKey: vendor.enablePromptCacheKey ?? null,
        apiKey: isMaskedKey ? '' : vendor.apiKey,
      });
      setHeadersInput(
        vendor.headers && Object.keys(vendor.headers).length > 0
          ? JSON.stringify(vendor.headers, null, 2)
          : ''
      );
      setApiKeysInput((vendor.apiKeys ?? []).join('\n'));
      setDefaultTimeoutMsDraft(vendor.defaultTimeoutMs != null ? String(vendor.defaultTimeoutMs) : '');
    } else {
      setFormData({
        ...defaultVendor,
        apiProtocol: defaultApiProtocolForProvider(defaultVendor.providerType, {
          baseUrl: defaultVendor.baseUrl,
        }),
      });
      setHeadersInput('');
      setApiKeysInput('');
      setDefaultTimeoutMsDraft('');
    }
    lastValidOriginRef.current = safeParseOrigin(vendor?.baseUrl);
    setError(null);
    setForceClearApiKey(false);
    savingRef.current = false;
    setSaving(false);
    cancelProtocolProbe();
    setProtocolProbeResult(null);
    // 已持久化的协议属于用户选择；编辑 custom 网关 URL 时不得按推断默认值覆盖。
    updateProtocolManuallySelected(Boolean(vendor?.apiProtocol));
  }, [vendor, open]);

  const handleProbeProtocols = async () => {
    const targetUrl = formData.baseUrl.trim();
    if (!targetUrl) return;
    cancelProtocolProbe();
    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbingProtocols(true);
    try {
      const isTauriRuntime =
        typeof window !== 'undefined' &&
        Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
      let probeApiKey = formData.apiKey.trim();
      const targetOrigin = safeParseOrigin(targetUrl);
      const savedOrigin = safeParseOrigin(vendor?.baseUrl);
      const isSameOriginAsSavedVendor =
        Boolean(vendor?.id) &&
        targetOrigin !== null &&
        targetOrigin === savedOrigin;
      if (
        !probeApiKey &&
        !usesNoApiKey &&
        !forceClearApiKey &&
        isSameOriginAsSavedVendor &&
        vendor &&
        !isTauriRuntime
      ) {
        probeApiKey =
          [vendor.apiKey, ...(vendor.apiKeys ?? [])]
            .map(key => key?.trim() ?? '')
            .find(key => key && key !== '***' && !key.split('').every(ch => ch === '*')) ?? '';
      }
      const probeVendorId =
        !probeApiKey && !usesNoApiKey && !forceClearApiKey && isSameOriginAsSavedVendor && vendor?.id
          ? vendor.id
          : undefined;
      const result = await probeGatewayProtocols(targetUrl, probeApiKey, {
        signal: controller.signal,
        ...(probeVendorId ? { vendorId: probeVendorId } : {}),
      });
      if (controller.signal.aborted || probeAbortRef.current !== controller) return;
      setProtocolProbeResult(result);
      setFormData(prev => {
        const prevEffectiveProviderType =
          ((!prev.providerType || prev.providerType === 'custom') && prev.baseUrl.trim()
            ? inferProviderTypeFromBaseUrl(prev.baseUrl)
            : prev.providerType) ?? prev.providerType;
        const nextSupportsOpenAIResponses = resolveNextSupportsOpenAIResponsesFromProbe(
          result,
          prev.supportsOpenAIResponses,
        );
        const shouldApplyRecommended =
          !protocolManuallySelectedRef.current && result.supportedProtocols.length > 0;
        const nextProtocol = shouldApplyRecommended
          ? normalizeApiProtocolForProviderType(result.recommendedProtocol, prevEffectiveProviderType, {
              baseUrl: prev.baseUrl,
              supportsOpenAIResponses: nextSupportsOpenAIResponses,
            })
          : prev.apiProtocol;
        return {
          ...prev,
          apiProtocol: nextProtocol,
          supportsOpenAIResponses: nextSupportsOpenAIResponses,
        };
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      showGlobalNotification('error', localizeProtocolProbeError(err, t));
    } finally {
      if (probeAbortRef.current === controller) {
        probeAbortRef.current = null;
        setProbingProtocols(false);
      }
    }
  };

  const handleSelectProbedProtocol = (protocol: GatewayProbeProtocol) => {
    updateProtocolManuallySelected(true);
    setFormData(prev => {
      const prevEffectiveProviderType =
        ((!prev.providerType || prev.providerType === 'custom') && prev.baseUrl.trim()
          ? inferProviderTypeFromBaseUrl(prev.baseUrl)
          : prev.providerType) ?? prev.providerType;
      const nextSupports =
        protocol === 'openai_responses'
          ? true
          : (protocolProbeResult
              ? resolveNextSupportsOpenAIResponsesFromProbe(
                  protocolProbeResult,
                  prev.supportsOpenAIResponses,
                )
              : prev.supportsOpenAIResponses);
      const nextProtocol = normalizeApiProtocolForProviderType(protocol, prevEffectiveProviderType, {
        baseUrl: prev.baseUrl,
        supportsOpenAIResponses: nextSupports,
      });
      return {
        ...prev,
        apiProtocol: nextProtocol,
        supportsOpenAIResponses: nextSupports,
      };
    });
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    cancelProtocolProbe();
    if (!formData.name.trim()) {
      setError(t('settings:vendor_modal.validation_name'));
      return;
    }
    if (!formData.baseUrl.trim()) {
      setError(t('settings:vendor_modal.validation_base_url'));
      return;
    }
    // 如果是编辑模式且API密钥为空，使用原有密钥
    const finalApiKey = forceClearApiKey
      ? ''
      : (formData.apiKey.trim() || (isEditing ? vendor?.apiKey || '' : ''));

    let parsedHeaders: Record<string, string> | undefined;
    if (headersInput.trim()) {
      try {
        const parsed = JSON.parse(headersInput);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('headers must be a JSON object');
        }
        parsedHeaders = Object.fromEntries(
          Object.entries(parsed).map(([key, value]) => [key, String(value)])
        );
      } catch {
        setError(t('settings:vendor_modal.headers_parse_error'));
        return;
      }
    }

    // 自动检测供应商类型
    let providerType = formData.providerType;
    if ((!providerType || providerType === 'custom') && formData.baseUrl.trim()) {
      providerType = inferProviderTypeFromBaseUrl(formData.baseUrl) ?? providerType;
    }

    const normalizedProtocol = normalizeApiProtocolForProviderType(formData.apiProtocol, providerType, {
      baseUrl: formData.baseUrl,
      supportsOpenAIResponses: formData.supportsOpenAIResponses,
    });
    const supportsOpenAIResponses = resolveVendorSupportsOpenAIResponses({
      providerType,
      baseUrl: formData.baseUrl,
      apiProtocol: normalizedProtocol,
      existingSupport: formData.supportsOpenAIResponses,
    });
    const apiKeys = apiKeysInput
      .split(/[\n,]/)
      .map(key => key.trim());
    const parsedDefaultTimeoutMs = parseDefaultTimeoutMs(defaultTimeoutMsDraft);
    setDefaultTimeoutMsDraft(parsedDefaultTimeoutMs != null ? String(parsedDefaultTimeoutMs) : '');

    const payload: VendorConfig = {
      ...formData,
      defaultTimeoutMs: parsedDefaultTimeoutMs,
      providerType,
      authMode: usesNoApiKey ? 'none' : (formData.authMode === 'none' ? 'api_key' : formData.authMode ?? 'api_key'),
      // 兼容尚未迁移的前端状态；后端持久化以 authMode 为准。
      noApiKey: usesNoApiKey,
      apiProtocol: normalizedProtocol,
      supportsOpenAIResponses,
      enablePromptCacheKey: formData.enablePromptCacheKey ?? null,
      apiKey: usesNoApiKey ? '' : finalApiKey,
      apiKeys: usesNoApiKey ? [] : apiKeys,
      headers: parsedHeaders,
      id: formData.id || '',
      isBuiltin: formData.isBuiltin ?? false,
      isReadOnly: formData.isReadOnly ?? false,
    };

    savingRef.current = true;
    setSaving(true);
    try {
      await onSave(payload);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  // 暴露 save 方法给父组件（用于移动端顶栏保存按钮）
  useImperativeHandle(ref, () => ({
    save: () => {
      void handleSave();
    },
  }));

  const nameInputId = 'vendor-config-name';
  const providerTypeSelectId = 'vendor-config-provider-type';
  const protocolSelectId = 'vendor-config-protocol';
  const promptCacheKeySelectId = 'vendor-config-prompt-cache-key';
  const baseUrlInputId = 'vendor-config-base-url';

  useEffect(() => {
    setFormData(prev => {
      const nextProviderType =
        ((!prev.providerType || prev.providerType === 'custom') && prev.baseUrl.trim()
          ? inferProviderTypeFromBaseUrl(prev.baseUrl)
          : prev.providerType) ?? prev.providerType;
      const nextProtocol = normalizeApiProtocolForProviderType(prev.apiProtocol, nextProviderType, {
        baseUrl: prev.baseUrl,
        supportsOpenAIResponses: prev.supportsOpenAIResponses,
      });
      const nextSupportsOpenAIResponses = resolveVendorSupportsOpenAIResponses({
        providerType: nextProviderType,
        baseUrl: prev.baseUrl,
        apiProtocol: nextProtocol,
        existingSupport: prev.supportsOpenAIResponses,
      });
      if (nextProtocol === prev.apiProtocol && nextSupportsOpenAIResponses === !!prev.supportsOpenAIResponses) {
        return prev;
      }
      return {
        ...prev,
        apiProtocol: nextProtocol,
        supportsOpenAIResponses: nextSupportsOpenAIResponses,
      };
    });
  }, [formData.providerType, formData.baseUrl]);

  const viewportRef = useInputViewport(embeddedMode && open);
  // 表单内容
  const formContent = (
    <div className="space-y-4">
      {error && (
        <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}
      <div>
        <Label htmlFor={nameInputId}>{t('settings:vendor_modal.name_label')}</Label>
        <Input
          id={nameInputId}
          value={formData.name}
          onChange={e => setFormData(prev => ({ ...prev, name: e.target.value }))}
          placeholder={t('settings:vendor_modal.name_placeholder')}
          className="mt-2"
        />
      </div>
      <div>
        <Label htmlFor={providerTypeSelectId}>{t('settings:vendor_modal.provider_label')}</Label>
        <Select
          value={formData.providerType || 'custom'}
          onValueChange={(val) => {
            updateProtocolManuallySelected(false);
            setFormData(prev => {
              const nextDefaultUrl = PROVIDER_DEFAULT_BASE_URL[val];
              const trimmedCurrent = prev.baseUrl.trim();
              const shouldAutoFillUrl =
                Boolean(nextDefaultUrl) &&
                (!trimmedCurrent || KNOWN_DEFAULT_BASE_URLS.has(normalizeBaseUrl(trimmedCurrent).toLowerCase()));
              const nextBaseUrl = shouldAutoFillUrl ? nextDefaultUrl! : prev.baseUrl;
              const nextOrigin = safeParseOrigin(nextBaseUrl);
              if (nextOrigin) {
                lastValidOriginRef.current = nextOrigin;
              }
              const nextProtocol = defaultApiProtocolForProvider(val, { baseUrl: nextBaseUrl });
              return {
                ...prev,
                providerType: val,
                baseUrl: nextBaseUrl,
                apiProtocol: nextProtocol,
                supportsOpenAIResponses: resolveVendorSupportsOpenAIResponses({
                  providerType: val,
                  baseUrl: nextBaseUrl,
                  apiProtocol: nextProtocol,
                }),
              };
            });
          }}
        >
          <SelectTrigger id={providerTypeSelectId} className="mt-2">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {providerTypeOptions.map(option => (
              <SelectItem key={option.value} value={option.value}>
                {t(option.labelKey, { defaultValue: option.defaultLabel })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div>
        <Label htmlFor={protocolSelectId}>{t('settings:vendor_modal.protocol_label')}</Label>
        <Select
          value={selectedProtocol ?? defaultApiProtocolForProvider(effectiveProviderType, { baseUrl: formData.baseUrl, supportsOpenAIResponses: formData.supportsOpenAIResponses })}
          onValueChange={(val) => {
            updateProtocolManuallySelected(true);
            const selected = val as ApiProtocol;
            const nextProtocol = normalizeApiProtocolForProviderType(selected, effectiveProviderType, {
              baseUrl: formData.baseUrl,
              supportsOpenAIResponses: selected === 'openai_responses',
            });
            setFormData(prev => ({
              ...prev,
              apiProtocol: nextProtocol,
              supportsOpenAIResponses: resolveVendorSupportsOpenAIResponses({
                providerType: effectiveProviderType,
                baseUrl: prev.baseUrl,
                apiProtocol: nextProtocol,
                existingSupport: prev.supportsOpenAIResponses,
                protocolExplicitlySwitched: true,
              }),
            }));
          }}
        >
          <SelectTrigger id={protocolSelectId} className="mt-2">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {protocolOptions.map(option => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {protocolOptions.length > 1 && (
          <p className="mt-2 text-sm text-muted-foreground">
            {t('settings:vendor_modal.protocol_hint')}
          </p>
        )}
        {showOfficialAutoPathHint && (
          <p className="mt-1.5 text-xs text-muted-foreground">
            {t('settings:vendor_modal.official_auto_path_hint', {
              defaultValue:
                'Official endpoints automatically adapt their path (/v1, /anthropic, /api/v1, etc.) when switching protocols.',
            })}
          </p>
        )}
        {protocolProbeResult && (
          <GatewayProtocolProbeStatusRow
            result={protocolProbeResult}
            selectedProtocol={selectedProtocol}
            allowedProtocols={allowedProtocols}
            onSelectProtocol={handleSelectProbedProtocol}
            className="mt-2"
          />
        )}
      </div>
      {showPromptCacheKeyControl && (
        <div>
          <Label htmlFor={promptCacheKeySelectId}>
            {t('settings:vendor_modal.prompt_cache_key_label', { defaultValue: 'Session Cache Routing' })}
          </Label>
          <Select
            value={toPromptCacheRoutingMode(formData.enablePromptCacheKey)}
            onValueChange={(val) =>
              setFormData(prev => ({
                ...prev,
                enablePromptCacheKey: fromPromptCacheRoutingMode(val),
              }))
            }
          >
            <SelectTrigger
              id={promptCacheKeySelectId}
              aria-label={t('settings:vendor_modal.prompt_cache_key_label', { defaultValue: 'Session Cache Routing' })}
              className="mt-2"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">
                {t('settings:vendor_modal.prompt_cache_key_options.auto', { defaultValue: 'Auto (Recommended)' })}
              </SelectItem>
              <SelectItem value="on">
                {t('settings:vendor_modal.prompt_cache_key_options.on', { defaultValue: 'Always On' })}
              </SelectItem>
              <SelectItem value="off">
                {t('settings:vendor_modal.prompt_cache_key_options.off', { defaultValue: 'Off' })}
              </SelectItem>
            </SelectContent>
          </Select>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {t('settings:vendor_modal.prompt_cache_key_hint', {
              defaultValue:
                'Sends a stable session routing hint to improve multi-turn cache hits. Set to Always On for compatible relays, or Off if a relay rejects it with HTTP 400.',
            })}
          </p>
        </div>
      )}
      <div>
        <Label htmlFor={baseUrlInputId} className="inline-flex items-center gap-1.5">
          <LinkSimple className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('settings:vendor_modal.base_url_label')}</span>
        </Label>
        <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            {...TECHNICAL_INPUT_PROPS}
            id={baseUrlInputId}
            value={formData.baseUrl}
            onChange={e => {
              const baseUrl = e.target.value;
              const nextOrigin = safeParseOrigin(baseUrl);
              const originChanged =
                nextOrigin !== null &&
                lastValidOriginRef.current !== null &&
                nextOrigin !== lastValidOriginRef.current;
              if (nextOrigin !== null) {
                lastValidOriginRef.current = nextOrigin;
              }
              setFormData(prev => {
                const prevProviderLower = (prev.providerType ?? '').trim().toLowerCase();
                const isCustomOrGeneral =
                  !prevProviderLower || prevProviderLower === 'custom' || prevProviderLower === 'general';
                const resetResponsesSupport = originChanged && isCustomOrGeneral;

                if (protocolManuallySelectedRef.current) {
                  return {
                    ...prev,
                    baseUrl,
                    ...(resetResponsesSupport && prev.apiProtocol !== 'openai_responses'
                      ? { supportsOpenAIResponses: false }
                      : {}),
                  };
                }
                const provider = prev.providerType && prev.providerType !== 'custom'
                  ? prev.providerType : inferProviderTypeFromBaseUrl(baseUrl) ?? prev.providerType;
                const nextProtocol = defaultApiProtocolForProvider(provider, { baseUrl });
                return {
                  ...prev,
                  baseUrl,
                  apiProtocol: nextProtocol,
                  supportsOpenAIResponses: resolveVendorSupportsOpenAIResponses({
                    providerType: provider,
                    baseUrl,
                    apiProtocol: nextProtocol,
                    existingSupport: resetResponsesSupport ? false : prev.supportsOpenAIResponses,
                  }),
                };
              });
            }}
            placeholder={baseUrlPlaceholder}
            className="min-w-0 flex-1 font-mono"
          />
          {showProtocolProbe && (
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              disabled={!trimmedBaseUrl || probingProtocols}
              onClick={() => void handleProbeProtocols()}
              className="shrink-0 self-start sm:self-auto"
            >
              {probingProtocols ? (
                <Spinner className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : (
                <MagnifyingGlass className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>
                {probingProtocols
                  ? t('settings:vendor_modal.detect_protocols_busy', { defaultValue: 'Detecting...' })
                  : t('settings:vendor_modal.detect_protocols_button', { defaultValue: 'Detect protocols' })}
              </span>
            </DsButton>
          )}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <Label htmlFor="vendor-max-tokens-limit">
            {t('settings:vendor_modal.max_tokens_limit_label')}
          </Label>
          <Input
            id="vendor-max-tokens-limit"
            type="number"
            min={1}
            step={1}
            value={formData.maxTokensLimit ?? ''}
            onChange={event => setFormData(prev => ({
              ...prev,
              maxTokensLimit: event.target.value
                ? Math.max(1, Math.trunc(Number(event.target.value)))
                : undefined,
            }))}
            placeholder={t('settings:vendor_modal.optional_placeholder')}
            className="mt-2"
          />
        </div>
        <div>
          <Label htmlFor="vendor-default-timeout">
            {t('settings:vendor_modal.timeout_ms_label')}
          </Label>
          <Input
            id="vendor-default-timeout"
            type="number"
            min={1000}
            max={120000}
            step={1000}
            value={defaultTimeoutMsDraft}
            onChange={event => setDefaultTimeoutMsDraft(event.target.value)}
            onBlur={() => {
              const parsed = parseDefaultTimeoutMs(defaultTimeoutMsDraft);
              setFormData(prev => ({ ...prev, defaultTimeoutMs: parsed }));
              setDefaultTimeoutMsDraft(parsed != null ? String(parsed) : '');
            }}
            placeholder="10000"
            className="mt-2"
          />
        </div>
      </div>
      {/* 无需密钥（自搭建后端） */}
      {!formData.isBuiltin && (
        <div className="flex items-center justify-between rounded-lg border border-border/40 px-3 py-2.5">
          <div className="flex items-center gap-2">
            <Prohibit className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <div className="space-y-0.5">
              <Label htmlFor="vendor-no-api-key" className="flex items-center text-sm font-normal leading-none cursor-pointer [@media(pointer:coarse)]:min-h-11">
                {t('settings:vendor_modal.no_api_key_label')}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t('settings:vendor_modal.no_api_key_desc')}
              </p>
            </div>
          </div>
          <Switch
            id="vendor-no-api-key"
            checked={usesNoApiKey}
            onCheckedChange={(checked) => setFormData(prev => ({
              ...prev,
              noApiKey: checked,
              authMode: checked ? 'none' : 'api_key',
            }))}
          />
        </div>
      )}
      <>
        {!usesNoApiKey && (
          <>
          <div>
            <Label className="inline-flex items-center gap-1.5">
              <Key className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('settings:vendor_modal.api_key_label')}</span>
            </Label>
            <SecurePasswordInput
              value={formData.apiKey}
              placeholder={vendor && !formData.apiKey ? t('settings:vendor_modal.api_key_placeholder_keep_or_update') : "sk-..."}
              onChange={value => {
                setFormData(prev => ({ ...prev, apiKey: value }));
                if (forceClearApiKey) {
                  setForceClearApiKey(false);
                }
              }}
              className="mt-2"
            />
            {vendor && vendor.id && (
              <div className="mt-2 flex flex-wrap items-center gap-2 max-md:justify-end">
                <DsButton
                  type="button"
                  size="sm"
                  variant="outline"
                  className="!text-destructive [@media(pointer:coarse)]:!min-h-11"
                  onClick={() => {
                    setForceClearApiKey(true);
                    setFormData(prev => ({ ...prev, apiKey: '' }));
                  }}
                  title={t('settings:vendor_modal.clear_api_key_title')}
                >
                  <Trash className="h-3.5 w-3.5" />
                  {t('settings:vendor_modal.clear_api_key')}
                </DsButton>
                {forceClearApiKey && (
                  <div className="text-xs text-destructive">
                    {t('settings:vendor_modal.clear_api_key_warning')}
                  </div>
                )}
              </div>
            )}
          </div>
          <div>
            <Label>{t('settings:vendor_modal.backup_api_keys_label', { defaultValue: 'Backup API keys' })}</Label>
            <Textarea
              {...TECHNICAL_INPUT_PROPS}
              value={apiKeysInput}
              onChange={event => setApiKeysInput(event.target.value)}
              placeholder={t('settings:vendor_modal.backup_api_keys_placeholder', {
                defaultValue: 'One API key per line',
              })}
              className="scroll-area--native mt-2 font-mono"
              rows={3}
            />
            <p className="mt-1.5 text-xs text-muted-foreground">
              {t('settings:vendor_modal.backup_api_keys_hint', {
                defaultValue: 'Used in order for failover. Masked entries keep the stored keys.',
              })}
            </p>
          </div>
          </>
        )}
        <div>
          <Label className="inline-flex items-center gap-1.5">
            <NotePencil className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('settings:vendor_modal.notes_label')}</span>
          </Label>
          <Textarea
            value={formData.notes ?? ''}
            onChange={e => setFormData(prev => ({ ...prev, notes: e.target.value }))}
            placeholder={t('settings:vendor_modal.notes_placeholder')}
            className="scroll-area--native mt-2"
            rows={3}
          />
        </div>
        <div>
          <Label>{t('settings:vendor_modal.headers_label')}</Label>
          <Textarea
            value={headersInput}
            onChange={e => setHeadersInput(e.target.value)}
            placeholder={t('settings:vendor_modal.headers_placeholder')}
            className="scroll-area--native mt-2 font-mono"
            rows={3}
          />
        </div>
      </>
    </div>
  );

  // 嵌入模式：直接返回内容，不使用 Dialog 包裹（标题和保存按钮由全局移动端顶栏提供）
  if (embeddedMode) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <CustomScrollArea viewportRef={viewportRef} className="flex-1 min-h-0" viewportClassName="px-4 py-4 pb-safe">
          {formContent}
        </CustomScrollArea>
      </div>
    );
  }

  // 模态框模式
  return (
    <DsDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !savingRef.current) {
          onClose();
        }
      }}
      showClose={!saving}
      closeOnOverlay={!saving}
      maxWidth="max-w-[min(94vw,560px)]"
      className="w-[min(94vw,560px)] max-h-[min(88dvh,780px)]"
    >
        <DsDialogHeader>
          <DsDialogTitle>
            {vendor ? t('settings:vendor_modal.title_edit') : t('settings:vendor_modal.title_new')}
          </DsDialogTitle>
          <DsDialogDescription>{t('settings:vendor_modal.subtitle')}</DsDialogDescription>
        </DsDialogHeader>
        <DsDialogBody overlayScroll>
          {formContent}
        </DsDialogBody>
        <DsDialogFooter className="!border-t-0">
          <DsButton
            variant="ghost"
            size="sm"
            disabled={saving}
            className="[@media(pointer:coarse)]:!min-h-11"
            onClick={() => {
              if (!savingRef.current) onClose();
            }}
          >
            {t('common:actions.cancel')}
          </DsButton>
          <DsButton
            variant="primary"
            size="sm"
            disabled={saving}
            className="[@media(pointer:coarse)]:!min-h-11"
            onClick={() => void handleSave()}
          >
            {saving ? t('common:actions.saving') : t('common:actions.save')}
          </DsButton>
        </DsDialogFooter>
    </DsDialog>
  );
});

VendorConfigModal.displayName = 'VendorConfigModal';
