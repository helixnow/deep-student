import { invoke } from '@tauri-apps/api/core';
import * as cloudApi from '@/utils/cloudStorageApi';
import { CLOUD_ENCRYPTION_PASSWORD_MIN_CHARS } from '../data-governance/localizeCloudError';

export function isExplicitCloudEncryptionPasswordTooShort(password: string): boolean {
  const trimmed = password.trim();
  return trimmed.length > 0 && [...trimmed].length < CLOUD_ENCRYPTION_PASSWORD_MIN_CHARS;
}

/** 巡检问题类别（与后端 `cloud_storage::repo_check::RepoCheckProblemKind` 对齐） */
export type RepoCheckProblemKind =
  | 'missingObject'
  | 'checksumMismatch'
  | 'undecodableDsbkHeader'
  | 'plaintextInEncryptedRepo'
  | 'encryptedWithoutMarker'
  | 'orphanObject'
  | 'unlistedBackup'
  | 'tempLeftover'
  | 'corruptManifest'
  | 'conflictingManifestEntry'
  | 'corruptEncryptionMarker'
  | 'objectReadFailed';

export interface RepoCheckProblem {
  kind: RepoCheckProblemKind;
  objectKey?: string;
  versionId?: string;
  detail: string;
}

export type RecoverableBackup = RepoCheckProblem & {
  kind: 'orphanObject' | 'unlistedBackup';
  versionId: string;
  objectKey: string;
};

export function isRecoverableBackup(problem: RepoCheckProblem): problem is RecoverableBackup {
  return (problem.kind === 'orphanObject' || problem.kind === 'unlistedBackup')
    && !!problem.versionId && !!problem.objectKey;
}

/** 巡检报告（与后端 `RepoCheckReport` 对齐） */
export interface RepoCheckReport {
  status: 'ok' | 'problemsFound' | 'incomplete';
  listingTruncated: boolean;
  encryptionMarkerPresent: boolean;
  versionsReferenced: number;
  objectsChecked: number;
  bytesVerified: number;
  orphanObjects: number;
  problems: RepoCheckProblem[];
  problemsTruncated: boolean;
  checkedAt: string;
}

/** 表示某个版本已坏（无法完整恢复）的问题类别 */
export const BAD_OBJECT_KINDS: ReadonlySet<RepoCheckProblemKind> = new Set([
  'missingObject',
  'checksumMismatch',
  'undecodableDsbkHeader',
  'plaintextInEncryptedRepo',
]);

/** manifest / 加密标记层面的问题类别 */
export const MANIFEST_KINDS: ReadonlySet<RepoCheckProblemKind> = new Set([
  'corruptManifest',
  'conflictingManifestEntry',
  'corruptEncryptionMarker',
  'encryptedWithoutMarker',
]);

/** 云端仓库巡检操作（restic `check` 档，只读不修） */
export async function runCloudRepoCheck(config: cloudApi.CloudStorageConfig): Promise<RepoCheckReport> {
  return invoke<RepoCheckReport>('data_governance_repo_check', {
    cloudConfig: cloudApi.toRuntimeCloudStorageConfig(config),
  });
}

/** 云端同步操作的细粒度进度状态 */
export interface SyncOpProgress {
  operation: 'upload' | 'download' | 'delete';
  versionId?: string;
  stageIndex: number; // 1-based
  stageTotal: number;
  stageLabel: string; // 当前阶段描述
  bytesDone: number;
  bytesTotal: number;
  isTransferring: boolean; // 是否处于文件传输阶段（有字节进度）
  error: string | null; // 阶段失败时的错误文本
  retryable?: boolean;
}

export const CONFIG_STORAGE_KEY = cloudApi.CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY;
export const FTP_RISK_WARNING_KEY = 'cloud_storage_ftp_risk_warning_v1';
export const FTP_STORAGE_EXPERIMENTAL_ENABLED =
  import.meta.env.VITE_ENABLE_EXPERIMENTAL_FTP_STORAGE !== 'false';

export interface CloudStorageSectionProps {
  /** 在 Dialog 中显示时优化布局 */
  isDialog?: boolean;
  /** 配置保存/清除后的回调（用于外层刷新摘要状态） */
  onConfigChanged?: () => void;
  /** 外层已获取的最近一次记录级/文件级增量云同步时间（避免与整包备份时间产生矛盾展示） */
  latestIncrementalSyncAt?: string | null;
}

export function hasRootPathTraversal(rootPath: string): boolean {
  return rootPath
    .split(/[\\/]+/)
    .some((segment) => segment.trim() === '..');
}

export function hasEmbeddedUrlCredentials(endpointValue: string): boolean {
  const trimmed = endpointValue.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}
