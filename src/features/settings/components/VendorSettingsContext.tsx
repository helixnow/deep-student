/**
 * VendorSettingsContext
 * 
 * 将 vendor 相关的状态和操作通过 Context 提供给子组件，
 * 消除 ApisTab 30+ props 的 prop drilling 问题。
 */

import React, { createContext, useContext } from 'react';
import type { TFunction } from 'i18next';
import type { VendorConfig, ModelProfile, ApiConfig, ModelAssignments } from '@/types';
import type { VendorModelAddPayload } from './vendorModelService';

export type ModelBatchPatch = Partial<Pick<ModelProfile,
  'enabled' | 'isFavorite' | 'isMultimodal' | 'isReasoning' | 'isEmbedding' | 'isReranker' |
  'isImageGeneration' | 'supportsTools' | 'apiProtocol' | 'modelAdapter' | 'temperature' |
  'maxOutputTokens' | 'maxTokensLimit' | 'contextWindow'
>>;

export interface ModelRemoval {
  profileIds: string[];
  skipped: number;
  slots: (keyof ModelAssignments)[];
  /** Provider catalog when confirmation opened. Only profileIds may be removed. */
  originals: ModelProfile[];
}

export interface ModelLibraryActions {
  profiles: ModelProfile[];
  importRequest: number;
  prepareRemoval: (profileIds: string[]) => ModelRemoval;
  remove: (confirmed: ModelRemoval) => Promise<boolean>;
  update: (profileIds: string[], patch: ModelBatchPatch) => Promise<boolean>;
  sync: (additions: VendorModelAddPayload[], removal?: ModelRemoval) => Promise<void>;
}

export function getModelSlotLabel(slot: keyof ModelAssignments, t: TFunction) {
  return t(`settings:model_library.slots.${slot}`);
}

// 内联编辑状态类型
export interface InlineEditState {
  profileId: string;
  api: ApiConfig;
}

export interface VendorSettingsContextValue {
  // --- 状态 ---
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
  vendorSaving: boolean;
  isEditingVendor: boolean;
  vendorFormData: Partial<VendorConfig>;
  setVendorFormData: React.Dispatch<React.SetStateAction<Partial<VendorConfig>>>;
  testingApi: string | null;
  inlineEditState: InlineEditState | null;
  setInlineEditState: (state: InlineEditState | null) => void;
  isAddingNewModel: boolean;
  isSmallScreen: boolean;
  /** 移动端两级导航：从供应商列表进入详情（P1-6） */
  openMobileVendorDetail?: () => void;
  /** 移动端两级导航：从详情返回供应商列表（P1-6） */
  closeMobileVendorDetail?: () => void;

  // --- 操作 ---
  handleOpenVendorModal: (vendor?: VendorConfig | null) => void;
  handleStartEditVendor: (vendor: VendorConfig) => void;
  handleCancelEditVendor: () => void;
  handleSaveEditVendor: () => void;
  handleDeleteVendor: (vendor: VendorConfig, options?: { skipConfirm?: boolean }) => void | Promise<boolean>;
  handleSaveVendorBaseUrl: (vendorId: string, baseUrl: string) => boolean | void | Promise<boolean | void>;
  handleSaveVendorApiKey: (vendorId: string, apiKey: string) => void;
  handleClearVendorApiKey: (vendorId: string) => void;
  handleOpenModelEditor: (vendor: VendorConfig, profile?: ModelProfile) => void;
  handleSaveInlineEdit: (api: ApiConfig) => Promise<void>;
  handleAddModelInline: (vendor: VendorConfig) => void;
  handleCancelAddModel: () => void;
  handleToggleModelProfile: (profile: ModelProfile, enabled: boolean) => void;
  handleDeleteModelProfile: (profile: ModelProfile, options?: { skipConfirm?: boolean }) => void;
  handleToggleFavorite: (profile: ModelProfile) => void;
  testApiConnection: (api: ApiConfig) => Promise<void>;
  handleSiliconFlowConfig: (config: any) => Promise<string | undefined> | void;
  handleBatchCreateConfigs: (configs: any[]) => Promise<any> | void | undefined;
  handleBatchConfigsCreated: (mapping: { [key: string]: string }) => void | Promise<void>;
  onReorderVendors: (reorderedVendors: VendorConfig[]) => void;
  onAddVendorModels?: (vendor: VendorConfig, models: Array<{ modelId: string; label: string }>) => Promise<void>;
  modelLibrary?: ModelLibraryActions;
  /** 展开顶部内联外部工具导入面板 */
  onOpenExternalImport?: () => void;
}

const VendorSettingsContext = createContext<VendorSettingsContextValue | null>(null);

export const VendorSettingsProvider: React.FC<{
  value: VendorSettingsContextValue;
  children: React.ReactNode;
}> = ({ value, children }) => (
  <VendorSettingsContext.Provider value={value}>
    {children}
  </VendorSettingsContext.Provider>
);

export function useVendorSettings(): VendorSettingsContextValue {
  const ctx = useContext(VendorSettingsContext);
  if (!ctx) {
    throw new Error('useVendorSettings must be used within VendorSettingsProvider');
  }
  return ctx;
}
