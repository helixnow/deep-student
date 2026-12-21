import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  CheckCircle,
  CircleNotch,
  ClockCounterClockwise,
  Download,
  Trash,
  Upload,
  WarningCircle,
  XCircle,
} from '@phosphor-icons/react';
import { ScrollArea } from '@/components/ui/scroll-area';
import { DsButton } from '@/components/ui/DsButton';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import * as cloudApi from '@/utils/cloudStorageApi';
import type { SyncOpProgress } from './types';

interface SyncStatusAndHistoryCardProps {
  credentialState: 'checking' | 'ready' | 'unavailable';
  historyErrorCode?: string;
  syncStatus: cloudApi.SyncStatus | null;
  effectiveDeviceLastSyncTime: string | null;
  downloading: boolean;
  uploading: boolean;
  restoreVersionId: string | null;
  opProgress: SyncOpProgress | null;
  setOpProgress: React.Dispatch<React.SetStateAction<SyncOpProgress | null>>;
  retryFailedOperation: () => void;
  requestBackupAndUpload: () => void;
  openRestoreConfirm: (versionId: string, action?: 'restore' | 'import') => void;
  showHistory: boolean;
  setShowHistory: (show: boolean) => void;
  versions: cloudApi.BackupVersion[];
  historyState: 'idle' | 'loading' | 'ready' | 'failed';
  historyRoot: string;
  retryHistory: () => void;
  currentDeviceId: string | null;
  deletingVersionId: string | null;
  confirmingDeleteVersionId: string | null;
  setConfirmingDeleteVersionId: (versionId: string | null) => void;
  setPendingDeleteVersionId: (versionId: string | null) => void;
  openDeleteConfirm: (versionId: string) => void;
  handleDeleteVersion: () => Promise<void>;
}

export const SyncStatusAndHistoryCard: React.FC<SyncStatusAndHistoryCardProps> = ({
  credentialState,
  historyErrorCode,
  syncStatus,
  effectiveDeviceLastSyncTime,
  downloading,
  uploading,
  restoreVersionId,
  opProgress,
  setOpProgress,
  retryFailedOperation,
  requestBackupAndUpload,
  openRestoreConfirm,
  showHistory,
  setShowHistory,
  versions,
  historyState,
  historyRoot,
  retryHistory,
  currentDeviceId,
  deletingVersionId,
  confirmingDeleteVersionId,
  setConfirmingDeleteVersionId,
  setPendingDeleteVersionId,
  openDeleteConfirm,
  handleDeleteVersion,
}) => {
  const { t } = useTranslation(['cloudStorage', 'common', 'data']);
  const { isSmallScreen } = useBreakpoint();
  const syncBusy = useGlobalSyncStore(state => state.isSyncing);
  const maintenance = useSystemStatusStore(state => state.maintenanceMode);
  const busy = uploading || downloading || deletingVersionId !== null || syncBusy || maintenance;
  const versionIdPrefix = React.useId();
  const historyRef = React.useRef<HTMLDivElement>(null);
  const focusHistory = () => historyRef.current?.focus({ preventScroll: true });
  const transferPercent = opProgress && opProgress.bytesTotal > 0
    ? Math.min(100, Math.max(0, opProgress.bytesDone / opProgress.bytesTotal * 100))
    : undefined;

  React.useEffect(() => {
    if (!isSmallScreen && confirmingDeleteVersionId) {
      setConfirmingDeleteVersionId(null);
      setPendingDeleteVersionId(null);
    }
  }, [isSmallScreen, confirmingDeleteVersionId, setConfirmingDeleteVersionId, setPendingDeleteVersionId]);

  if (!syncStatus && !opProgress && !deletingVersionId && historyState === 'idle') return null;
  return (
    <div
      ref={historyRef}
      data-cloud-backup-history
      role="group"
      aria-label={t('cloudStorage:history.title')}
      tabIndex={-1}
      className="min-w-0 space-y-3 focus-visible:ring-2 focus-visible:ring-ring"
    >
      {syncStatus && (
        <div className="border-t border-border/40 pt-4 space-y-3">
          <h4 className="font-medium flex items-center gap-2">
            {historyState === 'loading' ? (
              <CircleNotch size={16} className="text-muted-foreground motion-safe:animate-spin" aria-hidden />
            ) : syncStatus.connected ? (
              <CheckCircle size={16} className="text-success" />
            ) : (
              <XCircle size={16} className="text-destructive" />
            )}
            {t('cloudStorage:status.title')}
          </h4>
          <div className="grid grid-cols-2 [@container_(min-width:620px)]:grid-cols-4 gap-4 text-sm">
            <div>
              <span className="text-muted-foreground">{t('cloudStorage:status.cloudVersions')}:</span>
              <span className="ml-2 font-medium">
                {historyState === 'ready' ? versions.length : '—'}
              </span>
            </div>
            <div className="min-w-0 [overflow-wrap:anywhere]" data-testid="cloud-device-last-sync">
              <span className="text-muted-foreground">{t('cloudStorage:status.lastSync')}:</span>
              <span className="ml-2 font-medium">
                {effectiveDeviceLastSyncTime
                  ? cloudApi.formatTimestamp(effectiveDeviceLastSyncTime)
                  : t('cloudStorage:status.never')}
              </span>
            </div>
            <div className="min-w-0 [overflow-wrap:anywhere]" data-testid="cloud-last-archive-backup">
              <span className="text-muted-foreground">
                {t('data:governance.last_cloud_archive_backup', {
                  defaultValue: '最近整包云备份',
                })}:
              </span>
              <span className="ml-2 font-medium">
                {historyState !== 'ready' ? '—' : syncStatus.latestVersion?.timestamp
                  ? cloudApi.formatTimestamp(syncStatus.latestVersion.timestamp)
                  : t('data:governance.no_cloud_archive_yet', {
                      defaultValue: '暂无整包备份',
                    })}
              </span>
            </div>
            {historyState === 'ready' && syncStatus.latestVersion && (
              <div className="col-span-2 min-w-0 space-y-2 [overflow-wrap:anywhere]">
                <div>
                  <span className="text-muted-foreground">{t('cloudStorage:status.latestVersion')}:</span>
                  <span className="ml-2 font-medium">
                    {syncStatus.latestVersion.id} ({cloudApi.formatFileSize(syncStatus.latestVersion.size)})
                    {syncStatus.latestVersion.recoveryKind === 'partial_archive'
                      ? ` · ${t('cloudStorage:history.portableArchive')}`
                      : syncStatus.latestVersion.recoveryKind === 'disaster_recovery'
                        ? ` · ${t('cloudStorage:history.fullFidelity')}`
                        : null}
                  </span>
                </div>
                <DsButton
                  size="sm"
                  variant="outline"
                  className="max-w-full !h-auto !whitespace-normal py-2 leading-snug"
                  disabled={
                    busy
                    || credentialState !== 'ready'
                    || syncStatus.latestVersion.recoveryKind === 'partial_archive'
                  }
                  title={
                    syncStatus.latestVersion.recoveryKind === 'partial_archive'
                      ? t('cloudStorage:history.portableArchiveNotRestorable')
                      : t('cloudStorage:actions.downloadLatest')
                  }
                  onClick={() => openRestoreConfirm(syncStatus.latestVersion!.id)}
                >
                  {t('cloudStorage:actions.downloadLatest')}
                </DsButton>
              </div>
            )}
          </div>

          {syncStatus.encryptionMemoryPersistFailure && (
            <div className="flex items-start gap-2 rounded-md border border-warning/50 bg-warning/10 p-2 text-sm">
              <WarningCircle size={16} className="mt-0.5 shrink-0 text-warning" />
              <span>
                {t('cloudStorage:status.encryptionMemoryPersistFailed')}
                <span className="ml-1 text-xs text-muted-foreground">
                  ({syncStatus.encryptionMemoryPersistFailure.code})
                </span>
              </span>
            </div>
          )}

          {opProgress && (
            <div
              data-testid="cloud-op-progress-panel"
              className={`rounded-lg border p-3 space-y-2 text-sm ${
                opProgress.error
                  ? 'border-destructive/50 bg-destructive/5'
                  : 'border-border bg-muted/30'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  {opProgress.error ? (
                    <WarningCircle size={16} className="shrink-0 text-destructive" />
                  ) : (
                    <CircleNotch size={16} className="shrink-0 motion-safe:animate-spin text-primary" />
                  )}
                  <span id={`${versionIdPrefix}-operation`} role={opProgress.error ? 'alert' : 'status'} className={`min-w-0 font-medium [overflow-wrap:anywhere] ${opProgress.error ? 'text-destructive' : ''}`}>
                    {opProgress.error ?? opProgress.stageLabel}
                  </span>
                </div>
                {opProgress.stageTotal > 1 && (
                  <span className="text-xs text-muted-foreground shrink-0">
                    {opProgress.stageIndex}/{opProgress.stageTotal}
                  </span>
                )}
              </div>

              {!opProgress.error && opProgress.isTransferring && (
                <>
                  <div
                    role="progressbar"
                    aria-label={opProgress.stageLabel}
                    aria-valuenow={transferPercent}
                    className="w-full bg-secondary rounded-full h-1.5 overflow-hidden"
                  >
                    <div
                      className="bg-primary h-1.5 rounded-full transition-all duration-200"
                      style={{ width: `${transferPercent ?? 0}%` }}
                    />
                  </div>
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>{cloudApi.formatFileSize(opProgress.bytesDone)}</span>
                    {opProgress.bytesTotal > 0 && (
                      <span>{cloudApi.formatFileSize(opProgress.bytesTotal)}</span>
                    )}
                  </div>
                </>
              )}

              {!opProgress.error && !opProgress.isTransferring && (
                <div role="progressbar" aria-label={opProgress.stageLabel} className="w-full bg-secondary rounded-full h-1.5 overflow-hidden">
                  <div className="bg-primary/60 h-1.5 rounded-full animate-pulse motion-reduce:animate-none w-full" />
                </div>
              )}

              {opProgress.error && (
                <div className="flex gap-2">
                  {opProgress.retryable !== false && (
                    <DsButton
                      size="sm"
                      variant="outline"
                      className="px-2 text-xs"
                      aria-describedby={`${versionIdPrefix}-operation`}
                      disabled={busy || credentialState !== 'ready'
                        || (opProgress.operation === 'delete' && historyState !== 'ready')}
                      onClick={retryFailedOperation}
                    >
                      {t('common:actions.retry')}
                    </DsButton>
                  )}
                  <DsButton
                    size="sm"
                    variant="ghost"
                    className="px-2 text-xs text-muted-foreground"
                    onClick={() => {
                      focusHistory();
                      setOpProgress(null);
                    }}
                  >
                    {t('common:actions.close')}
                  </DsButton>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap gap-2 pt-2 max-md:justify-end">
            <DsButton
              size="sm"
              variant="outline"
              onClick={requestBackupAndUpload}
              className="max-w-full !h-auto !whitespace-normal py-2 leading-snug"
              disabled={busy || credentialState !== 'ready'}
              data-testid="cloud-backup-upload-now-btn"
            >
              {uploading ? (
                <>
                  <CircleNotch size={16} className="mr-2 animate-spin motion-reduce:animate-none" />
                  {t('cloudStorage:actions.uploading')}
                </>
              ) : (
                <>
                  <Upload size={16} className="mr-2" />
                  {t('cloudStorage:actions.uploadNow')}
                </>
              )}
            </DsButton>
            <DsButton
              size="sm"
              variant="outline"
              aria-expanded={showHistory}
              onClick={() => setShowHistory(!showHistory)}
            >
              <ClockCounterClockwise size={16} className="mr-2" />
              {t('cloudStorage:actions.viewHistory')}
            </DsButton>
          </div>
          <p className="text-xs text-muted-foreground pt-1">
            {t('cloudStorage:actions.fullZipHint')}
          </p>
        </div>
      )}

      {!syncStatus && opProgress && (
        <p
          role={opProgress.error ? 'alert' : 'status'}
          className={`text-sm [overflow-wrap:anywhere] ${opProgress.error ? 'text-destructive' : 'text-muted-foreground'}`}
        >
          {opProgress.error ?? opProgress.stageLabel}
        </p>
      )}
      {historyState === 'failed' && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-foreground">
          <WarningCircle size={16} aria-hidden />
          <span id={`${versionIdPrefix}-read-error`} className="min-w-0 [overflow-wrap:anywhere]">
            {t('cloudStorage:history.loadFailed', { root: historyRoot || '/' })}
            {historyErrorCode === 'CLOUD_FOLDER_UNAVAILABLE' && ` ${t('cloudStorage:errors.folderUnavailable')}`}
            {historyErrorCode === 'E_CLOUD_CONFIG_TARGET_CHANGED' && ` ${t('cloudStorage:errors.targetChanged')}`}
            {historyErrorCode === 'E_CLOUD_MANIFEST_CONFLICT' && ` ${t('cloudStorage:errors.conflictingManifest')}`}
            {historyErrorCode === 'E_CLOUD_MANIFEST_VERSION' && ` ${t('cloudStorage:errors.newerManifest')}`}
          </span>
          <DsButton
            size="sm"
            variant="outline"
            aria-describedby={`${versionIdPrefix}-read-error`}
            onClick={() => {
              focusHistory();
              retryHistory();
            }}
          >
            {t('common:actions.retry')}
          </DsButton>
        </div>
      )}
      {deletingVersionId && (
        <p role="status" className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
          {t('common:actions.deleting')} {deletingVersionId}
        </p>
      )}
      {historyState === 'loading' && (
        <div role="status" className="text-sm text-muted-foreground">{t('cloudStorage:history.loading')}</div>
      )}
      {showHistory && historyState === 'ready' && (
        <div className="border-t border-border/40 pt-4 space-y-3">
          <h4 className="font-medium">{t('cloudStorage:history.title')}</h4>
          {versions.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('cloudStorage:history.empty')}</p>
          ) : (
            <ScrollArea className="h-64" viewportClassName="pr-1">
              <div className="divide-y divide-border/40">
                {versions.map((version, index) => (
                  <div
                    key={version.id}
                    className="flex flex-col gap-2 py-2.5 px-1 [@container_(min-width:520px)]:flex-row [@container_(min-width:520px)]:items-center [@container_(min-width:520px)]:justify-between"
                  >
                    <div className="min-w-0 space-y-1 break-all">
                      <div id={`${versionIdPrefix}-${index}`} className="font-medium">{version.id}</div>
                      <div className="text-xs text-muted-foreground">
                        {cloudApi.formatFileSize(version.size)} • {cloudApi.formatTimestamp(version.timestamp)}
                        {version.appVersion && ` • v${version.appVersion}`}
                        {version.deviceId && ` • ${currentDeviceId === version.deviceId
                          ? t('cloudStorage:history.thisDevice')
                          : t('cloudStorage:history.sourceDevice', { device: version.deviceId })}`}
                        {version.note && ` • ${version.note}`}
                        {version.recoveryKind === 'partial_archive'
                          ? ` • ${t('cloudStorage:history.portableArchive')}`
                          : version.recoveryKind === 'disaster_recovery'
                            ? ` • ${t('cloudStorage:history.fullFidelity')}`
                            : null}
                      </div>
                    </div>
                    <div className="flex flex-wrap justify-end gap-1">
                      <DsButton
                        size="sm"
                        variant="outline"
                        title={t('cloudStorage:history.importOnlyHint')}
                        aria-describedby={`${versionIdPrefix}-${index}`}
                        disabled={busy || credentialState !== 'ready'}
                        onClick={() => openRestoreConfirm(version.id, 'import')}
                      >
                        {t('cloudStorage:history.importOnly')}
                      </DsButton>
                      <DsButton
                        size="sm"
                        variant="outline"
                        iconOnly
                        title={
                          version.recoveryKind === 'partial_archive'
                            ? t('cloudStorage:history.portableArchiveNotRestorable')
                            : t('cloudStorage:history.restore')
                        }
                        aria-label={t('cloudStorage:history.restore')}
                        aria-describedby={`${versionIdPrefix}-${index}`}
                        disabled={busy || credentialState !== 'ready' || version.recoveryKind === 'partial_archive'}
                        onClick={() => openRestoreConfirm(version.id)}
                      >
                        {downloading && restoreVersionId === version.id ? (
                          <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" />
                        ) : (
                          <Download size={16} />
                        )}
                      </DsButton>
                      {currentDeviceId === version.deviceId && (
                        isSmallScreen && confirmingDeleteVersionId === version.id ? (
                          <DsButton
                            size="sm"
                            variant="danger"
                            aria-describedby={`${versionIdPrefix}-${index}`}
                            className="whitespace-nowrap"
                            disabled={busy || credentialState !== 'ready'}
                            onClick={() => {
                              focusHistory();
                              setConfirmingDeleteVersionId(null);
                              void handleDeleteVersion();
                            }}
                          >
                            <Trash size={14} />
                            {t('common:actions.confirm_delete')}
                          </DsButton>
                        ) : (
                          <DsButton
                            size="sm"
                            variant="outline"
                            iconOnly
                            className="!text-destructive"
                            disabled={busy || credentialState !== 'ready'}
                            aria-busy={deletingVersionId === version.id}
                            title={t('cloudStorage:history.delete')}
                            aria-label={t('cloudStorage:history.delete')}
                            aria-describedby={`${versionIdPrefix}-${index}`}
                            onClick={() => {
                              if (isSmallScreen) {
                                setPendingDeleteVersionId(version.id);
                                setConfirmingDeleteVersionId(version.id);
                                return;
                              }
                              openDeleteConfirm(version.id);
                            }}
                          >
                            {deletingVersionId === version.id
                              ? <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" />
                              : <Trash size={16} className="text-destructive" />}
                          </DsButton>
                        )
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </ScrollArea>
          )}
        </div>
      )}
    </div>
  );
};
