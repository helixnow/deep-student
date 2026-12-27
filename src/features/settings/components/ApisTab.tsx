/**
 * API配置管理 Tab 组件
 * 
 * 重构后的薄壳组件：接收 props 并通过 VendorSettingsContext 提供给子组件。
 * 实际渲染逻辑拆分到 VendorSidebar 和 VendorDetailPanel。
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { SettingSection } from './SettingsCommon';
import { VendorSettingsProvider, type VendorSettingsContextValue } from './VendorSettingsContext';
import { useModelSettingsSession } from './modelSettingsSession';
import { ModelSettingsLoadState, type ModelLoadState } from './ModelSettingsLoadState';
import { VendorSidebar } from './VendorSidebar';
import { VendorDetailPanel } from './VendorDetailPanel';
import type { DeepSeekCapabilitySettings } from './DeepSeekCapabilities';
import { QuickByokProvisionerCard } from '../byok';
import { ShellViewSwitch } from '@/components/ui/ShellViewSwitch';
import { isVendorConfiguredForSidebar } from '@/utils/vendorAuth';
import type { VendorConfig, ModelProfile, ApiConfig } from '@/types';

// 内联编辑状态类型（保持向后兼容）
interface InlineEditState {
  profileId: string;
  api: ApiConfig;
}

interface ApisTabProps {
  vendors: VendorConfig[];
  sortedVendors: VendorConfig[];
  selectedVendor: VendorConfig | null;
  selectedVendorId: string | null;
  setSelectedVendorId: (id: string | null) => void;
  selectedVendorModels: Array<{ profile: ModelProfile; api: ApiConfig }>;
  selectedVendorIsSiliconflow: boolean;
  openAICodexAuthenticated?: boolean;
  profileCountByVendor: Map<string, number>;
  vendorBusy: boolean;
  vendorLoadState?: ModelLoadState;
  retryLoadVendors?: () => void;
  vendorSaving: boolean;
  isEditingVendor: boolean;
  vendorFormData: Partial<VendorConfig>;
  setVendorFormData: React.Dispatch<React.SetStateAction<Partial<VendorConfig>>>;
  testingApi: string | null;
  handleOpenVendorModal: (vendor?: VendorConfig | null) => void;
  handleStartEditVendor: (vendor: VendorConfig) => void;
  handleCancelEditVendor: () => void;
  handleSaveEditVendor: () => void;
  handleDeleteVendor: (vendor: VendorConfig, options?: { skipConfirm?: boolean }) => void | Promise<boolean>;
  handleSaveVendorBaseUrl: (vendorId: string, baseUrl: string) => boolean | void | Promise<boolean | void>;
  handleSaveVendorApiKey: (vendorId: string, apiKey: string) => void;
  handleClearVendorApiKey: (vendorId: string) => void;
  handleOpenModelEditor: (vendor: VendorConfig, profile?: ModelProfile) => void;
  inlineEditState: InlineEditState | null;
  setInlineEditState: (state: InlineEditState | null) => void;
  handleSaveInlineEdit: (api: ApiConfig) => Promise<void>;
  isAddingNewModel: boolean;
  handleAddModelInline: (vendor: VendorConfig) => void;
  handleCancelAddModel: () => void;
  convertProfileToApiConfig: (profile: ModelProfile, vendor: VendorConfig) => ApiConfig;
  handleToggleModelProfile: (profile: ModelProfile, enabled: boolean) => void;
  handleDeleteModelProfile: (profile: ModelProfile, options?: { skipConfirm?: boolean }) => void;
  handleToggleFavorite: (profile: ModelProfile) => void;
  testApiConnection: (api: ApiConfig) => Promise<void>;
  handleSiliconFlowConfig: (config: any) => Promise<string | undefined> | void;
  handleBatchCreateConfigs: (configs: any[]) => Promise<any> | void | undefined;
  handleBatchConfigsCreated: (mapping: { [key: string]: string }) => void | Promise<void>;
  onReorderVendors: (reorderedVendors: VendorConfig[]) => void;
  onAddVendorModels?: (vendor: VendorConfig, models: Array<{ modelId: string; label: string }>) => Promise<void>;
  isSmallScreen?: boolean;
  modelLibrary?: VendorSettingsContextValue['modelLibrary'];
  /** 移动端两级导航：是否处于「供应商详情」态（P1-6，由 Settings 顶栏返回键联动） */
  mobileVendorDetailOpen?: boolean;
  /** 移动端两级导航：详情态切换回调（P1-6） */
  onMobileVendorDetailOpenChange?: (open: boolean) => void;
  /** Settings 外层滚动视口，供模型长列表虚拟化复用。 */
  scrollElement?: HTMLElement | null;
  deepseekCapabilities?: DeepSeekCapabilitySettings;
}

export const ApisTab: React.FC<ApisTabProps> = (props) => {
  const { t } = useTranslation(['settings', 'common']);
  const isSmallScreen = props.isSmallScreen ?? false;
  const mobileVendorDetailOpen = props.mobileVendorDetailOpen ?? false;
  const hasAnyConfiguredModel = props.vendors.some((vendor) =>
    isVendorConfiguredForSidebar(vendor, props.openAICodexAuthenticated ?? false),
  );

  const [externalImportTriggerSeq, setExternalImportTriggerSeq] = React.useState(0);

  const request = props.modelLibrary?.importRequest;
  React.useEffect(() => {
    if (isSmallScreen && request) props.onMobileVendorDetailOpenChange?.(true);
  }, [isSmallScreen, request, props.onMobileVendorDetailOpenChange]);

  const session = useModelSettingsSession();
  const state = props.vendorLoadState ?? session?.vendorLoadState ?? 'ready';
  if (state !== 'ready') {
    return <ModelSettingsLoadState state={state} retry={props.retryLoadVendors ?? session?.retryLoadVendors} />;
  }

  // 将 props 映射为 Context value
  const contextValue: VendorSettingsContextValue = {
    vendors: props.vendors,
    sortedVendors: props.sortedVendors,
    selectedVendor: props.selectedVendor,
    selectedVendorId: props.selectedVendorId,
    setSelectedVendorId: props.setSelectedVendorId,
    selectedVendorModels: props.selectedVendorModels,
    selectedVendorIsSiliconflow: props.selectedVendorIsSiliconflow,
    openAICodexAuthenticated: props.openAICodexAuthenticated ?? false,
    profileCountByVendor: props.profileCountByVendor,
    vendorBusy: props.vendorBusy,
    vendorSaving: props.vendorSaving,
    isEditingVendor: props.isEditingVendor,
    vendorFormData: props.vendorFormData,
    setVendorFormData: props.setVendorFormData,
    testingApi: props.testingApi,
    inlineEditState: props.inlineEditState,
    setInlineEditState: props.setInlineEditState,
    isAddingNewModel: props.isAddingNewModel,
    isSmallScreen,
    openMobileVendorDetail: () => props.onMobileVendorDetailOpenChange?.(true),
    closeMobileVendorDetail: () => props.onMobileVendorDetailOpenChange?.(false),
    handleOpenVendorModal: props.handleOpenVendorModal,
    handleStartEditVendor: props.handleStartEditVendor,
    handleCancelEditVendor: props.handleCancelEditVendor,
    handleSaveEditVendor: props.handleSaveEditVendor,
    handleDeleteVendor: props.handleDeleteVendor,
    handleSaveVendorBaseUrl: props.handleSaveVendorBaseUrl,
    handleSaveVendorApiKey: props.handleSaveVendorApiKey,
    handleClearVendorApiKey: props.handleClearVendorApiKey,
    handleOpenModelEditor: props.handleOpenModelEditor,
    handleSaveInlineEdit: props.handleSaveInlineEdit,
    handleAddModelInline: props.handleAddModelInline,
    handleCancelAddModel: props.handleCancelAddModel,
    handleToggleModelProfile: props.handleToggleModelProfile,
    handleDeleteModelProfile: props.handleDeleteModelProfile,
    handleToggleFavorite: props.handleToggleFavorite,
    testApiConnection: props.testApiConnection,
    handleSiliconFlowConfig: props.handleSiliconFlowConfig,
    handleBatchCreateConfigs: props.handleBatchCreateConfigs,
    handleBatchConfigsCreated: props.handleBatchConfigsCreated,
    onReorderVendors: props.onReorderVendors,
    onAddVendorModels: props.onAddVendorModels,
    modelLibrary: props.modelLibrary,
    onOpenExternalImport: () => setExternalImportTriggerSeq((prev) => prev + 1),
  };

  return (
    <div className="@container/apis space-y-4">
      {session?.vendorRefreshAvailable && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {t('settings:vendor_panel.list_title')}
          <DsButton size="sm" variant="outline" onClick={session.retryLoadVendors}>
            {t('common:refresh')}
          </DsButton>
        </div>
      )}
      <SettingSection
        dataTourId="settings-api"
        title={t('settings:sections.api_config_title')}
        description={t('settings:sections.api_config_desc')}
        hideHeader
        className="py-0"
        contentClassName="space-y-4"
      >
        {/* 移动端 Settings Sheet header 已渲染 tab 标题（故 hideHeader 防重复），
            这里单独补回分区描述，给从欢迎弹窗进来的新用户「这是什么/该做什么」的定位。
            移动端进入供应商详情态时隐藏，避免挤占详情面板。 */}
        {!(isSmallScreen && mobileVendorDetailOpen) && (
          <div className="space-y-3 border-b border-border/35 pb-4">
            <p className="text-sm text-muted-foreground">
              {t('settings:sections.api_config_desc')}
            </p>
            <QuickByokProvisionerCard
              mode="settings"
              defaultCollapsed={hasAnyConfiguredModel}
              externalImportTriggerSeq={externalImportTriggerSeq}
              onExternalImported={(res) => {
                if (res.vendorIds[0]) {
                  props.setSelectedVendorId(res.vendorIds[0]);
                }
              }}
            />
          </div>
        )}
        <VendorSettingsProvider value={contextValue}>
          {isSmallScreen ? (
            <ShellViewSwitch viewKey={mobileVendorDetailOpen ? 'vendor-detail' : 'vendor-list'} direction={mobileVendorDetailOpen ? 1 : -1}>
              {mobileVendorDetailOpen ? (
                <div className="w-full min-w-0 space-y-6">
                  <VendorDetailPanel key={props.selectedVendor?.id} scrollElement={props.scrollElement ?? null} deepseekCapabilities={props.deepseekCapabilities} />
                </div>
              ) : (
                <div className="w-full min-w-0">
                  <VendorSidebar />
                </div>
              )}
            </ShellViewSwitch>
          ) : (
            <div className="flex flex-col gap-6 @[520px]/apis:grid @[520px]/apis:grid-cols-[minmax(204px,228px)_1fr]">
              <VendorSidebar />
              <div className="space-y-6 w-full min-w-0">
                <VendorDetailPanel key={props.selectedVendor?.id} scrollElement={props.scrollElement ?? null} deepseekCapabilities={props.deepseekCapabilities} />
              </div>
            </div>
          )}
        </VendorSettingsProvider>
      </SettingSection>
    </div>
  );
};

export default ApisTab;
