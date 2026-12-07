/**
 * Browser 双闸：父闸缺失键必须遵循 resolveWorkbenchModeEnabled 默认 true，
 * 不得按裸 `=== 'true'` 把缺失当成关闭。
 *
 * 纯函数半边对齐 Rust `assert_settings_gates_open`；async 路径覆盖迁移副作用。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, notifyMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_cmd: string, _payload?: Record<string, unknown>) => null as unknown),
  notifyMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
// 父闸 resolveWorkbenchModeEnabled 的读写已收口到 settingsApi（jsdom 下非
// Tauri 运行时会落 localStorage 而非 invoke）——路由回 invokeMock，
// 让 mockSettingsStore 的 get_setting/save_setting 内存库继续生效。
vi.mock('@/utils/settingsApi', () => ({
  getSetting: (key: string) => invokeMock('get_setting', { key }),
  saveSetting: (key: string, value: string) => invokeMock('save_setting', { key, value }),
}));
vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => notifyMock(...args),
}));

import { BROWSER_SETTING_KEYS } from '../navigationPolicy';
import {
  __resetWorkbenchModeCacheForTest,
  activateBrowserCoVision,
  assertBrowserGatesOpen,
  assertBrowserLaunchable,
  BROWSER_AGENT_FEATURE_FLAG,
  deriveEffectiveBrowserCapability,
  resolveBrowserLaunchability,
  resolveEffectiveBrowserCapability,
  WORKBENCH_BROWSER_FEATURE_FLAG,
  WORKBENCH_MODE_MIGRATED_KEY,
  WORKBENCH_MODE_SETTING_KEY,
  BrowserGateClosedError,
  evaluateBrowserSettingsGates,
  interpretBrowserChildGateEnabled,
  resolveBrowserGates,
} from '../gates';

function mockSettingsStore(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
    if (cmd === 'get_setting') {
      return store.get(String(payload?.key)) ?? null;
    }
    if (cmd === 'save_setting') {
      store.set(String(payload?.key), String(payload?.value));
      return null;
    }
    return null;
  });
  return store;
}

describe('evaluateBrowserSettingsGates（对齐 Rust assert_settings_gates_open）', () => {
  it('父闸缺失 + 子闸 true → 开放', () => {
    const g = evaluateBrowserSettingsGates(null, 'true');
    expect(g).toMatchObject({
      workbenchModeEnabled: true,
      browserEnabled: true,
      open: true,
      closeMessage: null,
    });
    expect(evaluateBrowserSettingsGates(undefined, 'true').open).toBe(true);
    expect(evaluateBrowserSettingsGates('', 'true').open).toBe(true);
    expect(evaluateBrowserSettingsGates('  ', 'true').open).toBe(true);
  });

  it('父闸显式 false → 关（即使子闸 true）', () => {
    const g = evaluateBrowserSettingsGates('false', 'true');
    expect(g.open).toBe(false);
    expect(g.workbenchModeEnabled).toBe(false);
    expect(g.closeMessage).toBe('内置浏览器不可用：请先启用学习桌面');
    expect(evaluateBrowserSettingsGates('  false  ', 'true').open).toBe(false);
  });

  it('子闸仍 opt-in：缺失 / false → 关', () => {
    expect(evaluateBrowserSettingsGates(null, null).open).toBe(false);
    expect(evaluateBrowserSettingsGates(null, null).closeMessage).toBe(
      '内置浏览器不可用：请在设置中启用内置浏览器',
    );
    expect(evaluateBrowserSettingsGates('true', 'false').open).toBe(false);
    expect(interpretBrowserChildGateEnabled(null)).toBe(false);
    expect(interpretBrowserChildGateEnabled('TRUE')).toBe(true);
    expect(interpretBrowserChildGateEnabled('1')).toBe(true);
    expect(interpretBrowserChildGateEnabled('yes')).toBe(true);
    expect(interpretBrowserChildGateEnabled('on')).toBe(true);
    expect(interpretBrowserChildGateEnabled('false')).toBe(false);
  });
});

describe('resolveBrowserGates', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    notifyMock.mockReset();
    __resetWorkbenchModeCacheForTest();
  });

  it('desktop.workbenchMode 键缺失 → 父闸默认 true（并迁移），子闸仍需显式 true', async () => {
    const store = mockSettingsStore();

    const gates = await resolveBrowserGates();

    expect(gates.workbenchModeEnabled).toBe(true);
    expect(gates.browserEnabled).toBe(false);
    expect(gates.open).toBe(false);
    expect(store.get(WORKBENCH_MODE_SETTING_KEY)).toBe('true');
    expect(store.get(WORKBENCH_MODE_MIGRATED_KEY)).toBe('true');
  });

  it('父闸缺失 + 子闸显式 true → 双闸开放（不因父闸缺失误关）', async () => {
    mockSettingsStore({
      [BROWSER_SETTING_KEYS.enabled]: 'true',
    });

    const gates = await resolveBrowserGates();

    expect(gates.workbenchModeEnabled).toBe(true);
    expect(gates.browserEnabled).toBe(true);
    expect(gates.open).toBe(true);
    await expect(assertBrowserGatesOpen()).resolves.toMatchObject({ open: true });
  });

  it('显式关闭父闸 → assert 拒绝（与缺失默认相反）', async () => {
    mockSettingsStore({
      [WORKBENCH_MODE_SETTING_KEY]: 'false',
      [BROWSER_SETTING_KEYS.enabled]: 'true',
    });

    const gates = await resolveBrowserGates();
    expect(gates.workbenchModeEnabled).toBe(false);
    expect(gates.open).toBe(false);

    await expect(assertBrowserGatesOpen()).rejects.toBeInstanceOf(BrowserGateClosedError);
    await expect(assertBrowserGatesOpen()).rejects.toMatchObject({
      message: expect.stringContaining('学习桌面'),
    });
  });

  it('父闸开、子闸缺失 → 子闸关闭（opt-in 语义不变）', async () => {
    mockSettingsStore({
      [WORKBENCH_MODE_SETTING_KEY]: 'true',
    });

    const gates = await resolveBrowserGates();
    expect(gates.workbenchModeEnabled).toBe(true);
    expect(gates.browserEnabled).toBe(false);
    expect(gates.open).toBe(false);
    await expect(assertBrowserGatesOpen()).rejects.toMatchObject({
      message: expect.stringContaining('内置浏览器'),
    });
  });
});


describe('browser feature-flag launchability', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    __resetWorkbenchModeCacheForTest();
    mockSettingsStore({
      [WORKBENCH_MODE_SETTING_KEY]: 'true',
      [BROWSER_SETTING_KEYS.enabled]: 'true',
    });
  });

  function mockFlag(result: unknown, reject = false) {
    const settings = invokeMock.getMockImplementation();
    if (!settings) throw new Error('settings mock missing');
    invokeMock.mockImplementation(async (command, payload) => {
      if (command === 'is_feature_enabled') {
        if (reject) throw new Error('flag database unavailable');
        return result;
      }
      return settings(command, payload);
    });
  }

  it('uses the evaluated native flag instead of interpreting serialized rollout configuration', async () => {
    mockFlag(true);
    await expect(resolveBrowserLaunchability()).resolves.toMatchObject({
      open: true, featureFlagEnabled: true,
    });
    expect(invokeMock).toHaveBeenCalledWith('is_feature_enabled', {
      featureName: WORKBENCH_BROWSER_FEATURE_FLAG,
      userId: null,
    });
    expect(invokeMock).not.toHaveBeenCalledWith('get_feature_flags');
  });

  it.each([false, null, undefined, 'Enabled', { Gradual: 1 }])(
    'rejects a flag result that is not explicitly true: %j', async (value) => {
      mockFlag(value);
      await expect(resolveBrowserLaunchability()).resolves.toMatchObject({
        open: false, featureFlagEnabled: false,
      });
      await expect(assertBrowserLaunchable()).rejects.toBeInstanceOf(BrowserGateClosedError);
    },
  );

  it('keeps native browser commands gated when the flag read fails', async () => {
    mockFlag(undefined, true);
    await expect(resolveBrowserLaunchability()).resolves.toMatchObject({
      open: false, featureFlagEnabled: false, closeMessage: expect.stringContaining('重试'),
    });
    await expect(assertBrowserLaunchable()).rejects.toBeInstanceOf(BrowserGateClosedError);
  });
});

describe('deriveEffectiveBrowserCapability & activateBrowserCoVision', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    notifyMock.mockReset();
    __resetWorkbenchModeCacheForTest();
  });

  it('derives available | needs_activation | disabled_by_policy | unsupported accurately', () => {
    expect(deriveEffectiveBrowserCapability({
      workbenchModeEnabled: true,
      browserEnabled: true,
      browserFeatureFlagEnabled: true,
      agentControlEnabled: true,
      agentFeatureFlagEnabled: true,
      hostMode: 'unsupported',
      agentAutomationSupported: false,
    }).status).toBe('unsupported');

    expect(deriveEffectiveBrowserCapability({
      workbenchModeEnabled: true,
      browserEnabled: true,
      browserFeatureFlagEnabled: false,
      agentControlEnabled: true,
      agentFeatureFlagEnabled: false,
      hostMode: 'embedded',
      agentAutomationSupported: true,
    }).status).toBe('disabled_by_policy');

    expect(deriveEffectiveBrowserCapability({
      workbenchModeEnabled: true,
      browserEnabled: false,
      browserFeatureFlagEnabled: true,
      agentControlEnabled: false,
      agentFeatureFlagEnabled: false,
      hostMode: 'embedded',
      agentAutomationSupported: true,
    }).status).toBe('needs_activation');

    expect(deriveEffectiveBrowserCapability({
      workbenchModeEnabled: true,
      browserEnabled: true,
      browserFeatureFlagEnabled: true,
      agentControlEnabled: true,
      agentFeatureFlagEnabled: true,
      hostMode: 'embedded',
      agentAutomationSupported: true,
    }).status).toBe('available');
  });

  it('rereads effective host gates before reporting activation success and NEVER enables full-network mode', async () => {
    const store = new Map<string, string>([
      [WORKBENCH_MODE_SETTING_KEY, 'true'],
    ]);
    let agentFlagEnabled = false;
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'get_setting') return store.get(String(payload?.key)) ?? null;
      if (cmd === 'save_setting') {
        store.set(String(payload?.key), String(payload?.value));
        return null;
      }
      if (cmd === 'is_feature_enabled') {
        if (payload?.featureName === WORKBENCH_BROWSER_FEATURE_FLAG) return true;
        if (payload?.featureName === BROWSER_AGENT_FEATURE_FLAG) return agentFlagEnabled;
        return false;
      }
      if (cmd === 'update_feature_flag' && payload?.featureName === BROWSER_AGENT_FEATURE_FLAG) {
        agentFlagEnabled = payload?.action === 'enable';
        return null;
      }
      if (cmd === 'browser_get_surface_host_mode') return 'embedded';
      return null;
    });

    const before = await resolveEffectiveBrowserCapability();
    expect(before.status).toBe('needs_activation');

    const activated = await activateBrowserCoVision();
    expect(activated.ok).toBe(true);
    expect(activated.capability.status).toBe('available');
    expect(store.get(BROWSER_SETTING_KEYS.enabled)).toBe('true');
    expect(store.get(BROWSER_SETTING_KEYS.agentControl)).toBe('true');
    // NEVER enable full-network mode during onboarding!
    expect(store.has(BROWSER_SETTING_KEYS.networkMode)).toBe(false);
  });

  it('rolls back agentControl and returns disabled_by_policy when host policy keeps tools.browser_agent off', async () => {
    const store = new Map<string, string>([
      [WORKBENCH_MODE_SETTING_KEY, 'true'],
      [BROWSER_SETTING_KEYS.enabled, 'true'],
    ]);
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'get_setting') return store.get(String(payload?.key)) ?? null;
      if (cmd === 'save_setting') {
        store.set(String(payload?.key), String(payload?.value));
        return null;
      }
      if (cmd === 'is_feature_enabled') {
        if (payload?.featureName === WORKBENCH_BROWSER_FEATURE_FLAG) return true;
        return false; // tools.browser_agent stays false despite update_feature_flag
      }
      if (cmd === 'update_feature_flag') return null;
      if (cmd === 'browser_get_surface_host_mode') return 'embedded';
      return null;
    });

    const result = await activateBrowserCoVision();
    expect(result.ok).toBe(false);
    expect(result.capability.status).toBe('disabled_by_policy');
    expect(store.get(BROWSER_SETTING_KEYS.agentControl)).toBe('false');
    expect(store.has(BROWSER_SETTING_KEYS.networkMode)).toBe(false);
  });

  it('reports open=false and featureFlagEnabled=false in resolveBrowserLaunchability when hostMode is unsupported (e.g. unconfigured WebUI)', async () => {
    const store = new Map<string, string>([
      [WORKBENCH_MODE_SETTING_KEY, 'true'],
      [BROWSER_SETTING_KEYS.enabled, 'true'],
    ]);
    let hostMode = 'unsupported';
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'get_setting') return store.get(String(payload?.key)) ?? null;
      if (cmd === 'is_feature_enabled') return true;
      if (cmd === 'browser_get_surface_host_mode') return hostMode;
      return null;
    });

    const unconfigured = await resolveBrowserLaunchability();
    expect(unconfigured.open).toBe(false);
    expect(unconfigured.featureFlagEnabled).toBe(false);

    hostMode = 'remote';
    const configured = await resolveBrowserLaunchability();
    expect(configured.open).toBe(true);
    expect(configured.featureFlagEnabled).toBe(true);
  });
});
