/** SyncChangesPayload / legacy PendingChanges deserialization (mod.rs:9944-10021). */
import { isJsonObject, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { parseSyncChange, type EngineChange } from './change-payload.ts';

export function unsigned(value: DbJson | undefined, label: string): bigint {
  if (typeof value !== 'bigint' && !(typeof value === 'number' && Number.isSafeInteger(value))) throw new Error(`${label} 必须是无符号整数`);
  const result = BigInt(value);
  if (result < 0n || result > 18446744073709551615n) throw new Error(`${label} 超出 u64 范围`);
  return result;
}
function string(value: DbJson | undefined, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`);
  return value;
}
export interface ChangesPayload {
  changes: EngineChange[];
  device_id: string;
  format_version: bigint;
  source_seq: bigint;
  source_device_id: string;
  operation_id: string | null;
}
export function parseChangesPayload(value: DbJson): ChangesPayload {
  if (!isJsonObject(value) || !Array.isArray(value.changes)) throw new Error('缺少 changes');
  const device_id = string(value.device_id, 'device_id');
  if (unsigned(value.total_count, 'total_count') !== BigInt(value.changes.length)) {
    throw new Error('变更文件 total_count 与实际变更条数不符');
  }
  const format = value.format_version === undefined ? 2n : unsigned(value.format_version, 'format_version');
  if (format > 4n) throw new Error(`不支持的变更文件版本 ${format}，请升级当前客户端`);
  return {
    changes: value.changes.map(change => parseSyncChange(stringifyJsonLossless(change))),
    device_id,
    format_version: format,
    source_seq: value.source_seq === undefined ? 0n : unsigned(value.source_seq, 'source_seq'),
    source_device_id: value.source_device_id === undefined ? '' : string(value.source_device_id, 'source_device_id'),
    operation_id: value.operation_id == null ? null : string(value.operation_id, 'operation_id'),
  };
}
export function parseLegacyPendingChanges(value: DbJson): EngineChange[] {
  if (!isJsonObject(value) || !Array.isArray(value.entries) || !isJsonObject(value.changes_by_table)) throw new Error('缺少 PendingChanges 字段');
  if (unsigned(value.total_count, 'total_count') !== BigInt(value.entries.length)) {
    throw new Error('旧版变更文件 total_count 与实际变更条数不符');
  }
  for (const count of Object.values(value.changes_by_table)) unsigned(count, 'changes_by_table');
  for (const key of ['earliest_change', 'latest_change']) if (value[key] != null) string(value[key], key);
  return value.entries.map(entry => {
    if (!isJsonObject(entry) || entry.id === undefined || entry.sync_version === undefined) throw new Error('缺少 ChangeLogEntry 字段');
    // Reuse the i64 validation of change_log_id for both signed metadata fields.
    parseSyncChange(stringifyJsonLossless({ ...entry, change_log_id: entry.sync_version, data: null }));
    return parseSyncChange(stringifyJsonLossless({ ...entry, change_log_id: entry.id, data: null }));
  });
}
