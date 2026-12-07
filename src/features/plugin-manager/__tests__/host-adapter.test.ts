import { describe, expect, it, vi } from 'vitest';
import { HostPluginManagerAdapter, MANAGER_COMMANDS, managerError, managerSchema, createHostPluginManagerAdapter } from '../host-adapter';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));

function setup() {
  let revision = 'profile-1';
  const invoke = vi.fn(async (command: string, args: Record<string, unknown>) => {
    switch (command) {
      case MANAGER_COMMANDS.list: return { revision, safeMode: false, plugins: [
        { id: 'example.web-search', origin: 'community', version: '1.0.0', platforms: ['desktop'], enabled: false,
          state: 'disabled', hasConfig: false, consent: { matched: false }, permissions: [], services: [],
          displayName: 'Web search', author: 'Example', icon: 'MagnifyingGlass', description: 'Search locally', category: 'resources', trust: 'restricted', source: 'package' },
      ] };
      case MANAGER_COMMANDS.config: return { id: args.id, revision, values: { label: 'validated' }, schema: { fields: [{ path: 'label', type: 'string', description: '名称' }] } };
      case MANAGER_COMMANDS.save:
      case MANAGER_COMMANDS.setEnabled:
      case MANAGER_COMMANDS.uninstall: revision = 'profile-2'; return { id: args.id, revision };
      case MANAGER_COMMANDS.consent: return { ...args, permissionsDigest: 'digest' };
      case MANAGER_COMMANDS.setTrust: return { ...args, source: 'package', permissionsDigest: 'digest' };
      case MANAGER_COMMANDS.install:
      case MANAGER_COMMANDS.installUrl: revision = 'profile-2'; return { id: 'example.web-search', version: '2.0.0', enabled: false, revision,
        consentRequired: { code: 'CONSENT_REQUIRED', id: 'example.web-search', version: '2.0.0', permissions: [] }, rollback: 'not-needed' };
      case MANAGER_COMMANDS.resetProfile: revision = 'profile-clean-1'; return { backedUpTo: '/data/plugins/user.profile.json.corrupt.bak', revision };
      default: throw new Error(`Unexpected command: ${command}`);
    }
  });
  const choosePackage = vi.fn(async (): Promise<string | null> => '/chosen/sample.dstuplugin');
  const adapter = new HostPluginManagerAdapter({ platform: 'desktop', invoke: invoke as never, choosePackage });
  return { invoke, choosePackage, adapter };
}

describe('HostPluginManagerAdapter', () => {
  it('RF-P6-manager-cards: maps dependency, contribution, agent-tool and consent-reason fields from the Host list', async () => {
    const invoke = vi.fn(async () => ({ revision: 'r', safeMode: false, plugins: [
      { id: 'dstu.platform.storage', origin: 'builtin', platforms: ['desktop'], enabled: true, state: 'running', hasConfig: false,
        permissions: [], services: ['storage'], requiredBy: ['dstu.notes'], contributes: [], agentTools: [] },
      { id: 'workshop.timetable', origin: 'community', version: '1.1.0', platforms: ['desktop'], enabled: true, state: 'disabled', hasConfig: false,
        permissions: ['agent:tools'], services: [], contributes: ['agent.tools'], agentTools: [{ name: 'today', title: '查课表' }],
        consent: { matched: false, code: 'CONSENT_REQUIRED', reason: 'content', grantedPermissions: [] } },
      { id: 'legacy.entry', origin: 'community', platforms: [], enabled: false, state: 'disabled', hasConfig: false, permissions: [], services: [] },
    ] }));
    const adapter = new HostPluginManagerAdapter({ platform: 'desktop', invoke: invoke as never, choosePackage: vi.fn() });
    const [storage, timetable, legacy] = (await adapter.list()).plugins;
    expect(storage).toMatchObject({ requiredBy: ['dstu.notes'], contributes: [], agentTools: [] });
    expect(timetable).toMatchObject({ consent: 'required', consentReason: 'content', contributes: ['agent.tools'], agentTools: [{ name: 'today', title: '查课表' }] });
    // Older Hosts without the fields still list cleanly.
    expect(legacy).toMatchObject({ requiredBy: [], contributes: [], agentTools: [] });
    expect(legacy).not.toHaveProperty('consentReason');
  });

  it('uses the native file picker filter and the statically named production invoke bridge', async () => {
    const { invoke } = await import('@tauri-apps/api/core');
    const { open } = await import('@tauri-apps/plugin-dialog');
    const fake = setup();
    vi.mocked(invoke).mockImplementation(fake.invoke as never);
    vi.mocked(open).mockResolvedValue('/chosen/sample.dstuplugin');
    const adapter = createHostPluginManagerAdapter('desktop');
    await adapter.list();
    await adapter.readConfig('example.web-search');
    await adapter.saveConfig('example.web-search', {}, 'profile-1');
    await adapter.grantConsent({ id: 'example.web-search', version: '1.0.0', permissions: [] });
    await adapter.reload();
    await adapter.setTrust({ id: 'example.web-search', version: '1.0.0', permissions: [] }, 'restricted');
    await adapter.uninstall('example.web-search');
    expect(await adapter.importPackage()).toMatchObject({ status: 'installed' });
    expect(await adapter.installPackageFromUrl('https://example.com/pack.dspack')).toMatchObject({ status: 'installed' });
    expect(await adapter.resetProfile()).toEqual({ backedUpTo: '/data/plugins/user.profile.json.corrupt.bak', revision: 'profile-clean-1' });
    expect(open).toHaveBeenCalledWith({ multiple: false, directory: false, filters: [{ name: 'Deep Student Plugin', extensions: ['dstuplugin', 'dspack'] }] });
    expect(new Set(fake.invoke.mock.calls.map(([command]) => command))).toEqual(new Set(Object.values(MANAGER_COMMANDS)));
  });
  it('maps the inventory without conflating enabled intent and running state', async () => {
    const { adapter } = setup();
    expect(await adapter.list()).toMatchObject({ plugins: [{ id: 'example.web-search', runtime: 'stopped', enabled: false, consent: 'required',
      displayName: 'Web search', author: 'Example', icon: 'MagnifyingGlass', description: 'Search locally', category: 'resources', trust: 'restricted', source: 'package', permissions: [] }] });
  });

  it('uses the published commands, exact opaque revisions, and reads back validated config', async () => {
    const { adapter, invoke } = setup();
    const config = await adapter.readConfig('example.web-search');
    expect(config.revision).toBe('profile-1');
    expect(await adapter.saveConfig('example.web-search', { label: 'draft' }, config.revision))
      .toEqual({ ok: true, values: { label: 'validated' }, revision: 'profile-2' });
    expect(invoke).toHaveBeenCalledWith(MANAGER_COMMANDS.save, { id: 'example.web-search', values: { label: 'draft' }, revision: 'profile-1' });
    await adapter.list();
    await adapter.grantConsent({ id: 'example.web-search', version: '1.0.0', permissions: [] });
    await adapter.reload();
    await adapter.setEnabled('example.web-search', false);
    await adapter.setTrust({ id: 'example.web-search', version: '1.0.0', permissions: [] }, 'full');
    expect(invoke).toHaveBeenCalledWith(MANAGER_COMMANDS.setTrust, { id: 'example.web-search', version: '1.0.0', permissions: [], trust: 'full', confirmed: true });
    await adapter.uninstall('example.web-search');
    expect(await adapter.importPackage()).toMatchObject({ status: 'installed', enabled: false, consentRequired: { version: '2.0.0' } });
    expect(await adapter.installPackagePath('/staged/sample.dspack')).toMatchObject({ status: 'installed' });
    expect(await adapter.installPackageFromUrl('https://example.com/sample.dspack')).toMatchObject({ status: 'installed' });
    expect(await adapter.resetProfile()).toEqual({ backedUpTo: '/data/plugins/user.profile.json.corrupt.bak', revision: 'profile-clean-1' });
    expect(new Set(invoke.mock.calls.map(([command]) => command))).toEqual(new Set(Object.values(MANAGER_COMMANDS)));
    expect(invoke).toHaveBeenCalledWith(MANAGER_COMMANDS.install, { path: '/chosen/sample.dstuplugin', revision: 'profile-2' });
    expect(invoke).toHaveBeenCalledWith(MANAGER_COMMANDS.installUrl, { url: 'https://example.com/sample.dspack', revision: 'profile-2' });
    expect(invoke).toHaveBeenCalledWith(MANAGER_COMMANDS.resetProfile, {});
  });

  it('propagates profileCorrupted and profileError from plugin:manager|list and resets profile via static command', async () => {
    let corrupted = true;
    const invoke = vi.fn(async (command: string) => {
      if (command === MANAGER_COMMANDS.list) {
        return {
          revision: corrupted ? '' : 'profile-reset-2',
          safeMode: true,
          profileCorrupted: corrupted,
          profileError: corrupted ? 'PROFILE_READ_FAILED: Unexpected token } in JSON at position 12' : undefined,
          plugins: [],
        };
      }
      if (command === MANAGER_COMMANDS.resetProfile) {
        corrupted = false;
        return { backedUpTo: '/data/plugins/user.profile.json.corrupt-123.bak', revision: 'profile-reset-2' };
      }
      throw new Error(`Unexpected command: ${command}`);
    });
    const adapter = new HostPluginManagerAdapter({ platform: 'desktop', invoke: invoke as never, choosePackage: vi.fn() });

    const before = await adapter.list();
    expect(before.profileCorrupted).toBe(true);
    expect(before.profileError).toContain('Unexpected token');

    const reset = await adapter.resetProfile();
    expect(reset).toEqual({
      backedUpTo: '/data/plugins/user.profile.json.corrupt-123.bak',
      revision: 'profile-reset-2',
    });
    expect(invoke).toHaveBeenCalledWith('plugin:manager|reset-profile', {});

    const after = await adapter.list();
    expect(after.profileCorrupted).toBeUndefined();
    expect(after.profileError).toBeUndefined();
  });

  it('treats picker cancellation as no operation', async () => {
    const { adapter, choosePackage, invoke } = setup();
    choosePackage.mockResolvedValue(null);
    expect(await adapter.importPackage()).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('opens consent only for a structured refusal matching the requested plugin', async () => {
    const { adapter, invoke } = setup();
    await adapter.list();
    const reject = (id: string) => ({ error_type: 'Configuration', message: 'CONSENT_REQUIRED: review permissions',
      details: { code: 'CONSENT_REQUIRED', id, version: '1.0.0', permissions: ['service:log'] } });
    invoke.mockRejectedValueOnce(reject('example.web-search'));
    expect(await adapter.setEnabled('example.web-search', true)).toEqual({ ok: false, code: 'CONSENT_REQUIRED',
      consent: { id: 'example.web-search', version: '1.0.0', permissions: ['service:log'] } });
    invoke.mockRejectedValueOnce(reject('other.plugin'));
    expect(await adapter.setEnabled('example.web-search', true)).not.toHaveProperty('consent');
  });

  it('maps profile CAS conflicts while keeping SAFE_MODE_ACTIVE and Host error details', async () => {
    const { adapter, invoke } = setup();
    invoke.mockRejectedValueOnce({ message: 'PROFILE_CONFLICT: changed elsewhere' });
    expect(await adapter.saveConfig('example.web-search', {}, 'stale-token')).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    invoke.mockRejectedValueOnce({ message: 'SAFE_MODE_ACTIVE: writes forbidden' });
    expect(await adapter.uninstall('example.web-search')).toMatchObject({ ok: false, code: 'SAFE_MODE_ACTIVE' });
    expect(invoke.mock.calls.at(-1)?.[0]).toBe(MANAGER_COMMANDS.list); // always refresh after failed mutation
    expect(managerError(JSON.stringify({ message: 'CONFIG_INVALID: invalid input' })).code).toBe('CONFIG_INVALID');
  });

  it.each(['not-needed', 'restored', 'failed'] as const)('does not invent rollback success for %s', async (rollback) => {
    const { adapter, invoke } = setup();
    await adapter.list();
    invoke.mockRejectedValueOnce({ message: 'PLUGIN_PACKAGE_INVALID: bad archive', details: { code: 'PLUGIN_PACKAGE_INVALID', rollback } });
    expect(await adapter.importPackage()).toMatchObject({ status: 'rejected', code: 'PLUGIN_PACKAGE_INVALID',
      rollback: rollback === 'not-needed' ? 'unchanged' : rollback });
  });

  it('maps study-pack kind/declarative summaries and degraded broken plugins without displayName', async () => {
    const invoke = vi.fn(async () => ({
      revision: 'r2',
      safeMode: false,
      plugins: [
        {
          id: 'alice.kaoyan-pack',
          origin: 'community',
          version: '1.0.0',
          platforms: ['desktop', 'mobile'],
          enabled: true,
          state: 'running',
          hasConfig: false,
          permissions: [],
          services: [],
          kind: 'study-pack',
          tier: 'declarative',
          contributes: ['declarative.skills', 'declarative.rubrics'],
          declarative: {
            skills: ['考研数学证明教练'],
            rubrics: ['考研数学证明题严格批改'],
          },
          consent: { matched: true, code: null, reason: null, grantedPermissions: [] },
        },
        {
          id: 'broken.seeded',
          origin: 'community',
          platforms: ['desktop'],
          enabled: false,
          state: 'degraded',
          reason: 'MANIFEST_INVALID: package.json cannot be read as JSON',
          hasConfig: false,
          permissions: [],
          services: [],
        },
      ],
    }));
    const adapter = new HostPluginManagerAdapter({ platform: 'desktop', invoke: invoke as never, choosePackage: vi.fn() });
    const [pack, broken] = (await adapter.list()).plugins;
    expect(pack).toMatchObject({
      id: 'alice.kaoyan-pack',
      kind: 'study-pack',
      contributes: ['declarative.skills', 'declarative.rubrics'],
      declarative: {
        skills: ['考研数学证明教练'],
        rubrics: ['考研数学证明题严格批改'],
      },
      runtime: 'running',
      consent: 'granted',
    });
    expect(broken).toMatchObject({
      id: 'broken.seeded',
      runtime: 'error',
      degraded: { reason: 'MANIFEST_INVALID: package.json cannot be read as JSON' },
      version: '—',
    });
  });

  it('projects booleans/enums while preserving unsupported and hidden values outside editable fields', () => {
    expect(managerSchema({ fields: [{ path: 'mode', type: 'enum', options: ['fast', 'safe'] },
      { path: 'hidden', type: 'string', hidden: true }, { path: 'object', type: 'object', fields: [] }] }))
      .toMatchObject({ type: 'object', dict: { mode: { type: 'union' }, object: { type: 'object' } } });
    expect(managerSchema({ fields: [{ path: 'hidden', type: 'string', hidden: true }] })).toEqual({ type: 'object', dict: {} });
  });

  it('does not let a stale in-flight list() regress revision after setEnabled commits a newer revision', async () => {
    let resolveStaleList!: (value: unknown) => void;
    let listCallCount = 0;
    const setEnabledRevisions: string[] = [];

    const invoke = vi.fn(async (command: string, args: Record<string, unknown>) => {
      if (command === MANAGER_COMMANDS.list) {
        listCallCount += 1;
        if (listCallCount === 1) {
          return { revision: 'R0', safeMode: false, plugins: [] };
        }
        return new Promise((resolve) => {
          resolveStaleList = resolve;
        });
      }
      if (command === MANAGER_COMMANDS.setEnabled) {
        setEnabledRevisions.push(String(args.revision));
        return { id: args.id, enabled: args.enabled, revision: args.enabled ? 'R2' : 'R1' };
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    const adapter = new HostPluginManagerAdapter({ platform: 'desktop', invoke: invoke as never, choosePackage: vi.fn() });
    await adapter.list(); // revision = R0

    // Simulate UI_MANIFEST_V2_EVENT firing an in-flight list() while setEnabled(false) runs.
    const staleListPromise = adapter.list();
    expect(await adapter.setEnabled('dstu.chatanki', false)).toEqual({ ok: true });

    // Stale list() resolves AFTER setEnabled(false) committed R1.
    resolveStaleList({ revision: 'R0', safeMode: false, plugins: [] });
    await staleListPromise;

    // Immediate toggle back ON must submit R1, not regressed R0.
    expect(await adapter.setEnabled('dstu.chatanki', true)).toEqual({ ok: true });
    expect(setEnabledRevisions).toEqual(['R0', 'R1']);
  });

  it('returns the latest cached inventory instead of stale local payload when an out-of-order list() resolves late', async () => {
    let resolveSlowList!: (value: unknown) => void;
    let callSeq = 0;

    const invoke = vi.fn(async (command: string) => {
      if (command !== MANAGER_COMMANDS.list) throw new Error(`Unexpected command: ${command}`);
      callSeq += 1;
      if (callSeq === 1) {
        return new Promise((resolve) => {
          resolveSlowList = resolve;
        });
      }
      return {
        revision: 'R-fresh',
        safeMode: false,
        plugins: [
          {
            id: 'example.web-search',
            origin: 'community',
            version: '2.0.0',
            platforms: ['desktop'],
            enabled: true,
            state: 'running',
            hasConfig: false,
            permissions: [],
            services: [],
          },
        ],
      };
    });

    const adapter = new HostPluginManagerAdapter({ platform: 'desktop', invoke: invoke as never, choosePackage: vi.fn() });
    const stalePromise = adapter.list();
    const freshResult = await adapter.list();
    expect(freshResult.plugins[0]).toMatchObject({ id: 'example.web-search', enabled: true, runtime: 'running', version: '2.0.0' });

    resolveSlowList({
      revision: 'R-stale',
      safeMode: true,
      plugins: [
        {
          id: 'example.web-search',
          origin: 'community',
          version: '1.0.0',
          platforms: ['desktop'],
          enabled: false,
          state: 'disabled',
          hasConfig: false,
          permissions: [],
          services: [],
        },
      ],
    });

    const lateResult = await stalePromise;
    expect(lateResult.safeMode).toBe(false);
    expect(lateResult.plugins[0]).toMatchObject({ id: 'example.web-search', enabled: true, runtime: 'running', version: '2.0.0' });
  });
});
