import { describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../storage/database.ts';
import { PROFILES } from '../../storage/profiles.ts';
import {
  deleteSettingRowsByPrefix,
  listSettingRowsByPrefix,
  saveSettingRow,
} from '../repository/settings.ts';
import {
  ensurePublicSettingKey,
  ensurePublicSettingPrefix,
  isAllowedPublicSettingKey,
  PUBLIC_SETTING_KEY_ALLOWLIST,
  PUBLIC_SETTING_PREFIX_ALLOWLIST,
} from '../public-key-policy.ts';

describe('platform/settings public-key-policy', () => {
  it('permits every exact allowlisted key and approved namespace prefix', () => {
    expect(PUBLIC_SETTING_KEY_ALLOWLIST.size).toBeGreaterThan(10);
    expect(PUBLIC_SETTING_PREFIX_ALLOWLIST.length).toBeGreaterThan(20);

    for (const key of [
      'app_initialized',
      'theme',
      'language',
      'autoSave',
      'auto_save',
      'model_assignments',
      'desktop.workbenchMode',
      'desktop.workbenchBrowserNetworkMode',
      'mcp.tools.namespace_prefix',
      'web_search.api_key.tavily',
      'web_search.searxng.api_key',
      'essay.draft.new',
      'essay.draft.sess_1',
      'essay_grading.session_mode.sess_1',
      'essay_grading.session_context.sess_1',
      'voice_input.config',
      'quick_assistant.pinned',
      'anki_connect_enabled',
      'plugin.ilinkbot.enabled',
      'user_agreement_accepted',
      'system-notification-policy',
      'sentry_error_reporting_enabled',
      'shortcuts.custom',
      'pomodoro.settings',
      'sidebar.translucent',
      'webview.localstorage.backup',
      'opencode_go.plan',
      'vendor_models.openai',
      'vendor_models_time.openai',
    ]) {
      expect(isAllowedPublicSettingKey(key), key).toBe(true);
      expect(() => ensurePublicSettingKey(key)).not.toThrow();
    }

    for (const prefix of [
      'mcp.tools.',
      'web_search.api_key.',
      'essay.draft.',
      'essay_grading.',
      'desktop.',
      'tool_approval.',
      'vendor_models.',
      'vendor_models_time.',
    ]) {
      expect(() => ensurePublicSettingPrefix(prefix)).not.toThrow();
    }
  });

  it('rejects internal, auth, secrets, SSOT-managed, sensitive-pattern, and arbitrary unapproved keys', () => {
    for (const badKey of [
      '',
      ' theme ',
      'internal.oauth.openai_codex.session',
      'internal.anything',
      'auth.session_token',
      'secrets.master_seed',
      '__sync_internal',
      'cloud_storage.config.safe_v1',
      'cloud_storage_credentials',
      'builtin_vendors_snapshot',
      'api_configs',
      'vendor_configs',
      'plugin.ilinkbot.credentials',
      'plugin.ilinkbot.credentials.v2',
      'deepseek.api_key',
      'deepseek.apiKey',
      'ocr.api_key',
      'siliconflow.api_key',
      'connectors.notion.api_key',
      'connectors.slack.token',
      'connectors.github.secret',
      'connectors.smtp.password',
      'openai.api_key',
      'custom.api_key',
      'unlisted_random_key',
      'custom_unknown.namespace',
    ]) {
      expect(isAllowedPublicSettingKey(badKey), badKey).toBe(false);
      expect(() => ensurePublicSettingKey(badKey), badKey).toThrow();
    }

    for (const badPrefix of [
      '',
      ' ',
      'i',
      'internal.',
      'internal.oauth.',
      'auth.',
      'secrets.',
      '__',
      'api_configs',
      'vendor_configs',
      'plugin.ilinkbot.credentials',
      'deepseek.api_key',
      'connectors.slack.token',
      'cloud_storage.config',
      'cloud_storage_credentials',
      'arbitrary.',
      '%',
      '_',
    ]) {
      expect(() => ensurePublicSettingPrefix(badPrefix), badPrefix).toThrow();
    }
  });

  it('escapes LIKE wildcards (_, %, \\) in prefix queries so deepstudent_ does not match deepstudent.*', () => {
    const db = new SqliteDatabase({ name: 'settings-like-escape-test', path: ':memory:', profile: PROFILES.plain });
    try {
      db.rawConnection().exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
      saveSettingRow(db, 'deepstudent_consent', '1', '2026-11-29T01:00:00Z');
      saveSettingRow(db, 'deepstudent.theme', 'dark', '2026-11-29T02:00:00Z');
      saveSettingRow(db, 'deepstudentXother', 'x', '2026-11-29T03:00:00Z');
      saveSettingRow(db, 'ui.100%width', 'true', '2026-11-29T04:00:00Z');
      saveSettingRow(db, 'ui.1000width', 'false', '2026-11-29T05:00:00Z');

      const underscored = listSettingRowsByPrefix(db, 'deepstudent_');
      expect(underscored.map((r) => r.key)).toEqual(['deepstudent_consent']);

      const percentEscaped = listSettingRowsByPrefix(db, 'ui.100%');
      expect(percentEscaped.map((r) => r.key)).toEqual(['ui.100%width']);

      const deleted = deleteSettingRowsByPrefix(db, 'deepstudent_');
      expect(deleted).toBe(1);
      expect(listSettingRowsByPrefix(db, 'deepstudent.').map((r) => r.key)).toEqual(['deepstudent.theme']);
      expect(listSettingRowsByPrefix(db, 'deepstudent_')).toEqual([]);
    } finally {
      db.close();
    }
  });
});
