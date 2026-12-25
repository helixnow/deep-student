/**
 * 备份管理标签页组件
 *
 * 从 DataGovernanceDashboard.tsx 拆分提取
 * 提供一键导出备份、ZIP 导入/导出、备份列表管理
 */

import { readShellPlatform } from '@/ui-kernel/services/shell-platform';
import { cn } from '@/utils/cn';
import { isWebUiShell } from '@/utils/platform';
import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwise,
  Shield,
  CircleNotch,
  Play,
  Trash,
  XCircle,
  Warning,
  Archive,
  Upload,
  Image,
  FileText,
  File,
  Folder,
  FileAudio,
  FileVideo,
  CheckCircle,
  ArrowCounterClockwise,
  FileArrowDown,
} from '@phosphor-icons/react';

import { DsButton } from '@/components/ui/DsButton';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { Badge } from '@/components/ui/shad/Badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/shad/Table';
import { AppSelect } from '@/components/ui/app-menu';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { DsAlertDialog, DsDialog, DsDialogHeader, DsDialogTitle, DsDialogDescription, DsDialogBody, DsDialogFooter } from '@/components/ui/DsDialog';
import { Checkbox } from '@/components/ui/shad/Checkbox';
import { Label } from '@/components/ui/shad/Label';
import { Switch } from '@/components/ui/shad/Switch';
import { settingsQuietTableRowClassName } from '../SettingsCommon';
import { GroupTitle } from '../settingsTabPrimitives';
import { MobileIsolatedFiles } from './MobileIsolatedFiles';
import { localizeCloudStorageError, notifyErrorDeduped } from './localizeCloudError';
import {
  BackupImportDialog,
  RestoreSyncGuardNotice,
  buildSnapshotAriaLabelMap,
  canConfirmRestoreWithGuard,
  extractSnapshotName,
  formatSnapshotDisplayName,
  isPreRestoreSafetySnapshot,
  isRestorableBackup,
  sameBackup,
  type BackupVerificationStatus,
  type BackupImportOutcome,
  type RestoreSyncGuardState,
} from './BackupImportDialog';
import type {
  BackupInfoResponse,
  BackupVerifyResponse,
  BackupTier,
  AssetType,
  AutoVerifyResponse,
} from '@/types/dataGovernance';
import {
  formatBytes,
  formatTimestamp,
  formatDuration,
  getDatabaseDisplayName,
} from '@/types/dataGovernance';
import type { BackupJobEvent, ResumableJob, BackupConfig } from '@/api/dataGovernance';
import { getBackupConfig, setBackupConfig } from '@/api/dataGovernance';
import { AutoBackupStatusLine } from './AutoBackupStatusLine';
import { Input } from '@/components/ui/shad/Input';

// Both host catalogs also include the media referenced by Anki cards.
type BackupAssetType = AssetType | 'anki_media';

export type BackupJobOperation = 'backup' | 'tiered_backup' | 'zip_export' | 'zip_import' | 'restore';

export type { BackupVerificationStatus } from './BackupImportDialog';

export type { BackupImportOutcome };

export interface BackupTabProps {
  backups: BackupInfoResponse[];
  loading: boolean;
  listError?: React.ReactNode;
  onCreateLocalBackup?: () => void;
  onAutomaticSnapshot?: () => void;
  onCreateBackup?: () => void;
  onBackupAndExportZip: (options: {
    compressionLevel: number;
    addToBackupList: boolean;
    useTiered: boolean;
    tiers?: BackupTier[];
    includeAssets?: boolean;
    assetTypes?: BackupAssetType[];
    /** 可选 E2EE 备份密码：提供后导出加密全保真换机包 */
    encryptionPassword?: string;
    /** 未加密便携 ZIP 导出时排除回收站已软删除内容（默认 true） */
    excludeTrash?: boolean;
  }) => void;
  onDeleteBackup: (backupId: string) => void;
  onVerifyBackup: (backupId: string) => void;
  onRestoreBackup: (backupId: string, options?: { allowPendingOverwrite?: boolean }) => void | boolean | 'blocked_closed' | Promise<void | boolean | 'blocked_closed'>;
  onExportZip: (
    backupId: string,
    compressionLevel: number,
    encryptionPassword?: string,
    excludeTrash?: boolean,
  ) => void;
  onImportZip: (password?: string, filePath?: string) => void | Promise<BackupImportOutcome | void>;
  // 后台任务相关
  backupProgress?: BackupJobEvent | null;
  isBackupRunning?: boolean;
  onCancelBackup?: () => void;
  onCancelRestorePreflight?: () => void;
  cancelState?: 'requesting' | 'requested' | 'failed' | null;
  /** 当前后台任务的操作类型（用于正确展示文案） */
  currentJobOperation?: BackupJobOperation | null;
  // 可恢复任务相关
  resumableJobs?: ResumableJob[];
  onResumeJob?: (jobId: string, password?: string) => void | Promise<BackupImportOutcome | void>;
  // 恢复完成后重启对话框
  showRestartDialog?: boolean;
  onRestartNow?: () => void;
  // 导入完成后提示恢复对话框
  showRestorePromptDialog?: boolean;
  onRestoreNow?: () => void;
  onRestoreLater?: () => void;
  // 备份验证详细结果
  verifyResult?: (BackupVerifyResponse & { snapshotId?: string }) | null;
  showVerifyDialog?: boolean;
  onCloseVerifyDialog?: () => void;
  // 备份验证状态映射（backup_id -> status）
  verificationStatusMap?: Record<string, BackupVerificationStatus>;
  // 导入副本来源文件名映射（backup_id -> sanitized basename，不含目录路径）
  snapshotDisplayNames?: Record<string, string>;
  // 来自全局同步态的受管同步待再次同步提醒（仅在最近一次同步明确失败时显示）
  managedSyncPendingNotice?: string | null;
  // 恢复前防误覆盖状态守卫与重查回调
  restoreSyncGuard?: RestoreSyncGuardState;
  onRecheckRestoreSyncGuard?: () => void;
  onOpenRestoreDialog?: (backupId?: string, triggerEl?: HTMLElement | null) => void;
  // 预检或宿主拒绝覆盖时的明确未替换提示
  restoreBlockedNotice?: string | null;
  restoreBlockedNoticeSeq?: number;
  onDismissRestoreBlockedNotice?: () => void;
  // 最新自动验证结果
  lastAutoVerifyResult?: AutoVerifyResponse | null;
}

const BACKUP_STAGE_KEYS = {
  queued: { key: 'data:governance.backup_stage_queued', fallback: 'Queued' },
  prepare: { key: 'data:governance.backup_stage_prepare', fallback: 'Preparing' },
  scan: { key: 'data:governance.backup_stage_scan', fallback: 'Scanning' },
  checkpoint: { key: 'data:governance.backup_stage_checkpoint', fallback: 'Checkpointing databases' },
  copy: { key: 'data:governance.backup_stage_copy', fallback: 'Copying files' },
  seal: { key: 'data:governance.backup_stage_seal', fallback: 'Sealing archive' },
  compress: { key: 'data:governance.backup_stage_compress', fallback: 'Compressing archive' },
  verify: { key: 'data:governance.backup_stage_verify', fallback: 'Verifying integrity' },
  extract: { key: 'data:governance.backup_stage_extract', fallback: 'Extracting files' },
  replace: { key: 'data:governance.backup_stage_replace', fallback: 'Restoring data' },
  cleanup: { key: 'data:governance.backup_stage_cleanup', fallback: 'Finalizing & cleaning up' },
  finalize: { key: 'data:governance.backup_stage_finalize', fallback: 'Finalizing' },
  completed: { key: 'data:governance.backup_stage_completed', fallback: 'Completed' },
  failed: { key: 'data:governance.backup_stage_failed', fallback: 'Failed' },
  cancelled: { key: 'data:governance.backup_stage_cancelled', fallback: 'Cancelled' },
} as const;

type BackupStageId = keyof typeof BACKUP_STAGE_KEYS;

export function localizeBackupStage(
  phase: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const trimmed = phase.trim();
  if (!trimmed) return phase;
  const entry = BACKUP_STAGE_KEYS[trimmed as BackupStageId];
  if (!entry) return phase;
  const localized = t(entry.key);
  if (!localized || localized === entry.key) {
    return entry.fallback;
  }
  return localized;
}

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

export function localizeBackupProgressMessage(
  message: string | null | undefined,
  t: (key: string, options?: Record<string, unknown>) => string,
  language?: string,
): string {
  if (!message) return '';
  if (!language || !language.toLowerCase().startsWith('en')) {
    return message;
  }
  if (!CJK_CHAR_RE.test(message)) {
    return message;
  }

  const translate = (
    key: string,
    fallback: string,
    vars?: Record<string, string | number>,
  ): string => {
    const localized = t(key, vars);
    if (!localized || localized === key || CJK_CHAR_RE.test(localized)) {
      return fallback;
    }
    return localized;
  };

  const trimmed = message.trim();

  // Parameterized host messages
  let m = /^正在压缩[:：]\s*(.+?)\s*\((\d+)\/(\d+)\)$/.exec(trimmed);
  if (m) {
    return translate(
      'data:governance.backup_progress_compressing_item',
      `Compressing: ${m[1]} (${m[2]}/${m[3]})`,
      { item: m[1], current: m[2], total: m[3] },
    );
  }
  m = /^正在解压[:：]\s*(.+?)\s*\((\d+)\/(\d+)\)$/.exec(trimmed);
  if (m) {
    return translate(
      'data:governance.backup_progress_extracting_item',
      `Extracting: ${m[1]} (${m[2]}/${m[3]})`,
      { item: m[1], current: m[2], total: m[3] },
    );
  }
  m = /^跳过已存在[:：]\s*(.+?)\s*\((\d+)\/(\d+)\)$/.exec(trimmed);
  if (m) {
    return translate(
      'data:governance.backup_progress_skipping_existing',
      `Skipping existing: ${m[1]} (${m[2]}/${m[3]})`,
      { item: m[1], current: m[2], total: m[3] },
    );
  }
  m = /^正在验证[:：]\s*(.+?)\s*\((\d+)\/(\d+)\)$/.exec(trimmed);
  if (m) {
    return translate(
      'data:governance.backup_progress_verifying_item',
      `Verifying: ${m[1]} (${m[2]}/${m[3]})`,
      { item: m[1], current: m[2], total: m[3] },
    );
  }
  m = /^正在恢复数据库[:：]\s*(.+?)\s*\((\d+)\/(\d+)\)$/.exec(trimmed);
  if (m) {
    return translate(
      'data:governance.backup_progress_restoring_db',
      `Restoring database: ${m[1]} (${m[2]}/${m[3]})`,
      { db: m[1], current: m[2], total: m[3] },
    );
  }
  m = /^正在恢复资产文件[:：]\s*(\d+)\/(\d+)$/.exec(trimmed);
  if (m) {
    return translate(
      'data:governance.backup_progress_restoring_assets',
      `Restoring asset files: ${m[1]}/${m[2]}`,
      { current: m[1], total: m[2] },
    );
  }
  m = /^导出预检完成[:：]\s*(\d+)\s*个条目[,，]\s*(\d+)\s*字节$/.exec(trimmed);
  if (m) {
    const formattedSize = formatBytes(Number(m[2]));
    return translate(
      'data:governance.backup_progress_preflight_done',
      `Export preflight complete: ${m[1]} entries, ${formattedSize}`,
      { count: m[1], size: formattedSize },
    );
  }
  m = /^备份清单验证通过[:：]\s*(\d+)\s*个数据库[,，]\s*(\d+)\s*个资产文件$/.exec(trimmed);
  if (m) {
    return translate(
      'data:governance.backup_progress_manifest_verified',
      `Backup manifest validated: ${m[1]} databases, ${m[2]} asset files`,
      { dbs: m[1], assets: m[2] },
    );
  }
  m = /^数据库恢复完成[:：]\s*(\d+)\/(\d+)[,，]\s*工作区数据库[:：]\s*(\d+)$/.exec(trimmed);
  if (m) {
    return translate(
      'data:governance.backup_progress_dbs_restored',
      `Databases restored: ${m[1]}/${m[2]}, workspace databases: ${m[3]}`,
      { restored: m[1], total: m[2], workspaces: m[3] },
    );
  }
  m = /^已备份数据库\s+(.+)$/.exec(trimmed);
  if (m) {
    return translate(
      'data:governance.backup_progress_backed_up_db',
      `Backed up database ${m[1]}`,
      { db: m[1] },
    );
  }
  m = /^ZIP 导出完成[,，]共\s*(\d+)\s*个文件$/.exec(trimmed);
  if (m) {
    return translate(
      'data:governance.backup_progress_export_done',
      `ZIP export completed (${m[1]} files)`,
      { count: m[1] },
    );
  }
  m = /^ZIP 文件验证完成[,，]共\s*(\d+)\s*个文件$/.exec(trimmed);
  if (m) {
    return translate(
      'data:governance.backup_progress_zip_verified',
      `ZIP archive verified (${m[1]} files)`,
      { count: m[1] },
    );
  }
  m = /^ZIP 导入完成[,，]共解压\s*(\d+)\s*个文件$/.exec(trimmed);
  if (m) {
    return translate(
      'data:governance.backup_progress_import_done',
      `ZIP import completed (${m[1]} files extracted)`,
      { count: m[1] },
    );
  }

  // Known static / prefix host messages
  const exactMap: ReadonlyArray<[RegExp, string, string]> = [
    [/等待.*(?:数据治理|任务|操作)/, 'data:governance.backup_progress_waiting', 'Waiting for another data governance task to finish...'],
    [/正在生成便携清单并预检导出源/, 'data:governance.backup_progress_preflight_portable', 'Generating portable manifest and preflighting export sources...'],
    [/正在全量加密封存备份内容|正在密封敏感数据并生成加密全保真/, 'data:governance.backup_progress_sealing_full_archive', 'Encrypting and sealing full backup archive...'],
    [/正在密封敏感数据为加密载荷/, 'data:governance.backup_progress_sealing_secrets', 'Sealing sensitive credentials into encrypted payload...'],
    [/正在准备备份/, 'data:governance.backup_progress_preparing_backup', 'Preparing backup...'],
    [/正在执行数据库\s*checkpoint/i, 'data:governance.backup_progress_checkpoint', 'Checkpointing databases...'],
    [/正在备份核心数据库/, 'data:governance.backup_progress_backing_up_core_dbs', 'Backing up core databases...'],
    [/正在备份资产文件/, 'data:governance.backup_progress_backing_up_assets', 'Backing up asset files...'],
    [/正在验证备份清单/, 'data:governance.backup_progress_verifying_manifest', 'Validating backup manifest...'],
    [/正在验证备份|正在校验备份/, 'data:governance.backup_progress_verifying_backup', 'Verifying backup...'],
    [/正在扫描数据库和资产/, 'data:governance.backup_progress_scanning_dbs_assets', 'Scanning databases and assets...'],
    [/正在\s*staging\s*分层数据/i, 'data:governance.backup_progress_staging_tiered', 'Staging tiered data and computing checksums...'],
    [/正在扫描备份目录/, 'data:governance.backup_progress_scanning_backup_dir', 'Scanning backup directory...'],
    [/正在压缩\s*ZIP/i, 'data:governance.backup_progress_compressing_zip', 'Compressing ZIP archive...'],
    [/已写入加密敏感数据载荷/, 'data:governance.backup_progress_wrote_encrypted_secrets', 'Encrypted secrets payload written'],
    [/正在自检并发布\s*ZIP/i, 'data:governance.backup_progress_verifying_publishing_zip', 'Self-checking and publishing ZIP archive...'],
    [/正在计算\s*ZIP\s*校验和/i, 'data:governance.backup_progress_computing_zip_checksum', 'Computing ZIP checksum...'],
    [/正在完成导出/, 'data:governance.backup_progress_finishing_export', 'Finalizing export...'],
    [/从检查点恢复.*验证\s*ZIP/i, 'data:governance.backup_progress_resuming_verifying_zip', 'Resuming from checkpoint, verifying ZIP archive...'],
    [/正在验证\s*ZIP/i, 'data:governance.backup_progress_verifying_zip', 'Verifying ZIP archive...'],
    [/正在验证解压的文件/, 'data:governance.backup_progress_verifying_extracted', 'Verifying extracted files...'],
    [/已解封加密敏感数据/, 'data:governance.backup_progress_unsealed_verifying', 'Encrypted secrets unsealed; verifying against original manifest...'],
    [/文件验证完成/, 'data:governance.backup_progress_files_verified', 'File verification complete'],
    [/正在清理临时文件/, 'data:governance.backup_progress_cleaning_temp', 'Cleaning up temporary files...'],
    [/正在标记插槽切换/, 'data:governance.backup_progress_marking_slot_switch', 'Preparing data slot switch...'],
    [/正在恢复辅助域/, 'data:governance.backup_progress_restoring_aux_domains', 'Restoring auxiliary domains (audit, settings, quarantine)...'],
    [/正在记录审计日志/, 'data:governance.backup_progress_recording_audit', 'Recording audit log...'],
    [/自动灾备.*一致性快照/, 'data:governance.backup_progress_auto_snapshot', 'Auto-backup: creating consistent snapshot...'],
    [/一致性屏障已解除.*压缩并发布/, 'data:governance.backup_progress_auto_publishing', 'Consistency barrier released; compressing and publishing auto-backup...'],
    [/一致性屏障已解除/, 'data:governance.backup_progress_auto_barrier_released', 'Consistency barrier released; verifying snapshot...'],
    [/^备份完成|备份并导出.*完成/, 'data:governance.backup_progress_completed_generic', 'Operation completed'],
  ];

  for (const [pattern, key, fallback] of exactMap) {
    if (pattern.test(trimmed)) {
      return translate(key, fallback);
    }
  }

  return translate('data:governance.backup_progress_generic', 'Processing backup task...');
}

// Task 2: 恢复操作阶段指示器（细粒度：scan → verify → databases → assets → cleanup）
interface RestorePhaseIndicatorProps {
  phase: string;
  progress: number;
  message?: string;
  t: (key: string, options?: Record<string, unknown>) => string;
}

const RestorePhaseIndicator: React.FC<RestorePhaseIndicatorProps> = ({ phase, progress, message, t }) => {
  // 根据后端 phase + progress 确定当前阶段索引
  // 后端阶段: scan(0-5%) → verify(5-15%) → replace/db(15-80%) → replace/assets(80-92%) → cleanup(92-100%)
  const getPhaseIndex = () => {
    const phaseLower = phase.toLowerCase();
    if (phaseLower === 'scan' || phaseLower === 'queued') return 0;
    if (phaseLower === 'verify') return 1;
    if (phaseLower === 'replace' || phaseLower === 'extract') {
      // replace 阶段内细分：数据库(15-80%) vs 资产(80-92%)
      if (progress >= 80 || (message && message.includes('资产'))) return 3;
      return 2;
    }
    if (phaseLower === 'cleanup' || phaseLower === 'completed') return 4;
    // 按进度 fallback
    if (progress >= 92) return 4;
    if (progress >= 80) return 3;
    if (progress >= 15) return 2;
    if (progress >= 5) return 1;
    return 0;
  };

  const currentPhaseIndex = getPhaseIndex();

  const phaseLabels = [
    t('data:governance.restore_phase_scan'),
    t('data:governance.restore_phase_verifying'),
    t('data:governance.restore_phase_restoring'),
    t('data:governance.restore_phase_assets'),
    t('data:governance.restore_phase_finalizing'),
  ];

  return (
    <div className="flex flex-col gap-1">
      {phaseLabels.map((label, idx) => (
        <div key={idx} className="flex items-center gap-2">
          {idx < currentPhaseIndex ? (
            <CheckCircle size={12} className="text-success shrink-0" />
          ) : idx === currentPhaseIndex ? (
            <CircleNotch size={12} className="text-primary animate-spin shrink-0" />
          ) : (
            <div className="h-3 w-3 rounded-full border border-muted-foreground/30 shrink-0" />
          )}
          <span className={idx === currentPhaseIndex ? 'text-foreground font-medium' : idx < currentPhaseIndex ? 'text-muted-foreground line-through' : 'text-muted-foreground/50'}>
            {label}
          </span>
        </div>
      ))}
    </div>
  );
};

// Both local entry points wait for import completion inside a modal. Keep
// progress and cancellation in the same focus scope as the active task.
export function BackupProgressPanel({
  backupProgress: progress, currentJobOperation: operation, onCancelBackup, cancelState,
}: Pick<BackupTabProps, 'backupProgress' | 'currentJobOperation' | 'onCancelBackup' | 'cancelState'>) {
  const { t, i18n } = useTranslation(['data', 'common']);
  const title = operation === 'zip_export' ? t('data:governance.export_in_progress')
    : operation === 'zip_import' ? t('data:governance.import_in_progress')
    : operation === 'restore' ? t('data:governance.restore_in_progress')
    : t('data:governance.backup_in_progress');
  const message = localizeBackupProgressMessage(progress?.message, t, i18n?.language);
  const phase = progress?.phase ? localizeBackupStage(progress.phase, t) : '';
  const percent = progress && Number.isFinite(progress.progress)
    ? Math.min(100, Math.max(0, Math.round(progress.progress))) : undefined;
  const cancelling = cancelState === 'requesting' || cancelState === 'requested';

  return (
    <div
      data-testid="active-backup-progress-panel"
      className="min-w-0 space-y-3 rounded-lg border border-primary/30 bg-primary/5 p-4 [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <CircleNotch size={16} className="shrink-0 animate-spin text-primary" />
          <span className="text-sm font-medium">{title}</span>
        </div>
        {progress?.cancellable && onCancelBackup && (
          <DsButton
            variant="outline"
            size="sm"
            onClick={onCancelBackup}
            disabled={cancelling}
            className="!text-destructive"
          >
            <XCircle className="mr-1 h-4 w-4" />
            {t('common:cancel')}
          </DsButton>
        )}
      </div>
      {message && <p className="text-xs text-muted-foreground">{message}</p>}
      {cancelState === 'failed' && <p role="alert" className="text-xs text-destructive">{t('data:governance.backup_cancel_failed')}</p>}
      {operation === 'restore' && progress && (
        <div className="rounded-md bg-background/50 p-2 text-xs text-muted-foreground">
          <RestorePhaseIndicator phase={progress.phase} progress={progress.progress} message={progress.message} t={t} />
        </div>
      )}
      <div className="space-y-1 text-xs tabular-nums text-muted-foreground">
        <div className="flex justify-between gap-2">
          <span role="status">{cancelState === 'requested' ? t('data:governance.backup_cancel_requested') : phase}</span>
          {percent !== undefined && <span>{percent}%</span>}
        </div>
        <div
          role="progressbar"
          aria-label={title}
          aria-valuenow={percent}
          className="h-2 overflow-hidden rounded-full bg-secondary"
        >
          {percent !== undefined && (
            <div className="h-full bg-primary transition-[width] duration-300 ease-out motion-reduce:transition-none"
              style={{ width: `${percent}%` }} />
          )}
        </div>
        <div className="flex flex-wrap justify-between gap-x-2">
          {progress && progress.total_items > 0 && (
            <span>{progress.processed_items} / {progress.total_items} {t('data:governance.items')}</span>
          )}
          {progress?.eta_seconds != null && progress.eta_seconds > 0 && (
            <span>{t('data:governance.eta')}: {formatDuration(progress.eta_seconds * 1000)}</span>
          )}
        </div>
      </div>
    </div>
  );
}

export const BackupTab: React.FC<BackupTabProps> = ({
  backups,
  loading,
  listError,
  onCreateLocalBackup,
  onAutomaticSnapshot,
  onCreateBackup,
  onBackupAndExportZip,
  onDeleteBackup,
  onVerifyBackup,
  onRestoreBackup,
  onExportZip,
  onImportZip,
  backupProgress,
  isBackupRunning,
  onCancelBackup,
  onCancelRestorePreflight,
  cancelState,
  currentJobOperation,
  resumableJobs,
  onResumeJob,
  showRestartDialog,
  onRestartNow,
  showRestorePromptDialog,
  onRestoreNow,
  onRestoreLater,
  verifyResult,
  showVerifyDialog,
  onCloseVerifyDialog,
  verificationStatusMap,
  snapshotDisplayNames,
  managedSyncPendingNotice,
  restoreSyncGuard,
  onRecheckRestoreSyncGuard,
  onOpenRestoreDialog,
  restoreBlockedNotice,
  restoreBlockedNoticeSeq,
  onDismissRestoreBlockedNotice,
  lastAutoVerifyResult,
}) => {
  const { t, i18n } = useTranslation(['data', 'common', 'settings', 'cloudStorage']);
  const triggerCreateLocalBackup = onCreateLocalBackup ?? onCreateBackup;
  // 后台调度只由桌面主进程提供；手机 WebUI 连接桌面宿主，不应误隐藏自动备份配置。
  const isNativeMobile = !isWebUiShell() && readShellPlatform()?.kind === 'mobile';
  const [selectedSnapshot, setSelectedSnapshot] = useState<BackupInfoResponse | null>(null);
  const selectedBackup = selectedSnapshot?.path;
  const currentSnapshot = selectedSnapshot && backups.find(item => sameBackup(selectedSnapshot, item));
  const listBusy = loading || isBackupRunning || Boolean(listError);

  // 备份设置状态
  const [backupConfig, setBackupConfigState] = useState<BackupConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [configLoadError, setConfigLoadError] = useState<string | null>(null);
  const savedConfig = useRef<BackupConfig | null>(null);
  const [failedConfig, setFailedConfig] = useState<BackupConfig | null>(null);
  const retentionId = React.useId();
  const [retentionDraft, setRetentionDraft] = useState<string | null>(null);
  const [retentionInvalid, setRetentionInvalid] = useState(false);
  const [confirmRetention, setConfirmRetention] = useState<number | null>(null);
  const configLoadAttemptedRef = useRef(false);

  // 加载备份配置
  const loadBackupConfig = useCallback(async (force = false) => {
    if (configLoadAttemptedRef.current && !force) return;
    configLoadAttemptedRef.current = true;
    setConfigLoading(true);
    setConfigLoadError(null);
    try {
      const config = await getBackupConfig();
      savedConfig.current = config;
      setBackupConfigState(config);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      setConfigLoadError(message);
      showGlobalNotification(
        'error',
        message,
        t('data:governance.backup_config_load_failed')
      );
    } finally {
      setConfigLoading(false);
    }
  }, [t]);

  // 进入页面时加载配置
  useEffect(() => {
    if (!backupConfig && !configLoading && !configLoadError) {
      loadBackupConfig();
    }
  }, [backupConfig, configLoadError, configLoading, loadBackupConfig]);

  // 保存备份配置
  const saveBackupConfig = useCallback(async (config: BackupConfig) => {
    setConfigSaving(true);
    try {
      await setBackupConfig(config);
      savedConfig.current = config;
      setFailedConfig(null);
      setBackupConfigState(config);
      showGlobalNotification(
        'success',
        t('data:governance.backup_config_saved')
      );
    } catch {
      setBackupConfigState(savedConfig.current);
      setFailedConfig(config);
      showGlobalNotification(
        'error',
        t('data:governance.backup_config_save_failed')
      );
    } finally {
      setConfigSaving(false);
    }
  }, [t]);

  const pendingConfigRef = useRef<BackupConfig | null>(null);
  const flushConfigRef = useRef<BackupConfig | null>(null);

  // 更新并保存单个配置字段（带 500ms 防抖）
  const updateConfigField = useCallback(<K extends keyof BackupConfig>(
    key: K,
    value: BackupConfig[K]
  ) => {
    if (!backupConfig || configSaving) return;
    setFailedConfig(null);
    const newConfig = { ...(pendingConfigRef.current ?? backupConfig), [key]: value };
    setBackupConfigState(newConfig);
    pendingConfigRef.current = newConfig;
    flushConfigRef.current = newConfig;
  }, [backupConfig, configSaving]);

  // 编辑保留数时重新计时，避免开关先保存旧上限并抢走焦点。
  // 只有提高已有上限可以自动合并。清空、缩减和未输入完整的数字仍等用户提交。
  React.useLayoutEffect(() => {
    // 缩放可能直接卸载输入框而不触发 blur。离页保存与定时保存共用已校验的值，
    // 草稿被撤销、清空、缩减或非法时只保留显式提交的配置。
    flushConfigRef.current = pendingConfigRef.current;
    if (!backupConfig || configSaving) return;
    let pending = pendingConfigRef.current;
    if (retentionDraft !== null) {
      const count = Number(retentionDraft);
      const limit = backupConfig.maxBackupCount;
      if (retentionInvalid || !Number.isInteger(count) || limit === null || count < limit) return;
      if (count > limit) pending = { ...backupConfig, maxBackupCount: count };
    }
    if (!pending) return;
    const config = pending;
    flushConfigRef.current = config;
    const timer = setTimeout(() => {
      pendingConfigRef.current = null;
      flushConfigRef.current = null;
      setRetentionDraft(null);
      setBackupConfigState(config);
      void saveBackupConfig(config);
    }, 500);
    return () => clearTimeout(timer);
  }, [backupConfig, configSaving, retentionDraft, retentionInvalid, saveBackupConfig]);

  // 编辑中的 1、1e 不能触发定时清理。只有明确留空才表示取消上限。
  const commitRetention = (input: HTMLInputElement) => {
    if (!backupConfig || retentionDraft === null) return;
    const next = input.value === '' ? null : input.valueAsNumber;
    const invalid = !input.validity.valid || (next !== null && !Number.isInteger(next));
    setRetentionInvalid(invalid);
    setRetentionDraft(null);
    if (invalid || next === backupConfig.maxBackupCount || configSaving) return;
    if (next !== null && (backupConfig.maxBackupCount === null || next < backupConfig.maxBackupCount)) {
      setConfirmRetention(next);
      return;
    }
    updateConfigField('maxBackupCount', next);
  };

  // 保持 saveBackupConfig 最新引用，供卸载 cleanup 使用
  const saveConfigRef = useRef(saveBackupConfig);
  saveConfigRef.current = saveBackupConfig;

  // 组件卸载时立即保存未落库的配置（空依赖，仅在真正卸载时执行）
  useEffect(() => {
    return () => {
      const config = flushConfigRef.current;
      if (!config) return;
      flushConfigRef.current = null;
      pendingConfigRef.current = null;
      void saveConfigRef.current(config);
    };
  }, []);

  /** 备份层级选项 */
  const BACKUP_TIERS = useMemo(() => [
    { value: 'core' as BackupTier, label: t('settings:data_governance.backup_tiers.core_label'), desc: t('settings:data_governance.backup_tiers.core_desc') },
    { value: 'important' as BackupTier, label: t('settings:data_governance.backup_tiers.important_label'), desc: t('settings:data_governance.backup_tiers.important_desc') },
    { value: 'rebuildable' as BackupTier, label: t('settings:data_governance.backup_tiers.rebuildable_label'), desc: t('settings:data_governance.backup_tiers.rebuildable_desc') },
    { value: 'large_assets' as BackupTier, label: t('settings:data_governance.backup_tiers.large_assets_label'), desc: t('settings:data_governance.backup_tiers.large_assets_desc') },
  ], [t]);

  /** 资产类型选项 */
  const ASSET_TYPES = useMemo(() => [
    { value: 'images' as AssetType, label: t('settings:data_governance.asset_types.images'), icon: <Image className="h-4 w-4" /> },
    { value: 'notes_assets' as AssetType, label: t('settings:data_governance.asset_types.notes_assets'), icon: <FileText className="h-4 w-4" /> },
    { value: 'documents' as AssetType, label: t('settings:data_governance.asset_types.documents'), icon: <File className="h-4 w-4" /> },
    { value: 'vfs_blobs' as AssetType, label: t('settings:data_governance.asset_types.vfs_blobs'), icon: <Folder className="h-4 w-4" /> },
    { value: 'subjects' as AssetType, label: t('settings:data_governance.asset_types.subjects'), icon: <Folder className="h-4 w-4" /> },
    { value: 'workspaces' as AssetType, label: t('settings:data_governance.asset_types.workspaces'), icon: <Folder className="h-4 w-4" /> },
    { value: 'audio' as AssetType, label: t('settings:data_governance.asset_types.audio'), icon: <FileAudio className="h-4 w-4" /> },
    { value: 'videos' as AssetType, label: t('settings:data_governance.asset_types.videos'), icon: <FileVideo className="h-4 w-4" /> },
    { value: 'textbooks' as AssetType, label: t('settings:data_governance.asset_types.textbooks'), icon: <Folder className="h-4 w-4" /> },
    { value: 'pdf_ocr_sessions' as AssetType, label: t('settings:data_governance.asset_types.pdf_ocr_sessions'), icon: <FileText className="h-4 w-4" /> },
    { value: 'anki_media' as const, label: t('settings:data_governance.asset_types.anki_media'), icon: <Image className="h-4 w-4" /> },
  ], [t]);
  const [actionType, setActionType] = useState<'delete' | 'restore' | 'export' | null>(null);
  // 分层备份状态
  const [useTieredBackup, setUseTieredBackup] = useState(false);
  const [addToBackupList, setAddToBackupList] = useState(true);
  // 未加密便携 ZIP 导出时默认排除回收站软删除内容，防止删除笔记/文件正文外泄
  const [excludeTrash, setExcludeTrash] = useState(true);
  // R04-backup-defaults：默认勾选 core + important 且包含资产，
  // 使默认分层导出覆盖 vfs_blobs（文件库原始文件）等重要资产目录；用户仍可自由增减。
  const [selectedTiers, setSelectedTiers] = useState<BackupTier[]>(['core', 'important']);
  const [includeAssets, setIncludeAssets] = useState(true);
  const [selectedAssetTypes, setSelectedAssetTypes] = useState<BackupAssetType[]>(() => ASSET_TYPES.map(a => a.value));
  const [compressionLevel, setCompressionLevel] = useState(6);
  const [isActionRunning, setIsActionRunning] = useState(false);
  const [pendingOverwriteAck, setPendingOverwriteAck] = useState(false);
  const restoreBlockedAlertRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (restoreBlockedNotice && !actionType) {
      restoreBlockedAlertRef.current?.focus();
    }
  }, [restoreBlockedNotice, restoreBlockedNoticeSeq, actionType]);
  const effectiveRestoreGuard: RestoreSyncGuardState | undefined =
    restoreSyncGuard ?? (managedSyncPendingNotice ? { kind: 'managed_pending' } : undefined);
  useEffect(() => {
    if (actionType !== 'restore' || effectiveRestoreGuard?.kind !== 'pending_changes') {
      setPendingOverwriteAck(false);
    }
  }, [actionType, selectedSnapshot?.path, effectiveRestoreGuard?.kind]);
  const checkingRestore = isActionRunning && actionType === 'restore' && !currentJobOperation;
  // 密码会影响 ZIP 中的敏感项，能否整槽恢复以宿主结果为准。
  const [encryptionPassword, setEncryptionPassword] = useState('');
  const [showImportPasswordDialog, setShowImportPasswordDialog] = useState(false);
  const [resumeImportJobId, setResumeImportJobId] = useState<string | null>(null);
  const snapshotAriaLabels = useMemo(
    () => buildSnapshotAriaLabelMap(backups, t('data:governance.imported_copy')),
    [backups, t]
  );

  /** 与后端 MIN_ENCRYPTION_PASSWORD_CHARS / `chars().count()` 对齐（按 Unicode 标量，不是 UTF-16）。 */
  const MIN_E2EE_PASSWORD_CHARS = 8;
  const hasPasswordInput = encryptionPassword.length > 0;
  const isValidEncryptionPassword = [...encryptionPassword.trim()].length >= MIN_E2EE_PASSWORD_CHARS;

  /** 校验可选 E2EE 密码：为空视为不加密；非空则必须满足最小长度 */
  const validateOptionalPassword = (password: string): boolean => {
    if (password === '') return true;
    const trimmed = password.trim();
    if (trimmed.length === 0 || [...trimmed].length < MIN_E2EE_PASSWORD_CHARS) {
      showGlobalNotification(
        'warning',
        t('data:governance.e2ee_password_too_short', { min: MIN_E2EE_PASSWORD_CHARS })
      );
      return false;
    }
    return true;
  };

  const handleAction = async () => {
    if (!selectedBackup || !actionType || isActionRunning || listBusy || !currentSnapshot) return;
    if (actionType === 'restore' && (!canRestore(currentSnapshot) || !canConfirmRestoreWithGuard(effectiveRestoreGuard, pendingOverwriteAck))) return;
    if (actionType === 'export' && !validateOptionalPassword(encryptionPassword)) {
      return;
    }
    setIsActionRunning(true);
    let closeDialog = true;
    try {
      if (actionType === 'delete') {
        await onDeleteBackup(selectedBackup);
      } else if (actionType === 'restore') {
        const started = await onRestoreBackup(selectedBackup, { allowPendingOverwrite: pendingOverwriteAck });
        if (started === false) {
          closeDialog = false;
        }
      } else if (actionType === 'export') {
        if (!encryptionPassword && !excludeTrash) {
          await onExportZip(selectedBackup, compressionLevel, undefined, false);
        } else {
          await onExportZip(selectedBackup, compressionLevel, encryptionPassword || undefined);
        }
      }
    } catch (error: unknown) {
      notifyErrorDeduped(
        'error',
        localizeCloudStorageError(error, t, i18n?.language),
        t('data:governance.action_failed')
      );
    } finally {
      setIsActionRunning(false);
      if (closeDialog) {
        setSelectedSnapshot(null);
        setActionType(null);
        setPendingOverwriteAck(false);
      }
    }
  };

  const scopeLocked = loading || isBackupRunning;
  const handleTierToggle = (tier: BackupTier) => {
    if (scopeLocked) return;
    setSelectedTiers((prev) =>
      prev.includes(tier) ? prev.filter((t) => t !== tier) : [...prev, tier]
    );
  };

  // storage-mobile intersects asset types with the enabled tiers. Never add
  // Important implicitly to gain file access: it would also select llm_usage.
  const assetAvailable = (type: BackupAssetType) => !isNativeMobile
    || selectedTiers.includes(type === 'audio' || type === 'videos' ? 'large_assets' : 'important');
  const availableAssets = ASSET_TYPES.filter(asset => assetAvailable(asset.value));
  const effectiveAssets = selectedAssetTypes.filter(assetAvailable);
  const handleAssetTypeToggle = (assetType: BackupAssetType) => {
    if (scopeLocked || !assetAvailable(assetType)) return;
    setSelectedAssetTypes((prev) =>
      prev.includes(assetType)
        ? prev.filter((t) => t !== assetType)
        : [...prev, assetType]
    );
  };

  // Empty assetTypes means all on the host. Never send that sentinel for a deselected list.
  const hasSelectedAssets = includeAssets && effectiveAssets.length > 0;
  const tieredSelectionCoversVfsBlobs = hasSelectedAssets && effectiveAssets.includes('vfs_blobs');
  const databaseGroups: [BackupTier, string][] = [
    ['core', 'chat_v2, vfs, mistakes'],
    ['important', 'llm_usage'],
  ];
  const selectedDatabases = databaseGroups.filter(([tier]) => selectedTiers.includes(tier));
  const omittedDatabases = databaseGroups.filter(([tier]) => !selectedTiers.includes(tier));

  const emptyMobileSelection = isNativeMobile && !selectedDatabases.length && !hasSelectedAssets;
  const handleBackupAndExport = () => {
    if (scopeLocked || (useTieredBackup && emptyMobileSelection)) return;
    if (useTieredBackup && selectedTiers.length === 0) {
      showGlobalNotification(
        'warning',
        t('data:governance.tiered_backup_select_tier_first')
      );
      return;
    }
    if (!validateOptionalPassword(encryptionPassword)) {
      return;
    }

    onBackupAndExportZip({
      compressionLevel,
      addToBackupList,
      useTiered: useTieredBackup,
      tiers: useTieredBackup ? selectedTiers : undefined,
      includeAssets: useTieredBackup ? hasSelectedAssets : true,
      assetTypes: useTieredBackup && hasSelectedAssets && effectiveAssets.length < ASSET_TYPES.length
        ? effectiveAssets : undefined,
      encryptionPassword: encryptionPassword || undefined,
      ...(!encryptionPassword && !excludeTrash ? { excludeTrash: false } : {}),
    });
  };

  const handleResumeJob = (job: ResumableJob) => {
    if (job.kind === 'import' && job.requires_password) {
      setResumeImportJobId(job.job_id);
      setShowImportPasswordDialog(true);
      return;
    }
    onResumeJob?.(job.job_id);
  };

  // A cached success predates the current on-disk list. Missing files win
  // until the backing files have been repaired and rechecked.
  const verificationOf = (backup: BackupInfoResponse) =>
    backup.recovery_kind === 'damaged' ? 'failed' : verificationStatusMap?.[backup.path];
  const canRestore = (backup: BackupInfoResponse) => isRestorableBackup(backup, verificationOf(backup));
  const restoreHint = (backup: BackupInfoResponse) => {
    if (backup.anki_media_missing) return t('data:governance.anki_media_missing');
    if (backup.backup_type === 'incremental') return t('data:governance.restore_incremental_not_supported');
    if (backup.recovery_kind === 'damaged') return t('data:governance.damaged_backup_notice');
    if (verificationOf(backup) === 'failed') return t('data:governance.failed_backup_notice');
    if (verificationOf(backup) === 'verifying') return t('data:governance.verification_verifying');
    return isRestorableBackup(backup)
      ? t('data:governance.restore')
      : t('data:governance.partial_archive_not_restorable');
  };

  // 恢复入口的前置校验：桌面表格行与移动卡片共用
  const handleRestoreClick = (backup: BackupInfoResponse, triggerEl?: HTMLElement | null) => {
    if (!canRestore(backup)) return;
    setPendingOverwriteAck(false);
    setSelectedSnapshot(backup);
    setActionType('restore');
    const opener = triggerEl ?? (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null);
    void onOpenRestoreDialog?.(backup.path, opener);
  };

  const archiveNotice = (backup: BackupInfoResponse) => {
    if (backup.anki_media_missing || backup.recovery_kind === 'damaged') return null;
    if (!isRestorableBackup(backup)) {
      const text = isPreRestoreSafetySnapshot(backup)
        ? t('data:governance.pre_restore_partial_entry_notice')
        : restoreHint(backup);
      return <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{text}</p>;
    }
    return null;
  };

  // 备份类型徽标：桌面表格与移动卡片共用（仅展示层）
  const renderBackupTypeBadge = (backup: BackupInfoResponse) => {
    const preRestoreSafety = isPreRestoreSafetySnapshot(backup);
    if (backup.recovery_kind === 'damaged') {
      return (
        <Badge variant="destructive" className="rounded-sm font-normal whitespace-nowrap">
          {t('data:governance.backup_damaged')}
        </Badge>
      );
    }
    const automatic = backup.path.endsWith('_auto');
    return (
      <Badge
        variant={
          preRestoreSafety || !isRestorableBackup(backup)
            ? 'secondary'
            : backup.backup_type === 'full'
              ? 'default'
              : backup.backup_type === 'incremental'
                ? 'destructive'
                : 'secondary'
        }
        className="rounded-sm font-normal whitespace-nowrap"
        title={
          backup.backup_type === 'incremental'
            ? t('data:governance.incremental_legacy_unsupported')
            : undefined
        }
      >
        {preRestoreSafety && !isRestorableBackup(backup)
          ? t('data:governance.backup_type_pre_restore_partial')
          : preRestoreSafety
          ? t('data:governance.backup_type_pre_restore', {
              defaultValue: '[Pre-restore safety snapshot]',
            })
          : backup.recovery_kind === 'partial_archive'
            ? t('data:governance.partial_archive', { defaultValue: 'Partial archive' })
            : automatic && isRestorableBackup(backup)
              ? t('data:governance.backup_type_automatic')
            : backup.backup_type === 'full'
              ? t('data:governance.full')
              : backup.backup_type === 'incremental'
                ? t('data:governance.incremental_legacy_unsupported')
                : backup.backup_type === 'partial_overlay'
                  ? t('data:governance.partial_overlay')
                  : t('data:governance.legacy_unknown')}
      </Badge>
    );
  };

  // 验证状态徽标：桌面表格与移动卡片共用（仅展示层）
  const renderVerificationBadge = (backup: BackupInfoResponse) => {
    const status = verificationOf(backup);
    if (status === 'verified') {
      return (
        <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-success/10 text-success text-xs whitespace-nowrap">
          <CheckCircle size={12} className="shrink-0" />
          {t('data:governance.verification_verified')}
        </div>
      );
    }
    if (status === 'failed') {
      return (
        <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-destructive/10 text-destructive text-xs whitespace-nowrap">
          <Warning size={12} className="shrink-0" />
          {t('data:governance.verification_failed')}
        </div>
      );
    }
    if (status === 'verifying') {
      return (
        <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-info/10 text-info text-xs whitespace-nowrap">
          <CircleNotch size={12} className="shrink-0 animate-spin" />
          {t('data:governance.verification_verifying')}
        </div>
      );
    }
    return (
      <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-muted text-muted-foreground text-xs whitespace-nowrap">
        <Shield className="h-3 w-3 shrink-0" />
        {t('data:governance.verification_unverified')}
      </div>
    );
  };

  const resolveSnapshotActionAriaLabel = useCallback(
    (snapshotKey: string, fallbackKey: string, time: string): string => {
      const localized = t(snapshotKey, { time });
      if (!localized || localized === snapshotKey || localized.includes('{{time}}')) {
        return t(fallbackKey);
      }
      return localized;
    },
    [t],
  );

  const progressPanel = isBackupRunning && currentJobOperation ? (
    <BackupProgressPanel
      backupProgress={backupProgress}
      currentJobOperation={currentJobOperation}
      onCancelBackup={onCancelBackup}
      cancelState={cancelState}
    />
  ) : null;

  return (
    <div className="space-y-8">
      {/* 可恢复任务提示 */}
      {resumableJobs && resumableJobs.length > 0 && !isBackupRunning && (
        <div className="rounded-lg border border-warning/30 bg-warning/5 p-4 space-y-2">
          <div className="flex items-center gap-2 font-medium text-warning">
            <Warning size={16} />
            {t('data:governance.resumable_jobs_title')}
          </div>
          {resumableJobs.map(job => (
            <div key={job.job_id} className="flex flex-wrap items-center justify-between gap-2 text-sm [overflow-wrap:anywhere]">
              <span className="text-muted-foreground">
                {job.kind === 'export' ? t('data:governance.export') : t('data:governance.import')} - {localizeBackupStage(job.phase, t)} ({Math.round(job.progress)}%)
              </span>
              <DsButton size="sm" variant="outline" disabled={loading} onClick={() => handleResumeJob(job)}>
                <Play className="h-3 w-3 mr-1" />
                {t('data:governance.resume')}
              </DsButton>
            </div>
          ))}
        </div>
      )}

      {!showImportPasswordDialog && progressPanel}

      {isNativeMobile && <MobileIsolatedFiles disabled={loading || isBackupRunning} />}

      {/* 导出备份 */}
      <section className="min-w-0">
        <GroupTitle
          title={t('data:governance.export_backup')}
          description={t('data:governance.export_backup_desc')}
        />
        <div className="rounded-2xl bg-muted p-4 space-y-4">
          {isValidEncryptionPassword ? (
            <p className="flex items-start gap-2 text-sm text-foreground">
              <CheckCircle size={16} className="mt-0.5 shrink-0 text-success" aria-hidden />
              {t('data:governance.e2ee_export_note', {
                defaultValue: '按下方范围生成的整个备份归档（数据库、笔记、附件与设置）由 AES-256-GCM 加密的 portable_secrets.dsbk 保护。丢失密码将无法解密或完成整槽恢复。能否整槽恢复以导出结果为准。',
              })}
            </p>
          ) : hasPasswordInput ? (
            <p role="alert" className="text-xs text-destructive">
              {t('data:governance.e2ee_password_too_short', { min: MIN_E2EE_PASSWORD_CHARS })}
            </p>
          ) : (
            <p className="text-sm text-foreground">
              {t('data:governance.portable_zip_honest_note', {
                defaultValue:
                  '未加密的导出 ZIP 是便携归档：不包含本地加密密钥与审计记录，在其他设备导入后不能整槽恢复，API 密钥等凭据需要重新录入。',
              })}
            </p>
          )}

          <div className="space-y-3">
          <div className="flex items-center gap-2 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]">
            <Checkbox
              id="add-to-backup-list"
              checked={addToBackupList}
              onCheckedChange={(checked) => setAddToBackupList(checked === true)}
              disabled={loading || isBackupRunning}
            />
            <Label htmlFor="add-to-backup-list" className="flex items-center text-sm cursor-pointer [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]">
              {t('data:governance.add_to_backup_list')}
            </Label>
          </div>

          <div className="flex items-center gap-2 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]">
            <Checkbox
              id="use-tiered-backup"
              checked={useTieredBackup}
              onCheckedChange={(checked) => setUseTieredBackup(checked === true)}
              disabled={loading || isBackupRunning}
            />
            <Label htmlFor="use-tiered-backup" className="flex items-center text-sm cursor-pointer [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]">
              {t('data:governance.use_tiered_backup')}
            </Label>
          </div>

          <div className="space-y-1">
            <div className="flex items-center gap-2 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]">
              <Checkbox
                id="exclude-trash-backup"
                checked={hasPasswordInput ? false : excludeTrash}
                onCheckedChange={(checked) => setExcludeTrash(checked === true)}
                disabled={loading || isBackupRunning || hasPasswordInput}
              />
              <Label
                htmlFor="exclude-trash-backup"
                className={cn(
                  'flex items-center text-sm [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]',
                  hasPasswordInput ? 'cursor-not-allowed text-muted-foreground' : 'cursor-pointer',
                )}
              >
                {t('data:governance.exclude_trash_label')}
              </Label>
            </div>
            <p className="pl-6 text-xs text-muted-foreground">
              {hasPasswordInput
                ? t('data:governance.exclude_trash_disabled_encrypted_hint')
                : excludeTrash
                  ? t('data:governance.exclude_trash_desc')
                  : t('data:governance.exclude_trash_unencrypted_hint')}
            </p>
          </div>

          {/* E2EE 备份密码（可选）：非空时导出加密全保真换机包 */}
          <div className="space-y-1.5">
            <Label htmlFor="e2ee-export-password" className="text-sm">
              {t('data:governance.e2ee_password_label')}
            </Label>
            <Input
              id="e2ee-export-password"
              type="password"
              autoComplete="new-password"
              aria-invalid={hasPasswordInput && !isValidEncryptionPassword}
              className="max-w-sm h-8 text-sm"
              value={encryptionPassword}
              placeholder={t('data:governance.e2ee_password_placeholder')}
              disabled={loading || isBackupRunning}
              onChange={(e) => setEncryptionPassword(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {t('data:governance.e2ee_password_hint', { min: MIN_E2EE_PASSWORD_CHARS })}
            </p>
          </div>
        </div>

        {useTieredBackup && (
          <div className="space-y-4 pl-4 border-l-2 border-border/40">
            <div className="text-sm text-foreground space-y-1" aria-live="polite">
              {isNativeMobile ? (
                <p>{t('data:governance.mobile_backup_asset_tiers')}</p>
              ) : (
                <>
                  <p>{t('data:governance.tiered_backup_honest_note')}</p>
                  <p>{t('data:governance.tiered_backup_fixed_items')}</p>
                </>
              )}
              {!isNativeMobile && addToBackupList && !isValidEncryptionPassword && (
                <p>{t('data:governance.tiered_backup_local_only')}</p>
              )}
              <p>{t('data:governance.backup_databases_selected', {
                names: selectedDatabases.map(([, names]) => names).join(', ') || t('data:governance.no_databases'),
              })}</p>
              {omittedDatabases.length > 0 && (
                <p>{t('data:governance.backup_databases_omitted', {
                  names: omittedDatabases.map(([, names]) => names).join(', '),
                })}</p>
              )}
              {emptyMobileSelection && selectedTiers.length > 0 && (
                <p role="alert">{t('data:governance.mobile_backup_empty')}</p>
              )}
              {selectedTiers.length === 0 && <p>{t('data:governance.tiered_backup_select_tier_first')}</p>}
            </div>
            {!tieredSelectionCoversVfsBlobs && (
              <div role="alert" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
                <Warning size={16} className="mt-0.5 shrink-0 text-warning" aria-hidden />
                <div>
                  <p>{t('data:governance.tiered_backup_vfs_blobs_missing_warning')}</p>
                  {assetAvailable('vfs_blobs') && <p>{t(includeAssets
                    ? 'data:governance.tiered_backup_select_originals'
                    : 'data:governance.tiered_backup_assets_disabled_warning')}</p>}
                </div>
              </div>
            )}
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-3">
              {BACKUP_TIERS.map((tier) => (
                <div
                  key={tier.value}
                  className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                    selectedTiers.includes(tier.value)
                      ? 'border-primary/50 bg-primary/5'
                      : 'border-border/60 hover:border-border hover:bg-[color:var(--sidebar-quiet-hover)]'
                  }`}
                  onClick={() => handleTierToggle(tier.value)}
                >
                  <Checkbox
                    disabled={scopeLocked}
                    aria-label={tier.label}
                    checked={selectedTiers.includes(tier.value)}
                    onClick={(e) => e.stopPropagation()}
                    onCheckedChange={() => handleTierToggle(tier.value)}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-sm text-foreground">{tier.label}</div>
                    <div className="text-xs text-muted-foreground">{tier.desc}</div>
                  </div>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-between py-2">
              <div className="space-y-0.5">
                <Label className="text-sm font-medium text-foreground">
                  {t('data:governance.include_assets')}
                </Label>
                <p className="text-xs text-muted-foreground">
                  {t('data:governance.include_assets_desc')}
                </p>
              </div>
              <Switch
                disabled={scopeLocked}
                checked={includeAssets}
                onCheckedChange={setIncludeAssets}
                aria-label={t('data:governance.include_assets')}
              />
            </div>

            {includeAssets && (
              <div className="space-y-3">
                <Label className="text-sm font-medium text-foreground">
                  {t('data:governance.select_asset_types')} ({effectiveAssets.length}/{availableAssets.length})
                </Label>
                <Label className="flex items-center min-h-[var(--touch-target-size)] gap-2 cursor-pointer text-sm">
                  <Checkbox
                    checked={availableAssets.length > 0 && effectiveAssets.length === availableAssets.length}
                    disabled={scopeLocked || !availableAssets.length}
                    onCheckedChange={(all) => setSelectedAssetTypes(all ? ASSET_TYPES.map(a => a.value) : [])}
                  />
                  {t('data:governance.all_asset_types')}
                </Label>
                <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-2">
                  {ASSET_TYPES.map((asset) => (
                    <div
                      key={asset.value}
                      className={`flex items-center gap-2 p-2 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)] rounded-md border cursor-pointer transition-colors ${
                        effectiveAssets.includes(asset.value)
                          ? 'border-primary/50 bg-primary/5'
                          : 'border-border/60 hover:border-border hover:bg-[color:var(--sidebar-quiet-hover)]'
                      }`}
                      onClick={() => handleAssetTypeToggle(asset.value)}
                    >
                      <Checkbox
                        aria-label={asset.label}
                        disabled={scopeLocked || !assetAvailable(asset.value)}
                        checked={effectiveAssets.includes(asset.value)}
                        onClick={(e) => e.stopPropagation()}
                        onCheckedChange={() => handleAssetTypeToggle(asset.value)}
                      />
                      {asset.icon}
                      <span className="min-w-0 text-sm text-foreground [overflow-wrap:anywhere]">{asset.label}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 shrink-0 h-9">
            <Label className="text-sm text-muted-foreground whitespace-nowrap">
              {t('data:governance.compression_level')}
            </Label>
            <AppSelect
              ariaLabel={t('data:governance.compression_level')}
              value={String(compressionLevel)}
              onValueChange={(v) => setCompressionLevel(Number(v))}
              options={[
                { value: '0', label: '0', description: t('data:governance.compression_none') },
                { value: '1', label: '1', description: t('data:governance.compression_fast') },
                { value: '3', label: '3', description: t('data:governance.compression_light') },
                { value: '6', label: '6', description: t('data:governance.compression_balanced') },
                { value: '9', label: '9', description: t('data:governance.compression_max') },
              ]}
              className="w-20"
              width={180}
              variant="outline"
              size="sm"
              disabled={loading || isBackupRunning}
            />
          </div>
          {triggerCreateLocalBackup && (
            <DsButton
              variant="outline"
              size="sm"
              onClick={triggerCreateLocalBackup}
              disabled={loading || isBackupRunning}
              className="rounded-xl border-border/70 bg-background/60 px-4 font-medium text-foreground hover:bg-background/90"
            >
              {isBackupRunning && currentJobOperation === 'backup' ? (
                <CircleNotch size={16} className="mr-2 animate-spin" />
              ) : (
                <Shield className="h-4 w-4 mr-2" />
              )}
              {t('data:governance.create_restore_point')}
            </DsButton>
          )}
          <DsButton
            variant="primary"
            size="sm"
            onClick={handleBackupAndExport}
            disabled={scopeLocked || (useTieredBackup && (!selectedTiers.length || emptyMobileSelection))}
            className="rounded-xl border-primary/40 bg-primary/15 px-4 font-medium text-primary hover:bg-primary/25"
          >
            {isBackupRunning && currentJobOperation === 'zip_export' ? (
              <CircleNotch size={16} className="mr-2 animate-spin" />
            ) : (
              <Archive className="h-4 w-4 mr-2" />
            )}
            {t('data:governance.export_backup')}
          </DsButton>
          <DsButton
            variant="outline"
            size="sm"
            onClick={() => {
              setResumeImportJobId(null);
              setShowImportPasswordDialog(true);
            }}
            disabled={loading || isBackupRunning}
            className="rounded-xl border-border/70 bg-background/60 px-4 text-foreground hover:bg-background/90"
          >
            <Upload className="h-4 w-4 mr-1.5" />
            {t('data:governance.import_button')}
          </DsButton>
        </div>
        </div>
      </section>

      {/* 后台调度只由桌面主进程提供（手机 WebUI 连接桌面宿主时仍显示）。 */}
      {!isNativeMobile && <section className="min-w-0">
        <GroupTitle
          title={t('data:governance.backup_settings')}
          description={t('data:governance.backup_settings_desc')}
        />

        {configLoading ? (
          <div className="flex items-center justify-center gap-2 rounded-2xl bg-muted py-4 text-muted-foreground">
            <CircleNotch size={16} className="animate-spin" />
            {t('common:status.loading')}
          </div>
        ) : configLoadError ? (
          <div role="alert" className="flex items-center justify-between gap-3 rounded-md border border-destructive/30 bg-destructive/5 p-3">
            <div className="min-w-0 text-sm text-destructive">
              {t('data:governance.backup_config_load_failed')}: {configLoadError}
            </div>
            <DsButton
              variant="outline"
              size="sm"
              onClick={() => void loadBackupConfig(true)}
            >
              <ArrowClockwise size={14} className="mr-1.5" />
              {t('common:actions.retry')}
            </DsButton>
          </div>
        ) : backupConfig ? (
          <div className="space-y-5 rounded-2xl bg-muted px-4 py-4">
            {/* 自动备份开关 */}
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label className="text-sm font-medium text-foreground">
                  {t('data:governance.auto_backup')}
                </Label>
                <p className="text-xs text-muted-foreground">
                  {t('data:governance.auto_backup_desc')}
                </p>
              </div>
              <Switch
                aria-label={t('data:governance.auto_backup')}
                checked={backupConfig.autoBackupEnabled}
                onCheckedChange={(checked) => updateConfigField('autoBackupEnabled', checked)}
                disabled={configSaving}
              />
            </div>

            {backupConfig.autoBackupEnabled && (
              <AutoBackupStatusLine
                intervalHours={backupConfig.autoBackupIntervalHours}
                onSnapshot={onAutomaticSnapshot}
              />
            )}

            {/* 自动备份间隔（仅在自动备份启用时显示） */}
            {backupConfig.autoBackupEnabled && (
              <div className="flex flex-wrap items-center justify-between gap-2 pl-4 border-l-2 border-border/40">
                <div className="space-y-0.5">
                  <Label className="text-sm font-medium text-foreground">
                    {t('data:governance.auto_backup_interval')}
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    {t('data:governance.auto_backup_interval_desc')}
                  </p>
                </div>
                <div className="w-40 max-w-full">
                  <AppSelect
                    className="w-full min-w-0"
                    ariaLabel={t('data:governance.auto_backup_interval')}
                    value={String(backupConfig.autoBackupIntervalHours)}
                    onValueChange={(v) => updateConfigField('autoBackupIntervalHours', Number(v))}
                    options={[
                      { value: '6', label: t('data:governance.interval_6h') },
                      { value: '12', label: t('data:governance.interval_12h') },
                      { value: '24', label: t('data:governance.interval_24h') },
                      { value: '48', label: t('data:governance.interval_48h') },
                      { value: '72', label: t('data:governance.interval_72h') },
                    ]}
                    variant="outline"
                    size="sm"
                    disabled={configSaving}
                  />
                </div>
              </div>
            )}

            {/* 最大备份保留数 */}
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label htmlFor={retentionId} className="text-sm font-medium text-foreground">
                  {t('data:governance.max_backup_count')}
                </Label>
                <p id={`${retentionId}-hint`} className="text-xs text-muted-foreground">
                  {t('data:governance.max_backup_count_desc')}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Input
                  id={retentionId}
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  aria-describedby={`${retentionId}-hint`}
                  aria-invalid={retentionInvalid && retentionDraft !== null}
                  className="w-20 h-8 [@media(pointer:coarse)]:h-[var(--touch-target-size)] text-sm"
                  value={retentionDraft ?? String(backupConfig.maxBackupCount ?? '')}
                  placeholder={t('data:governance.max_backup_count_unlimited')}
                  readOnly={configSaving}
                  onChange={(e) => {
                    setRetentionDraft(e.currentTarget.value);
                    setRetentionInvalid(!e.currentTarget.validity.valid);
                  }}
                  onBlur={(e) => commitRetention(e.currentTarget)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.currentTarget.blur();
                    } else if (e.key === 'Escape') {
                      e.stopPropagation();
                      setRetentionDraft(null);
                      setRetentionInvalid(false);
                    }
                  }}
                />
              </div>
            </div>
            {retentionInvalid && (
              <p role="alert" className="text-xs text-destructive">{t('data:governance.max_backup_count_invalid')}</p>
            )}
            {confirmRetention !== null && (
              <DsAlertDialog
                open
                onOpenChange={(open) => { if (!open) setConfirmRetention(null); }}
                title={t('data:governance.max_backup_count_confirm_title', { count: confirmRetention })}
                description={t('data:governance.max_backup_count_confirm_desc')}
                confirmText={t('data:governance.max_backup_count_confirm')}
                cancelText={t('common:actions.cancel')}
                disabled={configSaving}
                onConfirm={() => {
                  updateConfigField('maxBackupCount', confirmRetention);
                  setConfirmRetention(null);
                }}
              />
            )}

            {failedConfig && (
              <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-foreground">
                <span>{t('data:governance.backup_config_reverted')}</span>
                <DsButton variant="outline" size="sm" disabled={configSaving} onClick={() => void saveBackupConfig(failedConfig)}>
                  {t('common:actions.retry')}
                </DsButton>
              </div>
            )}
            {/* 保存指示器 */}
            {configSaving && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <CircleNotch size={12} className="animate-spin" />
                {t('common:status.saving')}
              </div>
            )}
          </div>
        ) : null}
      </section>}

      {/* 备份列表 */}
      <section className="min-w-0 [container-type:inline-size]">
        <GroupTitle
          title={t('data:governance.backup_list')}
          description={t('data:governance.backup_list_desc')}
        />

        {restoreBlockedNotice && (
          <div
            ref={restoreBlockedAlertRef}
            tabIndex={-1}
            role="alert"
            aria-live="assertive"
            aria-atomic="true"
            data-testid="restore-blocked-not-replaced-alert"
            className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive focus:outline-none focus:ring-2 focus:ring-destructive/40"
          >
            <span>{restoreBlockedNotice}</span>
            {onDismissRestoreBlockedNotice && (
              <DsButton type="button" variant="outline" size="sm" onClick={onDismissRestoreBlockedNotice}>
                {t('common:actions.close')}
              </DsButton>
            )}
          </div>
        )}
        {managedSyncPendingNotice && (
          <p
            role="alert"
            data-testid="managed-sync-pending-restore-alert"
            className="mb-3 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs font-medium text-warning"
          >
            {managedSyncPendingNotice}
          </p>
        )}
        {listError}
        {backups.some(backup => verificationOf(backup) === 'failed' && !backup.anki_media_missing) && (
          <p role="status" className="flex items-start gap-2 rounded-lg bg-destructive/10 p-3 text-xs text-destructive">
            <Warning size={16} className="mt-0.5 shrink-0" />
            {backups.some(backup => backup.recovery_kind === 'damaged' && !backup.anki_media_missing)
              ? t('data:governance.damaged_backup_notice')
              : t('data:governance.failed_backup_notice')}
          </p>
        )}

        {/* 容器宽 >= 700px：宽表；< 700px（含窄设置窗与移动端）：下方卡片列表，确保「恢复」「删除」列永不溢出裁切 */}
        <div className="hidden [@container_(min-width:700px)]:block">
        <CustomScrollArea
          orientation="horizontal"
          fullHeight={false}
          className="rounded-2xl bg-muted"
        >
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent border-border/40">
                <TableHead className="h-10 whitespace-nowrap min-w-[120px]">{t('data:governance.backup_time')}</TableHead>
                <TableHead className="h-10 whitespace-nowrap min-w-[60px]">{t('data:governance.backup_type')}</TableHead>
                <TableHead className="h-10 whitespace-nowrap min-w-[70px]">{t('data:governance.backup_size')}</TableHead>
                <TableHead className="h-10 whitespace-nowrap min-w-[60px]">{t('data:governance.databases')}</TableHead>
                <TableHead className="h-10 whitespace-nowrap min-w-[80px]">{t('data:governance.verification_status')}</TableHead>
                <TableHead className="h-10 text-right whitespace-nowrap min-w-[120px]">{t('common:actions.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {backups.map((backup) => {
                const ariaTime = snapshotAriaLabels.get(backup.path) ?? formatTimestamp(backup.created_at);
                const sourceName = snapshotDisplayNames?.[backup.path];
                const rawName = extractSnapshotName(backup.path);
                return (
                <TableRow key={backup.path} className={settingsQuietTableRowClassName}>
                  <TableCell className="font-medium py-3">
                    <div className="min-w-0 space-y-0.5">
                      {sourceName ? (
                        <>
                          <div data-testid="backup-row-source-name" className="text-sm font-medium text-foreground break-all">
                            {sourceName}
                          </div>
                          <div className="text-xs font-normal text-muted-foreground whitespace-nowrap">
                            {ariaTime}
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="whitespace-nowrap">{ariaTime}</div>
                          <div data-testid="backup-row-snapshot-id" className="font-mono text-2xs font-normal text-muted-foreground break-all">
                            {rawName}
                          </div>
                        </>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="py-3">
                    {renderBackupTypeBadge(backup)}
                    {archiveNotice(backup)}
                    {backup.anki_media_missing && (
                      <p className="mt-1 text-xs text-destructive" title={t('data:governance.anki_media_missing')}>
                        {t('data:governance.anki_media_missing_short')}
                      </p>
                    )}
                  </TableCell>
                  <TableCell className="py-3 font-mono text-xs whitespace-nowrap">{formatBytes(backup.size)}</TableCell>
                  <TableCell className="py-3">
                    <span className="text-xs text-muted-foreground whitespace-nowrap">
                      {backup.databases.length}{' '}
                      {t('data:governance.databases_count')}
                    </span>
                  </TableCell>
                  <TableCell className="py-3">{renderVerificationBadge(backup)}</TableCell>
                  <TableCell className="text-right py-3">
                    <div className="flex justify-end gap-1">
                      <DsButton
                        variant="ghost"
                        size="sm"
                        iconOnly
                        className="lg:h-7 lg:w-7"
                        onClick={() => onVerifyBackup(backup.path)}
                        disabled={listBusy}
                        title={t('data:governance.verify')}
                        aria-label={resolveSnapshotActionAriaLabel(
                          'data:governance.verify_snapshot_aria',
                          'data:governance.verify',
                          ariaTime,
                        )}
                      >
                        <Shield className="h-3.5 w-3.5" />
                      </DsButton>
                      <DsButton
                        variant="ghost"
                        size="sm"
                        iconOnly
                        className="lg:h-7 lg:w-7"
                        onClick={() => {
                          setSelectedSnapshot(backup);
                          setActionType('export');
                        }}
                        disabled={listBusy}
                        title={t('data:governance.export_zip')}
                        aria-label={resolveSnapshotActionAriaLabel(
                          'data:governance.export_zip_snapshot_aria',
                          'data:governance.export_zip',
                          ariaTime,
                        )}
                      >
                        <FileArrowDown size={14} />
                      </DsButton>
                      <DsButton
                        variant="ghost"
                        size="sm"
                        className="lg:h-7 gap-1 px-2 whitespace-nowrap shrink-0"
                        data-backup-restore-id={backup.path}
                        onClick={(e) => handleRestoreClick(backup, e.currentTarget)}
                        disabled={listBusy || !canRestore(backup)}
                        title={restoreHint(backup)}
                        aria-label={resolveSnapshotActionAriaLabel(
                          'data:governance.restore_snapshot_aria',
                          'data:governance.restore',
                          ariaTime,
                        )}
                      >
                        <ArrowCounterClockwise size={14} className="shrink-0" />
                        <span>{t('data:governance.restore')}</span>
                      </DsButton>
                      <DsButton
                        variant="ghost"
                        size="sm"
                        iconOnly
                        className="lg:h-7 lg:w-7 text-destructive hover:text-destructive hover:bg-destructive/10"
                        onClick={() => {
                          setSelectedSnapshot(backup);
                          setActionType('delete');
                        }}
                        disabled={listBusy}
                        title={t('common:actions.delete')}
                        aria-label={resolveSnapshotActionAriaLabel(
                          'data:governance.delete_snapshot_aria',
                          'common:actions.delete',
                          ariaTime,
                        )}
                      >
                        <Trash size={14} />
                      </DsButton>
                    </div>
                  </TableCell>
                </TableRow>
                );
              })}
              {!listError && backups.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="text-center text-muted-foreground py-8">
                    {loading ? (
                      <div className="flex items-center justify-center gap-2">
                        <CircleNotch size={16} className="animate-spin" />
                        {t('common:status.loading')}
                      </div>
                    ) : (
                      t('data:governance.no_backups')
                    )}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CustomScrollArea>
        </div>

        {/* 容器宽 < 700px：卡片列表（信息与动作同上表；动作按钮走 DsButton icon 契约） */}
        <div className="space-y-2 rounded-2xl bg-muted p-4 [@container_(min-width:700px)]:hidden">
          {backups.map((backup) => (
            <div
              key={backup.path}
              className="rounded-md border border-border/40 bg-background/50 p-3 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  {snapshotDisplayNames?.[backup.path] ? (
                    <>
                      <div className="text-sm font-medium text-foreground break-all">
                        {snapshotDisplayNames[backup.path]}
                      </div>
                      <span className="block text-xs text-muted-foreground">{snapshotAriaLabels.get(backup.path)}</span>
                    </>
                  ) : (
                    <>
                      <span className="block text-sm font-medium">{snapshotAriaLabels.get(backup.path)}</span>
                      <span className="block font-mono text-2xs text-muted-foreground break-all">
                        {extractSnapshotName(backup.path)}
                      </span>
                    </>
                  )}
                </div>
                {renderBackupTypeBadge(backup)}
              </div>
              {archiveNotice(backup)}
              {backup.anki_media_missing && (
                <p className="text-xs leading-relaxed text-destructive">{t('data:governance.anki_media_missing')}</p>
              )}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="font-mono text-xs text-muted-foreground">{formatBytes(backup.size)}</span>
                <span className="text-xs text-muted-foreground">
                  {backup.databases.length} {t('data:governance.databases_count')}
                </span>
                {renderVerificationBadge(backup)}
              </div>
              <div className="flex flex-wrap items-center gap-1 border-t border-border/40 pt-1.5">
                {(() => {
                  const ariaTime = snapshotAriaLabels.get(backup.path) ?? formatTimestamp(backup.created_at);
                  return (
                    <>
                <DsButton
                  variant="ghost"
                  size="icon"
                  onClick={() => onVerifyBackup(backup.path)}
                  disabled={listBusy}
                  aria-label={resolveSnapshotActionAriaLabel(
                    'data:governance.verify_snapshot_aria',
                    'data:governance.verify',
                    ariaTime,
                  )}
                >
                  <Shield className="h-4 w-4" />
                </DsButton>
                <DsButton
                  variant="ghost"
                  size="icon"
                  onClick={() => {
                    setSelectedSnapshot(backup);
                    setActionType('export');
                  }}
                  disabled={listBusy}
                  aria-label={resolveSnapshotActionAriaLabel(
                    'data:governance.export_zip_snapshot_aria',
                    'data:governance.export_zip',
                    ariaTime,
                  )}
                >
                  <FileArrowDown size={16} />
                </DsButton>
                <DsButton
                  variant="ghost"
                  size="sm"
                  className="gap-1 px-2 whitespace-nowrap shrink-0"
                  data-backup-restore-id={backup.path}
                  onClick={(e) => handleRestoreClick(backup, e.currentTarget)}
                  disabled={listBusy || !canRestore(backup)}
                  title={restoreHint(backup)}
                  aria-label={resolveSnapshotActionAriaLabel(
                    'data:governance.restore_snapshot_aria',
                    'data:governance.restore',
                    ariaTime,
                  )}
                >
                  <ArrowCounterClockwise size={16} className="shrink-0" />
                  <span>{t('data:governance.restore')}</span>
                </DsButton>
                <div className="flex-1" />
                <DsButton
                  variant="ghost"
                  size="icon"
                  className="text-destructive hover:text-destructive hover:bg-destructive/10"
                  onClick={() => {
                    setSelectedSnapshot(backup);
                    setActionType('delete');
                  }}
                  disabled={listBusy}
                  aria-label={resolveSnapshotActionAriaLabel(
                    'data:governance.delete_snapshot_aria',
                    'common:actions.delete',
                    ariaTime,
                  )}
                >
                  <Trash size={16} />
                </DsButton>
                    </>
                  );
                })()}
              </div>
            </div>
          ))}
          {!listError && backups.length === 0 && (
            <div className="rounded-md border border-border/40 py-8 text-center text-muted-foreground">
              {loading ? (
                <div className="flex items-center justify-center gap-2">
                  <CircleNotch size={16} className="animate-spin" />
                  {t('common:status.loading')}
                </div>
              ) : (
                t('data:governance.no_backups')
              )}
            </div>
          )}
        </div>
      </section>

      {/* 确认对话框 */}
      {(() => {
        const selectedBackupInfo = selectedSnapshot;
        const snapshotName = selectedBackup
          ? formatSnapshotDisplayName(selectedBackup, snapshotDisplayNames?.[selectedBackup])
          : '-';
        const snapshotTime = selectedBackupInfo
          ? snapshotAriaLabels.get(selectedBackupInfo.path) ?? formatTimestamp(selectedBackupInfo.created_at)
          : '-';
        const listSep = i18n?.language?.startsWith('zh') ? '、' : ', ';
        const coveredDbsText =
          selectedBackupInfo && selectedBackupInfo.databases.length > 0
            ? selectedBackupInfo.databases
                .map((dbId) => getDatabaseDisplayName(dbId, t))
                .join(listSep)
            : t('data:governance.legacy_unknown');
        return (
          <DsAlertDialog
            open={Boolean(selectedBackup && actionType)}
            onOpenChange={() => {
              if (checkingRestore) onCancelRestorePreflight?.();
              else if (isActionRunning) return;
              setSelectedSnapshot(null);
              setActionType(null);
            }}
            title={
              actionType === 'delete'
                ? t('data:governance.confirm_delete')
                : actionType === 'export'
                ? t('data:governance.confirm_export')
                : t('data:governance.confirm_restore_title')
            }
            description={
              actionType === 'delete'
                ? t('data:governance.delete_warning')
                : actionType === 'export'
                ? encryptionPassword
                  ? currentSnapshot && !isRestorableBackup(currentSnapshot)
                    ? t('data:governance.export_incomplete_snapshot_encrypted_warning', { level: compressionLevel })
                    : t('data:governance.export_warning_encrypted', { level: compressionLevel })
                  : t('data:governance.export_warning', { level: compressionLevel })
                : t('data:governance.restore_warning')
            }
            confirmText={
              actionType === 'delete'
                ? t('common:actions.delete')
                : actionType === 'export'
                ? t('data:governance.export')
                : t('data:governance.restore')
            }
            cancelText={t('common:actions.cancel')}
            // [R10-ux] 恢复会用备份覆盖当前数据槽（重启后切换），与云端恢复
            // （CloudStorageSection warning）、库级冲突覆盖（SyncTab warning/danger）
            // 同级，不能用 primary；导出不改动数据保持 primary。
            confirmVariant={
              actionType === 'delete'
                ? 'danger'
                : actionType === 'restore'
                ? 'warning'
                : 'primary'
            }
            onConfirm={handleAction}
            loading={isActionRunning && !checkingRestore}
            disabled={isActionRunning || listBusy || !currentSnapshot
              || (actionType === 'restore' && (!canRestore(currentSnapshot) || !canConfirmRestoreWithGuard(effectiveRestoreGuard, pendingOverwriteAck)))}
          >
            {selectedBackup && (
              <div
                data-testid={`backup-${actionType}-confirm-details`}
                className="space-y-1.5 text-xs text-muted-foreground"
              >
                <p className="font-medium text-foreground">
                  {t('data:governance.restore_dialog_snapshot_info', {
                    name: snapshotName,
                    time: snapshotTime,
                  })}
                </p>
                {checkingRestore && (
                  <p role="status" className="flex items-center gap-2">
                    <CircleNotch size={14} className="animate-spin" />
                    {t('data:governance.backup_stage_prepare')}
                  </p>
                )}
                {(!currentSnapshot || listError) && (
                  <p role="alert" className="text-destructive">{t('data:backup_import.error_get_backup_info')}</p>
                )}
                {actionType === 'export' && currentSnapshot && !isRestorableBackup(currentSnapshot) && (
                  <p role="alert" className="text-warning font-medium">
                    {t('data:governance.export_incomplete_snapshot_warning')}
                  </p>
                )}
                {actionType === 'restore' && (
                  <>
                    <p>
                      {t('data:governance.restore_dialog_covered_dbs', {
                        databases: coveredDbsText,
                      })}
                    </p>
                    <RestoreSyncGuardNotice
                      guard={effectiveRestoreGuard}
                      pendingAckChecked={pendingOverwriteAck}
                      onPendingAckChange={setPendingOverwriteAck}
                      onRecheck={onRecheckRestoreSyncGuard}
                    />
                    <p data-testid="restore-unconfirmed-and-managed-notice" className="text-warning font-medium">
                      {t('data:governance.restore_dialog_unconfirmed_edits_and_managed_notice')}
                    </p>
                    <p>{t('data:governance.restore_plugin_scope')} {t('data:governance.restore_plugin_guidance')}</p>
                    <p>{t('data:governance.restore_dialog_safety_backup_notice')}</p>
                    <p>{t('data:governance.restore_dialog_reload_notice')}</p>
                    <p className="text-warning font-medium">
                      {t('data:governance.restore_save_work_warning')}
                    </p>
                  </>
                )}
              </div>
            )}
          </DsAlertDialog>
        );
      })()}

      {/* 导入 ZIP：新导入可留空；密封敏感材料包的续传必须重新输入密码 */}
      <BackupImportDialog
        open={showImportPasswordDialog}
        onOpenChange={(open) => {
          setShowImportPasswordDialog(open);
          if (!open) setResumeImportJobId(null);
        }}
        progressPanel={progressPanel}
        resumeImportJobId={resumeImportJobId}
        onImportZip={onImportZip}
        onResumeJob={onResumeJob}
      />

      {/* Task 3: 恢复完成后重启提示对话框（强制重启，不展示无效关闭按钮与遮罩点击） */}
      <DsDialog open={showRestartDialog} aria-label={t('data:governance.restore_complete_title')} onOpenChange={() => undefined} showClose={false} closeOnOverlay={false}>
        <DsDialogHeader>
          <DsDialogTitle className="flex items-center gap-2">
            <CheckCircle size={20} className="text-success" />
            {t('data:governance.restore_complete_title')}
          </DsDialogTitle>
          <DsDialogDescription>{t('data:governance.restore_complete_desc')}</DsDialogDescription>
          <p className="text-sm font-medium text-warning">{t('data:governance.restore_save_work_warning')}</p>
        </DsDialogHeader>
        <DsDialogFooter>
          <DsButton variant="primary" size="sm" onClick={onRestartNow}>
            <ArrowCounterClockwise size={16} className="mr-2" />
            {t('data:governance.restart_now')}
          </DsButton>
        </DsDialogFooter>
      </DsDialog>

      {/* 导入完成后提示恢复对话框 */}
      <DsDialog open={showRestorePromptDialog} aria-label={t('data:governance.import_complete_title')} onOpenChange={(open) => { if (!open) onRestoreLater?.(); }}>
        <DsDialogHeader>
          <DsDialogTitle className="flex items-center gap-2">
            <Archive className="h-5 w-5 text-primary" />
            {t('data:governance.import_complete_title')}
          </DsDialogTitle>
          <DsDialogDescription>{t('data:governance.import_complete_desc')}</DsDialogDescription>
          <p>{t('data:governance.restore_plugin_scope')} {t('data:governance.restore_plugin_guidance')}</p>
          <p className="text-sm font-medium text-warning">{t('data:governance.restore_save_work_warning')}</p>
        </DsDialogHeader>
        <DsDialogFooter>
          <DsButton variant="ghost" size="sm" onClick={onRestoreLater}>
            {t('data:governance.restore_later')}
          </DsButton>
          <DsButton variant="primary" size="sm" onClick={onRestoreNow}>
            <ArrowCounterClockwise size={16} className="mr-2" />
            {t('data:governance.restore_now')}
          </DsButton>
        </DsDialogFooter>
      </DsDialog>

      {/* Task 4: 备份验证结果详细对话框 */}
      <DsDialog open={showVerifyDialog} aria-label={t('data:governance.verify_result_title')} onOpenChange={(open) => { if (!open) onCloseVerifyDialog?.(); }} maxWidth="max-w-md">
        <DsDialogHeader>
          <DsDialogTitle className="flex items-center gap-2">
            <Shield className="h-5 w-5" />
            {t('data:governance.verify_result_title')}
          </DsDialogTitle>
          <DsDialogDescription>
            {verifyResult?.is_valid
              ? t('data:governance.verify_result_passed')
              : t('data:governance.verify_result_failed')}
          </DsDialogDescription>
        </DsDialogHeader>
        <DsDialogBody>
          {verifyResult && (
            <div className="min-w-0 space-y-3 [overflow-wrap:anywhere]">
              {verifyResult.snapshotId && <p className="text-sm font-medium">{verifyResult.snapshotId}</p>}
              {/* 总体状态 */}
              <div className={`flex items-center gap-2 p-2 rounded-md ${
                verifyResult.is_valid
                  ? 'bg-success/10 text-success'
                  : 'bg-destructive/10 text-destructive'
              }`}>
                {verifyResult.is_valid ? (
                  <CheckCircle size={16} />
                ) : (
                  <XCircle className="h-4 w-4" />
                )}
                <span className="font-medium text-sm">
                  {verifyResult.is_valid
                    ? t('data:governance.verify_overall_pass')
                    : t('data:governance.verify_overall_fail')}
                </span>
              </div>
              {verifyResult.is_valid && (() => {
                const verifiedBackup = verifyResult.snapshotId
                  ? backups.find((item) => item.path === verifyResult.snapshotId)
                  : undefined;
                return verifiedBackup && !isRestorableBackup(verifiedBackup) ? (
                  <p role="alert" className="text-xs font-medium text-warning">
                    {t('data:governance.verify_incomplete_not_restorable_notice')}
                  </p>
                ) : null;
              })()}

              {/* 数据库验证列表 */}
              {verifyResult.databases_verified && verifyResult.databases_verified.length > 0 && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-foreground">
                    {t('data:governance.verify_databases_title')}
                  </div>
                  <div className="rounded-md border border-border/40 divide-y divide-border/40">
                    {verifyResult.databases_verified.map((db) => (
                      <div key={db.id} className="px-3 py-2">
                        <div className="flex items-center justify-between">
                          <span className="text-sm text-foreground">
                            {getDatabaseDisplayName(db.id, t)}
                          </span>
                          <div className="flex items-center gap-1.5">
                            {db.is_valid ? (
                              <>
                                <CheckCircle size={14} className="text-success" />
                                <span className="text-xs text-success">
                                  {t('data:governance.verify_db_pass')}
                                </span>
                              </>
                            ) : (
                              <>
                                <XCircle className="h-3.5 w-3.5 text-destructive" />
                                <span className="text-xs text-destructive">
                                  {t('data:governance.verify_db_fail')}
                                </span>
                              </>
                            )}
                          </div>
                        </div>
                        {!db.is_valid && db.error && (
                          <div className="mt-1 ml-0.5 text-xs text-destructive/80 bg-destructive/5 rounded px-2 py-1">
                            {db.error}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 错误详情 */}
              {verifyResult.errors && verifyResult.errors.length > 0 && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-destructive">
                    {t('data:governance.verify_errors_title')}
                  </div>
                  <div className="bg-destructive/5 rounded-md p-2 space-y-1">
                    {verifyResult.errors.map((err, idx) => (
                      <div key={idx} className="text-xs text-destructive flex items-start gap-1.5">
                        <XCircle className="h-3 w-3 mt-0.5 shrink-0" />
                        <span>{err}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 数据库级别错误详情 */}
              {verifyResult.databases_verified?.some(db => !db.is_valid && db.error) && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-destructive">
                    {t('data:governance.verify_db_errors_title')}
                  </div>
                  <div className="bg-destructive/5 rounded-md p-2 space-y-1">
                    {verifyResult.databases_verified
                      .filter(db => !db.is_valid && db.error)
                      .map((db) => (
                        <div key={db.id} className="text-xs text-destructive flex items-start gap-1.5">
                          <XCircle className="h-3 w-3 mt-0.5 shrink-0" />
                          <span><strong>{getDatabaseDisplayName(db.id, t)}:</strong> {db.error}</span>
                        </div>
                      ))}
                  </div>
                </div>
              )}
            </div>
          )}

        </DsDialogBody>
        <DsDialogFooter>
          <DsButton variant="outline" size="sm" onClick={onCloseVerifyDialog}>
            {t('common:actions.close')}
          </DsButton>
        </DsDialogFooter>
      </DsDialog>
    </div>
  );
};
