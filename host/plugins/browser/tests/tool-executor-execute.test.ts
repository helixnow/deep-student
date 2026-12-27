import { createHash, webcrypto } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { preBudgetOutput, type ExecutionContext } from '../../../kernel/agent-api.ts';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { RuntimeRootsService } from '../../agent-workspace/api.ts';
import workspace from '../../agent-workspace/index.ts';
import type {
  BrowserSurfaceCreateOptions, BrowserSurfaceHost, SurfaceEventCallbacks,
} from '../api.ts';
import { BrowserRuntimeService } from '../src/browser-service.ts';
import type { BrowserDatabase } from '../src/database.ts';
import { f3FeatureFlags, loadF3Flags, settingsStore } from './support/f3-feature-flags.ts';
import type { JsonValue } from '../src/command-result.ts';
import { BrowserToolExecutor } from '../src/browser-tool-executor.ts';

const WORKBENCH_BROWSER_ENABLED = 'desktop.workbenchBrowserEnabled';
const BROWSER_AGENT_CONTROL = 'desktop.workbenchBrowserAgentControl';

class MemorySettings {
  private readonly values = new Map<string, string>();

  get(key: string): string | null { return this.values.get(key) ?? null; }
  save(key: string, value: string): void { this.values.set(key, value); }
  delete(key: string): boolean { return this.values.delete(key); }
  listByPrefix(prefix: string): { key: string; value: string; updatedAt: string }[] {
    return [...this.values.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value, updatedAt: '1970-01-01T00:00:00+00:00' }));
  }
  deleteByPrefix(prefix: string): number {
    let deleted = 0;
    for (const key of [...this.values.keys()]) {
      if (key.startsWith(prefix)) { this.values.delete(key); deleted += 1; }
    }
    return deleted;
  }
  async saveSecret(key: string, value: string): Promise<void> { this.save(key, value); }
  async getSecret(key: string): Promise<string | null> { return this.get(key); }
  async deleteSecret(key: string): Promise<boolean> { return this.delete(key); }
  bind(): this { return this; }
}

class FakeSurface implements BrowserSurfaceHost {
  present = false;
  clicks: string[] = [];
  uploads: Array<{ ref: string; files: JsonValue }> = [];
  failSnapshot = false;
  snapshots = 0;
  /** Bridge envelope error (`BridgeError::Bridge`) returned by click/type/setInputFiles. */
  bridgeFailure: JsonValue | null = null;
  beforeBridgeFailure: (() => Promise<void>) | null = null;

  private async rejectIfBridgeFailure(): Promise<void> {
    if (this.bridgeFailure === null) return;
    if (this.beforeBridgeFailure !== null) await this.beforeBridgeFailure();
    throw this.bridgeFailure;
  }
  hostMode(): string { return 'embedded'; }
  hasContentWindow(): boolean { return this.present; }
  async createContentWindow(_options: BrowserSurfaceCreateOptions): Promise<void> { this.present = true; }
  async destroyContentWindow(): Promise<boolean> { this.present = false; return true; }
  async navigate(): Promise<void> {}
  async goBack(): Promise<void> {}
  async goForward(): Promise<void> {}
  async reload(): Promise<void> {}
  async focusContentWindow(): Promise<void> {}
  async releaseContentFocus(): Promise<void> {}
  async mainViewportSize(): Promise<{ width: number; height: number }> {
    return { width: 1_280, height: 720 };
  }
  async setContentBounds(): Promise<void> {}
  async setContentOcclusions(): Promise<void> {}
  async setContentVisibility(): Promise<void> {}
  async snapshot(): Promise<JsonValue> {
    this.snapshots += 1;
    if (this.failSnapshot) throw new Error('snapshot unavailable');
    return { text: 'snapshot text', epoch: 7 };
  }
  async click(ref: string): Promise<JsonValue> {
    this.clicks.push(ref);
    await this.rejectIfBridgeFailure();
    return { ok: true, ref };
  }
  async typeText(ref: string, text: string): Promise<JsonValue> {
    await this.rejectIfBridgeFailure();
    return { ok: true, ref, text };
  }
  async setInputFiles(ref: string, files: JsonValue): Promise<JsonValue> {
    this.uploads.push({ ref, files });
    await this.rejectIfBridgeFailure();
    return { ok: true, ref, files };
  }
  async scroll(options: { direction: string | null; amount: number | null; ref: string | null }): Promise<JsonValue> {
    return { ok: true, ...options };
  }
  subscribe(_callbacks: SurfaceEventCallbacks): () => void { return () => undefined; }
}

function fakeDatabase(): BrowserDatabase {
  return {
    ensureOpen(): void {},
    isOpen(): boolean { return false; },
    activeDir(): string { return join(tmpdir(), 'browser-executor-test'); },
    dbPath(): string { return join(tmpdir(), 'browser-executor-test', 'browser.db'); },
    getConn(): never { throw new Error('unused test database'); },
    tryGetConn(): never { throw new Error('unused test database'); },
    getSchemaVersion(): number { return 0; },
    close(): void {},
    dispose(): void {},
  } as unknown as BrowserDatabase;
}

function settingsForAgent(enabled: boolean): MemorySettings {
  const settings = new MemorySettings();
  settings.save(WORKBENCH_BROWSER_ENABLED, 'true');
  settings.save(BROWSER_AGENT_CONTROL, 'true');
  const manager = loadF3Flags(settings);
  manager.enableFeature('ui.workbench_browser');
  if (enabled) manager.enableFeature('tools.browser_agent');
  else manager.disableFeature('tools.browser_agent');
  f3FeatureFlags.save(manager, settingsStore(settings));
  return settings;
}

interface Harness {
  executor: BrowserToolExecutor;
  surface: FakeSurface;
  events: Array<[string, unknown]>;
  service: BrowserRuntimeService;
  logs: Array<[string, string]>;
}

function harness(enabled = true, runtimeRoots?: RuntimeRootsService): Harness {
  const settings = settingsForAgent(enabled);
  const surface = new FakeSurface();
  const events: Array<[string, unknown]> = [];
  const logs: Array<[string, string]> = [];
  const featureFlagEnabled = (name: string): boolean => loadF3Flags(settings).isFeatureEnabled(name);
  const service = new BrowserRuntimeService({
    db: fakeDatabase(),
    settings: settings as unknown as SettingsStore,
    surface,
    platform: 'darwin',
    featureFlags: { isEnabled: featureFlagEnabled },
    emit: (event, payload) => { events.push([event, payload]); },
    now: () => new Date('2026-11-04T00:00:00.000Z'),
  });
  const executor = new BrowserToolExecutor({
    service: () => service,
    settings: settings as unknown as SettingsStore,
    featureFlagEnabled,
    log: (level, message) => { logs.push([level, message]); },
    ...(runtimeRoots === undefined ? {} : { runtimeRoots: () => runtimeRoots }),
  });
  return { executor, surface, events, service, logs };
}

async function createRootsHost(): Promise<{
  host: TestHost;
  roots: RuntimeRootsService;
  dispose: () => Promise<void>;
}> {
  const host = await createTestHost({ provide: { settings: new MemorySettings() } });
  const storage = createStorageService({
    baseDir: host.app.dataDir, dataLocalDir: host.app.dataDir,
  });
  host.ctx.provide('storage', storage);
  await host.install(workspace);
  return {
    host,
    roots: host.ctx.runtimeRoots,
    dispose: async () => { storage.dispose(); await host.dispose(); },
  };
}

function artifactFile(host: TestHost, relativePath: string, content: string | Buffer): void {
  const root = host.ctx.runtimeRoots.rootById('artifacts', { session_id: 'session-1' });
  fs.mkdirSync(root.path, { recursive: true });
  fs.writeFileSync(join(root.path, relativePath), content);
}

function context(events: Array<[string, unknown]>): ExecutionContext {
  return {
    ids: { sessionId: 'session-1', messageId: 'message-1', blockId: 'block-1', toolCallId: 'call-1', round: 0 },
    host: {
      hasFrontend: () => true,
      emit: (event: string, payload: unknown) => { events.push([event, payload]); },
    },
    isCancelled: () => false,
  } as unknown as ExecutionContext;
}

function call(name: string, args: Record<string, unknown> = {}) {
  return { id: 'call-1', name, arguments: args };
}

describe('BrowserToolExecutor production execute', () => {
  it('browser_screenshot preserves the Rust unavailable-capability payload without substituting a DOM snapshot', async () => {
    const { executor, surface, events } = harness();
    const ctx = context(events);
    const opened = await executor.execute(call('builtin-browser_open', { url: 'https://1.1.1.1/' }), ctx);
    expect(opened.success, String(opened.error)).toBe(true);
    const session = (opened.output as Record<string, unknown>).session as Record<string, unknown>;
    const snapshotCalls = surface.snapshots;
    surface.failSnapshot = true;
    const screenshot = await executor.execute(call('builtin-browser_screenshot'), ctx);
    expect(screenshot.success, String(screenshot.error)).toBe(true);
    expect(screenshot.output).toEqual({
      ok: true, action: 'screenshot_capability', available: false,
      capability: 'browser_visible_webview_screenshot', reasonCode: 'PLATFORM_API_UNAVAILABLE',
      reason: '当前 Tauri/Wry 平台未提供嵌入式 WebView 可见区域截图接口',
      session_id: session.id, url: session.url, object_handle: null,
    });
    expect(surface.snapshots).toBe(snapshotCalls);
  });

  it('executes open, snapshot, click and close through the browser service', async () => {
    const { executor, surface, events } = harness();
    const ctx = context(events);

    const opened = await executor.execute(
      call('builtin-browser_open', { url: 'https://1.1.1.1/' }), ctx,
    );
    expect(opened.success, String(opened.error)).toBe(true);
    const openOutput = opened.output as Record<string, unknown>;
    expect(openOutput.opened).toBe(true);
    expect(openOutput.snapshot).toContain('<untrusted_web_content');
    expect(openOutput.snapshot).toContain('snapshot text');
    expect(openOutput.ref_epoch).toBe(7);
    const session = openOutput.session as Record<string, unknown>;
    expect(String(session.id)).toMatch(/^bs_/);
    expect(session.controlMode).toBe('agent');

    const clicked = await executor.execute(
      call('browser_click', { ref: 'e12', include_snapshot: false }), ctx,
    );
    expect(clicked.success).toBe(true);
    expect((clicked.output as Record<string, unknown>).ref).toBe('e12');
    expect(surface.clicks).toEqual(['e12']);

    const closed = await executor.execute(call('browser_close'), ctx);
    expect(closed.success).toBe(true);
    expect(closed.output).toEqual({ ok: true, closed: true });
  });

  it('fails closed when the tools.browser_agent flag is disabled', async () => {
    const { executor, events } = harness(false);
    const result = await executor.execute(
      call('browser_open', { url: 'https://1.1.1.1/' }), context(events),
    );
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('BROWSER_DISABLED');
    expect(String(result.error)).toContain('tools.browser_agent');
  });

  it('validates URLs and refs before touching the native surface', async () => {
    const { executor, surface, events } = harness();
    const ctx = context(events);
    const invalidUrl = await executor.execute(call('browser_open', { url: 'http://10.0.0.1/' }), ctx);
    expect(invalidUrl.success).toBe(false);
    expect(String(invalidUrl.error)).toContain('BROWSER_SSRF_BLOCKED');
    expect(surface.present).toBe(false);

    const invalidRef = await executor.execute(call('browser_click', { ref: 'css=body' }), ctx);
    expect(invalidRef.success).toBe(false);
    expect(String(invalidRef.error)).toContain('BROWSER_INVALID_ARGS');
  });
});

const PASSWORD_BLOCKED_ERROR = '[BROWSER_PASSWORD_BLOCKED] 密码/OTP 输入框禁止 Agent 代填，请用户接管后自行输入';

function controlModeEvents(events: Array<[string, unknown]>): Array<Record<string, unknown>> {
  return events.filter(([name]) => name === 'browser:control-mode-changed')
    .map(([, payload]) => payload as Record<string, unknown>);
}

describe('BrowserToolExecutor map_bridge_err_maybe_takeover (browser_executor.rs:190-203)', () => {
  it('click on a password field (BLOCKED/password_field) forces user take_over before returning the structured error', async () => {
    const { executor, surface, events, service, logs } = harness();
    const ctx = context(events);
    expect((await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx)).success).toBe(true);
    surface.bridgeFailure = {
      kind: 'Bridge', code: 'BLOCKED', message: 'refused', details: { reason: 'password_field' },
    };
    const before = controlModeEvents(events).length;

    const result = await executor.execute(call('browser_click', { ref: 'e3' }), ctx);
    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();
    expect((result.output as Record<string, unknown>).waiting_user).toBe(true);
    expect((result.output as Record<string, unknown>).status).toBe('waiting_user');
    expect((result.output as Record<string, unknown>).error).toBe(PASSWORD_BLOCKED_ERROR);
    expect(service.getActiveState()?.controlMode).toBe('user');
    const changed = controlModeEvents(events).slice(before);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ controlMode: 'user', reason: 'password_blocked' });
    expect(logs).toContainEqual(['info', '[BrowserToolExecutor] password BLOCKED → forced user take_over']);
  });

  it('type with a password message (no details.reason) forces take_over too', async () => {
    const { executor, surface, events, service, logs } = harness();
    const ctx = context(events);
    expect((await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx)).success).toBe(true);
    surface.bridgeFailure = { kind: 'Bridge', code: 'blocked', message: 'Password input refused', details: null };

    const result = await executor.execute(call('browser_type', { ref: 'e4', text: 'secret' }), ctx);
    expect(result.success).toBe(true);
    expect((result.output as Record<string, unknown>).waiting_user).toBe(true);
    expect((result.output as Record<string, unknown>).error).toBe(PASSWORD_BLOCKED_ERROR);
    expect(service.getActiveState()?.controlMode).toBe('user');
    expect(controlModeEvents(events).at(-1)).toMatchObject({ controlMode: 'user', reason: 'password_blocked' });
    expect(logs.filter(([level]) => level === 'info')).toHaveLength(1);
  });

  it('non-password bridge errors keep agent control and the generic mapping', async () => {
    const { executor, surface, events, service, logs } = harness();
    const ctx = context(events);
    expect((await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx)).success).toBe(true);
    surface.bridgeFailure = { kind: 'Bridge', code: 'BLOCKED', message: 'disabled', details: { reason: 'disabled' } };
    const before = controlModeEvents(events).length;

    const result = await executor.execute(call('browser_click', { ref: 'e5' }), ctx);
    expect(result.error).toBe('[BROWSER_BLOCKED] disabled | details={"reason":"disabled"}');
    expect(service.getActiveState()?.controlMode).toBe('agent');
    expect(controlModeEvents(events).slice(before)).toHaveLength(0);
    expect(logs.some(([, message]) => message.includes('password BLOCKED'))).toBe(false);
  });

  it('take_over failure is logged as warn and the password error is still returned', async () => {
    const { executor, surface, events, service, logs } = harness();
    const ctx = context(events);
    expect((await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx)).success).toBe(true);
    surface.bridgeFailure = {
      kind: 'Bridge', code: 'BLOCKED', message: 'refused', details: { reason: 'password_field' },
    };
    // The session disappears while the bridge call is in flight, so take_over_with_reason
    // fails with BrowserError::NotFound("no active browser session").
    surface.beforeBridgeFailure = () => service.closeSession();

    const result = await executor.execute(call('browser_click', { ref: 'e6' }), ctx);
    expect(result.error).toBe(PASSWORD_BLOCKED_ERROR);
    expect(logs).toContainEqual([
      'warn', '[BrowserToolExecutor] password BLOCKED take_over failed: Not found: no active browser session',
    ]);
    expect(logs.some(([level]) => level === 'info')).toBe(false);
  });
});

describe('browser_file_upload against the published L05 runtimeRoots service', () => {
  it('password BLOCKED from setInputFiles forces user take_over (browser_executor.rs:845)', async () => {
    const { host, roots, dispose } = await createRootsHost();
    try {
      artifactFile(host, 'hello.txt', 'hello');
      const { executor, surface, events, service, logs } = harness(true, roots);
      const ctx = context(events);
      expect((await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx)).success).toBe(true);
      surface.bridgeFailure = {
        kind: 'Bridge', code: 'BLOCKED', message: 'refused', details: { reason: 'password_field' },
      };
      const result = await executor.execute(call('browser_file_upload', {
        ref: 'e7', files: [{ root_id: 'artifacts', relative_path: 'hello.txt' }],
      }), ctx);
      expect(result.success).toBe(true);
      expect((result.output as Record<string, unknown>).waiting_user).toBe(true);
      expect((result.output as Record<string, unknown>).error).toBe(PASSWORD_BLOCKED_ERROR);
      expect(service.getActiveState()?.controlMode).toBe('user');
      expect(controlModeEvents(events).at(-1)).toMatchObject({ controlMode: 'user', reason: 'password_blocked' });
      expect(logs).toContainEqual(['info', '[BrowserToolExecutor] password BLOCKED → forced user take_over']);
    } finally {
      await dispose();
    }
  });
  it('authorizes artifacts files and bridges name/mime/base64 payloads', async () => {
    const { host, roots, dispose } = await createRootsHost();
    // Observe the real native implementation; do not replace or fake its hash result.
    const digest = vi.spyOn(webcrypto.subtle, 'digest');
    try {
      artifactFile(host, 'hello.txt', 'hello');
      artifactFile(host, 'alias.md', '# alias');
      const { executor, surface, events } = harness(true, roots);
      const ctx = context(events);
      const opened = await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx);
      expect(opened.success, String(opened.error)).toBe(true);
      const sessionId = String((opened.output as Record<string, JsonValue>).session_id ?? '');

      const result = await executor.execute(call('browser_file_upload', {
        ref: 'e5',
        files: [
          { root_id: 'artifacts', relative_path: 'hello.txt' },
          { rootId: 'artifacts', relativePath: 'alias.md' },
        ],
      }), ctx);
      expect(result.success, String(result.error)).toBe(true);
      const output = result.output as Record<string, JsonValue>;
      expect(output.ok).toBe(true);
      expect(output.action).toBe('file_upload');
      expect(output.ref).toBe('e5');
      expect(output.submitted).toBe(false);
      expect(output.session_id).toBe(sessionId);
      expect(String(output.snapshot)).toContain('snapshot text');

      const files = output.files as Array<Record<string, JsonValue>>;
      expect(files).toHaveLength(2);
      const hello = files[0]!;
      expect(hello.name).toBe('hello.txt');
      expect(hello.root_id).toBe('artifacts');
      expect(hello.relative_path).toBe('hello.txt');
      expect(hello.locator).toBe('runtime://artifacts/hello.txt');
      expect(hello.sha256).toBe(createHash('sha256').update('hello').digest('hex'));
      expect(hello.size_bytes).toBe(5);

      const handle = hello.object_handle as Record<string, JsonValue>;
      expect(handle.kind).toBe('file');
      expect(handle.displayName).toBe('hello.txt');
      expect(handle.mediaType).toBe('text/plain');
      expect(handle.sizeBytes).toBe(5);
      expect(handle.sha256).toBe(hello.sha256);
      expect(handle.locator).toEqual({ rootId: 'artifacts', relativePath: 'hello.txt' });
      expect(handle.capabilities).toMatchObject({
        readable: true, materializable: true, writable: false,
        shareable: false, sendable: true, deletable: false,
      });
      expect((handle.provenance as Record<string, JsonValue>).tool).toBe('browser_file_upload');
      expect(files[1]!.name).toBe('alias.md');
      expect(digest).toHaveBeenCalledTimes(2);
      expect(digest).toHaveBeenNthCalledWith(1, 'SHA-256', Buffer.from('hello'));
      expect(digest).toHaveBeenNthCalledWith(2, 'SHA-256', Buffer.from('# alias'));

      expect(surface.uploads).toHaveLength(1);
      expect(surface.uploads[0]!.ref).toBe('e5');
      const root = roots.rootById('artifacts', { session_id: 'session-1' });
      const rootCanonical = fs.realpathSync(root.path);
      expect(surface.uploads[0]!.files).toEqual([
        { name: 'hello.txt', mimeType: 'text/plain', base64: 'aGVsbG8=', path: join(rootCanonical, 'hello.txt') },
        {
          name: 'alias.md',
          mimeType: 'text/plain',
          base64: Buffer.from('# alias').toString('base64'),
          path: join(rootCanonical, 'alias.md'),
        },
      ]);
    } finally {
      digest.mockRestore();
      await dispose();
    }
  });

  it('rejects temp roots, parent traversal, directories and missing files before the bridge', async () => {
    const { host, roots, dispose } = await createRootsHost();
    try {
      const root = roots.rootById('artifacts', { session_id: 'session-1' });
      fs.mkdirSync(join(root.path, 'nested'), { recursive: true });
      const { executor, surface, events } = harness(true, roots);
      const ctx = context(events);
      await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx);

      const temp = await executor.execute(call('browser_file_upload', {
        ref: 'e1', files: [{ root_id: 'temp', relative_path: 'draft.txt' }],
      }), ctx);
      expect(temp.success).toBe(false);
      expect(String(temp.error)).toContain('BROWSER_FILE_UNAUTHORIZED');

      const traversal = await executor.execute(call('browser_file_upload', {
        ref: 'e1', files: [{ root_id: 'artifacts', relative_path: '../escape.txt' }],
      }), ctx);
      expect(traversal.success).toBe(false);
      expect(String(traversal.error)).toContain('BROWSER_FILE_UNAUTHORIZED');

      const directory = await executor.execute(call('browser_file_upload', {
        ref: 'e1', files: [{ root_id: 'artifacts', relative_path: 'nested' }],
      }), ctx);
      expect(directory.success).toBe(false);
      expect(String(directory.error)).toContain('BROWSER_FILE_UNAUTHORIZED');

      const missing = await executor.execute(call('browser_file_upload', {
        ref: 'e1', files: [{ root_id: 'artifacts', relative_path: 'missing.txt' }],
      }), ctx);
      expect(missing.success).toBe(false);
      expect(String(missing.error)).toContain('BROWSER_FILE_NOT_FOUND');

      expect(surface.uploads).toHaveLength(0);
    } finally {
      await dispose();
    }
  });

  it.skipIf(process.platform === 'win32')('rejects symlinks that canonicalize outside the selected runtime root', async () => {
    const { host, roots, dispose } = await createRootsHost();
    try {
      const root = roots.rootById('artifacts', { session_id: 'session-1' });
      fs.mkdirSync(root.path, { recursive: true });
      const outside = join(host.app.dataDir, 'outside.txt');
      fs.writeFileSync(outside, 'outside');
      fs.symlinkSync(outside, join(root.path, 'escape.txt'));
      const { executor, surface, events } = harness(true, roots);
      const ctx = context(events);
      await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx);

      const result = await executor.execute(call('browser_file_upload', {
        ref: 'e1', files: [{ root_id: 'artifacts', relative_path: 'escape.txt' }],
      }), ctx);
      expect(result.success).toBe(false);
      expect(String(result.error)).toContain('BROWSER_FILE_UNAUTHORIZED');
      expect(surface.uploads).toHaveLength(0);
    } finally {
      await dispose();
    }
  });

  it('enforces the 16 MiB aggregate upload limit for the authorized file', async () => {
    const { host, roots, dispose } = await createRootsHost();
    try {
      const root = roots.rootById('artifacts', { session_id: 'session-1' });
      fs.mkdirSync(root.path, { recursive: true });
      const big = join(root.path, 'big.bin');
      fs.writeFileSync(big, '');
      fs.truncateSync(big, 16 * 1024 * 1024 + 1);
      const { executor, surface, events } = harness(true, roots);
      const ctx = context(events);
      await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx);

      const result = await executor.execute(call('browser_file_upload', {
        ref: 'e1', files: [{ root_id: 'artifacts', relative_path: 'big.bin' }],
      }), ctx);
      expect(result.success).toBe(false);
      expect(String(result.error)).toContain('BROWSER_FILE_TOO_LARGE');
      expect(surface.uploads).toHaveLength(0);
    } finally {
      await dispose();
    }
  });

  const canRevokeRead = process.platform !== 'win32' && process.getuid?.() !== 0;
  it.runIf(canRevokeRead)('RF-W05-browser-upload-size-precheck: rejects an oversized file from its stat size without reading it',
    async () => {
      const { roots, dispose } = await createRootsHost();
      try {
        const root = roots.rootById('artifacts', { session_id: 'session-1' });
        fs.mkdirSync(root.path, { recursive: true });
        fs.writeFileSync(join(root.path, 'first.bin'), Buffer.alloc(8 * 1024 * 1024));
        const second = join(root.path, 'second.bin');
        fs.writeFileSync(second, '');
        fs.truncateSync(second, 8 * 1024 * 1024 + 1);
        // Unreadable: a read attempt would surface BROWSER_FILE_READ_FAILED instead of the size error.
        fs.chmodSync(second, 0o000);
        const { executor, surface, events } = harness(true, roots);
        const ctx = context(events);
        await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx);

        const result = await executor.execute(call('browser_file_upload', {
          ref: 'e1', files: [
            { root_id: 'artifacts', relative_path: 'first.bin' },
            { root_id: 'artifacts', relative_path: 'second.bin' },
          ],
        }), ctx);
        expect(result.success).toBe(false);
        expect(String(result.error)).toContain('BROWSER_FILE_TOO_LARGE');
        expect(String(result.error)).not.toContain('BROWSER_FILE_READ_FAILED');
        expect(surface.uploads).toHaveLength(0);
      } finally {
        await dispose();
      }
    });

  it('keeps the upload successful when the post-upload snapshot fails', async () => {
    const { host, roots, dispose } = await createRootsHost();
    try {
      artifactFile(host, 'hello.txt', 'hello');
      const { executor, surface, events } = harness(true, roots);
      surface.failSnapshot = true;
      const ctx = context(events);
      await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx);

      const result = await executor.execute(call('browser_file_upload', {
        ref: 'e1', files: [{ root_id: 'artifacts', relative_path: 'hello.txt' }],
      }), ctx);
      expect(result.success, String(result.error)).toBe(true);
      const output = result.output as Record<string, JsonValue>;
      expect(output.ok).toBe(true);
      expect(output.snapshot).toBeUndefined();
      expect(surface.uploads).toHaveLength(1);
    } finally {
      await dispose();
    }
  });

  it('fails closed when the runtimeRoots service is not published', async () => {
    const { executor, surface, events } = harness();
    const ctx = context(events);
    await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx);
    const result = await executor.execute(call('browser_file_upload', {
      ref: 'e1', files: [{ root_id: 'artifacts', relative_path: 'hello.txt' }],
    }), ctx);
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('BROWSER_FILE_UNAVAILABLE');
    expect(surface.uploads).toHaveLength(0);
  });

  it('rejects authorized roots after revocation through the L05 command surface', async () => {
    const { host, roots, dispose } = await createRootsHost();
    try {
      const selected = join(host.app.dataDir, 'selected');
      fs.mkdirSync(selected, { recursive: true });
      fs.writeFileSync(join(selected, 'notes.txt'), 'notes');
      const authorized = await host.invoke<Array<{ id: string; path: string }>>(
        'chat_v2_authorize_runtime_root', { path: selected },
      );
      const rootId = authorized.find(
        root => root.path === fs.realpathSync.native(selected),
      )!.id;
      await host.invoke('chat_v2_revoke_runtime_root', { rootId });

      const { executor, surface, events } = harness(true, roots);
      const ctx = context(events);
      await executor.execute(call('browser_open', { url: 'https://1.1.1.1/' }), ctx);
      const result = await executor.execute(call('browser_file_upload', {
        ref: 'e1', files: [{ root_id: rootId, relative_path: 'notes.txt' }],
      }), ctx);
      expect(result.success).toBe(false);
      expect(String(result.error)).toContain('BROWSER_FILE_UNAUTHORIZED');
      expect(surface.uploads).toHaveLength(0);
    } finally {
      await dispose();
    }
  });
});

class ExtendedTestSurface extends FakeSurface {
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  createdOptions: BrowserSurfaceCreateOptions | null = null;
  snapshotCalls: Array<{ interactiveOnly: boolean; maxChars?: number; diff?: boolean; selector?: string }> = [];
  tabs = [
    { tabId: 'tab-1', url: 'https://1.1.1.1/', title: 'One', active: true },
  ];

  override async createContentWindow(options: BrowserSurfaceCreateOptions): Promise<void> {
    this.createdOptions = options;
    await super.createContentWindow(options);
  }

  override async snapshot(options?: {
    interactiveOnly: boolean; maxChars?: number; diff?: boolean; selector?: string;
  }): Promise<JsonValue> {
    const resolved = options ?? { interactiveOnly: true };
    this.snapshotCalls.push(resolved);
    return { text: resolved.diff ? '+ button "Go" [ref=e1]' : 'button "Go" [ref=e1]', epoch: 9 };
  }

  override async click(
    ref: string,
    options?: { doubleClick?: boolean; button?: 'left' | 'middle' | 'right' },
  ): Promise<JsonValue> {
    this.calls.push({ method: 'click', args: [ref, options] });
    return super.click(ref);
  }

  async clickAt(
    x: number,
    y: number,
    options?: { doubleClick?: boolean; button?: 'left' | 'middle' | 'right' },
  ): Promise<JsonValue> {
    this.calls.push({ method: 'clickAt', args: [x, y, options] });
    return { ok: true, x, y };
  }

  override async typeText(
    ref: string,
    text: string,
    options?: { clear?: boolean; submit?: boolean },
  ): Promise<JsonValue> {
    this.calls.push({ method: 'typeText', args: [ref, text, options] });
    return { ok: true, ref, text, ...(options ?? {}) };
  }

  async screenshot(options?: { fullPage?: boolean; annotate?: boolean; maxWidth?: number; quality?: number }) {
    this.calls.push({ method: 'screenshot', args: [options] });
    return {
      available: true as const,
      capability: 'browser_visible_webview_screenshot' as const,
      mimeType: 'image/png' as const,
      dataBase64: Buffer.from('fake-png-bytes').toString('base64'),
      width: 1024,
      height: 768,
      annotated: options?.annotate === true,
    };
  }

  async hover(target: { ref: string } | { x: number; y: number }): Promise<JsonValue> {
    this.calls.push({ method: 'hover', args: [target] });
    return { ok: true, target: target as unknown as JsonValue };
  }

  async pressKey(key: string, modifiers?: string[]): Promise<JsonValue> {
    this.calls.push({ method: 'pressKey', args: [key, modifiers] });
    return { ok: true, key, modifiers: modifiers ?? [] };
  }

  async selectOption(ref: string, values: string[]): Promise<JsonValue> {
    this.calls.push({ method: 'selectOption', args: [ref, values] });
    return { ok: true, ref, values };
  }

  async waitFor(options: { text?: string; selector?: string; loadState?: string; timeoutMs?: number }): Promise<JsonValue> {
    this.calls.push({ method: 'waitFor', args: [options] });
    return { ok: true, matched: true, elapsedMs: 12 };
  }

  async extractContent(options?: { maxChars?: number; startIndex?: number }): Promise<JsonValue> {
    this.calls.push({ method: 'extractContent', args: [options] });
    return {
      url: 'https://1.1.1.1/article',
      title: 'Guide',
      markdown: '# Guide\n\nBody paragraph.',
      totalChars: 24,
      truncated: false,
    };
  }

  async listTabs() {
    this.calls.push({ method: 'listTabs', args: [] });
    return this.tabs.map(t => ({ ...t }));
  }

  async newTab(url: string) {
    this.calls.push({ method: 'newTab', args: [url] });
    const tab = { tabId: `tab-${this.tabs.length + 1}`, url, title: 'New', active: true };
    this.tabs.forEach(t => { t.active = false; });
    this.tabs.push(tab);
    return tab;
  }

  async switchTab(tabId: string) {
    this.calls.push({ method: 'switchTab', args: [tabId] });
    for (const tab of this.tabs) tab.active = tab.tabId === tabId;
    return this.tabs.find(t => t.tabId === tabId)!;
  }

  async closeTab(tabId: string): Promise<JsonValue> {
    this.calls.push({ method: 'closeTab', args: [tabId] });
    this.tabs = this.tabs.filter(t => t.tabId !== tabId);
    return { closed: true, tabId };
  }

  async consoleLogs(options?: { level?: string; limit?: number }): Promise<JsonValue> {
    this.calls.push({ method: 'consoleLogs', args: [options] });
    return [{ level: 'error', text: 'Failed to load', timestamp: '2026-11-27T00:00:00.000Z' }];
  }

  async networkLogs(options?: { statusMin?: number; limit?: number }): Promise<JsonValue> {
    this.calls.push({ method: 'networkLogs', args: [options] });
    return [{ requestId: 'r1', url: 'https://1.1.1.1/api', method: 'GET', status: 500, failed: false }];
  }
}

describe('BrowserToolExecutor extended 18-tool surface', () => {
  it('supports headless open, diff snapshot, coordinate click, clear+submit type, real screenshot artifacts, and all 7 new tools', async () => {
    const { roots, dispose } = await createRootsHost();
    try {
      const settings = settingsForAgent(true);
      const surface = new ExtendedTestSurface();
      const events: Array<[string, unknown]> = [];
      const featureFlagEnabled = (name: string): boolean => loadF3Flags(settings).isFeatureEnabled(name);
      const service = new BrowserRuntimeService({
        db: fakeDatabase(),
        settings: settings as unknown as SettingsStore,
        surface,
        platform: 'darwin',
        featureFlags: { isEnabled: featureFlagEnabled },
        emit: (event, payload) => { events.push([event, payload]); },
        now: () => new Date('2026-11-27T00:00:00.000Z'),
      });
      const executor = new BrowserToolExecutor({
        service: () => service,
        settings: settings as unknown as SettingsStore,
        featureFlagEnabled,
        runtimeRoots: () => roots,
      });
      const ctx = context(events);

      // 1. Headless open
      const opened = await executor.execute(
        call('builtin-browser_open', { url: 'https://1.1.1.1/', headless: true }), ctx,
      );
      expect(opened.success, String(opened.error)).toBe(true);
      expect(surface.createdOptions?.headless).toBe(true);
      expect(surface.createdOptions?.focused).toBe(false);
      expect(service.getHostFacts().mode).toBe('headless');

      // 2. Snapshot with diff and selector
      const diffSnap = await executor.execute(
        call('builtin-browser_snapshot', { diff: true, selector: '#main' }), ctx,
      );
      expect(diffSnap.success, String(diffSnap.error)).toBe(true);
      expect(surface.snapshotCalls.at(-1)).toMatchObject({ diff: true, selector: '#main' });
      expect(String((diffSnap.output as Record<string, unknown>).snapshot)).toContain('+ button "Go"');

      // 3. Coordinate click with double_click & button + diff_snapshot
      const coordClick = await executor.execute(
        call('builtin-browser_click', { x: 42, y: 84, double_click: true, button: 'right', diff_snapshot: true }), ctx,
      );
      expect(coordClick.success, String(coordClick.error)).toBe(true);
      expect(surface.calls.find(c => c.method === 'clickAt')?.args).toEqual([42, 84, { doubleClick: true, button: 'right' }]);

      // 4. Type with clear + submit
      const typed = await executor.execute(
        call('builtin-browser_type', { ref: 'e1', text: 'calculus', clear: true, submit: true, include_snapshot: false }), ctx,
      );
      expect(typed.success, String(typed.error)).toBe(true);
      expect(surface.calls.find(c => c.method === 'typeText')?.args).toEqual(['e1', 'calculus', { clear: true, submit: true }]);

      // 5. Real screenshot writes artifact file, returns lean metadata without raw base64, and records HostFacts
      const shot = await executor.execute(
        call('builtin-browser_screenshot', { full_page: true, annotate: true }), ctx,
      );
      expect(shot.success, String(shot.error)).toBe(true);
      const shotOut = shot.output as Record<string, unknown>;
      expect(shotOut.action).toBe('screenshot');
      expect(shotOut.available).toBe(true);
      expect(shotOut.width).toBe(1024);
      expect(shotOut.height).toBe(768);
      expect(shotOut.annotated).toBe(true);
      expect(shotOut.dataBase64).toBeUndefined();
      expect(typeof shotOut.artifact_path).toBe('string');
      expect(String(shotOut.artifact_path)).not.toContain('/');
      expect(String(shotOut.artifact_path)).not.toContain('\\');
      expect(String(shotOut.artifact_path)).toMatch(/\.png$/);
      const recordedPath = service.getHostFacts().latestScreenshot?.path;
      expect(typeof recordedPath).toBe('string');
      expect(fs.existsSync(String(recordedPath))).toBe(true);
      expect(fs.readFileSync(String(recordedPath)).toString()).toBe('fake-png-bytes');
      expect(String(recordedPath).endsWith(String(shotOut.artifact_path))).toBe(true);
      expect(preBudgetOutput(shot)).toBe(shotOut);
      expect(Reflect.get(shotOut, Symbol.for('dstu.browser.screenshotArtifactPath'))).toBe(recordedPath);
      expect(JSON.stringify(shot)).not.toContain(JSON.stringify(recordedPath));
      const blocked = new BrowserToolExecutor({
        service: () => service, settings: settings as unknown as SettingsStore, featureFlagEnabled,
        artifactRoot: () => String(recordedPath),
      });
      const failed = await blocked.execute(call('builtin-browser_screenshot'), ctx);
      expect(failed.success).toBe(false);
      expect(failed.error).toContain('BROWSER_SCREENSHOT_SAVE_FAILED');
      expect(failed.error).not.toContain(String(recordedPath));
      expect(String(shotOut.locator)).toMatch(/^runtime:\/\/artifacts\/browser-screenshots\/.+\.png$/);
      expect((shotOut.object_handle as Record<string, unknown>).kind).toBe('file');

      // 6. Hover
      const hovered = await executor.execute(call('builtin-browser_hover', { ref: 'e1' }), ctx);
      expect(hovered.success, String(hovered.error)).toBe(true);
      expect(surface.calls.find(c => c.method === 'hover')?.args).toEqual([{ ref: 'e1' }]);

      // 7. Press key
      const pressed = await executor.execute(
        call('builtin-browser_press_key', { key: 'Enter', modifiers: ['Control'] }), ctx,
      );
      expect(pressed.success, String(pressed.error)).toBe(true);
      expect(surface.calls.find(c => c.method === 'pressKey')?.args).toEqual(['Enter', ['Control']]);

      // 8. Select option
      const selected = await executor.execute(
        call('builtin-browser_select_option', { ref: 'e1', values: ['zh-CN'], include_snapshot: false }), ctx,
      );
      expect(selected.success, String(selected.error)).toBe(true);
      expect(surface.calls.find(c => c.method === 'selectOption')?.args).toEqual(['e1', ['zh-CN']]);

      // 9. Wait for
      const waited = await executor.execute(
        call('builtin-browser_wait_for', { selector: '#ready', text: 'Done', load_state: 'networkidle', timeout_ms: 2000 }), ctx,
      );
      expect(waited.success, String(waited.error)).toBe(true);
      expect(surface.calls.find(c => c.method === 'waitFor')?.args).toEqual([
        { selector: '#ready', text: 'Done', loadState: 'networkidle', timeoutMs: 2000 },
      ]);

      // 10. Extract content wrapped in untrusted_web_content kind="browser_extract"
      const extracted = await executor.execute(
        call('builtin-browser_extract_content', { max_chars: 1000, start_index: 0 }), ctx,
      );
      expect(extracted.success, String(extracted.error)).toBe(true);
      const extractOut = extracted.output as Record<string, unknown>;
      expect(String(extractOut.content)).toContain('kind="browser_extract"');
      expect(String(extractOut.content)).toContain('# Guide');

      // 11. Tabs (list, new with SSRF rejection, new valid, switch, close)
      const blockedTab = await executor.execute(
        call('builtin-browser_tabs', { action: 'new', url: 'http://127.0.0.1/' }), ctx,
      );
      expect(blockedTab.success).toBe(false);
      expect(String(blockedTab.error)).toContain('BROWSER_SSRF_BLOCKED');

      const newTab = await executor.execute(
        call('builtin-browser_tabs', { action: 'new', url: 'https://1.0.0.1/' }), ctx,
      );
      expect(newTab.success, String(newTab.error)).toBe(true);
      const listedTabs = await executor.execute(call('builtin-browser_tabs', { action: 'list' }), ctx);
      expect(listedTabs.success, String(listedTabs.error)).toBe(true);
      expect(((listedTabs.output as Record<string, unknown>).tabs as unknown[]).length).toBe(2);

      const switched = await executor.execute(
        call('builtin-browser_tabs', { action: 'switch', tab_id: 'tab-1' }), ctx,
      );
      expect(switched.success, String(switched.error)).toBe(true);

      const closedTab = await executor.execute(
        call('builtin-browser_tabs', { action: 'close', tab_id: 'tab-2' }), ctx,
      );
      expect(closedTab.success, String(closedTab.error)).toBe(true);

      // 12. Observe wrapped in untrusted_web_content kind="browser_observe"
      const observed = await executor.execute(
        call('builtin-browser_observe', { kind: 'both', level: 'error', status_min: 500, limit: 20 }), ctx,
      );
      expect(observed.success, String(observed.error)).toBe(true);
      const observeOut = observed.output as Record<string, unknown>;
      expect(String(observeOut.observations)).toContain('kind="browser_observe"');
      expect(String(observeOut.observations)).toContain('Failed to load');
      expect(String(observeOut.observations)).toContain('"status": 500');
    } finally {
      await dispose();
    }
  });
});

describe('Tab-scoped co-vision and persistent USER_TAKEOVER gating', () => {
  it('inspects an already-open shared tab via browser_tabs(list) and browser_snapshot without browser_open, sanitizes origin/title, and invalidates on owner/tab/origin changes', async () => {
    const settings = settingsForAgent(true);
    const surface = new ExtendedTestSurface();
    let callbacks: SurfaceEventCallbacks | null = null;
    surface.subscribe = (cb: SurfaceEventCallbacks) => {
      callbacks = cb;
      return () => { callbacks = null; };
    };
    surface.tabs = [
      {
        tabId: 'tab-course',
        url: 'https://course.example.edu/week2?token=secret-jwt#quiz',
        title: `Week 2 Notes ${'A'.repeat(220)}`,
        active: true,
      },
      {
        tabId: 'tab-private',
        url: 'https://mail.example.com/inbox?msg=42',
        title: 'Personal Inbox',
        active: false,
      },
    ];
    Object.assign(surface, {
      resolveAgentHost: async () => [{ version: 4 as const, octets: [93, 184, 216, 34] as [number, number, number, number] }],
    });

    const events: Array<[string, unknown]> = [];
    const featureFlagEnabled = (name: string): boolean => loadF3Flags(settings).isFeatureEnabled(name);
    const service = new BrowserRuntimeService({
      db: fakeDatabase(),
      settings: settings as unknown as SettingsStore,
      surface,
      platform: 'darwin',
      featureFlags: { isEnabled: featureFlagEnabled },
      emit: (event, payload) => { events.push([event, payload]); },
      now: () => new Date('2026-11-28T00:00:00.000Z'),
    });
    const executor = new BrowserToolExecutor({
      service: () => service,
      settings: settings as unknown as SettingsStore,
      featureFlagEnabled,
    });
    const ctx1 = context(events);
    const ctx2 = {
      ...ctx1,
      ids: { sessionId: 'session-2', messageId: 'm2', blockId: 'b2', toolCallId: 'c2', round: 0 },
    } as unknown as ExecutionContext;

    const opened = await service.openSession({
      url: 'https://course.example.edu/week2?token=secret-jwt#quiz',
      displayName: 'Course',
    });
    const openWindowCount = surface.calls.length;

    // Unshared user session rejects Agent inspection
    const unsharedSnap = await executor.execute(call('browser_snapshot'), ctx1);
    expect(unsharedSnap.success).toBe(false);
    expect(String(unsharedSnap.error)).toContain('BROWSER_TAB_NOT_SHARED');

    // Share current live tab with session-1 (without browser_open!)
    await service.shareTab({ sessionId: opened.id, chatSessionId: 'session-1' });
    expect(service.getState(opened.id)?.controlMode).toBe('user');

    const tabsRes = await executor.execute(call('browser_tabs', { action: 'list' }), ctx1);
    expect(tabsRes.success, String(tabsRes.error)).toBe(true);
    const listed = ((tabsRes.output as Record<string, unknown>).tabs as Array<Record<string, unknown>>);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.tabId).toBe('tab-course');
    expect(listed[0]?.origin).toBe('https://course.example.edu');
    expect(listed[0]?.url).toBe('https://course.example.edu');
    expect(String(listed[0]?.url)).not.toContain('secret-jwt');
    expect(String(listed[0]?.title).length).toBeLessThanOrEqual(160);

    const snapRes = await executor.execute(call('browser_snapshot'), ctx1);
    expect(snapRes.success, String(snapRes.error)).toBe(true);
    const snapOut = snapRes.output as Record<string, unknown>;
    expect(snapOut.origin).toBe('https://course.example.edu');
    expect(snapOut.url).toBe('https://course.example.edu');
    expect(String(snapOut.url)).not.toContain('secret-jwt');
    expect(String(snapOut.snapshot)).toContain('button "Go"');
    expect(surface.present).toBe(true);
    expect(surface.calls.filter(c => c.method !== 'listTabs')).toHaveLength(0);

    // Cross-chat session-2 is rejected
    const wrongOwner = await executor.execute(call('browser_snapshot'), ctx2);
    expect(wrongOwner.success).toBe(false);
    expect(String(wrongOwner.error)).toContain('BROWSER_UNAUTHORIZED');

    // Origin change on active tab invalidates user_tab share grant immediately
    surface.tabs[0]!.url = 'https://evil-redirect.example/phish';
    await (callbacks as SurfaceEventCallbacks | null)?.pageFinished('https://evil-redirect.example/phish');
    const afterOriginChange = await executor.execute(call('browser_snapshot'), ctx1);
    expect(afterOriginChange.success).toBe(false);
    expect(String(afterOriginChange.error)).toContain('BROWSER_TAB_NOT_SHARED');

    // Re-share tab-course, then switch active tab to tab-private -> invalidates grant
    surface.tabs[0]!.url = 'https://course.example.edu/week2';
    await service.shareTab({ sessionId: opened.id, chatSessionId: 'session-1' });
    surface.tabs[0]!.active = false;
    surface.tabs[1]!.active = true;
    const afterTabSwitch = await executor.execute(call('browser_snapshot'), ctx1);
    expect(afterTabSwitch.success).toBe(false);
    expect(String(afterTabSwitch.error)).toContain('BROWSER_TAB_CHANGED');
  });

  it('keeps USER_TAKEOVER active across 16s/60s/600s and page loads, gates reads + writes + in-flight screenshots, promotes headless, and resumes once without replay', async () => {
    const { roots, dispose } = await createRootsHost();
    try {
      let nowMs = Date.parse('2026-11-29T00:00:00.000Z');
      const settings = settingsForAgent(true);
      const surface = new ExtendedTestSurface();
      let callbacks: SurfaceEventCallbacks | null = null;
      let promotedCount = 0;
      let currentMode = 'headless';
      surface.hostMode = () => currentMode;
      surface.subscribe = (cb: SurfaceEventCallbacks) => {
        callbacks = cb;
        return () => { callbacks = null; };
      };
      Object.assign(surface, {
        promoteToInteractive: async () => {
          promotedCount += 1;
          currentMode = 'embedded';
        },
        resolveAgentHost: async () => [{ version: 4 as const, octets: [93, 184, 216, 34] as [number, number, number, number] }],
      });

      const events: Array<[string, unknown]> = [];
      const featureFlagEnabled = (name: string): boolean => loadF3Flags(settings).isFeatureEnabled(name);
      const service = new BrowserRuntimeService({
        db: fakeDatabase(),
        settings: settings as unknown as SettingsStore,
        surface,
        platform: 'darwin',
        featureFlags: { isEnabled: featureFlagEnabled },
        emit: (event, payload) => { events.push([event, payload]); },
        now: () => new Date(nowMs),
      });
      const executor = new BrowserToolExecutor({
        service: () => service,
        settings: settings as unknown as SettingsStore,
        featureFlagEnabled,
        runtimeRoots: () => roots,
        now: () => new Date(nowMs),
      });
      const ctx = context(events);

      // Open headless session -> click hits password_field -> promotes headless to interactive & enters persistent USER_TAKEOVER
      const opened = await executor.execute(
        call('browser_open', { url: 'https://course.example.edu/login', headless: true }), ctx,
      );
      expect(opened.success, String(opened.error)).toBe(true);
      const sessionId = String((opened.output as Record<string, unknown>).session_id);

      surface.bridgeFailure = {
        kind: 'Bridge',
        code: 'BLOCKED',
        message: 'password blocked',
        details: { reason: 'password_field' },
      };
      let toolCallEndEmitted = 0;
      let toolCallErrorEmitted = 0;
      const handoffCtx = {
        ...ctx,
        emitToolCallEnd: () => { toolCallEndEmitted += 1; },
        emitToolCallError: () => { toolCallErrorEmitted += 1; },
      } as unknown as ExecutionContext;
      const pwdBlocked = await executor.execute(call('browser_click', { ref: 'e3' }), handoffCtx);
      surface.bridgeFailure = null;

      expect(pwdBlocked.success).toBe(true);
      expect(pwdBlocked.error).toBeUndefined();
      expect(toolCallEndEmitted).toBe(1);
      expect(toolCallErrorEmitted).toBe(0);
      expect(promotedCount).toBe(1);
      const waitingOut = pwdBlocked.output as {
        status?: string;
        waiting_user?: boolean;
        error?: string;
        handoff_id?: string;
        waiting_user_reason?: { kind: string; message?: string };
      };
      expect(waitingOut.status).toBe('waiting_user');
      expect(waitingOut.waiting_user).toBe(true);
      expect(waitingOut.error).toBe(PASSWORD_BLOCKED_ERROR);
      expect(waitingOut.waiting_user_reason?.kind).toBe('browser_takeover');
      expect(waitingOut.waiting_user_reason?.message).toBe(PASSWORD_BLOCKED_ERROR);
      const handoffId = waitingOut.handoff_id;
      expect(handoffId).toMatch(/:handoff:\d+$/);

      // Advance 16s, 60s, and 600s + finish page load: ALL reads and writes remain blocked!
      for (const deltaMs of [16_000, 44_000, 540_000]) {
        nowMs += deltaMs;
        await (callbacks as SurfaceEventCallbacks | null)?.pageFinished('https://course.example.edu/otp');
        for (const [toolName, toolArgs] of [
          ['browser_snapshot', {}],
          ['browser_screenshot', {}],
          ['browser_extract_content', {}],
          ['browser_tabs', { action: 'list' }],
          ['browser_observe', { kind: 'console' }],
          ['browser_click', { ref: 'e1' }],
          ['browser_type', { ref: 'e1', text: '123456' }],
        ] as const) {
          const gated = await executor.execute(call(toolName, toolArgs), ctx);
          expect(gated.success).toBe(true);
          expect(gated.error).toBeUndefined();
          const gatedOut = gated.output as { error?: string; waiting_user?: boolean; waiting_user_reason?: { kind: string } };
          expect(gatedOut.waiting_user).toBe(true);
          expect(String(gatedOut.error)).toContain('USER_TAKEOVER');
          expect(gatedOut.waiting_user_reason?.kind).toBe('browser_takeover');
        }
      }

      // Resume explicitly via trusted handback
      surface.tabs = [{ tabId: 'tab-1', url: 'https://course.example.edu/dashboard', title: 'Dashboard', active: true }];
      const resumed = await service.resumeAgentControl({
        sessionId,
        handoffId: handoffId!,
        chatSessionId: 'session-1',
      });
      expect(resumed.state.controlMode).toBe('agent');
      expect(resumed.state.userTakeover).toBe(false);

      // Post-resume action executes cleanly once without replaying blocked e3 click
      surface.clicks.length = 0;
      const postLoginClick = await executor.execute(
        call('browser_click', { ref: 'e9', include_snapshot: false }), ctx,
      );
      expect(postLoginClick.success, String(postLoginClick.error)).toBe(true);
      expect(surface.clicks).toEqual(['e9']);

      // In-flight screenshot taken right as user clicks takeOver MUST be discarded before writing any file to disk
      let releaseShot!: () => void;
      const shotGate = new Promise<void>(resolve => { releaseShot = resolve; });
      const origScreenshot = surface.screenshot.bind(surface);
      surface.screenshot = async (opts) => {
        await shotGate;
        return origScreenshot(opts);
      };

      const inFlightShotPromise = executor.execute(call('browser_screenshot'), ctx);
      service.takeOverWithReason('user_take_over');
      releaseShot();
      const inFlightShot = await inFlightShotPromise;

      expect(inFlightShot.success).toBe(true);
      expect(String((inFlightShot.output as { error?: string })?.error)).toContain('USER_TAKEOVER');
      const artifactsRoot = roots.rootById('artifacts', { session_id: 'session-1' });
      const shotsDir = join(artifactsRoot.path, 'browser-screenshots');
      expect(fs.existsSync(shotsDir) ? fs.readdirSync(shotsDir) : []).toHaveLength(0);
    } finally {
      await dispose();
    }
  });

  it('executes controlled browser_batch (<=5 steps), enforces terminal/semantic/dialog halts, and returns foldable top-level snapshot', async () => {
    const { executor, surface, service, events } = harness();
    const ctx = context(events);
    await executor.execute(call('browser_open', { url: 'https://1.1.1.1/form' }), ctx);

    // 1) Reject > 5 steps
    const tooMany = await executor.execute(call('builtin-browser_batch', {
      actions: Array.from({ length: 6 }, (_, i) => ({ action: 'scroll', direction: 'down', amount: i + 1 })),
    }), ctx);
    expect(tooMany.success).toBe(false);
    expect(String(tooMany.error)).toContain('BROWSER_INVALID_ARGS');

    // 2) Reject non-final Enter / submit / destructive click
    const nonFinalSubmit = await executor.execute(call('builtin-browser_batch', {
      actions: [
        { action: 'click', ref: 'e2', element: '提交作业' },
        { action: 'scroll', direction: 'down' },
      ],
    }), ctx);
    expect(nonFinalSubmit.success).toBe(false);
    expect(String(nonFinalSubmit.error)).toContain('BROWSER_INVALID_ARGS');

    // 3) Happy path with top-level foldable snapshot
    surface.snapshot = async () => ({
      tree: '- textbox "Query" [ref=e1]\n- button "Search" [ref=e2]',
      epoch: 1,
    });
    const okBatch = await executor.execute(call('builtin-browser_batch', {
      actions: [
        { action: 'type', ref: 'e1', text: 'linear algebra' },
        { action: 'click', ref: 'e2', element: 'Search' },
      ],
      return_observation: 'diff',
    }), ctx);
    expect(okBatch.success, String(okBatch.error)).toBe(true);
    const okOut = okBatch.output as Record<string, unknown>;
    expect(okOut.executed_count).toBe(2);
    expect(okOut.halted).toBe(false);
    expect(String(okOut.snapshot)).toContain('<untrusted_web_content');
    expect(String(okOut.snapshot)).toContain('kind="browser_snapshot"');
    expect(String(okOut.approval_summary)).toContain('1. type [e1]');

    // 4) Semantic drift mid-batch halts with STALE_SEMANTIC_TARGET
    let snapCall = 0;
    surface.snapshot = async () => {
      snapCall += 1;
      if (snapCall === 1) {
        return { tree: '- textbox "Name" [ref=e1]\n- button "Next" [ref=e2]', epoch: 2 };
      }
      return { tree: '- textbox "Name" [ref=e1]\n- button "Delete Account" [ref=e2]', epoch: 3 };
    };
    const drifted = await executor.execute(call('builtin-browser_batch', {
      actions: [
        { action: 'type', ref: 'e1', text: 'Alice' },
        { action: 'click', ref: 'e2', element: 'Next' },
      ],
    }), ctx);
    expect(drifted.success).toBe(true);
    const driftOut = drifted.output as Record<string, unknown>;
    expect(driftOut.halted).toBe(true);
    expect(driftOut.halt_code).toBe('STALE_SEMANTIC_TARGET');
    const driftSteps = driftOut.steps as Array<Record<string, unknown>>;
    expect(driftSteps[0]?.status).toBe('ok');
    expect(driftSteps[1]?.status).toBe('skipped_due_to_halt');

    // 5) New role="dialog" mid-batch halts with MODAL_DIALOG_OPENED
    let dialogSnapCall = 0;
    surface.snapshot = async () => {
      dialogSnapCall += 1;
      if (dialogSnapCall === 1) {
        return { tree: '- button "Open" [ref=e1]\n- button "Continue" [ref=e2]', epoch: 4 };
      }
      return {
        tree: '- button "Open" [ref=e1]\n- dialog "Confirm Action"\n- button "Continue" [ref=e2]',
        epoch: 5,
      };
    };
    const dialogHalt = await executor.execute(call('builtin-browser_batch', {
      actions: [
        { action: 'click', ref: 'e1', element: 'Open' },
        { action: 'click', ref: 'e2', element: 'Continue' },
      ],
    }), ctx);
    expect(dialogHalt.success).toBe(true);
    const dialogOut = dialogHalt.output as Record<string, unknown>;
    expect(dialogOut.halted).toBe(true);
    expect(dialogOut.halt_code).toBe('MODAL_DIALOG_OPENED');

    // 6) save_page and import_download dispatch to BrowserService learningBridge
    service.setLearningBridge({
      savePageToVfs: async (req) => ({
        ok: true,
        vfsPath: '/web/form.md',
        documentId: 'doc-1',
        url: 'https://1.1.1.1/form',
        title: req.title ?? 'Form',
        trustOrigin: 'web_untrusted',
        indexed: true,
        chars: 512,
      }),
      importDownloadToVfs: async (req) => ({
        ok: true,
        downloadId: req.downloadId ?? 'dl-latest',
        vfsPath: '/downloads/paper.pdf',
        documentId: 'doc-2',
        filename: 'paper.pdf',
        sha256: 'abc123',
        indexed: true,
      }),
    });

    const saved = await executor.execute(call('builtin-browser_save_page', { title: 'Lecture Notes' }), ctx);
    expect(saved.success, String(saved.error)).toBe(true);
    expect((saved.output as Record<string, unknown>).trust_origin).toBe('web_untrusted');
    expect((saved.output as Record<string, unknown>).vfs_path).toBe('/web/form.md');

    const imported = await executor.execute(call('builtin-browser_import_download', { download_id: 'dl-1' }), ctx);
    expect(imported.success, String(imported.error)).toBe(true);
    expect((imported.output as Record<string, unknown>).vfs_path).toBe('/downloads/paper.pdf');
  });

  it('uses single-point verifyRefSemantics + hasNewModalDialog, fails closed on baseline error, highlights refs, and enforces delegatedShareGrant read-only', async () => {
    const { executor, surface, service, events } = harness();
    const ctx = context(events);
    const opened = await executor.execute(call('browser_open', { url: 'https://1.1.1.1/app' }), ctx);
    const browserSessionId = (opened.output as Record<string, unknown>).session_id as string;

    // 1) Highlight before/after click
    const highlighted: string[] = [];
    let hiddenCount = 0;
    Object.assign(surface, {
      highlightRef: async (ref: string) => { highlighted.push(ref); return { ok: true }; },
      hideHighlight: async () => { hiddenCount += 1; },
      verifyRefSemantics: async () => ({ ok: true }),
      hasNewModalDialog: async (prev: number) => ({ hasNew: false, currentCount: prev }),
    });
    await executor.execute(call('browser_click', { ref: 'e3', element: 'Tab', include_snapshot: false }), ctx);
    expect(highlighted).toEqual(['e3']);
    expect(hiddenCount).toBe(1);

    // 2) Batch with point verify + DOM modal probe avoids mid-batch full snapshots (only 1 baseline + 0 mid-batch)
    let snapCount = 0;
    surface.snapshot = async () => {
      snapCount += 1;
      return { tree: '- textbox "Search" [ref=e1]\n- button "Filter" [ref=e2]', epoch: 10 };
    };
    const fastBatch = await executor.execute(call('builtin-browser_batch', {
      actions: [
        { action: 'type', ref: 'e1', text: 'calculus' },
        { action: 'click', ref: 'e2', element: 'Filter' },
      ],
      return_observation: 'none',
    }), ctx);
    expect(fastBatch.success, String(fastBatch.error)).toBe(true);
    expect(snapCount).toBe(1);

    // 3) Fail-Closed when baseline snapshot throws
    surface.snapshot = async () => { throw new Error('cdp_disconnected'); };
    const failedBase = await executor.execute(call('builtin-browser_batch', {
      actions: [{ action: 'click', ref: 'e2', element: 'Filter' }],
      return_observation: 'none',
    }), ctx);
    expect(failedBase.success).toBe(true);
    expect((failedBase.output as Record<string, unknown>).halted).toBe(true);
    expect((failedBase.output as Record<string, unknown>).halt_code).toBe('BASELINE_SNAPSHOT_FAILED');

    // 4) delegatedShareGrant: child session can read, cannot mutate
    surface.snapshot = async () => ({ tree: '- heading "Course"', epoch: 11 });
    const childCtx = {
      ...ctx,
      ids: { ...ctx.ids, sessionId: 'child-worker-1' },
      delegatedShareGrant: {
        grantId: 'grant-1',
        parentSessionId: 'session-1',
        browserSessionId,
        mode: 'read_only',
      },
    } as unknown as ExecutionContext;
    const childRead = await executor.execute(call('browser_snapshot'), childCtx);
    expect(childRead.success, String(childRead.error)).toBe(true);
    const childWrite = await executor.execute(call('browser_click', { ref: 'e2', element: 'Filter' }), childCtx);
    expect(childWrite.success).toBe(false);
    expect(String(childWrite.error)).toContain('BROWSER_UNAUTHORIZED');
    expect(service.getActiveState()?.id).toBe(browserSessionId);
  });

  it('defaults same-page click/type/select_option/scroll post-action snapshot to diff=true and falls back to full snapshot on navigation or diff_snapshot=false', async () => {
    const settings = settingsForAgent(true);
    const surface = new ExtendedTestSurface();
    let callbacks: SurfaceEventCallbacks | null = null;
    surface.subscribe = (cb: SurfaceEventCallbacks) => {
      callbacks = cb;
      return () => { callbacks = null; };
    };
    Object.assign(surface, {
      resolveAgentHost: async () => [{ version: 4 as const, octets: [93, 184, 216, 34] as [number, number, number, number] }],
    });
    const events: Array<[string, unknown]> = [];
    const featureFlagEnabled = (name: string): boolean => loadF3Flags(settings).isFeatureEnabled(name);
    const service = new BrowserRuntimeService({
      db: fakeDatabase(),
      settings: settings as unknown as SettingsStore,
      surface,
      platform: 'darwin',
      featureFlags: { isEnabled: featureFlagEnabled },
      emit: (event, payload) => { events.push([event, payload]); },
    });
    service.attachSurface(surface);
    const executor = new BrowserToolExecutor({
      service: () => service,
      settings: settings as unknown as SettingsStore,
      featureFlagEnabled,
    });
    const ctx = context(events);

    await executor.execute(call('browser_open', { url: 'https://course.example.edu/quiz' }), ctx);
    await (callbacks as SurfaceEventCallbacks | null)?.pageFinished('https://course.example.edu/quiz');
    expect(surface.snapshotCalls.at(-1)?.diff).toBeUndefined();

    await executor.execute(call('browser_click', { ref: 'e1' }), ctx);
    expect(surface.snapshotCalls.at(-1)?.diff).toBe(true);

    await executor.execute(call('browser_type', { ref: 'e1', text: 'ans' }), ctx);
    expect(surface.snapshotCalls.at(-1)?.diff).toBe(true);

    await executor.execute(call('browser_select_option', { ref: 'e1', values: ['A'] }), ctx);
    expect(surface.snapshotCalls.at(-1)?.diff).toBe(true);

    await executor.execute(call('browser_scroll', { direction: 'down', amount: 240 }), ctx);
    expect(surface.snapshotCalls.at(-1)?.diff).toBe(true);

    await executor.execute(call('browser_click', { ref: 'e1', diff_snapshot: false }), ctx);
    expect(surface.snapshotCalls.at(-1)?.diff).toBeUndefined();

    surface.click = async () => {
      await (callbacks as SurfaceEventCallbacks | null)?.pageFinished('https://course.example.edu/results');
      return { clicked: true };
    };
    await executor.execute(call('browser_click', { ref: 'e1' }), ctx);
    expect(surface.snapshotCalls.at(-1)?.diff).toBeUndefined();
  });

  it('supports multi-tab co-reading across an authorized sharedTabs set while isolating unshared private tabs', async () => {
    const settings = settingsForAgent(true);
    const surface = new ExtendedTestSurface();
    surface.tabs = [
      {
        tabId: 'tab-course',
        url: 'https://course.example.edu/lecture1?token=abc',
        title: 'Lecture 1 Slides',
        active: true,
      },
      {
        tabId: 'tab-paper',
        url: 'https://arxiv.org/abs/1706.03762#sec2',
        title: 'Attention Is All You Need',
        active: false,
      },
      {
        tabId: 'tab-private',
        url: 'https://mail.example.com/inbox',
        title: 'Private Mail',
        active: false,
      },
    ];
    Object.assign(surface, {
      resolveAgentHost: async () => [{ version: 4 as const, octets: [93, 184, 216, 34] as [number, number, number, number] }],
      switchTab: async (tabId: string) => {
        const found = surface.tabs.find(item => item.tabId === tabId);
        if (!found) throw new Error(`missing tab ${tabId}`);
        for (const t of surface.tabs) t.active = t.tabId === tabId;
        return { ...found, active: true };
      },
    });
    const events: Array<[string, unknown]> = [];
    const featureFlagEnabled = (name: string): boolean => loadF3Flags(settings).isFeatureEnabled(name);
    const service = new BrowserRuntimeService({
      db: fakeDatabase(),
      settings: settings as unknown as SettingsStore,
      surface,
      platform: 'darwin',
      featureFlags: { isEnabled: featureFlagEnabled },
      emit: (event, payload) => { events.push([event, payload]); },
    });
    const executor = new BrowserToolExecutor({
      service: () => service,
      settings: settings as unknown as SettingsStore,
      featureFlagEnabled,
    });
    const ctx = context(events);

    const opened = await service.openSession({ url: 'https://course.example.edu/lecture1?token=abc' });
    const sharedState = await service.shareTab({
      sessionId: opened.id,
      chatSessionId: 'session-1',
      tabIds: ['tab-course', 'tab-paper'],
    });
    expect(sharedState.sharedTabs?.map(item => item.tabId)).toEqual(['tab-course', 'tab-paper']);

    const listRes = await executor.execute(call('browser_tabs', { action: 'list' }), ctx);
    expect(listRes.success, String(listRes.error)).toBe(true);
    const listedTabs = (listRes.output as { tabs: Array<{ tabId: string; url: string; origin: string }> }).tabs;
    expect(listedTabs.map(t => t.tabId)).toEqual(['tab-course', 'tab-paper']);
    expect(listedTabs[0]?.url).toBe('https://course.example.edu');
    expect(listedTabs[1]?.url).toBe('https://arxiv.org');

    const switchPaper = await executor.execute(call('browser_tabs', { action: 'switch', tab_id: 'tab-paper' }), ctx);
    expect(switchPaper.success, String(switchPaper.error)).toBe(true);
    expect(((switchPaper.output as { tab: { url: string } }).tab).url).toBe('https://arxiv.org');

    const paperSnap = await executor.execute(call('browser_snapshot'), ctx);
    expect(paperSnap.success, String(paperSnap.error)).toBe(true);
    expect((paperSnap.output as { origin: string; tab_id: string }).origin).toBe('https://arxiv.org');
    expect((paperSnap.output as { tab_id: string }).tab_id).toBe('tab-paper');

    const switchPrivate = await executor.execute(call('browser_tabs', { action: 'switch', tab_id: 'tab-private' }), ctx);
    expect(switchPrivate.success).toBe(false);
    expect(String(switchPrivate.error)).toContain('BROWSER_UNAUTHORIZED');
  });
});
