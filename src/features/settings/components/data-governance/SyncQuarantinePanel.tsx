import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import React, { useCallback, useEffect, useState } from "react";
import { create } from "zustand";
import { useTranslation } from "react-i18next";
import {
  ArrowClockwise,
  CircleNotch,
  Trash,
  CheckCircle,
  Warning,
} from "@phosphor-icons/react";
import * as DataGovernanceApi from "@/api/dataGovernance";
import type { SyncQuarantineRow } from "@/api/dataGovernance";
import { DsButton } from "@/components/ui/DsButton";
import { CustomScrollArea } from "@/components/custom-scroll-area";
import { DsAlertDialog } from "@/components/ui/DsDialog";
import { GroupTitle } from "../settingsTabPrimitives";
import { showGlobalNotification } from "@/components/UnifiedNotification";
import { getErrorMessage } from "@/utils/errorUtils";

function formatQuarantineError(
  error: unknown,
  t: (key: string, opts?: Record<string, unknown>) => string,
  fallback?: string,
): string {
  const raw = getErrorMessage(error);
  if (
    /command\s+[a-z0-9_.-]+\s+not\s+allowed(?:\s+by\s+ACL|\s+on\b[^\n]*)?/i.test(raw) ||
    /not\s+allowed\s+by\s+ACL/i.test(raw)
  ) {
    return t("data:governance.acl_permission_denied", {
      defaultValue: "当前环境暂无权执行该同步操作，请检查应用权限或版本配置后重试。",
    });
  }
  return fallback ?? raw;
}

function formatPayload(payload?: string | null): string {
  if (!payload) return "";
  try {
    return JSON.stringify(JSON.parse(payload), null, 2);
  } catch {
    return payload;
  }
}

// 与宿主 host/plugins/sync/repository/apply-order.ts#applyDependencyRank 对齐：
// Insert/Update 按父表优先（10..100），Delete 按子表优先（1000 - insertRank）。
const QUARANTINE_INSERT_DEPENDENCY_RANK: Readonly<Record<string, number>> = {
  resources: 10,
  blobs: 20,
  chat_v2_session_groups: 30,
  folders: 30,
  todo_lists: 30,
  mistakes: 30,
  chat_v2_sessions: 35,
  chat_v2_messages: 38,
  document_tasks: 38,
  review_sessions: 38,
  review_analyses: 38,
  anki_decks: 40,
  notes: 40,
  files: 40,
  exam_sheets: 40,
  translations: 40,
  essays: 40,
  insights: 40,
  mindmaps: 40,
  todo_items: 40,
  chat_v2_blocks: 42,
  note_document_formats: 43,
  qbank_sources: 44,
  note_document_revisions: 45,
  insight_revisions: 45,
  qbank_materials: 45,
  chat_v2_compactions: 45,
  qbank_groups: 46,
  qbank_group_materials: 47,
  qbank_papers: 48,
  insight_evidence: 50,
  insight_relations: 50,
  insight_events: 50,
  questions: 50,
  essay_sessions: 50,
  pomodoro_records: 50,
  chat_messages: 55,
  review_chat_messages: 55,
  anki_cards: 55,
  review_session_mistakes: 55,
  chat_v2_attachments: 55,
  fsrs_card_states: 60,
  chat_v2_session_mistakes: 60,
  answer_submissions: 60,
  review_plans: 60,
  folder_items: 60,
  fsrs_review_logs: 65,
  qbank_practice_attempts: 65,
  fsrs7_log_memory: 70,
  note_learning_relations: 70,
};

function parseNumericQuarantineId(id: number | string | undefined): bigint | null {
  if (typeof id === "number" && Number.isSafeInteger(id)) return BigInt(id);
  if (typeof id === "string" && /^-?\d+$/.test(id.trim())) {
    try {
      return BigInt(id.trim());
    } catch {
      return null;
    }
  }
  return null;
}

function compareQuarantineIdAsc(left: number | string | undefined, right: number | string | undefined): number {
  const leftNum = parseNumericQuarantineId(left);
  const rightNum = parseNumericQuarantineId(right);
  if (leftNum !== null && rightNum !== null) {
    return leftNum < rightNum ? -1 : leftNum > rightNum ? 1 : 0;
  }
  return String(left ?? "").localeCompare(String(right ?? ""));
}

export function quarantineRetryDependencyRank(
  row: Pick<SyncQuarantineRow, "table_name" | "operation">,
): number {
  const insertRank = QUARANTINE_INSERT_DEPENDENCY_RANK[row.table_name] ?? 100;
  const isDelete = typeof row.operation === "string" && row.operation.toLowerCase() === "delete";
  return isDelete ? 1000 - insertRank : insertRank;
}

/**
 * 将已确认的隔离重试列表由 listQuarantine 的展示倒序（last_attempt DESC, id DESC）
 * 重排为外键依赖安全顺序（子表先删、父表先插，同级按 id ASC、source_seq ASC）。
 */
export function sortQuarantineRetryTargets(targets: readonly SyncQuarantineRow[]): SyncQuarantineRow[] {
  return [...targets].sort((left, right) => {
    const rankDiff = quarantineRetryDependencyRank(left) - quarantineRetryDependencyRank(right);
    if (rankDiff !== 0) return rankDiff;
    const idDiff = compareQuarantineIdAsc(left.id, right.id);
    if (idDiff !== 0) return idDiff;
    const leftSeq = typeof left.source_seq === "number" && Number.isFinite(left.source_seq) ? left.source_seq : 0;
    const rightSeq = typeof right.source_seq === "number" && Number.isFinite(right.source_seq) ? right.source_seq : 0;
    return leftSeq - rightSeq;
  });
}

type BatchAction = "retry" | "discard";
type Batch =
  | { action: BatchAction; scope: "page" | "all"; targets: SyncQuarantineRow[] }
  | { action: "discard"; scope: "single"; targets: [SyncQuarantineRow] };

// 操作由宿主继续执行，不能随设置面板卸载丢失。只保存进行中的标识和进度，
// 不在窗口间保留记录内容，也不把一次确认扩展到后来追加的记录。
const useQuarantineActivity = create<{
  actingId: string | null;
  batchSize: number;
  processed: number;
}>(() => ({ actingId: null, batchSize: 0, processed: 0 }));

export const SyncQuarantinePanel: React.FC<{
  refreshSignal?: string | number;
}> = ({ refreshSignal }) => {
  const { t } = useTranslation(["data", "common"]);
  const [rows, setRows] = useState<SyncQuarantineRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const { actingId, batchSize, processed } = useQuarantineActivity();
  const isBatchRunning = batchSize > 0;
  const [batch, setBatch] = useState<Batch | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const refreshId = React.useRef(0);

  const tRef = React.useRef(t);
  tRef.current = t;

  const invalidateList = useCallback((error: unknown) => {
    // A failed read may follow a successful write. Old targets are no longer actionable.
    setBatch(null);
    setRows([]);
    setHasMore(false);
    setLoadFailed(true);
    // Only surface a specific permission message when the generic retry cannot help.
    const detail = formatQuarantineError(error, tRef.current, "");
    if (detail) {
      showGlobalNotification("error", tRef.current("data:governance.quarantine_load_failed", { error: detail }));
    }
  }, []);

  const refresh = useCallback(async () => {
    const current = ++refreshId.current;
    setBatch(null);
    setLoading(true);
    try {
      const list = await DataGovernanceApi.listQuarantine(501, 0);
      if (current !== refreshId.current) return;
      setLoadFailed(false);
      setHasMore(list.length > 500);
      setRows(list.slice(0, 500));
    } catch (e: unknown) {
      if (current === refreshId.current) invalidateList(e);
    } finally {
      if (current === refreshId.current) setLoading(false);
    }
  }, [invalidateList]);

  useRefreshOnReturn(refresh);

  // 结束后由当前可见的面板重读，关闭过的旧窗口不再发起读请求。
  React.useLayoutEffect(() => useQuarantineActivity.subscribe((next, previous) => {
    if ((previous.actingId || previous.batchSize) && !next.actingId && !next.batchSize) void refresh();
  }), [refresh]);

  useEffect(() => {
    void refresh();
  }, [refresh, refreshSignal]);

  const rowKey = (row: SyncQuarantineRow) => `${row.database_name}:${row.id}`;

  const handleRetry = useCallback(
    async (row: SyncQuarantineRow) => {
      const key = rowKey(row);
      const activity = useQuarantineActivity.getState();
      if (activity.actingId || activity.batchSize || loading) return;
      useQuarantineActivity.setState({ actingId: key });
      try {
        const cleared = await DataGovernanceApi.retryQuarantine(
          row.database_name,
          row.id,
        );
        showGlobalNotification(
          cleared ? "success" : "warning",
          cleared
            ? t("data:governance.quarantine_retry_success")
            : t("data:governance.quarantine_retry_still_failing"),
        );
      } catch (e: unknown) {
        showGlobalNotification(
          "error",
          t("data:governance.quarantine_retry_failed", { error: formatQuarantineError(e, t) }),
        );
      } finally {
        useQuarantineActivity.setState({ actingId: null });
      }
    },
    [loading, t],
  );

  // Page results are bounded. Fetch the rest only when the user requests the entire scope.
  const prepareBatch = async (action: BatchAction, scope: "page" | "all") => {
    if (scope === "page" || !hasMore) {
      setBatch({ action, scope, targets: rows });
      return;
    }
    const current = ++refreshId.current;
    setLoading(true);
    try {
      const all: SyncQuarantineRow[] = [];
      for (;;) {
        const next = await DataGovernanceApi.listQuarantine(500, all.length);
        if (current !== refreshId.current) return;
        all.push(...next);
        if (next.length < 500) break;
      }
      const unique = new Map(all.map(row => [rowKey(row), row]));
      if (unique.size === 0) await refresh();
      else setBatch({ action, scope, targets: [...unique.values()] });
    } catch (e) {
      if (current === refreshId.current) invalidateList(e);
    } finally {
      if (current === refreshId.current) setLoading(false);
    }
  };

  const handleBatch = async () => {
    const activity = useQuarantineActivity.getState();
    if (activity.actingId || activity.batchSize || loading || !batch?.targets.length) return;
    const apply = batch.action === "retry" ? DataGovernanceApi.retryQuarantine : DataGovernanceApi.discardQuarantine;
    useQuarantineActivity.setState({ batchSize: batch.targets.length, processed: 0 });
    let success = 0;
    try {
      // The unscoped host commands would include records added after confirmation.
      // listQuarantine returns rows in display order (last_attempt DESC, id DESC);
      // retry in dependency-safe order (apply-order rank, then id ASC) so FK-linked
      // deletes/upserts clear in a single pass.
      const orderedTargets = batch.action === "retry"
        ? sortQuarantineRetryTargets(batch.targets)
        : batch.targets;
      for (const row of orderedTargets) {
        if (await apply(row.database_name, row.id)) success++;
        useQuarantineActivity.setState(state => ({ processed: state.processed + 1 }));
      }
      if (batch.scope === "single") {
        showGlobalNotification(
          success ? "success" : "info",
          t(success ? "data:governance.quarantine_discard_success" : "data:governance.quarantine_not_found"),
        );
      } else if (batch.action === "retry") {
        const failed = batch.targets.length - success;
        showGlobalNotification(failed ? "warning" : "success", t("data:governance.quarantine_retry_all_success", { success, failed }));
      } else {
        showGlobalNotification("success", t("data:governance.quarantine_discard_all_success", { count: success }));
      }
    } catch (e) {
      const key = batch.action === "retry"
        ? "data:governance.quarantine_retry_all_failed"
        : batch.scope === "single"
          ? "data:governance.quarantine_discard_failed"
          : "data:governance.quarantine_discard_all_failed";
      showGlobalNotification("error", t(key, { count: success, error: formatQuarantineError(e, t) }));
    } finally {
      setBatch(null);
      useQuarantineActivity.setState({ batchSize: 0, processed: 0 });
    }
  };

  const batchDisabled = isBatchRunning || loading || !!actingId;
  const single = batch?.scope === "single" ? batch.targets[0] : null;
  const retrying = batch?.action === "retry";
  const pageOnly = batch?.scope === "page";

  // Keep a progress update from rerendering up to 1,000 row controls.
  const rowElements = React.useMemo(() => rows.map((row) => {
    const key = rowKey(row);
    const busy = actingId === key;
    return (
      <div
        key={key}
        className="rounded-lg border border-border/50 p-3 space-y-2"
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="text-sm font-mono break-all">
              <span className="text-muted-foreground">
                {row.database_name}
              </span>
              <span className="mx-1 text-muted-foreground">·</span>
              <span>{row.table_name}</span>
              <span className="mx-1 text-muted-foreground">·</span>
              <span className="font-semibold">{row.record_id}</span>
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              {row.operation} · {row.source_device_id}#{row.source_seq} ·{" "}
              {t("data:governance.quarantine_attempts", { count: row.attempts })}
            </div>
          </div>
          <div className="flex gap-2">
            <DsButton
              variant="outline"
              size="sm"
              onClick={() => handleRetry(row)}
              disabled={busy}
              className="h-7 text-xs max-md:min-h-11 [@media(pointer:coarse)]:!min-h-11"
            >
              {busy ? (
                <CircleNotch size={13} className="mr-1 animate-spin" />
              ) : (
                <ArrowClockwise size={13} className="mr-1" />
              )}
              {t("common:actions.retry")}
            </DsButton>
            <DsButton
              variant="outline"
              size="sm"
              onClick={() => setBatch({ action: "discard", scope: "single", targets: [row] })}
              disabled={busy}
              className="h-7 text-xs max-md:min-h-11 [@media(pointer:coarse)]:!min-h-11 text-destructive hover:text-destructive"
            >
              <Trash size={13} className="mr-1" />
              {t("data:governance.quarantine_discard")}
            </DsButton>
          </div>
        </div>
        <div className="rounded-md bg-muted/40 p-2 text-xs text-destructive/90 break-words">
          {row.error}
        </div>
        {row.payload_json && (
          <details className="text-xs">
            <summary className="cursor-pointer text-muted-foreground [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:inline-flex [@media(pointer:coarse)]:items-center">
              {t("data:governance.quarantine_payload_label")}
            </summary>
            <CustomScrollArea orientation="both" className="mt-2 h-48 rounded-md bg-muted/40" viewportClassName="p-2">
              <pre className="text-xs leading-5">{formatPayload(row.payload_json)}</pre>
            </CustomScrollArea>
          </details>
        )}
      </div>
    );
  }), [rows, actingId, t, handleRetry]);

  return (
    <section className="min-w-0">
      <GroupTitle
        title={
          <span className="tabular-nums">
            {loadFailed || (loading && !rows.length)
              ? t("data:governance.quarantine_heading")
              : t("data:governance.quarantine_title", { count: rows.length })}
            {hasMore && " +"}
          </span>
        }
        description={t("data:governance.quarantine_description")}
        actions={rows.length > 0 && (
          <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:justify-end">
            {hasMore && (
              <DsButton
                variant="outline"
                size="sm"
                onClick={() => void prepareBatch("retry", "page")}
                disabled={batchDisabled}
                className="h-8 text-xs max-md:min-h-11 [@media(pointer:coarse)]:!min-h-11"
              >
                {t("data:governance.quarantine_retry_page")}
              </DsButton>
            )}
            <DsButton
              variant="outline"
              size="sm"
              onClick={() => void prepareBatch("retry", "all")}
              disabled={batchDisabled}
              className="h-8 text-xs max-md:min-h-11 [@media(pointer:coarse)]:!min-h-11"
            >
              <ArrowClockwise size={14} className="mr-1" />
              {t("data:governance.quarantine_retry_all")}
            </DsButton>
            {hasMore && (
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => void prepareBatch("discard", "page")}
                disabled={batchDisabled}
                className="h-8 text-xs text-destructive max-md:min-h-11 [@media(pointer:coarse)]:!min-h-11"
              >
                {t("data:governance.quarantine_discard_page")}
              </DsButton>
            )}
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => void prepareBatch("discard", "all")}
              disabled={batchDisabled}
              className="h-8 text-xs max-md:min-h-11 [@media(pointer:coarse)]:!min-h-11 text-destructive hover:text-destructive"
            >
              <Trash size={14} className="mr-1" />
              {t("data:governance.quarantine_discard_all")}
            </DsButton>
          </div>
        )}
      />
      {isBatchRunning && !batch && (
        <p role="status" className="pb-2 text-sm text-muted-foreground">
          {t("data:governance.quarantine_discard_progress", { processed, count: batchSize })}
        </p>
      )}
      <fieldset aria-busy={batchDisabled} disabled={batchDisabled} className="min-w-0 rounded-2xl bg-muted p-4 space-y-3">
        {loadFailed ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <p role="alert" className="flex min-w-0 flex-1 basis-52 items-start gap-2 text-foreground">
              <Warning size={20} weight="duotone" className="shrink-0 text-warning" aria-hidden />
              {t("data:governance.quarantine_read_error")}
            </p>
            <DsButton variant="outline" size="sm" onClick={() => void refresh()} disabled={loading}>
              <ArrowClockwise size={14} className={loading ? "mr-1 motion-safe:animate-spin" : "mr-1"} aria-hidden />
              {t("data:governance.quarantine_reload")}
            </DsButton>
          </div>
        ) : rows.length === 0 && (loading ? (
          <div className="h-12 rounded-lg bg-muted-foreground/10 motion-safe:animate-pulse" aria-hidden />
        ) : (
          <div className="text-sm text-muted-foreground flex items-center gap-2 py-4">
            <CheckCircle size={16} aria-hidden />
            {t("data:governance.quarantine_empty")}
          </div>
        ))}
        {rowElements}
      </fieldset>

      <DsAlertDialog
        open={!!batch}
        onOpenChange={(open) => { if (!open && !isBatchRunning) setBatch(null); }}
        title={single ? t("data:governance.quarantine_discard_confirm_title") : retrying
          ? t(pageOnly ? "data:governance.quarantine_retry_page" : "data:governance.quarantine_retry_all_confirm_title")
          : t(pageOnly ? "data:governance.quarantine_discard_page" : "data:governance.quarantine_discard_all_confirm_title")}
        description={isBatchRunning
          ? t("data:governance.quarantine_discard_progress", { processed, count: batch?.targets.length })
          : single ? t("data:governance.quarantine_discard_confirm_desc", {
              record: [single.database_name, single.table_name, single.record_id].join(" · "),
            })
          : t(retrying ? "data:governance.quarantine_retry_all_confirm_desc" : "data:governance.quarantine_discard_all_confirm_desc",
            { count: batch?.targets.length })}
        confirmText={t(retrying ? "common:actions.retry" : single ? "data:governance.quarantine_discard" : "data:governance.quarantine_discard_all_confirm")}
        cancelText={t("common:actions.cancel")}
        confirmVariant={retrying ? "primary" : "danger"}
        onConfirm={handleBatch}
        loading={isBatchRunning}
        disabled={batchDisabled}
      />
    </section>
  );
};
