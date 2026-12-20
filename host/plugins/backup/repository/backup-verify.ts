import type { SqlExecutor, StorageService } from '../../../platform/storage/api.ts';
import type { BackupManifest } from '../src/manifest-model.ts';
import { assertDatabaseAssetEvidence, databaseAssetReferences, workspaceDatabaseMatches } from '../src/vfs-attachments.ts';

/** `refinery_schema_history` 是否存在（备份时记录 schema_versions）。 */
export function hasRefineryHistory(db: SqlExecutor): boolean {
  return Number(db.pluck<number>(
    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='refinery_schema_history')",
  )) === 1;
}

/** `SELECT MAX(version) FROM refinery_schema_history`；空表为 0。 */
export function maxRefineryVersion(db: SqlExecutor): number {
  return Number(db.pluck<number>('SELECT MAX(version) FROM refinery_schema_history') ?? 0);
}

/** `PRAGMA integrity_check` 的首列结果（Rust `query_row`）。 */
export function integrityCheck(db: SqlExecutor): string {
  return String(db.pluck<unknown>('PRAGMA integrity_check'));
}

/** Compare the frozen database with actual restore destinations, including historical flat files. */
export function verifyDatabaseAssets(
  db: SqlExecutor, manifest: BackupManifest, name: 'chat_v2' | 'vfs' | 'mistakes',
  storage: StorageService, resolveFile: (relative: string) => string,
): void {
  if (manifest.snapshot_kind !== 'full') return;
  const references = databaseAssetReferences(name, (sql, columns, visit) => {
    for (const row of db.iterate<Record<string, unknown>>(sql)) visit(Object.values(row).slice(0, columns));
  });
  if (!references.length) return;
  const assets = manifest.assets?.files.filter(asset => !asset.is_directory) ?? [];
  assertDatabaseAssetEvidence(references, [
    ...manifest.files,
    ...assets.map(asset => ({ path: asset.original_path, size: asset.size, sha256: asset.checksum ?? '' })),
  ], relative => {
    if (!manifest.files.some(file => file.path === relative && !file.database_id)) return false;
    const workspace = storage.openFile(resolveFile(relative), { profile: { readonly: true }, mustExist: true });
    try {
      return workspaceDatabaseMatches(relative, (sql, columns, visit) => {
        for (const row of workspace.iterate<Record<string, unknown>>(sql)) visit(Object.values(row).slice(0, columns));
      });
    } finally { storage.close(workspace); }
  });
}
