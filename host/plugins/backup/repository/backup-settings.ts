import { isValidPluginId } from '../../../kernel/plugin-id.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import {
  CLOUD_CONFIG_SSOT_SETTING_KEY, ILINKBOT_ENABLED_KEY, isRestoreLocalSetting, PLUGIN_SCHEDULE_PREFIX, portableSettingValue,
  sanitizeWebviewSettings, WEBVIEW_MIRROR_KEY,
} from '../../../platform/settings/portable-backup.ts';
import type { DeviceSyncSettings } from '../src/portable-settings.ts';

interface Watermark {
  last: number | null;
  since: number;
}

export interface PluginRestoreState {
  ilinkbotEnabled: boolean;
  schedules: Record<string, Watermark>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isWatermark(key: string, value: unknown): value is Watermark {
  if (!key.startsWith(PLUGIN_SCHEDULE_PREFIX) || !isRecord(value) || Object.keys(value).length !== 2
      || !isTimestamp(value.since) || !(value.last === null || isTimestamp(value.last))) return false;
  // Both the plugin ID and the job ID may contain dots. Accept any legal split.
  const name = key.slice(PLUGIN_SCHEDULE_PREFIX.length);
  for (let i = name.lastIndexOf('.'); i > 0; i = name.lastIndexOf('.', i - 1)) {
    const job = name.slice(i + 1);
    if (job.length > 64) break;
    if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(job) && isValidPluginId(name.slice(0, i))) return true;
  }
  return false;
}

/** The mobile activation marker is JSON. Never treat its contents as arbitrary settings to insert. */
export function parsePluginRestoreState(raw: unknown): PluginRestoreState | undefined {
  if (!isRecord(raw) || Object.keys(raw).length !== 2
      || typeof raw.ilinkbotEnabled !== 'boolean' || !isRecord(raw.schedules)) return undefined;
  const schedules: Record<string, Watermark> = {};
  for (const [key, value] of Object.entries(raw.schedules)) {
    if (!isWatermark(key, value)) return undefined;
    schedules[key] = { last: value.last, since: value.since };
  }
  return { ilinkbotEnabled: raw.ilinkbotEnabled, schedules };
}

/** Read the active slot before replacement. Missing or unreadable records start fresh at job registration. */
export function capturePluginRestoreState(
  settings: (Pick<SettingsStore, 'get'> & Partial<Pick<SettingsStore, 'listByPrefix'>>) | undefined,
): PluginRestoreState {
  const enabled = settings?.get(ILINKBOT_ENABLED_KEY);
  const schedules: Record<string, Watermark> = {};
  for (const { key, value } of settings?.listByPrefix?.(PLUGIN_SCHEDULE_PREFIX) ?? []) {
    let record: unknown;
    try { record = JSON.parse(value); } catch { continue; }
    if (isWatermark(key, record)) schedules[key] = record;
  }
  return { ilinkbotEnabled: enabled === 'true' || enabled === '1', schedules };
}

/**
 * Runs in the caller's transaction, only on staged copies. A device may keep its own
 * destination after a restore, but may not inherit an automatic job from another device.
 */
export function sanitizeSnapshotSettings(
  db: Pick<SqlExecutor, 'all' | 'run' | 'pluck'>,
  options: { portable: true } | {
    portable: false;
    pausedBackupConfig: string | null;
    localCloudConfig: string | null;
    syncPreferences?: DeviceSyncSettings;
    localPluginState?: PluginRestoreState;
  },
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
  const plugins = parsePluginRestoreState(options.localPluginState);
  for (const [key, value] of [
    ['backup.config', options.pausedBackupConfig],
    [CLOUD_CONFIG_SSOT_SETTING_KEY, options.localCloudConfig],
    ...Object.entries(options.syncPreferences ?? {}),
    // A missing flag would cause bootstrapEnabled to auto-start a legacy binding.
    [ILINKBOT_ENABLED_KEY, String(plugins?.ilinkbotEnabled === true)],
    ...Object.entries(plugins?.schedules ?? {}).map(([key, record]) => [key, JSON.stringify(record)] as const),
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
