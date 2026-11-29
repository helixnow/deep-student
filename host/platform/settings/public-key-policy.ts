/**
 * Public setting key & prefix security boundary for generic IPC commands:
 * `save_setting`, `get_setting`, `delete_setting`, `get_settings_by_prefix`, `delete_settings_by_prefix`.
 *
 * Portable (zero Node imports) so both Desktop (`index.ts`) and Mobile (`mobile.ts`) share the exact
 * same allowlist + denylist policy.
 */
import { CommandError } from '../../kernel/core.ts';
import { AppError } from '../errors/api.ts';

/**
 * Keys managed exclusively by dedicated SSOT IPC commands (`cloud_storage_*`, OAuth, internal secrets)
 * that must NEVER be accessed or mutated via generic `save_setting`/`get_setting`/`delete_setting`.
 */
export const DENIED_PUBLIC_SETTING_EXACT_KEYS: ReadonlySet<string> = new Set([
  'api_configs',
  'vendor_configs',
  'cloud_storage.config.safe_v1',
  'cloud_storage_credentials',
  'cloud_storage_credentials_staged',
  'cloud_storage_credentials_generation',
  'builtin_vendors_snapshot',
  'builtin_model_profiles_snapshot',
  'hidden_builtin_model_profile_ids',
  'builtin_caps_migration_v2',
]);

/**
 * Internal / credential namespaces strictly forbidden on generic setting IPC.
 */
export const DENIED_PUBLIC_SETTING_PREFIXES: readonly string[] = Object.freeze([
  'internal.',
  'internal.oauth.',
  'auth.',
  'secrets.',
  '__',
]);

/**
 * Sensitive credential key patterns forbidden even under otherwise-allowed prefixes
 * (e.g. `plugin.ilinkbot.credentials`, `deepseek.api_key`, `ocr.api_key`, `connectors.*.api_key`).
 * Preserves legacy encrypted web search keys (`web_search.api_key.<provider>` and `web_search.searxng.api_key`)
 * that are read/written by Settings via encrypted `saveSecret`/`getSecret`.
 */
const LEGACY_ALLOWED_WEB_SEARCH_KEYS: ReadonlySet<string> = new Set([
  'web_search.searxng.api_key',
]);

const DENIED_SENSITIVE_PUBLIC_KEY_RE =
  /(?:^|\.)(?:api_key|apikey|credentials|secret|token|password)$|(?:^|\.)(?:credentials|secret|token|password)\./i;

export function isDeniedSensitivePublicSettingKey(key: string): boolean {
  if (LEGACY_ALLOWED_WEB_SEARCH_KEYS.has(key)) return false;
  return DENIED_SENSITIVE_PUBLIC_KEY_RE.test(key);
}

/**
 * Exact top-level public setting keys used by renderer & approved host flows.
 */
export const PUBLIC_SETTING_KEY_ALLOWLIST: ReadonlySet<string> = new Set([
  'app_initialized',
  'attachment_root_folder_id',
  'autoSave',
  'auto_save',
  'debugMode',
  'debug_mode',
  'default_template_id',
  'enableNotifications',
  'exam_horizon_by_space',
  'language',
  'llm_failover_policy',
  'markdownRendererMode',
  'maxChatHistory',
  'model_assignments',
  'model_profiles',
  'opencode_go.plan',
  'pomodoro.settings',
  'rag_enabled',
  'rag_top_k',
  'sentry_error_reporting_enabled',
  'shortcuts.custom',
  'sidebar.translucent',
  'system-notification-policy',
  'theme',
  'theme_custom_color',
  'theme_palette',
  'user_agreement_accepted',
  'webview.localstorage.backup',
]);

/**
 * Approved public setting namespace prefixes for renderer & plugin settings.
 */
export const PUBLIC_SETTING_PREFIX_ALLOWLIST: readonly string[] = Object.freeze([
  'android.',
  'anki_connect_',
  'attachment.',
  'backup.',
  'chat.',
  'chat_v2.',
  'connectors.',
  'dataGovernance.',
  'data_governance.',
  'debug.',
  'deep-student.',
  'deepseek.',
  'deepstudent.',
  'deepstudent_',
  'desktop.',
  'dev.',
  'ds.',
  'dstu.',
  'embedding.',
  'essay.draft.',
  'essay_grading.',
  'feature_flags.',
  'graph_rag.',
  'lance.optimize.',
  'learningHub.',
  'learningToday.',
  'macos.',
  'mcp.',
  'media.',
  'media-study.',
  'mediaStudio.',
  'notes.',
  'ocr.',
  'onboarding_',
  'pdf.',
  'pinned_images:',
  'plugin.',
  'quick_assistant.',
  'rag.',
  'search.',
  'session.',
  'siliconflow.',
  'skill.',
  'super_agent.',
  'sync.',
  'thinking.',
  'tool_approval.',
  'topbar.',
  'translation.',
  'ui.',
  'vendor_models.',
  'vendor_models_time.',
  'voice_input.',
  'web_search.',
  'workbench.',
]);

const INTERNAL_CREDENTIAL_KEY_MESSAGE = '该设置键属于后端内部凭据，不能通过通用设置接口访问';
const DISALLOWED_PUBLIC_KEY_MESSAGE = '该设置键不在公开设置白名单内，拒绝通过通用设置接口访问';
const INTERNAL_CREDENTIAL_PREFIX_MESSAGE = '该设置前缀可能包含后端内部凭据，不能通过通用设置接口访问';
const DISALLOWED_PUBLIC_PREFIX_MESSAGE = '该设置前缀不在公开设置白名单内，拒绝通过通用设置接口访问';

export function isAllowedPublicSettingKey(key: string): boolean {
  if (typeof key !== 'string' || key.length === 0 || key.trim() !== key) {
    return false;
  }
  if (DENIED_PUBLIC_SETTING_EXACT_KEYS.has(key)) {
    return false;
  }
  for (const denied of DENIED_PUBLIC_SETTING_PREFIXES) {
    if (key.startsWith(denied)) return false;
  }
  if (isDeniedSensitivePublicSettingKey(key)) {
    return false;
  }
  if (PUBLIC_SETTING_KEY_ALLOWLIST.has(key)) {
    return true;
  }
  return PUBLIC_SETTING_PREFIX_ALLOWLIST.some((prefix) => key.startsWith(prefix));
}

export function ensurePublicSettingKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0 || key.trim() !== key) {
    throw new CommandError(AppError.configuration(DISALLOWED_PUBLIC_KEY_MESSAGE));
  }
  for (const denied of DENIED_PUBLIC_SETTING_PREFIXES) {
    if (key.startsWith(denied)) {
      throw new CommandError(AppError.configuration(INTERNAL_CREDENTIAL_KEY_MESSAGE));
    }
  }
  if (DENIED_PUBLIC_SETTING_EXACT_KEYS.has(key) || isDeniedSensitivePublicSettingKey(key)) {
    throw new CommandError(AppError.configuration(INTERNAL_CREDENTIAL_KEY_MESSAGE));
  }
  if (!isAllowedPublicSettingKey(key)) {
    throw new CommandError(AppError.configuration(DISALLOWED_PUBLIC_KEY_MESSAGE));
  }
}

export function ensurePublicSettingPrefix(prefix: string): void {
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new CommandError(AppError.configuration(INTERNAL_CREDENTIAL_PREFIX_MESSAGE));
  }
  if (prefix.trim() !== prefix) {
    throw new CommandError(AppError.configuration(DISALLOWED_PUBLIC_PREFIX_MESSAGE));
  }
  for (const denied of DENIED_PUBLIC_SETTING_PREFIXES) {
    if (prefix.startsWith(denied) || denied.startsWith(prefix)) {
      throw new CommandError(AppError.configuration(INTERNAL_CREDENTIAL_PREFIX_MESSAGE));
    }
  }
  for (const deniedKey of DENIED_PUBLIC_SETTING_EXACT_KEYS) {
    if (prefix.startsWith(deniedKey) || deniedKey.startsWith(prefix)) {
      throw new CommandError(AppError.configuration(INTERNAL_CREDENTIAL_PREFIX_MESSAGE));
    }
  }
  if (isDeniedSensitivePublicSettingKey(prefix)) {
    throw new CommandError(AppError.configuration(INTERNAL_CREDENTIAL_PREFIX_MESSAGE));
  }
  const matchesAllowedNamespace = PUBLIC_SETTING_PREFIX_ALLOWLIST.some((allowed) => prefix.startsWith(allowed));
  if (!matchesAllowedNamespace) {
    throw new CommandError(AppError.configuration(DISALLOWED_PUBLIC_PREFIX_MESSAGE));
  }
}
