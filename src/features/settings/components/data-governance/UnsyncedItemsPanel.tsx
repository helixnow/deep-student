/**
 * [R11-unsynced-ui] 未同步文件清单常驻面板（Dropbox 档）
 *
 * 把三类「云端有、本地没有」的对象汇总到一处：
 * - 下载未落地（download_failures 对应对象：下载失败或尚未执行下载同步）；
 * - 文件名净化 / 大小写冲突被跳过的对象；
 * - 明文遗留拒收对象（本端启用 E2EE 后防降级拒收的旧明文数据）。
 *
 * 数据来自只读命令 `data_governance_list_unsynced_items`（对照云端清单与
 * 本地文件，不写入、不删除、不推进任何同步状态）。每条目按类别映射人话
 * 原因与可执行建议（重试 / 改名 / 迁移），技术细节折叠保留供排查。
 */

import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowClockwise,
  ArrowsLeftRight,
  CaretDown,
  CaretRight,
  CheckCircle,
  CircleNotch,
  Warning,
} from "@phosphor-icons/react";

import { DsButton } from "@/components/ui/DsButton";
import { addTypedEventListener } from "@/events";
import { DATA_GOVERNANCE_EVENTS } from "@/events/dataGovernance";
import { GroupTitle } from "../settingsTabPrimitives";
import {
  resolveCloudStorageConfig,
  toRuntimeCloudStorageConfig,
  toSafeCloudStorageConfig,
  type SafeCloudStorageConfig,
} from "@/utils/cloudStorageApi";
import { formatBytes, getDatabaseDisplayName, getSyncTableDisplayName } from "@/types/dataGovernance";
import { getErrorMessage } from "@/utils/errorUtils";
import { UnsyncedPendingUploadsContext } from "./unsyncedPendingUploadsContext";

interface PendingTableBreakdown {
  table_name: string;
  count: number;
  operations?: {
    insert?: number;
    update?: number;
    delete?: number;
  };
  sample_record_ids?: string[];
}

interface PendingDatabaseBreakdown {
  id: string;
  pending_changes: number;
  tables: PendingTableBreakdown[];
}

interface PendingBreakdownResponse {
  total_pending_changes: number;
  databases: PendingDatabaseBreakdown[];
}

/** 未同步条目类别（与后端 `UnsyncedItemKind` 的 camelCase 序列化一致） */
export type UnsyncedItemKind =
  | "downloadPending"
  | "legacyPlaintext"
  | "caseConflict"
  | "sanitizedNameConflict"
  | "invalidKey";

export interface UnsyncedItem {
  kind: UnsyncedItemKind;
  scope: "blob" | "asset" | "workspace";
  key: string;
  counterpart?: string | null;
  size?: number | null;
  detail: string;
}

export interface UnsyncedItemsReport {
  recordRootState?: "empty" | "populated" | "unknown";
  items: UnsyncedItem[];
  itemsTruncated: boolean;
  totalUnsynced: number;
  blobEntriesTotal: number;
  assetEntriesTotal: number;
  encryptionEnabled: boolean;
  generatedAt: string;
}

export interface VerifiedRecordRoot {
  state: "empty" | "populated";
  target: SafeCloudStorageConfig;
}

/** 类别展示顺序（可重试的排最前，需要用户改名的排后） */
const KIND_ORDER: readonly UnsyncedItemKind[] = [
  "downloadPending",
  "legacyPlaintext",
  "caseConflict",
  "sanitizedNameConflict",
  "invalidKey",
] as const;

/** 类别 → 人话 i18n key（静态映射以兼容类型化 i18n） */
const KIND_LABEL_KEYS = {
  downloadPending: "sync:unsynced.kind.downloadPending.label",
  legacyPlaintext: "sync:unsynced.kind.legacyPlaintext.label",
  caseConflict: "sync:unsynced.kind.caseConflict.label",
  sanitizedNameConflict: "sync:unsynced.kind.sanitizedNameConflict.label",
  invalidKey: "sync:unsynced.kind.invalidKey.label",
} as const;

const KIND_REASON_KEYS = {
  downloadPending: "sync:unsynced.kind.downloadPending.reason",
  legacyPlaintext: "sync:unsynced.kind.legacyPlaintext.reason",
  caseConflict: "sync:unsynced.kind.caseConflict.reason",
  sanitizedNameConflict: "sync:unsynced.kind.sanitizedNameConflict.reason",
  invalidKey: "sync:unsynced.kind.invalidKey.reason",
} as const;

const KIND_SUGGESTION_KEYS = {
  downloadPending: "sync:unsynced.kind.downloadPending.suggestion",
  legacyPlaintext: "sync:unsynced.kind.legacyPlaintext.suggestion",
  caseConflict: "sync:unsynced.kind.caseConflict.suggestion",
  sanitizedNameConflict: "sync:unsynced.kind.sanitizedNameConflict.suggestion",
  invalidKey: "sync:unsynced.kind.invalidKey.suggestion",
} as const;

export const UnsyncedItemsPanel: React.FC<{
  refreshSignal?: string | number;
  onRunSync?: () => void | boolean | Promise<void | boolean>;
  syncDisabled?: boolean;
  onRecordRootChange?: (root: VerifiedRecordRoot | null) => void;
  showPendingUploads?: boolean;
}> = ({ refreshSignal, onRunSync, syncDisabled = false, onRecordRootChange, showPendingUploads }) => {
  const { t } = useTranslation(["sync", "common", "data"]);
  const contextShowPendingUploads = React.useContext(UnsyncedPendingUploadsContext);
  const enablePendingUploads = showPendingUploads ?? contextShowPendingUploads;
  const [report, setReport] = useState<UnsyncedItemsReport | null>(null);
  const [pendingBreakdown, setPendingBreakdown] =
    useState<PendingBreakdownResponse | null>(null);
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>(
    {},
  );
  const [configMissing, setConfigMissing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pendingError, setPendingError] = useState<string | null>(null);
  const [pendingLoading, setPendingLoading] = useState(false);
  const [runningSync, setRunningSync] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const syncInFlight = useRef(false);
  const requests = useRef({ pending: 0, cloud: 0 });
  const reportTarget = useRef<string>();
  const rootChange = useRef(onRecordRootChange);
  rootChange.current = onRecordRootChange;
  const titleId = React.useId();
  const section = useRef<HTMLElement>(null);
  const [error, setError] = useState<string | null>(null);

  const toggleTableExpanded = useCallback((dbId: string, tableName: string) => {
    const key = `${dbId}::${tableName}`;
    setExpandedTables((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  // The local queue remains useful even while the cloud is offline, and
  // retrying it must not invalidate a verified cloud root.
  const refreshPending = useCallback(async () => {
    const seq = ++requests.current.pending;
    if (!enablePendingUploads) {
      setPendingBreakdown(null);
      setPendingError(null);
      setPendingLoading(false);
      return;
    }
    setPendingLoading(true);
    try {
      const result = await invoke<PendingBreakdownResponse>("data_governance_get_pending_breakdown");
      if (seq !== requests.current.pending) return;
      if (!Array.isArray(result?.databases) || !Number.isSafeInteger(result.total_pending_changes)
        || result.databases.some(db => !Array.isArray(db?.tables))) {
        throw new Error();
      }
      setPendingBreakdown(result);
      setPendingError(null);
    } catch (error) {
      if (seq !== requests.current.pending) return;
      setPendingBreakdown(null);
      setPendingError(getErrorMessage(error));
    } finally {
      if (seq === requests.current.pending) setPendingLoading(false);
    }
  }, [enablePendingUploads]);

  const refreshCloud = useCallback(async () => {
    const seq = ++requests.current.cloud;
    rootChange.current?.(null);
    setLoading(true);
    setConfigMissing(false);
    try {
      // The resolver updates the retry cache before it returns. A superseded
      // read must neither publish an old account nor migrate a stale draft.
      const current = () => seq === requests.current.cloud;
      const storage = window.localStorage;
      const config = await resolveCloudStorageConfig(storage && {
        getItem: key => current() ? storage.getItem(key) : null,
        setItem: (key, value) => { if (current()) storage.setItem(key, value); },
        removeItem: key => { if (current()) storage.removeItem(key); },
      });
      if (seq !== requests.current.cloud) return;
      if (!config) {
        reportTarget.current = undefined;
        setSyncError(null);
        setReport(null);
        setConfigMissing(true);
        setError(null);
        return;
      }
      const cloudConfig = toRuntimeCloudStorageConfig(config);
      const target = JSON.stringify(cloudConfig);
      if (target !== reportTarget.current) {
        setReport(null);
        setSyncError(null);
        reportTarget.current = target;
      }
      const result = await invoke<UnsyncedItemsReport>("data_governance_list_unsynced_items", { cloudConfig });
      if (seq !== requests.current.cloud) return;
      if (!Array.isArray(result?.items)) throw new Error();
      setReport(result);
      setError(null);
      const state = result.recordRootState;
      if (state === "empty" || state === "populated") {
        rootChange.current?.({ state, target: toSafeCloudStorageConfig(config) });
      }
    } catch (error) {
      if (seq !== requests.current.cloud) return;
      setReport(null);
      setError(getErrorMessage(error));
    } finally {
      if (seq === requests.current.cloud) setLoading(false);
    }
  }, []);

  const refresh = useCallback(() => {
    void refreshPending();
    void refreshCloud();
  }, [refreshCloud, refreshPending]);

  const runSync = async () => {
    if (!onRunSync || syncDisabled || syncInFlight.current) return;
    syncInFlight.current = true;
    setRunningSync(true);
    setSyncError(null);
    const target = reportTarget.current;
    try {
      await onRunSync();
    } catch (error) {
      if (target === reportTarget.current) setSyncError(getErrorMessage(error));
    } finally {
      syncInFlight.current = false;
      setRunningSync(false);
    }
  };

  const retry = (read: () => Promise<void>) => {
    const target = section.current;
    void read().then(() => {
      if (target?.isConnected && document.activeElement === document.body && !target.closest("[hidden], [inert]")) {
        target.focus({ preventScroll: true });
      }
    });
  };

  const readError = (message: string, read: () => Promise<void>, busy: boolean) => (
    <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 space-y-2">
      <div role="alert" className="text-sm text-destructive break-words">{message}</div>
      <DsButton variant="ghost" size="sm" onClick={() => retry(read)} disabled={busy} className="text-xs">
        <ArrowClockwise size={13} className="mr-1" aria-hidden="true" />
        {t("common:actions.retry")}
      </DsButton>
    </div>
  );

  useRefreshOnReturn(refresh);

  useEffect(() => {
    const active = requests.current;
    refresh();
    return () => {
      ++active.cloud;
      ++active.pending;
    };
  }, [refresh, refreshSignal]);

  useEffect(() => {
    const offLocal = addTypedEventListener(DATA_GOVERNANCE_EVENTS.LOCAL_CHANGE, () => {
      refresh();
    });
    const offCloudConfig = addTypedEventListener(DATA_GOVERNANCE_EVENTS.CLOUD_CONFIG_CHANGED, () => {
      reportTarget.current = undefined;
      setReport(null);
      setError(null);
      setSyncError(null);
      refresh();
    });
    return () => {
      offLocal();
      offCloudConfig();
    };
  }, [refresh]);

  const items = report?.items ?? [];
  const groups = KIND_ORDER.map((kind) => ({
    kind,
    items: items.filter((item) => item.kind === kind),
  })).filter((group) => group.items.length > 0);
  const isEmpty = !configMissing && error === null && items.length === 0 && !report?.totalUnsynced;
  const pendingTotal = pendingBreakdown?.total_pending_changes ?? 0;

  return (
    <section ref={section} tabIndex={-1} aria-labelledby={titleId} className="min-w-0 [overflow-wrap:anywhere]">
      <GroupTitle
        titleId={titleId}
        title={
          <span className="tabular-nums">
            {t("sync:unsynced.title", {
              count: report?.totalUnsynced ?? 0,
            })}
          </span>
        }
        description={t("sync:unsynced.description")}
      />
      <div className="rounded-2xl bg-muted p-4 space-y-4">
        {enablePendingUploads && pendingError !== null && readError(
          t("sync:unsynced.pendingUploadLoadFailed", { error: pendingError }),
          refreshPending,
          pendingLoading,
        )}
        {pendingLoading && !pendingBreakdown && pendingError === null && (
          <div role="status" className="text-sm text-muted-foreground">{t("sync:pendingBreakdown.loading")}</div>
        )}
        {syncError !== null && (
          <div role="alert" className="text-sm text-destructive">
            {t("data:governance.sync_failed")} · {syncError}
          </div>
        )}
        {enablePendingUploads && pendingBreakdown !== null && (
          <div
            data-testid="pending-upload-queue"
            className="rounded-xl border border-border/50 bg-background/60 p-3 space-y-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium text-foreground">
              <span className="tabular-nums">
                {t("sync:unsynced.pendingUploadTitle", {
                  count: pendingTotal,
                  defaultValue: "待上传变更 ({{count}})",
                })}
              </span>
              {pendingTotal > 0 && (
                <span className="text-xs font-normal text-muted-foreground">
                  {t("sync:unsynced.tableDetailHint")}
                </span>
              )}
            </div>
            {pendingTotal === 0 ? (
              <div className="text-xs text-muted-foreground">
                {t("sync:unsynced.pendingUploadEmpty", {
                  defaultValue: "本地无待上传变更",
                })}
              </div>
            ) : (
              <div className="space-y-2">
                {pendingBreakdown.databases
                  .filter((db) => db.pending_changes > 0)
                  .map((db) => {
                    const dbDisplayName = getDatabaseDisplayName(db.id, t);
                    const expandedList = db.tables.filter(
                      (tbl) => expandedTables[`${db.id}::${tbl.table_name}`],
                    );
                    return (
                      <div key={db.id} className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <span className="font-medium text-foreground">
                            {dbDisplayName}:
                          </span>
                          <span className="tabular-nums">{db.pending_changes}</span>
                          {db.tables.map((tbl) => {
                            const tableLabel = getSyncTableDisplayName(tbl.table_name, t);
                            const isExpanded = Boolean(
                              expandedTables[`${db.id}::${tbl.table_name}`],
                            );
                            return (
                              <DsButton
                                key={tbl.table_name}
                                type="button"
                                variant="ghost"
                                size="sm"
                                data-testid={`pending-table-toggle-${db.id}-${tbl.table_name}`}
                                aria-expanded={isExpanded}
                                aria-label={`${tableLabel} · ${tbl.table_name} (${tbl.count}) · ${dbDisplayName}`}
                                onClick={() =>
                                  toggleTableExpanded(db.id, tbl.table_name)
                                }
                                className="!h-auto max-lg:min-h-[var(--touch-target-size)] max-w-full cursor-pointer gap-1 rounded border border-border/50 bg-muted !px-1.5 !py-0.5 text-xs font-normal text-foreground transition-colors hover:border-primary/40 hover:bg-primary/10"
                              >
                                <span className="min-w-0 whitespace-normal text-left">
                                  {tableLabel !== tbl.table_name && <span>{tableLabel} · </span>}
                                  <span className="break-all font-mono text-muted-foreground">{tbl.table_name} ({tbl.count})</span>
                                </span>
                                {isExpanded ? (
                                  <CaretDown size={10} aria-hidden="true" />
                                ) : (
                                  <CaretRight size={10} aria-hidden="true" />
                                )}
                              </DsButton>
                            );
                          })}
                        </div>
                        {expandedList.map((tbl) => {
                          const ops = tbl.operations;
                          const hasOps = Boolean(
                            ops &&
                              (typeof ops.insert === "number" ||
                                typeof ops.update === "number" ||
                                typeof ops.delete === "number"),
                          );
                          return (
                            <div
                              key={`${db.id}::${tbl.table_name}::detail`}
                              data-testid={`pending-table-detail-${db.id}-${tbl.table_name}`}
                              className="rounded-lg border border-border/50 bg-muted/40 px-2.5 py-2 text-xs space-y-1.5"
                            >
                              <div className="font-medium text-foreground">
                                {t("sync:unsynced.tablePendingSummary", {
                                  table: getSyncTableDisplayName(tbl.table_name, t),
                                  database: dbDisplayName,
                                  count: tbl.count,
                                })}
                              </div>
                              {hasOps && ops && (
                                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                  {typeof ops.insert === "number" && (
                                    <span className="rounded bg-background/80 px-1.5 py-0.5">
                                      {t("sync:unsynced.tableOpInsert", {
                                        count: ops.insert,
                                      })}
                                    </span>
                                  )}
                                  {typeof ops.update === "number" && (
                                    <span className="rounded bg-background/80 px-1.5 py-0.5">
                                      {t("sync:unsynced.tableOpUpdate", {
                                        count: ops.update,
                                      })}
                                    </span>
                                  )}
                                  {typeof ops.delete === "number" && (
                                    <span className="rounded bg-background/80 px-1.5 py-0.5">
                                      {t("sync:unsynced.tableOpDelete", {
                                        count: ops.delete,
                                      })}
                                    </span>
                                  )}
                                </div>
                              )}
                              <p className="text-xs text-muted-foreground">
                                {t("sync:unsynced.tableOperationHint")}
                              </p>
                              {tbl.sample_record_ids &&
                                tbl.sample_record_ids.length > 0 && (
                                  <div className="font-mono text-xs text-muted-foreground break-all">
                                    {t("sync:unsynced.tableRecordsPreview", {
                                      ids: tbl.sample_record_ids.join(", "),
                                    })}
                                  </div>
                                )}
                              {onRunSync && (
                                <div className="pt-0.5">
                                  <DsButton
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    data-testid={`pending-table-sync-now-${db.id}-${tbl.table_name}`}
                                    onClick={() => void runSync()}
                                    disabled={runningSync || syncDisabled}
                                    aria-busy={runningSync}
                                    aria-label={`${t("sync:syncNow")} · ${getSyncTableDisplayName(tbl.table_name, t)} · ${dbDisplayName}`}
                                    className="px-2.5 text-xs"
                                  >
                                    <ArrowsLeftRight
                                      size={12}
                                      className="mr-1"
                                    />
                                    {t("sync:syncNow")}
                                  </DsButton>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
              </div>
            )}
          </div>
        )}
        {configMissing && (
          <div className="text-sm text-muted-foreground py-2">
            {t("sync:unsynced.notConfigured")}
          </div>
        )}

        {error !== null && readError(t("sync:unsynced.loadFailed", { error }), refreshCloud, loading)}

        {loading && !report && error === null && !configMissing && (
          <div role="status" className="text-sm text-muted-foreground flex items-center gap-2 py-4">
            <CircleNotch size={16} className="animate-spin" />
            {t("common:status.loading")}
          </div>
        )}

        {isEmpty && !loading && report && (
          <div role="status" className="text-sm text-muted-foreground flex items-center gap-2 py-4">
            <CheckCircle size={16} className="text-success" />
            {t("sync:unsynced.empty")}
          </div>
        )}

        {report?.itemsTruncated && (
          <div className="flex items-start gap-1.5 text-xs text-warning">
            <Warning size={13} className="mt-0.5 shrink-0" />
            {t("sync:unsynced.truncated", {
              shown: items.length,
              total: report.totalUnsynced,
            })}
          </div>
        )}

        {groups.map((group) => (
          <div key={group.kind} className="space-y-2">
            <div className="text-sm font-medium text-foreground">
              {t(KIND_LABEL_KEYS[group.kind])}
              <span className="ml-1.5 text-xs text-muted-foreground">
                ({group.items.length})
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              {t(KIND_REASON_KEYS[group.kind])}
            </p>
            <p className="text-xs text-muted-foreground">
              {t(KIND_SUGGESTION_KEYS[group.kind])}
            </p>
            <div className="space-y-2">
              {group.items.map((item) => (
                <div
                  key={`${item.scope}:${item.key}`}
                  className="rounded-lg border border-border/50 p-3 space-y-1.5"
                >
                  <div className="text-sm font-mono break-all">
                    <span className="text-muted-foreground">
                      {t(
                        item.scope === "blob"
                          ? "sync:unsynced.scopeBlob"
                          : item.scope === "workspace"
                            ? "sync:unsynced.scopeWorkspace"
                            : "sync:unsynced.scopeAsset",
                      )}
                    </span>
                    <span className="mx-1 text-muted-foreground">·</span>
                    <span>{item.key}</span>
                    {typeof item.size === "number" && (
                      <span className="ml-2 text-xs text-muted-foreground">
                        {formatBytes(item.size)}
                      </span>
                    )}
                  </div>
                  {item.counterpart && (
                    <div className="text-xs text-muted-foreground break-all">
                      {t("sync:unsynced.counterpart", {
                        key: item.counterpart,
                      })}
                    </div>
                  )}
                  <details className="text-xs">
                    <summary className="cursor-pointer text-muted-foreground max-lg:min-h-[var(--touch-target-size)] max-lg:py-3 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]">
                      {t("sync:unsynced.technicalDetail")}
                    </summary>
                    <div className="mt-1 rounded-md bg-muted/40 p-2 text-muted-foreground break-words">
                      {item.detail}
                    </div>
                  </details>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
};
