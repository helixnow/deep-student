import type { SettingsStore } from '../../../platform/settings/api.ts';
export {
  desktopSecurityStatus as securityStatus,
  readSettingOrNone,
  toolsNamespaceConfig as namespaceConfig,
} from '../../../platform/settings/public-commands.ts';
export {
  ensurePublicSettingKey,
  ensurePublicSettingPrefix,
} from '../../../platform/settings/public-key-policy.ts';

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
export type { SettingsStore };
