/**
 * 数据治理系统 API 调用层
 *
 * 封装所有数据治理相关的 Tauri 命令调用
 */

import { invoke } from "@tauri-apps/api/core";
import type { RestoredSyncRecord } from "../../contracts/ipc/generated/L20-sync";
export type { RestoredSyncRecord };
import { notifyLearningSync } from "../events/learningSync";
import { checkpointStudyTime } from "../shared/studyTimeSession";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  SchemaRegistryResponse,
  MigrationStatusResponse,
  HealthCheckResponse,
  DatabaseDetailResponse,
  AuditLogResponse,
  AuditLogPagedResponse,
  AuditOperationType,
  AuditStatus,
  BackupResultResponse,
  BackupInfoResponse,
  BackupVerifyResponse,
  RestoreResultResponse,
  TieredBackupResultResponse,
  BackupTier,
  ZipExportResultResponse,
  ZipImportResultResponse,
  SyncStatusResponse,
  SyncRequestDirection,
  SyncProgressDirection,
  MissingRecordsPreview,
  ConflictDetectionResponse,
  SyncResultResponse,
  MergeStrategy,
  CloudStorageConfig,
  SyncExecutionResponse,
  SyncExportResponse,
  SyncImportResponse,
  SyncProgress,
  SyncPhase,
  SyncProgressListenerOptions,
  AssetScanResponse,
  AssetType,
  AssetTypeInfo,
  BackupVerifyWithAssetsResponse,
  AutoVerifyResponse,
} from "../types/dataGovernance";
import {
  SYNC_PROGRESS_EVENT,
  isSyncPhaseTerminal,
} from "../types/dataGovernance";
import type { StartupComponentIssue } from '@/types/dataGovernance';

// ==================== 维护模式 API ====================

/**
 * 查询后端维护模式状态
 * 用于应用启动时同步后端维护模式到前端 store
 */
export interface MaintenanceStatus {
  is_in_maintenance_mode: boolean;
  blocked_components: string[];
  current_operation?: { operation_id: string; kind: string } | null;
  component_health?: { components: StartupComponentIssue[] } | null;
  component_issues?: StartupComponentIssue[];
}

export async function getMaintenanceStatus(): Promise<MaintenanceStatus> {
  return invoke<MaintenanceStatus>("data_governance_get_maintenance_status");
}

// ==================== Schema 相关 API ====================

/**
 * 获取 Schema 注册表
 * 返回所有数据库的版本状态和迁移历史
 */
export async function getSchemaRegistry(): Promise<SchemaRegistryResponse> {
  return invoke<SchemaRegistryResponse>("data_governance_get_schema_registry");
}

/**
 * 获取迁移状态摘要
 * 返回各数据库的当前版本信息
 */
export async function getMigrationStatus(): Promise<MigrationStatusResponse> {
  return invoke<MigrationStatusResponse>(
    "data_governance_get_migration_status",
  );
}

/**
 * 获取特定数据库的详细状态
 * @param databaseId 数据库 ID
 */
export async function getDatabaseStatus(
  databaseId: string,
): Promise<DatabaseDetailResponse | null> {
  return invoke<DatabaseDetailResponse | null>(
    "data_governance_get_database_status",
    {
      databaseId,
    },
  );
}

/**
 * 运行健康检查
 * 检查所有数据库的完整性和依赖关系
 */
export async function runHealthCheck(): Promise<HealthCheckResponse> {
  return invoke<HealthCheckResponse>("data_governance_run_health_check");
}

// ==================== 审计日志 API ====================

/**
 * 获取审计日志（支持分页）
 * @param operationType 操作类型过滤（可选）
 * @param status 状态过滤（可选）
 * @param limit 返回数量限制（可选，默认 100）
 * @param offset 偏移量（可选，用于分页）
 */
export async function getAuditLogs(
  operationType?: AuditOperationType,
  status?: AuditStatus,
  limit?: number,
  offset?: number,
): Promise<AuditLogPagedResponse> {
  return invoke<AuditLogPagedResponse>("data_governance_get_audit_logs", {
    operationType,
    status,
    limit,
    offset,
  });
}

/**
 * 清理审计日志
 *
 * 支持两种清理策略：
 * - keepRecent: 保留最近 N 条记录（最少 100 条）
 * - beforeDays: 删除 N 天之前的记录（最少 7 天）
 *
 * 如果都未指定，默认清理 90 天之前的记录。
 *
 * 安全机制：自动生成确认令牌，防止被恶意脚本静默调用。
 *
 * @returns 被删除的记录数量
 */
export async function cleanupAuditLogs(
  keepRecent?: number,
  beforeDays?: number,
): Promise<number> {
  const confirmationToken = `AUDIT_CLEANUP_${Math.floor(Date.now() / 1000)}`;
  return invoke<number>("data_governance_cleanup_audit_logs", {
    keepRecent,
    beforeDays,
    confirmationToken,
  });
}

// ==================== 备份配置 API ====================

/**
 * 备份配置
 * 对应后端 BackupConfig (camelCase 序列化)
 */
export interface BackupConfig {
  /** 自定义备份目录（null 表示使用默认目录） */
  backupDirectory: string | null;
  /** 是否启用自动备份 */
  autoBackupEnabled: boolean;
  /** 自动备份间隔（小时），默认 24 */
  autoBackupIntervalHours: number;
  /** 最大备份文件数量（null 表示无限制） */
  maxBackupCount: number | null;
  /** 精简备份模式：仅备份数据库和设置，跳过大文件 */
  slimBackup: boolean;
  /** 分级备份层级（可选） */
  backupTiers?: BackupTier[];
}

export interface AutoBackupStatus {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  nextDueAt: string | null;
  lastJobId: string | null;
}

// 备份页卸载时会立即提交防抖中的修改。重新进入时等这次写入结束，再读取实际值。
let pendingBackupConfigSave = Promise.resolve();

export async function getBackupConfig(): Promise<BackupConfig> {
  await pendingBackupConfigSave;
  return invoke<BackupConfig>("get_backup_config");
}

/**
 * 保存备份配置
 * @param config 备份配置
 */
export function setBackupConfig(config: BackupConfig): Promise<void> {
  const save = pendingBackupConfigSave.then(() => invoke<void>("set_backup_config", { config }));
  // 调用方收到原始错误。后续读取和重试不继承上次失败。
  pendingBackupConfigSave = save.catch(() => undefined);
  return save;
}

export async function getAutoBackupStatus(): Promise<AutoBackupStatus> {
  // Both the desktop host and WebUI expose the scheduler's record via settings.
  // Older installations also accept the five values in their stored tuple order.
  const raw = await invoke<string | null>("get_setting", { key: "backup.auto_backup_status" });
  const status: AutoBackupStatus = {
    lastAttemptAt: null, lastSuccessAt: null, lastError: null, nextDueAt: null, lastJobId: null,
  };
  if (raw === null) return status;
  const data = JSON.parse(raw);
  const fields = Object.keys(status) as (keyof AutoBackupStatus)[];
  if (!data || typeof data !== "object" || (Array.isArray(data) && data.length !== fields.length)) {
    throw new Error("Invalid automatic backup status");
  }
  for (const [index, field] of fields.entries()) {
    const value = Array.isArray(data) ? data[index] : data[field];
    if (value == null) continue;
    if (typeof value !== "string" || (field.endsWith("At") && !Number.isFinite(Date.parse(value)))) {
      throw new Error("Invalid automatic backup status field " + field);
    }
    status[field] = value;
  }
  return status;
}

// ==================== 备份 API ====================

/**
 * 执行备份（异步后台任务）
 *
 * 立即返回任务 ID，备份在后台执行。
 * 进度通过 `backup-job-progress` 事件发送。
 *
 * 增量备份（incremental）创建入口已下线；仅支持完整备份。
 *
 * @param backupType 备份类型，仅支持 `'full'`（默认）
 * @param includeAssets 是否包含资产文件
 * @param assetTypes 要备份的资产类型列表
 */
export async function runBackup(
  backupType?: "full",
  includeAssets?: boolean,
  assetTypes?: string[],
): Promise<BackupJobStartResponse> {
  await checkpointStudyTime('snapshot');
  return invoke<BackupJobStartResponse>("data_governance_run_backup", {
    backupType,
    includeAssets,
    assetTypes,
  });
}

/**
 * 获取备份列表
 * 返回所有可用的备份文件列表
 */
export async function getBackupList(): Promise<BackupInfoResponse[]> {
  return invoke<BackupInfoResponse[]>("data_governance_get_backup_list");
}

/**
 * 删除备份
 * @param backupId 要删除的备份 ID
 */
export async function deleteBackup(backupId: string): Promise<boolean> {
  return invoke<boolean>("data_governance_delete_backup", {
    backupId,
  });
}

/**
 * 验证备份
 * @param backupId 要验证的备份 ID
 */
export async function verifyBackup(
  backupId: string,
): Promise<BackupVerifyResponse> {
  return invoke<BackupVerifyResponse>("data_governance_verify_backup", {
    backupId,
  });
}

/**
 * 自动验证最新备份完整性
 *
 * 找到最新的备份，执行完整性验证（PRAGMA integrity_check + SHA256 校验和），
 * 并将验证结果写入审计日志。
 */
export async function autoVerifyLatestBackup(): Promise<AutoVerifyResponse> {
  return invoke<AutoVerifyResponse>(
    "data_governance_auto_verify_latest_backup",
  );
}

/**
 * 从备份恢复（异步后台任务）
 *
 * 立即返回任务 ID，恢复在后台执行。
 * 进度通过 `backup-job-progress` 事件发送。
 *
 * @param backupId 要恢复的备份 ID
 * @param restoreAssets 是否恢复资产文件（可选：默认根据备份清单自动决定）
 * @param confirmedManagedReviewId 用户明确确认后传入的受管记录核对标识
 */
export async function restoreBackup(
  backupId: string,
  restoreAssets?: boolean,
  cloudConfig?: CloudStorageConfig,
  confirmedManagedReviewId?: string,
): Promise<BackupJobStartResponse> {
  await checkpointStudyTime('snapshot');
  return invoke<BackupJobStartResponse>("data_governance_restore_backup", {
    backupId,
    restoreAssets,
    ...(cloudConfig ? { cloudConfig } : {}),
    ...(confirmedManagedReviewId !== undefined ? { confirmedManagedReviewId } : {}),
  });
}

// ==================== 后台备份任务 API ====================

/**
 * 后台备份任务启动响应
 */
export interface BackupJobStartResponse {
  /** 任务 ID */
  job_id: string;
  /** 任务类型 */
  kind: string;
  /** 初始状态 */
  status: string;
  /** 提示消息 */
  message: string;
}

/**
 * 备份任务摘要
 */
export interface BackupJobSummary {
  job_id: string;
  kind: "export" | "import";
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  phase: string;
  progress: number;
  message?: string;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  result?: BackupJobResultPayload;
  /** 后端标记：失败且具备检查点时可恢复 */
  resumable?: boolean;
  cancellable?: boolean;
}

/**
 * 备份任务结果
 */
export interface BackupJobResultPayload {
  success: boolean;
  output_path?: string;
  resolved_path?: string;
  message?: string;
  error?: string;
  duration_ms?: number;
  stats?: Record<string, unknown>;
  /** Older hosts may omit this. Absence does not confirm an in-place restore. */
  requires_restart?: boolean;
  /** 断点续传：检查点文件路径（可选） */
  checkpoint_path?: string;
  /** 断点续传：可恢复任务 ID（可选） */
  resumable_job_id?: string;
}

/**
 * 备份任务进度事件
 */
export interface BackupJobEvent {
  job_id: string;
  kind: "export" | "import";
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  phase: string;
  progress: number;
  message?: string;
  processed_items: number;
  total_items: number;
  eta_seconds?: number;
  cancellable: boolean;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  result?: BackupJobResultPayload;
}

/** 备份任务进度事件名称 */
export const BACKUP_JOB_PROGRESS_EVENT = "backup-job-progress";

/**
 * 取消备份任务
 * @param jobId 任务 ID
 * @returns 是否成功请求取消
 */
export async function cancelBackup(jobId: string): Promise<boolean> {
  return invoke<boolean>("data_governance_cancel_backup", {
    jobId,
  });
}

/**
 * 获取备份任务状态
 * @param jobId 任务 ID
 */
export async function getBackupJob(
  jobId: string,
): Promise<BackupJobSummary | null> {
  return invoke<BackupJobSummary | null>("data_governance_get_backup_job", {
    jobId,
  });
}

/**
 * 获取所有备份任务列表
 */
export async function listBackupJobs(): Promise<BackupJobSummary[]> {
  return invoke<BackupJobSummary[]>("data_governance_list_backup_jobs");
}

/**
 * 监听备份任务进度事件
 *
 * @param jobId 要监听的任务 ID（可选，不提供则监听所有任务）
 * @param onProgress 进度回调
 * @returns 取消监听函数
 */
export async function listenBackupProgress(
  jobId: string | null,
  onProgress: (event: BackupJobEvent) => void,
): Promise<UnlistenFn> {
  const normalizeBackupJobResultPayload = (
    payload: unknown,
  ): BackupJobResultPayload | undefined => {
    if (!payload || typeof payload !== "object") return undefined;
    const p = payload as Record<string, unknown>;

    const outputPath = p.output_path ?? p.outputPath;
    const resolvedPath = p.resolved_path ?? p.resolvedPath;
    const durationMs = p.duration_ms ?? p.durationMs;
    const requiresRestart = p.requires_restart ?? p.requiresRestart;
    const checkpointPath = p.checkpoint_path ?? p.checkpointPath;
    const resumableJobId = p.resumable_job_id ?? p.resumableJobId;

    return {
      success: p.success === true,
      output_path: typeof outputPath === "string" ? outputPath : undefined,
      resolved_path:
        typeof resolvedPath === "string" ? resolvedPath : undefined,
      message: typeof p.message === "string" ? p.message : undefined,
      error: typeof p.error === "string" ? p.error : undefined,
      duration_ms: typeof durationMs === "number" ? durationMs : undefined,
      stats:
        p.stats && typeof p.stats === "object"
          ? (p.stats as Record<string, unknown>)
          : undefined,
      requires_restart: typeof requiresRestart === 'boolean' ? requiresRestart : undefined,
      checkpoint_path:
        typeof checkpointPath === "string" ? checkpointPath : undefined,
      resumable_job_id:
        typeof resumableJobId === "string" ? resumableJobId : undefined,
    };
  };

  const normalizeBackupJobEventPayload = (
    payload: unknown,
  ): BackupJobEvent | null => {
    if (!payload || typeof payload !== "object") return null;
    const p = payload as Record<string, unknown>;

    const job_id_raw = p.job_id ?? p.jobId;
    const kind = p.kind;
    const status = p.status;
    const phase = p.phase;
    const progress_raw = p.progress;

    const job_id =
      typeof job_id_raw === "string"
        ? job_id_raw
        : job_id_raw != null
          ? String(job_id_raw)
          : "";
    const progress =
      typeof progress_raw === "number" ? progress_raw : Number(progress_raw);

    if (!job_id) return null;
    if (kind !== "export" && kind !== "import") return null;
    if (
      status !== "queued" &&
      status !== "running" &&
      status !== "completed" &&
      status !== "failed" &&
      status !== "cancelled"
    ) {
      return null;
    }
    if (typeof phase !== "string" || !Number.isFinite(progress)) return null;

    const processed_items_raw = p.processed_items ?? p.processedItems;
    const total_items_raw = p.total_items ?? p.totalItems;
    const eta_seconds_raw = p.eta_seconds ?? p.etaSeconds;

    const processed_items =
      typeof processed_items_raw === "number"
        ? processed_items_raw
        : Number(processed_items_raw ?? 0);
    const total_items =
      typeof total_items_raw === "number"
        ? total_items_raw
        : Number(total_items_raw ?? 0);
    const eta_seconds =
      typeof eta_seconds_raw === "number"
        ? eta_seconds_raw
        : eta_seconds_raw != null && eta_seconds_raw !== ""
          ? Number(eta_seconds_raw)
          : undefined;

    const created_at_raw = p.created_at ?? p.createdAt;
    const started_at_raw = p.started_at ?? p.startedAt;
    const finished_at_raw = p.finished_at ?? p.finishedAt;

    const created_at =
      typeof created_at_raw === "string"
        ? created_at_raw
        : created_at_raw != null
          ? String(created_at_raw)
          : "";

    const cancellable_raw = p.cancellable;
    const cancellable =
      typeof cancellable_raw === "boolean"
        ? cancellable_raw
        : !(
            status === "completed" ||
            status === "failed" ||
            status === "cancelled"
          );

    return {
      job_id,
      kind,
      status,
      phase,
      progress,
      message: typeof p.message === "string" ? p.message : undefined,
      processed_items: Number.isFinite(processed_items) ? processed_items : 0,
      total_items: Number.isFinite(total_items) ? total_items : 0,
      eta_seconds: Number.isFinite(Number(eta_seconds))
        ? Number(eta_seconds)
        : undefined,
      cancellable,
      created_at,
      started_at:
        typeof started_at_raw === "string" ? started_at_raw : undefined,
      finished_at:
        typeof finished_at_raw === "string" ? finished_at_raw : undefined,
      result: normalizeBackupJobResultPayload(p.result),
    };
  };

  return listen<unknown>(BACKUP_JOB_PROGRESS_EVENT, (event) => {
    const normalized = normalizeBackupJobEventPayload(
      (event as { payload?: unknown })?.payload,
    );
    if (!normalized) return;

    // 如果指定了 jobId，只处理该任务的事件（兼容 camelCase/snake_case）
    if (jobId && normalized.job_id !== jobId) {
      return;
    }
    onProgress(normalized);
  });
}

/**
 * 判断备份任务是否已完成（终态）
 */
export function isBackupJobTerminal(status: BackupJobEvent["status"]): boolean {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}

// ==================== 任务恢复 API ====================

/**
 * 可恢复任务信息
 */
export interface ResumableJob {
  /** 任务 ID */
  job_id: string;
  /** 任务类型 */
  kind: "export" | "import";
  /** 当前阶段 */
  phase: string;
  /** 进度百分比 (0-100) */
  progress: number;
  /** 创建时间 */
  created_at: string;
  /** 状态消息 */
  message?: string;
  /** 导入 ZIP 携带密封敏感载荷，续传时必须重新提供备份密码 */
  requires_password: boolean;
}

/**
 * 恢复备份任务
 *
 * 恢复一个之前中断的备份任务。
 * 任务将从中断点继续执行。
 *
 * @param jobId 要恢复的任务 ID
 * @param password 加密导入任务的备份密码（密码不会持久化到检查点）
 * @returns 任务启动响应
 */
export async function resumeBackupJob(
  jobId: string,
  password?: string,
): Promise<BackupJobStartResponse> {
  return invoke<BackupJobStartResponse>("data_governance_resume_backup_job", {
    jobId,
    password,
  });
}

/**
 * 获取可恢复任务列表
 *
 * 返回所有可以恢复的任务（中断的、失败的等）。
 *
 * @returns 可恢复任务列表
 */
export async function listResumableJobs(): Promise<ResumableJob[]> {
  const normalizeResumableJobPayload = (
    payload: unknown,
  ): ResumableJob | null => {
    if (!payload || typeof payload !== "object") return null;
    const p = payload as Record<string, unknown>;

    const job_id_raw = p.job_id ?? p.jobId;
    const kind = p.kind;
    const phase = p.phase;
    const progress_raw = p.progress;
    const created_at_raw = p.created_at ?? p.createdAt;
    const requires_password_raw =
      p.requires_password ?? p.requiresPassword;

    const job_id =
      typeof job_id_raw === "string"
        ? job_id_raw
        : job_id_raw != null
          ? String(job_id_raw)
          : "";
    const progress =
      typeof progress_raw === "number" ? progress_raw : Number(progress_raw);
    const created_at =
      typeof created_at_raw === "string"
        ? created_at_raw
        : created_at_raw != null
          ? String(created_at_raw)
          : "";

    if (!job_id) return null;
    if (kind !== "export" && kind !== "import") return null;
    if (typeof phase !== "string" || !Number.isFinite(progress)) return null;

    const message_raw = p.message ?? p.error_message ?? p.errorMessage;
    const message = typeof message_raw === "string" ? message_raw : undefined;

    return {
      job_id,
      kind,
      phase,
      progress,
      created_at,
      message,
      requires_password: requires_password_raw === true,
    };
  };

  const raw = await invoke<unknown>("data_governance_list_resumable_jobs");
  if (!Array.isArray(raw)) return [];

  return raw
    .map(normalizeResumableJobPayload)
    .filter((v): v is ResumableJob => Boolean(v));
}

/**
 * 清理已完成任务的持久化文件
 *
 * 删除已成功完成任务的持久化状态文件，释放存储空间。
 *
 * @returns 清理的文件数量
 */
export async function cleanupPersistedJobs(): Promise<number> {
  return invoke<number>("data_governance_cleanup_persisted_jobs");
}

// ==================== 分层备份 API ====================

/**
 * 执行分层备份（异步后台任务）
 *
 * 立即返回任务 ID，备份在后台执行。
 * 进度通过 `backup-job-progress` 事件发送。
 *
 * @param tiers 要备份的层级列表（可选，默认仅 core）
 *   - 'core': 核心数据（聊天记录、文件系统、错题本）
 *   - 'important': 重要数据（LLM 使用统计等）
 *   - 'rebuildable': 可重建数据（向量索引等）
 *   - 'large_assets': 大型资产（图片、文档、视频）
 * @param includeDatabases 显式包含的数据库（可选）
 * @param excludeDatabases 显式排除的数据库（可选）
 * @param includeAssets 是否包含资产文件（可选，默认 false）
 * @param maxAssetSize 最大资产文件大小（字节）（可选，默认 100MB）
 */
export async function backupTiered(
  tiers?: BackupTier[],
  includeDatabases?: string[],
  excludeDatabases?: string[],
  includeAssets?: boolean,
  maxAssetSize?: number,
  assetTypes?: AssetType[],
): Promise<BackupJobStartResponse> {
  await checkpointStudyTime('snapshot');
  return invoke<BackupJobStartResponse>("data_governance_backup_tiered", {
    tiers,
    includeDatabases,
    excludeDatabases,
    includeAssets,
    maxAssetSize,
    assetTypes,
  });
}

/**
 * 一步完成备份并导出 ZIP（异步后台任务）
 *
 * 默认执行完整备份（数据库 + 资产）并导出 ZIP 到用户指定路径。
 * 若 useTiered=true，则按分层配置执行备份后导出。
 *
 * @param encryptionPassword 可选 E2EE 备份密码。提供后执行加密全保真导出：
 *   敏感数据（本地密钥、审计库等）密封进密码加密载荷，导入时输入同一密码
 *   即可整槽恢复（跨设备换机闭环）。留空则导出未加密便携 ZIP（不能整槽恢复）。
 */
export async function backupAndExportZip(
  outputPath: string,
  compressionLevel?: number,
  addToBackupList?: boolean,
  useTiered?: boolean,
  tiers?: BackupTier[],
  includeAssets?: boolean,
  assetTypes?: AssetType[],
  encryptionPassword?: string,
): Promise<BackupJobStartResponse> {
  await checkpointStudyTime('snapshot');
  return invoke<BackupJobStartResponse>(
    "data_governance_backup_and_export_zip",
    {
      outputPath,
      compressionLevel,
      addToBackupList,
      useTiered,
      tiers,
      includeAssets,
      assetTypes,
      encryptionPassword,
    },
  );
}

// ==================== ZIP 导出 API ====================

/**
 * 将备份导出为 ZIP 文件（异步后台任务）
 *
 * 立即返回任务 ID，导出在后台执行。
 * 进度通过 `backup-job-progress` 事件发送。
 *
 * @param backupId 要导出的备份 ID
 * @param outputPath 输出 ZIP 文件路径（可选，默认自动生成）
 * @param compressionLevel 压缩级别 0-9（可选，默认 6）
 *   - 0: 不压缩（存储模式）
 *   - 1-3: 快速压缩
 *   - 4-6: 平衡（推荐）
 *   - 7-9: 最大压缩
 * @param includeChecksums 是否包含校验和文件（可选，默认 true）
 * @param encryptionPassword 可选 E2EE 备份密码（加密全保真导出，见 backupAndExportZip）
 * @param useStoredCloudEncryptionPassword 未显式传密码时，是否从安全存储读取已存云端 E2EE 密码。
 *   显式非空密码优先；开关打开却读不到密码时后端拒绝导出，不会默默打成便携包。
 *   不要把安全存储密码读回前端。
 */
export async function exportZip(
  backupId: string,
  outputPath?: string,
  compressionLevel?: number,
  includeChecksums?: boolean,
  encryptionPassword?: string,
  useStoredCloudEncryptionPassword?: boolean,
  transfer?: { forCloudUpload: true; expectedCloudGeneration?: number },
): Promise<BackupJobStartResponse> {
  return invoke<BackupJobStartResponse>("data_governance_export_zip", {
    backupId,
    outputPath,
    compressionLevel,
    includeChecksums,
    encryptionPassword,
    useStoredCloudEncryptionPassword,
    ...(transfer?.forCloudUpload ? { forCloudUpload: true } : {}),
    ...(transfer?.expectedCloudGeneration === undefined ? {} : { expectedCloudGeneration: transfer.expectedCloudGeneration }),
  });
}

/**
 * 从 ZIP 文件导入备份（异步后台任务）
 *
 * 立即返回任务 ID，导入在后台执行。
 * 进度通过 `backup-job-progress` 事件发送。
 *
 * @param zipPath ZIP 文件路径
 * @param backupId 解压后的备份 ID（可选，默认从时间戳生成）
 * @param password 可选 E2EE 备份密码：导入加密全保真包时必须提供与导出时
 *   相同的密码，才能解封为可整槽恢复的完整快照
 * @param useStoredCloudEncryptionPassword 未显式传密码时，是否从安全存储读取已存云端 E2EE 密码。
 *   只对带密封载荷的加密全保真 ZIP 生效；便携包忽略 stored，避免旧云端包导入失败。
 *   不要把安全存储密码读回前端。
 */
export async function importZip(
  zipPath: string,
  backupId?: string,
  password?: string,
  useStoredCloudEncryptionPassword?: boolean,
): Promise<BackupJobStartResponse> {
  return invoke<BackupJobStartResponse>("data_governance_import_zip", {
    zipPath,
    backupId,
    password,
    useStoredCloudEncryptionPassword,
  });
}

// ==================== 同步 API ====================

/**
 * 获取同步状态
 * 返回当前设备的同步状态信息
 */
export async function getSyncStatus(): Promise<SyncStatusResponse> {
  return invoke<SyncStatusResponse>("data_governance_get_sync_status");
}

/** 只读核对当前云端的完整历史。执行补传必须再次核对本次预览。 */
export async function previewMissingRecords(cloudConfig: CloudStorageConfig): Promise<MissingRecordsPreview> {
  return invoke<MissingRecordsPreview>("data_governance_preview_missing_records", { cloudConfig });
}

/**
 * 检测同步冲突
 * @param cloudManifestJson 云端同步清单的 JSON 字符串（可选）
 */
export async function detectConflicts(
  cloudManifestJson?: string,
  cloudConfig?: CloudStorageConfig,
): Promise<ConflictDetectionResponse> {
  return invoke<ConflictDetectionResponse>("data_governance_detect_conflicts", {
    cloudManifestJson,
    cloudConfig,
  });
}

/**
 * 解决同步冲突
 * @param strategy 合并策略
 * @param cloudManifestJson 云端同步清单的 JSON 字符串
 */
export async function resolveConflicts(
  strategy: MergeStrategy,
  cloudManifestJson: string,
): Promise<SyncResultResponse> {
  return invoke<SyncResultResponse>("data_governance_resolve_conflicts", {
    strategy,
    cloudManifestJson,
  });
}

/**
 * 执行云存储同步
 * @param direction 同步方向：upload（上传）、download（下载）、bidirectional（双向）
 * @param cloudConfig 云存储配置
 * @param strategy 合并策略
 */
export async function runSync(
  direction: SyncRequestDirection,
  cloudConfig?: CloudStorageConfig,
  strategy?: MergeStrategy,
): Promise<SyncExecutionResponse> {
  return invoke<SyncExecutionResponse>("data_governance_run_sync", {
    direction,
    cloudConfig,
    strategy,
  });
}

/**
 * 导出同步数据到本地文件
 * @param outputPath 输出文件路径（可选，默认自动生成）
 */
export async function exportSyncData(
  outputPath?: string,
): Promise<SyncExportResponse> {
  return invoke<SyncExportResponse>("data_governance_export_sync_data", {
    outputPath,
  });
}

/**
 * 从本地文件导入同步数据
 * @param inputPath 输入文件路径
 * @param strategy 合并策略
 */
export async function importSyncData(
  inputPath: string,
  strategy?: MergeStrategy,
): Promise<SyncImportResponse> {
  const result = await invoke<SyncImportResponse>("data_governance_import_sync_data", { inputPath, strategy });
  if (result.imported_changes > 0) notifyLearningSync();
  return result;
}

// ==================== 带进度回调的同步 API ====================

/**
 * 监听同步进度事件
 *
 * @param options 监听器选项
 * @returns 取消监听函数
 *
 * @example
 * ```typescript
 * const unlisten = await listenSyncProgress({
 *   onProgress: (progress) => {
 *     console.log(`Phase: ${progress.phase}, Progress: ${progress.percent}%`);
 *   },
 *   onComplete: () => console.log('同步完成'),
 *   onError: (error) => console.error('同步失败:', error),
 * });
 *
 * // 开始同步
 * await runSyncWithProgress('bidirectional', cloudConfig);
 *
 * // 完成后取消监听
 * unlisten();
 * ```
 */
export async function listenSyncProgress(
  options: SyncProgressListenerOptions,
): Promise<UnlistenFn> {
  let prevPhase: SyncPhase | null = null;

  return listen<SyncProgress>(SYNC_PROGRESS_EVENT, (event) => {
    const progress = event.payload;

    // 阶段变化回调
    if (options.onPhaseChange && progress.phase !== prevPhase) {
      options.onPhaseChange(progress.phase, prevPhase);
      prevPhase = progress.phase;
    }

    // 进度回调
    if (options.onProgress) {
      options.onProgress(progress);
    }

    // 完成回调
    if (progress.phase === "completed" && options.onComplete) {
      options.onComplete();
    }

    // 失败回调
    if (progress.phase === "failed" && options.onError && progress.error) {
      options.onError(progress.error);
    }
  });
}

/**
 * 执行带进度回调的云存储同步
 *
 * 与 `runSync` 类似，但会通过事件通道发送进度更新。
 * 建议先调用 `listenSyncProgress` 设置监听器。
 *
 * @param direction 同步方向：upload（上传）、download（下载）、bidirectional（双向）
 * @param cloudConfig 云存储配置
 * @param strategy 合并策略
 *
 * @example
 * ```typescript
 * // 设置进度监听
 * const unlisten = await listenSyncProgress({
 *   onProgress: (progress) => {
 *     setProgressPercent(progress.percent);
 *     setPhase(progress.phase);
 *   },
 *   onComplete: () => toast.success('同步完成'),
 *   onError: (error) => toast.error(`同步失败: ${error}`),
 * });
 *
 * try {
 *   const result = await runSyncWithProgress('bidirectional', cloudConfig, 'keep_latest');
 *   console.log('同步结果:', result);
 * } finally {
 *   unlisten();
 * }
 * ```
 */
export async function runSyncWithProgress(
  direction: SyncProgressDirection,
  cloudConfig?: CloudStorageConfig,
  strategy?: MergeStrategy,
  previewId?: string,
  submit: (command: (confirmedStrategy?: MergeStrategy) => Promise<SyncExecutionResponse>) => Promise<SyncExecutionResponse> = command => command(),
): Promise<SyncExecutionResponse> {
  const command = (confirmedStrategy = strategy) => invoke<SyncExecutionResponse>(
    "data_governance_run_sync_with_progress",
    {
      direction,
      cloudConfig,
      strategy: confirmedStrategy,
      ...(previewId ? { previewId } : {}),
    },
  );
  return submit(command);
}

/**
 * 取消正在进行的数据治理同步
 *
 * 协作式取消：限流等待/退避重试立即中断，文件传输在当前文件结束后
 * 于下一检查点停止。无进行中同步时返回 false（no-op）。
 *
 * @returns 是否成功发出了取消请求
 */
export async function cancelSync(): Promise<boolean> {
  return invoke<boolean>("data_governance_cancel_sync");
}

/**
 * 执行同步并自动管理进度监听
 *
 * 这是一个便捷函数，自动设置和清理进度监听器。
 *
 * @param direction 同步方向
 * @param cloudConfig 云存储配置
 * @param options 进度监听选项
 * @param strategy 合并策略
 *
 * @example
 * ```typescript
 * const result = await runSyncWithProgressTracking(
 *   'bidirectional',
 *   cloudConfig,
 *   {
 *     onProgress: (progress) => updateUI(progress),
 *     onPhaseChange: (phase) => console.log('阶段:', phase),
 *   },
 *   'keep_latest'
 * );
 * ```
 */
export async function runSyncWithProgressTracking(
  direction: SyncRequestDirection,
  cloudConfig: CloudStorageConfig | undefined,
  options: SyncProgressListenerOptions,
  strategy?: MergeStrategy,
): Promise<SyncExecutionResponse> {
  // 设置监听器
  const unlisten = await listenSyncProgress(options);

  try {
    // 执行同步
    return await runSyncWithProgress(direction, cloudConfig, strategy);
  } finally {
    // 清理监听器
    unlisten();
  }
}

/**
 * 创建同步进度 Hook 状态管理器
 *
 * 返回一个对象，包含当前进度状态和控制函数。
 * 适用于 React 等框架集成。
 *
 * @example
 * ```typescript
 * // 在 React 组件中使用
 * const [syncState, setSyncState] = useState(createSyncProgressState());
 *
 * const handleSync = async () => {
 *   await runSyncWithProgressTracking('bidirectional', config, {
 *     onProgress: (progress) => setSyncState(prev => ({
 *       ...prev,
 *       progress,
 *       isRunning: !isSyncPhaseTerminal(progress.phase),
 *     })),
 *     onComplete: () => setSyncState(prev => ({ ...prev, isRunning: false })),
 *     onError: (error) => setSyncState(prev => ({ ...prev, isRunning: false, error })),
 *   });
 * };
 * ```
 */
export function createSyncProgressState() {
  return {
    /** 当前进度 */
    progress: null as SyncProgress | null,
    /** 是否正在同步 */
    isRunning: false,
    /** 错误信息 */
    error: null as string | null,
  };
}

// ==================== 资产管理 API ====================

/**
 * 扫描资产目录
 * @param assetTypes 要扫描的资产类型列表（可选，为空则扫描全部）
 */
export async function scanAssets(
  assetTypes?: string[],
): Promise<AssetScanResponse> {
  return invoke<AssetScanResponse>("data_governance_scan_assets", {
    assetTypes,
  });
}

/**
 * 获取支持的资产类型
 * 返回系统支持的所有资产类型及其信息
 */
export async function getAssetTypes(): Promise<AssetTypeInfo[]> {
  return invoke<AssetTypeInfo[]>("data_governance_get_asset_types");
}

/**
 * 包含资产的恢复响应
 */
export interface RestoreWithAssetsResponse {
  success: boolean;
  backup_id: string;
  duration_ms: number;
  databases_restored: string[];
  pre_restore_backup_path?: string;
  error_message?: string;
  assets_restored?: number;
}

/**
 * 从备份恢复（含资产）
 * @param backupId 要恢复的备份 ID
 * @param restoreAssets 是否恢复资产文件
 */
export async function restoreWithAssets(
  backupId: string,
  restoreAssets?: boolean,
): Promise<RestoreWithAssetsResponse> {
  await checkpointStudyTime('snapshot');
  return invoke<RestoreWithAssetsResponse>(
    "data_governance_restore_with_assets",
    {
      backupId,
      restoreAssets,
    },
  );
}

/**
 * 验证备份完整性（含资产）
 * @param backupId 要验证的备份 ID
 */
export async function verifyBackupWithAssets(
  backupId: string,
): Promise<BackupVerifyWithAssetsResponse> {
  return invoke<BackupVerifyWithAssetsResponse>(
    "data_governance_verify_backup_with_assets",
    {
      backupId,
    },
  );
}

// ==================== Chat V2 迁移 API ====================

/**
 * Chat V2 迁移检查结果
 */
export interface ChatMigrationCheckResult {
  needsMigration: boolean;
  pendingMessages: number;
  pendingSessions: number;
  migratedMessages: number;
  canRollback: boolean;
  lastMigrationAt: number | null;
}

/**
 * Chat V2 迁移报告
 */
export interface ChatMigrationReport {
  status:
    | "not_started"
    | "in_progress"
    | "completed"
    | "rolled_back"
    | "failed";
  sessionsCreated: number;
  messagesMigrated: number;
  blocksCreated: number;
  attachmentsCreated: number;
  messagesSkipped: number;
  errors: string[];
  startedAt: number;
  endedAt: number;
  durationMs: number;
}

/**
 * 检查 Chat V2 迁移状态
 * 返回是否需要迁移以及当前迁移进度
 */
export async function checkChatMigrationStatus(): Promise<ChatMigrationCheckResult> {
  return invoke<ChatMigrationCheckResult>("chat_v2_check_migration_status");
}

/**
 * 执行旧版聊天数据迁移到 Chat V2
 * 返回迁移报告
 */
export async function migrateLegacyChat(): Promise<ChatMigrationReport> {
  return invoke<ChatMigrationReport>("chat_v2_migrate_legacy_chat");
}

/**
 * 回滚 Chat V2 迁移
 * 返回回滚报告
 */
export async function rollbackChatMigration(): Promise<ChatMigrationReport> {
  return invoke<ChatMigrationReport>("chat_v2_rollback_migration");
}

// ==================== 媒体缓存 API ====================

/**
 * 媒体缓存统计信息
 */
export interface MediaCacheStats {
  pdfPreviewCount: number;
  pdfPreviewSize: number;
  compressedImageCount: number;
  compressedImageSize: number;
  ocrTextCount: number;
  vectorIndexCount: number;
  vectorIndexSize: number;
  totalSize: number;
}

/**
 * 清理媒体缓存选项
 */
export interface ClearMediaCacheOptions {
  clearPdfPreview: boolean;
  clearCompressedImages: boolean;
  clearOcrText: boolean;
  clearVectorIndex: boolean;
}

/**
 * 清理媒体缓存结果
 */
export interface ClearMediaCacheResult {
  pdfPreviewCleared: number;
  compressedImagesCleared: number;
  ocrTextCleared: number;
  vectorIndexCleared: number;
  totalBytesFreed: number;
  filesReset: number;
}

/**
 * 获取媒体缓存统计信息
 * 返回 PDF 预览、压缩图片、OCR 文本、向量索引等缓存的统计数据
 */
export async function getMediaCacheStats(): Promise<MediaCacheStats> {
  return invoke<MediaCacheStats>("vfs_get_media_cache_stats");
}

/**
 * 清理媒体缓存
 * @param options 指定要清理的缓存类型（可选，默认全部清理）
 */
export async function clearMediaCache(
  options?: ClearMediaCacheOptions,
): Promise<ClearMediaCacheResult> {
  return invoke<ClearMediaCacheResult>("vfs_clear_media_cache", {
    params: options,
  });
}

// ==================== 磁盘空间检查 API ====================

/**
 * 磁盘空间检查响应
 */
export interface DiskSpaceCheckResponse {
  /** 是否有足够空间 */
  has_enough_space: boolean;
  /** 可用空间（字节） */
  available_bytes: number;
  /** 需要空间（字节，含安全余量） */
  required_bytes: number;
  /** 备份大小（字节） */
  backup_size: number;
  /** 已核实的受管记录数。无法确定时省略。 */
  managed_record_count?: number;
  /** 需要用户另行确认时返回的核对标识。 */
  managed_review_id?: string;
}

function isTauriCommandNotFound(error: unknown): boolean {
  if (error && typeof error === "object") {
    const code = "code" in error ? String((error as { code?: unknown }).code) : "";
    if (code === "COMMAND_NOT_FOUND" || code === "TAURI_COMMAND_NOT_FOUND") {
      return true;
    }
  }

  const message = (error instanceof Error ? error.message : String(error)).trim();
  return /^(?:command not found|unknown command)(?::|\s+-|$)/i.test(message);
}

export interface SlotMigrationTestResponse {
  success: boolean;
  report: string;
}

/**
 * 检查恢复备份所需的磁盘空间
 *
 * 在恢复操作前调用，检查目标磁盘是否有足够空间。
 * 后端会计算备份大小 + 预恢复备份空间 + 20% 安全余量。
 *
 * @param backupId 要恢复的备份 ID
 * @returns 磁盘空间检查结果
 */
export async function checkDiskSpaceForRestore(
  backupId: string,
): Promise<DiskSpaceCheckResponse> {
  try {
    return await invoke<DiskSpaceCheckResponse>(
      "data_governance_check_disk_space_for_restore",
      {
        backupId,
      },
    );
  } catch (error) {
    // 仅兼容确实缺少命令的旧后端。权限、I/O、清单损坏等检查错误必须
    // fail-close，不能伪装成“空间足够”继续执行破坏性恢复。
    if (isTauriCommandNotFound(error)) {
      return {
        has_enough_space: true,
        available_bytes: 0,
        required_bytes: 0,
        backup_size: 0,
      };
    }
    throw error;
  }
}

// ==================== 迁移诊断 API ====================

/**
 * 获取迁移诊断报告
 * 收集所有数据库状态、错误信息、迁移历史、磁盘空间等，返回格式化文本
 */
export async function getMigrationDiagnosticReport(): Promise<string> {
  return invoke<string>("data_governance_get_migration_diagnostic_report");
}

/**
 * 手动触发 Slot C 空库迁移测试
 */
export async function runSlotCEmptyDbTest(): Promise<SlotMigrationTestResponse> {
  return invoke<SlotMigrationTestResponse>(
    "data_governance_run_slot_c_empty_db_test",
  );
}

/**
 * 手动触发 Slot D 克隆库迁移测试
 */
export async function runSlotDCloneDbTest(): Promise<SlotMigrationTestResponse> {
  return invoke<SlotMigrationTestResponse>(
    "data_governance_run_slot_d_clone_db_test",
  );
}

// ==================== 记录级冲突 API ====================

/**
 * 一条记录级冲突（__sync_conflicts 表行）
 */
export interface RecordConflictRow {
  id: number;
  database_name: string;
  table_name: string;
  record_id: string;
  side: "local" | "cloud";
  data_json: string;
  winning_device_id?: string | null;
  losing_device_id?: string | null;
  detected_at: string;
  resolved_at?: string | null;
  resolution?: string | null;
}

/**
 * 列出所有数据库未解决的记录级冲突
 */
export async function listRecordConflicts(
  limit?: number,
  offset?: number,
): Promise<RecordConflictRow[]> {
  return invoke<RecordConflictRow[]>("data_governance_list_record_conflicts", {
    limit,
    offset,
  });
}

/**
 * 单个数据库的未解决冲突计数
 * - groups: 按 (table_name, record_id) 去重的记录组数（与冲突面板分组口径一致）
 * - rows: __sync_conflicts 中未解决的原始行数（一次冲突通常 local + cloud 两行）
 */
export interface RecordConflictCountEntry {
  groups: number;
  rows: number;
}

/**
 * 未解决冲突计数汇总（跨所有数据库）
 */
export interface RecordConflictCounts {
  per_database: Record<string, RecordConflictCountEntry>;
  total_groups: number;
  total_rows: number;
}

/**
 * 按数据库统计未解决冲突数（用于 UI 徽章；同时提供 groups 与 rows 两种口径）
 */
export async function countRecordConflicts(): Promise<RecordConflictCounts> {
  return invoke<RecordConflictCounts>(
    "data_governance_count_record_conflicts",
  );
}

/**
 * 解决一条记录级冲突
 * @param databaseName 数据库标识
 * @param tableName 业务表名
 * @param recordId 记录主键
 * @param resolution "keep_local" | "keep_cloud" | "keep_both" | "merged"
 * @param expectedConflictIds 用户实际看到的冲突 generation，后台变化时后端拒绝旧决策
 * @param mergedDataJson 当 resolution = "merged" 时提供的合并后行 JSON
 * @param conflictCopyLabel 当 resolution = "keep_both" 时可选的本地化冲突副本标签
 */
export async function resolveRecordConflict(
  databaseName: string,
  tableName: string,
  recordId: string,
  resolution: "keep_local" | "keep_cloud" | "keep_both" | "merged",
  expectedConflictIds: number[],
  mergedDataJson?: string,
  conflictCopyLabel?: string,
): Promise<void> {
  if (expectedConflictIds.length === 0) {
    throw new Error('expectedConflictIds must not be empty');
  }
  return invoke<void>("data_governance_resolve_record_conflict", {
    databaseName,
    tableName,
    recordId,
    resolution,
    mergedDataJson,
    expectedConflictIds,
    ...(conflictCopyLabel !== undefined ? { conflictCopyLabel } : {}),
  });
}

/**
 * 清理已解决的冲突记录（保留 olderThanDays 天以上的）
 */
export async function purgeResolvedConflicts(
  olderThanDays?: number,
): Promise<number> {
  return invoke<number>("data_governance_purge_resolved_conflicts", {
    olderThanDays,
  });
}

// ==================== [R11-history] 记录级时点恢复 ====================

/**
 * 自动快照批次（冲突批量解决 / 库级策略覆盖执行前系统自动创建，仅存本地）
 */
export interface SyncSnapshotBatchRow {
  database_name: string;
  batch_id: string;
  /** policy_override | conflict_resolve | rollback_undo | restored_source */
  reason: string;
  created_at: string;
  record_count: number;
  rolled_back_at?: string | null;
}

/**
 * 列出所有数据库最近的记录快照批次（新的在前，只读）
 */
export async function listSyncSnapshotBatches(
  limit?: number,
): Promise<SyncSnapshotBatchRow[]> {
  return invoke<SyncSnapshotBatchRow[]>(
    "data_governance_list_sync_snapshot_batches",
    { limit },
  );
}

/** Read-only contents from the source installation. Never replay them in this profile. */
export async function listRestoredSyncRecords(
  databaseName: string, batchId: string, offset: number, limit: number,
): Promise<RestoredSyncRecord[]> {
  return invoke<RestoredSyncRecord[]>("data_governance_list_restored_sync_records", {
    databaseName, batchId, offset, limit,
  });
}

/**
 * 单批回退的结果
 */
export interface RollbackSnapshotResponse {
  batch_id: string;
  restored: number;
  deleted: number;
  skipped: number;
  /** 回退前自动创建的撤销点批次 id（回退本身可再撤销） */
  undo_batch_id: string;
}

/**
 * 按批次回退一组记录快照。回退结果会进入待上传变更并刷新时间戳，
 * 后续同步不会把旧值再覆盖回来；回退前自动创建撤销点批次。
 */
export async function rollbackSyncSnapshotBatch(
  databaseName: string,
  batchId: string,
): Promise<RollbackSnapshotResponse> {
  const result = await invoke<RollbackSnapshotResponse>(
    "data_governance_rollback_sync_snapshot_batch",
    { databaseName, batchId },
  );
  if (result.restored > 0 || result.deleted > 0) notifyLearningSync(databaseName);
  return result;
}

// ==================== 同步检疫 API ====================

export interface SyncQuarantineRow {
  id: number | string;
  database_name: string;
  source_device_id: string;
  source_seq: number;
  table_name: string;
  record_id: string;
  operation: string;
  payload_json?: string | null;
  error: string;
  attempts: number;
  first_seen: string;
  last_attempt: string;
}

export async function listQuarantine(
  limit?: number,
  offset?: number,
): Promise<SyncQuarantineRow[]> {
  return invoke<SyncQuarantineRow[]>("data_governance_list_quarantine", {
    limit,
    offset,
  });
}

export async function retryQuarantine(
  databaseName: string,
  quarantineId: number | string,
): Promise<boolean> {
  const applied = await invoke<boolean>("data_governance_retry_quarantine", { databaseName, quarantineId });
  if (applied) notifyLearningSync(databaseName);
  return applied;
}

export async function discardQuarantine(
  databaseName: string,
  quarantineId: number | string,
): Promise<boolean> {
  return invoke<boolean>("data_governance_discard_quarantine", {
    databaseName,
    quarantineId,
  });
}

export interface BatchQuarantineResult {
  success: number;
  failed: number;
  errors: string[];
}

export async function retryAllQuarantine(): Promise<BatchQuarantineResult> {
  const result = await invoke<BatchQuarantineResult>("data_governance_retry_all_quarantine");
  if (result.success > 0) notifyLearningSync();
  return result;
}

export async function discardAllQuarantine(): Promise<BatchQuarantineResult> {
  return invoke<BatchQuarantineResult>("data_governance_discard_all_quarantine");
}

// ==================== Tombstone（删除传播）API ====================

import type { CloudStorageConfig as CloudCfg } from "../types/dataGovernance";

/**
 * 标记一个 blob 已被本地删除（用于跨设备删除传播）
 * 通常由 VFS 自动入队，无需前端直接调用；仅开发者工具需要。
 */
export async function markBlobDeleted(
  hash: string,
  cloudConfig: CloudCfg,
  relativePath?: string,
  size?: number,
): Promise<void> {
  return invoke<void>("data_governance_mark_blob_deleted", {
    hash,
    relativePath,
    size,
    cloudConfig,
  });
}

/**
 * 标记一个资产文件已被本地删除
 */
export async function markAssetDeleted(
  key: string,
  cloudConfig: CloudCfg,
  size?: number,
): Promise<void> {
  return invoke<void>("data_governance_mark_asset_deleted", {
    key,
    size,
    cloudConfig,
  });
}

// ==================== 同步断层检测 API ====================

export interface PruneGapResponse {
  has_gap: boolean;
  since_version: number;
  min_available_version: number | null;
  remote_format_version: number;
  uses_device_cursors: boolean;
  instance_id: string | null;
  gap_details: string | null;
}

/**
 * 按远端实例和设备消费序号检测真实变更缺口。
 * since_version 仅供诊断；has_gap 时优先展示 gap_details，不得跳过缺失分片。
 */
export async function detectPruneGap(
  cloudConfig: CloudCfg,
): Promise<PruneGapResponse> {
  return invoke<PruneGapResponse>("data_governance_detect_prune_gap", {
    cloudConfig,
  });
}

// ==================== 清空数据 API ====================

/**
 * 清空所有应用数据
 *
 * 写入清理标记并触发应用重启，下次启动时自动清除 active_app_data_dir 下所有数据。
 * 调用前必须经过二次确认。
 */
export async function purgeAllData(): Promise<string> {
  return invoke<string>("data_governance_purge_all_data");
}

export const DataGovernanceApi = {
  // Schema 相关
  getSchemaRegistry,
  getMigrationStatus,
  getDatabaseStatus,
  runHealthCheck,

  // 审计日志
  getAuditLogs,
  cleanupAuditLogs,

  // 备份配置
  getBackupConfig,
  setBackupConfig,
  getAutoBackupStatus,

  // 备份管理
  runBackup,
  getBackupList,
  deleteBackup,
  verifyBackup,
  autoVerifyLatestBackup,
  restoreBackup,

  // 后台备份任务
  cancelBackup,
  getBackupJob,
  listBackupJobs,
  listenBackupProgress,
  isBackupJobTerminal,

  // 任务恢复
  resumeBackupJob,
  listResumableJobs,
  cleanupPersistedJobs,

  // 分层备份
  backupTiered,
  backupAndExportZip,

  // ZIP 导出/导入
  exportZip,
  importZip,

  // 资产管理
  scanAssets,
  getAssetTypes,
  restoreWithAssets,
  verifyBackupWithAssets,

  // 磁盘空间检查
  checkDiskSpaceForRestore,

  // 迁移诊断
  getMigrationDiagnosticReport,
  runSlotCEmptyDbTest,
  runSlotDCloneDbTest,

  // 维护模式
  getMaintenanceStatus,

  // Chat V2 迁移
  checkChatMigrationStatus,
  migrateLegacyChat,
  rollbackChatMigration,

  // 媒体缓存
  getMediaCacheStats,
  clearMediaCache,

  // 同步管理
  getSyncStatus,
  detectConflicts,
  resolveConflicts,
  runSync,
  previewMissingRecords,
  exportSyncData,
  importSyncData,

  // 带进度的同步
  listenSyncProgress,
  runSyncWithProgress,
  runSyncWithProgressTracking,
  createSyncProgressState,

  // 记录级冲突（__sync_conflicts）
  listRecordConflicts,
  countRecordConflicts,
  resolveRecordConflict,
  purgeResolvedConflicts,

  // [R11-history] 记录级时点恢复（自动快照 / 单批回退）
  listSyncSnapshotBatches,
  listRestoredSyncRecords,
  rollbackSyncSnapshotBatch,
  listQuarantine,
  retryQuarantine,
  discardQuarantine,
  retryAllQuarantine,
  discardAllQuarantine,

  // Tombstone 删除传播
  markBlobDeleted,
  markAssetDeleted,

  // Prune 断层检测
  detectPruneGap,

  // 清空数据
  purgeAllData,
};

export default DataGovernanceApi;
