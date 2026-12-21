import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import React, { useState, useEffect, useRef, useMemo, useId, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import '../styles/settings.css';
import '../styles/api-config-section.css';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { DsButton } from '@/components/ui/DsButton';
import { DsAlertDialog, DsDialog, DsDialogHeader, DsDialogTitle, DsDialogDescription, DsDialogBody } from '@/components/ui/DsDialog';
import UnifiedErrorHandler from '@/components/UnifiedErrorHandler';
import { AppMenuDemo } from '@/components/ui/app-menu';
import { Stack } from '@phosphor-icons/react';
import { MacTopSafeDragZone } from '@/components/layout/MacTopSafeDragZone';
import { useMobileHeader, MobileSlidingLayout } from '@/components/layout';
import { ShellViewSwitch } from '@/components/ui/ShellViewSwitch';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { isBackHostActive } from '@/platform/navigation/backTarget';
import { useViewVisibility } from '@/hooks/useViewVisibility';
import { useVendorModels } from '@/hooks/useVendorModels';
import { consumePendingSettingsRoute } from '@/utils/pendingSettingsTab';
import { isMobilePlatform } from '@/utils/platform';
import '@/command-palette/styles/shortcut-settings.css';
import type { AutomationListen } from './automationSettingsApi';
import { useSlot } from '@/ui-kernel/react';
import type { SettingsSection, SettingsSectionPropsFactories } from '@/ui-kernel/contracts/settings';
import { settingsNavigation } from '@/ui-plugins/official/settings/navigation';
import { mergeDataGovernanceSearchEntries } from './useSettingsNavigation';
import { SettingsMobileNavigation, type SettingsDirectoryPosition } from './SettingsMobileNavigation';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import type { DashboardTab } from '@/types/dataGovernance';
import { APP_EVENTS, useAppEvent } from '@/events';
import { convertProfileToApiConfig } from './modelConverters';
import type { SystemConfig, SettingsProps } from './types';
import type { SettingsExtra, McpToolConfig } from './hookDepsTypes';
import type { McpStatusInfo } from '@/mcp/mcpService';
import type { VendorConfigModalRef } from './VendorConfigModal';
import { getBuiltinServer, BUILTIN_SERVER_ID } from '@/mcp/builtinMcpServer';
import { ModelSettingsContext, type ModelSettingsSession } from './modelSettingsSession';
import { useSettingsVendorState } from './useSettingsVendorState';
import { useMcpEditorSection } from './McpEditorSection';
import { McpWorkbenchDraftProvider } from './mcp-editor/McpWorkbenchDraft';
import { useSettingsConfig } from './useSettingsConfig';
import { createDefaultSystemConfig } from './settingsConfigDefaults';
import { useSettingsAppearanceSection } from './useSettingsAppearanceSection';
import { useSettingsGeneralSection } from './useSettingsGeneralSection';
import { useSettingsParamsSection } from './useSettingsParamsSection';
import { runAssignmentWrite } from './settingsModelAssignments';
import { useSettingsConfigSources } from './useSettingsConfigSources';
import { useSettingsMcpBootstrap } from './useSettingsMcpBootstrap';
import { useSettingsMcpPreviewPanel } from './useSettingsMcpPreviewPanel';
import { useSettingsMobileShell } from './useSettingsMobileShell';
import { useSettingsMobileHeaderContent } from './useSettingsMobileHeaderContent';
import { useSettingsPanelDismiss } from './useSettingsPanelDismiss';
import { useSettingsTabIndicator } from './useSettingsTabIndicator';
import { SettingsMainContent } from './SettingsMainContent';
import { SettingsMobileRightPanel } from './SettingsMobileRightPanel';
import { SettingsDesktopDialogs } from './SettingsDesktopDialogs';
import { SettingsMobileLoadingSkeleton } from './SettingsMobileLoadingSkeleton';
import { resolveVoiceInputModelAssignment } from '@/voice-input/modelSelection';
// Tauri 2.x API导入
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

const SETTINGS_TOP_SAFE_DRAG_ZONE_STYLE: React.CSSProperties = {
  background: 'var(--shell-workspace-panel)',
  borderBottom: 0,
};

// Tauri类型声明
declare global {
  interface Window {
    __TAURI_INTERNALS__?: any;
  }
}

// 检查是否在Tauri环境中
const isTauri = typeof window !== 'undefined' && window.__TAURI_INTERNALS__;
const invoke = isTauri ? tauriInvoke : null;

function resolveMaintenanceGovernanceTab(): DashboardTab | undefined {
  const { maintenanceMode, maintenanceReason, maintenanceRequiresRestart } =
    useSystemStatusStore.getState();
  const { isSyncing } = useGlobalSyncStore.getState();
  const reason = maintenanceReason ?? '';
  if (isSyncing || /同步|sync/i.test(reason)) return 'sync';
  if (maintenanceRequiresRestart) return 'recovery';
  if (!maintenanceMode) return undefined;
  if (/云|cloud/i.test(reason)) return 'sync';
  if (/恢复|restore/i.test(reason)) return 'recovery';
  return 'backup';
}

export interface SettingsComponentProps extends SettingsProps {
  /** Hosted inside WorkbenchSidebarLayout, which already owns the sidebar/compact drawer shell. */
  embeddedInWorkbench?: boolean;
}

// The editor hooks run in Settings itself. Scope their drafts to one workbench
// window, across tab changes, without giving standalone settings a window draft.
export function WorkbenchSettings({
  onDraftDirtyChange,
  ...props
}: SettingsProps & { onDraftDirtyChange: (dirty: boolean) => void }) {
  return (
    <McpWorkbenchDraftProvider onDirtyChange={onDraftDirtyChange}>
      <Settings {...props} embeddedInWorkbench />
    </McpWorkbenchDraftProvider>
  );
}

export const Settings: React.FC<SettingsComponentProps> = ({
  onBack,
  isActive = true,
  embeddedInWorkbench = false,
}) => {
  const { t } = useTranslation(['settings', 'common']);
  const { t: navigationT } = useTranslation(['settings', 'common', 'data', 'workbench', 'sync', 'cloudStorage']);
  const sectionEntries = useSlot<SettingsSection>('settings.sections');
  const { isSmallScreen } = useBreakpoint();
  // 平台能力（如学习桌面/快捷键/插件）按真实移动平台门控，与窄视口布局 isSmallScreen 解耦，
  // 避免桌面 WebUI 在 <768px 窗口宽度下误隐藏「学习桌面」或触发重定向。
  const isMobile = isMobilePlatform();
  // 宿主已提供 WorkbenchSidebarLayout（含 compact 抽屉）时不再重复套嵌 MobileSlidingLayout，
  // 直接渲染当前分区内容，避免 360px 桌面 WebUI 首次打开出现空白页或双层导航冲突。
  const useStandaloneMobileShell = isSmallScreen && !embeddedInWorkbench;
  // 独立移动页使用三屏布局，桌面端及 Workbench 窗口宿主直接展示工作区。
  const effectiveMobilePanelMode = useStandaloneMobileShell;
  const isTauriEnvironment = typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__);

  // 移动端顶栏标题（面包屑）所需状态
  // 获取当前标签页的显示名称（需要在 useMobileHeader 之前定义）
  const activeTab = useSettingsShellStore((state) => state.activeTab);
  const setActiveTab = useSettingsShellStore((state) => state.setActiveTab);
  const dataGovernanceTabTarget = useSettingsShellStore((state) => state.dataGovernanceTabTarget);
  const applySettingsRoute = useSettingsShellStore((state) => state.applySettingsRoute);
  const [settingsScrollElement, setSettingsScrollElement] = useState<HTMLDivElement | null>(null);

  const [config, setConfig] = useState<SystemConfig>(createDefaultSystemConfig);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  // 🔧 修复：防止 loadConfig 失败时 auto-save 用空默认值覆写后端已有配置
  const configLoadedRef = useRef(false);
  const [extra, setExtra] = useState<SettingsExtra>({});
  const [showAppMenuDemo, setShowAppMenuDemo] = useState(false);
  // 供应商配置 Modal ref（用于移动端顶栏保存按钮调用）
  const vendorConfigModalRef = useRef<VendorConfigModalRef>(null);
  // MCP 连接状态快照（useMcpEditorSection 只读，订阅在 useSettingsMcpBootstrap）
  const [mcpStatusInfo, setMcpStatusInfo] = useState<McpStatusInfo | null>(null);
  const isMcpLoading = activeTab === 'mcp' && loading;

  const { sidebarCategories, sidebarNavItems, settingsSearchIndex } = useMemo(() => {
    const nav = settingsNavigation(sectionEntries, navigationT, { isMobile });
    return {
      ...nav,
      settingsSearchIndex: mergeDataGovernanceSearchEntries(nav.settingsSearchIndex, navigationT),
    };
  }, [sectionEntries, navigationT, isMobile]);
  const hasPluginManager = sidebarNavItems.some((item) => item.value === 'plugin-manager');
  const activeSectionEntry = activeTab === 'plugin-manager' && !hasPluginManager
    ? undefined
    : sectionEntries.find((entry) => entry.key === activeTab);
  // Keep legacy section IDs as the single navigation source of truth.
  const activeCategory = sidebarCategories.find((category) => category.items.some((item) => item.value === activeTab));
  const settingsNavigationId = useId();
  const directoryPosition = useRef<SettingsDirectoryPosition | null>(null);
  const [tabOffsets] = useState(() => new Map<string, number>());
  // 当前分区的导航项（分区内容态顶栏标题用）
  const activeNavItem = useMemo(
    () => sidebarNavItems.find((item) => item.value === activeTab) ?? null,
    [sidebarNavItems, activeTab]
  );

  // ========== 分区自包含状态（各 hook 只服务一个分区/一件事） ==========
  const {
    uiZoom, zoomLoading, zoomSaving, zoomStatus, handleZoomChange, handleZoomReset,
    uiFont, fontLoading, fontSaving, handleFontChange, handleFontReset,
    uiFontSize, fontSizeLoading, fontSizeSaving, handleFontSizeChange, handleFontSizeReset,
    themeMode, isSystemDark, setThemeMode, themePalette, setThemePalette, customColor, setCustomColor,
    normalizedMcpServers,
  } = useSettingsAppearanceSection({ t, config, isTauriEnvironment });
  const {
    topbarTopMargin, topbarTopMarginLoaded, setTopbarTopMargin, topbarMarginStatus,
    logTypeForOpen, setLogTypeForOpen, showRawRequest, setShowRawRequest, rawRequestStatus,
  } = useSettingsGeneralSection({ invoke });

  const {
    vendors,
    modelProfiles,
    modelAssignments,
    resolvedApiConfigs,
    openAICodexAuthenticated,
    loading: vendorLoading,
    error: vendorError,
    loadAll: retryLoadVendors,
    saving: vendorSaving,
    upsertVendor,
    deleteVendor,
    upsertModelProfile,
    deleteModelProfile,
    saveModelAssignments: persistAssignments,
    persistModelProfiles,
    persistVendors,
  } = useVendorModels();
  // 初次读取未成功时，不能把空数组当作可供新增服务商的持久化基线。
  const vendorLoadState = vendors.length ? 'ready' : vendorLoading ? 'loading' : vendorError ? 'failed' : 'ready';

  // 供应商/模型配置变更时从后端刷新 ApiConfig 列表（单一事实来源），
  // 并同步模型分配/主题/MCP 工具列表到 config。
  const { refreshApiConfigsFromBackend, modelLoadState, retryModels } = useSettingsConfigSources({ config, setConfig, modelAssignments, themeMode, themePalette });

  const [editorDrafts] = useState<ModelSettingsSession['editorDrafts']>(() => new WeakMap());
  const mobileFormRef = useRef<HTMLFormElement>(null);

  const updateIndicatorRaf = useSettingsTabIndicator({ loading, activeTab });

  const { loadConfig, handleSave, saveSingleAssignmentField } = useSettingsConfig({ setLoading, configLoadedRef, setExtra, setActiveTab, activeTab, modelAssignments, vendors, modelProfiles, resolvedApiConfigs, refreshVendors: undefined, refreshProfiles: undefined, refreshApiConfigsFromBackend, persistAssignments, saving, setSaving, t, config, setConfig, loading, updateIndicatorRaf }, false);

  const {
    handleSaveChatStreamTimeout, handleToggleChatStreamAutoCancel, retryLoadParams,
  } = useSettingsParamsSection({ extra, setExtra, invoke, t });

  const shell = useSettingsMobileShell({ isSmallScreen: useStandaloneMobileShell, embeddedInWorkbench, isActive, activeTab, config, handleSave, loading, configLoadedRef, onBack });
  const {
    screenPosition, rightPanelType, setRightPanelType,
    mobileNavView, setMobileNavView, mobileSearchQuery, setMobileSearchQuery,
    mobileVendorDetailOpen, setMobileVendorDetailOpen,
    closeRightPanel, handleMobileHeaderBack,
  } = shell;

  const vendorState = useSettingsVendorState({ resolvedApiConfigs, vendorLoading, vendorSaving, vendors, modelProfiles, modelAssignments, config, t, loading, upsertVendor, upsertModelProfile, deleteModelProfile, persistAssignments, persistModelProfiles, persistVendors, closeRightPanel, refreshVendors: undefined, refreshProfiles: retryLoadVendors, refreshApiConfigsFromBackend, isSmallScreen: effectiveMobilePanelMode, setScreenPosition: shell.setScreenPosition, setRightPanelType, activeTab, deleteVendorById: deleteVendor });
  const { selectedVendorId, setSelectedVendorId, vendorModalOpen, setVendorModalOpen, editingVendor, setEditingVendor, isEditingVendor, vendorFormData, setVendorFormData, modelEditor, setModelEditor, inlineEditState, setInlineEditState, isAddingNewModel, setIsAddingNewModel, modelDeleteDialog, setModelDeleteDialog, vendorDeleteDialog, setVendorDeleteDialog, testingApi, vendorBusy, sortedVendors, selectedVendor, selectedVendorModels, profileCountByVendor, selectedVendorIsSiliconflow, testApiConnection, handleOpenVendorModal, handleStartEditVendor, handleCancelEditVendor, handleSaveEditVendor, handleSaveVendorModal, handleDeleteVendor, handleSaveVendorApiKey, handleSaveVendorBaseUrl, handleReorderVendors, confirmDeleteVendor, handleOpenModelEditor, handleSaveModelProfile, handleSaveInlineEdit, handleAddModelInline, handleCloseModelEditor, handleSaveModelProfileAndClose, handleDeleteModelProfile, confirmDeleteModelProfile, handleToggleModelProfile, handleToggleFavorite, handleSiliconFlowConfig, handleAddVendorModels, getAllEnabledApis, getEmbeddingApis, getRerankerApis, getAsrApis, getImageGenerationApis, toUnifiedModelInfo, handleBatchCreateConfigs, handleApplyPreset, handleBatchConfigsCreated, handleClearVendorApiKey, triggerPostSaveAutoFlow, isSensitiveKey, maskApiKey, apiConfigsForApisTab } = vendorState;
  const { modelSave } = vendorState;
  // The vendor hook retains the last good list on errors (including write
  // errors). Offer a refresh in place without replacing the active form.
  const vendorRefreshAvailable = Boolean(vendorError && !vendorBusy);
  useRefreshOnReturn(retryLoadVendors, isActive && activeTab === 'apis' && vendorRefreshAvailable);
  useRefreshOnReturn(retryModels, isActive && activeTab === 'models' && modelLoadState === 'failed');
  const modelSession = useMemo<ModelSettingsSession>(() => ({
    vendors, vendorLoadState, retryLoadVendors, modelLoadState, retryModels,
    vendorBusy, vendorRefreshAvailable, modelSave, mobileFormRef, editorDrafts,
  }), [vendors, vendorLoadState, retryLoadVendors, modelLoadState, retryModels, vendorBusy, vendorRefreshAvailable, modelSave, editorDrafts]);

  const voiceInputAssignedModel = useMemo(
    () =>
      resolveVoiceInputModelAssignment(
        {
          voice_input_asr_model_config_id: config.voice_input_asr_model_config_id || null,
        },
        config.apiConfigs
      ),
    [config.apiConfigs, config.voice_input_asr_model_config_id]
  );

  const mcpSection = useMcpEditorSection({ config, setConfig, isSmallScreen: effectiveMobilePanelMode, activeTab, setActiveTab, setScreenPosition: shell.setScreenPosition, setRightPanelType, t, extra, setExtra, handleSave, normalizedMcpServers, setMcpStatusInfo, mcpStatusInfo });
  const { mcpToolModal, setMcpToolModal, mcpPolicyModal, setMcpPolicyModal, mcpToolSubmitRef, mcpPolicySaveRef, mcpPreview, mcpTestStep, stripMcpPrefix, refreshSnapshots, handleDeleteMcpTool, handleSaveMcpServer, handleTestServer, handleReconnectClient, handleAddMcpTool, handleCreateMcpTool, handleEditMcpTool, handleOpenMcpPolicy, handleClosePreview, renderMcpToolEditor, renderMcpToolEditorEmbedded, renderMcpPolicyEditorEmbedded, mcpCachedDetails, mcpServers, serverStatusMap, lastError, cacheCapacity, lastCacheUpdatedAt, connectedServers, totalServers, totalCachedTools, promptsCount, resourcesCount, cacheUsagePercent, latestPrompts, latestResources, mcpErrors, clearMcpErrors, dismissMcpError, handleRunHealthCheck, handleClearCaches } = mcpSection;
  useRefreshOnReturn(() => refreshSnapshots({ reload: true }), isActive && activeTab === 'mcp');

  // P0-4：移动端 MCP 工具/资源预览改走三屏右滑面板（替代 DsDialog）
  useSettingsMcpPreviewPanel({ isSmallScreen: useStandaloneMobileShell, mcpPreviewOpen: mcpPreview.open, rightPanelType, setRightPanelType, setScreenPosition: shell.setScreenPosition, closeRightPanel });

  // MCP 分区数据引导（仅在 activeTab === 'mcp' 时工作）
  useSettingsMcpBootstrap({ activeTab, mcpTools: config.mcpTools, refreshSnapshots, setMcpStatusInfo });

  // 按 rightPanelType 关闭当前右滑面板并清理对应状态
  const { dismissRightPanel, handleScreenPositionChange } = useSettingsPanelDismiss({
    rightPanelType, screenPosition, setScreenPosition: shell.setScreenPosition, closeRightPanel,
    handleCloseModelEditor, setVendorModalOpen, setEditingVendor, setMcpToolModal, setMcpPolicyModal, handleClosePreview,
  });
  // 顶栏返回与手势共用分区清理，不能仅收起屏幕而残留 preview/editor.open。
  const handleHeaderBack = useCallback(() => handleMobileHeaderBack(dismissRightPanel), [handleMobileHeaderBack, dismissRightPanel]);

  // 顶栏标题与右侧动作（面包屑依赖供应商/MCP 编辑目标）
  const {
    titleNode: settingsTitleNode,
    rightActions: settingsHeaderRightActions,
    onMenuClick: settingsHeaderBack,
  } = useSettingsMobileHeaderContent({
    t, activeTab, activeNavItem, activeCategory, screenPosition, mobileNavView, mobileVendorDetailOpen,
    isSmallScreen, rightPanelType, mcpPreview, mcpToolModal, modelEditor, editingVendor, selectedVendor,
    vendorConfigModalRef, mcpToolSubmitRef, mcpPolicySaveRef,
    mobileFormRef, modelSaveDisabled: vendorBusy,
    handleOpenVendorModal: vendorLoadState === 'ready' ? handleOpenVendorModal : undefined,
    handleCreateMcpTool,
    onMenuClick: handleHeaderBack,
  });

  useMobileHeader('settings', {
    // 移动端设置按普通页面承载，统一顶栏即页面顶栏（标题面包屑 + 返回 + 右侧动作）；Workbench 嵌入时不接管全局移动顶栏。
    hidden: !isActive || embeddedInWorkbench,
    titleNode: settingsTitleNode,
    onMenuClick: settingsHeaderBack,
    showBackArrow: true,
    rightActions: settingsHeaderRightActions,
  }, [settingsTitleNode, settingsHeaderRightActions, settingsHeaderBack, isActive, embeddedInWorkbench]);

  // 挂载时、以及（经典壳保活）设置视图重新成为当前视图时消费 pending settings route。
  // 很多入口只写 pending route 再切视图、不派发 SETTINGS_NAVIGATE_TAB（迁移横幅、
  // 初始化失败通知、欢迎引导、恢复回执……）；设置页已保活挂载时只在挂载时读取会
  // 落在上次停留的分区。视图切回时补消费一次，所有这类入口一并修正。
  const { isActive: isSettingsViewActive } = useViewVisibility('settings');
  useEffect(() => {
    const pending = consumePendingSettingsRoute();
    if (pending) {
      const inferredSubTab =
        (pending.tab === 'data-governance' || (pending.tab as string) === 'data') &&
        !pending.dataGovernanceTab
          ? resolveMaintenanceGovernanceTab()
          : pending.dataGovernanceTab;
      applySettingsRoute({
        ...pending,
        dataGovernanceTab: inferredSubTab,
      });
      // 程序化直达某分区：移动端跳过分区列表，直接进入内容态
      setMobileNavView('content');
    }
  }, [applySettingsRoute, isSettingsViewActive, setMobileNavView]);

  // P1-09: 监听命令面板的 tab 跳转事件
  useAppEvent(
    APP_EVENTS.SETTINGS_NAVIGATE_TAB,
    (detail) => {
      const tab = detail.tab;
      if (tab) {
        // 事件已直达：同时清掉配套写入的 pending route，免得下次挂载/切回时重复跳转
        const pending = consumePendingSettingsRoute();
        const matching = pending?.tab === tab ? pending : null;
        const requestedSubTab = detail.dataGovernanceTab ?? matching?.dataGovernanceTab;
        const inferredSubTab =
          (tab === 'data-governance' || (tab as string) === 'data') &&
          !requestedSubTab
            ? resolveMaintenanceGovernanceTab()
            : requestedSubTab;
        applySettingsRoute({
          ...matching,
          ...detail,
          dataGovernanceTab: inferredSubTab,
        });
        // 程序化直达某分区：移动端跳过分区列表，直接进入内容态
        setMobileNavView('content');
      }
    },
    [applySettingsRoute],
  );

  // Preserve section-specific redirects (workbench -> apis on mobile platforms).
  useEffect(() => {
    const redirect = activeSectionEntry?.value.redirect?.({ isMobile });
    if (redirect) {
      setActiveTab(redirect);
    }
  }, [activeTab, activeSectionEntry, isMobile, setActiveTab]);

  // 「插件管理」挂载后并入旧「插件」页签（微信渠道插件已内置进管理页）：
  // 历史入口、命令面板或搜索直达 'plugins' 时统一落到 'plugin-manager'，避免出现第二个插件页。
  useEffect(() => {
    if (hasPluginManager && activeTab === 'plugins') {
      setActiveTab('plugin-manager');
    }
  }, [activeTab, hasPluginManager, setActiveTab]);

  // 从 API 配置页切换到其他页时，触发一次自动分配模型
  const prevActiveTabRef = useRef<string | null>(null);
  useEffect(() => {
    const prevTab = prevActiveTabRef.current;
    prevActiveTabRef.current = activeTab;

    if (prevTab === 'apis' && activeTab !== 'apis') {
      (async () => {
        try {
          const result = await runAssignmentWrite(async () => {
            const { autoAssignAllModels } = await import('@/features/chat/readiness/autoAssignModel');
            return autoAssignAllModels();
          });
          if (result.assigned) {
            console.log(`[Settings] Auto-assigned ${result.assignedCount} model(s): ${result.assignedModelNames.join(', ')}`);
          } else {
            console.log(`[Settings] Auto-assign skipped: ${result.reason ?? 'no changes'}`);
          }
        } catch (err) {
          console.error('[Settings] Auto-assign failed:', err);
        }
      })();
    }
  }, [activeTab]);

  useEffect(() => {
    loadConfig();
  }, []);

  // 宽窄窗口共用同一个增量保存队列。初次读取以及跨断点不应全量回写旧配置。
  const { savePreferences } = shell;
  useEffect(() => {
    if (!loading && config.autoSave && configLoadedRef.current) {
      const timeoutId = setTimeout(() => { void savePreferences(); }, 1000);
      return () => clearTimeout(timeoutId);
    }
  }, [config.autoSave, config.theme, config.themePalette, loading, savePreferences,
    config.webSearchGoogleEndpoint,
    // 🔧 修复：搜索引擎 API key 变更也需触发自动保存，避免用户配置后未保存即离开
    config.webSearchGoogleKey, config.webSearchSerpApiKey, config.webSearchTavilyKey,
    config.webSearchBraveKey, config.webSearchSearxngKey, config.webSearchZhipuKey,
    config.webSearchBochaKey, config.webSearchDeepseekKey, config.webSearchSearxngEndpoint, config.webSearchGoogleCx,
    config.webSearchDeepseekNeedContent,
    config.webSearchEngine, config.webSearchTimeoutMs, config.webSearchInjectSnippetMax,
    config.webSearchInjectTotalMax, config.webSearchWhitelist, config.webSearchBlacklist,
  ]);

  // Ensure the settings scroll viewport remains vertically scrollable across all viewports
  // (desktop 1440px, tablet 768px/125%, mobile 360px) and dynamic lazy/async tab mounts.
  useEffect(() => {
    if (!settingsScrollElement) return;
    settingsScrollElement.style.touchAction = 'pan-x pan-y';
    settingsScrollElement.style.overscrollBehaviorY = 'contain';
    settingsScrollElement.style.overflowY = 'auto';
  }, [settingsScrollElement, activeTab, mobileNavView]);

  const pendingTabChange = useSettingsShellStore((state) => state.pendingTabChange);
  const [discardVersion, setDiscardVersion] = useState(0);
  const lastEditor = useRef<HTMLElement | null>(null);
  const restoreEditor = useRef(false);
  React.useLayoutEffect(() => {
    if (!isActive) return;
    return () => {
      const store = useSettingsShellStore.getState();
      restoreEditor.current = false;
      if (store.pendingTabChange) store.cancelPendingTabChange();
    };
  }, [isActive]);

  if (loading && !useStandaloneMobileShell) {
    return (
      <div className="settings absolute inset-0 min-w-0 max-w-full flex flex-col overflow-hidden bg-[color:var(--shell-workspace-panel)]">
        <div className="flex-1 flex items-center justify-center">
          <div className="text-muted-foreground" role="status">{t('settings:loading')}</div>
        </div>
      </div>
    );
  }

  // P0-1 移动端分区导航：进入某分区内容态（替代旧 chip rail 的横滑切换）
  const openMobileSection = (tab: string) => {
    setActiveTab(tab);
    setMobileNavView('content');
  };

  const renderMobileSectionList = () => (
    <SettingsMobileNavigation
      returnPosition={directoryPosition}
      categories={sidebarCategories}
      items={sidebarNavItems}
      searchIndex={settingsSearchIndex}
      query={mobileSearchQuery}
      onQueryChange={setMobileSearchQuery}
      onOpenTab={openMobileSection}
    />
  );

  // Props stay in the shell, and are evaluated only for the active section.
  const sectionProps: SettingsSectionPropsFactories = {
    apis: () => ({
      vendors, sortedVendors, selectedVendor, selectedVendorId, setSelectedVendorId,
      selectedVendorModels, selectedVendorIsSiliconflow, openAICodexAuthenticated,
      profileCountByVendor, vendorBusy, vendorSaving, isEditingVendor, vendorFormData,
      setVendorFormData, testingApi, handleOpenVendorModal, handleStartEditVendor,
      handleCancelEditVendor, handleSaveEditVendor, handleDeleteVendor, handleSaveVendorBaseUrl,
      handleSaveVendorApiKey, handleClearVendorApiKey, handleOpenModelEditor, inlineEditState,
      setInlineEditState, handleSaveInlineEdit, isAddingNewModel, handleAddModelInline,
      handleCancelAddModel: () => { setInlineEditState(null); setIsAddingNewModel(false); },
      convertProfileToApiConfig: (profile, vendor) => convertProfileToApiConfig(profile, vendor),
      handleToggleModelProfile, handleDeleteModelProfile, handleToggleFavorite, testApiConnection,
      handleSiliconFlowConfig, handleBatchCreateConfigs, handleBatchConfigsCreated,
      onReorderVendors: handleReorderVendors,
      onAddVendorModels: handleAddVendorModels,
      triggerPostSaveAutoFlow,
      isSmallScreen: effectiveMobilePanelMode,
      mobileVendorDetailOpen,
      onMobileVendorDetailOpenChange: setMobileVendorDetailOpen,
      scrollElement: settingsScrollElement,
      deepseekCapabilities: {
        config,
        changeConfig: updates => setConfig(prev => ({ ...prev, ...updates })),
        assignAsr: async id => {
          await saveSingleAssignmentField('voice_input_asr_model_config_id', id);
          setConfig(prev => ({ ...prev, voice_input_asr_model_config_id: id ?? '' }));
        },
        enableModel: async profile => { await upsertModelProfile({ ...profile, enabled: true, status: 'enabled' }); },
      },
    }),
    search: () => ({ config, setConfig, deepseekProviderConfigured: vendors.some(vendor =>
      vendor.id === 'builtin-deepseek' && Boolean(vendor.apiKey?.trim())) }),
    models: () => ({
      config, setConfig, apiConfigs: config.apiConfigs, toUnifiedModelInfo,
      getAllEnabledApis, getEmbeddingApis, getRerankerApis, getAsrApis,
      getImageGenerationApis, saveSingleAssignmentField,
    }),
    plugins: () => ({ models: toUnifiedModelInfo(getAllEnabledApis()) }),
    mcp: () => ({
      servers: mcpServers,
      serverStatusMap,
      toolsByServer: {
        // 为内置服务器添加工具列表
        [BUILTIN_SERVER_ID]: {
          items: getBuiltinServer().tools.map(t => ({ name: t.name, description: t.description })),
          at: Date.now()
        },
        ...mcpCachedDetails.toolsByServer
      },
      prompts: mcpCachedDetails.prompts,
      resources: mcpCachedDetails.resources,
      lastCacheUpdatedAt, cacheCapacity, isLoading: isMcpLoading, lastError,
      onAddServer: handleAddMcpTool,
      onSaveServer: handleSaveMcpServer,
      onDeleteServer: handleDeleteMcpTool,
      onTestServer: handleTestServer,
      testStep: mcpTestStep,
      onReconnect: handleReconnectClient,
      onHealthCheck: handleRunHealthCheck,
      onClearCache: handleClearCaches,
      onOpenPolicy: handleOpenMcpPolicy,
      onCreateServer: handleCreateMcpTool,
      onEditServer: useStandaloneMobileShell ? (server) => handleEditMcpTool(server as McpToolConfig, mcpServers.findIndex((s) => s.id === server.id)) : undefined,
      scrollElement: settingsScrollElement,
    }),
    statistics: () => ({ embedded: true, mode: 'stats' }),
    automation: () => ({ invoke, listen: isTauri ? tauriListen as unknown as AutomationListen : null }),
    'data-governance': () => ({ tabTarget: dataGovernanceTabTarget }),
    general: () => ({
      topbarTopMargin, topbarTopMarginLoaded, setTopbarTopMargin,
      logTypeForOpen, setLogTypeForOpen,
      showRawRequest: showRawRequest ?? false,
      showRawRequestLoaded: showRawRequest !== null,
      setShowRawRequest, invoke, topbarMarginStatus, rawRequestStatus,
    }),
    appearance: () => ({
      uiZoom, zoomLoading, zoomSaving, zoomStatus, handleZoomChange, handleZoomReset,
      uiFont, fontLoading, fontSaving, handleFontChange, handleFontReset,
      uiFontSize, fontSizeLoading, fontSizeSaving, handleFontSizeChange, handleFontSizeReset,
      themeMode, isSystemDark, setThemeMode, themePalette, setThemePalette,
      customColor, setCustomColor, isTauriEnvironment, invoke,
    }),
    params: () => ({
      extra, setExtra, invoke, handleSaveChatStreamTimeout, handleToggleChatStreamAutoCancel,
      retryLoadParams,
    }),
    'voice-input': () => ({ voiceInputAssignedModel }),
    memory: () => ({}),
    workbench: () => ({}),
    'document-processing': () => ({}),
    shortcuts: () => ({ className: 'min-h-[500px]', scrollElement: settingsScrollElement }),
    about: () => ({}),
  };

  // 渲染主内容区域（mobilePageMode：移动端二级内容页）
  const renderSettingsMainContent = ({ mobilePageMode = false }: { mobilePageMode?: boolean } = {}) => (
    <SettingsMainContent
      key={discardVersion}
      tabOffsets={tabOffsets}
      activeTab={activeTab}
      setActiveTab={setActiveTab}
      activeCategory={activeCategory}
      activeSectionEntry={activeSectionEntry}
      settingsNavigationId={settingsNavigationId}
      mobilePageMode={mobilePageMode}
      mobileVendorDetailOpen={mobileVendorDetailOpen}
      effectiveMobilePanelMode={effectiveMobilePanelMode}
      isSmallScreen={isSmallScreen}
      isMobile={isMobile}
      setSettingsScrollElement={setSettingsScrollElement}
      sectionProps={sectionProps}
      t={t}
      mcpPreview={mcpPreview}
      stripMcpPrefix={stripMcpPrefix}
      handleClosePreview={handleClosePreview}
      mcpPolicyModal={mcpPolicyModal}
      setMcpPolicyModal={setMcpPolicyModal}
      renderMcpToolEditor={renderMcpToolEditor}
      invoke={invoke}
      setConfig={setConfig}
    />
  );

  const renderRightPanel = () => (
    <SettingsMobileRightPanel
      rightPanelType={rightPanelType}
      modelEditor={modelEditor}
      handleSaveModelProfileAndClose={handleSaveModelProfileAndClose}
      handleCloseModelEditor={handleCloseModelEditor}
      renderMcpToolEditorEmbedded={renderMcpToolEditorEmbedded}
      renderMcpPolicyEditorEmbedded={renderMcpPolicyEditorEmbedded}
      mcpPreview={mcpPreview}
      stripMcpPrefix={stripMcpPrefix}
      t={t}
      vendorModalOpen={vendorModalOpen}
      editingVendor={editingVendor}
      handleSaveVendorModal={handleSaveVendorModal}
      closeRightPanel={closeRightPanel}
      setVendorModalOpen={setVendorModalOpen}
      setEditingVendor={setEditingVendor}
      vendorConfigModalRef={vendorConfigModalRef}
    />
  );

  const appMenuDemoDialog = (
    <DsDialog open={showAppMenuDemo} onOpenChange={setShowAppMenuDemo} maxWidth="max-w-[min(calc(100vw-2rem),56rem)]">
      <DsDialogHeader>
        <DsDialogTitle className="flex items-center gap-2">
          <Stack size={20} />
          {t('acknowledgements.ui_components.app_menu')}
        </DsDialogTitle>
        <DsDialogDescription>
          {t('acknowledgements.ui_components.app_menu_desc')}
        </DsDialogDescription>
      </DsDialogHeader>
      <DsDialogBody overlayScroll>
        <AppMenuDemo />
      </DsDialogBody>
    </DsDialog>
  );

  const withModelSession = (content: React.ReactNode) => (
    <ModelSettingsContext.Provider value={modelSession}>{content}</ModelSettingsContext.Provider>
  );

  const isSectionsLevel = useStandaloneMobileShell && mobileNavView === 'sections';
  const saveFeedback = shell.saveStatus === 'failed' ? (
    <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 px-4 py-2 text-sm">
      <span className="min-w-0 flex-1 text-destructive [overflow-wrap:anywhere]">{t('settings:notifications.silent_save_failed')}</span>
      <DsButton variant="outline" size="sm" onClick={shell.retrySave}>
        {t('common:retry')}
      </DsButton>
    </div>
  ) : shell.saveStatus === 'saving' ? (
    <div role="status" className="shrink-0 px-4 py-2 text-sm text-muted-foreground">{t('common:saving')}</div>
  ) : null;

  // 确认属于设置页，不能留在退场的分区或 Suspense 后面。保活页仅在明确放弃后重建草稿。
  const decideLeave = (discard: boolean) => {
    const store = useSettingsShellStore.getState();
    restoreEditor.current = !discard;
    if (discard) setDiscardVersion(version => version + 1);
    if (discard && store.pendingTabChange) store.confirmPendingTabChange();
    else if (store.pendingTabChange) store.cancelPendingTabChange();
    shell.decideBack(discard && !store.pendingTabChange);
  };
  const leaveDialog = (
    <DsAlertDialog
      open={isActive && (pendingTabChange !== null || !!shell.confirmBack)}
      onOpenChange={(open) => { if (!open) decideLeave(false); }}
      onExitComplete={() => {
        // 旋转可能移除发起确认的顶栏或侧栏按钮。优先保留弹窗自身恢复的焦点。
        if (!restoreEditor.current) return;
        restoreEditor.current = false;
        requestAnimationFrame(() => {
          const editor = lastEditor.current;
          if (document.activeElement !== document.body || !editor || !isBackHostActive(editor)) return;
          editor.focus({ preventScroll: true });
          editor.scrollIntoView({ block: 'nearest' });
        });
      }}
      title={t('workbench:settings.unsavedTabGuard.title', {
        defaultValue: '有未保存的更改，确定要切换吗？',
      })}
      description={t('workbench:settings.unsavedTabGuard.desc', {
        defaultValue: '当前设置页还有尚未保存的修改，切换标签页将放弃这些未保存内容。',
      })}
      confirmText={t('workbench:settings.unsavedTabGuard.confirm', {
        defaultValue: '放弃并切换',
      })}
      cancelText={t('workbench:settings.unsavedTabGuard.cancel', {
        defaultValue: '留在此页',
      })}
      confirmVariant="warning"
      onConfirm={() => decideLeave(true)}
    />
  );

  // 独立页面在 768px 两侧复用同一棵分区树，避免旋转时丢失未提交的输入、选区和焦点。
  // 宽屏没有滑动侧栏、遮罩或右屏。嵌入式窗口继续由 WorkbenchSidebarLayout 承载。
  const standaloneContent = (
    <ShellViewSwitch
      viewKey={loading ? 'loading' : isSectionsLevel ? 'sections' : 'content'}
      direction={isSectionsLevel ? -1 : 1}
      className="flex min-h-0 flex-1 flex-col"
    >
      {loading ? (
        <SettingsMobileLoadingSkeleton categories={sidebarCategories} />
      ) : (
        <MobileSlidingLayout
          sidebar={useStandaloneMobileShell ? <div aria-hidden className="h-0" /> : null}
          rightPanel={useStandaloneMobileShell && !isSectionsLevel ? renderRightPanel() : undefined}
          screenPosition={screenPosition}
          onScreenPositionChange={handleScreenPositionChange}
          sidebarWidth={useStandaloneMobileShell ? 'auto' : 0}
          rightPanelEnabled={rightPanelType !== 'none'}
          rightPanelSwipeEnabled={false}
          enableGesture={false}
          threshold={0.3}
          showSidebarAppNavigation={false}
          showContentOverlay={useStandaloneMobileShell}
          mainContentClassName={useStandaloneMobileShell ? 'settings-mobile-sheet-layout-content' : undefined}
          className="min-h-0 flex-1"
        >
          <div
            className="flex h-full min-h-0 w-full flex-col overflow-hidden text-foreground"
            data-settings-mobile-level={useStandaloneMobileShell ? mobileNavView : undefined}
          >
            {saveFeedback}
            {isSectionsLevel ? renderMobileSectionList() : renderSettingsMainContent({ mobilePageMode: useStandaloneMobileShell })}
          </div>
        </MobileSlidingLayout>
      )}
    </ShellViewSwitch>
  );
  const dragZone = useStandaloneMobileShell && (
    <MacTopSafeDragZone className="settings-top-safe-drag-zone shrink-0" style={SETTINGS_TOP_SAFE_DRAG_ZONE_STYLE} />
  );

  // ===== 桌面端布局 =====
  return withModelSession(
    <div
      ref={shell.mobileRootRef}
      onFocusCapture={({ target }) => {
        if (target.matches('input, textarea, [contenteditable="true"]') && target.closest('[data-settings-panel-tab]')) {
          lastEditor.current = target;
        }
      }}
      className={useStandaloneMobileShell
        ? 'settings relative flex h-full min-h-0 flex-1 w-full min-w-0 max-w-full flex-col overflow-hidden bg-[color:var(--shell-workspace-panel)]'
        : 'settings absolute inset-0 flex flex-col overflow-hidden bg-[color:var(--shell-workspace-panel)] min-w-0 max-w-full'}
      data-wb-settings-content-ready
      data-wb-settings-active-tab={activeTab}
      data-wb-settings-embedded={embeddedInWorkbench ? 'true' : undefined}
      data-settings-mobile-sheet-level={useStandaloneMobileShell ? mobileNavView : undefined}
      style={useStandaloneMobileShell ? { paddingBottom: 'var(--android-safe-area-bottom, env(safe-area-inset-bottom, 0px))' } : undefined}
    >
      <UnifiedErrorHandler errors={mcpErrors} onDismiss={dismissMcpError} onClearAll={clearMcpErrors} />
      {dragZone}
      {embeddedInWorkbench ? <>{saveFeedback}{renderSettingsMainContent()}</> : standaloneContent}
      {!useStandaloneMobileShell && (
        <SettingsDesktopDialogs
          modelEditor={modelEditor}
          handleSaveModelProfile={handleSaveModelProfile}
          setModelEditor={setModelEditor}
          vendorModalOpen={vendorModalOpen}
          editingVendor={editingVendor}
          setVendorModalOpen={setVendorModalOpen}
          setEditingVendor={setEditingVendor}
          handleSaveVendorModal={handleSaveVendorModal}
          modelDeleteDialog={modelDeleteDialog}
          setModelDeleteDialog={setModelDeleteDialog}
          confirmDeleteModelProfile={confirmDeleteModelProfile}
          vendorDeleteDialog={vendorDeleteDialog}
          setVendorDeleteDialog={setVendorDeleteDialog}
          confirmDeleteVendor={confirmDeleteVendor}
          t={t}
        />
      )}
      {leaveDialog}
      {appMenuDemoDialog}
    </div>
  );
};
