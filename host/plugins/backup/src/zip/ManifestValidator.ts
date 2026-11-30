import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { ZipFormatError } from '../../../../platform/zip/index.ts';
import { verifyAssets } from '../assets.ts';
import { verifyDirectoryWithAssets } from '../backup-manager.ts';
import { ioMessage } from '../io.ts';
import {
  loadManifest,
  markPartial,
  sha256FileFullAsync,
  validateForSlotRestore,
  validateLegacyCandidateForUpgrade,
  validateUntrusted,
  type BackupFile,
  type BackupKeyPolicy,
  type BackupManifest,
} from '../manifest.ts';
import { ArchiveReader, type ArchiveIo } from '../zip-io.ts';
import {
  MAX_ARCHIVE_FILES,
  archiveEntries,
  isPortableExcludedRelativePath,
  tooManyEntries,
  validateImportArchive,
} from '../zip-policy.ts';
import { pathExists, walkActualFiles, zipError } from './shared.ts';

export function portableManifestObject(manifest: BackupManifest, sealFullArchive = false): BackupManifest {
  const copy = structuredClone(manifest);
  copy.files = sealFullArchive
    ? []
    : copy.files.filter(file => !isPortableExcludedRelativePath(file.path));
  if (copy.coverage) {
    for (const domain of Object.values(copy.coverage.domains)) {
      if (sealFullArchive || domain.encrypted || domain.restore_target === 'databases/audit.db') {
        domain.status = 'excluded';
        domain.paths = [];
        domain.file_count = 0;
        domain.total_size = 0;
        domain.detail = sealFullArchive
          ? 'sealed into password-encrypted full archive'
          : 'excluded from unencrypted portable archive';
      }
    }
  }
  if (copy.assets) {
    copy.assets.files = sealFullArchive
      ? []
      : copy.assets.files.filter(asset =>
          !isPortableExcludedRelativePath(asset.relative_path)
          && !isPortableExcludedRelativePath(asset.original_path));
    copy.assets.total_files = copy.assets.files.length;
    copy.assets.total_size = copy.assets.files.reduce((sum, asset) => sum + asset.size, 0);
  }
  copy.key_policy = 'excluded_portable';
  markPartial(copy);
  validateUntrusted(copy);
  return copy;
}

export function portableManifestBytes(
  manifest: BackupManifest,
  keyPolicy: BackupKeyPolicy,
  exclusionDetail: string,
  sealedPayload: BackupFile | null,
  sealFullArchive = false,
): Buffer {
  const copy = portableManifestObject(manifest, sealFullArchive);
  copy.key_policy = keyPolicy;
  if (sealedPayload) copy.files.push(sealedPayload);
  if (copy.coverage) {
    for (const domain of Object.values(copy.coverage.domains)) {
      if (sealFullArchive || domain.encrypted || domain.restore_target === 'databases/audit.db') {
        domain.detail = exclusionDetail;
      }
    }
  }
  validateUntrusted(copy);
  return Buffer.from(JSON.stringify(copy, null, 2), 'utf8');
}

export async function openArchive(io: ArchiveIo, path: string): Promise<ArchiveReader> {
  try {
    return await ArchiveReader.open(io, path, { maxEntries: MAX_ARCHIVE_FILES, tooManyEntries });
  } catch (error) {
    if (error instanceof ZipFormatError) throw zipError(error);
    throw error;
  }
}

export async function validateArchivePath(io: ArchiveIo, path: string): Promise<void> {
  const reader = await openArchive(io, path);
  try {
    validateImportArchive(archiveEntries(reader));
  } finally {
    await reader.close();
  }
}

export async function validateImportedBackupDir(
  ctx: Context,
  targetDir: string,
  unsealed: boolean,
): Promise<void> {
  const manifest = loadManifest(join(targetDir, 'manifest.json'));
  const legacyPortable = manifest.snapshot_kind === 'legacy_candidate' && manifest.key_policy === 'legacy_unknown';
  if (legacyPortable) {
    try {
      validateLegacyCandidateForUpgrade(manifest);
    } catch (error) {
      throw new Error(`旧版 ZIP 未通过升级前严格验证: ${ioMessage(error)}`);
    }
  }
  const unsealedFullFidelity = unsealed
    && (manifest.key_policy === 'included_local' || manifest.key_policy === 'not_present');
  if (manifest.key_policy !== 'excluded_portable' && !legacyPortable && !unsealedFullFidelity) {
    throw new Error(unsealed
      ? `解封后的清单密钥策略无效: ${manifest.key_policy}（密封载荷必须还原 included_local / not_present 清单）`
      : '未加密 ZIP 必须声明 key_policy=excluded_portable');
  }
  if (manifest.snapshot_kind === 'full') validateForSlotRestore(manifest);

  const verification = await verifyDirectoryWithAssets(ctx, targetDir, manifest);
  if (!verification.isValid) {
    throw new Error([
      ...verification.databaseErrors,
      ...verification.assetErrors.map(error => `${error.path}: ${error.message}`),
    ].join('; '));
  }
  if (manifest.assets) {
    const errors = await verifyAssets(targetDir, manifest.assets.files);
    if (errors.length > 0) {
      throw new Error(`ZIP 资产校验失败: ${errors.map(error => `${error.path}: ${error.message}`).join('; ')}`);
    }
  }

  const allowed = new Set<string>(['manifest.json', 'checksums.sha256']);
  for (const file of manifest.files) allowed.add(file.path);
  for (const asset of manifest.assets?.files ?? []) {
    if (!asset.is_directory) allowed.add(asset.relative_path);
  }
  const actual = new Set<string>();
  for (const relative of await walkActualFiles(targetDir)) {
    if (!allowed.has(relative)) throw new Error(`ZIP 包含清单未声明的文件: ${relative}`);
    if (relative !== 'checksums.sha256') actual.add(relative);
  }

  const checksumsPath = join(targetDir, 'checksums.sha256');
  if (!await pathExists(checksumsPath)) return;
  const metadata = await lstat(checksumsPath);
  if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error('校验和条目必须是普通文件');
  const lines = (await readFile(checksumsPath, 'utf8')).split('\n');
  const declared = new Set<string>();
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line === '') continue;
    const separator = line.indexOf('  ');
    if (separator < 0) throw new Error(`校验和文件格式无效: line ${index + 1}`);
    const expected = line.slice(0, separator);
    const path = line.slice(separator + 2);
    if (!/^[0-9a-fA-F]{64}$/.test(expected)) throw new Error(`校验和格式无效: line ${index + 1}`);
    if (!actual.has(path) || declared.has(path)) throw new Error(`校验和路径缺失或重复: ${path}`);
    declared.add(path);
    const actualHash = await sha256FileFullAsync(join(targetDir, path));
    if (actualHash.toLowerCase() !== expected.toLowerCase()) throw new Error(`ZIP 校验和不匹配: ${path}`);
  }
  if (declared.size !== actual.size) throw new Error('校验和文件未覆盖 ZIP 中的全部文件');
}
