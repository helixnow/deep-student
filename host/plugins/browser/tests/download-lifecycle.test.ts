// Download lifecycle against browser/service.rs: the native hooks and the hash
// thread hold only `Weak<BrowserService>` (:1270, :1497), and close_session (:521)
// leaves the download runtime untouched.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type {
  BrowserSurfaceCreateOptions, BrowserSurfaceHost, SurfaceEventCallbacks,
} from '../api.ts';
import { BrowserRuntimeService, type BrowserServiceOptions } from '../src/browser-service.ts';
import type { JsonValue } from '../src/command-result.ts';
import type { BrowserDatabase } from '../src/database.ts';
import type { DownloadHashResult } from '../src/service.ts';
import type { ExtendedSurfaceEventCallbacks } from '../src/surface-host.ts';
import { loadF3Flags } from './support/f3-feature-flags.ts';
import { harness } from './support/browser-runtime.ts';

interface HeldHash {
  path: string;
  warn: ((message: string) => void) | undefined;
  resolve(result: DownloadHashResult): void;
  promise: Promise<DownloadHashResult>;
}

const held = vi.hoisted(() => ({ enabled: false, calls: [] as HeldHash[] }));

vi.mock('../src/service.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/service.ts')>();
  return {
    ...actual,
    hashDownloadFileBounded(path: string, maxBytes: number, warn?: (message: string) => void) {
      if (!held.enabled) return actual.hashDownloadFileBounded(path, maxBytes, warn);
      let resolve!: (result: DownloadHashResult) => void;
      const promise = new Promise<DownloadHashResult>((settle) => { resolve = settle; });
      held.calls.push({ path, warn, resolve, promise });
      return promise;
    },
  };
});

class MinimalSurface implements BrowserSurfaceHost {
  present = false;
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
  async mainViewportSize(): Promise<{ width: number; height: number }> { return { width: 1200, height: 800 }; }
  async setContentBounds(): Promise<void> {}
  async setContentOcclusions(): Promise<void> {}
  async setContentVisibility(): Promise<void> {}
  async snapshot(): Promise<JsonValue> { return { text: '' }; }
  async click(): Promise<JsonValue> { return { ok: true }; }
  async typeText(): Promise<JsonValue> { return { ok: true }; }
  async setInputFiles(): Promise<JsonValue> { return { ok: true }; }
  async scroll(): Promise<JsonValue> { return { ok: true }; }
  subscribe(_callbacks: SurfaceEventCallbacks): () => void { return () => undefined; }
}

const FILE_URL = 'https://example.com/file.txt';
const HELLO_SHA = createHash('sha256').update('hello').digest('hex');

function service(
  root: string,
  logs: string[],
  overrides: Partial<Pick<BrowserServiceOptions, 'surface' | 'log'>> = {},
): BrowserRuntimeService {
  const values = new Map<string, string>([['desktop.workbenchBrowserEnabled', 'true']]);
  const settings = {
    get: (key: string) => values.get(key) ?? null,
    save: (key: string, value: string) => { values.set(key, value); },
    delete: (key: string) => values.delete(key),
    listByPrefix: () => [],
    deleteByPrefix: () => 0,
    getSecret: async () => null,
    saveSecret: async () => undefined,
    deleteSecret: async () => false,
  };
  const db = {
    ensureOpen(): void {},
    isOpen(): boolean { return false; },
    activeDir(): string { return root; },
    close(): void {},
    dispose(): void {},
  } as unknown as BrowserDatabase;
  return new BrowserRuntimeService({
    db,
    settings: settings as unknown as SettingsStore,
    surface: new MinimalSurface(),
    platform: 'darwin',
    featureFlags: { isEnabled: name => loadF3Flags(settings, true).isFeatureEnabled(name) },
    emit: () => undefined,
    log: (level, message) => { logs.push(`${level}: ${message}`); },
    artifactRoot: async () => root,
    now: () => new Date('2026-11-07T00:00:00.000Z'),
    ...overrides,
  });
}

async function agentDownload(target: BrowserRuntimeService, chatSessionId = 'chat-1') {
  const opened = await target.openSession({ url: 'https://1.1.1.1/', fromAgent: true, chatSessionId });
  const requested = await target.onDownloadRequested(opened.id, FILE_URL, 'file.txt');
  expect(requested.allow).toBe(true);
  await writeFile(requested.path!, 'hello');
  return { sessionId: opened.id, path: requested.path! };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => { setImmediate(resolve); });
}

const exposeGc = (): (() => void) => {
  v8.setFlagsFromString('--expose-gc');
  return vm.runInNewContext('gc') as () => void;
};

async function collected(ref: WeakRef<object>): Promise<boolean> {
  const gc = exposeGc();
  for (let i = 0; i < 20; i += 1) {
    await flush();
    gc();
    await flush();
    if (ref.deref() === undefined) return true;
  }
  return false;
}

describe('browser download lifecycle (service.rs Weak<BrowserService> + close_session)', () => {
  const roots: string[] = [];

  afterEach(async () => {
    held.enabled = false;
    held.calls.length = 0;
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  async function tempRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'browser-download-lifecycle-'));
    roots.push(root);
    return root;
  }

  it.each(['takeover', 'replace', 'close', 'dispose', 'handoff'] as const)(
    'discards late artifact roots after %s',
    async action => {
      const root = await tempRoot();
      let release!: (value: string) => void;
      const late = new Promise<string>(resolve => { release = resolve; });
      const artifactRoot = vi.fn(async (id: string) => join(root, id));
      const { service: target, surface } = harness({ artifactRoot });
      const writes: Array<string | null> = [];
      Object.assign(surface, {
        setDownloadPolicy: async ({ artifactDir }: { artifactDir: string | null }) => { writes.push(artifactDir); },
      });
      const open = (chatSessionId: string) => target.openSession({
        url: 'https://1.1.1.1/', fromAgent: true, reuseExisting: false, chatSessionId,
      });
      await open('first');
      artifactRoot.mockReturnValueOnce(late);
      target.setAgentControl();
      expect(artifactRoot).toHaveBeenCalledTimes(2);
      if (action === 'replace') await open('next');
      if (action === 'takeover') target.takeOver();
      if (action === 'close') await target.closeSession();
      if (action === 'dispose') target.dispose();
      if (action === 'handoff') target.bindPendingHandoffContext({ chatSessionId: 'first' });
      release(join(root, 'stale'));
      await flush();
      const policies = [join(root, 'first', 'browser-downloads'), null];
      if (action === 'replace') policies.push(join(root, 'next', 'browser-downloads'));
      expect(writes).toEqual(policies);
    },
  );

  it('resets an active policy without accessing the disposed logger on a late rejection', async () => {
    let rejectReset!: (error: Error) => void;
    const reset = new Promise<void>((_, reject) => { rejectReset = reject; });
    const setDownloadPolicy = vi.fn(({ agentOwned }: { agentOwned: boolean }) => agentOwned ? Promise.resolve() : reset);
    const surface = Object.assign(new MinimalSurface(), { setDownloadPolicy });
    const log = vi.fn();
    const target = service(await tempRoot(), [], { surface, log });
    await target.openSession({ url: 'https://1.1.1.1/', fromAgent: true, chatSessionId: 'chat' });
    log.mockClear();
    log.mockImplementation(() => { throw new Error('inactive logger'); });
    target.dispose();
    expect(setDownloadPolicy).toHaveBeenLastCalledWith({ agentOwned: false, artifactDir: null });
    rejectReset(new Error('shell stopped'));
    await flush();
    expect(log).not.toHaveBeenCalled();
  });

  it.each(['succeeds', 'throws', 'rejects'] as const)(
    'preserves the original command failure when warning delivery %s',
    async sink => {
      const surface = Object.assign(new MinimalSurface(), {
        setDownloadPolicy: async () => { throw new Error('policy unavailable'); },
      });
      vi.spyOn(surface, 'createContentWindow').mockRejectedValue(new Error('creation failed'));
      vi.spyOn(surface, 'destroyContentWindow').mockRejectedValue(new Error('cleanup failed'));
      const log = vi.fn(() => {
        if (sink === 'throws') throw new Error('log failed');
        if (sink === 'rejects') return Promise.reject(new Error('log failed'));
      });
      const target = service(await tempRoot(), [], { surface, log });
      await expect(target.openSession({ url: FILE_URL })).rejects.toThrow('creation failed');
      await flush();
      expect(log).toHaveBeenCalledWith('warn', '[browser] failed to update native download policy');
      expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('cleanup failed'));
    },
  );

  it('orders an already dispatched native policy write before takeover', async () => {
    const root = await tempRoot();
    const { service: target, surface } = harness({ artifactRoot: async () => root });
    const writes: boolean[] = [];
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    Object.assign(surface, {
      setDownloadPolicy: async ({ agentOwned }: { agentOwned: boolean }) => {
        if (agentOwned && writes.length) await delayed;
        writes.push(agentOwned);
      },
    });
    await target.openSession({ url: 'https://1.1.1.1/', fromAgent: true, chatSessionId: 'chat' });
    target.setAgentControl();
    await flush();
    target.takeOver();
    release();
    await flush();
    expect(writes).toEqual([true, true, false]);
  });

  it.each(['takeover', 'dispose'] as const)('does not transfer queued starts across %s', async action => {
    const root = await tempRoot();
    let release!: (value: string) => void;
    const delayed = new Promise<string>(resolve => { release = resolve; });
    const artifactRoot = vi.fn(async () => root);
    const { service: target, surface } = harness({ artifactRoot });
    const { id } = await target.openSession({ url: 'https://1.1.1.1/', fromAgent: true, chatSessionId: 'chat' });
    const callbacks = surface.callbacks as ExtendedSurfaceEventCallbacks;
    artifactRoot.mockReturnValueOnce(delayed);
    for (const guid of ['first', 'queued']) callbacks.downloadStarted!(FILE_URL, 'paper.pdf', null, { guid });
    if (action === 'dispose') target.dispose();
    else target.takeOver();
    release(root);
    await flush();
    expect(target.listDownloads(id)).toEqual([]);
    expect(artifactRoot).toHaveBeenCalledTimes(1);
  });

  it('allows the new owner to start the same URL before the old root resolves', async () => {
    const root = await tempRoot();
    let release!: (value: string) => void;
    const delayed = new Promise<string>(resolve => { release = resolve; });
    const { service: target, surface } = harness({ artifactRoot: async id => id === 'chat' ? delayed : root });
    const { id } = await target.openSession({ url: 'https://1.1.1.1/', fromAgent: true, chatSessionId: 'chat' });
    const callbacks = surface.callbacks as ExtendedSurfaceEventCallbacks;
    callbacks.downloadStarted!(FILE_URL, 'paper.pdf', null, { guid: 'old' });
    target.takeOver();
    callbacks.downloadStarted!(FILE_URL, 'paper.pdf', null, { guid: 'new' });
    await flush();
    expect(target.listDownloads(id).map(item => item.state)).toEqual(['started']);
    release(root);
    await flush();
    expect(target.listTaskDownloads('chat')).toEqual([]);
    callbacks.downloadFinished!(FILE_URL, null, false, { guid: 'new' });
    expect(target.listDownloads(id).map(item => item.state)).toEqual(['failed']);
  });

  it('only cancels rejected transfers with fresh, precise native identities', async () => {
    const root = await tempRoot();
    const { service: target, surface } = harness({ artifactRoot: async () => root });
    const cancelDownload = vi.fn();
    Object.assign(surface, { cancelDownload });
    const { id } = await target.openSession({ url: FILE_URL });
    await target.onDownloadRequested(id, FILE_URL, 'paper.pdf', null, 'old');
    for (const guid of [undefined, '', ' ', 'old', 'new']) {
      expect((await target.onDownloadRequested(id, FILE_URL, 'blocked.exe', null, guid)).allow).toBe(false);
    }
    expect(cancelDownload.mock.calls).toEqual([[
      { guid: 'new', url: FILE_URL, filename: 'blocked.exe', savePath: null },
    ]]);
    expect(target.listDownloads(id).map(item => item.state)).toEqual(['started']);
  });

  it('settles outstanding registrations on disposal and ignores retained callbacks', async () => {
    const root = await tempRoot();
    const { service: target, surface } = harness({ artifactRoot: async () => root });
    const { id } = await target.openSession({ url: FILE_URL });
    const retained = surface.callbacks!;
    const request = await target.onDownloadRequested(id, FILE_URL, 'paper.pdf');
    target.dispose();
    target.dispose();
    retained.downloadFinished!(FILE_URL, request.path, true);
    retained.downloadStarted!(FILE_URL, 'late.pdf');
    await flush();
    expect(target.listDownloads(id).map(item => item.state)).toEqual(['failed']);
    expect((await target.onDownloadRequested(id, FILE_URL, 'late.pdf')).allow).toBe(false);
  });

  it.each(['ready', 'failed', 'disposed'] as const)('holds private download receipts until startup is %s', async outcome => {
    held.enabled = true;
    const root = await tempRoot();
    const { service: target, surface, events } = harness({ artifactRoot: async () => root });
    const path = join(root, 'paper.md');
    let id = '';
    let policy: string | null = null;
    Object.assign(surface, {
      setDownloadPolicy: async ({ artifactDir }: { artifactDir: string | null }) => { policy = artifactDir; },
      createContentWindow: async ({ browserSessionId }: { browserSessionId: string }) => {
        id = browserSessionId;
        expect(policy).toBe(join(root, 'browser-downloads'));
        const callbacks = surface.callbacks as ExtendedSurfaceEventCallbacks;
        for (const source of [{ guid: 'other', browserSessionId: 'another' }, { guid: 'early', browserSessionId }]) {
          callbacks.downloadStarted!(FILE_URL, 'paper.md', path, source);
          callbacks.downloadFinished!(FILE_URL, path, true, source);
        }
        await flush();
        expect(target.getActiveState()).toBeNull();
        expect(target.listDownloads(id)).toEqual([]);
        if (outcome === 'disposed') target.dispose();
        if (outcome === 'failed') throw new Error('startup failed');
      },
    });
    const opening = target.openSession({ url: 'https://1.1.1.1/', fromAgent: true, chatSessionId: 'chat' });
    if (outcome === 'ready') {
      await opening;
      await flush();
      expect(held.calls.map(call => call.path)).toEqual([path]);
      held.calls[0]!.resolve({ ok: true, sha256: HELLO_SHA, size: 5 });
      await flush();
      expect(target.listDownloads(id).map(item => item.state)).toEqual(['completed']);
      expect(events.filter(event => event.event === 'browser:download-finished')).toHaveLength(1);
    } else {
      await expect(opening).rejects.toThrow(outcome === 'failed' ? 'startup failed' : 'disposed');
      await flush();
      expect(policy).toBeNull();
      expect(target.listDownloads(id)).toEqual([]);
      expect(held.calls).toHaveLength(0);
    }
  });

  it('never hashes an unregistered completion path or guesses between same-URL downloads', async () => {
    held.enabled = true;
    const root = await tempRoot();
    const { service: target, events } = harness({ artifactRoot: async () => root });
    const { id } = await target.openSession({ url: FILE_URL });
    const first = await target.onDownloadRequested(id, FILE_URL, 'paper.pdf');
    const second = await target.onDownloadRequested(id, FILE_URL, 'paper.pdf');
    target.onDownloadFinished(FILE_URL, null, true);
    target.onDownloadFinished('https://example.com/other', first.path, true);
    expect(held.calls).toHaveLength(0);
    target.onDownloadFinished(FILE_URL, second.path, false);
    target.onDownloadFinished(FILE_URL, join(root, 'paper.pdf'), true);
    await target.onDownloadRequested(id, FILE_URL, 'paper.pdf');
    target.onDownloadFinished(FILE_URL, null, true);
    expect(held.calls).toHaveLength(0);
    expect(target.listDownloads(id)).toMatchObject([
      { state: 'failed', error: 'unregistered download path' },
      { state: 'failed', error: 'native download reported failure' },
      { state: 'failed', error: 'unregistered download path' },
    ]);
    expect(events.some(entry => entry.event === 'browser:download-finished')).toBe(false);
  });

  it('requires a distinct registered location when two active downloads share URL and save path', async () => {
    held.enabled = true;
    const root = await tempRoot();
    const { service: target } = harness({ artifactRoot: async () => root });
    const { id } = await target.openSession({ url: FILE_URL });
    const savePath = join(root, 'paper.pdf');
    await target.onDownloadRequested(id, FILE_URL, 'paper.pdf', savePath);
    await target.onDownloadRequested(id, FILE_URL, 'paper.pdf', savePath);
    target.onDownloadFinished(FILE_URL, savePath, true);
    expect(held.calls).toHaveLength(0);
    const [first, second] = target.listDownloads(id);
    target.onDownloadFinished(FILE_URL, `${root}/${first!.relativePath}`, false);
    target.onDownloadFinished(FILE_URL, `${root}/${second!.relativePath}`, false);
    expect(target.listDownloads(id).map(row => row.state)).toEqual(['failed', 'failed']);
  });

  it('does not reserve bytes after the originating session closes during root resolution', async () => {
    const root = await tempRoot();
    let release!: (value: string) => void;
    const delayed = new Promise<string>(resolve => { release = resolve; });
    const artifactRoot = vi.fn(() => delayed);
    const { service: target, surface } = harness({ artifactRoot });
    const first = await target.openSession({ url: FILE_URL });
    const urls = Array.from({ length: 4 }, (_, i) => `${FILE_URL}/${i}`);
    for (const url of urls) surface.callbacks!.downloadStarted!(url, 'study.pdf');
    await vi.waitFor(() => expect(artifactRoot).toHaveBeenCalledTimes(4));
    const next = await target.openSession({ url: FILE_URL, reuseExisting: false });
    for (const url of urls) surface.callbacks!.downloadFinished!(url, null, false);
    release(root);
    await flush();
    expect(target.listDownloads(first.id)).toEqual([]);
    expect((await target.onDownloadRequested(next.id, FILE_URL, 'next.pdf')).allow).toBe(true);
  });

  it('settles a group of pathless failures and returns its reservations exactly once', async () => {
    held.enabled = true;
    const root = await tempRoot();
    const { service: target } = harness({ artifactRoot: async () => root });
    const { id } = await target.openSession({ url: FILE_URL });
    for (let i = 0; i < 4; i++) {
      expect((await target.onDownloadRequested(id, FILE_URL, 'paper.pdf', join(root, `${i}.pdf`))).allow).toBe(true);
    }
    for (let i = 0; i < 4; i++) target.onDownloadFinished(FILE_URL, null, false);
    expect(target.listDownloads(id).map(row => row.state)).toEqual(Array(4).fill('failed'));
    for (let i = 0; i < 4; i++) {
      expect((await target.onDownloadRequested(id, `${FILE_URL}/${i}`, 'next.pdf')).allow).toBe(true);
    }
    target.onDownloadFinished(FILE_URL, null, false);
    expect((await target.onDownloadRequested(id, FILE_URL, 'extra.pdf')).allow).toBe(false);
    expect(held.calls).toHaveLength(0);
  });

  it.each([true, false])('keeps the correct registered file with a pathless failure first = %s', async failureFirst => {
    held.enabled = true;
    const root = await tempRoot();
    const { service: target, events } = harness({ artifactRoot: async () => root });
    const { id } = await target.openSession({ url: FILE_URL });
    const first = await target.onDownloadRequested(id, FILE_URL, 'paper.md');
    await target.onDownloadRequested(id, FILE_URL, 'paper.md');
    if (failureFirst) target.onDownloadFinished(FILE_URL, null, false);
    target.onDownloadFinished(FILE_URL, first.path, true);
    if (!failureFirst) target.onDownloadFinished(FILE_URL, null, false);
    expect(held.calls.map(call => call.path)).toEqual([first.path]);
    held.calls[0]!.resolve({ ok: true, sha256: HELLO_SHA, size: 5 });
    await flush();
    expect(target.listDownloads(id).map(row => row.state)).toEqual(['completed', 'failed']);
    expect(events.filter(entry => entry.event === 'browser:download-finished')).toHaveLength(1);
  });

  it('keeps an overlapping request eligible for a registered success', async () => {
    held.enabled = true;
    const root = await tempRoot();
    const { service: target } = harness({ artifactRoot: async () => root });
    const { id } = await target.openSession({ url: FILE_URL });
    await target.onDownloadRequested(id, FILE_URL, 'paper.md');
    const middle = await target.onDownloadRequested(id, FILE_URL, 'paper.md');
    target.onDownloadFinished(FILE_URL, null, false);
    await target.onDownloadRequested(id, FILE_URL, 'paper.md');
    target.onDownloadFinished(FILE_URL, null, false);
    target.onDownloadFinished(FILE_URL, middle.path, true);
    expect(held.calls.map(call => call.path)).toEqual([middle.path]);
    held.calls[0]!.resolve({ ok: true, sha256: HELLO_SHA, size: 5 });
    await flush();
    expect(target.listDownloads(id).map(row => row.state)).toEqual(['failed', 'completed', 'failed']);
  });

  it('does not spend a duplicate failure or an old receipt on a later registration', async () => {
    held.enabled = true;
    const root = await tempRoot();
    const { service: target } = harness({ artifactRoot: async () => root });
    const { id } = await target.openSession({ url: FILE_URL });
    const path = join(root, 'again.pdf');
    await target.onDownloadRequested(id, FILE_URL, 'paper.pdf', path, 'old');
    target.onDownloadFinished(FILE_URL, null, false, { guid: 'old' });
    const next = await target.openSession({ url: FILE_URL, reuseExisting: false });
    for (let i = 0; i < 4; i++) {
      await target.onDownloadRequested(next.id, FILE_URL, 'paper.pdf', i ? join(root, `${i}.pdf`) : path, String(i));
    }
    target.onDownloadFinished(FILE_URL, path, true, { guid: 'old' });
    target.onDownloadFinished(FILE_URL, path, true);
    for (let i = 0; i < 4; i++) target.onDownloadFinished(FILE_URL, null, false, { guid: '1' });
    expect(held.calls).toHaveLength(0);
    expect(target.listDownloads(next.id).map(row => row.state)).toEqual(['started', 'failed', 'started', 'started']);
    expect((await target.onDownloadRequested(next.id, FILE_URL, 'paper.pdf', null, '4')).allow).toBe(true);
    expect((await target.onDownloadRequested(next.id, FILE_URL, 'paper.pdf', null, '5')).allow).toBe(false);
    target.onDownloadFinished(FILE_URL, join(root, 'other.pdf'), true, { guid: '0' });
    expect(target.listDownloads(next.id)[0]).toMatchObject({ state: 'failed', error: 'unregistered download path' });
    expect(held.calls).toHaveLength(0);
  });

  it.each(['close', 'replace', 'dispose', 'takeover', 'failed'] as const)(
    'does not notify a stale or failed download after %s',
    async action => {
      held.enabled = true;
      const root = await tempRoot();
      const { service: target, events } = harness({ artifactRoot: async () => root });
      const { id } = await target.openSession({
        url: 'https://1.1.1.1/', fromAgent: true, chatSessionId: 'chat',
      });
      const { path } = await target.onDownloadRequested(id, FILE_URL, 'paper.md');
      target.onDownloadFinished(FILE_URL, path, true);
      target.onDownloadFinished(FILE_URL, path, true);
      expect(held.calls).toHaveLength(1);
      if (action === 'close') await target.closeSession();
      if (action === 'replace') await target.openSession({ url: FILE_URL, reuseExisting: false });
      if (action === 'dispose') target.dispose();
      if (action === 'takeover') target.takeOver();
      held.calls[0]!.resolve(action === 'failed'
        ? { ok: false, error: 'unreadable file' }
        : { ok: true, sha256: HELLO_SHA, size: 5 });
      await flush();
      expect(target.listDownloads(id)[0]?.state).toBe(action === 'failed' ? 'failed' : 'completed');
      expect(events.some(entry => entry.event === 'browser:download-finished')).toBe(false);
    },
  );

  it('only removes an oversized file owned exclusively by the current transfer', async () => {
    held.enabled = true;
    const root = await tempRoot();
    const { service: target } = harness({ artifactRoot: async () => root });
    const { id } = await target.openSession({ url: FILE_URL });
    const managed = join(root, 'browser-downloads', 'staged.pdf');
    const shared = join(root, 'browser-downloads', 'shared.pdf');
    const outside = join(root, 'personal', 'browser-downloads');
    await mkdir(outside, { recursive: true });
    const chosen = join(outside, 'paper.pdf');
    for (const [index, path] of [managed, chosen, shared].entries()) {
      const url = FILE_URL + '?item=' + index;
      await target.onDownloadRequested(id, url, 'paper.pdf', path);
      await writeFile(path, 'original');
      target.onDownloadFinished(url, path, true);
    }
    await target.onDownloadRequested(id, FILE_URL, 'other.pdf', join(root, 'browser-downloads', 'SHARED.pdf'));
    expect(held.calls.map(call => call.path)).toEqual([managed, chosen, shared]);
    for (const call of held.calls) call.resolve({ ok: false, error: 'download exceeds per-file byte limit' });
    await flush();

    expect(target.listDownloads(id).map(row => row.state)).toEqual(['failed', 'failed', 'failed', 'started']);
    await expect(readFile(managed)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(chosen, 'utf8')).resolves.toBe('original');
    await expect(readFile(shared, 'utf8')).resolves.toBe('original');
  });

  it('keeps filesystem errors out of download observations and verified reads', async () => {
    held.enabled = true;
    const target = service(await tempRoot(), []);
    const { sessionId, path } = await agentDownload(target);
    target.onDownloadFinished(FILE_URL, path, true);
    held.calls[0]!.resolve({ ok: true, sha256: HELLO_SHA, size: 5 });
    await flush();
    const { id } = target.listDownloads(sessionId)[0]!;
    await rm(path);
    const downloads = target.downloadRuntime();
    const failed = { ok: false, code: 'DOWNLOAD_READ_FAILED', error: 'Could not read the downloaded file.' };
    await expect(downloads.readVerifiedDownloadBytes(id)).resolves.toEqual(failed);
    await expect(downloads.readVerifiedDownloadBytes(id, {
      statFile: async () => ({ isFile: true, isSymbolicLink: false, size: 5 }),
    })).resolves.toEqual(failed);

    const next = await target.onDownloadRequested(sessionId, FILE_URL, 'missing.pdf');
    target.onDownloadFinished(FILE_URL, next.path, true);
    held.calls[1]!.resolve({ ok: false, error: 'open downloaded file: ' + next.path });
    await flush();
    expect(target.listDownloads(sessionId)[1]).toMatchObject({ state: 'failed', error: 'download verification failed' });
    expect(JSON.stringify(target.listTaskDownloads('chat-1'))).not.toContain(next.path);
  });

  it('a held hash finishes the observation and routes its worker warning while the service is alive', async () => {
    held.enabled = true;
    const logs: string[] = [];
    const target = service(await tempRoot(), logs);
    const { sessionId, path } = await agentDownload(target);

    target.onDownloadFinished(FILE_URL, path, true);
    expect(held.calls.map(call => call.path)).toEqual([path]);
    expect(target.listDownloads(sessionId)[0]?.state).toBe('processing');

    const [call] = held.calls;
    call!.warn?.('worker failed at ' + path);
    expect(logs).toContain('warn: [browser] download hash worker unavailable; hashing inline');
    expect(logs.join(' ')).not.toContain(path);
    call!.resolve({ ok: true, sha256: HELLO_SHA, size: 5 });
    await call!.promise;
    await flush();
    expect(target.listDownloads(sessionId)[0]).toMatchObject({
      state: 'completed', sha256: HELLO_SHA, sizeBytes: 5, finishedAt: '2026-11-07T00:00:00+00:00',
    });
  });

  it('in-flight hash work does not retain the service; once collected, its result and warnings are dropped', async () => {
    held.enabled = true;
    const logs: string[] = [];
    const root = await tempRoot();
    const started = async (): Promise<{ ref: WeakRef<BrowserRuntimeService>; call: HeldHash }> => {
      const target = service(root, logs);
      const { sessionId, path } = await agentDownload(target);
      target.onDownloadFinished(FILE_URL, path, true);
      expect(target.listDownloads(sessionId)[0]?.state).toBe('processing');
      expect(held.calls).toHaveLength(1);
      return { ref: new WeakRef(target), call: held.calls[0]! };
    };
    const { ref, call } = await started();
    let settled = false;
    void call.promise.then(() => { settled = true; });

    expect(await collected(ref)).toBe(true);
    expect(settled).toBe(false);

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    try {
      const before = [...logs];
      call.warn?.('[browser] download hash worker unavailable; hashing inline: after gc');
      call.resolve({ ok: true, sha256: HELLO_SHA, size: 5 });
      await call.promise;
      await flush();
      expect(settled).toBe(true);
      expect(logs).toEqual(before);
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('closing the session mid-download leaves the runtime to finish it, as close_session never touches downloads', async () => {
    const logs: string[] = [];
    const target = service(await tempRoot(), logs);
    const first = await agentDownload(target);
    const second = await target.onDownloadRequested(first.sessionId, 'https://example.com/second.bin', 'second.bin');
    expect(second.allow).toBe(true);

    await target.closeSession();
    expect(await target.onDownloadRequested(first.sessionId, FILE_URL, 'again.txt'))
      .toEqual({ allow: false, path: null });

    target.onDownloadFinished(FILE_URL, first.path, true);
    target.onDownloadFinished('https://example.com/second.bin', second.path, false);
    await vi.waitFor(() => expect(target.listDownloads(first.sessionId)[0]?.state).toBe('completed'));
    expect(target.listDownloads(first.sessionId).map(item => [item.url, item.state, item.sha256, item.error])).toEqual([
      [FILE_URL, 'completed', HELLO_SHA, null],
      ['https://example.com/second.bin', 'failed', null, 'native download reported failure'],
    ]);
    expect(target.listTaskDownloads('chat-1')).toHaveLength(2);
  });

  it('reservations hold the task budget until the native result or hash settles; completed bytes stay counted', async () => {
    held.enabled = true;
    const target = service(await tempRoot(), []);
    const opened = await target.openSession({ url: 'https://1.1.1.1/', fromAgent: true, chatSessionId: 'chat-b' });
    const request = (name: string) => target.onDownloadRequested(opened.id, `https://example.com/${name}`, name);
    const granted: { allow: boolean; path: string | null }[] = [];
    for (const name of ['a', 'b', 'c', 'd']) granted.push(await request(name));
    expect(granted.every(item => item.allow)).toBe(true);
    expect(await request('e')).toEqual({ allow: false, path: null });

    target.onDownloadFinished('https://example.com/a', granted[0]!.path, false);
    const replacement = await request('e');
    expect(replacement.allow).toBe(true);

    target.onDownloadFinished('https://example.com/b', granted[1]!.path, true);
    expect(await request('f')).toEqual({ allow: false, path: null });
    const [call] = held.calls;
    call!.resolve({ ok: true, sha256: HELLO_SHA, size: 5 });
    await call!.promise;
    await flush();
    expect(target.listDownloads(opened.id).find(item => item.url === 'https://example.com/b')?.state).toBe('completed');
    expect(await request('f')).toEqual({ allow: false, path: null });

    target.onDownloadFinished('https://example.com/c', granted[2]!.path, false);
    expect((await request('g')).allow).toBe(true);
  });
});
