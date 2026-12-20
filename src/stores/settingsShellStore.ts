import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import type { PendingSettingsRoute } from '@/utils/pendingSettingsTab';
import type { DashboardTab } from '@/types/dataGovernance';

export type SettingsDirtyChecker = () => boolean;

const dirtyCheckerRegistry = new Map<string, SettingsDirtyChecker>();

/** 注册当前设置页的未保存脏态检查函数；返回注销函数。 */
export function registerSettingsDirtyChecker(id: string, checker: SettingsDirtyChecker): () => void {
  dirtyCheckerRegistry.set(id, checker);
  return () => {
    if (dirtyCheckerRegistry.get(id) === checker) {
      dirtyCheckerRegistry.delete(id);
    }
  };
}

/** 查询当前是否存在任意未保存的设置修改。 */
export function hasDirtySettings(): boolean {
  for (const checker of dirtyCheckerRegistry.values()) {
    try {
      if (checker()) return true;
    } catch {
      // 忽略异常检查器，避免阻断正常切换
    }
  }
  return false;
}

/** 轻量钩子：在设置子页组件内一键注册未保存脏态检查。 */
export function useRegisterSettingsDirtyCheck(
  id: string,
  dirtyOrChecker: boolean | SettingsDirtyChecker,
): void {
  const latestRef = useRef(dirtyOrChecker);
  latestRef.current = dirtyOrChecker;

  useEffect(() => {
    return registerSettingsDirtyChecker(id, () => {
      const current = latestRef.current;
      return typeof current === 'function' ? Boolean(current()) : Boolean(current);
    });
  }, [id]);
}

export type DataGovernanceTabTarget = {
  tab: DashboardTab;
  requestId: number;
};

export type SettingsSectionTarget = {
  section: 'tool-permissions';
  requestId: number;
};

export type StatsRange = '7' | '30' | '90';

interface SettingsShellState {
  activeTab: string;
  statsRange: StatsRange;
  statsTrendRange: StatsRange;
  pendingTabChange: string | null;
  dataGovernanceTabTarget: DataGovernanceTabTarget | null;
  pendingSectionTarget: SettingsSectionTarget | null;
  setActiveTab: (tab: string) => void;
  /** 带未保存脏态检查的 Tab 切换：干净时立即切换并返回 true；存在未保存更改时挂起确认并返回 false。 */
  requestTabChange: (tab: string) => boolean;
  confirmPendingTabChange: () => string | null;
  cancelPendingTabChange: () => void;
  registerDirtyChecker: (id: string, checker: SettingsDirtyChecker) => () => void;
  hasDirtySettings: () => boolean;
  requestDataGovernanceTab: (tab: unknown) => void;
  requestSettingsSection: (section: unknown) => void;
  consumeSettingsSection: (requestId?: number) => void;
  applySettingsRoute: (route: PendingSettingsRoute) => void;
}

const DATA_GOVERNANCE_TABS: ReadonlySet<string> = new Set([
  'overview',
  'recovery',
  'archive',
  'backup',
  'sync',
  'audit',
  'cache',
  'debug',
]);

const DATA_GOVERNANCE_TAB_ALIASES: Record<string, DashboardTab> = {
  trash: 'archive',
};

const SETTINGS_TAB_MAPPING: Record<string, string> = {
  app: 'general',
  general: 'general',
  appearance: 'appearance',
  automation: 'automation',
  automations: 'automation',
  api: 'apis',
  apis: 'apis',
  search: 'search',
  models: 'models',
  mcp: 'mcp',
  plugins: 'plugins',
  plugin: 'plugins',
  statistics: 'statistics',
  data: 'data-governance',
  'data-governance': 'data-governance',
  params: 'params',
  shortcuts: 'shortcuts',
  about: 'about',
  'voice-input': 'voice-input',
  voice: 'voice-input',
  dictation: 'voice-input',
  memory: 'memory',
  workbench: 'workbench',
  'document-processing': 'document-processing',
  documents: 'document-processing',
  pdf: 'document-processing',
  ocr: 'document-processing',
};

function normalizeDataGovernanceTab(value: unknown): DashboardTab | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed in DATA_GOVERNANCE_TAB_ALIASES) {
    return DATA_GOVERNANCE_TAB_ALIASES[trimmed];
  }
  return DATA_GOVERNANCE_TABS.has(trimmed) ? (trimmed as DashboardTab) : null;
}

function normalizeSettingsTab(value: string): string {
  const trimmed = value.trim();
  return SETTINGS_TAB_MAPPING[trimmed] ?? trimmed;
}

export const useSettingsShellStore = create<SettingsShellState>()((set, get) => ({
  activeTab: 'apis',
  statsRange: '30',
  statsTrendRange: '30',
  pendingTabChange: null,
  dataGovernanceTabTarget: null,
  pendingSectionTarget: null,
  setActiveTab: (tab) => set({ activeTab: tab, pendingTabChange: null }),
  requestTabChange: (tab) => {
    if (tab === get().activeTab) return true;
    if (hasDirtySettings()) {
      set({ pendingTabChange: tab });
      return false;
    }
    set({ activeTab: tab, pendingTabChange: null });
    return true;
  },
  confirmPendingTabChange: () => {
    const target = get().pendingTabChange;
    if (!target) return null;
    set({ activeTab: target, pendingTabChange: null });
    return target;
  },
  cancelPendingTabChange: () => set({ pendingTabChange: null }),
  registerDirtyChecker: registerSettingsDirtyChecker,
  hasDirtySettings,
  requestDataGovernanceTab: (tab) => {
    const normalized = normalizeDataGovernanceTab(tab);
    if (!normalized) return;

    set((state) => ({
      dataGovernanceTabTarget: {
        tab: normalized,
        requestId: (state.dataGovernanceTabTarget?.requestId ?? 0) + 1,
      },
    }));
  },
  requestSettingsSection: (section) => {
    if (section !== 'tool-permissions') return;

    set((state) => ({
      pendingSectionTarget: {
        section: 'tool-permissions',
        requestId: (state.pendingSectionTarget?.requestId ?? 0) + 1,
      },
    }));
  },
  consumeSettingsSection: (requestId) => {
    set((state) => {
      if (!state.pendingSectionTarget) return state;
      if (requestId !== undefined && state.pendingSectionTarget.requestId !== requestId) {
        return state;
      }
      return { pendingSectionTarget: null };
    });
  },
  applySettingsRoute: (route) => {
    const mappedTab = normalizeSettingsTab(route.tab);
    set({ activeTab: mappedTab });

    if (mappedTab === 'data-governance') {
      get().requestDataGovernanceTab(route.dataGovernanceTab);
    }
    if (mappedTab === 'mcp' && route.section === 'tool-permissions') {
      get().requestSettingsSection(route.section);
    }
  },
}));
