import { sha256HexSync } from '../crypto/sync.ts';
import type { SqlExecutor } from './api.ts';

// Remote instance IDs are trimmed. The leading space keeps these local
// receipts out of the instance_binding join that reports sync progress.
const prefix = ' local-upload-v1/';
export const uploadReceiptScope = (deviceId: string) => prefix + sha256HexSync(deviceId);

type Reader = Pick<SqlExecutor, 'iterate'>;

export function hasUploadReceiptsInDatabase(db: Reader, deviceId?: string): boolean {
  const [schema] = db.iterate<{ type: string }>(
    "SELECT type FROM main.sqlite_master WHERE name='legacy_processed_key' COLLATE NOCASE LIMIT 1");
  if (!schema) return false; // A database from before the first sync has no receipt table.
  if (schema.type !== 'table') throw new Error('[E_SYNC_UPLOAD_UNCONFIRMED] 无法核实本机上传回执表。');

  // Recovery can run before a device identity is loaded. Do not create an
  // identity or miss a receipt by looking up the hash of an empty string.
  const [receipt] = deviceId?.trim()
    ? db.iterate('SELECT 1 FROM main.legacy_processed_key WHERE instance_id=? LIMIT 1', [uploadReceiptScope(deviceId)])
    : db.iterate('SELECT 1 FROM main.legacy_processed_key WHERE instance_id GLOB ? LIMIT 1', [prefix + '*']);
  return receipt !== undefined;
}

/** The caller owns the existing sync_state reader. Read errors must propagate. */
export function assertNoUnconfirmedUploadInDatabase(db: Reader, deviceId?: string): void {
  if (hasUploadReceiptsInDatabase(db, deviceId)) {
    throw new Error('[E_SYNC_UPLOAD_UNCONFIRMED] 本机仍有未确认的上传分片。请用原设备身份在原云目录重试同步。若设备身份已更换、丢失或重试后仍遇此提示，请保留本机数据、云端原件和备份，停止覆盖恢复。');
  }
}
