import React from 'react';
import { useTranslation } from 'react-i18next';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import * as cloudApi from '@/utils/cloudStorageApi';
import { CLOUD_ENCRYPTION_PASSWORD_MIN_CHARS } from '../data-governance/localizeCloudError';

const backupDialogClass = '[@media(max-height:420px)]:max-w-2xl [@media(max-height:420px)]:p-3';

function BackupTarget({ root, id }: { root: string; id?: string | null }) {
  React.useEffect(() => {
    // This description unmounts with the dialog after the exit animation.
    // Fall back to the originating group only if its opener lost focus.
    const history = document.activeElement?.closest<HTMLElement>('[data-cloud-backup-history]');
    return () => {
      if (history?.isConnected && document.activeElement === document.body) history.focus({ preventScroll: true });
    };
  }, []);
  return <span className="sr-only"> {root || '/'}{id && ` · ${id}`}</span>;
}

interface CloudConfirmDialogsProps {
  uploadConfirmOpen: boolean;
  encryptedUpload: boolean;
  setUploadConfirmOpen: (open: boolean) => void;
  uploading: boolean;
  handleBackupAndUpload: () => Promise<void>;
  restoreConfirmOpen: boolean;
  downloadAction: 'restore' | 'import';
  setRestoreConfirmOpen: (open: boolean) => void;
  pendingRestoreVersionId: string | null;
  pendingRestoreVersion: cloudApi.BackupVersion | undefined;
  pendingDeleteVersion: cloudApi.BackupVersion | undefined;
  historyRoot: string;
  handleRestore: () => Promise<void>;
  clearConfirmOpen: boolean;
  setClearConfirmOpen: (open: boolean) => void;
  clearConfig: () => Promise<void>;
  disableEncryptionConfirmOpen: boolean;
  setDisableEncryptionConfirmOpen: (open: boolean) => void;
  disableEncryption: () => Promise<void>;
  deleteConfirmOpen: boolean;
  setDeleteConfirmOpen: (open: boolean) => void;
  handleDeleteVersion: () => Promise<void>;
  showInsecureFtpWarning: boolean;
  setShowInsecureFtpWarning: (open: boolean) => void;
  handleConfirmInsecureFtpSave: () => Promise<void>;
  showInsecureWebdavWarning: boolean;
  setShowInsecureWebdavWarning: (open: boolean) => void;
  handleConfirmInsecureWebdavSave: () => Promise<void>;
  showInsecureS3Warning: boolean;
  setShowInsecureS3Warning: (open: boolean) => void;
  handleConfirmInsecureS3Save: () => Promise<void>;
  shortPasswordConfirm: { action: 'save' | 'test'; allowInsecure: boolean } | null;
  setShortPasswordConfirm: (value: { action: 'save' | 'test'; allowInsecure: boolean } | null) => void;
  doSaveConfig: (allowInsecure?: boolean, acceptPreexistingShortPassword?: boolean) => Promise<void>;
  doTestConnection: (allowInsecure?: boolean, acceptPreexistingShortPassword?: boolean) => Promise<void>;
}

export const CloudConfirmDialogs: React.FC<CloudConfirmDialogsProps> = ({
  uploadConfirmOpen,
  encryptedUpload,
  setUploadConfirmOpen,
  uploading,
  handleBackupAndUpload,
  restoreConfirmOpen,
  downloadAction,
  setRestoreConfirmOpen,
  pendingRestoreVersionId,
  pendingRestoreVersion,
  pendingDeleteVersion,
  historyRoot,
  handleRestore,
  clearConfirmOpen,
  setClearConfirmOpen,
  clearConfig,
  disableEncryptionConfirmOpen,
  setDisableEncryptionConfirmOpen,
  disableEncryption,
  deleteConfirmOpen,
  setDeleteConfirmOpen,
  handleDeleteVersion,
  showInsecureFtpWarning,
  setShowInsecureFtpWarning,
  handleConfirmInsecureFtpSave,
  showInsecureWebdavWarning,
  setShowInsecureWebdavWarning,
  handleConfirmInsecureWebdavSave,
  showInsecureS3Warning,
  setShowInsecureS3Warning,
  handleConfirmInsecureS3Save,
  shortPasswordConfirm,
  setShortPasswordConfirm,
  doSaveConfig,
  doTestConnection,
}) => {
  const { t } = useTranslation(['cloudStorage', 'common', 'data']);

  return (
    <>
      <DsAlertDialog
        open={uploadConfirmOpen}
        className={backupDialogClass}
        onOpenChange={setUploadConfirmOpen}
        title={t('data:governance.cloud_backup_confirm_title', {
          defaultValue: '确认执行整包云端备份并上传？',
        })}
        description={<>{t('data:governance.cloud_backup_confirm_desc', {
          defaultValue:
            '整包备份期间应用将短暂进入维护模式（暂停数据库写入），并将全部受治理数据库与资产打包上传至云存储。日常多设备学习合并建议使用「立即同步」。',
        })}<BackupTarget root={historyRoot} /></>}
        confirmText={t('data:governance.cloud_backup_confirm_action', {
          defaultValue: '确认备份并上传',
        })}
        cancelText={t('common:actions.cancel', { defaultValue: '取消' })}
        confirmVariant="warning"
        disabled={uploading}
        onConfirm={() => {
          setUploadConfirmOpen(false);
          void handleBackupAndUpload();
        }}
      >
        <p tabIndex={0} className={encryptedUpload ? 'text-sm break-all' : 'text-sm font-medium text-destructive break-all'}>
          {encryptedUpload
            ? t('cloudStorage:upload.confirmEncrypted', { root: historyRoot || '/' })
            : t('cloudStorage:upload.confirmPlaintext', { root: historyRoot || '/' })}
        </p>
      </DsAlertDialog>

      <DsAlertDialog
        open={restoreConfirmOpen && downloadAction === 'import'}
        className={backupDialogClass}
        onOpenChange={setRestoreConfirmOpen}
        title={t('cloudStorage:history.importOnlyTitle')}
        description={<>{t('cloudStorage:history.importOnlyHint')}<BackupTarget root={historyRoot} id={pendingRestoreVersionId} /></>}
        confirmText={t('cloudStorage:history.importOnly')}
        confirmVariant="primary"
        cancelText={t('common:actions.cancel')}
        disabled={!pendingRestoreVersion}
        onConfirm={handleRestore}
      >
        {pendingRestoreVersion && (
          <p tabIndex={0} className="text-sm break-all">
            {historyRoot || '/'} · {pendingRestoreVersion.id} · {cloudApi.formatFileSize(pendingRestoreVersion.size)}
          </p>
        )}
      </DsAlertDialog>

      <DsAlertDialog
        open={restoreConfirmOpen && downloadAction === 'restore'}
        className={backupDialogClass}
        onOpenChange={setRestoreConfirmOpen}
        title={t('cloudStorage:download.confirmTitle')}
        description={<>{t('cloudStorage:download.warningDetail')}<BackupTarget root={historyRoot} id={pendingRestoreVersionId} /></>}
        confirmText={t('cloudStorage:download.confirm')}
        cancelText={t('cloudStorage:download.cancel')}
        confirmVariant="warning"
        disabled={!pendingRestoreVersion || cloudApi.isKnownPortableCloudBackup(pendingRestoreVersion)}
        onConfirm={handleRestore}
      >
        {pendingRestoreVersionId && (
          <p tabIndex={0} className="text-sm font-medium">
            {t('cloudStorage:download.confirmVersion', { version: pendingRestoreVersionId })}
            <span className="block break-all">{historyRoot || '/'} · {pendingRestoreVersion?.timestamp ? cloudApi.formatTimestamp(pendingRestoreVersion.timestamp) : ''}</span>
          </p>
        )}
        {pendingRestoreVersion?.recoveryKind === 'partial_archive' ? (
          <p className="mt-1 text-sm text-destructive">
            {t('cloudStorage:download.confirmKnownPortable')}
          </p>
        ) : pendingRestoreVersion?.recoveryKind === 'disaster_recovery' ? (
          <p className="mt-1 text-sm text-muted-foreground">
            {t('cloudStorage:download.confirmKnownFull')}
          </p>
        ) : (
          <p className="mt-1 text-sm text-muted-foreground">
            {t('cloudStorage:download.confirmUnknownKind')}
          </p>
        )}
        <p className="mt-1 text-sm font-medium text-destructive">{t('cloudStorage:download.warning')}</p>
        <p className="mt-1 text-sm text-muted-foreground">{t('cloudStorage:download.partialArchiveNotice')}</p>
        <p className="mt-1 text-sm text-muted-foreground">{t('cloudStorage:download.restartNotice')}</p>
      </DsAlertDialog>

      <DsAlertDialog
        open={deleteConfirmOpen}
        className={backupDialogClass}
        onOpenChange={setDeleteConfirmOpen}
        title={t('cloudStorage:history.delete')}
        description={<>{t('cloudStorage:history.deleteConfirm')}<BackupTarget root={historyRoot} id={pendingDeleteVersion?.id} /></>}
        confirmText={t('cloudStorage:history.delete')}
        cancelText={t('common:actions.cancel')}
        confirmVariant="danger"
        disabled={!pendingDeleteVersion}
        onConfirm={handleDeleteVersion}
      >
        {pendingDeleteVersion && (
          <p tabIndex={0} className="text-sm break-all">
            {historyRoot || '/'} · {pendingDeleteVersion.id} · {cloudApi.formatTimestamp(pendingDeleteVersion.timestamp)}
          </p>
        )}
      </DsAlertDialog>

      <DsAlertDialog
        open={clearConfirmOpen}
        onOpenChange={setClearConfirmOpen}
        title={t('cloudStorage:clearConfirm.title')}
        description={t('cloudStorage:clearConfirm.description')}
        confirmText={t('cloudStorage:clearConfirm.confirm')}
        cancelText={t('common:actions.cancel')}
        confirmVariant="danger"
        onConfirm={() => {
          setClearConfirmOpen(false);
          void clearConfig();
        }}
      >
        <p className="text-sm font-medium text-destructive">
          {t('cloudStorage:clearConfirm.encryptionWarning')}
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('cloudStorage:clearConfirm.cloudFilesKept')}
        </p>
      </DsAlertDialog>

      <DsAlertDialog
        open={disableEncryptionConfirmOpen}
        onOpenChange={setDisableEncryptionConfirmOpen}
        title={t('cloudStorage:encryption.disableConfirm.title')}
        description={t('cloudStorage:encryption.disableConfirm.description')}
        confirmText={t('cloudStorage:encryption.disableConfirm.confirm')}
        cancelText={t('common:actions.cancel')}
        confirmVariant="danger"
        onConfirm={() => {
          setDisableEncryptionConfirmOpen(false);
          void disableEncryption();
        }}
      >
        <p className="text-sm font-medium text-destructive">
          {t('cloudStorage:encryption.disableConfirm.existingBackupsWarning')}
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('cloudStorage:encryption.disableConfirm.futureUploadsPlaintext')}
        </p>
      </DsAlertDialog>

      <DsAlertDialog
        open={showInsecureFtpWarning}
        onOpenChange={(open) => { if (!open) setShowInsecureFtpWarning(false); }}
        title={t('cloudStorage:ftp.insecureWarning.title')}
        description={t('cloudStorage:ftp.insecureWarning.description')}
        confirmText={t('cloudStorage:ftp.insecureWarning.confirm')}
        cancelText={t('common:actions.cancel')}
        confirmVariant="warning"
        onConfirm={handleConfirmInsecureFtpSave}
      />

      <DsAlertDialog
        open={showInsecureWebdavWarning}
        onOpenChange={(open) => { if (!open) setShowInsecureWebdavWarning(false); }}
        title={t('cloudStorage:webdav.insecureWarning.title')}
        description={t('cloudStorage:webdav.insecureWarning.description')}
        confirmText={t('cloudStorage:webdav.insecureWarning.confirm')}
        cancelText={t('common:actions.cancel')}
        confirmVariant="warning"
        onConfirm={handleConfirmInsecureWebdavSave}
      />

      <DsAlertDialog
        open={showInsecureS3Warning}
        onOpenChange={(open) => { if (!open) setShowInsecureS3Warning(false); }}
        title={t('cloudStorage:s3.insecureWarning.title')}
        description={t('cloudStorage:s3.insecureWarning.description')}
        confirmText={t('cloudStorage:s3.insecureWarning.confirm')}
        cancelText={t('common:actions.cancel')}
        confirmVariant="warning"
        onConfirm={handleConfirmInsecureS3Save}
      />

      <DsAlertDialog
        open={shortPasswordConfirm !== null}
        onOpenChange={(open) => { if (!open) setShortPasswordConfirm(null); }}
        title={t('cloudStorage:encryption.preexistingShortConfirm.title', {
          min: CLOUD_ENCRYPTION_PASSWORD_MIN_CHARS,
        })}
        description={t('cloudStorage:encryption.preexistingShortConfirm.description', {
          min: CLOUD_ENCRYPTION_PASSWORD_MIN_CHARS,
        })}
        confirmText={t('cloudStorage:encryption.preexistingShortConfirm.confirm')}
        cancelText={t('common:actions.cancel')}
        confirmVariant="warning"
        onConfirm={() => {
          const pending = shortPasswordConfirm;
          setShortPasswordConfirm(null);
          if (!pending) return;
          if (pending.action === 'save') {
            void doSaveConfig(pending.allowInsecure, true);
          } else {
            void doTestConnection(pending.allowInsecure, true);
          }
        }}
      />
    </>
  );
};
