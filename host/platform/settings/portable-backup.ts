import { isBackupEligibleKey } from '../../../contracts/backup-preferences.ts';
import type { ApiConfig, ModelAssignments } from '../../../contracts/ipc/generated/L02-llm-manager.ts';
import { isSensitiveKey } from '../secrets/sensitive-key.ts';
import { win32 } from '../util/path.ts';
import {
  DENIED_PUBLIC_SETTING_EXACT_KEYS,
  DENIED_PUBLIC_SETTING_PREFIXES,
  isDeniedSensitivePublicSettingKey,
} from './public-key-policy.ts';

export const CLOUD_CONFIG_SSOT_SETTING_KEY = 'cloud_storage.config.safe_v1';
export const CLOUD_CREDENTIAL_KEYS = [
  'cloud_storage_credentials',
  'cloud_storage_credentials_staged',
  'cloud_storage_credentials_generation',
] as const;

export const SYNC_PREFERENCES = ['sync.include_plugins', 'sync.include_skills', 'sync.merge_strategy'] as const;
export const PLUGIN_SCHEDULE_PREFIX = 'plugin.schedule.';
export const ILINKBOT_ENABLED_KEY = 'plugin.ilinkbot.enabled';
const DEVICE_STATE = new Set([
  ...SYNC_PREFERENCES,
  ILINKBOT_ENABLED_KEY,
  'ds.sync.mergeStrategy.v1',
  CLOUD_CONFIG_SSOT_SETTING_KEY,
  ...CLOUD_CREDENTIAL_KEYS,
  'dstu-auto-sync',
  'chat-v2:default-permission-preset',
  'dstu-default-permission-preset',
  'data_governance.pending_full_snapshot_push',
  'data_governance.last_sync_at',
  'internal.sync.last_instance',
  'skill.ui.enable_overrides',
  'skill.ui.trust_overrides',
  'dstu-skill-enable-overrides',
  'dstu-skill-trust-overrides',
  'deep-student.skill-enable-overrides',
  'deep-student.skill-trust-overrides',
  'cloud_storage_config_v2',
  'cloud_storage_config',
  'anki_connect_settings',
  'backup.config',
  'backup.last_auto_backup_time',
  'backup.auto_backup_status',
]);

export const WEBVIEW_MIRROR_KEY = 'webview.localstorage.backup';

/** Execution history and grants belong to the destination, including in the WebView mirror. */
export function isRestoreLocalSetting(key: string): boolean {
  return DEVICE_STATE.has(key) || key.startsWith(PLUGIN_SCHEDULE_PREFIX);
}

/** Legacy snapshots can still contain plaintext settings from before SecureStore migration. */
export function isPrivateBackupSetting(key: string): boolean {
  return isRestoreLocalSetting(key)
    || key === 'llm_providers' || key === WEBVIEW_MIRROR_KEY
    || DENIED_PUBLIC_SETTING_EXACT_KEYS.has(key)
    || DENIED_PUBLIC_SETTING_PREFIXES.some(prefix => key.startsWith(prefix))
    || isDeniedSensitivePublicSettingKey(key)
    || isSensitiveKey(key);
}

// A plaintext archive includes user documents. It must not also take every
// arbitrary app, connector and device setting accepted by generic settings IPC.
const PORTABLE_PREFERENCES = new Set([
  'theme', 'theme_palette', 'theme_custom_color', 'language', 'lang', 'ui.lang',
  'autoSave', 'auto_save', 'default_template_id', 'exam_horizon_by_space',
  'markdownRendererMode', 'maxChatHistory', 'pomodoro.settings', 'pdf.settings',
  'rag_enabled', 'rag_top_k', 'shortcuts.custom', 'sidebar.translucent',
  'skill.ui.favorites', 'skill.ui.bundles', 'translation.promptTemplates.v1',
]);

const MODEL_FIELDS = {
  string: ['id', 'model', 'name', 'label', 'provider', 'providerType', 'apiProtocol', 'modelAdapter', 'reasoningEffort',
    'reasoningMode', 'geminiApiVersion', 'effort', 'verbosity'],
  boolean: ['enabled', 'isMultimodal', 'isReasoning', 'isEmbedding', 'isReranker', 'isImageGeneration',
    'supportsTools', 'supportsReasoning', 'thinkingEnabled', 'includeThoughts', 'enableThinking',
    'isBuiltin', 'isFavorite', 'reasoningSplit', 'supportsOpenaiResponses'],
  number: ['maxOutputTokens', 'temperature', 'thinkingBudget', 'minP', 'topK', 'topPOverride',
    'frequencyPenaltyOverride', 'presencePenaltyOverride', 'repetitionPenalty', 'maxTokensLimit', 'contextWindow'],
} satisfies Record<string, (keyof ApiConfig | 'provider' | 'label')[]>;

/** Model IDs also accept local model filenames. A slash in org/model or a tag like llama:7b is ordinary. */
function isDeviceLocation(input: string, libraryPath = false): boolean {
  const value = input.trim();
  if (libraryPath && /^(?:vfs|dstu):\/\//i.test(value)) return false;
  if (/^(?:file:|[a-z][a-z0-9+.-]*:\/\/|~[\\/])/i.test(value)) return true;
  if (libraryPath && /^\/(?!\/)/.test(value)) {
    // DSTU logical paths are also rooted, e.g. /数学/file_42. Keep those display paths.
    return /^\/(?:Users|home|Volumes|private|var\/mobile|storage\/emulated|sdcard|data\/user|mnt|media|tmp)\//i.test(value);
  }
  // The portable Windows parser also recognizes POSIX roots and network shares.
  return win32.isAbsolute(value);
}

/** Keep identifiers needed by assignments, never vendor credentials, URLs, headers or free-form request bodies. */
export function portableModelRecords(records: readonly unknown[]): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = [];
  for (const item of records) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== 'string' || !record.id || isDeviceLocation(record.id)) continue;
    const model: Record<string, unknown> = {};
    for (const [type, keys] of Object.entries(MODEL_FIELDS)) {
      for (const key of keys) {
        const value = record[key];
        if (typeof value === type && (typeof value !== 'string' || !isDeviceLocation(value))) model[key] = value;
      }
    }
    result.push(model);
  }
  return result;
}

const ASSIGNMENTS = [
  'model2_config_id', 'review_analysis_model_config_id', 'anki_card_model_config_id',
  'qbank_ai_grading_model_config_id', 'qbank_ai_generation_model_config_id', 'embedding_model_config_id',
  'reranker_model_config_id', 'chat_title_model_config_id', 'exam_sheet_ocr_model_config_id',
  'translation_model_config_id', 'vl_embedding_model_config_id', 'vl_reranker_model_config_id',
  'memory_decision_model_config_id', 'voice_input_asr_model_config_id', 'image_generation_model_config_id',
  'compaction_model_config_id', 'translation_display_mode', 'chat',
] satisfies (keyof ModelAssignments | 'chat')[];

export function portableModelAssignments(raw: unknown): Record<string, string | null> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const result: Record<string, string | null> = {};
  for (const key of ASSIGNMENTS) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === null || (typeof value === 'string' && !isDeviceLocation(value))) result[key] = value;
  }
  return result;
}

const LOCAL_FIELDS = new Set([
  'account', 'accountid', 'userid', 'username', 'deviceid', 'device',
  'baseurl', 'endpoint', 'credentials', 'authorization', 'headers', 'cookie',
  'apikey', 'apikeys', 'password', 'token', 'accesstoken', 'refreshtoken', 'secret', 'extrabody',
]);
const PATH_FIELDS = new Set(['path', 'localpath', 'filepath', 'directory', 'folderpath', 'resourcepath']);

function portablePreference(key: string, raw: unknown): string | null {
  if (typeof raw !== 'string' || isPrivateBackupSetting(key)) return null;
  // Only migrate the intended essay content as-is, even if it contains JSON examples.
  if (key.startsWith('essay.draft.') || key.startsWith('essay_draft_')) return raw;
  if (!PORTABLE_PREFERENCES.has(key) && (!isBackupEligibleKey(key) || key.startsWith('skill.builtin.'))) return null;
  if (!/^\s*[{[]/.test(raw)) return raw;
  try {
    const clean = JSON.parse(raw, (field, value: unknown) => {
      const name = field.replace(/[_-]/g, '').toLowerCase();
      if (isPrivateBackupSetting(field) || LOCAL_FIELDS.has(name)) return undefined;
      if (PATH_FIELDS.has(name)) {
        // Only learning-hub shortcuts define resource/folder display paths in the portable preferences.
        const libraryPath = key === 'learning-hub-desktop' && (name === 'resourcepath' || name === 'folderpath');
        if (!libraryPath || typeof value !== 'string' || isDeviceLocation(value, true)) return undefined;
      }
      return value;
    });
    return JSON.stringify(clean);
  } catch { return null; }
}

/** Both the JSON file and the SQLite mirror can hold the only copy of an unsaved essay. */
export function sanitizeWebviewSettings(raw: string, portable = false): string {
  let values: unknown;
  try { values = JSON.parse(raw); } catch { return '{}'; }
  if (!values || typeof values !== 'object' || Array.isArray(values)) return '{}';
  let changed = false;
  const settings = values as Record<string, unknown>;
  for (const [key, value] of Object.entries(settings)) {
    const safe = portable ? portablePreference(key, value) : (isPrivateBackupSetting(key) ? null : value);
    if (safe !== null && safe === value) continue;
    if (safe === null) delete settings[key];
    else settings[key] = safe;
    changed = true;
  }
  return portable || changed ? JSON.stringify(values) : raw;
}

/** Shared by the portable ZIP copy and the legacy unified JSON command on every host. */
export function portableSettingValue(key: string, raw: string): string | null {
  if (key === WEBVIEW_MIRROR_KEY) {
    const safe = sanitizeWebviewSettings(raw, true);
    return safe === '{}' ? null : safe;
  }
  if (key === 'model_profiles' || key === 'model_assignments') {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return null; }
    const safe = key === 'model_assignments' ? portableModelAssignments(parsed)
      : Array.isArray(parsed) ? portableModelRecords(parsed) : null;
    return safe === null ? null : JSON.stringify(safe);
  }
  return portablePreference(key, raw);
}
