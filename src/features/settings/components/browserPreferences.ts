import type { TFunction } from 'i18next';

export const preferencesKey = 'deep-student-config';
const legacyKey = 'ai-mistake-manager-config';

export function readBrowserPreferences(t: TFunction, migrate = false): Record<string, unknown> {
  const current = localStorage.getItem(preferencesKey);
  const raw = current ?? localStorage.getItem(legacyKey);
  if (raw === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // Avoid leaking a fragment of the stored credentials in the parse error.
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(t('settings:mcp_errors.local_config_invalid'));
  }
  if (migrate && current === null) {
    localStorage.setItem(preferencesKey, raw);
    localStorage.removeItem(legacyKey);
  }
  return value as Record<string, unknown>;
}
