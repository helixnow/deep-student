export {
  ENCRYPTED_SECRETS_ENTRY,
  SEALED_BACKUP_DECRYPT_FAILED_CODE,
  SEALED_BACKUP_PASSWORD_REQUIRED_CODE,
} from './zip-codes.ts';

export {
  archivePolicyLimits,
  copyWithActualSizeBudget,
  isCryptoSecretRelativePath,
  isPortableExcludedRelativePath,
  isUnsafeArchivePath,
  portableExclusionSummary,
  validateSecretsArchive,
  type ArchiveEntryInfo,
} from './zip-policy.ts';

export {
  PORTABLE_ZIP_PASSWORD_NOT_NEEDED_MESSAGE,
  compressionRatio,
  ensureZipOutputOutsideSource,
  type ZipExportOptions,
  type ZipExportPhase,
  type ZipExportProgress,
  type ZipExportResult,
  type ZipImportPhase,
  type ZipImportProgress,
} from './zip/shared.ts';

export { zipContainsEncryptedSecrets } from './zip/EncryptionStream.ts';
export { exportBackupToZip } from './zip/ArchiveWriter.ts';
export { importBackupFromZip } from './zip/ArchiveReader.ts';
