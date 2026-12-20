/**
 * 备份 ZIP 的归档策略（`zip_export.rs` / `backup_common.rs`）：条目上限、便携排除、条目名安全与
 * 中央目录层面的校验。只做判断，不读写文件。
 */
import type { ZipEntry } from '../../../platform/zip/core/index.ts';
import { utf8ByteLength } from '../../../platform/util/portable.ts';
import { sep } from '../../../platform/util/path.ts';
import { toRfc3339 } from '../../../platform/time/index.ts';
import { catalog, isSensitiveFile } from './asset-catalog.ts';
import type { ArchiveReader } from './zip-io.ts';
import { archivePathRequiresExplicitTrust, indexManifestFiles, markPartial, MAX_MANIFEST_BYTES, MAX_MANIFEST_PATH_BYTES, validateUntrusted, type BackupManifest } from './manifest-model.ts';

export const MAX_ARCHIVE_FILES = 100_000;
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 20n * 1024n * 1024n * 1024n;
const MAX_ARCHIVE_COMPRESSION_RATIO = 200;
export function shouldStoreZipEntry(entry: { size: number; compressedSize: number }): boolean {
  return entry.size > entry.compressedSize * MAX_ARCHIVE_COMPRESSION_RATIO;
}
const CRYPTO_SECRET_ROOTS = new Set(['crypto', '.secure', '.master_key', '.key_seed']);

/** `copy_with_actual_size_budget`：实际字节数超过剩余预算时拒绝，且不提交计数。 */
export function copyWithActualSizeBudget(
  actualBytes: bigint,
  totalWritten: bigint,
  maxTotal: bigint,
): bigint {
  const remaining = maxTotal > totalWritten ? maxTotal - totalWritten : 0n;
  if (actualBytes > remaining) {
    throw new Error(`ZIP 实际解压总量超限: > ${maxTotal} bytes`);
  }
  return totalWritten + actualBytes;
}

/** `backup_common::is_crypto_secret_backup_relative_path`。 */
export function isCryptoSecretRelativePath(relative: string): boolean {
  const first = relative.split('/')[0] ?? '';
  return CRYPTO_SECRET_ROOTS.has(first.toLowerCase());
}

/** `zip_export::is_portable_excluded_relative_path`。 */
export function isPortableExcludedRelativePath(relative: string): boolean {
  if (isCryptoSecretRelativePath(relative)) return true;
  const normalized = relative.replace(/\\/g, '/').toLowerCase();
  if (normalized === 'databases/audit.db') return true;
  return normalized === 'persistent/user_skills' || normalized.startsWith('persistent/user_skills/');
}

// Legacy split-secrets archives may have agents in the outer ZIP. Accept those for
// inspection and quarantine on restore, but only emit them inside a full encrypted payload.
export function isPortableExportExcluded(path: string): boolean {
  return isPortableExcludedRelativePath(path) || isSensitiveFile(path) || archivePathRequiresExplicitTrust(path);
}

function summarizeAssets(assets: NonNullable<BackupManifest['assets']>): void {
  assets.total_files = 0;
  assets.total_size = 0;
  assets.by_asset_type = {};
  for (const asset of assets.files) {
    if (asset.is_directory) continue;
    assets.total_files++;
    assets.total_size += asset.size;
    const stats = assets.by_asset_type[asset.asset_type] ??= { file_count: 0, total_size: 0 };
    stats.file_count++;
    stats.total_size += asset.size;
  }
}

/** Reconcile both legacy flat files and structured attachments with the cleaned VFS copy. */
export function excludePortableTrashAssets(
  manifest: BackupManifest, excluded: ReadonlySet<string>, retained?: ReadonlySet<string>,
): Set<string> {
  const removed = new Set<string>();
  if (!excluded.size) return removed;
  const match = (path: string) => {
    const normalized = path.replace(/\\/g, '/').replace(/^assets\//, '');
    if (retained?.has(normalized)) return false;
    const segments = normalized.split('/');
    if (!catalog.some(([id]) => id === segments[0])) return false;
    if (excluded.has(normalized)) return true;
    if (segments[0] !== 'notes_assets' || segments.length < 2) return false;
    const depth = segments[1] === '_global' ? 3 : 2;
    return excluded.has(segments.slice(0, depth).join('/') + '/');
  };
  manifest.files = manifest.files.filter(file => {
    if (!match(file.path)) return true;
    removed.add(file.path);
    return false;
  });
  if (manifest.assets) {
    manifest.assets.files = manifest.assets.files.filter(asset => {
      if (!match(asset.original_path) && !match(asset.relative_path)) return true;
      removed.add(asset.relative_path);
      return false;
    });
    summarizeAssets(manifest.assets);
  }
  if (removed.size && manifest.coverage) {
    const files = indexManifestFiles(manifest);
    for (const domain of Object.values(manifest.coverage.domains)) {
      const paths = domain.paths.filter(path => !removed.has(path));
      if (paths.length === domain.paths.length) continue;
      domain.paths = paths;
      domain.file_count = paths.length;
      domain.total_size = paths.reduce((sum, path) => sum + (files.get(path)?.size ?? 0), 0);
      if (!paths.length) domain.status = 'excluded';
      domain.detail = 'trashed attachments excluded from portable archive';
    }
  }
  return removed;
}

export function portableManifestObject(manifest: BackupManifest, sealFullArchive = false): BackupManifest {
  const copy = structuredClone(manifest);
  const keep = (path: string) => !sealFullArchive && !isPortableExportExcluded(path);
  copy.files = copy.files.filter(file => keep(file.path));
  if (copy.assets) {
    const assets = copy.assets;
    assets.files = assets.files.filter(asset => {
      if (keep(asset.relative_path) && keep(asset.original_path)) return true;
      if (!sealFullArchive && !asset.is_directory) {
        assets.skipped_files++;
        assets.skip_reasons.sensitive_file = (assets.skip_reasons.sensitive_file ?? 0) + 1;
        if (!assets.incomplete_asset_types.includes(asset.asset_type)) assets.incomplete_asset_types.push(asset.asset_type);
      }
      return false;
    });
    summarizeAssets(assets);
  }
  if (copy.coverage) {
    const files = indexManifestFiles(copy);
    for (const domain of Object.values(copy.coverage.domains)) {
      const excluded = sealFullArchive || domain.encrypted || domain.restore_target === 'databases/audit.db';
      const paths = excluded ? [] : domain.paths.filter(path => files.has(path));
      if (excluded || paths.length !== domain.paths.length) {
        domain.status = paths.length ? 'failed' : 'excluded';
        domain.paths = paths;
        domain.file_count = paths.length;
        domain.total_size = paths.reduce((sum, path) => sum + files.get(path)!.size, 0);
        domain.detail = sealFullArchive
          ? 'sealed into password-encrypted full archive'
          : 'excluded from unencrypted portable archive';
      }
    }
  }
  copy.key_policy = 'excluded_portable';
  markPartial(copy);
  validateUntrusted(copy);
  return copy;
}

export interface ArchiveEntryInfo {
  /** 规范化后的条目名（`\` → `/`，目录不带尾部 `/`）。 */
  name: string;
  isDirectory: boolean;
  size: number;
  compressedSize: number;
  entry: ZipEntry;
}

export function archiveEntries(reader: Pick<ArchiveReader, 'entries'>): ArchiveEntryInfo[] {
  return reader.entries.map(entry => ({
    name: entry.name.replace(/\\/g, '/').replace(/\/+$/, ''),
    isDirectory: entry.isDirectory,
    size: entry.size,
    compressedSize: entry.compressedSize,
    entry,
  }));
}

/** Older password-protected archives sealed private settings but left the databases in the outer ZIP. */
export function hasUnsealedDatabase(entries: readonly Pick<ArchiveEntryInfo, 'name' | 'isDirectory'>[]): boolean {
  return entries.some(entry => !entry.isDirectory && /\.db$/i.test(entry.name));
}

export function tooManyEntries(count: number, max: number): Error {
  return new Error(`ZIP 文件数量超限: ${count} > ${max}`);
}

/** zip 0.6.6 `ZipFileData::enclosed_name`（types.rs:383-398）返回 None 的条目名（`\` 已换成 `/`）。 */
function enclosedNameIsNone(name: string): boolean {
  if (name.includes('\0') || name.startsWith('/')) return true;
  // Windows 上 `C:x`、`C:/x` 解析出 Prefix 分量；POSIX 上它们只是普通文件名。
  if (sep === '\\' && /^[A-Za-z]:/.test(name)) return true;
  let depth = 0;
  for (const component of name.split('/')) {
    if (component === '..') {
      if (depth === 0) return true;
      depth -= 1;
    } else if (component !== '' && component !== '.') {
      depth += 1;
    }
  }
  return false;
}

/** 在 Rust `enclosed_name` 之上，本端还拒绝任何 `.`、`..` 与空分量（Rust 解压时同样拒绝，只是更晚）。 */
export function isUnsafeArchivePath(name: string): boolean {
  if (name === '' || utf8ByteLength(name) > MAX_MANIFEST_PATH_BYTES || enclosedNameIsNone(name)) return true;
  return name.split('/').some(component => component === '..' || component === '.' || component === '');
}

function ratioText(value: number): string {
  return value.toFixed(1);
}

/**
 * `zip_export::validate_import_archive`：路径安全、便携排除、换行、重复，以及中央目录声明的
 * 20 GiB 解压总量、非空条目零压缩、单条目与整体压缩比 ≤ 200。
 */
export function validateImportArchive(entries: readonly ArchiveEntryInfo[]): void {
  if (entries.length > MAX_ARCHIVE_FILES) throw tooManyEntries(entries.length, MAX_ARCHIVE_FILES);
  const paths = new Set<string>();
  let totalUncompressed = 0n;
  let totalCompressed = 0n;
  for (const entry of entries) {
    const name = entry.name;
    if (isUnsafeArchivePath(name)) throw new Error(`ZIP 包含越界或空路径: ${name}`);
    if (isPortableExcludedRelativePath(name)) {
      throw new Error(`未加密 ZIP 禁止包含密钥或本地审计材料: ${name}`);
    }
    if (name.includes('\r') || name.includes('\n')) throw new Error(`ZIP 路径包含换行符: ${JSON.stringify(name)}`);
    if ((name === 'manifest.json' || name === 'checksums.sha256') && entry.size > MAX_MANIFEST_BYTES) {
      throw new Error(`ZIP 元数据文件过大: ${name}`);
    }
    if (paths.has(name)) throw new Error(`ZIP 包含重复路径: ${name}`);
    paths.add(name);
    totalUncompressed += BigInt(entry.size);
    totalCompressed += BigInt(entry.compressedSize);
    if (totalUncompressed > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error(`ZIP 解压总量超限: ${totalUncompressed} > ${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes`);
    }
    if (entry.size > 0 && entry.compressedSize === 0) throw new Error(`ZIP 非空条目压缩大小为零: ${name}`);
    if (entry.compressedSize > 0) {
      const ratio = entry.size / entry.compressedSize;
      if (ratio > MAX_ARCHIVE_COMPRESSION_RATIO) {
        throw new Error(`ZIP 压缩比异常: ${ratioText(ratio)} > ${ratioText(MAX_ARCHIVE_COMPRESSION_RATIO)}`);
      }
    }
  }
  if (totalUncompressed > 0n && totalCompressed === 0n) throw new Error('ZIP 总压缩大小异常为零');
  if (totalCompressed > 0n) {
    const ratio = Number(totalUncompressed) / Number(totalCompressed);
    if (ratio > MAX_ARCHIVE_COMPRESSION_RATIO) {
      throw new Error(`ZIP 总压缩比异常: ${ratioText(ratio)} > ${ratioText(MAX_ARCHIVE_COMPRESSION_RATIO)}`);
    }
  }
}

/**
 * `zip_export::validate_secrets_archive`。早期 Electron 版用 JSZip 生成内层归档时
 * 会隐式写入父目录条目（`crypto/`、`crypto/.secure/`）；这些纯父目录条目被跳过以保持可导入，
 * 其余目录条目仍按 Rust 拒绝。
 */
// RUST-FIX(RF-W08-sealed-archive-implicit-parent-dirs): Rust 拒绝任何目录条目，早期 Electron 版的加密备份因此无法导入。
export function validateSecretsArchive(
  entries: readonly ArchiveEntryInfo[],
  options: { allowFullArchive?: boolean; decryptedManifest?: BackupManifest } = {},
): ArchiveEntryInfo[] {
  const allowFullArchive = options.allowFullArchive === true;
  if (entries.length > MAX_ARCHIVE_FILES) throw tooManyEntries(entries.length, MAX_ARCHIVE_FILES);
  // JSZip emitted parent directory records. Track only directories actually present.
  const dirs = new Set(entries.filter(entry => entry.isDirectory).map(entry => entry.name));
  const parents = new Set<string>();
  if (dirs.size) {
    for (const entry of entries) {
      if (entry.isDirectory || isUnsafeArchivePath(entry.name)) continue;
      for (let i = entry.name.lastIndexOf('/'); i > 0; i = entry.name.lastIndexOf('/', i - 1)) {
        const parent = entry.name.slice(0, i);
        if (dirs.has(parent)) parents.add(parent);
      }
    }
  }
  const evidence = options.decryptedManifest ? indexManifestFiles(options.decryptedManifest) : undefined;
  const paths = new Set<string>();
  const files: ArchiveEntryInfo[] = [];
  let hasManifest = false;
  let totalUncompressed = 0n;
  for (const entry of entries) {
    const name = entry.name;
    if (isUnsafeArchivePath(name)) {
      throw new Error(`密封载荷包含越界或空路径: ${name}`);
    }
    if (name.includes('\r') || name.includes('\n')) throw new Error(`密封载荷路径包含换行符: ${JSON.stringify(name)}`);
    if (paths.has(name)) throw new Error(`密封载荷包含重复路径: ${name}`);
    paths.add(name);
    if (entry.isDirectory) {
      if ((allowFullArchive || isPortableExcludedRelativePath(name)) && parents.has(name)) continue;
      throw new Error(`密封载荷不允许包含目录条目: ${name}`);
    }
    if (name === 'manifest.json') {
      if (entry.size > MAX_MANIFEST_BYTES) throw new Error('密封载荷清单过大');
      hasManifest = true;
    }
    else if (!allowFullArchive && !isPortableExcludedRelativePath(name)) {
      throw new Error(`密封载荷只允许包含敏感数据与原始清单，发现越权条目: ${name}`);
    }
    totalUncompressed += BigInt(entry.size);
    if (totalUncompressed > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error(`ZIP 解压总量超限: ${totalUncompressed} > ${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes`);
    }
    if (entry.size > 0 && entry.compressedSize === 0) throw new Error(`密封载荷非空条目压缩大小为零: ${name}`);
    if (shouldStoreZipEntry(entry)) {
      // Earlier desktop versions could produce >200:1 inside an authenticated envelope.
      // Only the already decrypted manifest may authorize such a file. Extraction still
      // enforces actual sizes, CRC, the total budget and the original SHA-256.
      const file = evidence?.get(name);
      const ratio = entry.size / entry.compressedSize;
      if (file?.size !== entry.size || !/^[a-f0-9]{64}$/i.test(file.sha256 ?? '')) {
        throw new Error(`密封载荷压缩比异常: ${ratioText(ratio)} > ${ratioText(MAX_ARCHIVE_COMPRESSION_RATIO)}`);
      }
    }
    files.push(entry);
  }
  if (!hasManifest) throw new Error('密封载荷缺少原始 manifest.json，无法解封为完整备份');
  return files;
}

export function archivePolicyLimits(): { maxFiles: number; maxUncompressedBytes: bigint; maxCompressionRatio: number } {
  return {
    maxFiles: MAX_ARCHIVE_FILES,
    maxUncompressedBytes: MAX_ARCHIVE_UNCOMPRESSED_BYTES,
    maxCompressionRatio: MAX_ARCHIVE_COMPRESSION_RATIO,
  };
}

export function portableExclusionSummary(): string {
  return `导出时间 ${toRfc3339()}；便携排除根: ${[...CRYPTO_SECRET_ROOTS].join(', ')}, databases/audit.db, persistent/user_skills`;
}
