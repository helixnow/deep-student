import type { SqlExecutor } from '../../../platform/storage/api.ts';
import {
  CLOUD_CONFIG_SSOT_SETTING_KEY, type DeviceSyncSettings, isRestoreLocalSetting, portableSettingValue,
  sanitizeWebviewSettings, WEBVIEW_MIRROR_KEY,
} from '../src/portable-settings.ts';

/**
 * Runs in the caller's transaction, only on staged copies. A device may keep its own
 * destination after a restore, but may not inherit an automatic job from another device.
 */
export function sanitizeSnapshotSettings(
  db: Pick<SqlExecutor, 'all' | 'run' | 'pluck'>,
  options: { portable: true } | { portable: false; pausedBackupConfig: string | null; localCloudConfig: string | null; syncPreferences?: DeviceSyncSettings },
): boolean {
  const fields = new Set(db.all<{ name: string }>('PRAGMA table_info(settings)').map(row => row.name));
  if (!fields.size) return false;
  if (!fields.has('key') || !fields.has('value')) throw new Error('设置表结构不兼容，无法隔离本机授权');
  let hadCloudConfig = false;
  const rows = db.all<{ key: string; value?: string }>(
    options.portable ? 'SELECT key, value FROM settings' : 'SELECT key FROM settings',
  );
  for (const { key, value } of rows) {
    if (key === CLOUD_CONFIG_SSOT_SETTING_KEY) hadCloudConfig = true;
    if (options.portable || key === WEBVIEW_MIRROR_KEY) {
      const raw = options.portable ? value ?? '' : db.pluck<string>('SELECT value FROM settings WHERE key = ?', [key]) ?? '';
      const safe = options.portable ? portableSettingValue(key, raw) : sanitizeWebviewSettings(raw);
      if (safe !== null && (key !== WEBVIEW_MIRROR_KEY || safe !== '{}')) {
        if (safe !== raw) db.run('UPDATE settings SET value = ? WHERE key = ?', [safe, key]);
        continue;
      }
    } else if (!isRestoreLocalSetting(key)) continue;
    db.run('DELETE FROM settings WHERE key = ?', [key]);
  }
  if (options.portable) return hadCloudConfig;
  for (const [key, value] of [
    ['backup.config', options.pausedBackupConfig],
    [CLOUD_CONFIG_SSOT_SETTING_KEY, options.localCloudConfig],
    ...Object.entries(options.syncPreferences ?? {}),
  ] as const) {
    if (value === null) continue;
    const params = [key, value];
    if (fields.has('updated_at')) {
      db.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))", params);
    } else {
      db.run('INSERT INTO settings (key, value) VALUES (?, ?)', params);
    }
  }
  return hadCloudConfig;
}
