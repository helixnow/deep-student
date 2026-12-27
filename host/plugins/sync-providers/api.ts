import type { LocalFileStats } from './src/local-fs.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { CloudStorageConfig } from '../../../contracts/ipc/generated/_shared.ts';
import type { FileInfo } from '../../../contracts/ipc/generated/L23-sync-providers.ts';

export type { Context, CloudStorageConfig, FileInfo };
export type { StorageProvider, WebDavConfig, S3Config, FtpConfig } from '../../../contracts/ipc/generated/_shared.ts';
export type { BackupVersion, DownloadResult, RecoveredObject, UploadResult, SyncStatus } from '../../../contracts/ipc/generated/L23-sync-providers.ts';

export type UploadProgressCallback = (done: number, total: number) => void;
export type DownloadProgressCallback = (done: number, total: number) => void;
/** A managed download may write an existing private file in place only after
 * the owner has verified the opened handle, before any bytes are truncated. */
export interface VerifyDownloadReservation {
  (opened: LocalFileStats, start: number): Promise<DownloadWriter | void>;
  /** Recheck the path before requesting another stream after a lost reply. */
  beforeRetry?(): Promise<void>;
}
export interface DownloadWriter {
  /** The owner may recheck an open file before each physical write. */
  beforeWrite?(last: LocalFileStats, current: LocalFileStats): void | Promise<void>;
  write(bytes: Uint8Array): void;
  finish(written: LocalFileStats, synced: boolean): void;
}
export type StatusHook = (message: string) => void;
/** Skip a confirmed write, or require If-None-Match: * when retrying a create.
 * Supply current only when checked on the same session (null means confirmed absent). */
export type PutRetryCheck = (current?: Uint8Array | null) => Promise<'already-written' | 'create-only' | void>;
export interface ListOutcome { files: FileInfo[]; truncated: boolean }

/** `ListOutcome::complete`: a non-truncated listing. */
export function completeListOutcome(files: FileInfo[]): ListOutcome {
  return { files, truncated: false };
}
export interface PlatformStorageCapabilities { ftpSupported: boolean; s3Supported: boolean }

/** Backend-only transport authorization, corresponding to config.rs #[serde(skip)]. */
export const insecureTransportAuthorized: unique symbol = Symbol('insecureTransportAuthorized');
export type RuntimeCloudStorageConfig = CloudStorageConfig & { [insecureTransportAuthorized]?: boolean };

export interface FileUploadCheck { size: bigint; sha256: string; check?: () => void }

/** traits.rs:293–664. Paths are local filesystem paths; bytes never cross IPC as this interface. */
export interface CloudStorage {
  providerName(): string;
  instanceBindingHint(): string;
  /** Inspection must never provision a missing WebDAV or FTP directory. */
  checkConnection(mode?: 'read-only'): Promise<void>;
  /** Revalidate a mutable target after transport backoff, before resending the body. */
  put(key: string, data: Uint8Array, beforeRetry?: PutRetryCheck): Promise<void>;
  /** A final check on an existing transfer session narrows the race before
   * an unconditional rename. It does not provide atomic compare-and-swap. */
  putWithFinalCheck?(
    key: string, data: Uint8Array, maxBytes: number, check: (current: Uint8Array | null) => Promise<void>,
  ): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  /** A strong validator and the bytes it identifies must come from one response. */
  getWithEtag?(key: string, maxBytes?: number): Promise<{ bytes: Uint8Array; etag?: string } | null>;
  putIfMatch?(key: string, data: Uint8Array, etag: string): Promise<boolean>;
  deleteIfMatch?(key: string, etag: string): Promise<boolean>;
  putFileIfAbsent?(key: string, localPath: string, progress?: UploadProgressCallback | null): Promise<string>;
  getBounded(key: string, maxBytes: number): Promise<Uint8Array | null>;
  /** Recursive, lastModified descending. */
  list(prefix: string): Promise<FileInfo[]>;
  listOutcome(prefix: string): Promise<ListOutcome>;
  delete(key: string): Promise<void>;
  /** Compare the remote body without buffering it. A missing response alone cannot authorize a retry. */
  matchesFile?(key: string, size: bigint, sha256: string, check: () => void): Promise<boolean | null>;
  /** During file publication, transports that require a readback can verify
   * the uploaded bytes on the metadata session. The caller still checks size. */
  stat(key: string, upload?: FileUploadCheck): Promise<FileInfo | null>;
  exists(key: string): Promise<boolean>;
  putFile(key: string, localPath: string, progress?: UploadProgressCallback | null, beforeRetry?: PutRetryCheck): Promise<string>;
  verifyRemoteObjectSize(key: string, expectedSize: number): Promise<void>;
  supportsConditionalPut(): boolean;
  putIfAbsent(key: string, data: Uint8Array): Promise<boolean>;
  supportsResumableDownload(): boolean;
  /** Opt in only when the selected download method passes verifyReservation
   * to openDownloadFile before any write. Older providers get a private path. */
  supportsManagedDownload?(): boolean;
  /** Returns the actual starting offset; interrupted calls preserve a correct prefix. */
  getFileResumable(
    key: string, dest: string, resumeFrom: number, progress?: DownloadProgressCallback | null,
    verifyReservation?: VerifyDownloadReservation,
  ): Promise<number>;
  supportsPrefixRead(): boolean;
  getPrefix(key: string, prefixLen: number): Promise<Uint8Array | null>;
  getFile(
    key: string, localPath: string, expectedChecksum?: string | null, progress?: DownloadProgressCallback | null,
    verifyReservation?: VerifyDownloadReservation,
  ): Promise<string>;
}

/** Versioned provider factory. Configuration is already hydrated by the caller (L21). */
export interface SyncProviderService {
  createStorage(config: RuntimeCloudStorageConfig): Promise<CloudStorage>;
  setStatusHook(hook: StatusHook): void;
  clearStatusHook(): void;
  setCancelToken(signal: AbortSignal, checkCancellation?: () => void): void;
  clearCancelToken(): void;
  isSyncCancelled(): boolean;
}

/** 服务版本描述（docs/plugins/ARCHITECTURE.md §3）。 */
export const syncProviderService = { name: 'syncProvider', version: '1.0.0' } as const;

// ------------------------------------------------------------------ 公开辅助（DRAFT 中 L20/L21 生产引用的符号）

export {
  CLOUD_RATE_LIMITED_CODE,
  SYNC_E2EE_DOWNGRADE_REJECTED_CODE,
  SYNC_E2EE_MARKER_CORRUPTED_CODE,
  SYNC_E2EE_MEMORY_PERSIST_FAILED_CODE,
  SYNC_E2EE_PASSWORD_REQUIRED_CODE,
  SYNC_E2EE_PLAINTEXT_LEGACY_REJECTED_CODE,
  SYNC_E2EE_WRONG_PASSWORD_CODE,
  ensureDownloadNotDegraded,
  isCloudRateLimited,
  syncE2eeError,
} from './src/mod.ts';
export { MIN_MULTIPART_SIZE, assertSyncNotCancelled, cancellableSleep, captureTransfer, isTerminalTransferError, isUnconfirmedPublication } from './src/traits.ts';
export type { DowngradeDecision } from './src/mod.ts';
export {
  calculateFileHash,
  cleanupStaleParts,
  downloadPartOwner,
  reserveDownloadPart,
  contentKeyedPartPath,
  destResumeLen,
  getFileWithOptionalResume,
  persistDownload,
} from './src/resume.ts';
export { openDownloadFile } from './src/fsutil.ts';
export { deviceIdShortHash, normalizeDeviceId } from './src/device_id.ts';
export { CloudSyncManager } from './src/sync_manager.ts';
export type { CloudSyncManagerOptions } from './src/sync_manager.ts';
export type { CloudManifest } from './src/manifest.ts';
export { decodePasswordVerifierBytes, encodePasswordVerifier } from './src/marker.ts';
export { SerdeJsonError } from './src/serde_struct.ts';
export type { EncryptionMarker } from './src/marker.ts';
export { dsbkHeaderError, runRepoCheck, versionIdIsValid } from './src/repo_check.ts';
export {
  BACKUP_LEASE_HELD_ERROR_CODE,
  BACKUP_REPO_LEASE_FORMAT_VERSION,
  BACKUP_REPO_LEASE_PREFIX,
  DEFAULT_BACKUP_LEASE_TTL_MS,
  acquireBackupRepoLease,
  acquireBackupRepoLeaseWithTtl,
} from './src/backup_lease.ts';
export type { BackupRepoLease, BackupRepoLeaseGuard } from './src/backup_lease.ts';
export {
  DEFAULT_SYNC_LEASE_TTL_MS,
  SYNC_LEASE_HELD_BY_SELF_ERROR_CODE,
  SYNC_LEASE_HELD_ERROR_CODE,
  SYNC_TARGET_LEASE_FORMAT_VERSION,
  SYNC_TARGET_LEASE_PREFIX,
  acquireSyncTargetLease,
  acquireSyncTargetLeaseWithTtl,
} from './src/sync_lease.ts';
export type { AcquireLeaseOptions, SyncTargetLease, SyncTargetLeaseGuard } from './src/sync_lease.ts';
export {
  BACKUP_V2_FORMAT,
  DELTA_FORMAT_VERSION,
  MAX_IDENTIFIER_BYTES,
  MAX_LOGICAL_PATH_BYTES,
  MAX_OBJECT_KEY_BYTES,
  MAX_SNAPSHOT_FILES,
  SNAPSHOT_V2_FORMAT,
  decodeBackupV2RepoConfig,
  decodeSnapshotDescriptor,
  encodeBackupV2RepoConfig,
  encodeSnapshotDescriptor,
  validateBackupV2RepoConfig,
  validateSnapshotDescriptor,
  validateSnapshotFileRef,
} from './src/delta_format.ts';
export type {
  BackupV2RepoConfig,
  SnapshotDescriptorV2,
  SnapshotFileRefV2,
} from './src/delta_format.ts';
export {
  BACKUP_V2_CONFIG_KEY,
  BACKUP_V2_INDEX_FORMAT,
  BACKUP_V2_MANIFESTS_PREFIX,
  BACKUP_V2_OBJECTS_PREFIX,
  BACKUP_V2_SNAPSHOTS_PREFIX,
  DEFAULT_BACKUP_V2_MAX_VERSIONS,
  BackupV2DeviceIndex,
  deviceIndexKey,
  diffInventories,
  publishVerifiedStaging,
} from './src/delta_upload.ts';
export type {
  BackupV2IndexEntry,
  DeltaInventory,
  DeltaInventoryEntry,
  DeltaInventoryProvider,
  PublishParams,
  PublishResult,
} from './src/delta_upload.ts';
export {
  BACKUP_V2_GC_CANDIDATES_PREFIX,
  DEFAULT_GC_GRACE_MS,
  GC_CANDIDATE_FORMAT,
  GC_CANDIDATE_FORMAT_VERSION,
  GcCandidateV2,
  collectGcCandidates,
  sweepGcCandidates,
} from './src/delta_gc.ts';
export type { GcCollectResult, GcParams, GcSweepResult } from './src/delta_gc.ts';
export { restoreSnapshotToStaging } from './src/delta_restore.ts';
export type { RestoreParams, RestoreResult } from './src/delta_restore.ts';
export type {
  RepoCheckProblem,
  RepoCheckProblemKind,
  RepoCheckReport,
  RepoCheckStatus,
} from './src/repo_check.ts';
export {
  ANDROID_CAPABILITIES,
  CloudStorageConfigError,
  DESKTOP_CAPABILITIES,
  DESKTOP_ONLY_PROVIDERS,
  FTP_UNSUPPORTED_ON_ANDROID_CODE,
  FTP_UNSUPPORTED_ON_ANDROID_MESSAGE,
  S3_UNSUPPORTED_IN_BUILD_CODE,
  S3_UNSUPPORTED_IN_THIS_BUILD_MESSAGE,
  configErrorToAppError,
  configRoot,
  cloudTargetLocation,
  CloudTargetChangedError,
  CloudConfigAccessError,
  isLocalEndpoint,
  isLoopbackHost,
  providerDisplay,
  providerKey,
  s3EnabledForCapabilities,
  validateConfig,
} from './src/config.ts';
export * from './src/v5_keyring.ts';
export * from './src/v5_framed_pack.ts';
export * from './src/v5_index_and_checkpoint.ts';

declare module '@deepseek-ai/cordis' {
  interface Context {
    syncProvider: SyncProviderService;
  }
}
