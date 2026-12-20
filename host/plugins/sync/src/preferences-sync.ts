import type { SettingsStore, SettingRow } from '../../../platform/settings/api.ts';
import { parseFlexibleTimestampSqlite } from '../../../platform/time/index.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import type { FilePayloadCodec } from './payload.ts';
import { isSyncableSettingKey } from './classification-data/settings.ts';
import { ensureFileUploadEncryptionPolicy } from './file-transfer.ts';

function newer(row: SettingRow, current?: SettingRow): boolean {
  const incoming = parseFlexibleTimestampSqlite(row.updatedAt);
  if (!incoming) return false;
  const local = current && parseFlexibleTimestampSqlite(current.updatedAt);
  return !local || incoming.epochNanos > local.epochNanos
    || (incoming.epochNanos === local.epochNanos && row.value > current!.value);
}

export async function syncPreferences(storage: CloudStorage, settings: SettingsStore, deviceId: string, direction: string, codec: FilePayloadCodec): Promise<void> {
  const prefix = 'data_governance/preferences';
  const winners = new Map<string, SettingRow>();
  const listing = await storage.listOutcome(prefix);
  if (listing.truncated) throw new Error('偏好设置清单被截断');
  for (const file of listing.files.filter(file => file.key.endsWith('.json'))) {
    const bytes = await storage.get(file.key);
    if (!bytes) throw new Error('已列举的偏好设置文件无法读取，请重新同步');
    const rows: SettingRow[] = JSON.parse(new TextDecoder().decode(await codec.decode(bytes)));
    if (!Array.isArray(rows)) throw new Error('偏好设置清单格式错误');
    for (const row of rows) {
      if (!row || !isSyncableSettingKey(row.key)) continue;
      const { key, value, updatedAt } = row;
      if (typeof value !== 'string' || typeof updatedAt !== 'string' || !parseFlexibleTimestampSqlite(updatedAt)) {
        throw new Error(`偏好设置条目无效: ${key}`);
      }
      if (newer(row, winners.get(key))) winners.set(key, { key, value, updatedAt });
    }
  }
  // Read the local values after network I/O. A change made during a slow
  // download must participate in the same comparison.
  const local = new Map(settings.listByPrefix('').filter(row => isSyncableSettingKey(row.key)).map(row => [row.key, row]));
  for (const [key, row] of local) if (!winners.has(key) || !newer(winners.get(key)!, row)) winners.set(key, row);
  if (direction !== 'Upload') {
    for (const [key, row] of winners) {
      if (local.get(key) !== row) settings.save(key, row.value, row.updatedAt);
    }
  }
  if (direction !== 'Download') {
    await ensureFileUploadEncryptionPolicy(storage, codec.encrypted);
    await storage.put(`${prefix}/${encodeURIComponent(deviceId)}.json`, await codec.encode(new TextEncoder().encode(JSON.stringify([...winners.values()]))));
  }
}
