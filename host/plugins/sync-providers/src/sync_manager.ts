/**
 * Cloud sync manager (sync_manager.rs): per-device manifests, version upload/download,
 * E2EE marker policy and verified publication.
 *
 * Wire types come from the generated contract; `CloudManifest` is backend-only.
 */

import { sha256Hasher } from './hashing.ts';
import { join } from '../../../platform/util/path.ts';
import { orderedNowEpochNanos, toRfc3339Opts } from '../../../platform/time/index.ts';
import type { BackupCrypto, EncryptedRootMemoryStore } from '../../../platform/secrets/api.ts';
import type { BackupVersion, CloudStorage, DownloadResult, FileInfo, SyncStatus, UploadResult } from '../api.ts';
import { convergeBadObject, isTmpObjectKey, type BadObjectOutcome } from './bad_object.ts';
import { acquireBackupManifestLease } from './backup_lease.ts';
import type { LeaseGuard } from './lease.ts';
import {
  decodeManifest,
  emptyManifest,
  encodeManifest,
  generateNeutralVersionId,
  MANIFEST_OBJECT_MAX_BYTES,
  mergePublishedManifest,
  timestampNanos,
  toWireVersion,
  UnsupportedManifestVersion,
  validateManifest,
  validateVersionId,
  type CloudManifest,
  type ManifestVersion,
} from './manifest.ts';
import { deviceIdShortHash, normalizeDeviceId } from './device_id.ts';
import {
  DEFAULT_E2EE_CLAIM_LEASE_TTL_MS,
  MAX_E2EE_CLAIM_OBJECT_BYTES,
  SYNC_E2EE_CLAIM_CONFLICT_CODE,
  claimEncryptionMarker,
  ensureNoPendingClaims,
  type ClaimExpectation,
} from './e2ee_claim.ts';
import { bytesEqual, utf8Encode } from './bytes.ts';
import { CloudStorageError, ioError } from './errors.ts';
import { fs, localFs } from './local-fs.ts';
import { persistDownload } from './resume.ts';
import { defaultLogSink } from './logging.ts';
import { decodeEncryptionMarker, encodeEncryptionMarker, type EncryptionMarker } from './marker.ts';
import { provePasswordAgainstExistingBackups } from './password_proof.ts';
import {
  SYNC_E2EE_MARKER_CORRUPTED_CODE,
  SYNC_E2EE_MEMORY_PERSIST_FAILED_CODE,
  SYNC_E2EE_PASSWORD_REQUIRED_CODE,
  SYNC_E2EE_PLAINTEXT_LEGACY_REJECTED_CODE,
  SYNC_E2EE_WRONG_PASSWORD_CODE,
  syncE2eeError,
} from './mod.ts';
import { EXPECTED_GENERATION_ABSENT, verifiedPublish, type ConditionalCasStorage } from './verified_publish.ts';
import { chronoAutoSiZ } from './time.ts';

export const MANIFEST_FILE = 'manifest.json';
export const MANIFEST_BACKUP_FILE = 'manifest.json.bak';
export const MANIFESTS_DIR = 'manifests';
export const BACKUPS_DIR = 'backups';
export const DEFAULT_MAX_VERSIONS = 10;
export const ENCRYPTION_MARKER_FILE = '.encryption-marker';
export const ENCRYPTION_MARKER_VERSION_WITH_VERIFIER = 2;
export { MANIFEST_OBJECT_MAX_BYTES };
export const MAX_BACKUP_FILE_SIZE = 10 * 1024 * 1024 * 1024;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface EncryptionMemoryPersistFailure {
  code: string;
  at: string;
}

let lastMemoryPersistFailure: EncryptionMemoryPersistFailure | null = null;

function recordEncryptionMemoryPersistFailure(): void {
  lastMemoryPersistFailure = { code: SYNC_E2EE_MEMORY_PERSIST_FAILED_CODE, at: chronoAutoSiZ(Date.now()) };
}

function clearEncryptionMemoryPersistFailure(): void {
  lastMemoryPersistFailure = null;
}

export function lastEncryptionMemoryPersistFailure(): EncryptionMemoryPersistFailure | null {
  return lastMemoryPersistFailure;
}

interface ManifestSource {
  bytes: Uint8Array | null;
  generation: string | null;
}

async function readManifestSource(storage: CloudStorage, key: string): Promise<ManifestSource> {
  const maxBytes = MANIFEST_OBJECT_MAX_BYTES;
  const info = await storage.stat(key);
  if (info !== null && info.size > maxBytes) {
    throw new CloudStorageError('Validation',
      `manifest 对象 ${key} 声明 ${info.size} 字节，超过 ${maxBytes} 字节预算，已拒绝读取（fail-closed）`);
  }
  const data = await storage.getBounded(key, maxBytes);
  if (data === null && info !== null) {
    throw new CloudStorageError('Conflict', `云端清单 ${key} 已变化，请刷新后重试`);
  }
  if (data && data.byteLength > maxBytes) {
    throw new CloudStorageError('Validation',
      `manifest 对象 ${key} 实收 ${data.byteLength} 字节，超过 ${maxBytes} 字节预算，已拒绝读取（fail-closed）`);
  }
  return { bytes: data, generation: data === null ? EXPECTED_GENERATION_ABSENT : info?.etag || null };
}

async function hashFileSha256(path: string): Promise<string> {
  const handle = await fs.open(path, 'r').catch(error => {
    throw new CloudStorageError('FileSystem', `打开下载文件做校验失败: ${ioError(error)}`);
  });
  const hasher = sha256Hasher();
  try {
    const buffer = new Uint8Array(1024 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null);
      if (bytesRead === 0) break;
      hasher.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hasher.digestHex();
}

async function lstatSize(path: string): Promise<{ size: number; isFile: boolean; isSymlink: boolean } | null> {
  try {
    const info = await fs.lstat(path);
    return { size: info.size, isFile: info.isFile(), isSymlink: info.isSymbolicLink() };
  } catch { return null; }
}

export interface CloudSyncManagerOptions {
  /** `ctx.secrets.backup` (F4). */
  backup: BackupCrypto;
  /** `<app_data_dir>/.cloud-encrypted-roots.json`; null = memory unavailable. */
  encryptionMemoryPath?: string | null;
  maxVersions?: number;
  e2eeClaimLeaseTtlMs?: number;
}

export class CloudSyncManager {
  readonly storage: CloudStorage;
  readonly deviceId: string;
  private readonly maxVersions: number;
  private readonly backup: BackupCrypto;
  private readonly encryptionMemory: EncryptedRootMemoryStore | null;
  private readonly leaseTtlMs: number;
  private publishMarkerExpectation: Uint8Array | null = null;

  constructor(storage: CloudStorage, deviceId: string, options: CloudSyncManagerOptions) {
    this.storage = storage;
    this.deviceId = normalizeDeviceId(deviceId);
    this.maxVersions = Math.max(options.maxVersions ?? DEFAULT_MAX_VERSIONS, 1);
    this.backup = options.backup;
    this.encryptionMemory = options.encryptionMemoryPath
      ? options.backup.encryptedRootMemory(options.encryptionMemoryPath)
      : null;
    this.leaseTtlMs = options.e2eeClaimLeaseTtlMs ?? DEFAULT_E2EE_CLAIM_LEASE_TTL_MS;
  }

  /** sync_manager.rs:355: memory failures never block; they surface via status. */
  private async rememberEncryptedRoot(): Promise<void> {
    if (this.encryptionMemory === null) return;
    const fingerprint = this.backup.encryptedRootFingerprint(this.storage.instanceBindingHint());
    try {
      await this.encryptionMemory.remember(fingerprint);
      clearEncryptionMemoryPersistFailure();
    } catch (error) {
      defaultLogSink().warn(`登记本机加密目录记忆失败（不阻断本次操作）: ${errorMessage(error)}`);
      recordEncryptionMemoryPersistFailure();
    }
  }

  /** [R6 双门] second gate when the cloud marker has been deleted. */
  async encryptedRootRememberedLocally(): Promise<boolean> {
    if (this.encryptionMemory === null) return false;
    const fingerprint = this.backup.encryptedRootFingerprint(this.storage.instanceBindingHint());
    return this.encryptionMemory.wasEncrypted(fingerprint);
  }

  private deviceManifestKey(): string {
    return `${MANIFESTS_DIR}/${deviceIdShortHash(this.deviceId)}.json`;
  }

  private deviceManifestLegacyKey(): string {
    return `${MANIFESTS_DIR}/${this.deviceId}.json`;
  }

  private async withManifestLease<T>(mutate: (guard: LeaseGuard) => Promise<T>): Promise<T> {
    // Clones can share a device ID. Serialize only publication and GC for this
    // one index, never the ZIP transfer or writes to other devices' indexes.
    const guard = await acquireBackupManifestLease(this.storage, this.deviceId);
    try {
      return await mutate(guard);
    } finally {
      await guard.release().catch(error => {
        defaultLogSink().warn(`释放备份清单租约失败: ${errorMessage(error)}`);
      });
    }
  }

  private async loadOwnDeviceManifests() {
    const newKey = this.deviceManifestKey();
    const legacyKey = this.deviceManifestLegacyKey();
    const source = await readManifestSource(this.storage, newKey);
    const current = source.bytes === null ? null : decodeManifest(newKey, source.bytes);
    // A raw legacy device ID can itself equal another device's short hash.
    // Never overwrite a foreign legacy index, or adopt a foreign hashed one.
    const owns = (manifest: CloudManifest) => manifest.versions.every(v => v.deviceId === this.deviceId);
    if (current && !owns(current)) {
      throw new CloudStorageError('Conflict', '[E_CLOUD_MANIFEST_CONFLICT] 云端清单已有其他设备的版本，已停止写入', {
        code: 'E_CLOUD_MANIFEST_CONFLICT',
      });
    }
    const legacy = newKey === legacyKey ? null : await this.readManifestKey(legacyKey);
    return { current, legacy: legacy && owns(legacy) ? legacy : null, source };
  }

  private async readManifestKey(key: string): Promise<CloudManifest | null> {
    const { bytes: data } = await readManifestSource(this.storage, key);
    if (data === null) return null;
    return decodeManifest(key, data);
  }

  // A status/list/download request must never quarantine, replace or remove another
  // device's manifest. A verified staging copy may be used for reading only.
  private async readListedManifest(key: string, files: FileInfo[]): Promise<CloudManifest> {
    const { bytes } = await readManifestSource(this.storage, key);
    if (bytes === null) throw new CloudStorageError('Conflict', `云端备份清单 ${key} 已变化，请刷新后重试`);
    try {
      return decodeManifest(key, bytes);
    } catch (error) {
      if (error instanceof UnsupportedManifestVersion) throw error;
      for (const file of files) {
        if (!file.key.startsWith(`${key}.`) || !isTmpObjectKey(file.key)) continue;
        try {
          const staged = await this.readManifestKey(file.key);
          if (staged === null) continue;
          for (const version of staged.versions) {
            const info = await this.storage.stat(`${BACKUPS_DIR}/${version.id}.zip`);
            if (!info || BigInt(info.size) !== version.size) throw new Error('暂存清单引用的文件缺失或大小不符');
          }
          defaultLogSink().warn(`读取 ${key} 失败，本次只读使用暂存清单 ${file.key}`);
          return staged;
        } catch (recoveryError) {
          defaultLogSink().warn(`无法使用备份暂存清单 ${file.key}: ${errorMessage(recoveryError)}`);
        }
      }
      throw error;
    }
  }

  async getManifest(): Promise<CloudManifest> {
    return (await this.readPublishedIndex('allow-fallback')).manifest;
  }

  private async getHistory(): Promise<CloudManifest> {
    return (await this.readPublishedIndex('history')).manifest;
  }

  /** Old migrations could leave the same ZIP in a raw and hashed index. A
   * raw-only client may subsequently remove its entry and the physical ZIP.
   * A missing reference in the old index alone never establishes deletion. */
  private async omitMissingLegacyCopies(history: CloudManifest, indexes: Map<string, CloudManifest>): Promise<void> {
    const missing = new Set<string>();
    for (const [key, legacy] of indexes) {
      const device = key.slice(MANIFESTS_DIR.length + 1, -'.json'.length);
      if (normalizeDeviceId(device) !== device) continue;
      const current = indexes.get(`${MANIFESTS_DIR}/${deviceIdShortHash(device)}.json`);
      if (!current || current === legacy || !current.versions.every(v => v.deviceId === device)
        || !legacy.versions.every(v => v.deviceId === device)) continue;
      const retained = new Set(legacy.versions.map(v => v.id));
      for (const version of current.versions) {
        if (retained.has(version.id)) continue;
        // Never infer absence from a paginated directory. Authorization and
        // transport errors propagate; the original indexes stay inspectable.
        const info = await this.storage.stat(`${BACKUPS_DIR}/${version.id}.zip`);
        if (info === null) missing.add(version.id);
      }
    }
    if (!missing.size) return;
    history.versions = history.versions.filter(version => !missing.has(version.id));
    history.latest = history.versions[0]?.id ?? null;
  }

  // A fallback can rescue an ordinary history read, but cannot prove that
  // another object was not referenced by an unreadable primary index.
  async readPublishedIndex(mode: 'allow-fallback' | 'require-readable' | 'history'): Promise<{
    manifest: CloudManifest; files: FileInfo[];
  }> {
    const merged = emptyManifest();
    let found = false;
    const indexes = mode === 'history' ? new Map<string, CloudManifest>() : null;

    const listing = await this.storage.listOutcome(`${MANIFESTS_DIR}/`);
    if (listing.truncated) {
      throw new CloudStorageError('Unknown', '云端备份 manifest 列表被截断，无法安全合并版本列表');
    }
    for (const file of listing.files) {
      if (!file.key.endsWith('.json')) continue;
      const manifest = await this.readListedManifest(file.key, mode === 'require-readable' ? [] : listing.files);
      indexes?.set(file.key, manifest);
      mergePublishedManifest(merged, manifest);
      found = true;
    }

    let legacy: CloudManifest | null = null;
    let primaryError: CloudStorageError | null = null;
    try { legacy = await this.readManifestKey(MANIFEST_FILE); }
    catch (error) {
      if (mode === 'require-readable' || error instanceof UnsupportedManifestVersion) throw error;
      primaryError = error as CloudStorageError;
      defaultLogSink().warn(`主 manifest 解析失败，尝试备份: ${errorMessage(error)}`);
    }
    if (legacy !== null) {
      mergePublishedManifest(merged, legacy);
      found = true;
    } else {
      const backup = await this.readManifestKey(MANIFEST_BACKUP_FILE);
      if (backup !== null) {
        mergePublishedManifest(merged, backup);
        found = true;
      } else if (primaryError !== null) throw primaryError;
    }

    if (indexes && indexes.size > 1) await this.omitMissingLegacyCopies(merged, indexes);
    return { manifest: found ? merged : emptyManifest(), files: listing.files };
  }

  private async getDeviceManifest() {
    const { current, legacy, source } = await this.loadOwnDeviceManifests();
    // Merge both indexes for readers only. Copying legacy-only IDs here makes
    // a later deletion by a raw-name client reappear as a missing ZIP. Even a
    // final reread cannot protect against changes after this publication.
    const merged = emptyManifest();
    if (current) mergePublishedManifest(merged, current);
    if (legacy && current) {
      // Still check shared IDs for conflicts and retain known recovery kinds.
      const owned = new Set(current.versions.map(version => version.id));
      mergePublishedManifest(merged, { ...legacy, versions: legacy.versions.filter(v => owned.has(v.id)) });
    }
    return { manifest: merged, source, legacy };
  }

  // The same ZIP can be referenced by a legacy manifest, a second device or
  // another publication. An incomplete listing is never evidence of absence.
  private async referencedBackupIds(
    candidates: readonly string[], skipKey?: string, retained: readonly ManifestVersion[] = [],
  ): Promise<Set<string>> {
    const listing = await this.storage.listOutcome(`${MANIFESTS_DIR}/`);
    if (listing.truncated) throw new CloudStorageError('Conflict', '云端备份清单不完整，无法安全清理');
    const referenced = new Set(retained.map(v => v.id));
    const keys = listing.files.map(file => file.key).filter(key => key.endsWith('.json') || isTmpObjectKey(key));
    for (const key of [...keys, MANIFEST_FILE, MANIFEST_BACKUP_FILE]) {
      if (key === skipKey) continue;
      const manifest = await this.readManifestKey(key);
      if (!manifest && key.startsWith(`${MANIFESTS_DIR}/`)) {
        throw new CloudStorageError('Conflict', '云端备份清单已变化，无法安全清理');
      }
      for (const item of manifest?.versions ?? []) referenced.add(item.id);
    }
    // WebDAV / FTP can expose a case-insensitive filesystem. One physical
    // file may then back multiple differently spelled version IDs. Only list
    // backups when a candidate collides, and require both exact names.
    const folded = new Set([...referenced].map(id => id.toLowerCase()));
    const aliases = candidates.filter(id => !referenced.has(id) && folded.has(id.toLowerCase()));
    if (aliases.length) {
      const objects = await this.storage.listOutcome(`${BACKUPS_DIR}/`);
      if (objects.truncated) throw new CloudStorageError('Conflict', '云端备份目录不完整，无法区分同名备份');
      const names = new Set(objects.files.map(file => file.key));
      const unclear = new Set([...referenced]
        .filter(id => !names.has(`${BACKUPS_DIR}/${id}.zip`)).map(id => id.toLowerCase()));
      for (const id of aliases) {
        if (unclear.has(id.toLowerCase()) || !names.has(`${BACKUPS_DIR}/${id}.zip`)) referenced.add(id);
      }
    }
    return referenced;
  }

  private async publishDeviceManifest(
    manifest: CloudManifest, source: ManifestSource, guard: LeaseGuard, onPublishing?: () => void,
  ): Promise<void> {
    const key = this.deviceManifestKey();
    validateManifest(key, manifest);
    const data = utf8Encode(encodeManifest(manifest));
    const canProbe = typeof (this.storage as ConditionalCasStorage).putIfMatch === 'function';
    await verifiedPublish(this.storage, {
      key,
      maxBytes: MANIFEST_OBJECT_MAX_BYTES,
      recovery: 'KeepTmp',
      expectedGeneration: canProbe || this.storage.supportsConditionalPut() ? source.generation : null,
      probeConditionalHeaders: canProbe,
      allowLeaseReadBackFallback: true,
      beforeFinalPut: async checked => {
        // Older clients may write this key without a lease. Compare the input
        // bytes after staging even on providers without a usable strong ETag.
        const current = checked === undefined ? await this.storage.getBounded(key, MANIFEST_OBJECT_MAX_BYTES) : checked;
        if (source.bytes === null ? current !== null : current === null || !bytesEqual(current, source.bytes)) {
          throw new CloudStorageError('Conflict', '[E_CLOUD_MANIFEST_CONFLICT] 其他客户端已更新云端清单，请刷新后重试', {
            code: 'E_CLOUD_MANIFEST_CONFLICT',
          });
        }
        const leaseError = guard.heartbeatFailure();
        if (leaseError) throw leaseError;
        onPublishing?.();
      },
    }, data);
  }

  /** [R4-bad-write] Converge a broken own-device manifest. */
  async recoverDeviceManifestBadWrite(): Promise<BadObjectOutcome> {
    const key = this.deviceManifestKey();
    return convergeBadObject(this.storage, this.deviceId, key, bytes => {
      try { decodeManifest(key, bytes); return null; }
      catch (error) {
        if (error instanceof UnsupportedManifestVersion) throw error;
        return errorMessage(error);
      }
    });
  }

  async getStatus(): Promise<SyncStatus> {
    const failure = lastEncryptionMemoryPersistFailure();
    try {
      // Merely opening Settings must not create a folder at a stale or
      // mistyped path. Explicit connection tests and uploads can create it.
      await this.storage.checkConnection('read-only');
    } catch (error) {
      return {
        connected: false, cloudVersionCount: 0,
        ...(failure === null ? {} : { encryptionMemoryPersistFailure: failure }),
        error: error instanceof Error ? error.message : String(error),
      };
    }
    try {
      const manifest = await this.getHistory();
      const deviceLastSync = await this.deviceLastSyncTime();
      const latest = manifest.latest == null
        ? null
        : manifest.versions.find(version => version.id === manifest.latest) ?? null;
      return {
        connected: true,
        cloudVersionCount: manifest.versions.length,
        ...(latest === null ? {} : { latestVersion: toWireVersion(latest) }),
        ...(deviceLastSync === null ? {} : { lastSyncTime: deviceLastSync }),
        ...(failure === null ? {} : { encryptionMemoryPersistFailure: failure }),
      };
    } catch (error) {
      return {
        connected: true, cloudVersionCount: 0,
        ...(failure === null ? {} : { encryptionMemoryPersistFailure: failure }),
        error: `读取 manifest 失败: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private async deviceLastSyncTime(): Promise<string | null> {
    try {
      const { current, legacy } = await this.loadOwnDeviceManifests();
      if (current !== null && legacy !== null) {
        return timestampNanos(current.updatedAt) >= timestampNanos(legacy.updatedAt)
          ? current.updatedAt
          : legacy.updatedAt;
      }
      return current?.updatedAt ?? legacy?.updatedAt ?? null;
    } catch { return null; }
  }

  async listVersions(): Promise<BackupVersion[]> {
    return (await this.getHistory()).versions.map(toWireVersion);
  }

  private async readEncryptionMarkerStateWithRaw(): Promise<{ state: 'Absent' | 'Present' | 'Corrupted'; marker: EncryptionMarker | null; raw: Uint8Array | null }> {
    const info = await this.storage.stat(ENCRYPTION_MARKER_FILE);
    if (info !== null && info.size > MAX_E2EE_CLAIM_OBJECT_BYTES) {
      defaultLogSink().warn(
        `云端加密标记 ${ENCRYPTION_MARKER_FILE} 为 ${info.size} 字节，超过 ${MAX_E2EE_CLAIM_OBJECT_BYTES} 字节上限，拒绝下载并按损坏处理`,
      );
      return { state: 'Corrupted', marker: null, raw: null };
    }
    const data = await this.storage.getBounded(ENCRYPTION_MARKER_FILE, MAX_E2EE_CLAIM_OBJECT_BYTES);
    if (data === null) return { state: 'Absent', marker: null, raw: null };
    try {
      return { state: 'Present', marker: decodeEncryptionMarker(data), raw: data };
    } catch (error) {
      defaultLogSink().warn(`云端加密标记 ${ENCRYPTION_MARKER_FILE} 内容无法解析，按存在处理: ${errorMessage(error)}`);
      return { state: 'Corrupted', marker: null, raw: data };
    }
  }

  /** Corrupt markers count as present (fail-closed). */
  async readEncryptionMarker(): Promise<EncryptionMarker | null> {
    const { state, marker } = await this.readEncryptionMarkerStateWithRaw();
    if (state === 'Absent') return null;
    if (state === 'Present') return marker;
    return { version: 0, createdByDevice: 'unknown', createdAt: chronoAutoSiZ(Date.now()), keyVerifier: null };
  }

  private recordPublishMarkerExpectation(raw: Uint8Array): void {
    this.publishMarkerExpectation = raw;
  }

  private async ensureMarkerUnchangedBeforePublish(): Promise<void> {
    const expected = this.publishMarkerExpectation;
    if (expected === null) return;
    const { raw } = await this.readEncryptionMarkerStateWithRaw();
    if (raw !== null && bytesEqual(raw, expected)) return;
    throw new CloudStorageError('Conflict', syncE2eeError(SYNC_E2EE_CLAIM_CONFLICT_CODE,
      '发布备份前复验发现云端加密标记已与上传前校验时不一致（认领竞态或标记被并发改动），'
      + '已回滚本次上传、未发布任何版本。请重试上传以重新校验加密密码。'));
  }

  private async claimMarkerWithPassword(password: string, expectation: ClaimExpectation): Promise<EncryptionMarker> {
    const device = deviceIdShortHash(this.deviceId);
    const published = await claimEncryptionMarker(this.storage, {
      markerKey: ENCRYPTION_MARKER_FILE,
      deviceIdShort: device,
      ttlMs: this.leaseTtlMs,
      expectation,
      buildMarker: async snapshot => {
        const verifier = await this.backup.createPasswordVerifier(password);
        const marker: EncryptionMarker = snapshot === null
          ? { version: ENCRYPTION_MARKER_VERSION_WITH_VERIFIER, createdByDevice: device, createdAt: chronoAutoSiZ(Date.now()), keyVerifier: verifier }
          : { version: ENCRYPTION_MARKER_VERSION_WITH_VERIFIER, createdByDevice: snapshot.createdByDevice, createdAt: snapshot.createdAt, keyVerifier: verifier };
        return encodeEncryptionMarker(marker);
      },
    });
    this.recordPublishMarkerExpectation(published);
    return decodeEncryptionMarker(published);
  }

  /** Idempotent v1 marker write, for callers without the password plaintext. */
  async persistEncryptionMarker(): Promise<EncryptionMarker> {
    await ensureNoPendingClaims(this.storage, ENCRYPTION_MARKER_FILE);
    const { state, marker, raw } = await this.readEncryptionMarkerStateWithRaw();
    if (state === 'Present') {
      if (raw !== null) this.recordPublishMarkerExpectation(raw);
      return marker!;
    }
    if (state === 'Corrupted') {
      if (raw !== null) this.recordPublishMarkerExpectation(raw);
      return { version: 0, createdByDevice: 'unknown', createdAt: chronoAutoSiZ(Date.now()), keyVerifier: null };
    }
    const device = deviceIdShortHash(this.deviceId);
    const published = await claimEncryptionMarker(this.storage, {
      markerKey: ENCRYPTION_MARKER_FILE,
      deviceIdShort: device,
      ttlMs: this.leaseTtlMs,
      expectation: 'Absent',
      buildMarker: () => encodeEncryptionMarker({
        version: 1, createdByDevice: device, createdAt: chronoAutoSiZ(Date.now()), keyVerifier: null,
      }),
    });
    this.recordPublishMarkerExpectation(published);
    return decodeEncryptionMarker(published);
  }

  /** [R06-e2ee-verifier] Validate (or register/upgrade) the marker's password verifier. */
  async verifyEncryptionPasswordBeforeUpload(password: string): Promise<EncryptionMarker> {
    await ensureNoPendingClaims(this.storage, ENCRYPTION_MARKER_FILE);
    const { state, marker, raw } = await this.readEncryptionMarkerStateWithRaw();

    if (state === 'Absent') {
      await this.provePasswordAgainstExistingBackups(password, true);
      return this.claimMarkerWithPassword(password, 'Absent');
    }
    if (state === 'Corrupted') {
      throw new CloudStorageError('Configuration', syncE2eeError(SYNC_E2EE_MARKER_CORRUPTED_CODE,
        '云端加密标记（.encryption-marker）内容已损坏，无法确认加密密码与既有备份一致，'
        + '已在上传前中止（fail-closed）。请人工检查该云端目录后重试。'));
    }
    const current: EncryptionMarker = marker!;

    if (current.keyVerifier != null) {
      let matches: boolean;
      try { matches = await this.backup.checkPasswordVerifier(password, current.keyVerifier); }
      catch (error) {
        throw new CloudStorageError('Configuration', syncE2eeError(SYNC_E2EE_MARKER_CORRUPTED_CODE,
          `无法校验云端加密标记的密码校验子（fail-closed，已在上传前中止）：${error instanceof Error ? error.message : String(error)}。`
          + '该标记可能由更新版本的应用写入，请先升级本机应用。'));
      }
      if (!matches) {
        throw new CloudStorageError('Configuration', syncE2eeError(SYNC_E2EE_WRONG_PASSWORD_CODE,
          '加密密码与该云端目录既有加密备份使用的密码不一致，已在上传前中止，未写入任何备份对象。'
          + '请核对加密密码后重试，或改用新的云端目录。'));
      }
      if (raw !== null) this.recordPublishMarkerExpectation(raw);
      return current;
    }

    if ((current.version ?? 0) <= 1) {
      await this.provePasswordAgainstExistingBackups(password, false);
      defaultLogSink().warn(
        `云端加密标记为旧版（无密码校验子），将经认领协议一次性升级到 v${ENCRYPTION_MARKER_VERSION_WITH_VERIFIER}`,
      );
      return this.claimMarkerWithPassword(password, 'LegacyV1');
    }

    throw new CloudStorageError('Configuration', syncE2eeError(SYNC_E2EE_MARKER_CORRUPTED_CODE,
      `云端加密标记版本为 ${current.version} 却缺少密码校验子，疑似损坏或被篡改，已在上传前中止（fail-closed）。`
      + '请人工检查该云端目录后重试。'));
  }

  /** [R12-v1-trust] Prove the password against the newest (then second newest) backup. */
  async provePasswordAgainstExistingBackups(password: string, allowPlaintextZip: boolean): Promise<void> {
    await provePasswordAgainstExistingBackups({
      storage: this.storage,
      backup: this.backup,
      backupObjectKey: versionId => `${BACKUPS_DIR}/${versionId}.zip`,
      getManifest: () => this.getManifest(),
      downloadVersion: (versionId, localDir) => this.downloadWithProgress(versionId, localDir, null),
    }, password, allowPlaintextZip);
  }

  /** Reject plaintext uploads once this root has ever been encrypted. */
  async ensurePlaintextUploadAllowed(): Promise<void> {
    if (await this.readEncryptionMarker() !== null) {
      await this.rememberEncryptedRoot();
      throw new CloudStorageError('Configuration', syncE2eeError(SYNC_E2EE_PLAINTEXT_LEGACY_REJECTED_CODE,
        '该云端目录已存在端到端加密备份，为避免明文/密文混布，已拒绝未加密上传。'
        + '请在云存储配置里填写相同的加密密码后重试。'));
    }
    if (await this.encryptedRootRememberedLocally()) {
      throw new CloudStorageError('Configuration', syncE2eeError(SYNC_E2EE_PLAINTEXT_LEGACY_REJECTED_CODE,
        '本机记录显示该云端目录曾启用端到端加密，但云端的加密标记现已缺失（可能被删除）。'
        + '为避免向同一目录混入未加密备份，已拒绝本次上传。请在云存储配置里填写原加密密码后重试；'
        + '若确认要改用未加密备份，请换一个新的云端目录。'));
    }
  }

  async enforceEncryptionPolicyBeforeUpload(encryptionEnabled: boolean): Promise<void> {
    if (encryptionEnabled) {
      await this.persistEncryptionMarker();
      await this.rememberEncryptedRoot();
      return;
    }
    await this.ensurePlaintextUploadAllowed();
  }

  async enforceEncryptionPolicyBeforeUploadWithPassword(encryptionPassword: string | null | undefined): Promise<void> {
    if (encryptionPassword != null && encryptionPassword !== '') {
      await this.verifyEncryptionPasswordBeforeUpload(encryptionPassword);
      await this.rememberEncryptedRoot();
      return;
    }
    await this.ensurePlaintextUploadAllowed();
  }

  async upload(zipPath: string, appVersion?: string | null, note?: string | null, recoveryKind?: string | null): Promise<UploadResult> {
    return this.uploadWithProgress(zipPath, appVersion, note, recoveryKind, null);
  }

  async uploadWithProgress(
    zipPath: string,
    appVersion: string | null | undefined,
    note: string | null | undefined,
    recoveryKind: string | null | undefined,
    progress: ((done: number, total: number) => void) | null,
  ): Promise<UploadResult> {
    let fileSize: number;
    try { fileSize = (await fs.stat(zipPath)).size; }
    catch (error) { throw new CloudStorageError('Unknown', `读取文件元信息失败: ${ioError(error)}`); }

    if (fileSize > MAX_BACKUP_FILE_SIZE) {
      throw new CloudStorageError('Validation',
        `备份文件过大（${(fileSize / 1024 / 1024 / 1024).toFixed(2)} GB），最大支持 10 GB`);
    }
    defaultLogSink().info(`开始上传备份文件: ${zipPath} (${(fileSize / 1024 / 1024).toFixed(2)} MB)`);

    const versionId = generateNeutralVersionId();
    validateVersionId(versionId);
    const remoteKey = `${BACKUPS_DIR}/${versionId}.zip`;

    const checksum = await this.storage.putFile(remoteKey, zipPath, progress);
    if (checksum.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(checksum)) {
      await this.storage.delete(remoteKey).catch(() => undefined);
      throw new CloudStorageError('Unknown', '云存储 provider 返回了非法 SHA256，已拒绝发布版本');
    }

    const info = await this.storage.stat(remoteKey);
    if (info === null) {
      await this.storage.delete(remoteKey).catch(() => undefined);
      throw new CloudStorageError('Unknown', '云端备份对象上传后不存在，已停止并不得报成功');
    }
    if (info.size !== fileSize) {
      await this.storage.delete(remoteKey).catch(() => undefined);
      throw new CloudStorageError('Unknown',
        `云端备份对象上传后大小不一致：本地 ${fileSize} 字节，远端 ${info.size} 字节，已停止并不得报成功`);
    }
    defaultLogSink().info(`上传完成: version=${versionId}, checksum=${checksum.slice(0, 16)}`);

    let publishing = false;
    try {
      return await this.withManifestLease(async guard => {
        const { manifest, source } = await this.getDeviceManifest();
        // Retention sorts on timestamp. Apply the platform's sub-ms ordering
        // to the last publication too, which can be from a different process.
        // A full wall-clock rollback must not inherit a peer's future date.
        const now = orderedNowEpochNanos();
        const last = manifest.versions[0] ? timestampNanos(manifest.versions[0].timestamp) : 0n;
        const published = last >= now && last - now < 1_000_000n ? last + 1n : now;
        const version: ManifestVersion = {
          id: versionId,
          timestamp: toRfc3339Opts(published, 'AutoSi', true),
          size: BigInt(fileSize),
          checksum,
          deviceId: this.deviceId,
          ...(appVersion == null ? {} : { appVersion }),
          ...(note == null ? {} : { note }),
          ...(recoveryKind == null ? {} : { recoveryKind }),
        };
        manifest.versions.unshift(version);
        manifest.latest = versionId;
        manifest.updatedAt = version.timestamp;
        const pruned = await this.pruneVersions(manifest);
        await this.ensureMarkerUnchangedBeforePublish();
        // A failed final PUT may already have committed. Even a corrupt final
        // key can have a verified .tmp copy referencing this ZIP.
        await this.publishDeviceManifest(manifest, source, guard, () => { publishing = true; });
        const prunedVersions: string[] = [];
        if (pruned.length > 0) {
          const referenced = await this.referencedBackupIds(pruned.map(v => v.id)).catch(error => {
            defaultLogSink().warn(`无法确认引用，保留旧版云端备份: ${errorMessage(error)}`);
            return null;
          });
          for (const old of pruned) {
            if (!referenced || guard.heartbeatFailure()) break;
            if (referenced.has(old.id)) continue;
            try {
              await this.storage.delete(`${BACKUPS_DIR}/${old.id}.zip`);
              prunedVersions.push(old.id);
            } catch (error) {
              defaultLogSink().warn(`清理已裁剪云端对象 ${old.id} 失败: ${errorMessage(error)}`);
            }
          }
        }
        return { version: toWireVersion(version), prunedVersions };
      });
    } catch (error) {
      let unpublished = !publishing;
      if (publishing && error instanceof CloudStorageError && error.value.error_type === 'Conflict') {
        // A definite precondition rejection did not publish our bytes. Check
        // the live key and every alias before releasing even this new ZIP.
        try {
          const own = await this.readManifestKey(this.deviceManifestKey());
          unpublished = !own?.versions.some(v => v.id === versionId)
            && !(await this.referencedBackupIds([versionId])).has(versionId);
        } catch (scanError) {
          defaultLogSink().warn(`发布冲突后无法确认引用，保留备份 ${remoteKey}: ${errorMessage(scanError)}`);
        }
      }
      if (unpublished) {
        await this.storage.delete(remoteKey).catch(cleanupError => {
          defaultLogSink().warn(`清理未发布的备份 ${remoteKey} 失败: ${errorMessage(cleanupError)}`);
        });
      }
      throw error;
    }
  }

  async download(versionId: string | null | undefined, localDir: string): Promise<DownloadResult> {
    return this.downloadWithProgress(versionId, localDir, null);
  }

  async downloadWithProgress(
    versionId: string | null | undefined,
    localDir: string,
    progress: ((done: number, total: number) => void) | null,
    importDestination?: string,
  ): Promise<DownloadResult> {
    if (versionId != null) validateVersionId(versionId);
    const manifest = versionId == null ? await this.getHistory() : await this.getManifest();

    const version = versionId != null
      ? manifest.versions.find(candidate => candidate.id === versionId)
      : (manifest.latest == null ? undefined : manifest.versions.find(candidate => candidate.id === manifest.latest));
    if (version === undefined) throw new CloudStorageError('NotFound', '未找到指定版本');
    validateVersionId(version.id);
    // u64 stays exact through the resume comparison; only the log display
    // converts it.
    const size = version.size;
    defaultLogSink().info(`开始下载备份文件: version=${version.id}, size=${(Number(size) / 1024 / 1024).toFixed(2)} MB`);

    await fs.mkdir(localDir, { recursive: true }).catch(error => {
      throw new CloudStorageError('Unknown', `创建目录失败: ${ioError(error)}`);
    });

    const localPath = importDestination ?? join(localDir, `${version.id}.zip`);
    const remoteKey = `${BACKUPS_DIR}/${version.id}.zip`;

    // A provider can verify the transferred bytes but cannot see the version
    // metadata. Keep the previous download until both checks have passed.
    const resumable = this.storage.supportsResumableDownload();
    // The app cache is shared across cloud profiles. A version id alone does
    // not identify the bytes. Do not claim an older, unbound manual partial.
    const partialId = importDestination ? `${version.id}.${version.checksum.toLowerCase()}` : version.id;
    const partialPath = join(localDir, resumable ? `.${partialId}.zip.part` : `.${generateNeutralVersionId()}.zip.part`);
    let actualChecksum: string;
    if (resumable) {
      await localFs().prepareDownloadPartial?.(partialPath);
      const partial = await lstatSize(partialPath);
      let resumeFrom = 0;
      if (partial !== null && !partial.isSymlink && partial.isFile && partial.size > 0 && BigInt(partial.size) <= size) {
        resumeFrom = partial.size;
        defaultLogSink().info(`发现可续传断点: ${partialPath}（${partial.size}/${size.toString()} 字节）`);
      } else if (partial !== null) {
        await fs.rm(partialPath, { force: true }).catch(() => undefined);
      }

      await this.storage.getFileResumable(remoteKey, partialPath, resumeFrom, progress);

      actualChecksum = await hashFileSha256(partialPath);
    } else {
      try {
        actualChecksum = await this.storage.getFile(remoteKey, partialPath, version.checksum.toLowerCase(), progress);
      } catch (error) {
        await fs.rm(partialPath, { force: true }).catch(() => undefined);
        if (error instanceof CloudStorageError && error.value.error_type === 'Validation') {
          throw new CloudStorageError('Validation',
            `${error.message}。已保留本地原文件，请重试整包下载，若仍失败请改选其他备份版本`, error.value.details);
        }
        throw error;
      }
    }
    const received = await lstatSize(partialPath);
    if (!received || received.isSymlink || !received.isFile) {
      throw new CloudStorageError('FileSystem', '无法读取下载的备份文件');
    }
    if (BigInt(received.size) !== size || actualChecksum !== version.checksum.toLowerCase()) {
      await fs.rm(partialPath, { force: true }).catch(() => undefined);
      if (BigInt(received.size) !== size) {
        throw new CloudStorageError('Validation',
          `下载校验失败，备份大小与云端清单不符（清单 ${size} 字节，实际 ${received.size} 字节）。`
          + '已保留本地原文件，请重试整包下载，若仍失败请改选其他备份版本');
      }
      throw new CloudStorageError('Validation',
        `下载完成但 SHA256 校验失败（期望 ${version.checksum.slice(0, 16)}，实际 ${actualChecksum.slice(0, 16)}）。`
        + '断点文件已丢弃，请重试整包下载');
    }
    try { await persistDownload(partialPath, localPath); }
    catch (error) {
      if (!resumable) await fs.rm(partialPath, { force: true }).catch(() => undefined);
      throw error;
    }
    defaultLogSink().info(`下载完成: version=${version.id}, checksum=${actualChecksum.slice(0, 16)}`);
    return { version: toWireVersion(version), localPath };
  }

  async deleteVersion(versionId: string): Promise<void> {
    validateVersionId(versionId);
    await this.withManifestLease(async guard => {
      const { manifest, source, legacy } = await this.getDeviceManifest();
      if (legacy?.versions.some(version => version.id === versionId)) {
        throw new CloudStorageError('Conflict',
          '[E_CLOUD_LEGACY_VERSION_READ_ONLY] 此版本仍由旧版设备清单管理，未删除备份。'
          + '请在原客户端管理该版本。原客户端不可用时可继续下载或保留此版本。',
          { code: 'E_CLOUD_LEGACY_VERSION_READ_ONLY' });
      }
      const index = manifest.versions.findIndex(version => version.id === versionId);
      if (index < 0) throw new CloudStorageError('NotFound', '版本不存在');
      const checkReferences = async (skipKey?: string) => {
        const retained = skipKey ? manifest.versions.filter(v => v.id !== versionId) : [];
        if ((await this.referencedBackupIds([versionId], skipKey, retained)).has(versionId)) {
          throw new CloudStorageError('Conflict', '[E_CLOUD_VERSION_STILL_REFERENCED] 其他备份清单仍引用此版本，已保留备份文件，请刷新历史记录', {
            code: 'E_CLOUD_VERSION_STILL_REFERENCED',
          });
        }
        const leaseError = guard.heartbeatFailure();
        if (leaseError) throw leaseError;
      };
      const key = this.deviceManifestKey();
      await checkReferences(key);
      manifest.versions.splice(index, 1);
      if (manifest.latest === versionId) manifest.latest = manifest.versions[0]?.id ?? null;
      manifest.updatedAt = chronoAutoSiZ(Date.now());
      await this.publishDeviceManifest(manifest, source, guard);
      await checkReferences();
      const remoteKey = `${BACKUPS_DIR}/${versionId}.zip`;
      try { await this.storage.delete(remoteKey); }
      catch (error) {
        // The provider may have completed DELETE and lost only its response.
        if ((await this.storage.stat(remoteKey).catch(() => undefined)) === null) return;
        defaultLogSink().warn(`版本 ${versionId} 已从 manifest 移除，但对象 GC 失败，将保留为不可见孤儿: ${errorMessage(error)}`);
        throw new CloudStorageError('FileSystem', '[E_CLOUD_VERSION_FILE_REMAINS] Version removed from history, but its file could not be deleted', {
          code: 'E_CLOUD_VERSION_FILE_REMAINS',
        });
      }
    });
  }

  private async pruneVersions(manifest: CloudManifest): Promise<ManifestVersion[]> {
    const excess = manifest.versions.length - this.maxVersions;
    if (excess <= 0) return [];
    // Portable exports cannot replace a full restore point. Before older
    // clients recorded recoveryKind, a ZIP could also be a full snapshot.
    const protectedVersion = manifest.versions.find(v => v.recoveryKind === 'disaster_recovery')
      ?? manifest.versions.find(v => v.recoveryKind !== 'partial_archive');
    // Index 0 is the new upload. With a limit of one keep both when the
    // incoming ZIP cannot replace the only known restore point.
    const eligible = manifest.versions.slice(1).reverse().filter(v => v !== protectedVersion);
    let pruned = eligible.slice(0, excess);
    if (!pruned.length) return [];
    try {
      // A portable upload must not evict the last usable snapshot on the
      // strength of a stale index entry. Probe only the proposed replacement
      // when an older possible restore point would actually be removed.
      if (protectedVersion && protectedVersion !== manifest.versions[0]
        && pruned.some(v => v.recoveryKind !== 'partial_archive')) {
        const info = await this.storage.stat(`${BACKUPS_DIR}/${protectedVersion.id}.zip`);
        if (!info || BigInt(info.size) !== protectedVersion.size) {
          // Preserve every possible full snapshot without accumulating an
          // unbounded history of partial exports behind a broken full entry.
          pruned = eligible.filter(v => v.recoveryKind === 'partial_archive').slice(0, excess);
          if (!pruned.length) return [];
        }
      }
      // Check before publication as well as GC. Otherwise an incomplete LIST
      // leaves the ZIP on disk but drops the only discoverable history entry.
      const retiring = new Set(pruned.map(v => v.id));
      const referenced = await this.referencedBackupIds(
        [...retiring], this.deviceManifestKey(), manifest.versions.filter(v => !retiring.has(v.id)),
      );
      const retired = pruned.filter(v => !referenced.has(v.id));
      const ids = new Set(retired.map(v => v.id));
      manifest.versions = manifest.versions.filter(v => !ids.has(v.id));
      return retired;
    } catch (error) {
      defaultLogSink().warn(`无法确认备份引用或可用性，本次保留所有历史版本: ${errorMessage(error)}`);
      return [];
    }
  }
}
