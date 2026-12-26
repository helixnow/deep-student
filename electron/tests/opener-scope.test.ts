import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BuiltinAcl, deriveScopes, openerApplicationMatches, openerUrlAllowed, openerUrlEntries } from '../shell/capabilities.ts';

const roots: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'f2-opener-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function capability(dir: string, name: string, permissions: unknown[]): void {
  writeFileSync(join(dir, name), JSON.stringify({ identifier: name.replace(/\.json$/, ''), permissions }));
}

it('opener capability entries carry path, url and app constraints', () => {
  const dir = temp();
  capability(dir, 'default.json', [
    'opener:default',
    { identifier: 'opener:allow-open-path', allow: [{ path: '$APPDATA/**' }, { path: '$DOWNLOAD/**', app: true }, { path: '$TEMP/**', app: 'Preview' }] },
    { identifier: 'opener:allow-open-url', allow: [{ url: 'https://example.com/*', app: 'Firefox' }, { url: 'https://*/*', app: false }] },
  ]);
  const scopes = deriveScopes(dir, 'darwin');
  expect(scopes.openerPathAllow).toEqual([
    { path: '$APPDATA/**', app: null },
    { path: '$DOWNLOAD/**', app: true },
    { path: '$TEMP/**', app: 'Preview' },
  ]);
  expect(scopes.openerUrlAllow).toContainEqual({ url: 'https://example.com/*', app: 'Firefox' });
  expect(scopes.openerUrlAllow).toContainEqual({ url: 'https://*/*', app: false });
  expect(scopes.openerUrlAllow).toContainEqual({ url: 'mailto:*', app: null });
});

it('opener app constraints follow tauri-plugin-opener Application::matches', () => {
  expect(openerApplicationMatches(null, null)).toBe(true);
  expect(openerApplicationMatches(null, 'Firefox')).toBe(false);
  expect(openerApplicationMatches(true, null)).toBe(true);
  expect(openerApplicationMatches(true, 'Firefox')).toBe(true);
  expect(openerApplicationMatches(false, null)).toBe(false);
  expect(openerApplicationMatches(false, 'Firefox')).toBe(false);
  expect(openerApplicationMatches('Firefox', 'Firefox')).toBe(true);
  expect(openerApplicationMatches('Firefox', 'firefox')).toBe(false);
  expect(openerApplicationMatches('Firefox', null)).toBe(false);
});

it('default capability grants path entries to the default application only', () => {
  const scopes = deriveScopes(join(import.meta.dirname, '..', '..', 'resources/app', 'capabilities'), 'darwin');
  expect(scopes.openerPathAllow.length).toBeGreaterThan(0);
  expect(scopes.openerPathAllow.every((entry) => entry.app === null)).toBe(true);
  expect(scopes.openerUrlAllow).toEqual([
    { url: 'mailto:*', app: null },
    { url: 'tel:*', app: null },
    { url: 'http://*', app: null },
    { url: 'https://*', app: null },
    { url: 'http://127.0.0.1:*/deepstudent-bili-bridge/v1/', app: null },
    { url: 'http://127.0.0.1:*/deepstudent-bili-bridge/v1/deepstudent-bili-bridge.user.js', app: null },
  ]);
});

it('default capability allows only the two exact loopback Bilibili bridge URLs on dynamic ports', () => {
  const capabilitiesDir = join(import.meta.dirname, '..', '..', 'resources/app', 'capabilities');
  const mainLocal = { window: 'main', webview: 'main' };
  const allowedUrls = [
    'http://127.0.0.1:40347/deepstudent-bili-bridge/v1/#436808ba7a374acfb84a3c632150d663321385b4349a4fc680514040a4a5e0b5',
    'http://127.0.0.1:41235/deepstudent-bili-bridge/v1/deepstudent-bili-bridge.user.js',
    'https://example.com/docs',
    'http://example.com/',
    'mailto:user@example.com',
    'tel:+123456',
  ];
  const deniedUrls = [
    'http://127.0.0.1:41235/deepstudent-bili-bridge/v1/probe/seed',
    'http://127.0.0.1:41235/deepstudent-bili-bridge/v1/probe/redirect',
    'http://127.0.0.1:41235/deepstudent-bili-bridge/v1/other',
    'http://127.0.0.1:41235/deepstudent-bili-bridge/v1/deepstudent-bili-bridge.user.js/extra',
    'http://127.0.0.1:41235/deepstudent-bili-bridge/v1/../../admin',
    'http://127.0.0.1:41235/',
    'http://127.0.0.1:8080/admin',
    'http://localhost:41235/deepstudent-bili-bridge/v1/',
    'http://evil.example:41235/deepstudent-bili-bridge/v1/',
    'http://127.0.0.1.evil.example:41235/deepstudent-bili-bridge/v1/deepstudent-bili-bridge.user.js',
    'https://127.0.0.1:41235/deepstudent-bili-bridge/v1/',
    'file:///deepstudent-bili-bridge/v1/deepstudent-bili-bridge.user.js',
  ];

  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const acl = BuiltinAcl.fromDirectory(capabilitiesDir, platform);
    const derived = deriveScopes(capabilitiesDir, platform);
    const callScope = acl.authorize('plugin:opener|open_url', mainLocal);
    expect(callScope, platform).not.toBeNull();
    const callAllow = openerUrlEntries(callScope!.allow);
    const callDeny = openerUrlEntries(callScope!.deny);
    const allowed = (url: string, withApp: string | null = null) =>
      openerUrlAllowed(derived.openerUrlAllow, url, withApp)
      && !openerUrlAllowed(callDeny, url, withApp)
      && openerUrlAllowed(callAllow, url, withApp);

    for (const url of allowedUrls) {
      expect(allowed(url), `${platform} should allow ${url}`).toBe(true);
    }
    for (const url of deniedUrls) {
      expect(allowed(url), `${platform} should deny ${url}`).toBe(false);
    }
    // Never allow selecting an external executable (`with`) even for bridge URLs.
    expect(allowed(allowedUrls[0]!, 'Firefox'), `${platform} with app`).toBe(false);
    expect(allowed(allowedUrls[1]!, 'Firefox'), `${platform} with app`).toBe(false);

    // Non-main webviews and remote origins remain completely unauthorized for opener|open_url.
    for (const unauthorized of [
      { window: 'main', webview: 'browser-content', origin: 'https://attacker.example' },
      { window: 'main', webview: 'main', origin: 'https://attacker.example' },
      { window: 'quick-assistant', webview: 'quick-assistant' },
      { window: 'pomodoro-mini', webview: 'pomodoro-mini' },
    ]) {
      expect(acl.authorize('plugin:opener|open_url', unauthorized), `${platform} ${JSON.stringify(unauthorized)}`).toBeNull();
    }
  }
});

it('capability files decode like tauri-utils CapabilityFile and fail closed on bad input', () => {
  const dir = temp();
  writeFileSync(join(dir, 'a.json'), JSON.stringify([{ identifier: 'list-cap', permissions: ['fs:allow-download-read'], extra: 1 }]));
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ capabilities: [{ identifier: 'named', permissions: ['fs:allow-temp-write'], platforms: ['linux'] }] }));
  writeFileSync(join(dir, 'c.json'), JSON.stringify({ identifier: 'ios-only', permissions: ['fs:allow-home-read'], platforms: ['iOS'] }));
  expect(deriveScopes(dir, 'linux').fsAllow).toEqual(['$DOWNLOAD', '$DOWNLOAD/*', '$TEMP', '$TEMP/*']);

  const bad = (content: unknown, message: string) => {
    const d = temp();
    writeFileSync(join(d, 'x.json'), JSON.stringify(content));
    expect(() => deriveScopes(d, 'linux')).toThrow(message);
  };
  bad({ identifier: 'x' }, 'missing field `permissions`');
  bad({ identifier: 'x', permissions: ['fs:allow-home-read'], platforms: ['Linux'] }, 'unknown variant `Linux`');
  bad({ identifier: 'x', permissions: ['Bad::id'] }, "invalid plugin or permission identifier 'Bad::id'");
  bad({ identifier: 'x', permissions: [{ identifier: 'fs:default', allow: {} }] }, 'invalid type: map, expected a sequence');
  bad({ identifier: 'x', permissions: [], windows: null }, 'invalid type: null, expected a sequence');
  bad([{ identifier: 'x', permissions: [] }, { identifier: 'x', permissions: [] }], 'capability with identifier `x` already exists');
});

it('the shipped src-tauri capabilities decode on every desktop platform', () => {
  const dir = new URL('../../resources/app/capabilities/', import.meta.url).pathname;
  for (const platform of ['linux', 'darwin', 'win32'] as const) expect(deriveScopes(dir, platform).fsAllow.length).toBeGreaterThan(0);
});

it('the file loader keeps its prefix and file checks around the shared kernel decoder', () => {
  const dir = temp();
  const file = join(dir, 'a.json');
  writeFileSync(file, JSON.stringify({ identifier: 'shared', permissions: ['fs:allow-temp-read'], platforms: [{ linux: null }] }));
  expect(deriveScopes(dir, 'linux').fsAllow).toEqual(['$TEMP', '$TEMP/*']);
  writeFileSync(file, JSON.stringify({ identifier: 'shared', permissions: ['Bad::id'] }));
  expect(() => deriveScopes(dir, 'linux')).toThrow(
    `failed to parse capability file ${file}: invalid plugin or permission identifier 'Bad::id': identifiers can only include a single separator '58'`,
  );
  writeFileSync(file, Buffer.from([0x7b, 0xff, 0x7d]));
  expect(() => deriveScopes(dir, 'linux')).toThrow(`failed to parse capability file ${file}:`);
  writeFileSync(file, '\ufeff{"identifier":"shared","permissions":[]}');
  expect(() => deriveScopes(dir, 'linux')).toThrow(`failed to parse capability file ${file}:`);
  writeFileSync(file, '{"identifier":"shared","permissions":[]}');
  writeFileSync(join(dir, 'b.json'), '{"identifier":"shared","permissions":[]}');
  expect(() => deriveScopes(dir, 'linux')).toThrow('capability with identifier `shared` already exists');
});
