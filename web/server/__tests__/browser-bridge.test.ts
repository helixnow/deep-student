import { describe, expect, it, vi } from 'vitest';

import {
  RemoteCdpBrowserSurface,
  type RemoteCdpSurfaceOptions,
  type RemoteCdpWebSocketLike,
} from '../../../host/plugins/browser/api.ts';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BROWSER_DOWNLOAD_FINISHED_EVENT,
  BROWSER_DOWNLOAD_STARTED_EVENT,
  BROWSER_PAGE_FINISHED_EVENT,
  BROWSER_TAB_OPENED_EVENT,
  WebBrowserBridge,
  type WebScreencastPayload,
} from '../browser-bridge.ts';
import { formatShellRequestError } from '../gateway.ts';

class TestCdpSocket implements RemoteCdpWebSocketLike {
  readyState = 1;
  readonly sent: Array<{ id: number; method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    const parsed = JSON.parse(data) as {
      id: number;
      method: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    };
    this.sent.push(parsed);

    queueMicrotask(() => {
      if (parsed.method === 'Target.createTarget') {
        this.emitMessage({ id: parsed.id, result: { targetId: 'target-1' } });
        return;
      }
      if (parsed.method === 'Target.attachToTarget') {
        this.emitMessage({ id: parsed.id, result: { sessionId: 'cdp-sess-1' } });
        return;
      }
      if (parsed.method === 'Accessibility.getFullAXTree') {
        this.emitMessage({
          id: parsed.id,
          result: {
            nodes: [
              {
                nodeId: 'n1',
                role: { value: 'RootWebArea' },
                name: { value: 'Example Page' },
                childIds: ['n2'],
              },
              {
                nodeId: 'n2',
                parentId: 'n1',
                role: { value: 'button' },
                name: { value: 'Continue' },
                backendDOMNodeId: 101,
              },
            ],
          },
        });
        return;
      }
      if (parsed.method === 'Page.captureScreenshot') {
        this.emitMessage({ id: parsed.id, result: { data: 'iVBORw0KGgo=' } });
        return;
      }
      if (parsed.method === 'DOM.getNodeForLocation') {
        this.emitMessage({ id: parsed.id, result: { backendNodeId: 42 } });
        return;
      }
      if (parsed.method === 'Page.getLayoutMetrics') {
        this.emitMessage({
          id: parsed.id,
          result: { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720, pageX: 0, pageY: 0 } },
        });
        return;
      }
      if (parsed.method === 'Target.getTargets') {
        this.emitMessage({
          id: parsed.id,
          result: {
            targetInfos: [
              { targetId: 'target-1', type: 'page', url: 'https://example.com', title: 'Example' },
              { targetId: 'target-2', type: 'page', url: 'https://docs.example.com', title: 'Docs' },
            ],
          },
        });
        return;
      }
      this.emitMessage({ id: parsed.id, result: {} });
    });
  }

  close(): void {
    this.readyState = 3;
  }

  disconnect(): void {
    this.close();
    for (const listener of this.listeners.get('close') ?? []) listener({});
  }

  emitMessage(payload: Record<string, unknown>): void {
    const serialized = JSON.stringify(payload);
    for (const listener of this.listeners.get('message') ?? []) {
      listener({ data: serialized });
    }
  }
}

describe('WebBrowserBridge', () => {
  it('returns an actionable error when neither DS_BROWSER_CDP_URL nor auto-launch is configured', async () => {
    const bridge = new WebBrowserBridge({ cdpUrl: '', autoLaunch: false });

    await expect(
      bridge.handleShellRequest('browser.createContentWindow', {
        url: 'https://example.com',
        profileDir: '/tmp/profile',
      }),
    ).rejects.toThrow(/DS_BROWSER_CDP_URL.*DS_BROWSER_AUTO_LAUNCH=1/);
  });

  it('delegates CDP lifecycle, snapshot, screenshot, tabs, remoteInput, and screencast frames', async () => {
    const socket = new TestCdpSocket();
    const frames: WebScreencastPayload[] = [];
    const nativeEvents: Array<{ event: string; payload: unknown }> = [];
    const createdOptions: RemoteCdpSurfaceOptions[] = [];

    const bridge = new WebBrowserBridge({
      cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/test',
      surfaceFactory: (opts) => {
        createdOptions.push(opts);
        return new RemoteCdpBrowserSurface({
          ...opts,
          webSocketFactory: () => socket,
        });
      },
      onScreencastFrame: (frame) => frames.push(frame),
      onNativeEvent: (event, payload) => nativeEvents.push({ event, payload }),
    });

    await bridge.handleShellRequest('browser.createContentWindow', {
      url: 'https://example.com',
      title: 'Example',
      width: 1280,
      height: 720,
      focused: true,
      profileDir: '/tmp/profile',
      initializationScript: '',
    });

    expect(createdOptions[0]?.endpoint).toBe('ws://127.0.0.1:9222/devtools/browser/test');
    expect(bridge.hasActiveSurface()).toBe(true);
    expect(socket.sent.some((cmd) => cmd.method === 'Page.startScreencast')).toBe(true);

    // Screencast frame event from CDP is acknowledged and forwarded.
    socket.emitMessage({
      method: 'Page.screencastFrame',
      params: {
        sessionId: 7,
        data: '/9j/4AAQSkZJRg==',
        metadata: { deviceWidth: 1280, deviceHeight: 720, timestamp: 1700000000 },
      },
    });
    expect(frames).toEqual([
      {
        data: '/9j/4AAQSkZJRg==',
        mimeType: 'image/jpeg',
        width: 1280,
        height: 720,
        timestamp: 1700000000,
        frameSeq: 1,
      },
    ]);

    // Native page-finished callback is forwarded.
    socket.emitMessage({
      method: 'Page.frameNavigated',
      params: { frame: { url: 'https://example.com/loaded' } },
    });
    expect(nativeEvents).toContainEqual({
      event: BROWSER_PAGE_FINISHED_EVENT,
      payload: { url: 'https://example.com/loaded' },
    });

    await bridge.handleShellRequest('browser.navigate', { url: 'https://example.com/next' });
    expect(
      socket.sent.some(
        (cmd) => cmd.method === 'Page.navigate' && cmd.params?.url === 'https://example.com/next',
      ),
    ).toBe(true);

    const snapshot = (await bridge.handleShellRequest('browser.snapshot', {
      interactiveOnly: true,
    })) as { text: string; mode: string };
    expect(snapshot.mode).toBe('ax-cdp');
    expect(snapshot.text).toContain('button "Continue" [ref=e1]');

    const screenshot = (await bridge.handleShellRequest('browser.screenshot', {})) as {
      available: boolean;
      dataBase64: string;
    };
    expect(screenshot.available).toBe(true);
    expect(screenshot.dataBase64).toBe('iVBORw0KGgo=');

    const tabs = (await bridge.handleShellRequest('browser.listTabs', {})) as Array<{
      tabId: string;
      active: boolean;
    }>;
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.active).toBe(true);

    await bridge.handleShellRequest('browser.remoteInput', {
      type: 'mousePressed',
      x: 320,
      y: 240,
      button: 'left',
      clickCount: 1,
    });
    expect(
      socket.sent.some(
        (cmd) =>
          cmd.method === 'Input.dispatchMouseEvent' &&
          cmd.params?.type === 'mousePressed' &&
          cmd.params?.x === 320 &&
          cmd.params?.y === 240,
      ),
    ).toBe(true);

    const destroyed = await bridge.handleShellRequest('browser.destroyContentWindow', {});
    expect(destroyed).toBe(true);
    expect(bridge.hasActiveSurface()).toBe(false);
    await bridge.dispose();
  });

  it('rejects unknown browser shell operations cleanly', async () => {
    const log = vi.fn();
    const bridge = new WebBrowserBridge({ cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/test', log });
    await expect(bridge.handleShellRequest('browser.nonExistentOp', {})).rejects.toThrow(
      /unknown browser shell op/,
    );
  });

  describe('CDP endpoint resolution priority (env > setting > autoLaunch)', () => {
    it('prefers DS_BROWSER_CDP_URL env over resolveConfiguredCdpUrl and autoLaunch', async () => {
      const previousEnv = process.env.DS_BROWSER_CDP_URL;
      process.env.DS_BROWSER_CDP_URL = 'ws://127.0.0.1:9333/devtools/browser/from-env';
      try {
        const socket = new TestCdpSocket();
        const createdOptions: RemoteCdpSurfaceOptions[] = [];
        const resolveConfiguredCdpUrl = vi.fn(async () => 'ws://127.0.0.1:9444/devtools/browser/from-setting');

        const bridge = new WebBrowserBridge({
          resolveConfiguredCdpUrl,
          autoLaunch: true,
          surfaceFactory: (opts) => {
            createdOptions.push(opts);
            return new RemoteCdpBrowserSurface({
              ...opts,
              webSocketFactory: () => socket,
            });
          },
        });

        await bridge.handleShellRequest('browser.createContentWindow', {
          url: 'https://example.com',
          profileDir: '/tmp/profile',
        });

        expect(createdOptions[0]?.endpoint).toBe('ws://127.0.0.1:9333/devtools/browser/from-env');
        expect(resolveConfiguredCdpUrl).not.toHaveBeenCalled();
        await bridge.dispose();
      } finally {
        if (previousEnv === undefined) delete process.env.DS_BROWSER_CDP_URL;
        else process.env.DS_BROWSER_CDP_URL = previousEnv;
      }
    });

    it('uses resolveConfiguredCdpUrl when DS_BROWSER_CDP_URL is unset and beats autoLaunch', async () => {
      const previousEnv = process.env.DS_BROWSER_CDP_URL;
      delete process.env.DS_BROWSER_CDP_URL;
      try {
        const socket = new TestCdpSocket();
        const createdOptions: RemoteCdpSurfaceOptions[] = [];
        const resolveConfiguredCdpUrl = vi.fn(async () => '  ws://127.0.0.1:9444/devtools/browser/from-setting  ');

        const bridge = new WebBrowserBridge({
          resolveConfiguredCdpUrl,
          autoLaunch: true,
          chromiumBinaryPath: '/nonexistent/chromium',
          surfaceFactory: (opts) => {
            createdOptions.push(opts);
            return new RemoteCdpBrowserSurface({
              ...opts,
              webSocketFactory: () => socket,
            });
          },
        });

        await bridge.handleShellRequest('browser.createContentWindow', {
          url: 'https://example.com',
          profileDir: '/tmp/profile',
        });

        expect(resolveConfiguredCdpUrl).toHaveBeenCalledTimes(1);
        expect(createdOptions[0]?.endpoint).toBe('ws://127.0.0.1:9444/devtools/browser/from-setting');
        await bridge.dispose();
      } finally {
        if (previousEnv === undefined) delete process.env.DS_BROWSER_CDP_URL;
        else process.env.DS_BROWSER_CDP_URL = previousEnv;
      }
    });

    it('falls through to autoLaunch / unconfigured error when resolveConfiguredCdpUrl returns empty or throws', async () => {
      const log = vi.fn();
      const emptyBridge = new WebBrowserBridge({
        cdpUrl: '',
        resolveConfiguredCdpUrl: async () => '   ',
        autoLaunch: false,
        log,
      });

      await expect(
        emptyBridge.handleShellRequest('browser.createContentWindow', {
          url: 'https://example.com',
          profileDir: '/tmp/profile',
        }),
      ).rejects.toThrow(/DS_BROWSER_CDP_URL.*DS_BROWSER_AUTO_LAUNCH=1/);

      const throwingBridge = new WebBrowserBridge({
        cdpUrl: '',
        resolveConfiguredCdpUrl: async () => {
          throw new Error('settings store unavailable');
        },
        autoLaunch: true,
        chromiumBinaryPath: '/nonexistent/chromium-binary',
        log,
      });

      await expect(
        throwingBridge.handleShellRequest('browser.createContentWindow', {
          url: 'https://example.com',
          profileDir: '/tmp/profile',
        }),
      ).rejects.toThrow(/DS_BROWSER_AUTO_LAUNCH=1.*DS_BROWSER_CDP_URL/);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('settings store unavailable'));
    });
  });

  describe('hostMode, downloadPolicy, surface lifecycle recovery & BridgeError formatting', () => {
    it('handles browser.hostMode honestly for configured vs unconfigured WebUI and browser.setDownloadPolicy shell ops', async () => {
      const configuredBridge = new WebBrowserBridge({ cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/test' });
      await expect(configuredBridge.handleShellRequest('browser.hostMode', {})).resolves.toBe('remote');
      await expect(
        configuredBridge.handleShellRequest('browser.setDownloadPolicy', { allow: true }),
      ).resolves.toBeNull();

      let dynamicCdpUrl = '';
      const unconfiguredBridge = new WebBrowserBridge({
        cdpUrl: '',
        autoLaunch: false,
        resolveConfiguredCdpUrl: async () => dynamicCdpUrl,
      });
      expect(unconfiguredBridge.hostMode()).toBe('unsupported');
      await expect(unconfiguredBridge.handleShellRequest('browser.hostMode', {})).resolves.toBe('unsupported');

      dynamicCdpUrl = 'http://10.0.0.5:9222';
      await expect(unconfiguredBridge.handleShellRequest('browser.hostMode', {})).resolves.toBe('unsupported');

      dynamicCdpUrl = 'http://127.0.0.1:9222';
      await expect(unconfiguredBridge.handleShellRequest('browser.hostMode', {})).resolves.toBe('remote');

      const autoLaunchBridge = new WebBrowserBridge({ cdpUrl: '', autoLaunch: true });
      expect(autoLaunchBridge.hostMode()).toBe('remote');
      await expect(autoLaunchBridge.handleShellRequest('browser.hostMode', {})).resolves.toBe('remote');
    });

    it('does not wedge subsequent retries after a failed createContentWindow', async () => {
      let currentEndpoint = 'ws://127.0.0.1:9999/devtools/browser/bad';
      let attempt = 0;
      const goodSocket = new TestCdpSocket();
      const createdEndpoints: string[] = [];

      const bridge = new WebBrowserBridge({
        cdpUrl: '',
        resolveConfiguredCdpUrl: async () => currentEndpoint,
        surfaceFactory: (opts) => {
          createdEndpoints.push(opts.endpoint);
          attempt += 1;
          if (attempt === 1) {
            const failingSurface = new RemoteCdpBrowserSurface({
              ...opts,
              webSocketFactory: () => new TestCdpSocket(),
            });
            vi.spyOn(failingSurface, 'createContentWindow').mockRejectedValueOnce(
              new Error('connect ECONNREFUSED 127.0.0.1:9999'),
            );
            return failingSurface;
          }
          return new RemoteCdpBrowserSurface({
            ...opts,
            webSocketFactory: () => goodSocket,
          });
        },
      });

      await expect(
        bridge.handleShellRequest('browser.createContentWindow', {
          url: 'https://example.com',
          profileDir: '/tmp/profile',
        }),
      ).rejects.toThrow(/ECONNREFUSED/);
      expect(bridge.hasActiveSurface()).toBe(false);

      // Update endpoint and retry: must construct a fresh surface instead of staying wedged.
      currentEndpoint = 'ws://127.0.0.1:9222/devtools/browser/good';
      await bridge.handleShellRequest('browser.createContentWindow', {
        url: 'https://example.com',
        profileDir: '/tmp/profile',
      });
      expect(bridge.hasActiveSurface()).toBe(true);
      expect(createdEndpoints).toEqual([
        'ws://127.0.0.1:9999/devtools/browser/bad',
        'ws://127.0.0.1:9222/devtools/browser/good',
      ]);
      await bridge.dispose();
    });

    it('tears down old surface when live CDP endpoint changes or invalidateSurface is called', async () => {
      let currentEndpoint = 'ws://127.0.0.1:9222/devtools/browser/first';
      const destroySpies: Array<ReturnType<typeof vi.spyOn>> = [];
      const createdEndpoints: string[] = [];

      const bridge = new WebBrowserBridge({
        cdpUrl: '',
        resolveConfiguredCdpUrl: async () => currentEndpoint,
        surfaceFactory: (opts) => {
          createdEndpoints.push(opts.endpoint);
          const surface = new RemoteCdpBrowserSurface({
            ...opts,
            webSocketFactory: () => new TestCdpSocket(),
          });
          destroySpies.push(vi.spyOn(surface, 'destroyContentWindow'));
          return surface;
        },
      });

      await bridge.handleShellRequest('browser.createContentWindow', {
        url: 'https://example.com',
        profileDir: '/tmp/profile',
      });
      expect(createdEndpoints).toEqual(['ws://127.0.0.1:9222/devtools/browser/first']);

      // Change configured CDP URL live -> must tear down first surface and create second.
      currentEndpoint = 'ws://127.0.0.1:9333/devtools/browser/second';
      await bridge.handleShellRequest('browser.createContentWindow', {
        url: 'https://example.org',
        profileDir: '/tmp/profile',
      });
      expect(destroySpies[0]).toHaveBeenCalledTimes(1);
      expect(createdEndpoints).toEqual([
        'ws://127.0.0.1:9222/devtools/browser/first',
        'ws://127.0.0.1:9333/devtools/browser/second',
      ]);

      // Explicit invalidation immediately tears down the active surface.
      await bridge.invalidateSurface();
      expect(destroySpies[1]).toHaveBeenCalledTimes(1);
      expect(bridge.hasActiveSurface()).toBe(false);
    });

    it('serializes structured BridgeError and Timeout objects without [object Object]', () => {
      const bridgeResult = formatShellRequestError({
        kind: 'Bridge',
        code: 'PASSWORD_FIELD',
        message: 'Refusing to type into password input',
        details: { ref: 'e4', reason: 'password_field' },
      });
      expect(bridgeResult.error).not.toContain('[object Object]');
      expect(bridgeResult.error).toContain('PASSWORD_FIELD');
      expect(bridgeResult.error).toContain('Refusing to type into password input');
      expect(bridgeResult.errorData).toEqual({
        code: 'PASSWORD_FIELD',
        message: 'Refusing to type into password input',
        details: { ref: 'e4', reason: 'password_field' },
      });

      const timeoutResult = formatShellRequestError({
        kind: 'Timeout',
        milliseconds: 5000,
      });
      expect(timeoutResult.error).toContain('5000ms');
      expect(timeoutResult.errorData).toEqual({
        code: 'TIMEOUT',
        message: 'bridge call timed out after 5000ms',
        details: { milliseconds: 5000 },
      });
    });

    it('tags screencast frames with browserSessionId and applies cumulative Ack backpressure dropping stale intermediate frames', async () => {
      const socket = new TestCdpSocket();
      const frames: WebScreencastPayload[] = [];
      const bridge = new WebBrowserBridge({
        cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/test',
        maxInFlightFrames: 1,
        surfaceFactory: (opts) =>
          new RemoteCdpBrowserSurface({
            ...opts,
            webSocketFactory: () => socket,
          }),
        onScreencastFrame: (frame) => frames.push(frame),
      });

      await bridge.handleShellRequest('browser.createContentWindow', {
        url: 'https://example.com',
        profileDir: '/tmp/profile',
        browserSessionId: 'bsess-42',
      });

      // Frame 1 emitted immediately; frames 2 & 3 arrive while unacked -> frame 2 dropped, frame 3 buffered as latest.
      socket.emitMessage({
        method: 'Page.screencastFrame',
        params: { sessionId: 1, data: 'frame-1', metadata: { deviceWidth: 1280, deviceHeight: 720, timestamp: 1 } },
      });
      socket.emitMessage({
        method: 'Page.screencastFrame',
        params: { sessionId: 2, data: 'frame-2-stale', metadata: { deviceWidth: 1280, deviceHeight: 720, timestamp: 2 } },
      });
      socket.emitMessage({
        method: 'Page.screencastFrame',
        params: { sessionId: 3, data: 'frame-3-latest', metadata: { deviceWidth: 1280, deviceHeight: 720, timestamp: 3 } },
      });

      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({
        browserSessionId: 'bsess-42',
        frameSeq: 1,
        data: 'frame-1',
      });
      expect(bridge.getScreencastBackpressureStats()).toMatchObject({
        lastSentFrameSeq: 1,
        lastAckedFrameSeq: 0,
        hasBufferedLatest: true,
        droppedFrameCount: 1,
      });

      // Cumulative Ack flushes only the latest buffered frame (frame-3-latest).
      await bridge.handleShellRequest('browser.screencastAck', {
        browserSessionId: 'bsess-42',
        frameSeq: 1,
      });
      expect(frames).toHaveLength(2);
      expect(frames[1]).toMatchObject({
        browserSessionId: 'bsess-42',
        frameSeq: 2,
        data: 'frame-3-latest',
      });

      await bridge.dispose();
    });

    it('emits browser:surface-disconnected on unexpected CDP close and auto-reconnects with backoff', async () => {
      const sockets: TestCdpSocket[] = [];
      const disconnectedEvents: Array<Record<string, unknown>> = [];
      const reconnectedEvents: Array<Record<string, unknown>> = [];

      const bridge = new WebBrowserBridge({
        cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/test',
        reconnect: { enabled: true, maxAttempts: 3, baseDelayMs: 15, maxDelayMs: 50 },
        surfaceFactory: (opts) => {
          const sock = new TestCdpSocket();
          sockets.push(sock);
          return new RemoteCdpBrowserSurface({
            ...opts,
            webSocketFactory: () => sock,
          });
        },
        onSurfaceDisconnected: (payload) => disconnectedEvents.push({ ...payload }),
        onSurfaceReconnected: (payload) => reconnectedEvents.push({ ...payload }),
      });

      await bridge.handleShellRequest('browser.createContentWindow', {
        url: 'https://example.com',
        profileDir: '/tmp/profile',
        browserSessionId: 'bsess-reconnect',
      });
      expect(sockets).toHaveLength(1);

      // Simulate unexpected remote socket drop by firing 'close' listener on socket 0.
      const closeListeners = (sockets[0] as unknown as { listeners: Map<string, Set<(e: unknown) => void>> }).listeners.get('close');
      for (const fn of closeListeners ?? []) fn({});

      expect(disconnectedEvents).toHaveLength(1);
      expect(disconnectedEvents[0]).toMatchObject({
        browserSessionId: 'bsess-reconnect',
        reconnecting: true,
        attempt: 1,
        maxAttempts: 3,
        nextRetryMs: 15,
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(reconnectedEvents).toEqual([
        {
          browserSessionId: 'bsess-reconnect',
          endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
          attempt: 1,
        },
      ]);
      expect(sockets.length).toBeGreaterThanOrEqual(2);
      expect(bridge.hasActiveSurface()).toBe(true);

      await bridge.dispose();
    });

    it('exposes structured CDP error codes and DS_BROWSER_AUTO_LAUNCH=1 troubleshooting hints through formatShellRequestError', async () => {
      const unconfigured = new WebBrowserBridge({ cdpUrl: '', autoLaunch: false });
      let caughtUnconfigured: unknown;
      try {
        await unconfigured.handleShellRequest('browser.createContentWindow', {
          url: 'https://example.com',
          profileDir: '/tmp/profile',
        });
      } catch (err) {
        caughtUnconfigured = err;
      }
      const formattedUnconfigured = formatShellRequestError(caughtUnconfigured);
      expect(formattedUnconfigured.errorData?.code).toBe('CDP_NOT_CONFIGURED');
      expect(formattedUnconfigured.errorData?.details).toMatchObject({
        envVar: 'DS_BROWSER_CDP_URL',
        autoLaunchEnv: 'DS_BROWSER_AUTO_LAUNCH=1',
      });

      const missingBinary = new WebBrowserBridge({
        cdpUrl: '',
        autoLaunch: true,
        chromiumBinaryPath: '/definitely/missing/chromium',
      });
      let caughtMissing: unknown;
      try {
        await missingBinary.handleShellRequest('browser.createContentWindow', {
          url: 'https://example.com',
          profileDir: '/tmp/profile',
        });
      } catch (err) {
        caughtMissing = err;
      }
      const formattedMissing = formatShellRequestError(caughtMissing);
      expect(formattedMissing.errorData?.code).toBe('CDP_AUTO_LAUNCH_BINARY_NOT_FOUND');
      expect(formattedMissing.errorData?.details).toMatchObject({
        autoLaunchEnv: 'DS_BROWSER_AUTO_LAUNCH=1',
        binaryPathEnv: 'DS_BROWSER_CHROMIUM_PATH',
      });

      const refusedBridge = new WebBrowserBridge({
        cdpUrl: 'ws://127.0.0.1:9999/devtools/browser/refused',
        surfaceFactory: (opts) => {
          const surface = new RemoteCdpBrowserSurface({ ...opts, webSocketFactory: () => new TestCdpSocket() });
          vi.spyOn(surface, 'createContentWindow').mockRejectedValueOnce(
            new Error('connect ECONNREFUSED 127.0.0.1:9999'),
          );
          return surface;
        },
      });
      let caughtRefused: unknown;
      try {
        await refusedBridge.handleShellRequest('browser.createContentWindow', {
          url: 'https://example.com',
          profileDir: '/tmp/profile',
        });
      } catch (err) {
        caughtRefused = err;
      }
      const formattedRefused = formatShellRequestError(caughtRefused);
      expect(formattedRefused.errorData?.code).toBe('CDP_CONNECTION_REFUSED');
      expect(formattedRefused.errorData?.details).toMatchObject({
        endpoint: 'ws://127.0.0.1:9999/devtools/browser/refused',
        autoLaunchEnv: 'DS_BROWSER_AUTO_LAUNCH=1',
      });
    });

    it('rejects non-loopback desktop.workbenchBrowserCdpUrl endpoints (A2-M1)', async () => {
      const nonLoopbackUrl = `http://${['192', '168', '1', '50'].join('.')}:9222`;
      const bridge = new WebBrowserBridge({
        cdpUrl: '',
        autoLaunch: false,
        resolveConfiguredCdpUrl: async () => nonLoopbackUrl,
      });
      await expect(
        bridge.handleShellRequest('browser.createContentWindow', {
          url: 'https://example.com',
          profileDir: '/tmp/profile',
        }),
      ).rejects.toThrow(/local loopback host/i);
    });

    it('aborts in-flight reconnect when destroyContentWindow advances surfaceGeneration (A1-High-1)', async () => {
      const sockets: TestCdpSocket[] = [];
      let resolveSecondCreate!: () => void;
      const reconnectedEvents: Array<Record<string, unknown>> = [];
      let createCount = 0;

      const bridge = new WebBrowserBridge({
        cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/test',
        reconnect: { enabled: true, maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 20 },
        surfaceFactory: (opts) => {
          const sock = new TestCdpSocket();
          sockets.push(sock);
          const surface = new RemoteCdpBrowserSurface({ ...opts, webSocketFactory: () => sock });
          createCount += 1;
          if (createCount === 2) {
            const origCreate = surface.createContentWindow.bind(surface);
            vi.spyOn(surface, 'createContentWindow').mockImplementation(async (createOpts) => {
              await new Promise<void>((resolve) => { resolveSecondCreate = resolve; });
              return origCreate(createOpts);
            });
          }
          return surface;
        },
        onSurfaceReconnected: (payload) => reconnectedEvents.push({ ...payload }),
      });

      await bridge.handleShellRequest('browser.createContentWindow', {
        url: 'https://example.com',
        profileDir: '/tmp/profile',
        browserSessionId: 'bsess-gen',
      });

      const closeListeners = (sockets[0] as unknown as { listeners: Map<string, Set<(e: unknown) => void>> }).listeners.get('close');
      for (const fn of closeListeners ?? []) fn({});

      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(typeof resolveSecondCreate).toBe('function');

      await bridge.handleShellRequest('browser.destroyContentWindow', {});
      resolveSecondCreate();
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(reconnectedEvents).toHaveLength(0);
      expect(bridge.hasActiveSurface()).toBe(false);
      await bridge.dispose();
    });

    it('routes all P3 WebUI shell ops, screencastAck timestamp fallback, and remoteInput buttons mask', async () => {
      class ExtendedTestCdpSocket extends TestCdpSocket {
        override send(data: string): void {
          const parsed = JSON.parse(data) as { id: number; method: string; params?: Record<string, unknown> };
          if (parsed.method === 'DOM.getNodeForLocation') {
            this.sent.push(parsed);
            queueMicrotask(() => this.emitMessage({ id: parsed.id, result: { backendNodeId: 42, nodeId: 7 } }));
            return;
          }
          if (parsed.method === 'DOM.describeNode') {
            this.sent.push(parsed);
            queueMicrotask(() =>
              this.emitMessage({ id: parsed.id, result: { node: { nodeName: 'BUTTON', attributes: ['aria-label', 'Save'] } } }),
            );
            return;
          }
          if (parsed.method === 'Accessibility.getPartialAXTree') {
            this.sent.push(parsed);
            queueMicrotask(() =>
              this.emitMessage({
                id: parsed.id,
                result: { nodes: [{ nodeId: 'ax1', backendDOMNodeId: 101, role: { value: 'button' }, name: { value: 'Go' } }] },
              }),
            );
            return;
          }
          if (parsed.method === 'Runtime.evaluate') {
            const expr = String(parsed.params?.expression ?? '');
            if (expr === 'document.readyState') {
              this.sent.push(parsed);
              queueMicrotask(() => this.emitMessage({ id: parsed.id, result: { result: { value: 'complete' } } }));
              return;
            }
            if (expr.includes('role="dialog"')) {
              this.sent.push(parsed);
              queueMicrotask(() =>
                this.emitMessage({ id: parsed.id, result: { result: { value: [{ role: 'dialog', label: 'Confirm' }] } } }),
              );
              return;
            }
          }
          super.send(data);
        }
      }
      const sock = new ExtendedTestCdpSocket();

      const bridge = new WebBrowserBridge({
        cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/test',
        surfaceFactory: (opts) => new RemoteCdpBrowserSurface({ ...opts, webSocketFactory: () => sock }),
      });

      await bridge.handleShellRequest('browser.createContentWindow', {
        url: 'https://example.com',
        profileDir: '/tmp/profile',
        browserSessionId: 'bsess-ops',
      });

      expect(await bridge.handleShellRequest('browser.setModalPlaceholder', { active: true })).toEqual({
        applied: false,
        reason: 'webui_unsupported',
      });

      const grant = await bridge.handleShellRequest('browser.grantLocalAccess', {
        origin: 'http://localhost:5173',
        scope: 'session',
      });
      expect(grant).toMatchObject({ ok: true, origin: 'http://localhost:5173', scope: 'loopback' });
      expect(await bridge.handleShellRequest('browser.listLocalAccessGrants', {})).toEqual([
        expect.objectContaining({ origin: 'http://localhost:5173', scope: 'loopback' }),
      ]);
      expect(await bridge.handleShellRequest('browser.revokeLocalAccess', { origin: 'http://localhost:5173' })).toBe(true);

      const hl = await bridge.handleShellRequest('browser.highlightRef', { backendNodeId: 101, durationMs: 0 });
      expect(hl).toMatchObject({ ok: true, backendNodeId: 101 });
      const region = await bridge.handleShellRequest('browser.captureRegion', {
        rect: { x: 10, y: 20, width: 100, height: 80 },
        maxWidth: 100,
      });
      expect(region).toMatchObject({ available: true, width: 100, height: 80 });
      const node = await bridge.handleShellRequest('browser.getNodeForLocation', { x: 10, y: 20 });
      expect(node).toMatchObject({ found: true, backendDOMNodeId: 42, tagName: 'button' });
      const modal = await bridge.handleShellRequest('browser.hasNewModalDialog', { prevDialogCount: 0 });
      expect(modal).toMatchObject({ hasNewModal: true, currentCount: 1 });
      const stable = await bridge.handleShellRequest('browser.waitForStability', { timeoutMs: 200, quietMs: 50 });
      expect(stable).toMatchObject({ ok: true, stable: true });

      expect(await bridge.handleShellRequest('browser.screencastAck', { timestamp: Date.now() })).toBeNull();

      await bridge.handleShellRequest('browser.remoteInput', {
        type: 'mouseMoved',
        x: 50,
        y: 60,
        buttons: 1,
      });
      expect(
        sock.sent.some(
          (m) => m.method === 'Input.dispatchMouseEvent' && m.params?.type === 'mouseMoved' && m.params?.buttons === 1,
        ),
      ).toBe(true);

      await bridge.dispose();
    });

    it.each(['disconnect', 'destroy'] as const)('settles pending downloads once on %s without deleting files', async mode => {
      const root = mkdtempSync(join(tmpdir(), 'ds-bridge-pending-'));
      const socket = new TestCdpSocket();
      const finished: unknown[] = [];
      const bridge = new WebBrowserBridge({
        cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/test',
        quarantineRootDir: root,
        reconnect: { enabled: false },
        surfaceFactory: opts => new RemoteCdpBrowserSurface({ ...opts, webSocketFactory: () => socket }),
        onNativeEvent: (event, payload) => {
          if (event === BROWSER_DOWNLOAD_FINISHED_EVENT) finished.push(payload);
        },
      });
      const url = 'https://example.com/paper.pdf';
      const open = (browserSessionId: string) =>
        bridge.handleShellRequest('browser.createContentWindow', { url: 'about:blank', browserSessionId });
      const begin = (guid: string) => {
        socket.emitMessage({ method: 'Browser.downloadWillBegin', params: { guid, url, suggestedFilename: 'paper.pdf' } });
        writeFileSync(join(root, guid), guid);
      };
      const complete = (guid: string) =>
        socket.emitMessage({ method: 'Browser.downloadProgress', params: { guid, state: 'completed' } });
      try {
        await open('first');
        begin('done');
        complete('done');
        begin('old');
        await open('second');
        begin('new');
        if (mode === 'disconnect') socket.disconnect();
        expect(await bridge.handleShellRequest('browser.destroyContentWindow', {})).toBe(true);
        complete('old');
        complete('new');
        await bridge.dispose();
        expect(finished).toEqual([
          expect.objectContaining({ nativeDownloadId: 'done', success: true }),
          ...['old', 'new'].map((nativeDownloadId, index) => expect.objectContaining({
            nativeDownloadId, url, browserSessionId: index === 0 ? 'first' : 'second',
            state: 'interrupted', success: false, path: null, savePath: null,
          })),
        ]);
        for (const guid of ['done', 'old', 'new']) expect(readFileSync(join(root, guid), 'utf8')).toBe(guid);
        expect(socket.sent.some(entry => entry.method === 'Browser.cancelDownload')).toBe(false);
      } finally {
        await bridge.dispose();
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('keeps quarantine cleanup and late receipts with the download that started them', async () => {
      const root = mkdtempSync(join(tmpdir(), 'ds-bridge-downloads-'));
      const socket = new TestCdpSocket();
      const finished: unknown[] = [];
      const bridge = new WebBrowserBridge({
        cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/test',
        quarantineRootDir: root,
        surfaceFactory: opts => new RemoteCdpBrowserSurface({ ...opts, webSocketFactory: () => socket }),
        onNativeEvent: (event, payload) => {
          if (event === BROWSER_DOWNLOAD_FINISHED_EVENT) finished.push(payload);
        },
      });
      const url = 'https://example.com/paper.pdf';
      const filename = 'paper.pdf';
      const open = (browserSessionId: string) =>
        bridge.handleShellRequest('browser.createContentWindow', { url: 'about:blank', browserSessionId });
      const begin = (guid: string) => {
        socket.emitMessage({ method: 'Browser.downloadWillBegin', params: { guid, url, suggestedFilename: filename } });
        const path = `${root}/${guid}`;
        writeFileSync(path, guid);
        return path;
      };
      const cancel = (savePath: string) =>
        bridge.handleShellRequest('browser.cancelDownload', { url, filename, savePath });
      const progress = (guid: string, state: string, filePath?: string) =>
        socket.emitMessage({ method: 'Browser.downloadProgress', params: { guid, state, filePath } });
      try {
        await open('first');
        const first = begin('first-file');
        const second = begin('second-file');
        expect(await cancel(second)).toEqual({ cancelled: true });
        expect(socket.sent.filter(m => m.method === 'Browser.cancelDownload').map(m => m.params?.guid))
          .toEqual(['second-file']);
        expect(existsSync(first)).toBe(true);
        expect(existsSync(second)).toBe(false);
        progress('second-file', 'completed');
        progress('first-file', 'completed');
        expect(await cancel(first)).toEqual({ cancelled: false });
        progress('unknown', 'canceled', first);
        progress('first-file', 'canceled', first);
        expect(finished).toHaveLength(2);
        begin('mismatch');
        progress('mismatch', 'canceled', first);
        expect(readFileSync(first, 'utf8')).toBe('first-file');
        expect(finished.at(-1)).toMatchObject({ success: false, path: null, savePath: null });

        const late = begin('late');
        await open('second');
        expect(await cancel(late)).toEqual({ cancelled: false });
        progress('late', 'completed');
        expect(finished).toHaveLength(4);
        expect(finished.at(-1)).toMatchObject({
          nativeDownloadId: 'late', browserSessionId: 'first', path: late, success: true,
        });
        expect(readFileSync(late, 'utf8')).toBe('late');
      } finally {
        await bridge.dispose();
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('integrates setDownloadPolicy quarantine, download-started/finished events, popup tab-opened, and videoControl/captureVideoMoment', async () => {
      const tempRoot = mkdtempSync(join(tmpdir(), 'ds-bridge-quarantine-'));
      try {
        class VideoTestCdpSocket extends TestCdpSocket {
          override send(data: string): void {
            const parsed = JSON.parse(data) as {
              id: number;
              method: string;
              params?: Record<string, unknown>;
              sessionId?: string;
            };
            if (parsed.method === 'Runtime.evaluate') {
              const expr = String(parsed.params?.expression ?? '');
              if (expr.includes('querySelectorAll(\'video\')')) {
                this.sent.push(parsed);
                queueMicrotask(() =>
                  this.emitMessage({
                    id: parsed.id,
                    result: {
                      result: {
                        value: {
                          hasVideo: true,
                          score: 1100000,
                          currentTime: 42,
                          duration: 300,
                          paused: true,
                          playbackRate: 1,
                          muted: false,
                          videoWidth: 1280,
                          videoHeight: 720,
                          rect: { x: 0, y: 0, width: 640, height: 360 },
                          contentRect: { x: 0, y: 0, width: 640, height: 360 },
                          activeCaptionText: 'Eigenvalues and eigenvectors',
                          pageUrl: 'https://www.youtube.com/watch?v=abc123',
                          pageTitle: 'MIT 18.06 Lecture',
                        },
                      },
                    },
                  }),
                );
                return;
              }
            }
            super.send(data);
          }
        }

        const sock = new VideoTestCdpSocket();
        const nativeEvents: Array<{ event: string; payload: unknown }> = [];
        const artifactBase = join(tempRoot, 'artifacts', 'browser-downloads');

        const bridge = new WebBrowserBridge({
          cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/test',
          quarantineRootDir: join(tempRoot, 'default-quarantine'),
          surfaceFactory: (opts) => new RemoteCdpBrowserSurface({ ...opts, webSocketFactory: () => sock }),
          onNativeEvent: (event, payload) => nativeEvents.push({ event, payload }),
        });

        await expect(
          bridge.handleShellRequest('browser.setDownloadPolicy', { agentOwned: 'bad' }),
        ).rejects.toThrow(/agentOwned must be a boolean/);
        await expect(
          bridge.handleShellRequest('browser.setDownloadPolicy', { agentOwned: true, artifactDir: 123 }),
        ).rejects.toThrow(/artifactDir must be a string or null/);

        await expect(
          bridge.handleShellRequest('browser.setDownloadPolicy', {
            agentOwned: true,
            artifactDir: artifactBase,
          }),
        ).resolves.toBeNull();

        await bridge.handleShellRequest('browser.createContentWindow', {
          url: 'https://www.youtube.com/watch?v=abc123',
          profileDir: join(tempRoot, 'profile'),
          browserSessionId: 'bsess-quarantine',
        });

        const downloadCmd = sock.sent.filter((m) => m.method === 'Browser.setDownloadBehavior').at(-1);
        expect(downloadCmd?.params).toEqual({
          behavior: 'allowAndName',
          downloadPath: `${artifactBase}-quarantine`,
          eventsEnabled: true,
        });

        // Emit executable download -> canceled & blocked_executable native event
        sock.emitMessage({
          method: 'Browser.downloadWillBegin',
          params: {
            guid: 'dl-exe-99',
            url: 'https://bad.example/installer.dmg',
            suggestedFilename: 'installer.dmg',
          },
        });
        // Emit PDF download -> download-started & download-finished native events
        sock.emitMessage({
          method: 'Browser.downloadWillBegin',
          params: {
            guid: 'dl-pdf-100',
            url: 'https://ocw.mit.edu/notes.pdf',
            suggestedFilename: 'notes.pdf',
          },
        });
        sock.emitMessage({
          method: 'Browser.downloadProgress',
          params: {
            guid: 'dl-pdf-100',
            state: 'completed',
            receivedBytes: 102400,
            totalBytes: 102400,
          },
        });

        // Emit popup _blank target -> tab-opened native event
        sock.emitMessage({
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'popup-sess-2',
            waitingForDebugger: true,
            targetInfo: {
              targetId: 'popup-tab-2',
              type: 'page',
              url: 'https://ocw.mit.edu/syllabus',
              title: 'Syllabus',
              openerId: 'target-1',
            },
          },
        });

        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(nativeEvents).toContainEqual({
          event: BROWSER_DOWNLOAD_FINISHED_EVENT,
          payload: expect.objectContaining({
            url: 'https://bad.example/installer.dmg',
            filename: 'installer.dmg',
            path: null,
            state: 'blocked_executable',
            success: false,
            browserSessionId: 'bsess-quarantine',
          }),
        });
        expect(nativeEvents).toContainEqual({
          event: BROWSER_DOWNLOAD_STARTED_EVENT,
          payload: {
            nativeDownloadId: 'dl-pdf-100',
            url: 'https://ocw.mit.edu/notes.pdf',
            filename: 'notes.pdf',
            savePath: `${artifactBase}-quarantine/dl-pdf-100`,
            browserSessionId: 'bsess-quarantine',
          },
        });
        expect(nativeEvents).toContainEqual({
          event: BROWSER_DOWNLOAD_FINISHED_EVENT,
          payload: expect.objectContaining({
            nativeDownloadId: 'dl-pdf-100',
            url: 'https://ocw.mit.edu/notes.pdf',
            filename: 'notes.pdf',
            path: `${artifactBase}-quarantine/dl-pdf-100`,
            savePath: `${artifactBase}-quarantine/dl-pdf-100`,
            state: 'completed',
            success: true,
            receivedBytes: 102400,
            browserSessionId: 'bsess-quarantine',
          }),
        });
        expect(nativeEvents).toContainEqual({
          event: BROWSER_TAB_OPENED_EVENT,
          payload: {
            tabId: 'popup-tab-2',
            url: 'https://ocw.mit.edu/syllabus',
            title: 'Syllabus',
            openerTabId: 'target-1',
            browserSessionId: 'bsess-quarantine',
          },
        });

        // Video primitives validation + end-to-end forwarding
        await expect(
          bridge.handleShellRequest('browser.videoControl', { action: 'seek' }),
        ).rejects.toThrow(/timeSec must be a finite number/);
        await expect(
          bridge.handleShellRequest('browser.videoControl', { action: 'set_rate' }),
        ).rejects.toThrow(/playbackRate must be a finite number/);

        const videoInfo = await bridge.handleShellRequest('browser.videoControl', {
          action: 'seek',
          timeSec: 42,
        });
        expect(videoInfo).toMatchObject({
          ok: true,
          found: true,
          hasVideo: true,
          currentTime: 42,
          canonicalTimestampUrl: 'https://www.youtube.com/watch?v=abc123&t=42s',
        });

        const videoMoment = await bridge.handleShellRequest('browser.captureVideoMoment', {
          quality: 80,
          maxWidth: 320,
        });
        expect(videoMoment).toMatchObject({
          ok: true,
          hasVideo: true,
          width: 320,
          height: 180,
          activeCaptionText: 'Eigenvalues and eigenvectors',
        });

        await bridge.dispose();
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it('P0-2, P1-3 & P1-4: enforces DS_BROWSER_CDP_URL loopback, passes WebRTC lockdown flags on auto-launch, and unlinks cancelled/oversized quarantine downloads', async () => {
      const tempRoot = mkdtempSync(join(tmpdir(), 'ds-loopback-bridge-'));
      const previousEnv = process.env.DS_BROWSER_CDP_URL;
      try {
        // 1. Rejects non-loopback DS_BROWSER_CDP_URL and explicit cdpUrl
        process.env.DS_BROWSER_CDP_URL = 'ws://10.0.0.8:9222/devtools/browser/remote';
        const envBridge = new WebBrowserBridge({ autoLaunch: false });
        await expect(
          envBridge.handleShellRequest('browser.createContentWindow', {
            url: 'https://example.com',
            profileDir: join(tempRoot, 'p1'),
          }),
        ).rejects.toThrow(/must target a local loopback host/);
        delete process.env.DS_BROWSER_CDP_URL;

        const remoteBridge = new WebBrowserBridge({
          cdpUrl: 'http://evil.example.com:9222',
          autoLaunch: false,
        });
        await expect(
          remoteBridge.handleShellRequest('browser.createContentWindow', {
            url: 'https://example.com',
            profileDir: join(tempRoot, 'p2'),
          }),
        ).rejects.toThrow(/must target a local loopback host/);

        // 2. Auto-launched headless Chromium passes WebRTC non-proxied UDP lockdown flags
        const argsOutPath = join(tempRoot, 'spawned-args.txt');
        const fakeChromium = join(tempRoot, 'fake-chromium.sh');
        writeFileSync(
          fakeChromium,
          `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsOutPath}"\necho "DevTools listening on ws://127.0.0.1:9555/devtools/browser/webrtc" >&2\nsleep 5\n`,
          'utf8',
        );
        chmodSync(fakeChromium, 0o755);

        const quarantineDir = join(tempRoot, 'quarantine');
        const socket = new TestCdpSocket();
        const nativeEvents: Array<{ event: string; payload: unknown }> = [];
        const bridge = new WebBrowserBridge({
          cdpUrl: '',
          autoLaunch: true,
          chromiumBinaryPath: fakeChromium,
          profileRootDir: join(tempRoot, 'profiles'),
          quarantineRootDir: quarantineDir,
          surfaceFactory: (opts) =>
            new RemoteCdpBrowserSurface({
              ...opts,
              webSocketFactory: () => socket,
            }),
          onNativeEvent: (event, payload) => nativeEvents.push({ event, payload }),
        });

        await bridge.handleShellRequest('browser.createContentWindow', {
          url: 'https://example.com',
          profileDir: join(tempRoot, 'p3'),
        });

        const launchedArgs = readFileSync(argsOutPath, 'utf8').split('\n');
        expect(launchedArgs).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
        expect(launchedArgs).toContain('--enforce-webrtc-ip-permission-check');

        // 3. Oversized in-progress download triggers byte fuse (> 64 MiB) and unlinks quarantined partial file
        const oversizedFile = join(quarantineDir, 'guid-oversized');
        writeFileSync(oversizedFile, 'partial-bytes', 'utf8');
        expect(existsSync(oversizedFile)).toBe(true);

        socket.emitMessage({
          method: 'Browser.downloadWillBegin',
          params: {
            guid: 'guid-oversized',
            url: 'https://cdn.example.com/huge.pdf',
            suggestedFilename: 'huge.pdf',
          },
        });
        socket.emitMessage({
          method: 'Browser.downloadProgress',
          params: {
            guid: 'guid-oversized',
            state: 'inProgress',
            receivedBytes: 65 * 1024 * 1024,
            totalBytes: 128 * 1024 * 1024,
            filePath: oversizedFile,
          },
        });
        await new Promise((r) => setTimeout(r, 20));

        expect(socket.sent.some((m) => m.method === 'Browser.cancelDownload')).toBe(true);
        expect(existsSync(oversizedFile)).toBe(false);
        const finishedEvt = nativeEvents.find((e) => e.event === BROWSER_DOWNLOAD_FINISHED_EVENT);
        expect(finishedEvt?.payload).toMatchObject({
          nativeDownloadId: 'guid-oversized', path: null, savePath: null,
          url: 'https://cdn.example.com/huge.pdf',
          success: false,
          state: 'size_exceeded',
        });

        // 4. Explicit browser.cancelDownload unlinks quarantined file and cancels active CDP guid
        const rejectedFile = join(quarantineDir, 'guid-rejected');
        writeFileSync(rejectedFile, 'blocked-data', 'utf8');
        socket.emitMessage({
          method: 'Browser.downloadWillBegin',
          params: {
            guid: 'guid-rejected',
            url: 'https://cdn.example.com/blocked.pdf',
            suggestedFilename: 'blocked.pdf',
          },
        });
        const cancelRes = await bridge.handleShellRequest('browser.cancelDownload', {
          url: 'https://cdn.example.com/blocked.pdf',
          filename: 'blocked.pdf',
          savePath: rejectedFile,
        });
        expect(cancelRes).toEqual({ cancelled: true });
        expect(existsSync(rejectedFile)).toBe(false);

        await bridge.dispose();
      } finally {
        if (previousEnv === undefined) delete process.env.DS_BROWSER_CDP_URL;
        else process.env.DS_BROWSER_CDP_URL = previousEnv;
        rmSync(tempRoot, { recursive: true, force: true });
      }
    });
  });
});
