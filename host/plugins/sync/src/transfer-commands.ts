/**
 * `data_governance_export_sync_data` / `data_governance_import_sync_data` 移植。
 *
 * 导出：逐库读取状态与待同步变更（含完整记录数据），按 serde pretty 风格写盘。
 * 导入：读取同步包，按策略路由到各库（冲突保护 + 隔离区重放），返回统计。
 */
import { rustTrim, decodeUtf8Strict } from '../../../platform/util/index.ts';
import { ioMessage } from '../../../platform/paths/io-error.ts';
import { parseSyncManifest } from './remote-manifest.ts';
import { schemaMismatchError } from './manifest-upload.ts';
import { dirname, join } from '../../../platform/util/path.ts';
import { CommandError } from '../../../kernel/api.ts';
import { utf8Encode } from '../../../platform/crypto/encoding.ts';
import { fs } from './local-runtime.ts';
import type { CoordinatedDatabaseName, DatabaseHandle, StorageService } from '../../../platform/storage/api.ts';
import type { PathsService } from '../../../platform/paths/api.ts';
import { isVirtualUri, rejectDoubleEncodedVirtualUri } from '../../../platform/storage/file-names.ts';
import type { SyncExportResponse, SyncImportResponse } from '../api.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { parseSyncChange } from '../src/change-payload.ts';
import type { SyncLogger } from '../src/log.ts';
import { filterPendingChangesForDatabase, pendingHasChanges } from '../src/change-log.ts';
import { rowSyncTables } from '../src/classification.ts';
import { isJsonObject, jsonChunksLossless, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { createManifest, detectConflicts, type DatabaseSyncState, type SyncManifest } from '../src/merge.ts';
import { toRfc3339 as nowRfc3339 } from '../../../platform/time/index.ts';
import { enrichChangesWithData, getDatabaseSyncState, getRecordData } from '../repository/record-data.ts';
import { incompleteUpsertsShadowedByDelete } from '../repository/apply-batch.ts';
import { shouldSkipShadowedIncompleteUpsert } from '../repository/apply-order.ts';
import { getPendingChanges } from '../repository/change-log.ts';
import { localOnlyPendingRows } from '../repository/snapshot-scope.ts';
import { encodeCompositeRecordId, logicalRecordId, parseRecordKeyValues, syncCompositeKeyColumns, tableExists, tableHasColumn, usesLegacyColonRecordKey } from '../repository/sqlite-values.ts';
import { applyDownloadedChangesToDatabases, inferDatabaseFromTable, type MasteryHooks } from '../repository/apply-databases.ts';
import { activeV5HeadCommit } from '../repository/v5-head-commit.ts';
import { checkPendingFilePurges } from '../repository/file-purge-conflict.ts';
import { checkPendingRecordDecisions } from '../repository/conflicts.ts';
import { checkOfflineImport } from '../repository/transfer-guard.ts';
import { checkOfflineAttachments } from '../repository/transfer-attachments.ts';

const databases: readonly CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function open(storage: StorageService, name: CoordinatedDatabaseName): DatabaseHandle {
  const path = storage.pathOf(name);
  if (!fs.existsSync(dirname(path))) throw new Error(`unable to open database file: ${path}`);
  return storage.openFile(path, { profile: 'plain' });
}

function validateUserPath(value: string): void {
  if (value.includes('\0')) throw new CommandError('路径中不允许包含 null 字节');
  const normalized = value.replaceAll('\\', '/');
  if (normalized.split('/').includes('..')) {
    throw new CommandError("路径中不允许包含 '..' 目录遍历");
  }
}

function idColumnMap(): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of rowSyncTables()) {
    const primaryKey = rustTrim(entry.primary_key);
    if (primaryKey === '' || primaryKey === '(virtual)' || primaryKey.includes(',')) continue;
    if (primaryKey !== 'id') map.set(entry.table_name, primaryKey);
  }
  return map;
}

export function collectLocalManifest(
  storage: StorageService,
  deviceId: string,
  withChanges: boolean,
  logger?: SyncLogger | null,
): { manifest: SyncManifest; changes: EngineChange[] } {
  const localDatabases: Record<string, DatabaseSyncState> = {};
  const changes: EngineChange[] = [];
  const idColumns = idColumnMap();
  for (const name of databases) {
    const path = storage.pathOf(name);
    if (!fs.existsSync(path)) continue;
    let db: DatabaseHandle;
    try {
      db = open(storage, name);
    } catch (error) {
      throw new CommandError(`打开数据库 ${name} 失败: ${message(error)}`);
    }
    try {
      // Legacy imports without a migration ledger have no schema to advertise.
      if (tableExists(db, 'refinery_schema_history')) localDatabases[name] = getDatabaseSyncState(db, name);
      if (!withChanges) continue;
      const pending = filterPendingChangesForDatabase(getPendingChanges(db, null, null), name);
      if (!pendingHasChanges(pending)) continue;
      const localOnly = localOnlyPendingRows(db, name);
      const entries = pending.entries.filter(entry => !localOnly?.ids.has(String(entry.id)));
      const enriched = enrichChangesWithData(db, entries, idColumns, { readOnly: true });
      // The transfer format has no place to report withheld owners. Reject
      // before opening the output instead of emitting a misleading partial file.
      if (name === 'vfs') checkPendingFilePurges(db, enriched);
      checkPendingRecordDecisions(db, enriched);
      const shadowed = incompleteUpsertsShadowedByDelete(enriched);
      for (const change of enriched) {
        if (shouldSkipShadowedIncompleteUpsert(change, shadowed)) continue;
        const purge = change.operation === 'Delete' && tableHasColumn(db, change.table_name, 'deleted_at')
          && getRecordData(db, change.table_name, change.record_id, idColumns.get(change.table_name) ?? 'id') === null;
        changes.push({ ...change, database_name: name, ...(purge ? { hard_delete: true } : {}) });
      }
    } catch (error) {
      const detail = `读取数据库 ${name} 的同步信息失败: ${message(error)}`;
      logger?.error(`[data_governance] ${detail}`);
      throw new CommandError(detail);
    } finally {
      storage.close(db);
    }
  }
  return { manifest: createManifest(deviceId, localDatabases), changes };
}

/** `data_governance_export_sync_data`（commands_sync.rs:2369）。 */
export async function exportSyncData(
  storage: StorageService,
  paths: PathsService,
  outputPath?: string | null,
  logger?: SyncLogger | null,
): Promise<SyncExportResponse> {
  logger?.info('[data_governance] 导出同步数据');
  const deviceId = await paths.deviceId();
  const { manifest, changes } = collectLocalManifest(storage, deviceId, true, logger);
  const exportData: SyncExportData = {
    manifest,
    pending_changes: changes,
    exported_at: nowRfc3339(),
  };

  let output: string;
  if (outputPath !== null && outputPath !== undefined) {
    try {
      rejectDoubleEncodedVirtualUri(outputPath);
    } catch (error) {
      throw new CommandError(message(error));
    }
    if (isVirtualUri(outputPath)) {
      throw new CommandError(`无法写入目标 URI: Electron 宿主不支持虚拟路径 ${outputPath}`);
    }
    validateUserPath(outputPath);
    output = outputPath;
  } else {
    output = join(storage.locations.activeDir, 'sync_export.json');
  }

  try { await checkOfflineAttachments(changes); }
  catch (error) { throw new CommandError(message(error)); }
  try {
    fs.mkdirSync(dirname(output), { recursive: true });
  } catch (error) {
    throw new CommandError(`创建目录失败: ${message(error)}`);
  }

  // A partial write must never truncate the last usable export. Publish only
  // after all chunks, including the final close, have completed successfully.
  const temporaryName = `.sync-export-${globalThis.crypto.randomUUID()}.tmp`;
  const temporary = join(dirname(output), temporaryName);
  try {
    writeSyncExportData(temporary, exportData, 'wx');
    await fs.rename(temporary, output);
  } catch (error) {
    if (fs.existsSync(temporary) && fs.tmpDir()) {
      try {
        const dir = await fs.mkdtemp(join(fs.tmpDir(), 'incomplete-sync-export-'));
        await fs.rename(temporary, join(dir, temporaryName));
      }
      catch (cleanupError) { logger?.warn(`无法移动未完成的导出文件: ${message(cleanupError)}`); }
    }
    if (error instanceof CommandError) throw error;
    throw new CommandError(`写入文件失败: ${ioMessage(error)}`);
  }
  logger?.info(`[data_governance] 同步数据已导出: path=${output}, changes=${changes.length}`);

  return {
    success: true,
    output_path: output,
    manifest_databases: Object.keys(manifest.databases).length,
    pending_changes_count: changes.length,
  };
}

export interface SyncExportData {
  manifest: SyncManifest;
  pending_changes: EngineChange[];
  exported_at: string;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`缺少必填字段 ${field}`);
  return value;
}

function parseImportData(text: string): SyncExportData {
  const parsed = parseJsonLossless(text);
  if (!isJsonObject(parsed)) throw new Error('导入数据不是 JSON 对象');
  if (!isJsonObject(parsed.manifest)) throw new Error('缺少必填字段 manifest');
  const manifest = parseSyncManifest(stringifyJsonLossless(parsed.manifest));

  if (!Array.isArray(parsed.pending_changes)) throw new Error('缺少必填字段 pending_changes');
  const changes: EngineChange[] = [];
  for (const value of parsed.pending_changes) {
    if (!isJsonObject(value)) throw new Error('pending_changes 条目不是 JSON 对象');
    const columns = typeof value.table_name === 'string' && usesLegacyColonRecordKey(value.table_name)
      ? syncCompositeKeyColumns(value.table_name) : undefined;
    if (columns && Array.isArray(value.record_id) && value.record_id.length === columns.length
      && value.record_id.every(key => typeof key === 'string')) {
      value.record_id = encodeCompositeRecordId(String(value.table_name), columns, value.record_id);
    }
    changes.push(parseSyncChange(stringifyJsonLossless(value)));
  }
  return { manifest, pending_changes: changes, exported_at: requireString(parsed.exported_at, 'exported_at') };
}

/** commands_sync.rs:2518: create precedes serialization; IO and encoding errors differ. */
export function writeSyncExportData(path: string, data: SyncExportData, mode: 'w' | 'wx' = 'w'): void {
  let fd: number;
  try { fd = fs.openSync(path, mode); }
  catch (error) { throw new CommandError(`写入文件失败: ${ioMessage(error)}`); }
  try {
    const buffer = new Uint8Array(8192);
    let used = 0;
    const flush = () => {
      try {
        for (let offset = 0; offset < used;) {
          const written = fs.writeSync(fd, buffer, offset, used - offset);
          if (written <= 0 || written > used - offset) throw new Error('未能写入完整的同步数据');
          offset += written;
        }
        used = 0;
      } catch (error) { throw new CommandError(`写入文件失败: ${ioMessage(error)}`); }
    };
    try {
      const pendingChanges = data.pending_changes.map(change => {
        const { table_name: table, record_id: id } = change;
        if (!usesLegacyColonRecordKey(table) || !logicalRecordId(table, id).startsWith('[')) return change;
        // The released importer compares record_id to its legacy journal
        // verbatim and also parses it for SQL. A structured string bypasses
        // that conflict check. An array requires an updated reader and makes
        // older readers reject the file before applying any rows.
        const columns = syncCompositeKeyColumns(table)!;
        return { ...change, record_id: parseRecordKeyValues(table, id, columns) };
      });
      const wireData = { ...data, pending_changes: pendingChanges };
      for (const token of jsonChunksLossless(wireData as unknown as DbJson, true)) {
        const bytes = utf8Encode(token);
        for (let offset = 0; offset < bytes.length;) {
          const count = Math.min(bytes.length - offset, buffer.length - used);
          buffer.set(bytes.subarray(offset, offset + count), used);
          used += count;
          offset += count;
          if (used === buffer.length) flush();
        }
      }
    } catch (error) {
      if (error instanceof CommandError) throw error;
      throw new CommandError(`序列化导出数据失败: ${message(error)}`);
    }
    flush();
  } finally {
    try { fs.closeSync(fd); }
    catch (error) { throw new CommandError(`写入文件失败: ${ioMessage(error)}`); }
  }
}

/** commands_sync.rs:2535: preserve read/parse categories and full record payloads. */
export function readSyncImportData(path: string): SyncExportData {
  let bytes: Uint8Array;
  try { bytes = fs.readFileSync(path); }
  catch (error) { throw new CommandError(`读取文件失败: ${ioMessage(error)}`); }
  try { return parseImportData(decodeUtf8Strict(bytes)); }
  catch (error) { throw new CommandError(`解析导入数据失败: ${message(error)}`); }
}

/** `data_governance_import_sync_data`（commands_sync.rs:2571）。 */
export async function importSyncData(
  storage: StorageService,
  paths: PathsService,
  inputPath: string,
  strategy: string | null | undefined,
  mastery?: MasteryHooks,
  logger?: SyncLogger | null,
): Promise<SyncImportResponse> {
  try {
    rejectDoubleEncodedVirtualUri(inputPath);
  } catch (error) {
    throw new CommandError(message(error));
  }
  if (isVirtualUri(inputPath)) {
    throw new CommandError(`无法读取导入文件: Electron 宿主不支持虚拟路径 ${inputPath}`);
  }
  validateUserPath(inputPath);

  const importData = readSyncImportData(inputPath);
  if (importData.manifest.format_version > 4) {
    throw new CommandError(`不支持的同步文件版本 ${importData.manifest.format_version}，请升级当前客户端`);
  }

  const deviceId = await paths.deviceId();
  const local = collectLocalManifest(storage, deviceId, false, logger);
  const detection = detectConflicts(local.manifest, importData.manifest);
  const incompatible = schemaMismatchError(detection);
  if (incompatible) throw new CommandError(`导入文件的数据库版本不兼容: ${incompatible.message}`);

  let mergeStrategy: 'KeepLocal' | 'UseCloud' | 'KeepLatest' | 'Manual';
  const rawStrategy = strategy ?? 'keep_latest';
  switch (rawStrategy) {
    case 'keep_local': mergeStrategy = 'KeepLocal'; break;
    case 'use_cloud': mergeStrategy = 'UseCloud'; break;
    case 'keep_latest': mergeStrategy = 'KeepLatest'; break;
    case 'manual': mergeStrategy = 'Manual'; break;
    default:
      throw new CommandError(
        `无效的合并策略: ${rawStrategy}。可选值: keep_local, use_cloud, keep_latest, manual`,
      );
  }

  let importedChanges = 0;
  let incompleteSkipped = 0;
  let failed = 0;
  let recordConflicts = 0;
  if (importData.pending_changes.length > 0) {
    const destinations = new Set(importData.pending_changes.map(change =>
      change.database_name ?? inferDatabaseFromTable(change.table_name)));
    const paths = databases.filter(name => destinations.has(name)).map(name => storage.pathOf(name));
    const activeCommits = () => paths.flatMap(path => activeV5HeadCommit(path) ?? []);
    for (let commits = activeCommits(); commits.length; commits = activeCommits()) await Promise.all(commits);
    // A package can contain both independent learning events and the card
    // that generated them, in separate databases. Check all destinations
    // before committing the first one, then recheck under each write lock.
    try {
      for (const name of databases) {
        if (!destinations.has(name) || !fs.existsSync(storage.pathOf(name))) continue;
        const group = importData.pending_changes.filter(row => (row.database_name ?? inferDatabaseFromTable(row.table_name)) === name);
        const db = open(storage, name);
        try {
          if (name === 'vfs') checkPendingFilePurges(db, group);
          await checkOfflineAttachments(group, { db, storage, blobsDir: join(storage.locations.activeDir, 'vfs_blobs') });
          checkOfflineImport(db, group, deviceId);
        } finally { storage.close(db); }
      }
    } catch (error) { throw new CommandError(message(error)); }
    let applied;
    try {
      applied = applyDownloadedChangesToDatabases(
        storage,
        importData.pending_changes,
        mergeStrategy,
        deviceId,
        mastery,
        logger,
        { deferConflictingOverwrite: mergeStrategy === 'Manual', offlineImport: true },
      );
    } catch (error) {
      logger?.error(`[data_governance] 应用导入变更失败: ${message(error)}`);
      throw new CommandError(`应用导入变更失败: ${message(error)}。请检查导入文件完整性后重试`);
    }
    importedChanges = applied.total_success;
    incompleteSkipped = applied.total_incomplete_skipped;
    failed = applied.total_failed;
    recordConflicts = applied.total_conflicts;
    logger?.info(`[data_governance] 导入变更应用完成: applied=${importedChanges}, failed=${failed}, skipped=${applied.total_skipped}`);
  }

  logger?.info(`[data_governance] 同步数据导入完成: applied=${importedChanges}, failed=${failed}, conflicts=${recordConflicts}`);

  let errorMessage: string | null = null;
  if (recordConflicts > 0) {
    errorMessage = `已记录 ${recordConflicts} 个冲突快照，请在冲突面板逐条裁决。`;
    if (failed > 0) errorMessage += `另有 ${failed} 条变更应用失败。`;
  } else if (failed > 0) {
    errorMessage = `${failed}条变更应用失败`;
  } else if (incompleteSkipped > 0) {
    errorMessage = `导入已完成，但有 ${incompleteSkipped} 条变更因数据不完整被跳过。建议在源设备重新导出完整同步数据。`;
  }

  return {
    success: failed === 0,
    imported_changes: importedChanges,
    conflicts_detected: recordConflicts,
    needs_manual_resolution: recordConflicts > 0,
    error_message: errorMessage,
  };
}
