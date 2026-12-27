import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { artifactRoot } from '../../agent-workspace/api.ts';
import type {
  BrowserSurfaceCreateOptions, BrowserSurfaceHost, SurfaceEventCallbacks,
} from '../api.ts';
import type { BrowserRuntimeService } from '../src/browser-service.ts';
import type { JsonValue } from '../src/command-result.ts';
import browser from '../index.ts';
import { DOWNLOAD_FINISHED_EVENT, DOWNLOAD_STARTED_EVENT } from '../src/surface-host.ts';
import { MemorySettings, WORKBENCH_BROWSER_ENABLED } from './support/browser-runtime.ts';
import { f3FeatureFlags } from './support/f3-feature-flags.ts';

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

describe('browser plugin download artifact root wiring (extensions.rs:166-197, service.rs:1334/1499)', () => {
  async function createDownloadHost() {
    const settings = new MemorySettings();
    settings.save(WORKBENCH_BROWSER_ENABLED, 'true');
    const url = 'https://example.com/paper.pdf';
    const host = await createTestHost({
      provide: {
        settings, log: { logger: () => undefined }, featureFlags: f3FeatureFlags,
        agentTools: { registerToolExecutors: () => undefined },
      },
      shell: op => op === 'browser.listTabs' ? [{ tabId: 'one', url, title: 'Paper', active: true }] : null,
      app: { debug: true, platform: 'darwin' },
    });
    const storage = createStorageService({ baseDir: host.app.dataDir, dataLocalDir: host.app.dataDir });
    host.ctx.provide('storage', storage);
    return { host, storage, url };
  }

  it('does not start a download policy request while unloading an unused plugin', async () => {
    const { host, storage } = await createDownloadHost();
    try {
      await host.install(browser);
    } finally {
      storage.dispose();
      await host.dispose();
    }
    expect(host.shellRequests.filter(request => request.op === 'browser.setDownloadPolicy')).toEqual([]);
  });

  it('returns the old session’s reservations when its native cancellations arrive after replacement', async () => {
    const { host, storage, url } = await createDownloadHost();
    try {
      await host.install(browser);
      const service = host.ctx.browser as unknown as BrowserRuntimeService;
      const first = await service.openSession({ url });
      const content = { window: 'main', webview: 'browser-content' };
      const receipts = Array.from({ length: 4 }, (_, i) => ({ url, nativeDownloadId: `old-${i}` }));
      for (const receipt of receipts) {
        host.emitNative(DOWNLOAD_STARTED_EVENT, {
          ...receipt, filename: 'paper.pdf', savePath: join(host.app.dataDir, receipt.nativeDownloadId),
        }, content);
      }
      await vi.waitFor(() => expect(service.listDownloads(first.id)).toHaveLength(4));
      const next = await service.openSession({ url, reuseExisting: false });
      expect(next.id).not.toBe(first.id);
      const failed = { success: false, path: null, savePath: null };
      host.emitNative(DOWNLOAD_FINISHED_EVENT, { ...receipts[0], ...failed, browserSessionId: next.id }, content);
      expect(service.listDownloads(first.id)[0]?.state).toBe('started');
      for (const receipt of receipts) host.emitNative(DOWNLOAD_FINISHED_EVENT, { ...receipt, ...failed }, content);
      expect(service.listDownloads(first.id).map(row => row.state)).toEqual(Array(4).fill('failed'));
      expect((await service.onDownloadRequested(next.id, url, 'paper.pdf', null, 'current')).allow).toBe(true);
      host.emitNative(DOWNLOAD_FINISHED_EVENT, { ...receipts[0], ...failed }, content);
      expect(service.listDownloads(next.id)[0]?.state).toBe('started');
      expect(host.eventsNamed('browser:download-finished')).toEqual([]);
    } finally {
      storage.dispose();
      await host.dispose();
    }
  });

  it('announces a completed learning download once, with the same file available for verified import', async () => {
    const { host, storage, url } = await createDownloadHost();
    try {
      await host.install(browser);
      const service = host.ctx.browser as unknown as BrowserRuntimeService;
      const { id } = await service.openSession({ url });
      const content = { window: 'main', webview: 'browser-content' };
      const savePath = join(host.app.dataDir, 'staged');
      const start = { url: `${url}#page=2`, filename: 'paper.pdf', savePath, nativeDownloadId: 'first' };
      host.emitFrontend(DOWNLOAD_STARTED_EVENT, start, content);
      host.emitNative(DOWNLOAD_STARTED_EVENT, start, content);
      await vi.waitFor(() => expect(service.listDownloads(id)).toHaveLength(1));
      const row = service.listDownloads(id)[0]!;
      const finalPath = `${artifactRoot(host.app.dataDir, row.chatSessionId, false).path}/${row.relativePath}`;
      const bytes = Buffer.from('%PDF-1.7\n%%EOF');
      await writeFile(finalPath, bytes);
      const done = { url: start.url, path: finalPath, success: true, nativeDownloadId: 'first' };
      host.emitFrontend(DOWNLOAD_FINISHED_EVENT, done, content);
      expect(service.listDownloads(id)[0]?.state).toBe('started');
      host.emitNative(DOWNLOAD_FINISHED_EVENT, done, content);
      host.emitNative(DOWNLOAD_FINISHED_EVENT, done, content);
      expect(host.eventsNamed('browser:download-finished')).toEqual([]);
      await vi.waitFor(() => expect(service.listDownloads(id)[0]?.state).toBe('completed'));
      const verified = await service.downloadRuntime().readVerifiedDownloadBytes(row.id, { browserSessionId: id });
      expect(verified).toMatchObject({ ok: true, bytes: new Uint8Array(bytes) });
      host.emitNative(DOWNLOAD_FINISHED_EVENT, done, content);
      host.emitNative(DOWNLOAD_FINISHED_EVENT, { ...done, success: false }, content);
      expect(host.eventsNamed('browser:download-finished')).toEqual([{
        downloadId: row.id, browserSessionId: id, url, filename: 'paper.pdf', state: 'completed',
        sizeBytes: bytes.length, finishedAt: service.listDownloads(id)[0]?.finishedAt,
      }]);
      expect(service.listDownloads(id)[0]?.state).toBe('completed');
      await writeFile(finalPath, '%PDF-1.7\nchanged');
      await expect(service.downloadRuntime().readVerifiedDownloadBytes(row.id)).resolves.toMatchObject({
        ok: false, code: 'SHA256_MISMATCH',
      });

      const second = { ...start, url: 'blob:https://example.com/generated', filename: 'notes.md', nativeDownloadId: 'second' };
      await writeFile(savePath, 'notes');
      host.emitNative(DOWNLOAD_STARTED_EVENT, second, content);
      host.emitNative(DOWNLOAD_FINISHED_EVENT, { ...second, path: savePath, success: true }, content);
      await vi.waitFor(() => expect(host.eventsNamed('browser:download-finished')).toHaveLength(2));
      expect(host.eventsNamed('browser:download-finished')[1]).toEqual({
        downloadId: service.listDownloads(id)[1]?.id, browserSessionId: id, filename: 'notes.md',
        state: 'completed', sizeBytes: 5, finishedAt: expect.any(String),
      });

      const paper = { ...start, browserSessionId: id, url: `${url}?edition=2#page=3` };
      const cancelled = { ...paper, nativeDownloadId: 'cancelled', savePath: join(host.app.dataDir, 'discard') };
      const current = { ...paper, nativeDownloadId: 'current' };
      await writeFile(savePath, bytes);
      host.emitNative(DOWNLOAD_STARTED_EVENT, cancelled, content);
      host.emitNative(DOWNLOAD_STARTED_EVENT, current, content);
      await vi.waitFor(() => expect(service.listDownloads(id)).toHaveLength(4));
      const failure = { ...cancelled, success: false, path: null, savePath: null };
      host.emitNative(DOWNLOAD_FINISHED_EVENT, failure, content);
      host.emitNative(DOWNLOAD_FINISHED_EVENT, failure, content);
      await vi.waitFor(() => expect(service.listDownloads(id)[2]?.state).toBe('failed'));
      expect(service.listDownloads(id)[3]?.state).toBe('started');
      const complete = { ...current, path: savePath, success: true };
      host.emitNative(DOWNLOAD_FINISHED_EVENT, { ...complete, browserSessionId: 'other' }, content);
      host.emitNative(DOWNLOAD_FINISHED_EVENT, { ...complete, nativeDownloadId: 'cancelled' }, content);
      expect(service.listDownloads(id)[3]?.state).toBe('started');
      host.emitNative(DOWNLOAD_FINISHED_EVENT, complete, content);
      await vi.waitFor(() => expect(host.eventsNamed('browser:download-finished')).toHaveLength(3));
      const downloadId = service.listDownloads(id)[3]!.id;
      expect(host.eventsNamed('browser:download-finished')[2]).toEqual({
        downloadId, browserSessionId: id, filename: 'paper.pdf', state: 'completed',
        sizeBytes: bytes.length, finishedAt: expect.any(String),
      });
      await expect(service.downloadRuntime().readVerifiedDownloadBytes(downloadId, { browserSessionId: id }))
        .resolves.toMatchObject({ ok: true, bytes: new Uint8Array(bytes) });
    } finally {
      storage.dispose();
      await host.dispose();
    }
  });

  it('agent downloads land in chat_v2 runtime_roots::artifact_root and are hashed off the event loop', async () => {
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
    const host = await createTestHost({
      provide: {
        settings,
        log: { logger: () => undefined },
        browserSurface: new MinimalSurface(),
        featureFlags: f3FeatureFlags,
        agentTools: { registerToolExecutors: () => undefined },
      },
      app: { version: '0.11.0', debug: true, platform: 'darwin' },
    });
    const storage = createStorageService({ baseDir: host.app.dataDir, dataLocalDir: host.app.dataDir });
    host.ctx.provide('storage', storage);
    try {
      await host.install(browser);
      const service = host.ctx.browser as unknown as BrowserRuntimeService;
      const opened = await service.openSession({ url: 'https://1.1.1.1/', fromAgent: true, chatSessionId: 'chat-1' });
      const requested = await service.onDownloadRequested(opened.id, 'https://example.com/f.txt', 'f.txt');
      expect(requested.allow).toBe(true);
      const expectedRoot = artifactRoot(host.app.dataDir, 'chat-1', false).path;
      expect(requested.path!.startsWith(`${expectedRoot}/browser-downloads/`)).toBe(true);

      await writeFile(requested.path!, 'hello');
      service.onDownloadFinished('https://example.com/f.txt', requested.path, true);
      expect(service.listDownloads(opened.id)[0]?.state).toBe('processing');
      await vi.waitFor(() => expect(service.listDownloads(opened.id)[0]?.state).toBe('completed'));
      expect(service.listDownloads(opened.id)[0]).toMatchObject({
        sha256: createHash('sha256').update('hello').digest('hex'), sizeBytes: 5, chatSessionId: 'chat-1',
      });
      expect(host.eventsNamed('browser:download-finished')).toEqual([]);
    } finally {
      storage.dispose();
      await host.dispose();
    }
  });
});
