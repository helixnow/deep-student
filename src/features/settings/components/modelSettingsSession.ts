import { createContext, useContext, type RefObject } from 'react';
import type { ApiConfig, VendorConfig } from '@/types';
import type { ModelLoadState } from './ModelSettingsLoadState';
import type { ModelEditorDraft } from './ShadApiEditModal';

// One settings window owns both lazy sections and their desktop/mobile editors.
// A new edit gets a new API object, even when the saved profile ID is reused.
export interface ModelSettingsSession {
  vendors: VendorConfig[];
  vendorLoadState: ModelLoadState;
  retryLoadVendors: () => void;
  modelLoadState: ModelLoadState;
  retryModels: () => void;
  vendorBusy: boolean;
  vendorRefreshAvailable: boolean;
  modelSave: { api: ApiConfig; status: 'saving' | 'failed' | 'conflict' } | null;
  mobileFormRef: RefObject<HTMLFormElement>;
  editorDrafts: WeakMap<ApiConfig, ModelEditorDraft>;
}

export const ModelSettingsContext = createContext<ModelSettingsSession | null>(null);
export const useModelSettingsSession = () => useContext(ModelSettingsContext);
