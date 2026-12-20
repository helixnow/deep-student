import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), getSetting: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('../settingsApi', () => ({ getSetting: mocks.getSetting, saveSetting: vi.fn() }));
vi.mock('../shared', () => ({ isTauriRuntime: true, invokeWithDebug: vi.fn() }));
vi.mock('../i18n', () => ({ t: (key: string) => key }));
vi.mock('../../debug-panel/debugMasterSwitch', () => ({ debugLog: { log: vi.fn(), warn: vi.fn() } }));

import { collectLocalStorageForBackup, hydrateWebviewSettingsFromBackup } from '../systemApi';

const portable = {
  'dstu-skill-defaults': '["math"]', 'dstu-skill-favorites': '["reading"]',
  essay_draft_42: 'draft', daily_practice_target_42: '5', qbank_last_question_42: 'q1',
};
const deviceOnly = {
  'chat-v2:default-permission-preset': 'foreign', 'dstu-default-permission-preset': 'foreign',
  'dstu-skill-trust-overrides': '{}', 'dstu-auto-sync': 'true', cloud_storage_config_v2: 'remote',
  anki_connect_settings: 'foreign', cookie: 'foreign',
};

function local(values: Record<string, string>) {
  const items = new Map(Object.entries(values));
  vi.stubGlobal('localStorage', {
    get length() { return items.size; },
    key: (n: number) => [...items.keys()][n] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
  });
  return items;
}

describe('WebView backup preferences', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

  it('collects drafts, study position and skill preferences without device settings', () => {
    local({ ...portable, ...deviceOnly });
    expect(collectLocalStorageForBackup()).toEqual(portable);
  });

  it.each(['file', 'sqlite'])('does not inherit permissions from an old %s snapshot', async source => {
    const current = { 'chat-v2:default-permission-preset': 'local', 'dstu-theme-mode': 'dark' };
    const items = local(current);
    const snapshot = { ...portable, ...deviceOnly, 'dstu-theme-mode': 'light' };
    mocks.invoke.mockResolvedValue(source === 'file' ? { exists: true, settings: snapshot } : { exists: false });
    mocks.getSetting.mockResolvedValue(JSON.stringify(snapshot));
    expect(await hydrateWebviewSettingsFromBackup()).toBe(Object.keys(portable).length);
    expect(Object.fromEntries(items)).toEqual({ ...portable, ...current });
  });
});
