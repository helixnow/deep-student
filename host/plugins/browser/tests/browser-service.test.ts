import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import browserPlugin from '../index.ts';
import { BrowserFailure } from '../src/error.ts';
import { buildCanonicalVideoTimestampUrl } from '../src/browser-service.ts';
import { BrowserDatabase } from '../src/database.ts';
import { getActive, listHistory } from '../repository/index.ts';
import type { ExtendedSurfaceEventCallbacks } from '../src/surface-host.ts';
import { f3FeatureFlags, loadF3Flags, settingsStore } from './support/f3-feature-flags.ts';
import { FakeSurface, MemorySettings, WORKBENCH_BROWSER_ENABLED, harness } from './support/browser-runtime.ts';

async function flush(): Promise<void> {
  await new Promise<void>(resolve => { setImmediate(resolve); });
}

const OPEN_URL = 'https://example.com/';

describe('browser runtime service (service.rs state machine)', () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it('opens a gated session, binds trusted input, and closes with events', async () => {
    const { service, surface, events } = harness();
    const state = await service.openSession({ url: OPEN_URL, displayName: 'Example' });

    expect(state.url).toBe(OPEN_URL);
    expect(state.alive).toBe(true);
    expect(state.controlMode).toBe('user');
    expect(state.label).toBe('browser-content');
    expect(surface.present).toBe(true);
    expect(surface.created?.title).toBe('Example');
    expect(surface.created).toMatchObject({ browserSessionId: state.id });
    expect(surface.created?.initializationScript).toContain(state.id);
    const nonce = /var nonce = "([0-9a-f]{32})"/.exec(surface.created?.initializationScript ?? '')?.[1];
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(events.map(entry => entry.event)).toContain('browser:navigated');

    service.contentUserInput(state.id, nonce!, 'pointerdown');
    expect(events.map(entry => entry.event)).toContain('browser:content-user-input');

    await service.closeSession();
    expect(surface.present).toBe(false);
    expect(service.getState(null)).toBeNull();
    expect(events.map(entry => entry.event)).toContain('browser:closed');
  });

  it('revokes a one-time grant only on the first matching page completion', async () => {
    const { service, surface } = harness();
    const origin = 'http://localhost:5173';
    const revokeLocalAccess = vi.fn(async () => true);
    Object.assign(surface, { revokeLocalAccess });
    expect(await service.grantLocalAccess(origin, 'once')).toMatchObject({ ok: true });
    await service.openSession({ url: origin + '/start' });

    surface.callbacks!.pageFinished('invalid');
    surface.callbacks!.pageFinished('http://localhost:5174/other');
    expect(revokeLocalAccess).not.toHaveBeenCalled();
    surface.callbacks!.pageFinished(origin + '/final');
    surface.callbacks!.pageFinished(origin + '/next');
    expect(revokeLocalAccess.mock.calls).toEqual([[origin]]);
  });

  it('preserves a fast first load without publishing a session before creation succeeds', async () => {
    const { service, surface } = harness();
    surface.createContentWindow = async options => {
      surface.present = true;
      surface.callbacks?.pageFinished('about:blank');
      surface.callbacks?.pageFinished(options.url);
      expect(service.getState(null)).toBeNull();
    };
    const opened = await service.openSession({ url: OPEN_URL });
    expect(opened).toMatchObject({ url: OPEN_URL, loading: false, historyLen: 1 });
  });

  it('does not persist a session or history when the browser surface is unavailable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'browser-no-surface-'));
    cleanup.push(root);
    const storage = createStorageService({ baseDir: root, dataLocalDir: root });
    const db = new BrowserDatabase(storage);
    const { service, events } = harness({ db, withoutSurface: true });
    try {
      await expect(service.openSession({ url: OPEN_URL })).rejects.toThrow('window browser-content is unavailable');
      expect(service.getState(null)).toBeNull();
      expect([getActive(db)?.id, listHistory(db, null, null).length]).toEqual([undefined, 0]);
      expect(events).toHaveLength(0);
    } finally {
      storage.dispose();
    }
  });

  it.each(['createContentWindow', 'waitForReady', 'listTabs'] as const)(
    'rolls back a failed %s before retrying a new session',
    async stage => {
      const root = await mkdtemp(join(tmpdir(), 'browser-open-'));
      cleanup.push(root);
      const storage = createStorageService({ baseDir: root, dataLocalDir: root });
      const db = new BrowserDatabase(storage);
      const { service, surface, events } = harness({ db, shellResolver: true });
      surface.resolveAnswer = [{ version: 4, octets: [93, 184, 216, 34] }];
      const destroy = vi.spyOn(surface, 'destroyContentWindow');
      const host = Object.assign(surface, {
        waitForReady: async () => {},
        listTabs: async () => [{ tabId: 'first', url: OPEN_URL, title: 'Example', active: true }],
      });
      vi.spyOn(host, stage).mockRejectedValueOnce(new Error('startup failed'));
      try {
        await expect(service.openSession({ url: OPEN_URL, fromAgent: true, chatSessionId: 'chat' }))
          .rejects.toThrow('startup failed');
        expect({
          destroyCalls: destroy.mock.calls.length,
          window: surface.hasContentWindow(),
          subscribed: surface.callbacks !== null,
          agentGuard: surface.policies.at(-1)?.agentPrivateNetworkGuard,
          active: service.getState(null)?.id,
          persisted: getActive(db)?.id,
          history: listHistory(db, null, null).length,
          events: events.map(entry => entry.event),
        }).toEqual({
          destroyCalls: 1, window: false, subscribed: false, agentGuard: false,
          active: undefined, persisted: undefined, history: 0, events: [],
        });

        const opened = await service.openSession({ url: OPEN_URL });
        expect(opened.activeTabId).toBe('first');
        expect(getActive(db)?.id).toBe(opened.id);
        expect(listHistory(db, null, null)).toHaveLength(1);
        expect(events.map(entry => entry.event)).toEqual(['browser:navigated']);
      } finally {
        await service.closeSession();
        storage.dispose();
      }
    },
  );

  it('keeps the first page private until its active tab is known', async () => {
    const { service, surface, events } = harness();
    Object.assign(surface, {
      listTabs: async () => {
        surface.callbacks?.pageFinished(OPEN_URL);
        expect(service.getState(null)).toBeNull();
        expect(events).toHaveLength(0);
        return [{ tabId: 'first', url: OPEN_URL, title: 'Example', active: true }];
      },
    });

    const opened = await service.openSession({ url: OPEN_URL });
    expect(opened).toMatchObject({ activeTabId: 'first', loading: false });
    expect(events.map(entry => entry.event)).toEqual(['browser:navigated']);
  });

  it('preserves the startup error and permits a retry when surface cleanup also fails', async () => {
    const { service, surface } = harness();
    Object.assign(surface, { waitForReady: vi.fn(async () => {}).mockRejectedValueOnce(new Error('not ready')) });
    vi.spyOn(surface, 'subscribe').mockImplementationOnce(() => () => { throw new Error('detach failed'); });
    const destroy = vi.spyOn(surface, 'destroyContentWindow').mockRejectedValueOnce(new Error('destroy failed'));

    await expect(service.openSession({ url: OPEN_URL })).rejects.toThrow('not ready');
    expect(destroy).toHaveBeenCalledTimes(1);
    const opened = await service.openSession({ url: OPEN_URL });
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(opened.alive).toBe(true);
  });

  it('does not mistake a startup blank page for completion of the requested page', async () => {
    const { service, surface } = harness();
    surface.createContentWindow = async () => {
      surface.present = true;
      surface.callbacks?.pageFinished('about:blank');
    };
    const opened = await service.openSession({ url: OPEN_URL });
    expect(opened).toMatchObject({ url: OPEN_URL, loading: true });
  });

  it('rejects closed settings gates without creating a window', async () => {
    const { service, surface, settings } = harness();
    settings.save(WORKBENCH_BROWSER_ENABLED, 'false');
    await expect(service.openSession({ url: OPEN_URL }))
      .rejects.toThrow(/desktop\.workbenchBrowserEnabled/);
    expect(surface.present).toBe(false);
  });

  it('navigates, goes back and forward, and keeps history shape', async () => {
    const { service, surface } = harness();
    const opened = await service.openSession({ url: OPEN_URL });
    const next = await service.navigate(opened.id, 'https://example.com/next', false, false);
    expect(next.url).toBe('https://example.com/next');
    expect(next.historyLen).toBe(2);
    expect(next.canGoBack).toBe(true);
    // Native page load completes and clears the pending navigation.
    await surface.callbacks?.pageFinished('https://example.com/next');
    await flush();

    const back = await service.back(opened.id);
    expect(back.url).toBe(OPEN_URL);
    expect(back.canGoForward).toBe(true);
    expect(surface.navigations).toEqual(['https://example.com/next', 'back']);
    await surface.callbacks?.pageFinished(OPEN_URL);
    await flush();

    const forward = await service.forward(opened.id);
    expect(forward.url).toBe('https://example.com/next');
    expect(surface.navigations.at(-1)).toBe('forward');
  });

  it('isolates a foreground popup opened by the page while keeping background popups inactive', async () => {
    const { service, surface } = harness();
    const first = { tabId: 'first', url: OPEN_URL, title: 'First', active: true };
    Object.assign(surface, { listTabs: async () => [first], switchTab: async () => first });
    const { id } = await service.openSession({ url: first.url });
    const callbacks = surface.callbacks as ExtendedSurfaceEventCallbacks;
    const popup = { tabId: 'popup', url: 'https://popup.example/', title: 'Popup' };
    callbacks.tabOpened?.({ ...popup, active: false });
    expect(service.getState(id)?.activeTabId).toBe(first.tabId);
    callbacks.tabOpened?.({ ...popup, active: true });
    await callbacks.pageFinished(popup.url);
    expect(service.getState(id)).toMatchObject({ activeTabId: popup.tabId, url: popup.url, canGoBack: false });
    await service.switchTab(id, first.tabId);
    expect(service.getHistory(id).map((row) => row.url)).toEqual([first.url]);
  });

  it('keeps back/forward, title changes and persisted history local to the active tab', async () => {
    const root = await mkdtemp(join(tmpdir(), 'browser-tab-history-'));
    cleanup.push(root);
    const storage = createStorageService({ baseDir: root, dataLocalDir: root });
    const db = new BrowserDatabase(storage);
    const { service, surface } = harness({ db });
    const first = { tabId: 'first', url: OPEN_URL, title: 'First', active: true };
    const second = { tabId: 'second', url: 'https://other.example/', title: 'Second', active: true };
    Object.assign(surface, {
      listTabs: async () => [first],
      newTab: async () => second,
      switchTab: async (id: string) => id === first.tabId ? first : second,
      closeTab: async () => ({ closed: true, remainingCount: 1, activeTab: first }),
    });
    try {
      const { id } = await service.openSession({ url: first.url });
      await surface.callbacks?.pageFinished(first.url);
      await service.navigate(id, OPEN_URL + 'next', false, false);
      await surface.callbacks?.pageFinished(OPEN_URL + 'next');
      await service.back(id);
      await surface.callbacks?.pageFinished(first.url);
      const firstIds = listHistory(db, id, null).map((row) => row.id);
      await service.newTab(id, second.url);
      await surface.callbacks?.pageFinished(second.url);
      expect(service.getState(id)).toMatchObject({ canGoBack: false, canGoForward: false });
      await service.navigate(id, second.url + 'chapter', false, false);
      second.url += 'chapter';
      await surface.callbacks?.pageFinished(second.url);
      expect(service.getHistory(id).map((entry) => entry.url)).toEqual(['https://other.example/', second.url]);
      await service.switchTab(id, first.tabId);
      expect(service.getState(id)).toMatchObject({ canGoBack: false, canGoForward: true, historyIndex: 0 });
      expect(listHistory(db, id, null).map((row) => row.id)).toEqual(firstIds);
      expect(getActive(db)).toMatchObject({ currentUrl: first.url, historyIndex: 0 });
      await service.switchTab(id, second.tabId);
      expect(service.getState(id)).toMatchObject({ canGoBack: true, canGoForward: false, historyIndex: 1 });
      expect(listHistory(db, id, null).map((row) => row.url)).toEqual(['https://other.example/', second.url]);
      await service.closeTab(id, second.tabId);
      expect(service.getHistory(id).map((entry) => entry.url)).toEqual([first.url, OPEN_URL + 'next']);
      expect((await service.forward(id)).url).toBe(OPEN_URL + 'next');
      expect(listHistory(db, null, null)).toHaveLength(4);
    } finally {
      await service.closeSession();
      storage.dispose();
    }
  });

  it('blocks agent navigation to internal addresses before touching the surface', async () => {
    const { service, surface } = harness();
    await expect(service.openSession({ url: 'https://10.0.0.1/', fromAgent: true }))
      .rejects.toThrow(/navigation_blocked/);
    expect(surface.present).toBe(false);

    const opened = await service.openSession({ url: OPEN_URL });
    await expect(service.navigate(opened.id, 'https://127.0.0.1/', false, true))
      .rejects.toThrow(/navigation_blocked/);
    expect(surface.navigations).toEqual([]);
  });

  it('tells the shell whether the agent guard is on and which http policy applies, on every change', async () => {
    const { service, surface, settings } = harness();
    // 初始为关闭，与外壳默认（以及 Host 退出后外壳的复位）一致，不必推送。
    expect(surface.policies).toEqual([]);
    const opened = await service.openSession({ url: 'https://1.1.1.1/', fromAgent: true });
    expect(surface.policies.at(-1)).toEqual({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });
    settings.save('desktop.workbenchBrowserNetworkMode', 'full');
    await service.navigate(opened.id, 'https://1.0.0.1/', false, true);
    expect(surface.policies.at(-1)).toEqual({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: true });
    service.takeOver();
    expect(surface.policies.at(-1)).toEqual({ agentPrivateNetworkGuard: false, agentAllowInsecureHttp: true });
    const pushes = surface.policies.length;
    service.takeOver();
    expect(surface.policies).toHaveLength(pushes);
  });

  it('agent preflight resolves domain targets through the shell resolver (Rust check_agent_dns_target)', async () => {
    const { service, surface } = harness({ shellResolver: true });
    surface.resolveAnswer = [{ version: 4, octets: [93, 184, 216, 34] }];
    const opened = await service.openSession({ url: 'https://example.com/', fromAgent: true });
    expect(opened.url).toBe('https://example.com/');
    expect(surface.resolutions).toEqual(['example.com:443']);

    surface.resolveAnswer = [{ version: 4, octets: [10, 0, 0, 7] }];
    await expect(service.navigate(opened.id, 'https://intranet.example:8443/', false, true))
      .rejects.toThrow('navigation_blocked: DNS resolved to private/internal address 10.0.0.7');
    surface.resolveAnswer = 'DNS resolution timed out';
    await expect(service.navigate(opened.id, 'https://slow.example/', false, true))
      .rejects.toThrow('navigation_blocked: DNS resolution timed out');
    expect(surface.resolutions).toEqual(['example.com:443', 'intranet.example:8443', 'slow.example:443']);
    expect(surface.navigations).toEqual([]);
  });

  it('switches control modes and records a takeover notice', async () => {
    const { service, events } = harness();
    const opened = await service.openSession({ url: OPEN_URL });

    const agent = service.setAgentControl();
    expect(agent.controlMode).toBe('agent');
    expect(events.map(entry => entry.event)).toContain('browser:control-mode-changed');

    const user = service.takeOver();
    expect(user.controlMode).toBe('user');
    expect(service.consumeTakeoverNotice(opened.id)).toBe(true);
    expect(service.consumeTakeoverNotice(opened.id)).toBe(false);
  });

  it('applies surface bounds in physical pixels and ignores stale sequences', async () => {
    const { service, surface } = harness();
    const opened = await service.openSession({ url: OPEN_URL });

    const mode = await service.setSurfaceBounds(
      opened.id, 100, 50, 500, 250, 1_000, 500, [], [], 2,
    );
    expect(mode).toBe('embedded');
    expect(surface.bounds).toEqual([{ x: 200, y: 100, width: 1_000, height: 500 }]);

    expect(await service.setSurfaceBounds(
      opened.id, 0, 0, 100, 100, 1_000, 500, [], [], 1,
    )).toBe('embedded');
    expect(surface.bounds).toHaveLength(1);
  });

  it('does not rescale a remote viewport to the previous physical size', async () => {
    const { service, surface } = harness();
    surface.hostMode = () => 'remote';
    const opened = await service.openSession({ url: OPEN_URL });
    await service.setSurfaceBounds(opened.id, 0, 0, 918, 517, 918, 517, [], [], 1);
    const mode = await service.setSurfaceBounds(opened.id, 0, 0, 458, 489, 458, 489, [], [], 2);
    expect(mode).toBe('remote');
    expect(surface.bounds.at(-1)).toEqual({ x: 0, y: 0, width: 458, height: 489 });
    await service.setSurfaceBounds(opened.id, 0, 0, 918, 517, 918, 517, [], [], 1);
    expect(surface.bounds).toHaveLength(2);
  });

  it('delegates bridge actions and exposes snapshots', async () => {
    const { service } = harness();
    const opened = await service.openSession({ url: OPEN_URL });

    expect(await service.snapshot(opened.id, 4_000)).toEqual({
      sessionId: opened.id,
      url: OPEN_URL,
      title: '',
      snapshot: 'snapshot text',
    });
    expect(await service.click(opened.id, 'e1')).toEqual({ ok: true, ref: 'e1' });
    expect(await service.type(opened.id, 'e1', 'hello', false))
      .toEqual({ ok: true, ref: 'e1', text: 'hello' });
    expect(await service.scroll(opened.id, 'down', 3, null))
      .toEqual({ ok: true, direction: 'down', amount: 3, ref: null });
  });

  it('uses the observed document title before a title event, without mixing different pages', async () => {
    const { service, surface } = harness();
    const opened = await service.openSession({ url: OPEN_URL });
    surface.snapshot = async () => ({ tree: 'link', url: OPEN_URL, title: 'Example Domain' });
    expect((await service.snapshot(opened.id, null)).title).toBe('Example Domain');
    surface.snapshot = async () => ({ tree: 'link', url: 'https://elsewhere.test/', title: 'Different page' });
    expect((await service.snapshot(opened.id, null)).title).toBe('');
  });

  it('rolls back a blocked page-initiated navigation and emits blocked', async () => {
    const { service, surface, events } = harness();
    const opened = await service.openSession({ url: OPEN_URL });
    await surface.callbacks?.pageFinished(OPEN_URL);
    await flush();

    await service.navigate(opened.id, 'https://example.com/redirect', false, false);
    expect(service.getState(opened.id)?.url).toBe('https://example.com/redirect');
    await surface.callbacks?.navigationBlocked('https://evil.test/', 'host not allowed');
    await flush();

    const state = service.getState(opened.id);
    expect(state?.url).toBe(OPEN_URL);
    expect(state?.canGoBack).toBe(false);
    expect(events.map(entry => entry.event)).toContain('browser:navigation-blocked');
  });

  it('keeps a native staged filename in the task locator and the raw path in the receipt', async () => {
    const root = await mkdtemp(join(tmpdir(), 'browser-dl-locator-'));
    cleanup.push(root);
    const { service } = harness({ artifactRoot: async () => root });
    const { id } = await service.openSession({ url: 'https://1.1.1.1/', fromAgent: true, chatSessionId: 'task' });
    const name = 'a1b2c3d4-paper.pdf';
    const savePath = join(root, 'browser-downloads', name);
    const relativePath = `browser-downloads/${name}`;
    const result = await service.onDownloadRequested(id, OPEN_URL, 'paper.pdf', savePath);
    expect(result).toEqual({ allow: true, path: savePath });
    expect(service.listTaskDownloads('task')).toMatchObject([{
      filename: name, relativePath, locator: `runtime://artifacts/${relativePath}`,
      objectHandle: { locator: { rootId: 'artifacts', relativePath } },
    }]);
  });

  it('never flattens nested or neighboring paths into a staged filename', async () => {
    const root = await mkdtemp(join(tmpdir(), 'browser-dl-names-'));
    cleanup.push(root);
    const { service } = harness({ artifactRoot: async () => root });
    const { id } = await service.openSession({ url: 'https://1.1.1.1/', fromAgent: true, chatSessionId: 'task' });
    for (const suffix of ['-other/paper.pdf', '/nested/paper.pdf', '/nested/../paper.pdf', '/nested\\paper.pdf']) {
      const savePath = `${root}/browser-downloads${suffix}`;
      const result = await service.onDownloadRequested(id, OPEN_URL, 'paper.pdf', savePath);
      expect(result).toEqual({ allow: true, path: savePath });
      const row = service.listDownloads(id).at(-1)!;
      expect(row.relativePath).toBe(`browser-downloads/${row.id.slice(3, 11)}-paper.pdf`);
    }
  });

  it('tracks download ownership, hashes completed files, and lists by session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'browser-download-'));
    cleanup.push(root);
    const { service } = harness({ artifactRoot: async () => root });
    const opened = await service.openSession({
      url: 'https://1.1.1.1/', fromAgent: true, chatSessionId: 'chat-1',
    });

    const requested = await service.onDownloadRequested(
      opened.id, 'https://example.com/file.txt', '../escape name.txt',
    );
    expect(requested.allow).toBe(true);
    expect(requested.path).not.toBeNull();
    expect(requested.path).toContain('browser-downloads/');
    expect(requested.path).not.toContain('..');
    expect(requested.path).toContain('_escape name.txt');
    expect(existsSync(join(root, 'browser-downloads'))).toBe(true);
    await writeFile(requested.path!, 'hello');
    const expectedSha = createHash('sha256').update('hello').digest('hex');

    service.onDownloadFinished('https://example.com/file.txt', requested.path, true);
    // service.rs:1499 hashes on a worker thread; the observation is Processing until it finishes.
    expect(service.listDownloads(opened.id)[0]?.state).toBe('processing');
    await vi.waitFor(() => expect(service.listDownloads(opened.id)[0]?.state).toBe('completed'));
    const downloads = service.listDownloads(opened.id);
    expect(downloads).toHaveLength(1);
    expect(downloads[0]).toMatchObject({
      state: 'completed', sha256: expectedSha, sizeBytes: 5, chatSessionId: 'chat-1',
    });
    const handle = downloads[0]!.objectHandle as {
      handleId: string; kind: string; sha256: string | undefined; sizeBytes: number | undefined;
      locator: { rootId: string; relativePath: string };
      capabilities: Record<string, boolean>;
      provenance: { source: string; tool?: string; sourceUri?: string; derivedFrom: unknown[] };
    };
    expect(handle.handleId).toMatch(/^browser_download:bd_/);
    expect(handle.kind).toBe('file');
    expect(handle.sha256).toBe(expectedSha);
    expect(handle.sizeBytes).toBe(5);
    expect(handle.locator).toEqual({
      rootId: 'artifacts', relativePath: downloads[0]!.relativePath,
    });
    expect(handle.capabilities).toMatchObject({
      readable: true, materializable: true, writable: false,
      shareable: false, sendable: false, deletable: true,
    });
    expect(handle.provenance).toMatchObject({
      source: 'browser_download', tool: 'browser_downloads', sourceUri: 'https://example.com/file.txt',
    });
    expect(handle.provenance.derivedFrom).toHaveLength(1);
    expect(service.listTaskDownloads('chat-1')).toHaveLength(1);
    expect(service.listTaskDownloads('other')).toHaveLength(0);
  });

  it('rejects agent downloads when no artifact root provider is published', async () => {
    const { service } = harness();
    const opened = await service.openSession({
      url: 'https://1.1.1.1/', fromAgent: true, chatSessionId: 'chat-2',
    });
    expect(await service.onDownloadRequested(opened.id, 'https://example.com/a.bin', 'a.bin'))
      .toEqual({ allow: false, path: null });
    expect(service.listDownloads(opened.id)).toHaveLength(0);
  });

  it('reports surface host mode and rejects stale sessions', async () => {
    const { service, surface } = harness();
    const opened = await service.openSession({ url: OPEN_URL });
    expect(service.surfaceHostMode()).toBe('embedded');
    await expect(service.focus('bs_missing')).rejects.toBeInstanceOf(BrowserFailure);
    await service.focus(opened.id);
    expect(surface.focusCount).toBe(0); // embedded focus is a no-op
    await service.releaseSurfaceFocus(opened.id);
    await flush();
    expect(surface.releaseCount).toBe(1);
  });

  describe('window.rs errors map to BrowserError::Validation (service.rs:545-565, 686-795, 813-945)', () => {
    const boom = (): Promise<never> => Promise.reject(new Error('boom'));

    it('back/forward/reload wrap surface failures with the Rust context prefix', async () => {
      const { service, surface } = harness();
      const opened = await service.openSession({ url: OPEN_URL });
      await service.navigate(opened.id, 'https://example.com/next', false, false);
      await surface.callbacks?.pageFinished('https://example.com/next');
      await flush();
      surface.goBack = boom;
      await expect(service.back(opened.id)).rejects.toMatchObject({ error: { kind: 'Validation', message: 'navigate failed: boom' } });
      surface.reload = boom;
      await expect(service.reload(opened.id)).rejects.toMatchObject({ error: { kind: 'Validation', message: 'reload failed: boom' } });
    });

    it('release_surface_focus propagates the window error instead of dropping it', async () => {
      const { service, surface } = harness();
      const opened = await service.openSession({ url: OPEN_URL });
      surface.releaseContentFocus = boom;
      await expect(service.releaseSurfaceFocus(opened.id)).rejects.toMatchObject({ error: { kind: 'Validation', message: 'boom' } });
    });

    it('close_session still emits browser:closed when destroying the window fails, then returns the error', async () => {
      const { service, surface, events } = harness();
      await service.openSession({ url: OPEN_URL });
      surface.destroyContentWindow = boom;
      await expect(service.closeSession()).rejects.toMatchObject({ error: { kind: 'Validation', message: 'boom' } });
      expect(events.map(entry => entry.event)).toContain('browser:closed');
    });

    it('open_session ignores a failed stale-window destroy like `let _ = destroy_content_window`', async () => {
      const { service, surface } = harness();
      surface.present = true;
      let attempts = 0;
      surface.destroyContentWindow = async () => { attempts += 1; throw new Error('stale'); };
      const opened = await service.openSession({ url: OPEN_URL });
      expect(attempts).toBe(1);
      expect(opened.url).toBe(OPEN_URL);
    });
  });

  describe('runtime hardening: host facts post-close, value.tree snapshot, about:blank tabs, headless promotion, serialized downloads', () => {
    it('preserves getHostFactsForChatSession across closeSession and returns null for unknown chat sessions', async () => {
      const { service, surface } = harness();
      const opened = await service.openSession({
        url: 'https://1.1.1.1/',
        fromAgent: true,
        chatSessionId: 'chat-facts-1',
      });
      await service.click(opened.id, 'e1');
      await service.closeSession();
      expect(surface.present).toBe(false);

      const postClose = service.getHostFactsForChatSession('chat-facts-1');
      expect(postClose).not.toBeNull();
      expect(postClose?.sessionId).toBe(opened.id);
      expect(postClose?.visitedOrigins).toEqual(['https://1.1.1.1']);
      expect(postClose?.actionCount).toBe(1);
      expect(service.getHostFacts('chat-facts-1')).toEqual(postClose);
      expect(service.getHostFactsForChatSession('chat-unknown')).toBeNull();
    });

    it('reads value.tree in snapshot() when present', async () => {
      const { service, surface } = harness();
      const opened = await service.openSession({ url: OPEN_URL });
      surface.snapshot = async () => ({ tree: 'button "Save" [ref=e1]', epoch: 3 });
      const snap = await service.snapshot(opened.id, 4_000);
      expect(snap.snapshot).toBe('button "Save" [ref=e1]');
      expect(snap.epoch).toBe(3);
    });

    it('allows about:blank in newTab, mirrors navigate control transitions, and closes session when last tab closes', async () => {
      const { service, surface } = harness();
      let promoted = 0;
      let tabs = [{ tabId: 't1', url: 'https://1.1.1.1/', title: 'One', active: true }];
      Object.assign(surface, {
        promoteToInteractive: async () => { promoted += 1; },
        newTab: async (url: string) => {
          const tab = { tabId: 't2', url, title: '', active: true };
          tabs = [...tabs.map(t => ({ ...t, active: false })), tab];
          return tab;
        },
        switchTab: async (tabId: string) => {
          tabs = tabs.map(t => ({ ...t, active: t.tabId === tabId }));
          return tabs.find(t => t.tabId === tabId)!;
        },
        closeTab: async (tabId: string) => {
          tabs = tabs.filter(t => t.tabId !== tabId);
          const next = tabs[0] ?? null;
          return {
            closed: true,
            tabId,
            activeTabId: next?.tabId ?? null,
            remainingCount: tabs.length,
            activeTab: next,
          };
        },
      });

      const opened = await service.openSession({
        url: 'https://1.1.1.1/',
        fromAgent: true,
        headless: true,
      });
      expect(service.surfaceHostMode()).toBe('headless');

      // setSurfaceVisibility(visible=true) promotes headless -> interactive
      const modeAfterVisible = await service.setSurfaceVisibility(opened.id, true, false);
      expect(promoted).toBe(1);
      expect(modeAfterVisible).toBe('embedded');

      // User opening about:blank tab takes over from agent and updates session URL/title
      const blank = await service.newTab(opened.id, 'about:blank', false);
      expect(blank.url).toBe('about:blank');
      expect(service.getState(opened.id)?.controlMode).toBe('user');
      expect(service.getState(opened.id)?.url).toBe('about:blank');

      // switchTab updates title even when empty
      await service.switchTab(opened.id, 't1');
      expect(service.getState(opened.id)?.title).toBe('One');
      await service.switchTab(opened.id, 't2');
      expect(service.getState(opened.id)?.title).toBe('');

      // Closing t2 syncs activeTab (t1); closing last tab t1 closes the session
      await service.closeTab(opened.id, 't2');
      expect(service.getState(opened.id)?.url).toBe('https://1.1.1.1/');
      await service.closeTab(opened.id, 't1');
      expect(service.getActiveState()).toBeNull();
    });

    it('serializes fast Electron downloadStarted -> downloadFinished callbacks and pushes download policy', async () => {
      const root = await mkdtemp(join(tmpdir(), 'browser-dl-serial-'));
      cleanup.push(root);
      let resolveRoot!: (value: string) => void;
      const rootReady = new Promise<string>(resolve => { resolveRoot = resolve; });
      const policies: Array<{ agentOwned: boolean; artifactDir: string | null }> = [];
      const { service, surface } = harness({
        artifactRoot: async () => policies.length ? rootReady : root,
      });
      Object.assign(surface, {
        setDownloadPolicy: async (policy: { agentOwned: boolean; artifactDir: string | null }) => {
          policies.push(policy);
        },
      });
      const opened = await service.openSession({
        url: 'https://1.1.1.1/',
        fromAgent: true,
        chatSessionId: 'chat-dl-serial',
      });
      const stagedPath = join(root, 'browser-downloads', 'fast.txt');
      // Emit downloadStarted and immediate downloadFinished while artifactRoot is still pending
      surface.callbacks?.downloadStarted?.('https://example.com/fast.txt', 'fast.txt', stagedPath);
      surface.callbacks?.downloadFinished?.('https://example.com/fast.txt', stagedPath, true);

      // The native file exists before the delayed registration resumes.
      await writeFile(stagedPath, 'fast-bytes');
      resolveRoot(root);
      await vi.waitFor(() => {
        const items = service.listDownloads(opened.id);
        expect(items).toHaveLength(1);
        expect(items[0]?.state).toBe('completed');
      });
      expect(policies.some(p => p.agentOwned && p.artifactDir?.endsWith('/browser-downloads'))).toBe(true);
    });
  });

  describe('tab-scoped co-vision shareTab, explicit resumeAgentControl handback, and trusted caller enforcement', () => {
    it('binds shareTab to the live tab with sanitized origin and bounded title, rejects private targets, and revokes cleanly', async () => {
      const { service, surface, settings } = harness({ shellResolver: true });
      settings.save('desktop.workbenchBrowserAgentControl', 'true');
      const flags = loadF3Flags(settings, false);
      flags.enableFeature('tools.browser_agent');
      f3FeatureFlags.save(flags, settingsStore(settings));
      surface.resolveAnswer = [{ version: 4, octets: [93, 184, 216, 34] }];

      let tabs = [
        {
          tabId: 'tab-live-1',
          url: 'https://user:pass@course.example.edu:8443/week1?token=secret#section-2',
          title: `Week 1 ${'Lecture '.repeat(30)}`,
          active: true,
        },
        {
          tabId: 'tab-other-2',
          url: 'https://mail.example.com/inbox',
          title: 'Private Mail',
          active: false,
        },
      ];
      Object.assign(surface, {
        listTabs: async () => tabs.map(t => ({ ...t })),
      });

      const opened = await service.openSession({ url: 'https://course.example.edu:8443/week1' });
      const shared = await service.shareTab({
        sessionId: opened.id,
        chatSessionId: 'chat-covision-1',
      });

      expect(shared.sharedTab).toMatchObject({
        kind: 'user_tab',
        chatSessionId: 'chat-covision-1',
        browserSessionId: opened.id,
        tabId: 'tab-live-1',
        origin: 'https://course.example.edu:8443',
      });
      expect(shared.sharedTab?.origin).not.toContain('secret');
      expect(shared.sharedTab?.origin).not.toContain('user:pass');
      expect((shared.sharedTab?.title.length ?? 0) <= 160).toBe(true);

      // Rejects sharing a tab whose DNS resolves to a private IP
      surface.resolveAnswer = [{ version: 4, octets: [192, 168, 1, 15] }];
      tabs = [{ tabId: 'tab-live-1', url: 'https://intranet.course.local/grades', title: 'Grades', active: true }];
      await expect(service.shareTab({
        sessionId: opened.id,
        chatSessionId: 'chat-covision-1',
      })).rejects.toThrow(/navigation_blocked/);

      // Revoke clears sharedTab
      const revoked = await service.shareTab({
        sessionId: opened.id,
        chatSessionId: 'chat-covision-1',
        revoke: true,
      });
      expect(revoked.sharedTab).toBeNull();
    });

    it('revalidates SSO redirect origin, owner, and private-IP policy on resumeAgentControl, and enforces single-flight handoffId', async () => {
      const { service, surface, settings } = harness({ shellResolver: true });
      settings.save('desktop.workbenchBrowserAgentControl', 'true');
      const flags = loadF3Flags(settings, false);
      flags.enableFeature('tools.browser_agent');
      f3FeatureFlags.save(flags, settingsStore(settings));
      surface.resolveAnswer = [{ version: 4, octets: [93, 184, 216, 34] }];

      let currentTab = {
        tabId: 'tab-sso-1',
        url: 'https://sso.example.edu/login',
        title: 'Campus Login',
        active: true,
      };
      Object.assign(surface, {
        listTabs: async () => [{ ...currentTab }],
        snapshot: async () => ({ tree: 'heading "Course Dashboard"\nlink "Assignment 1" [ref=e1]', epoch: 11 }),
      });

      const opened = await service.openSession({
        url: 'https://sso.example.edu/login',
        fromAgent: true,
        chatSessionId: 'chat-sso-1',
      });

      // Trigger password_blocked takeover and bind paused chat turn metadata
      service.takeOverWithReason('password_blocked');
      const bound = service.bindPendingHandoffContext({
        chatSessionId: 'chat-sso-1',
        messageId: 'msg-assist-1',
        variantId: 'var-1',
        blockId: 'blk-tool-1',
        toolCallId: 'call-pwd-1',
      });
      expect(bound?.handoffId).toMatch(/:handoff:\d+$/);
      expect(service.getState(opened.id)?.userTakeover).toBe(true);

      // Wrong chat owner cannot resume
      await expect(service.resumeAgentControl({
        sessionId: opened.id,
        handoffId: bound!.handoffId,
        chatSessionId: 'chat-wrong-owner',
      })).rejects.toThrow(/handoff_unauthorized/);

      // If learner navigated to a private intranet IP during takeover, resumeAgentControl rejects and stays in takeover
      currentTab = {
        tabId: 'tab-sso-1',
        url: 'https://intranet.example.edu/admin',
        title: 'Internal Admin',
        active: true,
      };
      surface.resolveAnswer = [{ version: 4, octets: [10, 10, 0, 5] }];
      await expect(service.resumeAgentControl({
        sessionId: opened.id,
        handoffId: bound!.handoffId,
        chatSessionId: 'chat-sso-1',
      })).rejects.toThrow(/navigation_blocked/);
      expect(service.getState(opened.id)?.userTakeover).toBe(true);
      expect(service.getState(opened.id)?.controlMode).toBe('user');

      // Learner finishes SSO login onto public course portal -> resume succeeds once with fresh wrapped snapshot
      currentTab = {
        tabId: 'tab-sso-1',
        url: 'https://portal.example.edu/courses/101?sid=topsecret',
        title: 'CS 101 Dashboard',
        active: true,
      };
      surface.resolveAnswer = [{ version: 4, octets: [93, 184, 216, 34] }];
      const resumed = await service.resumeAgentControl({
        sessionId: opened.id,
        handoffId: bound!.handoffId,
        chatSessionId: 'chat-sso-1',
      });

      expect(resumed.cancelled).toBe(false);
      expect(resumed.handoffId).toBe(bound!.handoffId);
      expect(resumed.chatSessionId).toBe('chat-sso-1');
      expect(resumed.messageId).toBe('msg-assist-1');
      expect(resumed.blockId).toBe('blk-tool-1');
      expect(resumed.state.controlMode).toBe('agent');
      expect(resumed.state.userTakeover).toBe(false);
      expect(resumed.state.pendingHandoff).toBeNull();
      expect(resumed.state.sharedTab?.origin).toBe('https://portal.example.edu');
      expect(resumed.snapshot).toContain('<untrusted_web_content');
      expect(resumed.snapshot).toContain('Course Dashboard');
      expect(surface.policies.at(-1)?.agentPrivateNetworkGuard).toBe(true);

      // Duplicate resume with the same handoffId is rejected deterministically
      await expect(service.resumeAgentControl({
        sessionId: opened.id,
        handoffId: bound!.handoffId,
        chatSessionId: 'chat-sso-1',
      })).rejects.toThrow(/handoff_not_pending/);

      // Cancel path keeps user control and userTakeover=true while clearing pendingHandoff
      service.takeOverWithReason('password_blocked');
      const secondHandoff = service.getState(opened.id)?.pendingHandoff;
      expect(secondHandoff).not.toBeNull();
      const cancelled = await service.resumeAgentControl({
        sessionId: opened.id,
        handoffId: secondHandoff!.handoffId,
        cancel: true,
      });
      expect(cancelled.cancelled).toBe(true);
      expect(cancelled.state.controlMode).toBe('user');
      expect(cancelled.state.userTakeover).toBe(true);
      expect(cancelled.state.pendingHandoff).toBeNull();
    });

    it('transitions to persistent USER_TAKEOVER on interactive remoteInput in agent mode', async () => {
      const { service, surface } = harness();
      Object.assign(surface, {
        remoteInput: async () => undefined,
      });
      const opened = await service.openSession({
        url: 'https://1.1.1.1/',
        fromAgent: true,
        chatSessionId: 'chat-remote-1',
      });
      expect(service.getState(opened.id)?.controlMode).toBe('agent');

      // Passive mouseMoved does not force takeover
      await service.remoteInput(opened.id, { type: 'mouseMoved', x: 10, y: 20 });
      expect(service.getState(opened.id)?.controlMode).toBe('agent');

      // Interactive click or key input transitions into persistent USER_TAKEOVER
      await service.remoteInput(opened.id, { type: 'mousePressed', x: 10, y: 20, button: 'left' });
      expect(service.getState(opened.id)?.controlMode).toBe('user');
      expect(service.getState(opened.id)?.userTakeover).toBe(true);
      expect(service.getState(opened.id)?.takeoverReason).toBe('trusted_content_input');
    });

    it('rejects browser-content guest WebView callers on browser_share_tab and browser_resume_agent_control with FORBIDDEN', async () => {
      const settings = new MemorySettings();
      settings.save(WORKBENCH_BROWSER_ENABLED, 'true');
      settings.save('desktop.workbenchBrowserAgentControl', 'true');
      const flags = loadF3Flags(settings, false);
      flags.enableFeature('tools.browser_agent');
      f3FeatureFlags.save(flags, settingsStore(settings));
      const surface = new FakeSurface();
      Object.assign(surface, {
        listTabs: async () => [{ tabId: 't1', url: 'https://1.1.1.1/', title: 'One', active: true }],
      });

      const recordError = vi.fn(async (_event: { operation: string }) => {});
      const host = await createTestHost({
        provide: {
          settings: settings as unknown as SettingsStore,
          log: { logger: () => undefined, recordError },
          browserSurface: surface,
          featureFlags: f3FeatureFlags,
          agentTools: { registerToolExecutors: () => undefined },
        },
        app: { version: '0.11.0', debug: false, platform: 'darwin' },
      });
      const storage = createStorageService({ baseDir: host.app.dataDir, dataLocalDir: host.app.dataDir });
      host.ctx.provide('storage', storage);
      try {
        await host.install(browserPlugin);
        const opened = await host.invoke<{ id: string }>('browser_open_session', {
          url: 'https://1.1.1.1/',
        });
        await expect(host.invoke('browser_share_tab', {
          sessionId: opened.id,
          chatSessionId: 'chat-1',
        }, { window: 'main', webview: 'browser-content' })).rejects.toMatch(/^FORBIDDEN:/);

        await expect(host.invoke('browser_resume_agent_control', {
          sessionId: opened.id,
          cancel: true,
        }, { window: 'main', webview: 'browser-content' })).rejects.toMatch(/^FORBIDDEN:/);

        await expect(host.invoke('browser_extract_content', {
          sessionId: opened.id,
          selectionOnly: true,
        }, { window: 'main', webview: 'browser-content' })).rejects.toMatch(/^FORBIDDEN:/);

        // Trusted main WebView succeeds
        const shared = await host.invoke<{ sharedTab: { tabId: string } | null }>('browser_share_tab', {
          sessionId: opened.id,
          chatSessionId: 'chat-1',
        }, { window: 'main', webview: 'main' });
        expect(shared.sharedTab?.tabId).toBe('t1');

        await expect(host.invoke('browser_video_control', {
          sessionId: opened.id,
          action: 'inspect',
        }, { window: 'main', webview: 'browser-content' })).rejects.toMatch(/^FORBIDDEN:/);
        await expect(host.invoke('browser_capture_video_moment', {
          sessionId: opened.id,
        }, { window: 'main', webview: 'browser-content' })).rejects.toMatch(/^FORBIDDEN:/);
        const videoInspect = await host.invoke<{ ok: boolean; hasVideo?: boolean }>('browser_video_control', {
          sessionId: opened.id,
          action: 'inspect',
        }, { window: 'main', webview: 'main' });
        expect(videoInspect.ok).toBe(false);
        expect(recordError.mock.calls.map(([event]) => event.operation)).toEqual([
          'browser_share_tab',
          'browser_resume_agent_control',
          'browser_extract_content',
          'browser_video_control',
          'browser_capture_video_moment',
        ]);
      } finally {
        storage.dispose();
        await host.dispose();
      }
    });

    it('records host facts in user_tab mode (chatSessionId === null), splits succeeded/failed actions, runs composite stability waiter, and bounds session pool', async () => {
      const { service, surface, settings, events } = harness({ shellResolver: true });
      settings.save('desktop.workbenchBrowserAgentControl', 'true');
      const flags = loadF3Flags(settings, false);
      flags.enableFeature('tools.browser_agent');
      f3FeatureFlags.save(flags, settingsStore(settings));
      surface.resolveAnswer = [{ version: 4, octets: [93, 184, 216, 34] }];

      Object.assign(surface, {
        listTabs: async () => [{ tabId: 'tab-u1', url: 'https://course.example.edu/notes?a=1', title: 'Notes', active: true }],
        handleDialog: async (opts: { accept: boolean; promptText?: string }) => ({ handled: true, accept: opts.accept }),
      });

      // User-opened session has session.chatSessionId === null; shareTab binds user_tab to chat-user-tab-1
      const opened = await service.openSession({ url: 'https://course.example.edu/notes?a=1' });
      await service.shareTab({ sessionId: opened.id, chatSessionId: 'chat-user-tab-1' });
      await service.click(opened.id, 'e1');

      // Simulate a failing action: failedActions must increment without incrementing succeededActions
      const origClick = surface.click.bind(surface);
      surface.click = async () => { throw new Error('element detached'); };
      await expect(service.click(opened.id, 'e99')).rejects.toThrow(/element detached/);
      surface.click = origClick;

      const userTabFacts = service.getHostFactsForChatSession('chat-user-tab-1');
      expect(userTabFacts).not.toBeNull();
      expect(userTabFacts?.succeededActions).toBe(1);
      expect(userTabFacts?.failedActions).toBe(1);
      expect(userTabFacts?.actionCount).toBe(1);
      expect(userTabFacts?.visitedUrls).toContain('https://course.example.edu/notes');

      // Three-signal composite page stability waiter via waitFor({ loadState: 'stable' })
      const waitFor = vi.fn().mockRejectedValueOnce(new Error('load state unavailable'));
      Object.assign(surface, { waitFor });
      const stability = await service.waitFor(opened.id, { loadState: 'stable', timeoutMs: 1_500 }) as Record<string, unknown>;
      expect(waitFor).toHaveBeenCalledWith({ loadState: 'domcontentloaded', timeoutMs: 1_500 });
      expect(stability.stable).toBe(true);
      expect(stability.timedOut).toBe(false);

      // handleDialog delegation and event emission
      const dialogRes = await service.handleDialog(opened.id, { accept: true });
      expect(dialogRes).toEqual({ handled: true, accept: true });
      expect(events.some(entry => entry.event === 'browser:dialog-handled')).toBe(true);

      // Bounded session pool: 1 interactive + at most 1 background headless
      const bg = await service.openBackgroundHeadlessSession({
        url: 'https://course.example.edu/bg',
        chatSessionId: 'chat-bg-1',
      });
      expect(bg.id).toMatch(/^bs_bg_/);
      expect(service.getSessionPoolSummary().backgroundHeadless?.id).toBe(bg.id);
      await expect(service.openBackgroundHeadlessSession({
        url: 'https://course.example.edu/bg2',
        chatSessionId: 'chat-bg-2',
      })).rejects.toThrow(/session_pool_limit/);
      service.closeBackgroundHeadlessSession();
      expect(service.getBackgroundHeadlessState()).toBeNull();
    });

    it('wires browser_video_control and browser_capture_video_moment with canonical timestamp URLs across YouTube, Bilibili, Coursera, and hash-routed MOOCs', async () => {
      expect(buildCanonicalVideoTimestampUrl('https://www.youtube.com/watch?v=abc123XYZ', 125.8))
        .toBe('https://www.youtube.com/watch?v=abc123XYZ&t=125s');
      expect(buildCanonicalVideoTimestampUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=2', 90))
        .toBe('https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=90');
      expect(buildCanonicalVideoTimestampUrl('https://www.icourse163.org/learn/PKU-1001#/learn/content?type=detail&id=2002', 310))
        .toBe('https://www.icourse163.org/learn/PKU-1001#/learn/content?type=detail&id=2002&t=310');
      expect(buildCanonicalVideoTimestampUrl('https://www.coursera.org/learn/ml/lecture/1a2b/linear-regression', 45))
        .toBe('https://www.coursera.org/learn/ml/lecture/1a2b/linear-regression#t=45');

      const { service, surface } = harness({ shellResolver: true });
      let pausedState = false;
      let currentRate = 1.0;
      let currentSec = 64.2;
      Object.assign(surface, {
        videoControl: async (opts: { action: string; timeSec?: number; playbackRate?: number }) => {
          if (opts.action === 'seek' && typeof opts.timeSec === 'number') currentSec = opts.timeSec;
          if (opts.action === 'set_rate' && typeof opts.playbackRate === 'number') currentRate = opts.playbackRate;
          if (opts.action === 'toggle_play') pausedState = !pausedState;
          return {
            ok: true,
            found: true,
            action: opts.action,
            currentTime: currentSec,
            duration: 1800,
            paused: pausedState,
            playbackRate: currentRate,
            videoWidth: 1920,
            videoHeight: 1080,
            activeCaptionText: 'Gradient descent converges to local minima.',
          };
        },
        captureVideoMoment: async () => ({
          ok: true,
          imageDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
          currentTime: currentSec,
          duration: 1800,
          pageUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=3',
          pageTitle: 'Deep Learning Lecture 3',
          activeCaptionText: 'Gradient descent converges to local minima.',
          width: 1280,
          height: 720,
        }),
      });

      const opened = await service.openSession({ url: 'https://www.bilibili.com/video/BV1xx411c7mD?p=3' });
      const pauseRes = await service.videoControl(opened.id, { action: 'pause' });
      expect(pauseRes.ok).toBe(true);
      expect(pauseRes.hasVideo).toBe(true);
      expect(pauseRes.paused).toBe(true);

      const rateRes = await service.videoControl(opened.id, { action: 'set_rate', playbackRate: 1.5 });
      expect(rateRes.playbackRate).toBe(1.5);

      const seekRes = await service.videoControl(opened.id, { action: 'seek', timeSec: 185 });
      expect(seekRes.currentTime).toBe(185);

      const moment = await service.captureVideoMoment(opened.id, { quality: 82, maxWidth: 1280 });
      expect(moment.ok).toBe(true);
      expect(moment.imageDataUrl).toContain('data:image/jpeg;base64,');
      expect(moment.canonicalTimestampUrl).toBe('https://www.bilibili.com/video/BV1xx411c7mD?p=3&t=185');
      expect(moment.activeCaptionText).toBe('Gradient descent converges to local minima.');
    });
  });
});
