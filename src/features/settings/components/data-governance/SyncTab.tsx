/**
 * 同步标签页组件
 *
 * 从 DataGovernanceDashboard.tsx 拆分提取
 * 展示同步状态概览、数据库同步表、云端同步配置和冲突解决
 */

import React from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import {
  Cloud,
  HardDrive,
  ArrowClockwise,
  CaretDown,
  CaretRight,
  CheckCircle,
  XCircle,
  Warning,
  CircleNotch,
  Download,
  MagnifyingGlass,
  Upload,
  ArrowsLeftRight,
  FileText,
  Clock,
  Copy,
  Check,
} from "@phosphor-icons/react";
import { copyTextToClipboard } from "@/utils/clipboardUtils";
import { addTypedEventListener } from "@/events";
import { DATA_GOVERNANCE_EVENTS } from "@/events/dataGovernance";
import { showGlobalNotification } from "@/components/UnifiedNotification";

import { DsButton } from "@/components/ui/DsButton";
import { DsAlertDialog } from "@/components/ui/DsDialog";
import { CustomScrollArea } from "@/components/custom-scroll-area";
import { Badge } from "@/components/ui/shad/Badge";
import * as syncStatusStore from "@/stores/syncStatusStore";
import {
  useAutoSyncStore,
  ensureAutoSyncSchedulerStarted,
} from "@/stores/syncStatusStore";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/shad/Table";
import { AppSelect } from "@/components/ui/app-menu";
import { CloudStorageSection } from "../CloudStorageSection";
import { SyncStrategyNotice } from "../cloud-sync/SyncStrategyNotice";
import { getFailedSyncRequest, readSyncDestination, runWithSyncRequest } from "../cloud-sync/syncRetry";
import { DevicePairingSection } from "../DevicePairingSection";
import {
  classifySyncE2eeError,
  SYNC_E2EE_ERROR_I18N_KEYS,
} from "./syncE2eeErrorMapping";
import {
  extractLeaseHolderDevice,
  formatFriendlySyncError,
  formatRemainingLeaseDuration,
  localizeBackendErrorText,
} from "./localizeCloudError";
import { RecordConflictsPanel } from "./RecordConflictsPanel";
import { SyncQuarantinePanel } from "./SyncQuarantinePanel";
import { UnsyncedItemsPanel, type VerifiedRecordRoot } from "./UnsyncedItemsPanel";
import { MissingRecordsRecovery } from "./MissingRecordsRecovery";
import { UnsyncedPendingUploadsProvider } from "./unsyncedPendingUploadsContext";
import { SyncIndicator } from "./SyncIndicator";
import { settingsQuietTableRowClassName } from "../SettingsCommon";
import { GroupTitle, SwitchRow } from "../settingsTabPrimitives";
import { DataGovernanceApi } from "@/api/dataGovernance";
import type {
  SyncStatusResponse,
  SyncProgressDirection,
  ConflictDetectionResponse,
  SyncProgress,
  MergeStrategy,
} from "@/types/dataGovernance";
import {
  getDatabaseDisplayName,
  getSyncTableDisplayName,
  hasCompleteSyncStatus,
  hasKnownSyncCounts,
  getSyncPhaseName,
  formatBytes,
  formatSpeed,
  formatEta,
  formatTimestamp,
} from "@/types/dataGovernance";
import type { SafeCloudStorageConfig, StorageProvider } from "@/utils/cloudStorageApi";

/** [R09-ux] 已知引擎错误类别 → 人话 i18n key（静态映射以兼容类型化 i18n） */
const syncErrorHumanKeys = {
  legacy_plaintext: "sync:errors.legacyPlaintextRejected",
  missing_password: "sync:errors.encryptionPasswordMissing",
  wrong_password: "sync:errors.wrongEncryptionPassword",
  lease_held_self: "sync:errors.leaseHeldSelf",
  lease_held: "sync:errors.leaseHeld",
} as const;

export type SyncErrorKind = keyof typeof syncErrorHumanKeys;

/**
 * [R09-ux] 展示层错误分类（补 R08-legacy-ux 缺口，不改引擎）。
 *
 * 同步引擎的错误文案是中文技术描述（含 DSBK 等术语），直接透出对 en-US 用户
 * 不可读、对普通用户不可操作。这里按引擎侧的稳定关键词把三类 E2EE 相关错误
 * 映射为可操作的人话（见 `sync:errors.*`），其余错误原样透出。
 *
 * 匹配顺序有意义：
 * 1. 明文遗留拒收（decode_payload 拒绝无 DSBK 头的明文，提示词唯一）；
 * 2. 加密密码缺失（「未配置加密密码」，其文案同时含「无法解密」，须先于 3 判断）；
 * 3. 密码错误/数据损坏（「密码错误或数据损坏」「请检查加密密码」及兜底「无法解密」）。
 */
export function classifySyncError(raw: string): SyncErrorKind | null {
  // #447：租约持有者就是本机（上次同步被关闭/重启打断）。需带到期时间才能
  // 给出“何时可重试”，取不到时退回通用租约提示。
  if (raw.includes("E_SYNC_LEASE_HELD_SELF") && extractSyncLeaseExpiry(raw)) {
    return "lease_held_self";
  }
  if (raw.includes("E_SYNC_LEASE_HELD")) return "lease_held";
  if (/缺少\s*DSBK\s*加密头/.test(raw)) return "legacy_plaintext";
  if (/未配置加密密码/.test(raw)) return "missing_password";
  if (/密码错误或数据损坏|请检查加密密码|无法解密/.test(raw)) {
    return "wrong_password";
  }
  return null;
}

/** 从租约被占错误（“预计 <RFC3339> 到期”）中取出到期时间 */
export function extractSyncLeaseExpiry(raw: string): Date | null {
  const match = /预计\s*(\S+?)\s*到期/.exec(raw);
  if (!match) return null;
  // Rust 的 RFC3339 可能带纳秒（9 位小数），截到毫秒以保证 Date 可解析
  const expiry = new Date(match[1].replace(/(\.\d{3})\d+/, "$1"));
  return Number.isNaN(expiry.getTime()) ? null : expiry;
}

function sanitizeSyncAclError(
  raw: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
  language?: string,
): string {
  if (
    /command\s+[a-z0-9_.-]+\s+not\s+allowed(?:\s+by\s+ACL|\s+on\b[^\n]*)?/i.test(raw) ||
    /not\s+allowed\s+by\s+ACL/i.test(raw)
  ) {
    return t("data:governance.acl_permission_denied", {
      defaultValue: "当前环境暂无权执行该同步操作，请检查应用权限或版本配置后重试。",
    });
  }
  return localizeBackendErrorText(raw, language);
}

/** 计算全量/记录级同步中最新的有效时间戳（兼容仅库级 last_sync_at 与 SQLite UTC 格式） */
export function resolveLatestSyncTimestamp(syncStatus: SyncStatusResponse | null): string | null {
  if (!syncStatus) return null;
  let bestStr: string | null = null;
  let bestMs = -Infinity;
  const candidates: Array<string | null | undefined> = [
    syncStatus.last_sync_at,
    ...(syncStatus.databases ?? []).map((db) => db.last_sync_at),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const sqliteUtc = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(candidate.trim());
    const normalized = sqliteUtc ? `${sqliteUtc[1]}T${sqliteUtc[2]}Z` : candidate.trim();
    const ms = Date.parse(normalized);
    if (!Number.isNaN(ms) && ms > bestMs) {
      bestMs = ms;
      bestStr = sqliteUtc ? normalized : candidate;
    }
  }
  return bestStr;
}

export interface SyncTabProps {
  syncStatus: SyncStatusResponse | null;
  conflicts: ConflictDetectionResponse | null;
  loading: boolean;
  statusLoading?: boolean;
  onRefresh: () => void;
  onDetectConflicts: () => void;
  /** @deprecated 批量清单级覆盖接口已停用；冲突处理统一走记录级面板 */
  onResolveConflicts?: (strategy: MergeStrategy) => void;
  /** 持久化全局未解决冲突组数（由 DataGovernanceDashboard 从 syncStatusStore 传入） */
  unresolvedConflictCount?: number;
  /** 外层 Dashboard 已展示未解决冲突横幅时隐藏重复横幅 */
  hideConflictBanner?: boolean;
  /** 外部请求聚焦到记录级冲突面板的信号计数 */
  externalConflictFocusSignal?: number;
  cloudSyncConfigured: boolean;
  cloudSyncSummary: { provider: StorageProvider; root?: string; destination?: SafeCloudStorageConfig } | null;
  syncRunning: boolean;
  syncProgress: SyncProgress | null;
  /** 已发出取消请求、等待后端停止 */
  syncCancelRequested?: boolean;
  /** 请求取消当前同步；未提供时不显示取消按钮 */
  onCancelSync?: () => void;
  syncStrategy: MergeStrategy;
  onSyncStrategyChange: (strategy: MergeStrategy) => void | Promise<boolean>;
  showCloudSettingsEditor: boolean;
  onToggleCloudSettingsEditor: () => void;
  onSetCloudSettingsEditorOpen: (open: boolean) => void;
  onCloudConfigChanged: () => void;
  onRunSync: (
    direction: SyncProgressDirection,
    strategy: MergeStrategy,
    confirmedTarget?: SafeCloudStorageConfig,
    previewId?: string,
  ) => void | boolean | Promise<void | boolean>;
  onRetrySync?: () => void;
  onViewAuditLog?: () => void;
}

function getGlobalSyncStoreSafe(): typeof syncStatusStore.useGlobalSyncStore | undefined {
  try {
    return syncStatusStore.useGlobalSyncStore;
  } catch {
    return undefined;
  }
}

const subscribeGlobalSyncStore = (listener: () => void): (() => void) => {
  const store = getGlobalSyncStoreSafe();
  return typeof store?.subscribe === "function" ? store.subscribe(listener) : () => {};
};

const readHasUnsavedCloudDraft = (): boolean => {
  const store = getGlobalSyncStoreSafe();
  return typeof store?.getState === "function"
    ? Boolean(store.getState().hasUnsavedCloudDraft)
    : false;
};

const readCloudBackupRunning = () => getGlobalSyncStoreSafe()?.getState?.().source === "cloud-backup";

const readConflictJumpRequestSeq = (): number => {
  const store = getGlobalSyncStoreSafe();
  return typeof store?.getState === "function"
    ? (store.getState().conflictJumpRequestSeq ?? 0)
    : 0;
};

export const SyncTab: React.FC<SyncTabProps> = ({
  syncStatus,
  conflicts,
  loading,
  statusLoading = loading,
  onRefresh,
  onDetectConflicts,
  unresolvedConflictCount = 0,
  hideConflictBanner = false,
  externalConflictFocusSignal = 0,
  cloudSyncConfigured,
  cloudSyncSummary,
  syncRunning,
  syncProgress,
  syncCancelRequested = false,
  onCancelSync,
  syncStrategy,
  onSyncStrategyChange,
  showCloudSettingsEditor,
  onToggleCloudSettingsEditor,
  onSetCloudSettingsEditorOpen,
  onCloudConfigChanged,
  onRunSync,
  onRetrySync,
  onViewAuditLog,
}) => {
  const { t, i18n } = useTranslation(["data", "common", "sync", "cloudStorage"]);
  const [cloudEditorMounted, setCloudEditorMounted] = React.useState(showCloudSettingsEditor);
  const strategySave = React.useSyncExternalStore(
    subscribeGlobalSyncStore,
    () => getGlobalSyncStoreSafe()?.getState?.().strategySave ?? null,
    () => null,
  );
  const strategyBlocked = Boolean(strategySave);
  const mergeDisabled = loading || syncRunning || strategyBlocked;
  const [quarantineCount, setQuarantineCount] = React.useState(0);
  const quarantineRequest = React.useRef(0);
  const [recordRoot, setRecordRoot] = React.useState<VerifiedRecordRoot | null>(null);
  const emptyRoot = recordRoot?.state === "empty" ? recordRoot.target : null;
  const [confirmRoot, setConfirmRoot] = React.useState<SafeCloudStorageConfig | null>(null);
  const [liveRecordConflictGroups, setLiveRecordConflictGroups] = React.useState(0);
  const [conflictPanelJumpSignal, setConflictPanelJumpSignal] = React.useState(0);
  const syncErrorPanelRef = React.useRef<HTMLDivElement | null>(null);
  const lastScrolledSyncErrorRef = React.useRef<string | null>(null);

  const hasUnsavedCloudDraft = React.useSyncExternalStore(
    subscribeGlobalSyncStore,
    readHasUnsavedCloudDraft,
    () => false,
  );
  const cloudBackupRunning = React.useSyncExternalStore(
    subscribeGlobalSyncStore,
    readCloudBackupRunning,
    () => false,
  );
  const conflictJumpRequestSeq = React.useSyncExternalStore(
    subscribeGlobalSyncStore,
    readConflictJumpRequestSeq,
    () => 0,
  );

  const handleJumpToConflicts = React.useCallback(() => {
    setConflictPanelJumpSignal((n) => n + 1);
  }, []);

  React.useEffect(() => {
    if (!externalConflictFocusSignal) return;
    handleJumpToConflicts();
  }, [externalConflictFocusSignal, handleJumpToConflicts]);

  React.useEffect(() => {
    if (!conflictJumpRequestSeq) return;
    handleJumpToConflicts();
    getGlobalSyncStoreSafe()?.getState?.()?.clearJumpToConflicts?.();
  }, [conflictJumpRequestSeq, handleJumpToConflicts]);

  const handleRunSyncGuarded = React.useCallback(
    (direction: SyncProgressDirection, confirmedTarget?: SafeCloudStorageConfig, previewId?: string) => {
      if (syncRunning || getGlobalSyncStoreSafe()?.getState?.().isSyncing) return false;
      if (strategyBlocked) return false;
      if (hasUnsavedCloudDraft || readHasUnsavedCloudDraft()) {
        showGlobalNotification(
          "warning",
          t("data:governance.unsaved_cloud_draft_sync_warning", {
            defaultValue:
              "云端存储配置有未保存的修改，请先点击「保存配置」再执行同步。",
          }),
        );
        if (!showCloudSettingsEditor) {
          onSetCloudSettingsEditorOpen(true);
        }
        return false;
      }
      if ((direction === "initialize_empty" || direction === "upload_missing") && !confirmedTarget) {
        showGlobalNotification("warning", t("data:governance.initialize_target_changed"));
        return false;
      }
      const target = confirmedTarget ?? cloudSyncSummary?.destination ?? readSyncDestination();
      return runWithSyncRequest({ direction, target }, () => {
        if (previewId) return onRunSync(direction, syncStrategy, target, previewId);
        if (target) return onRunSync(direction, syncStrategy, target);
        return onRunSync(direction, syncStrategy);
      });
    },
    [
      cloudSyncSummary?.destination,
      hasUnsavedCloudDraft,
      onRunSync,
      onSetCloudSettingsEditorOpen,
      showCloudSettingsEditor,
      strategyBlocked,
      syncRunning,
      syncStrategy,
      t,
    ],
  );

  const failedRequest = getFailedSyncRequest(syncProgress);
  const canRetry = !failedRequest || (failedRequest.target &&
    failedRequest.direction !== "initialize_empty" && failedRequest.direction !== "upload_missing");
  const retrySync = () => {
    if (mergeDisabled || hasUnsavedCloudDraft || readHasUnsavedCloudDraft()) return;
    const request = getFailedSyncRequest(syncProgress);
    if (!request) return onRetrySync?.();
    if (!request.target || request.direction === "initialize_empty" || request.direction === "upload_missing") {
      showGlobalNotification("warning", t("data:governance.initialize_target_changed"));
      return;
    }
    void handleRunSyncGuarded(request.direction, request.target);
  };

  const effectiveUnresolvedConflictCount = Math.max(
    unresolvedConflictCount,
    liveRecordConflictGroups,
  );

  const refreshQuarantineCount = React.useCallback(async () => {
    const request = ++quarantineRequest.current;
    try {
      const items = await DataGovernanceApi.listQuarantine(500, 0);
      if (request === quarantineRequest.current && Array.isArray(items)) setQuarantineCount(items.length);
    } catch {
      // ignore in environments without quarantine backend
    }
  }, []);

  const quarantineRefreshKey = `${syncStatus?.total_pending_changes ?? 0}:${syncStatus?.total_synced_changes ?? 0}`;

  React.useEffect(() => {
    void refreshQuarantineCount();
    return addTypedEventListener(DATA_GOVERNANCE_EVENTS.LOCAL_CHANGE, () => {
      void refreshQuarantineCount();
    });
  }, [refreshQuarantineCount, quarantineRefreshKey]);

  React.useEffect(() => {
    if (showCloudSettingsEditor) setCloudEditorMounted(true);
  }, [showCloudSettingsEditor]);
  const [deviceIdCopied, setDeviceIdCopied] = React.useState(false);
  const [leaseNowMs, setLeaseNowMs] = React.useState(() => Date.now());
  const [showPendingBreakdown, setShowPendingBreakdown] = React.useState(false);
  const [expandedBreakdownDbs, setExpandedBreakdownDbs] = React.useState<
    Record<string, boolean>
  >({});
  const [detailedPendingTables, setDetailedPendingTables] = React.useState<
    Record<string, Array<{ table_name: string; count: number }>>
  >({});

  React.useEffect(() => {
    if (!showPendingBreakdown) return;
    setDetailedPendingTables({});
    let active = true;
    invoke<{
      total_pending_changes: number;
      databases: Array<{
        id: string;
        pending_changes: number;
        tables: Array<{ table_name: string; count: number }>;
      }>;
    }>("data_governance_get_pending_breakdown")
      .then((res) => {
        if (!active || !res || !Array.isArray(res.databases)) return;
        const nextMap: Record<
          string,
          Array<{ table_name: string; count: number }>
        > = {};
        for (const db of res.databases) {
          nextMap[db.id] = Array.isArray(db.tables) ? db.tables : [];
        }
        setDetailedPendingTables(nextMap);
      })
      .catch(() => {
        // Optional table-level breakdown IPC; keep DB-level summary intact on error
      });
    return () => {
      active = false;
    };
  }, [showPendingBreakdown, syncStatus]);
  // 自动同步开关（默认关闭；调度与安全防线在 syncStatusStore 内实现）
  const autoSyncEnabled = useAutoSyncStore((s) => s.enabled);
  const autoSyncRevocationPending = useAutoSyncStore((s) => Boolean(s.revocationPending));
  const setAutoSyncEnabled = useAutoSyncStore((s) => s.setEnabled);
  React.useEffect(() => {
    // 兼容性双保险：主启动点已上移到 App.tsx（hydration 完成后启动），
    // 此处调用仍幂等，仅兜底 App 挂载链路之外的极端渲染场景
    useAutoSyncStore.getState?.()?.refreshRevocationBarrier?.();
    ensureAutoSyncSchedulerStarted();
  }, []);

  React.useEffect(() => {
    return addTypedEventListener(DATA_GOVERNANCE_EVENTS.LOCAL_CHANGE, () => {
      onRefresh();
    });
  }, [onRefresh]);

  const syncDatabases = syncStatus?.databases ?? [];
  const statusKnown = syncStatus !== null && hasCompleteSyncStatus(syncStatus);
  const statusNotice = syncStatus && syncDatabases.length > 0
    ? t("data:governance.presync_partial")
    : statusLoading ? t("common:status.loading") : t("data:governance.presync_unknown");
  const latestSyncAt = React.useMemo(
    () => resolveLatestSyncTimestamp(syncStatus),
    [syncStatus]
  );
  const rawSyncError = syncProgress?.error;
  const sanitizedSyncError = rawSyncError
    ? sanitizeSyncAclError(rawSyncError, t, i18n?.language)
    : undefined;
  const friendlySyncError = rawSyncError
    ? formatFriendlySyncError(rawSyncError, t, i18n?.language)
    : undefined;
  const localizedProgressItem = syncProgress?.current_item
    ? syncProgress.current_item.startsWith("sync:")
      ? t(syncProgress.current_item, {
          defaultValue: localizeBackendErrorText(
            syncProgress.current_item,
            i18n?.language
          ),
        })
      : localizeBackendErrorText(syncProgress.current_item, i18n?.language)
    : "-";
  const showSyncProgress = !cloudBackupRunning && (syncRunning || Boolean(sanitizedSyncError));
  // [R09-e2ee] 端到端加密类失败先归类为“人话”，原文保留在下方供排查/搜索
  const syncErrorE2eeKind = rawSyncError
    ? classifySyncE2eeError(rawSyncError) ??
      (sanitizedSyncError ? classifySyncE2eeError(sanitizedSyncError) : null)
    : null;
  // [R09-ux] 已知 E2EE 错误显示人话，原始错误降级为技术详情
  // （补「未配置加密密码」等 e2ee 分类器未覆盖的入口）
  const syncErrorKind = rawSyncError
    ? classifySyncError(rawSyncError) ??
      (sanitizedSyncError ? classifySyncError(sanitizedSyncError) : null)
    : null;
  const leaseExpiry = React.useMemo(() => {
    if (syncErrorKind !== "lease_held" && syncErrorKind !== "lease_held_self") return null;
    return (
      (rawSyncError ? extractSyncLeaseExpiry(rawSyncError) : null) ??
      (sanitizedSyncError ? extractSyncLeaseExpiry(sanitizedSyncError) : null)
    );
  }, [rawSyncError, sanitizedSyncError, syncErrorKind]);
  const leaseHolderDevice = React.useMemo(() => {
    if (syncErrorKind !== "lease_held") return null;
    const rawHolder =
      (rawSyncError ? extractLeaseHolderDevice(rawSyncError) : null) ??
      (sanitizedSyncError ? extractLeaseHolderDevice(sanitizedSyncError) : null);
    if (!rawHolder) return null;
    return rawHolder.length > 12 ? `${rawHolder.slice(0, 8)}...` : rawHolder;
  }, [rawSyncError, sanitizedSyncError, syncErrorKind]);
  const leaseCountdown = leaseExpiry
    ? formatRemainingLeaseDuration(leaseExpiry, i18n?.language, leaseNowMs)
    : null;

  React.useEffect(() => {
    if (!rawSyncError) {
      lastScrolledSyncErrorRef.current = null;
      return;
    }
    if (lastScrolledSyncErrorRef.current === rawSyncError) return;
    lastScrolledSyncErrorRef.current = rawSyncError;
    const panel = syncErrorPanelRef.current;
    if (panel && typeof panel.scrollIntoView === "function") {
      panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [rawSyncError]);

  React.useEffect(() => {
    if (!leaseExpiry) return;
    setLeaseNowMs(Date.now());
    if (leaseExpiry.getTime() <= Date.now()) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setLeaseNowMs(now);
      if (now >= leaseExpiry.getTime()) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [leaseExpiry]);

  const conflictRefreshSignal = `${syncStatus?.total_pending_changes ?? 0}:${syncStatus?.total_synced_changes ?? 0}`;
  const syncPercent = syncProgress && Number.isFinite(syncProgress.percent)
    ? Math.min(100, Math.max(0, Math.round(syncProgress.percent))) : undefined;
  const syncProgressCounter =
    syncProgress &&
    (syncProgress.phase === "uploading" ||
      syncProgress.phase === "downloading") &&
    syncProgress.total > 1024
      ? `${formatBytes(syncProgress.current)} / ${formatBytes(syncProgress.total)}`
        : syncProgress
        ? `${syncProgress.current} / ${syncProgress.total} ${t("data:governance.items")}`
        : "";

  const handleCopyDeviceId = async () => {
    if (!syncStatus?.device_id) return;
    const ok = await copyTextToClipboard(syncStatus.device_id);
    if (ok) {
      setDeviceIdCopied(true);
      showGlobalNotification(
        "success",
        t("sync:deviceIdCopied", { defaultValue: "已复制设备 ID" })
      );
      window.setTimeout(() => setDeviceIdCopied(false), 2000);
    }
  };

  return (
    <div className="@container/sync min-w-0 space-y-6 pb-6" data-testid="sync-tab-content">
      {/* 持久化未解决冲突提醒条 */}
      {!hideConflictBanner && effectiveUnresolvedConflictCount > 0 && (
        <div
          role="alert"
          data-testid="sync-tab-unresolved-conflicts-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-warning/45 bg-warning/10 p-4"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Warning size={18} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            <div className="min-w-0 space-y-1">
              <div className="text-sm font-semibold text-foreground">
                {t("data:governance.unresolved_conflicts_banner_title", {
                  count: effectiveUnresolvedConflictCount,
                })}
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("data:governance.unresolved_conflicts_banner_desc")}
              </p>
            </div>
          </div>
          <DsButton
            type="button"
            variant="warning"
            size="sm"
            data-testid="sync-tab-jump-conflicts-btn"
            onClick={handleJumpToConflicts}
            className="shrink-0"
          >
            {t("data:governance.unresolved_conflicts_go_resolve")}
          </DsButton>
        </div>
      )}

      {/* 同步状态概览 */}
      <div
        data-testid="sync-status-overview-card"
        className="space-y-3 rounded-2xl bg-muted px-4 py-4"
      >
      <div className="grid grid-cols-1 @[480px]/sync:grid-cols-2 @[720px]/sync:grid-cols-4 gap-6">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <Cloud size={16} />
            {t("data:governance.pending_changes")}
            <span role="status" aria-live="polite" aria-atomic="true" className="text-xs text-foreground">
              {statusLoading && syncStatus ? t("common:refreshing") : null}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <div className="text-2xl font-semibold tabular-nums text-foreground">
              {statusKnown ? syncStatus.total_pending_changes : "—"}
            </div>
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              data-testid="sync-pending-breakdown-toggle"
              aria-expanded={showPendingBreakdown}
              onClick={() => setShowPendingBreakdown((prev) => !prev)}
              className="lg:h-6 px-1.5 text-xs font-medium text-primary hover:underline"
            >
              {showPendingBreakdown
                ? t("sync:pendingBreakdown.toggleHide")
                : t("sync:pendingBreakdown.toggleShow")}
            </DsButton>
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <CheckCircle size={16} />
            {t("data:governance.synced_changes")}
          </div>
          <div className="text-2xl font-semibold tabular-nums text-foreground">
            {statusKnown ? syncStatus.total_synced_changes : "—"}
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <Clock size={16} />
            {t("data:sync_settings.last_sync")}
          </div>
          <div className="text-sm font-medium text-foreground" data-testid="sync-last-sync-at">
            {latestSyncAt ? formatTimestamp(latestSyncAt) : "-"}
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <HardDrive size={16} />
            {t("data:governance.device_id")}
          </div>
          <div className="flex items-start gap-1.5">
            <div
              className="min-w-0 flex-1 text-xs font-mono break-all select-all"
              title={syncStatus?.device_id}
              data-testid="sync-device-id"
            >
              {syncStatus?.device_id || "-"}
            </div>
            {syncStatus?.device_id && (
              <DsButton
                variant="ghost"
                size="icon"
                className="h-6 w-6 shrink-0"
                onClick={() => void handleCopyDeviceId()}
                title={t("sync:copyDeviceId", { defaultValue: "复制设备 ID" })}
                aria-label={t("sync:copyDeviceId", { defaultValue: "复制设备 ID" })}
              >
                {deviceIdCopied ? <Check size={12} /> : <Copy size={12} />}
              </DsButton>
            )}
          </div>
          <div className="pt-1">
            {cloudSyncConfigured ? (
              <SyncIndicator
                refreshSignal={conflictRefreshSignal}
                onJumpToConflicts={handleJumpToConflicts}
                onCountChange={setLiveRecordConflictGroups}
              />
            ) : (
              <Badge
                variant="secondary"
                className="font-normal text-muted-foreground"
                data-testid="sync-conflicts-not-checked"
              >
                {t("sync:indicator.notChecked", { defaultValue: "未检测" })}
              </Badge>
            )}
          </div>
        </div>
      </div>
      {showPendingBreakdown && (
        <div
          data-testid="sync-pending-breakdown-panel"
          className="border-t border-border/45 pt-3 text-xs space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {t("data:governance.pending_changes")}
            </span>
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              onClick={onRefresh}
              className="lg:h-6 px-1.5 text-xs text-primary hover:underline"
            >
              {t("sync:pendingBreakdown.refreshNow")}
            </DsButton>
          </div>
          {(() => {
            const pendingDbs = syncDatabases.filter((d) => d.pending_changes > 0);
            if (pendingDbs.length === 0) {
              return <div className="text-muted-foreground">{statusKnown ? t("sync:pendingBreakdown.empty") : statusNotice}</div>;
            }
            return (
              <div className="grid grid-cols-1 gap-2 @[560px]/sync:grid-cols-2">
                {pendingDbs.map((db) => {
                  const isDbExpanded = Boolean(expandedBreakdownDbs[db.id]);
                  const dbTables = detailedPendingTables[db.id] ?? [];
                  return (
                    <div
                      key={db.id}
                      className="rounded-lg bg-background/60 p-2 space-y-1"
                    >
                      <DsButton
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid={`sync-db-breakdown-toggle-${db.id}`}
                        aria-expanded={isDbExpanded}
                        onClick={() =>
                          setExpandedBreakdownDbs((prev) => ({
                            ...prev,
                            [db.id]: !prev[db.id],
                          }))
                        }
                        className="lg:h-7 w-full !justify-between gap-2 px-1 text-left text-xs font-medium text-foreground hover:text-primary"
                      >
                        <span>{getDatabaseDisplayName(db.id, t)}</span>
                        <span className="inline-flex items-center gap-1 tabular-nums">
                          {t("sync:pendingBreakdown.tableCount", {
                            count: db.pending_changes,
                          })}
                          {isDbExpanded ? (
                            <CaretDown size={12} aria-hidden="true" />
                          ) : (
                            <CaretRight size={12} aria-hidden="true" />
                          )}
                        </span>
                      </DsButton>
                      <div className="px-1 text-2xs text-muted-foreground">
                        {t("data:governance.synced_changes")}: {db.synced_changes}
                      </div>
                      {isDbExpanded && (
                        <div
                          data-testid={`sync-db-breakdown-detail-${db.id}`}
                          className="mt-1.5 space-y-1 border-t border-border/40 px-1 pt-1.5"
                        >
                          {dbTables.length > 0 ? (
                            dbTables.map((tbl) => {
                              const tableLabel = getSyncTableDisplayName(tbl.table_name, t);
                              return (
                              <div
                                key={tbl.table_name}
                                className="flex items-center justify-between gap-2 text-2xs text-muted-foreground"
                              >
                                <span className="min-w-0 break-words">
                                  {tableLabel !== tbl.table_name && <span>{tableLabel} · </span>}
                                  <span className="break-all font-mono">{tbl.table_name}</span>
                                </span>
                                <span className="shrink-0 tabular-nums">
                                  {t("sync:pendingBreakdown.tableCount", {
                                    count: tbl.count,
                                  })}
                                </span>
                              </div>
                              );
                            })
                          ) : (
                            <div className="text-2xs text-muted-foreground">
                              {t("sync:unsynced.tableOperationHint")}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })()}
        </div>
      )}
      </div>

      {/* 多数据集同步前摘要与首次多端合并说明 */}
      <div>
        <div
          data-testid="sync-presync-summary"
          aria-busy={statusLoading && statusKnown}
          className="rounded-xl border border-border/50 bg-muted/30 px-4 py-3 text-xs leading-relaxed text-muted-foreground space-y-2"
        >
          <div className="font-medium text-foreground">
            {t("data:governance.presync_summary_title")}
          </div>
          {statusKnown ? (
            <p>
              {t("data:governance.presync_summary_desc", {
                databases: syncDatabases.length,
                pending: syncStatus.total_pending_changes,
                synced: syncStatus.total_synced_changes,
              })}
            </p>
          ) : (
            <p role="status" className="text-foreground">{statusNotice}</p>
          )}
          {syncDatabases.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {syncDatabases.map((db) => (
                <span
                  key={db.id}
                  className="inline-flex items-center gap-1 rounded-md border border-border/50 bg-background/70 px-2 py-0.5 text-2xs text-foreground"
                >
                  <span>{getDatabaseDisplayName(db.id, t)}</span>
                  {!hasKnownSyncCounts(db) ? (
                    <span className="text-warning">{t("data:governance.sync_count_unknown")}</span>
                  ) : db.pending_changes > 0 ? (
                    <span className="rounded bg-warning/15 px-1 font-medium tabular-nums text-warning">
                      +{db.pending_changes}
                    </span>
                  ) : (
                    <CheckCircle size={11} className="text-success/80" aria-hidden="true" />
                  )}
                </span>
              ))}
            </div>
          )}
          {cloudSyncConfigured && statusKnown && latestSyncAt === null && (
            <div
              data-testid="sync-first-connect-merge-notice"
              className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-foreground"
            >
              {t("data:governance.presync_first_sync_notice")}
            </div>
          )}
          <p>{t("data:governance.presync_scope")}</p>
          <p className="text-2xs text-muted-foreground/85">
            {t("data:governance.presync_local_only_note")}
          </p>
        </div>
      </div>

      {/* 数据库同步状态 */}
      <section className="min-w-0">
        <GroupTitle
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span>{t("data:governance.database_sync_status")}</span>
              <span
                className="inline-flex items-center rounded-full bg-warning/10 px-2 py-0.5 text-2xs font-medium text-warning ring-1 ring-inset ring-warning/20"
                title={t("sync:experimentalBadgeTooltip")}
              >
                {t("data:governance.experimental_badge")}
              </span>
            </span>
          }
          actions={
            <>
              <DsButton
                variant="outline"
                size="sm"
                onClick={onDetectConflicts}
                disabled={loading || syncRunning || hasUnsavedCloudDraft || !cloudSyncConfigured}
                title={
                  !cloudSyncConfigured
                    ? t("sync:indicator.configureCloudFirstTooltip", {
                        defaultValue: "请先配置云存储后再检测冲突",
                      })
                    : undefined
                }
              >
                <MagnifyingGlass size={14} className="mr-1.5" />
                {t("data:governance.detect_conflicts")}
              </DsButton>
            </>
          }
        />

        <div className="hidden @[560px]/sync:block">
          <CustomScrollArea
            orientation="horizontal"
            fullHeight={false}
            className="rounded-2xl bg-muted"
          >
            <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent border-border/40">
                <TableHead className="h-10 whitespace-nowrap min-w-[80px]">
                  {t("data:governance.database")}
                </TableHead>
                <TableHead className="h-10 whitespace-nowrap min-w-[80px]">
                  {t("data:governance.change_log")}
                </TableHead>
                <TableHead className="h-10 whitespace-nowrap min-w-[60px]">
                  {t("data:governance.pending")}
                </TableHead>
                <TableHead className="h-10 whitespace-nowrap min-w-[60px]">
                  {t("data:governance.synced")}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {syncDatabases.map((db) => (
                <TableRow
                  key={db.id}
                  className={settingsQuietTableRowClassName}
                >
                  <TableCell className="font-medium py-3 whitespace-nowrap">
                    {getDatabaseDisplayName(db.id, t)}
                  </TableCell>
                  <TableCell className="py-3">
                    {db.has_change_log ? (
                      <CheckCircle size={16} className="text-success/70" />
                    ) : (
                      <XCircle size={16} className="text-muted-foreground/50" />
                    )}
                  </TableCell>
                  <TableCell className="py-3">
                    {!hasKnownSyncCounts(db) ? "—" : db.pending_changes > 0 ? (
                      <Badge
                        variant="secondary"
                        className="rounded-sm font-normal"
                      >
                        {db.pending_changes}
                      </Badge>
                    ) : (
                      <span className="text-muted-foreground/50">0</span>
                    )}
                  </TableCell>
                  <TableCell className="py-3">
                    <span className="text-muted-foreground/70">
                      {hasKnownSyncCounts(db) ? db.synced_changes : "—"}
                    </span>
                  </TableCell>
                </TableRow>
              ))}
              {(!syncStatus || syncDatabases.length === 0) && (
                <TableRow>
                  <TableCell
                    colSpan={4}
                    className="text-center text-muted-foreground py-8"
                  >
                    {loading ? (
                      <div className="flex items-center justify-center gap-2">
                        <CircleNotch size={16} className="animate-spin" />
                        {t("common:status.loading")}
                      </div>
                    ) : (
                      t("data:governance.no_data")
                    )}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
            </Table>
          </CustomScrollArea>
        </div>

        <div className="divide-y divide-border/45 rounded-2xl bg-muted px-4 py-2 @[560px]/sync:hidden">
          {syncDatabases.map((db) => (
            <div key={db.id} className="space-y-3 rounded-md border border-border/40 bg-background/50 p-3">
              <div className="flex min-w-0 items-center justify-between gap-3">
                <span className="min-w-0 truncate text-sm font-medium">
                  {getDatabaseDisplayName(db.id, t)}
                </span>
                <span className="flex shrink-0 items-center gap-1 text-caption text-muted-foreground">
                  {t("data:governance.change_log")}
                  {db.has_change_log ? (
                    <CheckCircle size={16} className="text-success/70" />
                  ) : (
                    <XCircle size={16} className="text-muted-foreground/50" />
                  )}
                </span>
              </div>
              <dl className="grid grid-cols-2 gap-3 text-sm">
                <div className="min-w-0">
                  <dt className="text-caption text-muted-foreground">{t("data:governance.pending")}</dt>
                  <dd className="mt-1">
                    {!hasKnownSyncCounts(db) ? "—" : db.pending_changes > 0 ? (
                      <Badge variant="secondary" className="rounded-sm font-normal">
                        {db.pending_changes}
                      </Badge>
                    ) : (
                      <span className="text-muted-foreground/50">0</span>
                    )}
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-caption text-muted-foreground">{t("data:governance.synced")}</dt>
                  <dd className="mt-1 text-muted-foreground/70">{hasKnownSyncCounts(db) ? db.synced_changes : "—"}</dd>
                </div>
              </dl>
            </div>
          ))}
          {(!syncStatus || syncDatabases.length === 0) && (
            <div className="rounded-md border border-border/40 py-8 text-center text-muted-foreground">
              {loading ? (
                <div className="flex items-center justify-center gap-2">
                  <CircleNotch size={16} className="animate-spin" />
                  {t("common:status.loading")}
                </div>
              ) : (
                t("data:governance.no_data")
              )}
            </div>
          )}
        </div>
      </section>

      {/* 云端同步 */}
      <section className="min-w-0">
        <GroupTitle
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span>{t("data:governance.cloud_sync_title")}</span>
              <span
                className="inline-flex items-center rounded-full bg-warning/10 px-2 py-0.5 text-2xs font-medium text-warning ring-1 ring-inset ring-warning/20"
                title={t("sync:experimentalBadgeTooltip")}
              >
                {t("data:governance.experimental_badge")}
              </span>
            </span>
          }
          actions={
            cloudSyncConfigured || showCloudSettingsEditor ? (
              <DsButton
                variant="outline"
                size="sm"
                onClick={onToggleCloudSettingsEditor}
                aria-expanded={showCloudSettingsEditor}
                className="rounded-xl border-border/70 bg-background/60 px-3 text-foreground hover:bg-muted/50"
              >
                <Cloud size={14} className="mr-1.5" />
                {showCloudSettingsEditor
                  ? t("data:governance.close_cloud_settings", { defaultValue: "收起云存储设置" })
                  : t("data:governance.open_cloud_settings")}
              </DsButton>
            ) : undefined
          }
        />
        <div className="space-y-4">

        {!cloudSyncConfigured ? (
          <div className="rounded-2xl bg-muted p-4 space-y-2">
            <div className="flex items-center gap-2 text-sm font-medium text-foreground">
              <Warning size={16} className="text-warning" />
              {t("data:governance.cloud_sync_not_configured")}
            </div>
            <p className="text-sm text-muted-foreground pl-6">
              {t("data:governance.cloud_sync_not_configured_desc")}
            </p>
            <div className="pl-6 pt-1">
              <DsButton
                variant="primary"
                size="sm"
                onClick={() => onSetCloudSettingsEditorOpen(true)}
                className="rounded-xl border-primary/40 bg-primary/12 px-3.5 font-medium text-primary hover:bg-primary/20"
              >
                {t("data:governance.cloud_sync_configure_now")}
              </DsButton>
            </div>
          </div>
        ) : (
          <div className="rounded-2xl bg-muted p-4 space-y-4">
            <div className="flex flex-col @[600px]/sync:flex-row @[600px]/sync:items-center justify-between gap-3">
              <div className="min-w-0 text-sm text-muted-foreground">
                <span className="font-medium text-foreground">
                  {t("data:governance.cloud_sync_provider")}
                </span>
                <span className="ml-2 font-mono">
                  {cloudSyncSummary?.provider ?? "-"}
                </span>
                <span className="mx-2 text-muted-foreground/50">•</span>
                <span className="font-medium text-foreground">
                  {t("data:governance.cloud_sync_root")}
                </span>
                <span className="ml-2 font-mono break-all">
                  {cloudSyncSummary ? cloudSyncSummary.root || "deep-student-sync" : "-"}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2 @[600px]/sync:shrink-0">
                <span className="text-sm text-muted-foreground">
                  {t("data:governance.merge_strategy")}
                </span>
                <AppSelect
                  ariaLabel={t("data:governance.merge_strategy")}
                  disabled={syncRunning}
                  value={syncStrategy}
                  onValueChange={(v) => void onSyncStrategyChange(v as MergeStrategy)}
                  options={[
                    {
                      value: "keep_latest",
                      label: t("data:governance.keep_latest"),
                    },
                    {
                      value: "keep_local",
                      label: t("data:governance.keep_local"),
                    },
                    {
                      value: "use_cloud",
                      label: t("data:governance.use_cloud"),
                    },
                    { value: "manual", label: t("data:governance.manual") },
                  ]}
                  size="sm"
                  variant="outline"
                />
                {getGlobalSyncStoreSafe()?.subscribe && (
                  <SyncStrategyNotice status={strategySave} strategy={syncStrategy} />
                )}
              </div>
            </div>

            {/* 自动同步（默认关闭；未配置/缺凭据时调度器会跳过，不会自动运行） */}
            <div className="border-y border-border/45 py-1 [container-type:inline-size]">
              <SwitchRow
                title={t("sync:autoSync.label")}
                description={t("sync:autoSync.description")}
                checked={autoSyncEnabled}
                onCheckedChange={setAutoSyncEnabled}
              />
              {autoSyncRevocationPending && (
                <div
                  role="alert"
                  data-testid="auto-sync-revocation-warning"
                  className="mt-2 flex flex-wrap items-center gap-2 text-xs text-destructive"
                >
                  <span>{t("common:messages.error.save_failed_retry")}</span>
                  <DsButton
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      useAutoSyncStore.getState?.()?.retryPendingRevocation?.();
                    }}
                  >
                    {t("common:actions.retry")}
                  </DsButton>
                </div>
              )}
            </div>

            {hasUnsavedCloudDraft && (
              <div
                role="alert"
                data-testid="sync-unsaved-cloud-draft-banner"
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-warning/45 bg-warning/10 px-3.5 py-2.5 text-xs text-foreground"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <Warning size={16} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-semibold text-foreground">
                      {t("data:governance.unsaved_cloud_draft_banner_title", {
                        defaultValue: "云端存储配置有未保存的修改",
                      })}
                    </div>
                    <p className="text-muted-foreground leading-relaxed">
                      {t("data:governance.unsaved_cloud_draft_banner_desc", {
                        defaultValue:
                          "表单中的修改（如加密密码或服务器地址）尚未保存，请先保存配置再同步，避免继续使用旧配置。",
                      })}
                    </p>
                  </div>
                </div>
                {!showCloudSettingsEditor && (
                  <DsButton
                    type="button"
                    variant="warning"
                    size="sm"
                    onClick={() => onSetCloudSettingsEditorOpen(true)}
                    className="shrink-0"
                  >
                    {t("data:governance.unsaved_cloud_draft_open_settings", {
                      defaultValue: "去保存配置",
                    })}
                  </DsButton>
                )}
              </div>
            )}

            {emptyRoot && syncStatus?.has_local_sync_data && (
              <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border p-3">
                <div className="min-w-0 flex-1 basis-56 space-y-1">
                  <p className="text-sm font-medium">{t("data:governance.initialize_empty_title")}</p>
                  <p className="text-xs text-muted-foreground">{t("data:governance.initialize_empty_hint")}</p>
                </div>
                <DsButton
                  variant="outline"
                  size="sm"
                  disabled={mergeDisabled || hasUnsavedCloudDraft}
                  onClick={() => setConfirmRoot(emptyRoot)}
                >
                  {t("data:governance.initialize_empty_action")}
                </DsButton>
                <DsAlertDialog
                  open={confirmRoot === emptyRoot}
                  onOpenChange={(open) => { if (!open) setConfirmRoot(null); }}
                  title={t("data:governance.initialize_empty_confirm")}
                  description={t("data:governance.initialize_empty_desc", {
                    provider: emptyRoot.provider,
                    root: emptyRoot.root || "deep-student-sync",
                  })}
                  confirmText={t("data:governance.initialize_empty_submit")}
                  cancelText={t("common:actions.cancel")}
                  confirmVariant="warning"
                  disabled={mergeDisabled || hasUnsavedCloudDraft}
                  onConfirm={() => {
                    if (confirmRoot !== emptyRoot || hasUnsavedCloudDraft || mergeDisabled) return;
                    setConfirmRoot(null);
                    void handleRunSyncGuarded("initialize_empty", emptyRoot);
                  }}
                />
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <DsButton
                variant="primary"
                size="sm"
                onClick={() => handleRunSyncGuarded("bidirectional")}
                disabled={mergeDisabled}
                className="rounded-xl border-primary/40 bg-primary/15 px-3.5 font-medium text-primary hover:bg-primary/25"
              >
                <ArrowsLeftRight size={14} className="mr-1.5" />
                <span>{t("sync:syncNow", { defaultValue: "立即同步" })}</span>
              </DsButton>
              <div className="flex flex-wrap items-center gap-1">
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={() => handleRunSyncGuarded("bidirectional")}
                  disabled={mergeDisabled}
                  className="text-muted-foreground hover:text-foreground"
                >
                  {t("data:governance.sync_bidirectional")}
                </DsButton>
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={() => handleRunSyncGuarded("upload")}
                  disabled={mergeDisabled}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <Upload size={13} className="mr-1" />
                  {t("data:governance.sync_upload")}
                </DsButton>
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={() => handleRunSyncGuarded("download")}
                  disabled={mergeDisabled}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <Download size={13} className="mr-1" />
                  {t("data:governance.sync_download")}
                </DsButton>
              </div>
            </div>

            {/* 同步进度与失败提示（紧贴操作栏，确保首屏可见不落到视口外） */}
            {showSyncProgress && syncProgress && (
              <div
                ref={syncErrorPanelRef}
                data-testid="active-sync-progress-panel"
                className="rounded-lg border border-primary/30 bg-primary/5 p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div role="status" className="flex min-w-0 flex-wrap items-center gap-2">
                    {syncRunning ? (
                      <CircleNotch
                        size={16}
                        className="motion-safe:animate-spin text-primary"
                      />
                    ) : (
                      <XCircle size={16} className="text-destructive" />
                    )}
                    <span
                      className={`text-sm font-medium ${syncRunning ? "text-primary" : "text-destructive"}`}
                    >
                      {syncRunning
                        ? t("data:governance.sync_in_progress")
                        : t("data:governance.sync_failed")}
                    </span>
                    {syncRunning && (
                      <span className="text-xs text-muted-foreground">
                        - {getSyncPhaseName(syncProgress.phase, t)}
                      </span>
                    )}
                  </div>
                  {syncRunning && onCancelSync && (
                    <DsButton
                      variant="ghost"
                      size="sm"
                      className="lg:h-6 px-2 text-xs"
                      disabled={syncCancelRequested}
                      onClick={onCancelSync}
                    >
                      {syncCancelRequested
                        ? t("data:sync_settings.cancelling")
                        : t("data:sync_settings.cancel_sync")}
                    </DsButton>
                  )}
                </div>

                {sanitizedSyncError && (
                  <div
                    role="alert"
                    data-testid="sync-terminal-error-banner"
                    className="rounded-md border border-destructive/30 bg-destructive/5 p-2 space-y-2"
                  >
                    <div className="flex items-start gap-1.5 text-xs text-destructive">
                      <XCircle size={12} className="mt-0.5 shrink-0" />
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {syncErrorKind
                          ? t(syncErrorHumanKeys[syncErrorKind], {
                              expiresAt:
                                extractSyncLeaseExpiry(
                                  sanitizedSyncError,
                                )?.toLocaleString() ?? "",
                            })
                          : syncErrorE2eeKind
                            ? t(SYNC_E2EE_ERROR_I18N_KEYS[syncErrorE2eeKind])
                            : friendlySyncError ?? sanitizedSyncError}
                      </span>
                    </div>
                    {(syncErrorKind === "lease_held" || syncErrorKind === "lease_held_self") &&
                      (leaseCountdown || leaseHolderDevice) && (
                        <div
                          data-testid="sync-lease-countdown-panel"
                          className={
                            leaseCountdown?.expired
                              ? "ml-[18px] rounded-md border border-success/40 bg-success/10 px-2.5 py-1.5 text-xs text-foreground space-y-0.5"
                              : "ml-[18px] rounded-md border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-xs text-foreground space-y-0.5"
                          }
                        >
                          {leaseHolderDevice && syncErrorKind === "lease_held" && (
                            <div className="font-medium">
                              {t("data:governance.lease_holder_label", {
                                holder: leaseHolderDevice,
                              })}
                            </div>
                          )}
                          {leaseCountdown && (
                            <div className="tabular-nums text-muted-foreground">
                              {leaseCountdown.expired
                                ? t("data:governance.lease_expired_ready_to_retry")
                                : t("data:governance.lease_countdown_remaining", {
                                    remaining: leaseCountdown.label,
                                    expiresAt: leaseExpiry?.toLocaleString() ?? "",
                                  })}
                            </div>
                          )}
                        </div>
                      )}
                    {((syncErrorE2eeKind && Boolean(sanitizedSyncError)) ||
                      syncErrorKind ||
                      (Boolean(sanitizedSyncError) &&
                        Boolean(friendlySyncError) &&
                        sanitizedSyncError !== friendlySyncError)) && (
                      <details className="pl-[18px] text-2xs text-muted-foreground">
                        <summary className="cursor-pointer select-none hover:text-foreground">
                          {t("sync:errors.technicalDetail")}
                        </summary>
                        <p className="mt-1 break-all">{sanitizedSyncError}</p>
                      </details>
                    )}
                    <div className="flex flex-wrap items-center gap-2 pl-[18px]">
                      {onRetrySync && canRetry && (
                        <DsButton
                          variant={leaseCountdown?.expired ? "primary" : "outline"}
                          size="sm"
                          onClick={retrySync}
                          disabled={mergeDisabled || hasUnsavedCloudDraft}
                          data-testid="sync-terminal-retry-btn"
                        >
                          <ArrowClockwise size={12} className="mr-1" />
                          {leaseCountdown?.expired
                            ? t("data:governance.lease_retry_now")
                            : t("common:actions.retry")}
                        </DsButton>
                      )}
                      {onViewAuditLog && (
                        <DsButton
                          variant="outline"
                          size="sm"
                          onClick={onViewAuditLog}
                        >
                          <FileText size={12} className="mr-1" />
                          {t("data:governance.view_audit_log")}
                        </DsButton>
                      )}
                    </div>
                  </div>
                )}

                {syncRunning && (
                  <div className="space-y-1">
                    <div className="flex justify-between gap-2 text-xs text-muted-foreground">
                      <span className="min-w-0 [overflow-wrap:anywhere]">{localizedProgressItem}</span>
                      <span className="shrink-0 tabular-nums">{syncPercent === undefined ? "—" : `${syncPercent}%`}</span>
                    </div>
                    <div
                      role="progressbar"
                      aria-label={t("data:sync_settings.sync_progress_label")}
                      aria-valuenow={syncPercent}
                      className="h-2 bg-secondary rounded-full overflow-hidden"
                    >
                      <div
                        className="h-full bg-primary motion-safe:transition-all duration-300 ease-out"
                        style={{ width: `${syncPercent ?? 0}%` }}
                      />
                    </div>
                    <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
                      <span>{syncProgressCounter}</span>
                      <span>
                        {t("data:governance.speed")}:{" "}
                        {formatSpeed(syncProgress.speed_bytes_per_sec)}
                      </span>
                      <span>
                        {t("data:governance.eta")}:{" "}
                        {formatEta(syncProgress.eta_seconds)}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            )}

            {quarantineCount > 0 && (
              <div
                data-testid="sync-quarantine-partial-banner"
                className="flex items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
              >
                <Warning size={15} className="shrink-0" />
                <span>
                  {t("data:governance.sync_partial_with_quarantine", {
                    count: quarantineCount,
                    defaultValue: `同步部分完成：${quarantineCount} 条变更应用失败（详见隔离区）`,
                  })}
                </span>
              </div>
            )}
            {recordRoot?.state === "populated" && syncStatus?.has_local_sync_data && (
              <MissingRecordsRecovery
                target={recordRoot.target}
                disabled={mergeDisabled || hasUnsavedCloudDraft}
                onConfirm={(previewId) =>
                  handleRunSyncGuarded("upload_missing", recordRoot.target, previewId)}
              />
            )}
          </div>
        )}

          {(showCloudSettingsEditor || cloudEditorMounted) && (
            <div
              data-testid="cloud-settings-inline-panel"
              hidden={!showCloudSettingsEditor}
              className={showCloudSettingsEditor ? "rounded-2xl bg-muted p-4" : "hidden"}
            >
              <CloudStorageSection
                isDialog
                onConfigChanged={onCloudConfigChanged}
                latestIncrementalSyncAt={latestSyncAt}
              />
            </div>
          )}
        </div>
      </section>

      {/* 扫码同步与跨设备快传中心（直接常驻展示，无需展开云存储配置） */}
      <DevicePairingSection
        cloudConfigured={cloudSyncConfigured}
        onApplied={() => {
          onCloudConfigChanged();
          onRefresh();
        }}
        onRunSync={handleRunSyncGuarded}
      />

      {/* 冲突信息（区分纯清单版本差异与真实记录级冲突；不再暴露已停用的批量清单级覆盖按钮） */}
      {conflicts && conflicts.has_conflicts && (() => {
        const effectiveRecordConflicts = Math.max(
          conflicts.record_conflict_count,
          liveRecordConflictGroups,
        );
        const isManifestDivergenceOnly =
          effectiveRecordConflicts === 0 && !conflicts.needs_migration;
        return (
          <div
            data-testid="sync-conflict-summary-card"
            className="rounded-lg border border-warning/30 bg-warning/5 p-4 space-y-3"
          >
            <div className="flex items-center gap-2 text-warning font-medium">
              <Warning size={16} />
              {isManifestDivergenceOnly
                ? t("sync:manifestDivergence.title", {
                    defaultValue: "检测到本地与云端存在待合并差异",
                  })
                : t("data:governance.conflicts_detected")}
            </div>

            <p className="text-sm text-muted-foreground">
              {isManifestDivergenceOnly
                ? t("sync:manifestDivergence.summary", {
                    count: conflicts.database_conflicts.length,
                    defaultValue: `共 ${conflicts.database_conflicts.length} 个数据库存在版本差异，目前有 0 条未解决的记录级冲突。`,
                  })
                : t("data:governance.conflicts_count", {
                    count: conflicts.database_conflicts.length,
                    records: effectiveRecordConflicts,
                  })}
            </p>

            {conflicts.needs_migration && (
              <p className="text-xs text-warning">
                {t("data:governance.schema_mismatch_needs_migration")}
              </p>
            )}

            <p className="text-xs text-muted-foreground/90">
              {isManifestDivergenceOnly
                ? t("sync:manifestDivergence.hint", {
                    defaultValue:
                      "直接执行一次双向同步即可按当前合并策略自动合并两边变更；仅当同步过程中发现同一条记录在两端同时修改时，才会在下方「记录级冲突」面板出现待人工处理的条目。",
                  })
                : t("data:governance.conflict_review_record_level_hint")}
            </p>

            <div className="flex flex-wrap gap-2 pt-1">
              {isManifestDivergenceOnly ? (
                <DsButton
                  variant="primary"
                  size="sm"
                  data-testid="sync-conflict-run-bidirectional-btn"
                  onClick={() => handleRunSyncGuarded("bidirectional")}
                  disabled={mergeDisabled}
                >
                  <ArrowsLeftRight size={14} className="mr-1.5" />
                  {t("sync:manifestDivergence.runBidirectionalNow", {
                    defaultValue: "立即执行双向同步",
                  })}
                </DsButton>
              ) : effectiveRecordConflicts > 0 ? (
                <DsButton
                  variant="warning"
                  size="sm"
                  data-testid="sync-conflict-open-record-panel-btn"
                  onClick={handleJumpToConflicts}
                  disabled={loading || conflicts.needs_migration}
                >
                  {t("data:governance.open_record_conflicts_panel")}
                </DsButton>
              ) : null}
            </div>
          </div>
        );
      })()}

      {/* 记录级冲突面板（__sync_conflicts 表） */}
      <RecordConflictsPanel
        localDeviceId={syncStatus?.device_id}
        refreshSignal={conflictRefreshSignal}
        onCountChange={setLiveRecordConflictGroups}
        focusSignal={conflictPanelJumpSignal}
      />
      <SyncQuarantinePanel refreshSignal={conflictRefreshSignal} />
      {/* [R11-unsynced-ui] 未同步文件清单常驻面板（仅挂载行） */}
      <UnsyncedPendingUploadsProvider value={true}>
        <UnsyncedItemsPanel
          refreshSignal={`${conflictRefreshSignal}:${cloudSyncConfigured ? "1" : "0"}:${syncStatus?.last_sync_at ?? ""}`}
          onRecordRootChange={setRecordRoot}
          syncDisabled={mergeDisabled || hasUnsavedCloudDraft}
          onRunSync={
            cloudSyncConfigured
              ? () => handleRunSyncGuarded("bidirectional")
              : undefined
          }
        />
      </UnsyncedPendingUploadsProvider>
    </div>
  );
};
