/**
 * [R11-unsynced-ui] SyncTab 挂载行锁定测试
 *
 * 未同步文件清单常驻挂载，仅在已配置云端时提供受草稿保护的同步入口。
 * 同步计数、云端配置状态或最后同步时间发生变化时均须刷新。
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

// ============================================================================
// Mocks（与 r09-ux-sync-tab 相同的隔离策略）
// ============================================================================

const mockTranslate = vi.hoisted(() => vi.fn((key: string) => key));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: mockTranslate,
    i18n: { language: 'zh-CN', changeLanguage: () => Promise.resolve() },
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

const autoSyncState = vi.hoisted(() => ({
  enabled: false,
  setEnabled: vi.fn(),
}));
const syncState = vi.hoisted(() => ({ hasUnsavedCloudDraft: false }));
vi.mock('@/stores/syncStatusStore', () => ({
  useGlobalSyncStore: { getState: () => syncState },
  useAutoSyncStore: (selector: (s: typeof autoSyncState) => unknown) =>
    selector(autoSyncState),
  ensureAutoSyncSchedulerStarted: vi.fn(),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

vi.mock(
  '@/features/settings/components/data-governance/RecordConflictsPanel',
  () => ({
    RecordConflictsPanel: () => <div data-testid="record-conflicts-stub" />,
  }),
);
vi.mock(
  '@/features/settings/components/data-governance/SyncQuarantinePanel',
  () => ({
    SyncQuarantinePanel: () => <div data-testid="quarantine-stub" />,
  }),
);
vi.mock(
  '@/features/settings/components/data-governance/SyncIndicator',
  () => ({
    SyncIndicator: () => <div data-testid="sync-indicator-stub" />,
  }),
);
vi.mock('@/features/settings/components/CloudStorageSection', () => ({
  CloudStorageSection: () => <div data-testid="cloud-storage-stub" />,
}));
vi.mock('@/components/ui/app-menu', () => ({
  AppSelect: ({ value }: { value: string }) => (
    <div data-testid="app-select-stub">{value}</div>
  ),
}));
vi.mock('@/components/ui/DsDialog', () => ({
  DsAlertDialog: () => null,
}));

// 捕获挂载 props 的未同步面板桩
type PanelProps = React.ComponentProps<typeof import(
  '@/features/settings/components/data-governance/UnsyncedItemsPanel'
).UnsyncedItemsPanel>;
const unsyncedPanelProps = vi.hoisted(() => [] as PanelProps[]);
vi.mock(
  '@/features/settings/components/data-governance/UnsyncedItemsPanel',
  () => ({
    UnsyncedItemsPanel: (props: PanelProps) => {
      unsyncedPanelProps.push(props);
      return <div data-testid="unsynced-items-stub" />;
    },
  }),
);

import {
  SyncTab,
  type SyncTabProps,
} from '@/features/settings/components/data-governance/SyncTab';

function makeProps(overrides: Partial<SyncTabProps> = {}): SyncTabProps {
  return {
    syncStatus: null,
    conflicts: null,
    loading: false,
    onRefresh: vi.fn(),
    onDetectConflicts: vi.fn(),
    onResolveConflicts: vi.fn(),
    cloudSyncConfigured: false,
    cloudSyncSummary: null,
    syncRunning: false,
    syncProgress: null,
    syncStrategy: 'keep_latest',
    onSyncStrategyChange: vi.fn(),
    showCloudSettingsEditor: false,
    onToggleCloudSettingsEditor: vi.fn(),
    onSetCloudSettingsEditorOpen: vi.fn(),
    onCloudConfigChanged: vi.fn(),
    onRunSync: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  syncState.hasUnsavedCloudDraft = false;
  unsyncedPanelProps.length = 0;
});

describe('SyncTab 未同步清单面板挂载', () => {
  it('云端未配置、无冲突时面板也常驻挂载，并拿到 refreshSignal', () => {
    render(<SyncTab {...makeProps()} />);

    expect(screen.getByTestId('unsynced-items-stub')).toBeInTheDocument();
    expect(unsyncedPanelProps.length).toBeGreaterThan(0);
    expect(unsyncedPanelProps[0]).toStrictEqual({
      refreshSignal: '0:0:0:',
      onRecordRootChange: expect.any(Function),
      syncDisabled: false,
      onRunSync: undefined,
    });
  });

  it('refreshSignal 跟随同步计数变化（同步完成后面板自动重查）', () => {
    const { rerender } = render(<SyncTab {...makeProps()} />);
    const syncStatus = {
      has_pending_changes: true,
      total_pending_changes: 3,
      total_synced_changes: 7,
      device_id: 'dev-1',
      databases: [],
      last_sync_at: null,
    };
    const props = makeProps({ syncStatus });
    rerender(<SyncTab {...props} />);
    expect(unsyncedPanelProps.at(-1)?.refreshSignal).toBe('3:7:0:');
    expect(unsyncedPanelProps.at(-1)?.onRunSync).toBeUndefined();

    rerender(<SyncTab {...props} cloudSyncConfigured />);
    expect(unsyncedPanelProps.at(-1)?.refreshSignal).toBe('3:7:1:');
    const last_sync_at = '2026-02-07T10:00:00Z';
    rerender(<SyncTab {...props} cloudSyncConfigured syncStatus={{ ...syncStatus, last_sync_at }} />);
    expect(unsyncedPanelProps.at(-1)?.refreshSignal).toBe(`3:7:1:${last_sync_at}`);
    expect(props.onRunSync).not.toHaveBeenCalled();
  });

  it('已配置时同步入口遵守未保存草稿保护，保存后才允许双向同步', () => {
    const props = makeProps({ cloudSyncConfigured: true });
    syncState.hasUnsavedCloudDraft = true;
    const { rerender } = render(<SyncTab {...props} />);
    unsyncedPanelProps.at(-1)?.onRunSync?.();
    expect(props.onSetCloudSettingsEditorOpen).toHaveBeenCalledWith(true);
    expect(props.onRunSync).not.toHaveBeenCalled();

    syncState.hasUnsavedCloudDraft = false;
    rerender(<SyncTab {...props} />);
    unsyncedPanelProps.at(-1)?.onRunSync?.();
    expect(props.onRunSync).toHaveBeenCalledExactlyOnceWith('bidirectional', 'keep_latest');
  });
});
