import { CLOUD_CREDENTIAL_KEYS, type SYNC_PREFERENCES } from '../../../platform/settings/portable-backup.ts';

export {
  CLOUD_CONFIG_SSOT_SETTING_KEY, CLOUD_CREDENTIAL_KEYS, WEBVIEW_MIRROR_KEY,
  isPrivateBackupSetting, isRestoreLocalSetting, portableSettingValue, sanitizeWebviewSettings,
} from '../../../platform/settings/portable-backup.ts';

export function isCloudCredentialFile(name: string): boolean {
  const file = name.replace(/\\/g, '/').split('/').pop()?.toLowerCase();
  return CLOUD_CREDENTIAL_KEYS.some(key => file === `${key}.enc`);
}

export type DeviceSyncSettings = Record<typeof SYNC_PREFERENCES[number], string>;

/** An absent include_* switch is interpreted as enabled by older clients. Write an explicit decision. */
export function deviceSyncSettingsForRestore(get: (key: string) => string | null): DeviceSyncSettings {
  const strategy = get('sync.merge_strategy');
  return {
    'sync.include_plugins': String(get('sync.include_plugins') === 'true'),
    'sync.include_skills': String(get('sync.include_skills') === 'true'),
    'sync.merge_strategy': strategy && ['keep_latest', 'keep_local', 'use_cloud', 'manual'].includes(strategy)
      ? strategy : 'keep_latest',
  };
}
