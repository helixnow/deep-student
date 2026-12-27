/**
 * VendorDetailPanel - 供应商详情面板
 * 从 ApisTab 拆分，负责渲染选中供应商的配置和模型列表
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ArrowSquareOut, CaretDown, CaretUp, Check, Checks, DotsThree, DownloadSimple, Key, LinkSimple, MagnifyingGlass, NotePencil, PencilSimple, Plus, Prohibit, Pulse, Spinner, Star, Trash } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { Textarea } from '@/components/ui/shad/Textarea';
import { Label } from '@/components/ui/shad/Label';
import { Badge } from '@/components/ui/shad/Badge';
import { Switch } from '@/components/ui/shad/Switch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/shad/Select';
import { cn } from '@/utils/cn';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  probeGatewayProtocols,
  type GatewayProbeProtocol,
  type GatewayProtocolProbeResult,
} from '@/components/onboarding/byok/endpointProber';
import { ProviderIcon } from '@/components/ui/ProviderIcon';
import { openUrl } from '@/utils/urlOpener';
import { SiliconFlowLogo } from '@/components/ui/SiliconFlowLogo';
import { ModelCapabilityIcons } from '@/components/shared/ModelCapabilityIcons';
import {
  settingsQuietActiveSurfaceClassName,
  settingsQuietInteractiveRowClassName,
  settingsQuietRowBaseClassName,
} from './SettingsCommon';
import { SiliconFlowSection } from './SiliconFlowSection';
import { VendorApiKeySection } from './VendorApiKeySection';
import { ApiKeyField } from './ApiKeyField';
import { DeepSeekBalanceSection } from './DeepSeekBalanceSection';
import { DeepSeekCapabilities, type DeepSeekCapabilitySettings } from './DeepSeekCapabilities';
import { isOfficialDeepSeekVendor } from './deepSeekBalance';
import { OpenCodeGoUsageSection } from './OpenCodeGoUsageSection';
import { OpenCodeGoPlanQuotaSection } from './OpenCodeGoPlanQuotaSection';
import { isOpenCodeGoVendor } from '@/utils/opencodeGo';
import { VendorModelFetcher, supportsModelFetching } from './VendorModelFetcher';
import { ModelBatchManager } from './ModelBatchManager';
import { ShadApiEditModal } from './ShadApiEditModal';
import { OpenAICodexAccountSection } from './OpenAICodexAccountSection';
import { useVendorSettings } from './VendorSettingsContext';
import { convertProfileToApiConfig, getAllowedApiProtocolsForProviderType, normalizeApiProtocolForProviderType } from './modelConverters';
import {
  isOfficialHostForProvider,
  isOfficialMultiProtocolHost,
  PROVIDER_DEFAULT_BASE_URL,
  resolveOfficialNativeProtocol,
} from '@/utils/providerProtocolRegistry';
import { groupByModelFamily } from './modelFamily';
import type { ApiProtocol, ModelProfile, VendorConfig } from '@/types';
import { isOpenAICodexOAuthVendor } from '@/utils/vendorAuth';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { SettingsVirtualList, type SettingsVirtualItem } from './SettingsVirtualList';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { TECHNICAL_INPUT_PROPS } from '@/components/ui/shad/technicalInputProps';
import {
  getModelDisplayLabel,
  getProviderDisplayName,
  getVendorDisplayName,
  getVendorNotesDisplay,
} from './builtinVendorDisplay';
import {
  fromPromptCacheRoutingMode,
  GatewayProtocolProbeStatusRow,
  isEnteredCredential,
  localizeProtocolProbeError,
  resolveNextSupportsOpenAIResponsesFromProbe,
  resolveVendorSupportsOpenAIResponses,
  safeParseOrigin,
  toPromptCacheRoutingMode,
  vendorCredentialChange,
  vendorUrlChanges,
} from './vendorProtocolFormUtils';

function ReplacementSecret({ label, value, onChange, disabled, onRemove }: {
  label: string;
  value?: string;
  onChange: (value: string) => void;
  disabled: boolean;
  onRemove?: () => void;
}) {
  const { t } = useTranslation(['common', 'settings']);
  const [revealed, setRevealed] = useState(false);
  const id = React.useId();
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label className="break-all text-xs" htmlFor={id}>{label}</Label>
        {onRemove && (
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            className="shrink-0"
            onClick={onRemove}
          >
            {t('settings:vendor_panel.omit_credential')}
          </DsButton>
        )}
      </div>
      <ApiKeyField
        id={id}
        value={value ?? ''}
        onChange={event => onChange(event.target.value)}
        autoComplete="new-password"
        required
        revealed={revealed}
        canReveal={Boolean(value)}
        disabled={disabled}
        onToggle={() => setRevealed(prev => !prev)}
        showLabel={t('securePassword.showPassword')}
        hideLabel={t('securePassword.hidePassword')}
      />
    </div>
  );
}

// --- Save Status Indicator ---
type SaveStatus = 'idle' | 'saving' | 'saved' | 'failed';

const SaveIndicator: React.FC<{ status: SaveStatus }> = ({ status }) => {
  const { t } = useTranslation(['settings', 'common']);
  if (status === 'idle') return null;
  if (status === 'failed') {
    return <span role="alert" className="text-xs text-destructive">{t('settings:vendor_panel.base_url_save_failed')}</span>;
  }
  return (
    <span role="status" className="inline-flex items-center gap-1 text-xs text-muted-foreground ui-rise-in">
      {status === 'saving'
        ? <><Spinner aria-hidden className="h-3 w-3 animate-spin" />{t('common:saving')}</>
        : <><Check aria-hidden className="h-3 w-3 text-success" />{t('common:config_saved')}</>}
    </span>
  );
};

// --- 内联编辑折叠容器 ---
// grid-template-rows 0fr→1fr 做高度动画（样式见 settings.css .settings-inline-editor）。
// 收起时缓存最后一次内容并延迟卸载，保证有完整退场动画；内容仅在打开后挂载，避免列表常驻 N 份表单。
const INLINE_EDITOR_MOTION_MS = 400;

const InlineEditorCollapse: React.FC<{
  open: boolean;
  children: React.ReactNode;
  className?: string;
  fill?: boolean;
}> = ({ open, children, className, fill = false }) => {
  const [shouldRender, setShouldRender] = useState(open);
  // 首帧以 open=true 挂载时（编辑器宿主按需挂载的场景），先渲染收起态，
  // 下一帧再翻开 data-open，让 0fr→1fr 高度动画照常播放。
  const [entered, setEntered] = useState(!open);
  const lastChildrenRef = useRef<React.ReactNode>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const hasChildren = children != null && children !== false;
  if (hasChildren) {
    lastChildrenRef.current = children;
  }
  // render-phase update：展开的首帧就挂载内容，让高度动画从第一帧开始
  if (open && !shouldRender) {
    setShouldRender(true);
  }

  useLayoutEffect(() => {
    if (!entered) {
      const raf = requestAnimationFrame(() => setEntered(true));
      return () => cancelAnimationFrame(raf);
    }
  }, [entered]);

  const visualOpen = open && entered;
  useLayoutEffect(() => {
    rootRef.current?.toggleAttribute('inert', !open);
  }, [open]);

  useEffect(() => {
    if (open) {
      // 展开完成后若编辑区超出视口，轻推滚动到可见位置
      const timer = setTimeout(() => {
        rootRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }, INLINE_EDITOR_MOTION_MS);
      return () => clearTimeout(timer);
    }
    const timer = setTimeout(() => {
      setShouldRender(false);
      lastChildrenRef.current = null;
    }, INLINE_EDITOR_MOTION_MS);
    return () => clearTimeout(timer);
  }, [open]);

  return (
    <div
      ref={rootRef}
      className={cn('settings-inline-editor', className)}
      data-open={visualOpen ? 'true' : 'false'}
      aria-hidden={!visualOpen}
    >
      <div className={cn('settings-inline-editor-clip', fill && 'h-full')}>
        <div className={cn('settings-inline-editor-body', fill && 'h-full min-h-0')}>
          {shouldRender ? (hasChildren ? children : lastChildrenRef.current) : null}
        </div>
      </div>
    </div>
  );
};

// floating 态自绘 fixed 遮罩 dialog 的 Escape 栈（与 DsDialog/shad Dialog 同语义：
// 仅栈顶实例响应，多层浮层一次只关最上层）
const floatingEditorEscapeStack: symbol[] = [];

const ResponsiveInlineEditorHost: React.FC<{
  floating: boolean;
  testId: string;
  surfaceTestId: string;
  ariaLabel: string;
  onDismiss?: () => void;
  children: React.ReactNode;
}> = ({ floating, testId, surfaceTestId, ariaLabel, onDismiss, children }) => {
  const placeholderRef = useRef<HTMLDivElement | null>(null);
  const [host] = useState<HTMLDivElement | null>(() =>
    typeof document === 'undefined' ? null : document.createElement('div')
  );
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  // Keep one portal target for the lifetime of the form. Moving that target preserves
  // ShadApiEditModal's local draft state while escaping transformed/contained ancestors.
  useLayoutEffect(() => {
    if (!host) return;
    const target = floating ? document.body : placeholderRef.current;
    target?.appendChild(host);
  }, [floating, host]);

  useLayoutEffect(() => () => host?.remove(), [host]);

  // floating 态是自绘 role="dialog"（非 Radix，无 data-state="open"），
  // androidBackCoordinator 的 Radix Escape 兜底匹配不到——必须显式注册
  // overlay 级返回 handler + Escape，否则中屏按返回键会穿透到底层导航。
  const floatingEscapeTokenRef = useRef<symbol | null>(null);
  useEffect(() => {
    if (!floating) return;
    const token = Symbol('responsive-inline-editor-esc');
    floatingEscapeTokenRef.current = token;
    floatingEditorEscapeStack.push(token);
    const unregisterBack = registerBackHandler(() => {
      onDismissRef.current?.();
      return true;
    }, BACK_PRIORITY.overlay);
    return () => {
      const index = floatingEditorEscapeStack.indexOf(token);
      if (index >= 0) floatingEditorEscapeStack.splice(index, 1);
      if (floatingEscapeTokenRef.current === token) floatingEscapeTokenRef.current = null;
      unregisterBack();
    };
  }, [floating]);

  useEventRegistry(
    floating
      ? [
          {
            target: 'document',
            type: 'keydown',
            listener: (rawEvent) => {
              const e = rawEvent as KeyboardEvent;
              if (e.key !== 'Escape' || e.defaultPrevented) return;
              const token = floatingEscapeTokenRef.current;
              if (!token || floatingEditorEscapeStack[floatingEditorEscapeStack.length - 1] !== token) return;
              onDismissRef.current?.();
            },
          },
        ]
      : [],
    [floating],
  );

  const content = (
    <div
      data-testid={testId}
      role={floating ? 'dialog' : undefined}
      aria-modal={floating ? true : undefined}
      aria-label={floating ? ariaLabel : undefined}
      className={cn(
        floating &&
          'fixed inset-0 z-overlay flex min-h-0 items-start justify-center bg-black/40 p-4 sm:py-8'
      )}
    >
      <div
        data-testid={surfaceTestId}
        className={cn(
          floating &&
            'relative z-modal h-[min(760px,calc(100dvh-2rem))] min-h-0 w-full max-w-[672px] overflow-hidden rounded-lg border border-border/60 bg-background shadow-2xl sm:h-[min(760px,calc(100dvh-4rem))]'
        )}
      >
        {children}
      </div>
    </div>
  );

  return (
    <div ref={placeholderRef}>
      {host ? createPortal(content, host) : content}
    </div>
  );
};

// --- Helpers ---

const normalizeBaseUrl = (url: string) => url.trim().replace(/\/+$/, '');

export const getProviderWebsiteUrl = (providerType?: string | null): string | null => {
  if (!providerType) return null;
  const map: Record<string, string> = {
    siliconflow: 'https://cloud.siliconflow.cn/i/deadXN1B',
    deepseek: 'https://deepseek.com',
    qwen: 'https://bailian.console.aliyun.com',
    zhipu: 'https://open.bigmodel.cn',
    doubao: 'https://www.volcengine.com/product/doubao',
    minimax: 'https://platform.minimaxi.com',
    moonshot: 'https://platform.moonshot.cn',
    openai: 'https://platform.openai.com',
    opencode_go: 'https://opencode.ai/go',
    openai_codex: 'https://chatgpt.com',
    gemini: 'https://aistudio.google.com',
    anthropic: 'https://console.anthropic.com',
    google: 'https://aistudio.google.com',
    nvidia: 'https://build.nvidia.com/nim',
    mimo: 'https://platform.xiaomimimo.com',
  };
  return map[providerType.toLowerCase()] || null;
};

// --- Component ---

interface VendorDetailPanelProps {
  scrollElement?: HTMLElement | null;
  deepseekCapabilities?: DeepSeekCapabilitySettings;
}

export const VendorDetailPanel: React.FC<VendorDetailPanelProps> = ({ scrollElement = null, deepseekCapabilities }) => {
  const { t } = useTranslation(['settings', 'common']);
  const { isXl } = useBreakpoint();
  const {
    selectedVendor,
    selectedVendorModels,
    selectedVendorIsSiliconflow,
    vendorBusy,
    vendorSaving,
    isEditingVendor,
    vendorFormData,
    setVendorFormData,
    testingApi,
    handleStartEditVendor,
    handleCancelEditVendor,
    handleSaveEditVendor,
    handleDeleteVendor,
    handleSaveVendorBaseUrl,
    handleSaveVendorApiKey,
    handleClearVendorApiKey,
    handleOpenModelEditor,
    inlineEditState,
    setInlineEditState,
    handleSaveInlineEdit,
    isAddingNewModel,
    handleAddModelInline,
    handleCancelAddModel,
    handleToggleModelProfile,
    handleDeleteModelProfile,
    handleToggleFavorite,
    testApiConnection,
    handleSiliconFlowConfig,
    handleBatchCreateConfigs,
    handleBatchConfigsCreated,
    onAddVendorModels,
    modelLibrary,
    isSmallScreen,
    closeMobileVendorDetail,
  } = useVendorSettings();
  const usePanelModelEditor = isSmallScreen || !isXl;
  const useResponsiveInlineDialog = !isSmallScreen && !isXl;

  const inlineTrigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (inlineEditState || vendorBusy || !inlineTrigger.current) return;
    const trigger = inlineTrigger.current;
    inlineTrigger.current = null;
    const active = trigger.ownerDocument.activeElement;
    // The outgoing form remains mounted and inert for its exit animation.
    // Restore focus only if it hasn't moved to a different part of the page.
    if (trigger.isConnected && (active === trigger.ownerDocument.body || active?.closest('.settings-inline-editor[inert]'))) {
      trigger.focus({ preventScroll: true });
    }
  }, [inlineEditState, vendorBusy]);

  const fieldPrefix = React.useId();
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [baseUrlSaveStatus, setBaseUrlSaveStatus] = useState<SaveStatus>('idle');
  const [connectionExpanded, setConnectionExpanded] = useState(false);
  const [collapsedFamilies, setCollapsedFamilies] = useState<Set<string>>(new Set());
  const [probingProtocols, setProbingProtocols] = useState(false);
  const [protocolProbeResult, setProtocolProbeResult] = useState<GatewayProtocolProbeResult | null>(null);
  const [, setEditProtocolManuallySelected] = useState(false);
  const editProtocolManuallySelectedRef = useRef(false);
  const updateEditProtocolManuallySelected = (next: boolean) => {
    editProtocolManuallySelectedRef.current = next;
    setEditProtocolManuallySelected(next);
  };
  const editLastValidOriginRef = useRef<string | null>(safeParseOrigin(selectedVendor?.baseUrl));
  const reentryRef = useRef<HTMLDivElement>(null);
  const quickEditUrl = useRef<string | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);
  // 获取模型列表：桌面/移动端统一为模型列表上方的内联卡片（不使用弹层）
  const [isModelFetcherOpen, setIsModelFetcherOpen] = useState(false);
  const modelFetcherId = React.useId();
  const importRequest = modelLibrary?.importRequest ?? 0;
  const [managingModels, setManagingModels] = useState(false);
  const manageTrigger = useRef<HTMLButtonElement>(null);
  const addModelTrigger = useRef<HTMLButtonElement>(null);
  const returnToManage = useRef(false);
  useLayoutEffect(() => {
    if (managingModels || !returnToManage.current) return;
    returnToManage.current = false;
    (manageTrigger.current ?? addModelTrigger.current)?.focus();
  }, [managingModels]);
  // P0-5 移动端删除行内二次确认：记录当前处于「再点一次确认」态的目标（供应商 / 模型）
  const [confirmingDelete, setConfirmingDelete] = useState<
    { type: 'vendor'; vendor: VendorConfig } | { type: 'model'; profile: ModelProfile } | null
  >(null);
  const confirmingDeleteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 性能（AX 每帧税 ∝ 挂载节点数）：次要操作按钮（收藏/测试/删除）在悬停
  // 桌面上本就 opacity-0 直到卡片 hover，因此推迟到首次 hover/聚焦再挂载，
  // 视觉无差；触屏/窄屏这些按钮常显，不推迟。
  const [warmActionCards, setWarmActionCards] = useState<Set<string>>(() => new Set());
  const warmCardActions = useCallback((profileId: string) => {
    setWarmActionCards((prev) => {
      if (prev.has(profileId)) return prev;
      const next = new Set(prev);
      next.add(profileId);
      return next;
    });
  }, []);
  const deferHoverActions = useMemo(() => {
    if (isSmallScreen) return false;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(hover: hover) and (pointer: fine) and (min-width: 768px)').matches;
  }, [isSmallScreen]);
  // 内联编辑宿主按需挂载：编辑关闭后保留一个动画周期再卸载，退场动画不丢
  const [lingeringEditorId, setLingeringEditorId] = useState<string | null>(null);
  const prevInlineEditIdRef = useRef<string | null>(null);
  useEffect(() => {
    const current = !isAddingNewModel ? inlineEditState?.profileId ?? null : null;
    const prev = prevInlineEditIdRef.current;
    prevInlineEditIdRef.current = current;
    if (prev && prev !== current) {
      // 关闭或切换到别的卡：旧宿主保留一个动画周期播完退场
      setLingeringEditorId(prev);
      const timer = setTimeout(() => setLingeringEditorId(null), INLINE_EDITOR_MOTION_MS + 80);
      return () => clearTimeout(timer);
    }
  }, [inlineEditState?.profileId, isAddingNewModel]);
  const isCodexOAuthVendor = isOpenAICodexOAuthVendor(selectedVendor);
  const usesNoApiKey =
    selectedVendor?.authMode === 'none' || selectedVendor?.noApiKey === true;

  // 进入确认态后 4 秒未再次点击则自动复位，避免误触残留
  const armConfirmingDelete = (target: NonNullable<typeof confirmingDelete>) => {
    setConfirmingDelete(target);
    if (confirmingDeleteTimerRef.current) clearTimeout(confirmingDeleteTimerRef.current);
    confirmingDeleteTimerRef.current = setTimeout(() => setConfirmingDelete(null), 4000);
  };

  const resetConfirmingDelete = () => {
    setConfirmingDelete(null);
    if (confirmingDeleteTimerRef.current) {
      clearTimeout(confirmingDeleteTimerRef.current);
      confirmingDeleteTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      if (confirmingDeleteTimerRef.current) clearTimeout(confirmingDeleteTimerRef.current);
    };
  }, []);

  // 判断连接是否已配置（有 baseUrl 且有 apiKey，或 noApiKey 模式）
  const isConnectionConfigured = useMemo(() => {
    if (!selectedVendor) return false;
    const hasUrl = !!(selectedVendor.baseUrl?.trim());
    if (isCodexOAuthVendor) return true;
    if (usesNoApiKey) return hasUrl;
    const hasKey = Boolean(
      selectedVendor.apiKey?.trim()
      || selectedVendor.apiKeys?.some(key => key.trim())
    );
    return hasUrl && hasKey;
  }, [selectedVendor, isCodexOAuthVendor, usesNoApiKey]);

  // 模型按家族分组（GPT-4 / Claude Opus / Gemini 2.5 …）
  const familyGroups = useMemo(
    () => groupByModelFamily(selectedVendorModels, ({ api }) => api.model),
    [selectedVendorModels],
  );
  // 仅当存在 2 个及以上家族时才分组渲染；否则维持扁平避免噪声
  const shouldGroupByFamily = familyGroups.length >= 2;

  // 切换供应商时重置状态
  useEffect(() => {
    setBaseUrlDraft(selectedVendor?.baseUrl || '');
    setBaseUrlSaveStatus('idle');
    // 已配置的供应商默认收起连接区，未配置的默认展开
    setConnectionExpanded(!isConnectionConfigured);
    // 切换供应商时折叠状态归零（默认全展开）
    setCollapsedFamilies(new Set());
    setIsModelFetcherOpen(false);
    setManagingModels(false);
    setConfirmingDelete(null);
  }, [selectedVendor?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (importRequest > 0) {
      setManagingModels(false);
      setIsModelFetcherOpen(true);
    }
  }, [selectedVendor?.id, importRequest]);

  // baseUrl 变化时同步 draft（外部更新）
  useEffect(() => {
    setBaseUrlDraft(selectedVendor?.baseUrl || '');
  }, [selectedVendor?.baseUrl]);

  useEffect(() => {
    if (baseUrlSaveStatus !== 'saved') return;
    const timer = setTimeout(() => setBaseUrlSaveStatus('idle'), 2000);
    return () => clearTimeout(timer);
  }, [baseUrlSaveStatus]);

  // 清理进行中的协议探测
  useEffect(() => {
    return () => {
      if (probeAbortRef.current) {
        probeAbortRef.current.abort();
        probeAbortRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (probeAbortRef.current) {
      probeAbortRef.current.abort();
      probeAbortRef.current = null;
    }
    setProbingProtocols(false);
    setProtocolProbeResult(null);
  }, [selectedVendor?.id, selectedVendor?.providerType, isEditingVendor, vendorFormData.baseUrl]);

  useEffect(() => {
    const pending = isEditingVendor && quickEditUrl.current;
    updateEditProtocolManuallySelected(!pending && Boolean(selectedVendor?.apiProtocol));
    editLastValidOriginRef.current = safeParseOrigin(pending || selectedVendor?.baseUrl);
    if (pending) reentryRef.current?.querySelector('input')?.focus();
    quickEditUrl.current = null;
  }, [selectedVendor?.id, selectedVendor?.baseUrl, selectedVendor?.apiProtocol, isEditingVendor]);

  const handleBaseUrlSave = useCallback(async () => {
    if (!selectedVendor) return;
    const normalized = normalizeBaseUrl(baseUrlDraft);
    if (!normalized) {
      showGlobalNotification('error', t('settings:vendor_modal.validation_base_url'));
      setBaseUrlDraft(selectedVendor.baseUrl || '');
      return;
    }
    if (normalizeBaseUrl(selectedVendor.baseUrl || '') === normalized) {
      return;
    }
    if (vendorCredentialChange(selectedVendor, normalized)) {
      // The quick editor saves on blur. Keep the new address as a draft
      // and submit it only when the user has entered the new credentials.
      setBaseUrlDraft(selectedVendor.baseUrl);
      quickEditUrl.current = normalized;
      handleStartEditVendor({
        ...selectedVendor,
        ...vendorUrlChanges(selectedVendor, selectedVendor, normalized),
      });
      return;
    }
    setBaseUrlSaveStatus('saving');
    try {
      const saved = await handleSaveVendorBaseUrl(selectedVendor.id, normalized);
      setBaseUrlSaveStatus(saved === false ? 'failed' : 'saved');
    } catch {
      setBaseUrlSaveStatus('failed');
    }
  }, [selectedVendor, baseUrlDraft, handleSaveVendorBaseUrl, handleStartEditVendor, t]);

  if (!selectedVendor) {
    return (
      <div className="rounded-2xl bg-muted px-4 py-6 text-sm text-muted-foreground">
        {t('settings:vendor_panel.create_vendor_cta')}
      </div>
    );
  }

  const providerLabel = getProviderDisplayName(selectedVendor.providerType, t);
  const vendorDisplayName = getVendorDisplayName(selectedVendor, providerLabel, t);
  const vendorNotesDisplay = getVendorNotesDisplay(selectedVendor, t);
  const baseUrlPlaceholder =
    PROVIDER_DEFAULT_BASE_URL[selectedVendor.providerType] ?? 'https://api.openai.com/v1';
  const activeVendorProtocol = normalizeApiProtocolForProviderType(
    selectedVendor.apiProtocol,
    selectedVendor.providerType,
    {
      baseUrl: selectedVendor.baseUrl,
      supportsOpenAIResponses: selectedVendor.supportsOpenAIResponses,
    },
  );
  const editBaseUrl = vendorFormData.baseUrl ?? '';
  const change = isEditingVendor ? vendorCredentialChange(selectedVendor, editBaseUrl) : null;
  const editOfficialNativeProtocol = isEditingVendor
    ? resolveOfficialNativeProtocol(editBaseUrl)
    : undefined;
  const vendorProtocolOptions = editOfficialNativeProtocol
    ? [editOfficialNativeProtocol]
    : getAllowedApiProtocolsForProviderType(selectedVendor.providerType);
  const editEffectiveProtocol = normalizeApiProtocolForProviderType(
    vendorFormData.apiProtocol ?? selectedVendor.apiProtocol,
    selectedVendor.providerType,
    {
      baseUrl: editBaseUrl,
      supportsOpenAIResponses:
        vendorFormData.supportsOpenAIResponses ?? selectedVendor.supportsOpenAIResponses,
    },
  );
  const normalizedEditProvider = (selectedVendor.providerType ?? '').trim().toLowerCase();
  const trimmedEditBaseUrl = editBaseUrl.trim();
  const showEditProtocolProbe =
    !editOfficialNativeProtocol &&
    vendorProtocolOptions.length > 1 &&
    (normalizedEditProvider === 'custom' ||
      normalizedEditProvider === 'general' ||
      (trimmedEditBaseUrl !== '' &&
        !isOfficialHostForProvider(selectedVendor.providerType, trimmedEditBaseUrl)));
  const showEditOfficialAutoPathHint = isOfficialMultiProtocolHost(
    selectedVendor.providerType,
    editBaseUrl || selectedVendor.baseUrl,
  );
  const showEditPromptCacheKeyControl =
    editEffectiveProtocol === 'openai_chat_completions' ||
    editEffectiveProtocol === 'openai_responses';

  const handleSaveEditVendorWithProbeAbort = () => {
    const fields = reentryRef.current?.querySelectorAll('input');
    if (fields) Array.from(fields).find(input => !isEnteredCredential(input.value))?.focus();
    if (probeAbortRef.current) {
      probeAbortRef.current.abort();
      probeAbortRef.current = null;
    }
    setProbingProtocols(false);
    void handleSaveEditVendor();
  };

  const handleProbeEditProtocols = async () => {
    if (!trimmedEditBaseUrl) return;
    if (probeAbortRef.current) {
      probeAbortRef.current.abort();
      probeAbortRef.current = null;
    }
    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbingProtocols(true);
    try {
      const isTauriRuntime =
        typeof window !== 'undefined' &&
        Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
      const targetOrigin = safeParseOrigin(trimmedEditBaseUrl);
      const savedOrigin = safeParseOrigin(selectedVendor.baseUrl);
      const isSameOriginAsSavedVendor =
        targetOrigin !== null && targetOrigin === savedOrigin;
      const probeSource = isSameOriginAsSavedVendor ? selectedVendor : vendorFormData;
      const probeApiKey = usesNoApiKey || !targetOrigin || (isSameOriginAsSavedVendor && isTauriRuntime)
        ? ''
        : [probeSource.apiKey, ...(probeSource.apiKeys ?? [])].find(isEnteredCredential)?.trim() ?? '';
      const probeVendorId =
        !usesNoApiKey && isSameOriginAsSavedVendor && probeApiKey === '' && selectedVendor.id
          ? selectedVendor.id
          : undefined;
      const result = await probeGatewayProtocols(trimmedEditBaseUrl, probeApiKey, {
        signal: controller.signal,
        ...(probeVendorId ? { vendorId: probeVendorId } : {}),
      });
      if (controller.signal.aborted || probeAbortRef.current !== controller) return;
      setProtocolProbeResult(result);
      setVendorFormData(prev => {
        const prevBaseUrl = prev.baseUrl ?? selectedVendor.baseUrl;
        const nextSupportsOpenAIResponses = resolveNextSupportsOpenAIResponsesFromProbe(
          result,
          prev.supportsOpenAIResponses ?? selectedVendor.supportsOpenAIResponses,
        );
        const shouldApplyRecommended =
          !editProtocolManuallySelectedRef.current && result.supportedProtocols.length > 0;
        const nextProtocol = shouldApplyRecommended
          ? normalizeApiProtocolForProviderType(
              result.recommendedProtocol,
              selectedVendor.providerType,
              {
                baseUrl: prevBaseUrl,
                supportsOpenAIResponses: nextSupportsOpenAIResponses,
              },
            )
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

  const handleSelectEditProbedProtocol = (protocol: GatewayProbeProtocol) => {
    updateEditProtocolManuallySelected(true);
    setVendorFormData(prev => {
      const nextBaseUrl = prev.baseUrl ?? selectedVendor.baseUrl;
      const nextSupports =
        protocol === 'openai_responses'
          ? true
          : (protocolProbeResult
              ? resolveNextSupportsOpenAIResponsesFromProbe(
                  protocolProbeResult,
                  prev.supportsOpenAIResponses ?? selectedVendor.supportsOpenAIResponses,
                )
              : (prev.supportsOpenAIResponses ?? selectedVendor.supportsOpenAIResponses));
      const nextProtocol = normalizeApiProtocolForProviderType(protocol, selectedVendor.providerType, {
        baseUrl: nextBaseUrl,
        supportsOpenAIResponses: nextSupports,
      });
      return {
        ...prev,
        apiProtocol: nextProtocol,
        supportsOpenAIResponses: nextSupports,
      };
    });
  };

  const renderModelCard = ({ profile, api }: (typeof selectedVendorModels)[number]) => {
    const isEditing = !isAddingNewModel && inlineEditState?.profileId === profile.id;

    const handleEditClick = (event: React.MouseEvent<HTMLButtonElement>) => {
      // 移动端走三屏右侧面板；中等宽度走居中 Dialog，避免双侧栏把内联表单压窄。
      // 只有 >= xl 的宽桌面才在模型卡片内展开编辑器。
      if (usePanelModelEditor) {
        if (isAddingNewModel) handleCancelAddModel();
        setInlineEditState(null);
        handleOpenModelEditor(selectedVendor, profile);
        return;
      }
      if (isEditing) {
        setInlineEditState(null);
      } else {
        if (isAddingNewModel) handleCancelAddModel();
        inlineTrigger.current = event.currentTarget;
        const editApi = convertProfileToApiConfig(profile, selectedVendor);
        setInlineEditState({ profileId: profile.id, api: { ...editApi, apiProtocol: profile.apiProtocol ?? undefined } });
      }
    };

    const isReadOnly = !!(api.isBuiltin && api.isReadOnly);
    // 只读行的尾部开关禁用，逆向 Tab 无法靠它提前挂载操作。
    const secondaryActionsMounted = isReadOnly || !deferHoverActions || warmActionCards.has(profile.id);
    const warmThisCard = deferHoverActions && !secondaryActionsMounted
      ? () => warmCardActions(profile.id)
      : undefined;

    return (
      <div
        key={profile.id}
        onPointerEnter={warmThisCard}
        onFocusCapture={warmThisCard}
        className={cn(
          "group/card relative border border-transparent",
          isEditing
            ? cn(settingsQuietRowBaseClassName, settingsQuietActiveSurfaceClassName)
            : settingsQuietInteractiveRowClassName
        )}>
        {/* 卡片头部 */}
        <div className="@container/model-row p-3">
          <div className="flex flex-wrap items-center gap-3 @[480px]/model-row:flex-nowrap">
            <ProviderIcon modelId={api.model} size={20} showTooltip={false} />
            <div className="flex-1 min-w-0 space-y-0.5">
              <div className="flex items-center gap-2">
                <span className="min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">{getModelDisplayLabel(profile.label || api.name, t)}</span>
                {!api.enabled && <span className="text-2xs px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground whitespace-nowrap shrink-0">{t('settings:status.disabled')}</span>}
                {isReadOnly && <span className="text-2xs px-1.5 py-0.5 rounded-full bg-primary/10 text-primary whitespace-nowrap shrink-0">{t('settings:api_config.badge_builtin_free')}</span>}
              </div>
              <div className="flex items-center gap-1.5">
                <span className="min-w-0 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{api.model}</span>
                <ModelCapabilityIcons
                  isMultimodal={profile.isMultimodal}
                  isReasoning={profile.isReasoning}
                  isEmbedding={profile.isEmbedding}
                  isReranker={profile.isReranker}
                  supportsTools={profile.supportsTools}
                  size="xs"
                  className="shrink-0 !flex-nowrap"
                />
              </div>
            </div>

            {/* 操作区域：编辑 + 次要操作 + 开关（开关在最右） */}
            <div
              role="group"
              aria-label={getModelDisplayLabel(profile.label || api.name, t)}
              className="flex w-full shrink-0 flex-wrap items-center justify-end gap-1.5 @[480px]/model-row:w-auto"
            >
              {/* 常驻编辑按钮先获得焦点，首次 Tab 即可继续访问刚挂载的操作。 */}
              <DsButton
                size="sm"
                variant={isEditing ? "outline" : "ghost"}
                iconOnly
                onClick={handleEditClick}
                aria-expanded={usePanelModelEditor ? undefined : isEditing}
                disabled={vendorBusy}
                title={isEditing ? t('common:actions.close') : t('common:actions.edit')}
                className="max-sm:!h-11 max-sm:!w-11 [@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!min-w-11"
              >
                {isEditing ? <CaretUp className="h-3.5 w-3.5" /> : <PencilSimple className="h-3.5 w-3.5" />}
              </DsButton>
              {/* 次要操作：桌面 hover 时显示；触屏/窄屏无 hover，常显（否则收藏/删除在移动端不可达）。
                  测试连接与收藏/删除/编辑平级常显——移动端编辑器已无底栏，测试入口只在卡片上 */}
              <div className="flex items-center gap-0.5 opacity-0 group-hover/card:opacity-100 group-focus-within/card:opacity-100 group-focus-within/card:transition-none max-md:opacity-100 [@media(pointer:coarse)]:opacity-100 transition-opacity duration-150">
                {!secondaryActionsMounted ? (
                  /* 冷态占位：宽度 = 3 个 w-7 按钮 + 2 个 gap-0.5，首次 hover 挂载真身，无布局跳动 */
                  <div className="h-7 w-[88px]" aria-hidden="true" />
                ) : (
                <>
                <DsButton
                  size="sm"
                  variant="ghost"
                  iconOnly
                  className={cn('max-sm:!h-11 max-sm:!w-11 [@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!min-w-11', profile.isFavorite && "text-warning opacity-100")}
                  onClick={() => handleToggleFavorite(profile)}
                  disabled={vendorBusy}
                  title={t('settings:api_config.toggle_favorite')}
                  aria-label={t('settings:api_config.toggle_favorite')}
                  aria-pressed={Boolean(profile.isFavorite)}
                >
                  <Star className="h-3.5 w-3.5" weight={profile.isFavorite ? 'fill' : 'regular'} />
                </DsButton>
                <DsButton
                  size="sm"
                  variant="ghost"
                  iconOnly
                  className="max-sm:!h-11 max-sm:!w-11 [@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!min-w-11"
                  onClick={() => void testApiConnection(api)}
                  disabled={testingApi === api.id || vendorBusy}
                  title={t('settings:api_config.test_button')}
                  aria-label={t('settings:api_config.test_button')}
                >
                  {testingApi === api.id ? <Spinner className="h-3.5 w-3.5 animate-spin" /> : <Pulse className="h-3.5 w-3.5" />}
                </DsButton>

                {/* 删除：桌面触发全局确认对话框；移动端改行内二次确认（P0-5，弹层契约） */}
                {!isReadOnly ? (
                  isSmallScreen && confirmingDelete?.type === 'model' && confirmingDelete.profile.id === profile.id ? (
                    <DsButton
                      size="sm"
                      variant="danger"
                      disabled={vendorBusy}
                      className="min-h-11 shrink-0 whitespace-nowrap sm:min-h-0 [@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!min-w-11"
                      onClick={() => {
                        resetConfirmingDelete();
                        handleDeleteModelProfile(confirmingDelete.profile, { skipConfirm: true });
                      }}
                    >
                      <Trash className="h-3.5 w-3.5" />
                      {t('common:actions.confirm_delete')}
                    </DsButton>
                  ) : (
                    <DsButton
                      size="sm"
                      variant="ghost"
                      iconOnly
                      disabled={vendorBusy}
                      title={t('common:actions.delete')}
                      aria-label={t('common:actions.delete')}
                      className="text-muted-foreground hover:text-destructive max-sm:!h-11 max-sm:!w-11 [@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!min-w-11"
                      onClick={() => {
                        if (isSmallScreen) {
                          armConfirmingDelete({ type: 'model', profile });
                          return;
                        }
                        handleDeleteModelProfile(profile);
                      }}
                    >
                      <Trash className="h-3.5 w-3.5" />
                    </DsButton>
                  )
                ) : (
                  /* 占位：保持对齐（窄屏无需占位） */
                  <div className="h-7 w-7 shrink-0 max-md:hidden" />
                )}
                </>
                )}
              </div>
              {/* 开关：最右 */}
              <Switch
                checked={api.enabled}
                aria-label={getModelDisplayLabel(profile.label || api.name, t) || api.model}
                onCheckedChange={value => handleToggleModelProfile(profile, value)}
                disabled={isReadOnly || vendorBusy}
              />
            </div>
          </div>
        </div>

        {/* 内联编辑区：宿主按需挂载（编辑中/退场动画期），列表静止时不为每卡常驻编辑器骨架 */}
        {!isSmallScreen && (isEditing || lingeringEditorId === profile.id) && (
          <ResponsiveInlineEditorHost
            floating={isEditing && useResponsiveInlineDialog}
            testId={`responsive-inline-model-editor-${profile.id}`}
            surfaceTestId={`responsive-inline-model-editor-surface-${profile.id}`}
            ariaLabel={getModelDisplayLabel(profile.label || api.name, t)}
            onDismiss={() => setInlineEditState(null)}
          >
            <InlineEditorCollapse
              open={isEditing}
              className={cn(isEditing && useResponsiveInlineDialog && 'h-full')}
              fill={isEditing && useResponsiveInlineDialog}
            >
              {isEditing && inlineEditState && (
                <div className={cn(
                  'px-3 pb-3 pt-1',
                  useResponsiveInlineDialog && 'h-full p-3'
                )}>
                  <ShadApiEditModal
                    key={inlineEditState.profileId}
                    api={inlineEditState.api}
                    onSave={async (editedApi) => {
                      await handleSaveInlineEdit(editedApi);
                    }}
                    onCancel={() => setInlineEditState(null)}
                    hideConnectionFields
                    lockedVendorInfo={{
                      name: vendorDisplayName,
                      baseUrl: selectedVendor.baseUrl,
                      providerType: selectedVendor.providerType,
                      apiProtocol: selectedVendor.apiProtocol,
                    }}
                    embeddedMode={true}
                  />
                </div>
              )}
            </InlineEditorCollapse>
          </ResponsiveInlineEditorHost>
        )}
      </div>
    );
  };

  const manageButton = modelLibrary && modelLibrary.profiles.length > 0 && (
    <DsButton
      ref={manageTrigger}
      variant="ghost"
      size="sm"
      className="[@media(pointer:coarse)]:!min-h-12"
      disabled={vendorBusy || !!inlineEditState || isAddingNewModel}
      onClick={() => setManagingModels(true)}
    >
      <Checks className="h-4 w-4" />
      {t('settings:model_management.manage')}
    </DsButton>
  );
  const shouldVirtualizeModels = (
    !managingModels &&
    selectedVendorModels.length > 8
    && Boolean(scrollElement)
    && !inlineEditState
    && !isAddingNewModel
  );
  const virtualModelItems: SettingsVirtualItem[] = [];

  if (shouldVirtualizeModels) {
    if (shouldGroupByFamily) {
      familyGroups.forEach((group) => {
        const isCollapsed = collapsedFamilies.has(group.family.id);
        virtualModelItems.push({
          key: `family:${group.family.id}`,
          estimateSize: 56,
          render: () => (
            <DsButton
              key={`family:${group.family.id}`}
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setCollapsedFamilies((prev) => {
                  const next = new Set(prev);
                  if (next.has(group.family.id)) next.delete(group.family.id);
                  else next.add(group.family.id);
                  return next;
                });
              }}
              className={cn(
                'mt-3 !h-auto w-full justify-between gap-3 !border-0 px-4 py-3 text-left font-normal transition-colors hover:bg-muted/30',
                isCollapsed ? 'rounded-2xl bg-muted' : 'rounded-none rounded-t-2xl bg-muted',
              )}
              aria-expanded={!isCollapsed}
            >
              <div className="flex min-w-0 items-baseline gap-2">
                <span className="truncate text-sm font-medium text-foreground">{group.family.label}</span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground/60">{group.items.length}</span>
              </div>
              <span className="shrink-0 text-muted-foreground" aria-hidden="true">
                {isCollapsed ? <CaretDown className="h-4 w-4" /> : <CaretUp className="h-4 w-4" />}
              </span>
            </DsButton>
          ),
        });

        if (!isCollapsed) {
          group.items.forEach((item, index) => {
            const isLast = index === group.items.length - 1;
            virtualModelItems.push({
              key: `model:${item.profile.id}`,
              estimateSize: 78,
              render: () => (
                <div
                  key={`model:${item.profile.id}`}
                  role="listitem"
                  aria-posinset={index + 1}
                  aria-setsize={group.items.length}
                  className={cn(
                    'bg-muted px-2 pt-1',
                    isLast && 'mb-3 rounded-b-2xl pb-2',
                  )}
                >
                  {renderModelCard(item)}
                </div>
              ),
            });
          });
        }
      });
    } else {
      selectedVendorModels.forEach((item, index) => {
        virtualModelItems.push({
          key: `model:${item.profile.id}`,
          estimateSize: 78,
          render: () => (
            <div
              key={`model:${item.profile.id}`}
              role="listitem"
              aria-posinset={index + 1}
              aria-setsize={selectedVendorModels.length}
              className="pb-3"
            >
              {renderModelCard(item)}
            </div>
          ),
        });
      });
    }
  }

  return (
    <>
      {/* 供应商头部 */}
      <div className="w-full">
        <div className="mb-5 flex flex-col gap-2">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            {/* 移动端顶栏已显示供应商名（Settings.tsx 面包屑），页内名称行不再重复 */}
            {!isSmallScreen && (
            <div className="flex items-center gap-2 min-w-0">
              {selectedVendorIsSiliconflow && <SiliconFlowLogo className="h-5" />}
              {isCodexOAuthVendor && (
                <span
                  data-testid={`vendor-detail-icon-${selectedVendor.id}`}
                  className="inline-flex shrink-0 items-center justify-center"
                >
                  <ProviderIcon
                    modelId={selectedVendor.providerType || selectedVendor.name || ''}
                    size={18}
                    showTooltip={false}
                  />
                </span>
              )}
              <h3 className="min-w-0 text-base font-semibold text-foreground [overflow-wrap:anywhere]">
                {vendorDisplayName}
              </h3>
              {selectedVendorIsSiliconflow && (
                <Badge variant="default" className="bg-primary/10 text-primary border-primary/20 text-2xs px-1.5 py-0 shrink-0">
                  {t('settings:api.modal.capabilities.recommended')}
                </Badge>
              )}
              {(() => {
                const websiteUrl = selectedVendor.websiteUrl || getProviderWebsiteUrl(selectedVendor.providerType);
                return websiteUrl ? (
                  <DsButton
                    size="sm"
                    variant="ghost"
                    iconOnly
                    className="opacity-60 hover:opacity-100 max-sm:!h-11 max-sm:!w-11 [@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!min-w-11"
                    onClick={() => void openUrl(websiteUrl)}
                    title={t('settings:vendor_panel.open_website')}
                  >
                    <ArrowSquareOut className="h-3.5 w-3.5" />
                  </DsButton>
                ) : null;
              })()}
            </div>
            )}
            {/* Blur may enter edit mode mid-click. Do not reuse the Edit button as Cancel. */}
            {!isCodexOAuthVendor && <div key={isEditingVendor ? 'editing' : 'view'} className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              {/* 移动端：官网入口在统一顶栏右侧（Settings.tsx rightActions） */}
              {isEditingVendor ? (
                <>
                  <DsButton size="sm" variant="ghost" className="min-h-11 flex-1 sm:min-h-0 sm:flex-none [@media(pointer:coarse)]:!min-h-11" onClick={handleCancelEditVendor}>{t('common:actions.cancel')}</DsButton>
                  {/* 移动端去纯色大按钮：描边+主色文字，桌面保持实心 primary */}
                  <DsButton size="sm" variant={isSmallScreen ? 'outline' : 'primary'} className={cn('min-h-11 flex-1 sm:min-h-0 sm:flex-none [@media(pointer:coarse)]:!min-h-11', isSmallScreen && 'text-primary')} onClick={handleSaveEditVendorWithProbeAbort} disabled={vendorSaving}>{t('common:actions.save')}</DsButton>
                </>
              ) : (
                <>
                  <DsButton size="sm" variant={isSmallScreen ? 'outline' : 'ghost'} className="min-h-11 flex-1 sm:min-h-0 sm:flex-none [@media(pointer:coarse)]:!min-h-11" onClick={() => handleStartEditVendor(selectedVendor)}>{t('common:actions.edit')}</DsButton>
                  {!selectedVendorIsSiliconflow && !selectedVendor.isBuiltin && !selectedVendor.isReadOnly && (
                    // 桌面：确认对话框；移动端：行内二次确认（P0-5），删除后回到供应商列表屏
                    // 移动端去纯色大按钮：待命态描边+危险色文字，armed（确认删除）态保持实心红强调最终破坏动作
                    <DsButton
                      size="sm"
                      variant={isSmallScreen && confirmingDelete?.type !== 'vendor' ? 'outline' : 'danger'}
                      className={cn('min-h-11 flex-1 sm:min-h-0 sm:flex-none [@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!min-w-11', isSmallScreen && confirmingDelete?.type !== 'vendor' && '!text-destructive', isSmallScreen && confirmingDelete?.type === 'vendor' && 'whitespace-nowrap')}
                      disabled={vendorBusy}
                      onClick={async () => {
                        if (!isSmallScreen) {
                          handleDeleteVendor(selectedVendor);
                          return;
                        }
                        if (confirmingDelete?.type === 'vendor') {
                          resetConfirmingDelete();
                          if (await handleDeleteVendor(confirmingDelete.vendor, { skipConfirm: true })) {
                            closeMobileVendorDetail?.();
                          }
                        } else {
                          armConfirmingDelete({ type: 'vendor', vendor: selectedVendor });
                        }
                      }}
                    >
                      {isSmallScreen && confirmingDelete?.type === 'vendor'
                        ? t('common:actions.confirm_delete')
                        : t('common:actions.delete')}
                    </DsButton>
                  )}
                </>
              )}
            </div>}
          </div>
        </div>

        {/* 连接配置区 — 可折叠 */}
        {isCodexOAuthVendor ? (
          <OpenAICodexAccountSection />
        ) : isEditingVendor ? (
          /* 编辑模式：始终展开完整表单 */
          <div className="[container-type:inline-size] flex flex-col gap-5 text-sm [@container_(min-width:520px)]:grid [@container_(min-width:520px)]:grid-cols-2 rounded-2xl bg-muted p-4">
            <div className="[@container_(min-width:520px)]:col-span-2 space-y-2">
              <Label htmlFor={fieldPrefix + '-name'} className="text-xs font-medium text-muted-foreground">{t('settings:vendor_modal.name_label')}</Label>
              <Input id={fieldPrefix + '-name'} value={vendorFormData.name || ''} onChange={e => setVendorFormData(prev => ({ ...prev, name: e.target.value }))} placeholder={t('settings:vendor_modal.name_placeholder')} />
            </div>
            <div className="[@container_(min-width:520px)]:col-span-2 space-y-2">
              <Label htmlFor={fieldPrefix + '-address'} className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <LinkSimple className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('settings:vendor_modal.base_url_label')}</span>
              </Label>
              <div className="flex flex-col gap-2 [@container_(min-width:420px)]:flex-row [@container_(min-width:420px)]:items-center">
                <Input
                  {...TECHNICAL_INPUT_PROPS}
                  id={fieldPrefix + '-address'}
                  value={vendorFormData.baseUrl || ''}
                  onChange={e => {
                    const nextBaseUrl = e.target.value;
                    const nextOrigin = safeParseOrigin(nextBaseUrl);
                    const originChanged =
                      nextOrigin !== null &&
                      editLastValidOriginRef.current !== null &&
                      nextOrigin !== editLastValidOriginRef.current;
                    if (nextOrigin !== null) {
                      editLastValidOriginRef.current = nextOrigin;
                    }
                    if (originChanged) {
                      updateEditProtocolManuallySelected(
                        nextOrigin === safeParseOrigin(selectedVendor.baseUrl) && Boolean(selectedVendor.apiProtocol),
                      );
                    }
                    setVendorFormData(prev => ({
                      ...prev,
                      ...vendorUrlChanges(selectedVendor, prev, nextBaseUrl),
                    }));
                  }}
                  placeholder={baseUrlPlaceholder}
                  className="min-w-0 flex-1 font-mono"
                />
                {showEditProtocolProbe && (
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={!trimmedEditBaseUrl || probingProtocols}
                    onClick={() => void handleProbeEditProtocols()}
                    className="shrink-0 self-start [@container_(min-width:420px)]:self-auto"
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
            {change && (
              <div ref={reentryRef} key={change.origin} className="space-y-3 [@container_(min-width:520px)]:col-span-2">
                {!change.origin ? (
                  <p className="text-xs text-muted-foreground">{t('settings:vendor_panel.complete_address')}</p>
                ) : (
                  <>
                    <p className="break-words text-xs text-muted-foreground" role="status">
                      {t('settings:vendor_panel.changed_endpoint', { origin: change.origin })}
                    </p>
                    {change.primary && (
                      <ReplacementSecret
                        label={t('settings:vendor_panel.api_key')}
                        value={vendorFormData.apiKey}
                        disabled={vendorSaving}
                        onChange={apiKey => setVendorFormData(prev => ({ ...prev, apiKey }))}
                      />
                    )}
                    {vendorFormData.apiKeys?.map((key, i) => (
                      <ReplacementSecret
                        key={`backup-${vendorFormData.apiKeys?.length}-${i}`}
                        label={t('settings:vendor_panel.backup_key', { index: i + 1 })}
                        value={key}
                        disabled={vendorSaving}
                        onRemove={() => setVendorFormData(prev => ({
                          ...prev, apiKeys: prev.apiKeys?.filter((_, index) => index !== i),
                        }))}
                        onChange={key => setVendorFormData(prev => {
                          const apiKeys = [...(prev.apiKeys ?? [])];
                          apiKeys[i] = key;
                          return { ...prev, apiKeys };
                        })}
                      />
                    ))}
                    {Object.entries(vendorFormData.headers ?? {}).map(([name, value]) => (
                      <ReplacementSecret
                        key={`header-${name}`}
                        label={t('settings:vendor_panel.header_value', { name })}
                        value={value}
                        disabled={vendorSaving}
                        onRemove={() => setVendorFormData(prev => ({
                          ...prev, headers: Object.fromEntries(Object.entries(prev.headers ?? {}).filter(([k]) => k !== name)),
                        }))}
                        onChange={value => setVendorFormData(prev => ({
                          ...prev, headers: { ...prev.headers, [name]: value },
                        }))}
                      />
                    ))}
                  </>
                )}
              </div>
            )}
            {vendorProtocolOptions.length > 1 && (
              <div className="md:col-span-2 space-y-2">
                <Label htmlFor={`vendor-default-protocol-${selectedVendor.id}`}>{t('settings:vendor_modal.protocol_label')}</Label>
                <Select
                  value={editEffectiveProtocol}
                  onValueChange={(value: ApiProtocol) => {
                    updateEditProtocolManuallySelected(true);
                    setVendorFormData(prev => ({
                      ...prev,
                      apiProtocol: value,
                      supportsOpenAIResponses: resolveVendorSupportsOpenAIResponses({
                        providerType: selectedVendor.providerType,
                        baseUrl: prev.baseUrl ?? selectedVendor.baseUrl,
                        apiProtocol: value,
                        existingSupport: prev.supportsOpenAIResponses ?? selectedVendor.supportsOpenAIResponses,
                        protocolExplicitlySwitched: true,
                      }),
                    }));
                  }}
                >
                  <SelectTrigger id={`vendor-default-protocol-${selectedVendor.id}`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {vendorProtocolOptions.map(protocol => (
                      <SelectItem key={protocol} value={protocol}>{t(`settings:vendor_modal.protocols.${protocol}`)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">{t('settings:vendor_modal.default_protocol_hint')}</p>
                {showEditOfficialAutoPathHint && (
                  <p className="text-xs text-muted-foreground">
                    {t('settings:vendor_modal.official_auto_path_hint', {
                      defaultValue:
                        'Official endpoints automatically adapt their path (/v1, /anthropic, /api/v1, etc.) when switching protocols.',
                    })}
                  </p>
                )}
                {protocolProbeResult && (
                  <GatewayProtocolProbeStatusRow
                    result={protocolProbeResult}
                    selectedProtocol={editEffectiveProtocol}
                    allowedProtocols={vendorProtocolOptions}
                    onSelectProtocol={handleSelectEditProbedProtocol}
                  />
                )}
              </div>
            )}
            {showEditPromptCacheKeyControl && (
              <div className="md:col-span-2 space-y-2">
                <Label htmlFor={`vendor-prompt-cache-key-${selectedVendor.id}`}>
                  {t('settings:vendor_modal.prompt_cache_key_label', { defaultValue: 'Session Cache Routing' })}
                </Label>
                <Select
                  value={toPromptCacheRoutingMode(
                    vendorFormData.enablePromptCacheKey !== undefined
                      ? vendorFormData.enablePromptCacheKey
                      : selectedVendor.enablePromptCacheKey,
                  )}
                  onValueChange={(value) =>
                    setVendorFormData(prev => ({
                      ...prev,
                      enablePromptCacheKey: fromPromptCacheRoutingMode(value),
                    }))
                  }
                >
                  <SelectTrigger
                    id={`vendor-prompt-cache-key-${selectedVendor.id}`}
                    aria-label={t('settings:vendor_modal.prompt_cache_key_label', { defaultValue: 'Session Cache Routing' })}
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
                <p className="text-xs text-muted-foreground">
                  {t('settings:vendor_modal.prompt_cache_key_hint', {
                    defaultValue:
                      'Sends a stable session routing hint to improve multi-turn cache hits. Set to Always On for compatible relays, or Off if a relay rejects it with HTTP 400.',
                  })}
                </p>
              </div>
            )}
            <div className="md:col-span-2 space-y-2">
              <Label htmlFor={fieldPrefix + '-notes'} className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <NotePencil className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('settings:vendor_modal.notes_label')}</span>
              </Label>
              <Textarea id={fieldPrefix + '-notes'} className="scroll-area--native" value={vendorFormData.notes || ''} onChange={e => setVendorFormData(prev => ({ ...prev, notes: e.target.value }))} placeholder={t('settings:vendor_modal.notes_placeholder')} rows={3} />
            </div>
            {!change && !usesNoApiKey && (
              <p className="md:col-span-2 flex items-start gap-1.5 text-xs text-muted-foreground">
                <Key className="h-3.5 w-3.5 mt-px shrink-0" aria-hidden="true" />
                <span>{t('settings:vendor_panel.edit_form_api_key_hint')}</span>
              </p>
            )}
          </div>
        ) : (
          /* 查看模式：可折叠连接配置 */
          <div className="rounded-2xl bg-muted overflow-hidden">
            {/* 折叠头部 / 摘要行 */}
            <button
              type="button"
              onClick={() => setConnectionExpanded(v => !v)}
              aria-expanded={connectionExpanded}
              className="w-full flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-4 py-3 text-left hover:bg-muted/30 transition-colors"
            >
              <div className="flex items-center gap-2 min-w-0 text-sm">
                <LinkSimple className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden="true" />
                {isConnectionConfigured ? (
                  <span className="flex flex-wrap items-center gap-2 min-w-0 text-muted-foreground">
                    <Check className="h-3.5 w-3.5 text-success shrink-0" />
                    <span className="min-w-0 font-mono text-xs [overflow-wrap:anywhere]">{selectedVendor.baseUrl}</span>
                    <span className="text-muted-foreground/60 shrink-0">·</span>
                    {usesNoApiKey ? (
                      <span className="text-xs shrink-0 text-muted-foreground">
                        {t('settings:vendor_panel.no_api_key_needed_short')}
                      </span>
                    ) : (
                      <span className="text-xs shrink-0">{t('settings:vendor_panel.api_key_configured_short')}</span>
                    )}
                  </span>
                ) : (
                  <span className="text-muted-foreground text-xs">
                    {t('settings:vendor_panel.connection_not_configured')}
                  </span>
                )}
              </div>
              {/* P3-10：折叠态补「点按修改」文字提示，状态文案本身不传达可点 */}
              <span className="flex items-center gap-1.5 shrink-0">
                {!connectionExpanded && (
                  <span className="text-xs text-primary">{t('settings:vendor_panel.connection_summary_tap_to_edit')}</span>
                )}
                <span className="text-muted-foreground">
                  {connectionExpanded ? <CaretUp className="h-4 w-4" /> : <CaretDown className="h-4 w-4" />}
                </span>
              </span>
            </button>

            {/* 可折叠内容：退场动画完成后卸载，避免隐藏表单常驻 DOM/AX 树。 */}
            <InlineEditorCollapse open={connectionExpanded}>
              <div className="px-4 pb-4 pt-1 space-y-4 text-sm">
                  {/* Base URL */}
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <Label htmlFor={fieldPrefix + '-quick-address'} className="text-xs font-medium text-muted-foreground">
                        {t('settings:vendor_panel.base_url')}
                      </Label>
                      <SaveIndicator status={baseUrlSaveStatus} />
                    </div>
                    <Input
                      {...TECHNICAL_INPUT_PROPS}
                      id={fieldPrefix + '-quick-address'}
                      value={baseUrlDraft}
                      onChange={(e) => {
                        setBaseUrlSaveStatus('idle');
                        setBaseUrlDraft(e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (isComposingKeyEvent(e)) return;
                        if (e.key === 'Enter') {
                          (e.currentTarget as HTMLInputElement).blur();
                        }
                      }}
                      onBlur={handleBaseUrlSave}
                      placeholder={baseUrlPlaceholder}
                      className="font-mono bg-muted/30 border-transparent focus:bg-muted/20 focus-visible:ring-0 focus-visible:ring-offset-0 transition-colors"
                      disabled={vendorBusy || baseUrlSaveStatus === 'saving'}
                    />
                  </div>

                  {/* Active API Protocol */}
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="shrink-0 font-medium text-muted-foreground">
                      {t('settings:vendor_panel.api_protocol', { defaultValue: 'API Protocol' })}
                    </span>
                    <span
                      className="min-w-0 truncate text-right text-foreground"
                      data-testid="vendor-view-active-protocol"
                    >
                      {t(`settings:vendor_modal.protocols.${activeVendorProtocol}`, {
                        defaultValue: activeVendorProtocol,
                      })}
                    </span>
                  </div>

                  {/* API Key */}
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">
                      <span>{t('settings:vendor_panel.api_key')}</span>
                    </div>
                    <div>
                      {selectedVendorIsSiliconflow ? (
                        <SiliconFlowSection
                          variant="inline"
                          vendor={selectedVendor}
                          onSave={(apiKey) => handleSaveVendorApiKey(selectedVendor.id, apiKey)}
                          onClear={() => handleClearVendorApiKey(selectedVendor.id)}
                          onCreateConfig={handleSiliconFlowConfig}
                          onBatchCreateConfigs={handleBatchCreateConfigs}
                          onBatchConfigsCreated={handleBatchConfigsCreated}
                          showMessage={showGlobalNotification}
                        />
                      ) : usesNoApiKey ? (
                        <div className="flex items-center gap-2 rounded-xl bg-muted px-4 py-3 text-sm text-muted-foreground">
                          <Prohibit className="h-4 w-4 shrink-0" />
                          <span>{t('settings:vendor_panel.no_api_key_required_hint')}</span>
                        </div>
                      ) : (
                        <VendorApiKeySection
                          key={selectedVendor.id}
                          vendor={selectedVendor}
                          onSave={(apiKey) => handleSaveVendorApiKey(selectedVendor.id, apiKey)}
                          onClear={() => handleClearVendorApiKey(selectedVendor.id)}
                          showMessage={showGlobalNotification}
                        />
                      )}
                    </div>
                  </div>

                  {/* Notes */}
                  {vendorNotesDisplay && (
                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-muted-foreground">
                        <span>{t('settings:vendor_panel.notes')}</span>
                      </div>
                      <div className="text-sm text-foreground leading-relaxed [overflow-wrap:anywhere]">
                        {vendorNotesDisplay}
                      </div>
                    </div>
                  )}

                  {/* DeepSeek 官方余额查询：仅官方域名供应商显示 */}
                  {isOfficialDeepSeekVendor(selectedVendor) && (
                    <DeepSeekBalanceSection
                      key={selectedVendor.id}
                      vendor={selectedVendor}
                      active={connectionExpanded}
                    />
                  )}
              </div>
            </InlineEditorCollapse>
          </div>
        )}

        {/* OpenCode Go：「建议仅用于 Agent 对话」说明与订阅用量常驻，不随连接区折叠；填好 Key 后自动查询一次 */}
        {isOpenCodeGoVendor(selectedVendor) && (
          <div className="mt-3">
            <OpenCodeGoUsageSection
              key={selectedVendor.id}
              vendor={selectedVendor}
              active={isConnectionConfigured}
            />
            <div className="mt-3">
              <OpenCodeGoPlanQuotaSection
                configuredModelIds={selectedVendorModels.map(({ api }) => api.model)}
              />
            </div>
          </div>
        )}
      </div>

      {deepseekCapabilities && selectedVendor.id === 'builtin-deepseek'
        && safeParseOrigin(selectedVendor.baseUrl) === 'https://api.deepseek.com' && (
        <DeepSeekCapabilities key={`${selectedVendor.id}:${selectedVendor.baseUrl}`} vendor={selectedVendor}
          models={selectedVendorModels} settings={deepseekCapabilities} />
      )}

      {/* 模型管理区 */}
      <div className="w-full pt-4">
        <div className="space-y-6">
          {!selectedVendorIsSiliconflow && !managingModels && (
            <div
              className={cn(
                // 小屏（移动 Sheet）不粘性，避免滑入 Sheet header；容器 >=520px 时贴顶吸顶防 16px 透底缝隙
                'static @[520px]/apis:sticky @[520px]/apis:top-0 z-10 py-3',
                'bg-[color:var(--shell-workspace-panel)]',
                'border-b border-border/40',
                'flex flex-wrap items-center justify-between gap-2'
              )}
            >
              <div className="min-w-0 flex-auto space-y-0.5">
                <h3 className="text-base font-semibold text-foreground">{t('settings:vendor_panel.model_list_title')}</h3>
                <p className="text-xs leading-relaxed text-muted-foreground/70">{t('settings:vendor_panel.model_list_desc', { count: selectedVendorModels.length })}</p>
              </div>
              {manageButton}
              <div className="flex w-full max-w-full flex-wrap items-center gap-2 @[520px]/apis:w-auto">
                {!isCodexOAuthVendor && onAddVendorModels && supportsModelFetching(selectedVendor.providerType) && (
                  <DsButton
                    size="sm"
                    variant="outline"
                    className="min-h-[var(--touch-target-size)] flex-auto @[520px]/apis:min-h-0 @[520px]/apis:flex-none [@media(pointer:coarse)]:!min-h-[var(--touch-target-size)]"
                    aria-expanded={isModelFetcherOpen}
                    aria-controls={isModelFetcherOpen ? modelFetcherId : undefined}
                    onClick={() => setIsModelFetcherOpen(v => !v)}
                  >
                    {isModelFetcherOpen ? <CaretUp className="h-3.5 w-3.5" /> : <DownloadSimple className="h-3.5 w-3.5" />}
                    {t(isModelFetcherOpen ? 'settings:vendor_panel.collapse_model_import' : 'settings:vendor_panel.fetch_models_button')}
                  </DsButton>
                )}
                {/* 移动端去纯色大按钮：描边+主色文字，桌面保持实心 primary */}
                <DsButton ref={addModelTrigger} size="sm" variant={isSmallScreen ? 'outline' : 'primary'} className={cn('min-h-[var(--touch-target-size)] flex-auto @[520px]/apis:min-h-0 @[520px]/apis:flex-none [@media(pointer:coarse)]:!min-h-[var(--touch-target-size)]', isSmallScreen && 'text-primary')} onClick={(event) => {
                  if (usePanelModelEditor) {
                    if (isAddingNewModel) handleCancelAddModel();
                    setInlineEditState(null);
                    handleOpenModelEditor(selectedVendor);
                    return;
                  }
                  inlineTrigger.current = event.currentTarget;
                  handleAddModelInline(selectedVendor);
                }}>
                  <Plus className="h-3.5 w-3.5" />{t('settings:vendor_panel.add_model_button')}
                </DsButton>
              </div>
            </div>
          )}

          <div>
            {selectedVendorIsSiliconflow && (
              <div className="mb-6" hidden={managingModels}>
                <SiliconFlowSection
                  variant="models"
                  vendor={selectedVendor}
                  onCreateConfig={handleSiliconFlowConfig}
                  onBatchCreateConfigs={handleBatchCreateConfigs}
                  onBatchConfigsCreated={handleBatchConfigsCreated}
                  showMessage={showGlobalNotification}
                />
                {manageButton && <div className="mt-3 flex justify-end">{manageButton}</div>}
              </div>
            )}
            {/* 获取模型列表内联卡片（桌面/移动端统一内联展开，不使用 Dialog） */}
            {!isCodexOAuthVendor && isModelFetcherOpen && onAddVendorModels && supportsModelFetching(selectedVendor.providerType) && (
              <div id={modelFetcherId} className="mb-4" hidden={managingModels}>
                <VendorModelFetcher
                  key={JSON.stringify([selectedVendor.id, selectedVendor.baseUrl, importRequest])}
                  vendor={selectedVendor}
                  autoFetch={importRequest}
                  modelLibrary={modelLibrary}
                  existingProfiles={modelLibrary?.profiles}
                  existingModelIds={selectedVendorModels.map(({ profile }) => profile.model)}
                  onAddModels={onAddVendorModels}
                />
              </div>
            )}
            {/* 内联新增模型：宽桌面在列表顶部展开；缩窗后原地提升为浮层。 */}
            {!isSmallScreen && (
              <ResponsiveInlineEditorHost
                floating={!!(isAddingNewModel && inlineEditState && useResponsiveInlineDialog)}
                testId="responsive-inline-new-model-editor"
                surfaceTestId="responsive-inline-new-model-editor-surface"
                ariaLabel={t('settings:vendor_panel.add_model_button')}
                onDismiss={handleCancelAddModel}
              >
                <InlineEditorCollapse
                  open={!!(isAddingNewModel && inlineEditState)}
                  className={cn(isAddingNewModel && inlineEditState && useResponsiveInlineDialog && 'h-full')}
                  fill={!!(isAddingNewModel && inlineEditState && useResponsiveInlineDialog)}
                >
                  {isAddingNewModel && inlineEditState && (
                    <div className={cn('pb-3', useResponsiveInlineDialog && 'h-full p-3')}>
                      <div className={cn(
                        settingsQuietRowBaseClassName,
                        settingsQuietActiveSurfaceClassName,
                        'border border-primary/20',
                        useResponsiveInlineDialog && 'h-full overflow-hidden'
                      )}>
                        <div className={cn('px-3 pb-3 pt-3', useResponsiveInlineDialog && 'h-full')}>
                          <ShadApiEditModal
                            key={inlineEditState.profileId}
                            api={inlineEditState.api}
                            onSave={async (editedApi) => {
                              await handleSaveInlineEdit(editedApi);
                            }}
                            onCancel={handleCancelAddModel}
                            hideConnectionFields
                            lockedVendorInfo={{
                              name: vendorDisplayName,
                              baseUrl: selectedVendor.baseUrl,
                              providerType: selectedVendor.providerType,
                              apiProtocol: selectedVendor.apiProtocol,
                            }}
                            embeddedMode={true}
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </InlineEditorCollapse>
              </ResponsiveInlineEditorHost>
            )}
            <div
              className="space-y-3"
              data-wb-settings-model-count={selectedVendorModels.length}
            >
              {managingModels && modelLibrary ? (
                <ModelBatchManager
                  key={selectedVendor.id}
                  vendor={selectedVendor}
                  library={modelLibrary}
                  scrollElement={scrollElement}
                  busy={vendorBusy}
                  onDone={() => {
                    returnToManage.current = true;
                    setManagingModels(false);
                  }}
                />
              ) : selectedVendorModels.length === 0 && !isAddingNewModel && !isModelFetcherOpen ? (
                <div className="rounded-2xl bg-muted p-8 text-sm text-muted-foreground">{t('settings:vendor_panel.model_empty')}</div>
              ) : shouldVirtualizeModels ? (
                <SettingsVirtualList
                  items={virtualModelItems}
                  scrollElement={scrollElement}
                  threshold={0}
                  overscan={1}
                />
              ) : shouldGroupByFamily ? (
                <div className="space-y-3">
                  {familyGroups.map((group) => {
                    const isCollapsed = collapsedFamilies.has(group.family.id);
                    const groupId = `${fieldPrefix}-family-${group.family.id}`;
                    return (
                      <section
                        key={group.family.id}
                        className="rounded-2xl bg-muted overflow-hidden"
                      >
                        <DsButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setCollapsedFamilies((prev) => {
                              const next = new Set(prev);
                              if (next.has(group.family.id)) next.delete(group.family.id);
                              else next.add(group.family.id);
                              return next;
                            });
                          }}
                          className="!h-auto w-full justify-between gap-3 rounded-none !border-0 px-4 py-3 text-left font-normal hover:bg-muted/30 transition-colors"
                          aria-expanded={!isCollapsed}
                          aria-controls={groupId}
                        >
                          <div className="flex items-baseline gap-2 min-w-0">
                            <span className="text-sm font-medium text-foreground truncate">{group.family.label}</span>
                            <span className="text-xs text-muted-foreground/60 shrink-0 tabular-nums">{group.items.length}</span>
                          </div>
                          <span className="text-muted-foreground shrink-0" aria-hidden="true">
                            {isCollapsed ? <CaretDown className="h-4 w-4" /> : <CaretUp className="h-4 w-4" />}
                          </span>
                        </DsButton>
                        <div
                          id={groupId}
                          ref={element => { element?.toggleAttribute('inert', isCollapsed); }}
                          aria-hidden={isCollapsed}
                          className={cn(
                            'grid transition-all duration-300 ease-in-out',
                            isCollapsed ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]'
                          )}
                        >
                          <div className="overflow-hidden">
                            <div className="px-2 pb-2 pt-1 space-y-2">
                              {group.items.map(renderModelCard)}
                            </div>
                          </div>
                        </div>
                      </section>
                    );
                  })}
                </div>
              ) : (
                <div className="space-y-3">
                  {selectedVendorModels.map(renderModelCard)}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
};
