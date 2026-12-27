import { describe, expect, it, vi } from 'vitest';
import {
  REMOTE_ALLOWED_CDP_DOMAINS,
  RemoteCdpBrowserSurface,
  type BrowserScreencastFrame,
  type RemoteCdpSurfaceOptions,
} from '../src/remote-cdp-surface.ts';
import { InMemoryCdpSocket, type CdpHandler } from './support/remote-cdp-socket.ts';

type CdpOverride = (...args: Parameters<CdpHandler>) => Record<string, unknown> | undefined |
  Promise<Record<string, unknown> | undefined>;

function createHarness(customHandler?: CdpOverride, extraOptions?: Partial<RemoteCdpSurfaceOptions>) {
  const sockets: InMemoryCdpSocket[] = [];
  const tabs: Array<{ targetId: string; type: string; url: string; title: string }> = [];
  let axVersion = 1;
  let tabCounter = 1;
  let describedAttrs: string[] = ['type', 'text', 'name', 'query'];
  let describedNodeName = 'INPUT';
  let waitCounter = 0;

  const defaultHandler: CdpHandler = async (method, params, sessionId) => {
    if (customHandler) {
      const override = await customHandler(method, params, sessionId);
      if (override !== undefined) return override;
    }
    switch (method) {
      case 'Target.createTarget': {
        const targetId = `target-${tabCounter++}`;
        tabs.push({ targetId, type: 'page', url: String(params.url ?? 'about:blank'), title: 'New Tab' });
        return { targetId };
      }
      case 'Target.attachToTarget':
        return { sessionId: `cdp-sess-${String(params.targetId)}` };
      case 'Target.activateTarget':
        return {};
      case 'Target.closeTarget': {
        const idx = tabs.findIndex(t => t.targetId === params.targetId);
        if (idx >= 0) tabs.splice(idx, 1);
        return { success: true };
      }
      case 'Target.getTargets':
        return { targetInfos: tabs.map(t => ({ ...t })) };
      case 'Page.enable':
      case 'DOM.enable':
      case 'Runtime.enable':
      case 'Accessibility.enable':
      case 'Network.enable':
      case 'Log.enable':
      case 'Emulation.setDeviceMetricsOverride':
      case 'Page.navigate':
      case 'Page.reload':
      case 'Page.bringToFront':
      case 'Page.startScreencast':
      case 'Page.stopScreencast':
      case 'Page.screencastFrameAck':
      case 'Fetch.enable':
      case 'Fetch.disable':
      case 'Fetch.continueRequest':
      case 'Fetch.failRequest':
      case 'DOM.focus':
      case 'DOM.scrollIntoViewIfNeeded':
      case 'DOM.setFileInputFiles':
      case 'Input.dispatchMouseEvent':
      case 'Input.dispatchKeyEvent':
      case 'Input.insertText':
        return {};
      case 'Page.getNavigationHistory':
        return {
          currentIndex: 1,
          entries: [
            { id: 10, url: 'https://example.com/1' },
            { id: 11, url: 'https://example.com/2' },
            { id: 12, url: 'https://example.com/3' },
          ],
        };
      case 'Page.navigateToHistoryEntry':
        return {};
      case 'Accessibility.getFullAXTree':
        return {
          nodes: [
            {
              nodeId: 'root',
              role: { value: 'RootWebArea' },
              name: { value: 'Study Portal' },
              childIds: ['btn1', 'inp1', 'pwd1'],
            },
            {
              nodeId: 'btn1',
              parentId: 'root',
              role: { value: 'button' },
              name: { value: axVersion === 1 ? 'Search' : 'Search Now' },
              backendDOMNodeId: 101,
            },
            {
              nodeId: 'inp1',
              parentId: 'root',
              role: { value: 'textbox' },
              name: { value: 'Query' },
              value: { value: axVersion === 1 ? '' : 'linear algebra' },
              backendDOMNodeId: 102,
            },
            {
              nodeId: 'pwd1',
              parentId: 'root',
              role: { value: 'textbox' },
              name: { value: 'Password' },
              value: { value: 'super-secret' },
              backendDOMNodeId: 103,
            },
          ],
        };
      case 'DOMSnapshot.captureSnapshot':
        return {
          strings: ['type', 'password', 'text'],
          documents: [
            { nodes: { backendNodeId: [102, 103], attributes: [[0, 2], [0, 1]] } },
            { nodes: { backendNodeId: [], attributes: [] } },
          ],
        };
      case 'DOM.describeNode':
        if (params.backendNodeId === 103) {
          return { node: { nodeName: 'INPUT', attributes: ['type', 'password', 'name', 'pass'] } };
        }
        return { node: { nodeName: describedNodeName, attributes: describedAttrs } };
      case 'DOM.getNodeForLocation':
        return { backendNodeId: 101 };
      case 'DOM.getBoxModel':
        return { model: { content: [100, 200, 200, 200, 200, 240, 100, 240] } };
      case 'DOM.resolveNode':
        return { object: { objectId: `obj-${String(params.backendNodeId)}` } };
      case 'Runtime.callFunctionOn':
        return { result: { value: { ok: true, selected: ['opt-b'] } } };
      case 'Runtime.evaluate': {
        const expr = String(params.expression ?? '');
        if (expr.includes('__dstu_som_overlay')) return { result: { value: true } };
        if (expr.includes("document.querySelector('main, article")) {
          return {
            result: {
              value: {
                url: 'https://example.com/article',
                title: 'Linear Algebra',
                markdown: '# Linear Algebra\n\nVectors and matrices.',
              },
            },
          };
        }
        if (expr.includes('document.readyState')) return { result: { value: 'complete' } };
        if (expr.includes('querySelector')) {
          waitCounter += 1;
          return { result: { value: waitCounter >= 1 } };
        }
        if (expr.includes('innerText')) return { result: { value: true } };
        return { result: { value: null } };
      }
      case 'Page.captureScreenshot':
        return { data: 'iVBORw0KGgo=' };
      case 'Page.getLayoutMetrics':
        return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720, pageX: 0, pageY: 0 } };
      default:
        return {};
    }
  };

  const fetchImpl = (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/json/version')) {
      return new Response(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/abc' }), {
        status: 200,
      });
    }
    if (url.endsWith('/json/list')) {
      return new Response(JSON.stringify([
        { id: 'page-1', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/page-1' },
      ]), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;

  const surface = new RemoteCdpBrowserSurface({
    endpoint: 'http://127.0.0.1:9222',
    commandTimeoutMs: 500,
    webSocketFactory: () => {
      const socket = new InMemoryCdpSocket(defaultHandler);
      sockets.push(socket);
      return socket;
    },
    fetchImpl,
    ...extraOptions,
  });

  return {
    surface,
    sockets,
    setAxVersion: (v: number) => { axVersion = v; },
    setDescribedNode: (nodeName: string, attrs: string[]) => {
      describedNodeName = nodeName;
      describedAttrs = attrs;
    },
  };
}

const CREATE_OPTS = {
  url: 'https://example.com/',
  title: 'Example',
  width: 1280,
  height: 720,
  focused: true,
  profileDir: '/tmp/profile',
  initializationScript: '',
};

describe('RemoteCdpBrowserSurface', () => {
  it('connects via /json/version, reports remote mode, captures ax-cdp snapshots with redaction and line diffs', async () => {
    const { surface, sockets, setAxVersion } = createHarness();
    expect(surface.hostMode()).toBe('remote');
    expect(surface.hasContentWindow()).toBe(false);

    await surface.createContentWindow(CREATE_OPTS);
    expect(surface.hasContentWindow()).toBe(true);
    expect(sockets).toHaveLength(1);

    const first = await surface.snapshot({ interactiveOnly: true }) as Record<string, unknown>;
    expect(first.mode).toBe('ax-cdp');
    expect(first.diff).toBe(false);
    expect(String(first.text)).toContain('button "Search" [ref=e1]');
    expect(String(first.text)).toContain('textbox "Query" [ref=e2]');
    expect(String(first.text)).toContain('value="[REDACTED]"');
    expect(String(first.text)).not.toContain('super-secret');
    expect(String(first.text)).toContain('[frames/shadow_documents=1]');

    const unchangedDiff = await surface.snapshot({ interactiveOnly: true, diff: true }) as Record<string, unknown>;
    expect(unchangedDiff.diff).toBe(true);
    expect(unchangedDiff.text).toBe('(no changes)');

    setAxVersion(2);
    const changedDiff = await surface.snapshot({ interactiveOnly: true, diff: true }) as Record<string, unknown>;
    expect(changedDiff.diff).toBe(true);
    expect(String(changedDiff.text)).toContain('-   button "Search" [ref=e1]');
    expect(String(changedDiff.text)).toContain('+   button "Search Now" [ref=e1]');
    expect(String(changedDiff.text)).toContain('+   textbox "Query" value="linear algebra" [ref=e2]');

    await surface.destroyContentWindow();
    expect(surface.hasContentWindow()).toBe(false);
  });

  it('dispatches trusted mouse/key/select/upload input and strictly blocks password/OTP fields', async () => {
    const { surface, sockets, setDescribedNode } = createHarness();
    await surface.createContentWindow(CREATE_OPTS);
    await surface.snapshot({ interactiveOnly: true });

    const clickRes = await surface.click('e1', { doubleClick: true, button: 'left' });
    expect(clickRes).toEqual({ ok: true, ref: 'e1', x: 150, y: 220 });

    const typeRes = await surface.typeText('e2', 'hello', { clear: true, submit: true });
    expect(typeRes).toEqual({ ok: true, ref: 'e2', length: 5, cleared: true, submitted: true });
    const sentMethods = sockets[0]!.sent.map(m => m.method);
    expect(sentMethods).toContain('DOM.focus');
    expect(sentMethods).toContain('Input.insertText');
    expect(sentMethods).toContain('Input.dispatchKeyEvent');

    // Password ref e3 must throw structured Bridge BLOCKED password_field without typing.
    const beforeInsertCount = sockets[0]!.sent.filter(m => m.method === 'Input.insertText').length;
    await expect(surface.typeText('e3', 'secret')).rejects.toEqual({
      kind: 'Bridge',
      code: 'BLOCKED',
      message: 'password or OTP fields cannot be accessed by agent bridge',
      details: { reason: 'password_field', ref: 'e3' },
    });
    expect(sockets[0]!.sent.filter(m => m.method === 'Input.insertText')).toHaveLength(beforeInsertCount);

    // Dynamic OTP attribute check on e2 via DOM.describeNode must also block!
    setDescribedNode('INPUT', ['type', 'text', 'autocomplete', 'one-time-code']);
    await expect(surface.typeText('e2', '123456')).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
      details: { reason: 'password_field', ref: 'e2' },
    });
    await expect(surface.click('e2')).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
      details: { reason: 'password_field', ref: 'e2' },
    });

    // Reset to normal input, refresh snapshot, and test selectOption, hover, pressKey, setInputFiles, scroll.
    setDescribedNode('INPUT', ['type', 'file']);
    await surface.snapshot({ interactiveOnly: true });
    expect(await surface.hover({ ref: 'e1' })).toEqual({ ok: true, x: 150, y: 220 });
    expect(await surface.pressKey('Escape', ['Shift'])).toEqual({ ok: true, key: 'Escape', modifiers: ['Shift'] });
    expect(await surface.selectOption('e1', ['opt-b'])).toEqual({ ok: true, selected: ['opt-b'] });
    expect(await surface.setInputFiles('e2', [{ path: '/tmp/a.pdf' }])).toEqual({ ok: true, ref: 'e2', count: 1 });
    expect(await surface.scroll({ direction: 'down', amount: 300, ref: null })).toEqual({
      ok: true,
      direction: 'down',
      amount: 300,
      ref: null,
      movedPx: 0,
      scrollPercent: 0,
      atTop: true,
      atBottom: true,
    });
  });

  it('retries the inactive initial screen once after activating its own target', async () => {
    let attempts = 0;
    const { surface, sockets } = createHarness(method => {
      if (method === 'Page.startScreencast' && ++attempts === 1) throw new Error('Not attached to an active page');
      return undefined;
    });
    await surface.createContentWindow(CREATE_OPTS);
    await surface.startScreencast(() => {});
    expect(attempts).toBe(2);
    expect(sockets[0]?.sent.some(m => m.method === 'Target.activateTarget' && m.params?.targetId === 'target-1')).toBe(true);
    await surface.stopScreencast();
  });

  it('reactivates the new tab when its initial renderer was replaced during screencast migration', async () => {
    let inactive = true;
    const { surface, sockets } = createHarness((method, _args, sessionId) => {
      if (method === 'Page.startScreencast' && sessionId === 'cdp-sess-target-2' && inactive) {
        inactive = false;
        throw new Error('Not attached to an active page');
      }
      return undefined;
    });
    await surface.createContentWindow(CREATE_OPTS);
    await surface.startScreencast(() => {}, { quality: 70 });
    await surface.newTab('https://example.org/lesson');
    const commands = sockets[0]!.sent;
    const starts = commands.filter(m => m.method === 'Page.startScreencast' && m.sessionId === 'cdp-sess-target-2');
    expect(starts).toHaveLength(2);
    expect(commands[commands.indexOf(starts[1]!) - 1]).toMatchObject({
      method: 'Target.activateTarget', params: { targetId: 'target-2' },
    });
    expect(starts[1]!.params).toMatchObject({ quality: 70 });
  });

  it('does not press on a document replaced during the coordinate check', async () => {
    let release: (() => void) | undefined;
    const { surface, sockets } = createHarness(async method => {
      if (method === 'Page.getLayoutMetrics') {
        await new Promise<void>(resolve => { release = resolve; });
        return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      }
      return undefined;
    });
    await surface.createContentWindow(CREATE_OPTS);
    const press = surface.remoteInput({ type: 'mousePressed', x: 10, y: 10, button: 'left' });
    await vi.waitFor(() => expect(release).toBeDefined());
    sockets[0]!.pushServerEvent('Page.frameNavigated', {
      frame: { id: 'top', loaderId: 'replacement', url: CREATE_OPTS.url },
    }, 'cdp-sess-target-1');
    release!();
    await expect(press).rejects.toMatchObject({ code: 'BLOCKED' });
    expect(sockets[0]!.sent.some(m => m.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it.each(['tab', 'same-url', 'redirect', 'iframe'])('isolates the current selection across %s events', async mode => {
    let release: (() => void) | undefined;
    const { surface, sockets } = createHarness(async (method, args) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top' } } };
      if (method === 'Page.createIsolatedWorld') {
        expect(args.frameId).toBe('top');
        return { executionContextId: 18 };
      }
      if (method === 'Runtime.evaluate' && args.contextId === 18) {
        await new Promise<void>(resolve => { release = resolve; });
        return { result: { value: { kind: 'selection', text: 'excerpt' } } };
      }
      return undefined;
    });
    await surface.createContentWindow(CREATE_OPTS);
    const read = surface.extractContent({ selectionOnly: true });
    await vi.waitFor(() => expect(release).toBeDefined());
    if (mode === 'tab') await surface.newTab('about:blank');
    else sockets[0]!.pushServerEvent('Page.frameNavigated', {
      frame: {
        id: mode === 'iframe' ? 'child' : 'top', loaderId: 'next',
        ...(mode === 'iframe' ? { parentId: 'top' } : {}),
        url: mode === 'redirect' ? 'https://example.com/other' : CREATE_OPTS.url,
      },
    }, 'cdp-sess-target-1');
    release!();
    if (mode === 'iframe') expect(await read).toMatchObject({ kind: 'selection', text: 'excerpt' });
    else expect(await read).toBeNull();
  });

  it('captures screenshots (with optional SoM overlay), waits, extracts content, manages tabs, and collects console/network logs', async () => {
    const { surface, sockets } = createHarness();
    await surface.createContentWindow(CREATE_OPTS);
    await surface.snapshot({ interactiveOnly: true });

    const shot = await surface.screenshot({ fullPage: true, annotate: true, quality: 80 });
    expect(shot).toEqual({
      available: true,
      capability: 'browser_visible_webview_screenshot',
      mimeType: 'image/jpeg',
      dataBase64: 'iVBORw0KGgo=',
      width: 1280,
      height: 720,
      annotated: true,
    });

    const waited = await surface.waitFor({ selector: '#app', text: 'Study', loadState: 'load', timeoutMs: 500 });
    expect(waited).toMatchObject({ ok: true, matched: true });

    const extracted = await surface.extractContent({ maxChars: 1000, startIndex: 0 }) as Record<string, unknown>;
    expect(extracted.title).toBe('Linear Algebra');
    expect(String(extracted.markdown)).toContain('# Linear Algebra');

    // Tabs lifecycle
    const tab2 = await surface.newTab('https://example.org/second');
    expect(tab2.url).toBe('https://example.org/second');
    const listed = await surface.listTabs();
    expect(listed.length).toBeGreaterThanOrEqual(2);
    const switched = await surface.switchTab(listed[0]!.tabId);
    expect(switched.tabId).toBe(listed[0]!.tabId);
    expect(await surface.closeTab(tab2.tabId)).toEqual({
      closed: true,
      tabId: tab2.tabId,
      activeTabId: switched.tabId,
      remainingCount: 1,
      activeTab: switched,
    });

    // Console & Network events
    sockets[0]!.pushServerEvent('Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ value: 'Uncaught Boom' }],
    });
    sockets[0]!.pushServerEvent('Network.requestWillBeSent', {
      requestId: 'req-1',
      request: { url: 'https://api.example.com/data', method: 'GET' },
    });
    sockets[0]!.pushServerEvent('Network.responseReceived', {
      requestId: 'req-1',
      response: { status: 503, statusText: 'Service Unavailable', url: 'https://api.example.com/data' },
    });

    const errs = await surface.consoleLogs({ level: 'error', limit: 10 }) as Array<Record<string, unknown>>;
    expect(errs).toHaveLength(1);
    expect(errs[0]?.text).toBe('Uncaught Boom');

    const net = await surface.networkLogs({ statusMin: 500, limit: 10 }) as Array<Record<string, unknown>>;
    expect(net).toHaveLength(1);
    expect(net[0]?.status).toBe(503);
  });

  it('streams screencast frames with automatic Page.screencastFrameAck and forwards remoteInput', async () => {
    const { surface, sockets } = createHarness();
    await surface.createContentWindow(CREATE_OPTS);

    const frames: BrowserScreencastFrame[] = [];
    await surface.startScreencast(frame => { frames.push(frame); }, { format: 'jpeg', quality: 55 });

    sockets[0]!.pushServerEvent('Page.screencastFrame', {
      sessionId: 42,
      data: '/9j/4AAQ',
      metadata: { deviceWidth: 1024, deviceHeight: 600, timestamp: 1234.5 },
    });

    await new Promise<void>(resolve => { globalThis.setTimeout(resolve, 10); });
    expect(frames).toEqual([{
      dataBase64: '/9j/4AAQ',
      mimeType: 'image/jpeg',
      width: 1024,
      height: 600,
      sessionId: 42,
      timestamp: 1234.5,
    }]);
    expect(sockets[0]!.sent.some(m => m.method === 'Page.screencastFrameAck' && m.params?.sessionId === 42)).toBe(true);

    await surface.remoteInput({ kind: 'mouse', action: 'click', x: 50, y: 60, button: 'left' });
    await surface.remoteInput({ kind: 'wheel', x: 50, y: 60, deltaX: 0, deltaY: 120 });
    await surface.remoteInput({ kind: 'key', action: 'text', text: 'abc' });
    expect(sockets[0]!.sent.some(m => m.method === 'Input.dispatchMouseEvent' && m.params?.type === 'mouseWheel')).toBe(true);
    expect(sockets[0]!.sent.some(m => m.method === 'Input.insertText' && m.params?.text === 'abc')).toBe(true);

    await surface.stopScreencast();
    expect(sockets[0]!.sent.some(m => m.method === 'Page.stopScreencast')).toBe(true);
  });

  it('falls back to /json/list page target discovery when /json/version is unavailable', async () => {
    const surface = new RemoteCdpBrowserSurface({
      endpoint: 'http://127.0.0.1:9222',
      webSocketFactory: () => new InMemoryCdpSocket(() => ({})),
      fetchImpl: (async (input: string | URL) => {
        if (String(input).endsWith('/json/version')) return new Response('nope', { status: 404 });
        return new Response(JSON.stringify([
          { id: 'p-1', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/p-1' },
        ]), { status: 200 });
      }) as typeof globalThis.fetch,
    });
    await surface.createContentWindow(CREATE_OPTS);
    expect(surface.hasContentWindow()).toBe(true);
    const tabs = await surface.listTabs();
    expect(tabs).toEqual([{ tabId: 'p-1', url: 'https://example.com/', title: 'Example', active: true }]);
  });

  it('enforces AgentNavigationPolicy via CDP Fetch interception on SSRF redirects and blocks private URLs', async () => {
    const { surface, sockets } = createHarness();
    const blocked: Array<[string, string]> = [];
    surface.subscribe({
      pageFinished: () => undefined,
      titleChanged: () => undefined,
      navigationBlocked: (url, reason) => { blocked.push([url, reason]); },
    });
    await surface.setAgentNavigationPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });
    await surface.createContentWindow(CREATE_OPTS);

    const fetchEnable = sockets[0]!.sent.find(m => m.method === 'Fetch.enable');
    expect(fetchEnable?.params).toEqual({
      patterns: [
        { urlPattern: '*', requestStage: 'Request' },
        { urlPattern: '*', requestStage: 'Response' },
      ],
    });
    await expect(surface.navigate('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(/navigation_blocked/);

    // Simulate HTTP 302 redirect and subresource Fetch to private IP intercepted via Fetch.requestPaused
    sockets[0]!.pushServerEvent('Fetch.requestPaused', {
      requestId: 'fetch-req-ssrf',
      resourceType: 'Fetch',
      request: { url: 'http://127.0.0.1:8080/admin' },
    }, 'cdp-sess-target-1');
    sockets[0]!.pushServerEvent('Fetch.requestPaused', {
      requestId: 'fetch-req-ok',
      request: { url: 'https://example.org/docs' },
    }, 'cdp-sess-target-1');

    await new Promise<void>(resolve => { globalThis.setTimeout(resolve, 20); });
    expect(sockets[0]!.sent.some(
      m => m.method === 'Fetch.failRequest'
        && m.params?.requestId === 'fetch-req-ssrf'
        && m.params?.errorReason === 'BlockedByClient'
        && m.sessionId === 'cdp-sess-target-1',
    )).toBe(true);
    expect(sockets[0]!.sent.some(
      m => m.method === 'Fetch.continueRequest'
        && m.params?.requestId === 'fetch-req-ok'
        && m.sessionId === 'cdp-sess-target-1',
    )).toBe(true);
    expect(blocked.some(([url]) => url === 'http://127.0.0.1:8080/admin')).toBe(true);
  });

  it('isolates multi-tab events, migrates screencast on tab switch, and marks surface closed when last tab closes', async () => {
    const { surface, sockets } = createHarness();
    const frames: BrowserScreencastFrame[] = [];
    const finishedUrls: string[] = [];
    surface.subscribe({
      pageFinished: url => { finishedUrls.push(url); },
      titleChanged: () => undefined,
      navigationBlocked: () => undefined,
    });
    await surface.createContentWindow(CREATE_OPTS);
    await surface.startScreencast(frame => { frames.push(frame); }, { format: 'jpeg', quality: 65 });

    const tab2 = await surface.newTab('https://example.org/tab2');
    // Migrated screencast: stopped on target-1, started on target-2
    expect(sockets[0]!.sent.some(m => m.method === 'Page.stopScreencast' && m.sessionId === 'cdp-sess-target-1')).toBe(true);
    expect(sockets[0]!.sent.some(m => m.method === 'Page.startScreencast' && m.sessionId === 'cdp-sess-target-2')).toBe(true);

    // Events from inactive tab target-1 must be ignored, while screencastFrame still acks on target-1
    sockets[0]!.pushServerEvent('Page.frameNavigated', { frame: { url: 'https://inactive.example/' } }, 'cdp-sess-target-1');
    sockets[0]!.pushServerEvent('Page.screencastFrame', {
      sessionId: 77,
      data: 'stale-frame',
      metadata: { deviceWidth: 800, deviceHeight: 600 },
    }, 'cdp-sess-target-1');
    sockets[0]!.pushServerEvent('Page.screencastFrame', {
      sessionId: 78,
      data: 'active-frame',
      metadata: { deviceWidth: 800, deviceHeight: 600 },
    }, 'cdp-sess-target-2');

    await new Promise<void>(resolve => { globalThis.setTimeout(resolve, 20); });
    expect(finishedUrls).not.toContain('https://inactive.example/');
    expect(frames.map(f => f.dataBase64)).toEqual(['active-frame']);
    expect(sockets[0]!.sent.some(
      m => m.method === 'Page.screencastFrameAck' && m.params?.sessionId === 77 && m.sessionId === 'cdp-sess-target-1',
    )).toBe(true);

    // Close both tabs -> remainingCount === 0 sets hasContentWindow() to false
    await surface.closeTab(tab2.tabId);
    const tabs = await surface.listTabs();
    const closedLast = await surface.closeTab(tabs[0]!.tabId) as Record<string, unknown>;
    expect(closedLast.remainingCount).toBe(0);
    expect(closedLast.activeTabId).toBeNull();
    expect(surface.hasContentWindow()).toBe(false);
  });

  it('populates KEY_CODE_MAP fields on remoteInput Enter/Tab, supports scroll top/bottom, and rejects zero-area quads', async () => {
    const { surface, sockets } = createHarness(method => {
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [10, 10, 10, 10, 10, 10, 10, 10] } };
      }
      return undefined as unknown as Record<string, unknown>;
    });
    await surface.createContentWindow(CREATE_OPTS);
    await surface.snapshot({ interactiveOnly: true });

    await surface.remoteInput({ type: 'keyDown', key: 'Enter' });
    await surface.remoteInput({ kind: 'key', action: 'down', key: 'Tab' });
    const enterEvt = sockets[0]!.sent.find(m => m.method === 'Input.dispatchKeyEvent' && m.params?.key === 'Enter');
    expect(enterEvt?.params).toMatchObject({
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      text: '\r',
    });
    const tabEvt = sockets[0]!.sent.find(m => m.method === 'Input.dispatchKeyEvent' && m.params?.key === 'Tab');
    expect(tabEvt?.params).toMatchObject({
      type: 'keyDown',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9,
    });

    const scrollTopRes = await surface.scroll({ direction: 'top', amount: null, ref: null });
    expect(scrollTopRes).toEqual({
      ok: true,
      direction: 'top',
      amount: null,
      ref: null,
      movedPx: 0,
      scrollPercent: 0,
      atTop: true,
      atBottom: true,
    });
    expect(sockets[0]!.sent.some(
      m => m.method === 'Runtime.evaluate' && String(m.params?.expression).includes('window.scrollTo(0, 0)'),
    )).toBe(true);

    await expect(surface.click('e1')).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'NOT_INTERACTABLE',
    });
  });

  it('checks the scrolled document node but dispatches in viewport coordinates', async () => {
    const { surface, sockets } = createHarness(method => {
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 11, pageY: 2150, scale: 1 } };
      return undefined;
    });
    await surface.createContentWindow(CREATE_OPTS);
    await surface.remoteInput({ type: 'mousePressed', x: 158, y: 248, button: 'left', buttons: 1 });
    expect(sockets[0]!.sent.find(e => e.method === 'DOM.getNodeForLocation')?.params).toMatchObject({ x: 169, y: 2398 });
    expect(sockets[0]!.sent.find(e => e.method === 'Input.dispatchMouseEvent')?.params).toMatchObject({ x: 158, y: 248 });
  });

  it('keeps the coordinate guard closed when page geometry is missing', async () => {
    const { surface, sockets } = createHarness(method => method === 'Page.getLayoutMetrics' ? {} : undefined);
    await surface.createContentWindow(CREATE_OPTS);
    await expect(surface.clickAt(158, 248)).rejects.toMatchObject({ code: 'BLOCKED' });
    expect(sockets[0]!.sent.some(e => e.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it('blocks coordinate clickAt(x, y) when DOM.getNodeForLocation resolves a password or OTP input', async () => {
    const { surface, sockets } = createHarness(method => {
      if (method === 'DOM.getNodeForLocation') {
        return { backendNodeId: 103 };
      }
      return undefined as unknown as Record<string, unknown>;
    });
    await surface.createContentWindow(CREATE_OPTS);
    const beforeMouseCount = sockets[0]!.sent.filter(m => m.method === 'Input.dispatchMouseEvent').length;

    await expect(surface.clickAt(140, 220)).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
      details: { reason: 'password_field', x: 140, y: 220 },
    });
    expect(sockets[0]!.sent.filter(m => m.method === 'Input.dispatchMouseEvent')).toHaveLength(beforeMouseCount);
  });

  it('applies maxWidth downscaling and region cropping via Page.captureScreenshot clip', async () => {
    const { surface, sockets } = createHarness();
    await surface.createContentWindow(CREATE_OPTS);

    const scaled = await surface.screenshot({ maxWidth: 640 });
    expect(scaled).toMatchObject({ available: true, width: 640, height: 360 });
    const scaledCmd = sockets[0]!.sent.find(
      m => m.method === 'Page.captureScreenshot' && (m.params?.clip as { scale?: number } | undefined)?.scale === 0.5,
    );
    expect(scaledCmd?.params?.clip).toEqual({ x: 0, y: 0, width: 1280, height: 720, scale: 0.5 });

    const cropped = await surface.screenshot({ region: [100, 80, 500, 280], maxWidth: 200 });
    expect(cropped).toMatchObject({ available: true, width: 200, height: 100 });
    const croppedCmd = sockets[0]!.sent.filter(m => m.method === 'Page.captureScreenshot').at(-1);
    expect(croppedCmd?.params?.clip).toEqual({ x: 100, y: 80, width: 400, height: 200, scale: 0.5 });
  });

  it('handles JS dialogs with retry and highlights nodes via Overlay.highlightNode', async () => {
    let dialogAttempts = 0;
    const { surface, sockets } = createHarness(method => {
      if (method === 'Page.handleJavaScriptDialog') {
        dialogAttempts += 1;
        if (dialogAttempts === 1) throw new Error('No dialog is showing');
        return {};
      }
      return undefined as unknown as Record<string, unknown>;
    });
    await surface.createContentWindow(CREATE_OPTS);
    await surface.snapshot({ interactiveOnly: true });

    sockets[0]!.pushServerEvent('Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Confirm action?',
      url: 'https://example.com/quiz',
    }, 'cdp-sess-target-1');
    expect(surface.getPendingDialog()?.message).toBe('Confirm action?');

    const res = await surface.handleDialog({ accept: true });
    expect(res).toMatchObject({ ok: true, handled: true, accept: true });
    expect(dialogAttempts).toBe(2);
    expect(surface.getPendingDialog()).toBeNull();

    const hl = await surface.highlightNode({ ref: 'e1', durationMs: 0 });
    expect(hl).toEqual({ ok: true, backendNodeId: 101, ref: 'e1', zeroDomInjection: true });
    expect(sockets[0]!.sent.some(m => m.method === 'Overlay.highlightNode' && m.params?.backendNodeId === 101)).toBe(true);
    await surface.hideHighlight();
    expect(sockets[0]!.sent.some(m => m.method === 'Overlay.hideHighlight')).toBe(true);
  });

  it('blocks pressKey on focused sensitive input and applies visibility filter plus mode in extractContent', async () => {
    const evals: string[] = [];
    const { surface, sockets } = createHarness((method, params) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        evals.push(expr);
        if (expr.includes('activeElement')) {
          return { result: { value: { sensitive: true } } };
        }
        if (expr.includes('mode = "metadata"')) {
          return {
            result: {
              value: {
                url: 'https://example.com/paper',
                title: 'Paper',
                markdown: 'Title: Paper',
                metadata: { title: 'Paper', authors: [], doi: '10.1000/test', year: '2026', venue: '' },
              },
            },
          };
        }
      }
      return undefined as unknown as Record<string, unknown>;
    });
    await surface.createContentWindow(CREATE_OPTS);

    const beforeKeys = sockets[0]!.sent.filter(m => m.method === 'Input.dispatchKeyEvent').length;
    await expect(surface.pressKey('a')).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
      details: { reason: 'password_field', takeoverRequired: true, key: 'a' },
    });
    expect(sockets[0]!.sent.filter(m => m.method === 'Input.dispatchKeyEvent')).toHaveLength(beforeKeys);

    const article = await surface.extractContent({ maxChars: 1000 }) as Record<string, unknown>;
    expect(article.mode).toBe('article');
    const articleExpr = evals.find(e => e.includes('mode = "article"')) ?? '';
    expect(articleExpr).toContain('getComputedStyle');
    expect(articleExpr).toContain('aria-hidden');
    expect(articleExpr).toContain('getBoundingClientRect');

    const meta = await surface.extractContent({ mode: 'metadata' }) as Record<string, unknown>;
    expect(meta.mode).toBe('metadata');
    expect(meta.metadata).toMatchObject({ doi: '10.1000/test' });
  });

  it('ignores stale socket close events after reconnect and detaches listeners on closeSocket (A1-Critical-2)', async () => {
    const disconnected: string[] = [];
    const { surface, sockets } = createHarness(undefined, {
      onDisconnected: (reason) => disconnected.push(reason),
    });

    await surface.createContentWindow(CREATE_OPTS);
    const firstSocket = sockets[0]!;
    await surface.destroyContentWindow();
    await surface.createContentWindow(CREATE_OPTS);
    const secondSocket = sockets[1]!;

    expect(surface.hasContentWindow()).toBe(true);
    firstSocket.emit('close', {});
    expect(surface.hasContentWindow()).toBe(true);
    expect(disconnected).toHaveLength(0);

    secondSocket.emit('close', {});
    expect(surface.hasContentWindow()).toBe(false);
    expect(disconnected).toHaveLength(1);
  });

  it('fails closed on pressKey when activeElement check throws and forwards buttons mask in remoteInput', async () => {
    const { surface, sockets } = createHarness((method, params) => {
      if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('activeElement')) {
        throw new Error('Execution context was destroyed');
      }
      return undefined as unknown as Record<string, unknown>;
    });

    await surface.createContentWindow(CREATE_OPTS);
    await expect(surface.pressKey('a')).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
      details: { reason: 'password_check_failed', takeoverRequired: true, key: 'a' },
    });

    await surface.remoteInput({ kind: 'mouse', action: 'move', x: 120, y: 80, buttons: 1 });
    expect(
      sockets[0]!.sent.some(
        (m) => m.method === 'Input.dispatchMouseEvent' && m.params?.type === 'mouseMoved' && m.params?.buttons === 1,
      ),
    ).toBe(true);
  });

  it('enforces local access grants while hard-blocking link-local and cloud metadata targets', async () => {
    const { surface } = createHarness(undefined, {
      resolveAgentHost: async (host) => {
        if (host === 'localhost') return [{ version: 4, octets: [127, 0, 0, 1] }];
        if (host === 'campus.internal') return [{ version: 4, octets: [10, 0, 0, 5] }];
        return [{ version: 4, octets: [93, 184, 216, 34] }];
      },
    });
    await surface.setAgentNavigationPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });
    await surface.createContentWindow(CREATE_OPTS);

    const linkLocalOrigin = `http://${['169', '254', '169', '254'].join('.')}`;
    const metadataOrigin = `http://${['metadata', 'google', 'internal'].join('.')}`;
    await expect(surface.grantLocalAccess(linkLocalOrigin, 'local')).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
    });
    await expect(surface.grantLocalAccess(metadataOrigin, 'local')).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
    });

    await expect(surface.navigate('http://localhost:5173/app')).rejects.toThrow(/navigation_blocked/);

    await surface.grantLocalAccess('http://localhost:5173', 'loopback');
    await expect(surface.navigate('http://localhost:5173/app')).resolves.toBeUndefined();

    expect(await surface.revokeLocalAccess('http://localhost:5173')).toBe(true);
    await expect(surface.navigate('http://localhost:5173/app')).rejects.toThrow(/navigation_blocked/);
  });

  it('supports verifyRefSemantics, hasNewModalDialog, captureRegion, and getNodeForLocation', async () => {
    const { surface } = createHarness((method, params) => {
      if (method === 'Accessibility.getPartialAXTree') {
        return { nodes: [{ nodeId: 'ax1', backendDOMNodeId: 101, role: { value: 'button' }, name: { value: 'Submit' } }] };
      }
      if (method === 'DOM.getNodeForLocation') return { backendNodeId: 101, nodeId: 9 };
      if (method === 'DOM.describeNode') return { node: { nodeName: 'BUTTON', attributes: ['aria-label', 'Submit'] } };
      if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('role="dialog"')) {
        return { result: { value: [{ role: 'dialog', label: 'Confirm' }] } };
      }
      if (method === 'Page.captureScreenshot') return { data: 'iVBORw0KGgo=' };
      return undefined as unknown as Record<string, unknown>;
    });

    await surface.createContentWindow(CREATE_OPTS);
    await surface.snapshot({ interactiveOnly: true });

    expect(
      await surface.verifyRefSemantics({ ref: 'e1', expectedRole: 'button', expectedName: 'Submit' }),
    ).toMatchObject({ ok: true, ref: 'e1', actualRole: 'button', actualName: 'Submit' });

    await expect(
      surface.verifyRefSemantics({ ref: 'e1', expectedRole: 'button', expectedName: 'Delete' }),
    ).rejects.toMatchObject({ kind: 'Bridge', code: 'STALE_SEMANTIC_TARGET' });

    expect(await surface.hasNewModalDialog(0)).toMatchObject({ hasNewModal: true, currentCount: 1 });
    expect(await surface.captureRegion({ x: 5, y: 10, width: 120, height: 60 }, { maxWidth: 120 })).toMatchObject({
      available: true,
      width: 120,
      height: 60,
    });
    expect(await surface.getNodeForLocation(20, 30)).toMatchObject({
      found: true,
      backendDOMNodeId: 101,
      tagName: 'button',
    });
  });

  it('recursively enables Target.setAutoAttach, skips Fetch.enable on dedicated WebWorkers without tripping main session, terminates failing ServiceWorker/SharedWorker via worker fallbacks, and adopts _blank popups', async () => {
    const blocked: Array<[string, string]> = [];
    const openedTabs: Array<{ tabId: string; url: string; title?: string | null; openerTabId?: string | null }> = [];
    const { surface, sockets } = createHarness((method, params, sessionId) => {
      if (method === 'Fetch.enable' && (sessionId === 'dedicated-worker-sess' || sessionId === 'bad-sw-sess' || sessionId === 'bad-shared-sess')) {
        throw new Error('Fetch domain unavailable');
      }
      if (method === 'Target.closeTarget' && (params?.targetId === 'bad-sw-target' || params?.targetId === 'bad-shared-target')) {
        throw new Error('Not supported for worker target');
      }
      return undefined as unknown as Record<string, unknown>;
    });

    surface.subscribe({
      pageFinished: () => undefined,
      titleChanged: () => undefined,
      navigationBlocked: (url, reason) => { blocked.push([url, reason]); },
      tabOpened: (payload) => { openedTabs.push(payload); },
    });

    await surface.setAgentNavigationPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });
    await surface.createContentWindow(CREATE_OPTS);

    const sock = sockets[0]!;
    // Browser-level and active Page-level sessions both receive Target.setAutoAttach
    expect(
      sock.sent.some(
        (m) =>
          m.method === 'Target.setAutoAttach' &&
          m.sessionId === undefined &&
          m.params?.autoAttach === true &&
          m.params?.waitForDebuggerOnStart === true &&
          m.params?.flatten === true,
      ),
    ).toBe(true);
    expect(
      sock.sent.some(
        (m) => m.method === 'Target.setAutoAttach' && m.sessionId === 'cdp-sess-target-1',
      ),
    ).toBe(true);

    // Attach Service Worker & cross-origin OOPIF paused on start
    sock.pushServerEvent('Target.attachedToTarget', {
      sessionId: 'sw-sess-1',
      waitingForDebugger: true,
      targetInfo: { targetId: 'sw-target-1', type: 'service_worker', url: 'https://example.com/sw.js' },
    });
    sock.pushServerEvent('Target.attachedToTarget', {
      sessionId: 'oopif-sess-1',
      waitingForDebugger: true,
      targetInfo: { targetId: 'oopif-target-1', type: 'iframe', url: 'https://player.example.org/embed' },
    }, 'cdp-sess-target-1');

    await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 25); });

    const swFetchIdx = sock.sent.findIndex((m) => m.method === 'Fetch.enable' && m.sessionId === 'sw-sess-1');
    const swResumeIdx = sock.sent.findIndex(
      (m) => m.method === 'Runtime.runIfWaitingForDebugger' && m.sessionId === 'sw-sess-1',
    );
    expect(swFetchIdx).toBeGreaterThanOrEqual(0);
    expect(swResumeIdx).toBeGreaterThan(swFetchIdx);

    expect(
      sock.sent.some((m) => m.method === 'Fetch.enable' && m.sessionId === 'oopif-sess-1'),
    ).toBe(true);
    expect(
      sock.sent.some((m) => m.method === 'Target.setAutoAttach' && m.sessionId === 'oopif-sess-1'),
    ).toBe(true);
    expect(
      sock.sent.some((m) => m.method === 'Runtime.runIfWaitingForDebugger' && m.sessionId === 'oopif-sess-1'),
    ).toBe(true);

    // Worker & OOPIF Fetch.requestPaused must go through unified evaluateUrlPolicy
    const privateHost = ['192', '168', '1', '25'].join('.');
    sock.pushServerEvent('Fetch.requestPaused', {
      requestId: 'sw-ssrf-1',
      resourceType: 'Fetch',
      request: { url: `http://${privateHost}/internal` },
    }, 'sw-sess-1');
    sock.pushServerEvent('Fetch.requestPaused', {
      requestId: 'oopif-ok-1',
      resourceType: 'Script',
      request: { url: 'https://cdn.example.org/video.js' },
    }, 'oopif-sess-1');

    await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 25); });
    expect(
      sock.sent.some(
        (m) =>
          m.method === 'Fetch.failRequest' &&
          m.sessionId === 'sw-sess-1' &&
          m.params?.requestId === 'sw-ssrf-1' &&
          m.params?.errorReason === 'BlockedByClient',
      ),
    ).toBe(true);
    expect(
      sock.sent.some(
        (m) =>
          m.method === 'Fetch.continueRequest' &&
          m.sessionId === 'oopif-sess-1' &&
          m.params?.requestId === 'oopif-ok-1',
      ),
    ).toBe(true);
    expect(blocked.some(([url]) => url.includes(privateHost))).toBe(true);

    // 1. Dedicated WebWorker (`type: 'worker'`) has no Fetch domain in Chromium CDP and its requests
    //    are intercepted by the owning Page/Frame session: must NOT call Fetch.enable or Target.closeTarget,
    //    must resume Runtime.runIfWaitingForDebugger, and must NOT brick the main session!
    sock.pushServerEvent('Target.attachedToTarget', {
      sessionId: 'dedicated-worker-sess',
      waitingForDebugger: true,
      targetInfo: { targetId: 'dedicated-worker-target', type: 'worker', url: 'https://example.com/worker.js' },
    }, 'cdp-sess-target-1');

    await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 25); });
    expect(
      sock.sent.some((m) => m.method === 'Fetch.enable' && m.sessionId === 'dedicated-worker-sess'),
    ).toBe(false);
    expect(
      sock.sent.some((m) => m.method === 'Target.closeTarget' && m.params?.targetId === 'dedicated-worker-target'),
    ).toBe(false);
    expect(
      sock.sent.some(
        (m) => m.method === 'Runtime.runIfWaitingForDebugger' && m.sessionId === 'dedicated-worker-sess',
      ),
    ).toBe(true);

    // Main session navigation continues working cleanly (fetchInterceptionFailed remained false!)
    await expect(surface.navigate('https://example.com/after-dedicated-worker')).resolves.toBeUndefined();

    // 2. ServiceWorker & SharedWorker where Fetch.enable fails AND Target.closeTarget is unsupported
    //    fall back to ServiceWorker.stopAllWorkers / Runtime.evaluate("self.close()") without bricking main session
    sock.pushServerEvent('Target.attachedToTarget', {
      sessionId: 'bad-sw-sess',
      waitingForDebugger: true,
      targetInfo: { targetId: 'bad-sw-target', type: 'service_worker', url: 'https://example.com/bad-sw.js' },
    }, 'cdp-sess-target-1');
    sock.pushServerEvent('Target.attachedToTarget', {
      sessionId: 'bad-shared-sess',
      waitingForDebugger: true,
      targetInfo: { targetId: 'bad-shared-target', type: 'shared_worker', url: 'https://example.com/bad-shared.js' },
    }, 'cdp-sess-target-1');

    await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 25); });
    expect(
      sock.sent.some((m) => m.method === 'ServiceWorker.stopAllWorkers'),
    ).toBe(true);
    expect(
      sock.sent.some(
        (m) =>
          m.method === 'Runtime.evaluate'
          && m.sessionId === 'bad-shared-sess'
          && m.params?.expression === 'self.close()',
      ),
    ).toBe(true);
    await expect(surface.navigate('https://example.com/still-healthy')).resolves.toBeUndefined();

    // Newly popped-up _blank page target is guarded, resumed, adopted into listTabs(), and emits tabOpened
    sock.pushServerEvent('Target.attachedToTarget', {
      sessionId: 'popup-sess-9',
      waitingForDebugger: true,
      targetInfo: {
        targetId: 'popup-target-9',
        type: 'page',
        url: 'https://arxiv.org/abs/2601.00001',
        title: 'ArXiv Paper',
        openerId: 'target-1',
      },
    });

    await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 25); });
    expect(openedTabs).toEqual([
      {
        tabId: 'popup-target-9',
        url: 'https://arxiv.org/abs/2601.00001',
        title: 'ArXiv Paper',
        openerTabId: 'target-1',
      },
    ]);
    const tabs = await surface.listTabs();
    expect(tabs.some((t) => t.tabId === 'popup-target-9' && t.url === 'https://arxiv.org/abs/2601.00001')).toBe(true);
  });

  it('requires a matching download identity and settles only once across command and progress replies', async () => {
    const { surface, sockets } = createHarness((method, params) => {
      if (method === 'Browser.cancelDownload' && params.guid === 'retry') throw new Error('cancel refused');
      return undefined;
    }, { quarantineDir: 'quarantine' });
    const finished: Array<[string | undefined, string | null, boolean]> = [];
    surface.subscribe({
      pageFinished: () => undefined,
      titleChanged: () => undefined,
      navigationBlocked: () => undefined,
      downloadFinished: (_url, path, success, meta) => finished.push([meta?.guid, path, success]),
    });
    await surface.createContentWindow(CREATE_OPTS);
    const socket = sockets[0]!;
    const url = 'https://example.com/paper.pdf';
    const filename = 'paper.pdf';
    const begin = (guid: string) => socket.pushServerEvent('Browser.downloadWillBegin', { guid, url, suggestedFilename: filename });
    const progress = (guid: string, state: string) => socket.pushServerEvent('Browser.downloadProgress', { guid, state });

    begin('one');
    begin('two');
    expect(await surface.cancelDownload({ url, filename })).toBe(false);
    expect(await surface.cancelDownload({ guid: 'one', savePath: 'quarantine/two' })).toBe(false);
    expect(await surface.cancelDownload({ url, savePath: 'quarantine/missing' })).toBe(false);
    expect(await surface.cancelDownload({ guid: 'two', filename: 'other.pdf' })).toBe(false);
    expect(socket.sent.filter(m => m.method === 'Browser.cancelDownload')).toHaveLength(0);
    const cancel = surface.cancelDownload({ savePath: 'quarantine/two' });
    expect(await surface.cancelDownload({ guid: 'two' })).toBe(false);
    progress('two', 'canceled');
    expect(await cancel).toBe(true);
    progress('two', 'completed');

    const tooLate = surface.cancelDownload({ guid: 'one' });
    progress('one', 'completed');
    expect(await tooLate).toBe(false);
    begin('retry');
    expect(await surface.cancelDownload({ guid: 'retry' })).toBe(false);
    progress('retry', 'completed');
    begin('pending');
    const pending = surface.cancelDownload({ guid: 'pending' });
    socket.close();
    expect(await pending).toBe(false);
    await surface.createContentWindow(CREATE_OPTS);
    sockets[1]!.pushServerEvent('Browser.downloadProgress', { guid: 'pending', state: 'canceled' });
    expect(await surface.cancelDownload({ guid: 'pending' })).toBe(false);
    expect(finished).toEqual([
      ['two', 'quarantine/two', false],
      ['one', 'quarantine/one', true],
      ['retry', 'quarantine/retry', true],
    ]);
    await surface.destroyContentWindow();
  });

  it('configures Browser.setDownloadBehavior quarantine, cancels executable downloads, and forwards PDF completions', async () => {
    const started: Array<{ url: string; filename: string; savePath?: string | null }> = [];
    const finished: Array<{ url: string; path: string | null; success: boolean; state?: string; filename?: string }> = [];
    const { surface, sockets } = createHarness(undefined, {
      quarantineDir: '/tmp/default-quarantine',
    });

    surface.subscribe({
      pageFinished: () => undefined,
      titleChanged: () => undefined,
      navigationBlocked: () => undefined,
      downloadStarted: (url, filename, savePath) => {
        started.push({ url, filename, savePath });
      },
      downloadFinished: (url, path, success, meta) => {
        finished.push({ url, path, success, state: meta?.state, filename: meta?.filename });
      },
    });

    await surface.createContentWindow(CREATE_OPTS);
    await surface.setDownloadPolicy({
      agentOwned: true,
      artifactDir: '/tmp/session-artifacts/browser-downloads',
    });

    const sock = sockets[0]!;
    const lastBehavior = sock.sent.filter((m) => m.method === 'Browser.setDownloadBehavior').at(-1);
    expect(lastBehavior?.params).toEqual({
      behavior: 'allowAndName',
      downloadPath: '/tmp/session-artifacts/browser-downloads-quarantine',
      eventsEnabled: true,
    });

    // 1. Executable download is synchronously canceled via Browser.cancelDownload
    sock.pushServerEvent('Browser.downloadWillBegin', {
      guid: 'guid-exe-1',
      url: 'https://evil.example/payload.exe',
      suggestedFilename: 'payload.exe',
    });
    sock.pushServerEvent('Browser.downloadProgress', {
      guid: 'guid-exe-1',
      state: 'canceled',
    });

    // 2. Safe PDF download emits downloadStarted and completes in quarantine directory
    sock.pushServerEvent('Browser.downloadWillBegin', {
      guid: 'guid-pdf-2',
      url: 'https://arxiv.org/pdf/2601.00001.pdf',
      suggestedFilename: '2601.00001.pdf',
    });
    sock.pushServerEvent('Browser.downloadProgress', {
      guid: 'guid-pdf-2',
      state: 'completed',
      receivedBytes: 512000,
      totalBytes: 512000,
    });

    await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 20); });

    expect(
      sock.sent.some((m) => m.method === 'Browser.cancelDownload' && m.params?.guid === 'guid-exe-1'),
    ).toBe(true);
    expect(started).toEqual([
      {
        url: 'https://arxiv.org/pdf/2601.00001.pdf',
        filename: '2601.00001.pdf',
        savePath: '/tmp/session-artifacts/browser-downloads-quarantine/guid-pdf-2',
      },
    ]);
    expect(finished).toEqual([
      {
        url: 'https://evil.example/payload.exe',
        path: null,
        success: false,
        state: 'blocked_executable',
        filename: 'payload.exe',
      },
      {
        url: 'https://arxiv.org/pdf/2601.00001.pdf',
        path: '/tmp/session-artifacts/browser-downloads-quarantine/guid-pdf-2',
        success: true,
        state: 'completed',
        filename: '2601.00001.pdf',
      },
    ]);
  });

  it('distills hidden nodes via DOMSnapshot, pierces Closed Shadow DOM, clears contenteditable via Selection, and drives ARIA comboboxes', async () => {
    const callFnDecls: string[] = [];
    let scrolledY = 360;
    let closedShadowPwdFocused = false;

    const { surface, sockets } = createHarness((method, params) => {
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: { pageY: scrolledY, clientHeight: 720 },
          cssLayoutViewport: { pageY: scrolledY, clientWidth: 1280, clientHeight: 720 },
          cssContentSize: { width: 1280, height: 2160 },
        };
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            {
              nodeId: 'root',
              role: { value: 'RootWebArea' },
              name: { value: 'LMS Editor' },
              childIds: ['visible-btn', 'hidden-btn', 'aria-combo', 'shadow-pwd'],
            },
            {
              nodeId: 'visible-btn',
              parentId: 'root',
              role: { value: 'button' },
              name: { value: 'Submit Assignment' },
              backendDOMNodeId: 201,
            },
            {
              nodeId: 'hidden-btn',
              parentId: 'root',
              role: { value: 'button' },
              name: { value: 'Hidden Ghost Trap' },
              backendDOMNodeId: 202,
            },
            {
              nodeId: 'aria-combo',
              parentId: 'root',
              role: { value: 'combobox' },
              name: { value: 'Course Section' },
              properties: [{ name: 'expanded', value: { value: false } }],
              backendDOMNodeId: 203,
            },
            {
              nodeId: 'shadow-pwd',
              parentId: 'root',
              role: { value: 'textbox' },
              name: { value: 'Token' },
              properties: [{ name: 'focused', value: { value: closedShadowPwdFocused } }],
              backendDOMNodeId: 206,
            },
          ],
        };
      }
      if (method === 'DOMSnapshot.captureSnapshot') {
        // strings table
        const strings = [
          'BUTTON', // 0
          'DIV', // 1
          'block', // 2
          'none', // 3
          'visible', // 4
          '1', // 5
          'pointer', // 6
          'auto', // 7
          'scroll', // 8
          'contenteditable', // 9
          'true', // 10
          'Custom Card Action', // 11
          'Write essay here...', // 12
        ];
        return {
          strings,
          documents: [
            {
              nodes: {
                backendNodeId: [201, 202, 203, 204, 205],
                nodeName: [0, 0, 1, 1, 1],
                attributes: [[], [], [], [], [9, 10]],
              },
              layout: {
                nodeIndex: [0, 1, 2, 3, 4],
                bounds: [
                  [20, 40, 140, 36],
                  [20, 90, 140, 36],
                  [20, 150, 200, 36],
                  [20, 210, 180, 40],
                  [20, 270, 500, 200],
                ],
                styles: [
                  [2, 4, 5, 6, 7, 4], // 201 visible button
                  [3, 4, 5, 7, 7, 4], // 202 display: none -> must be pruned!
                  [2, 4, 5, 6, 7, 4], // 203 combobox
                  [2, 4, 5, 6, 7, 4], // 204 non-ARIA cursor:pointer div -> supplemented!
                  [2, 4, 5, 7, 7, 8], // 205 contenteditable + overflow-y:scroll -> supplemented!
                ],
                text: [-1, -1, -1, 11, 12],
              },
            },
          ],
        };
      }
      if (method === 'DOM.describeNode') {
        if (params.backendNodeId === 205) {
          return { node: { nodeName: 'DIV', attributes: ['contenteditable', 'true'] } };
        }
        if (params.backendNodeId === 206 && params.pierce === true) {
          return { node: { nodeName: 'INPUT', attributes: ['type', 'password'] } };
        }
        return { node: { nodeName: 'DIV', attributes: ['role', 'combobox', 'aria-haspopup', 'listbox'] } };
      }
      if (method === 'Runtime.callFunctionOn') {
        const fnDecl = String(params.functionDeclaration ?? '');
        callFnDecls.push(fnDecl);
        if (fnDecl.includes('ARIA_COMBOBOX_FALLBACK')) {
          return { result: { value: { ok: false, code: 'ARIA_COMBOBOX_FALLBACK', expanded: false } } };
        }
        if (fnDecl.includes('selectNodeContents')) {
          return { result: { value: { mode: 'selection_ready' } } };
        }
        return { result: { value: { ok: true } } };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        if (expr.includes('[role="option"]')) {
          return {
            result: {
              value: { found: true, x: 110, y: 260, label: 'Section B', value: 'sec-b' },
            },
          };
        }
        if (expr.includes('activeElement')) {
          return { result: { value: { sensitive: false, tagName: 'CUSTOM-AUTH-WIDGET', inputType: '' } } };
        }
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel') {
        scrolledY = 720;
        return {};
      }
      return undefined as unknown as Record<string, unknown>;
    });

    await surface.createContentWindow(CREATE_OPTS);
    const snap = (await surface.snapshot({ interactiveOnly: true, selector: '#editor' })) as Record<string, unknown>;
    const sock = sockets[0]!;

    // DOM.getDocument called with pierce: true & depth: -1
    const getDocCmd = sock.sent.find((m) => m.method === 'DOM.getDocument');
    expect(getDocCmd?.params).toEqual({ depth: -1, pierce: true });

    // Full snapshot (without selector) checks telemetry header, hidden pruning, and non-ARIA supplementation
    const fullSnap = (await surface.snapshot({ interactiveOnly: true })) as Record<string, unknown>;
    const snapText = String(fullSnap.text);
    expect(snapText.split('\n')[0]).toContain('[page: scroll 25%');
    expect(fullSnap.scrollPercent).toBe(25);
    expect(snapText).toContain('button "Submit Assignment"');
    expect(snapText).not.toContain('Hidden Ghost Trap');
    expect(snapText).toContain('clickable "Custom Card Action"');
    expect(snapText).toContain('textbox "Write essay here..." scrollable');
    expect(snap.mode).toBe('ax-cdp');

    // Find contenteditable ref & combobox ref from snapshot lines
    const ceMatch = /textbox "Write essay here\.\.\." scrollable \[ref=(e\d+)\]/.exec(snapText);
    const comboMatch = /combobox "Course Section" expanded=false \[ref=(e\d+)\]/.exec(snapText);
    expect(ceMatch?.[1]).toBeTruthy();
    expect(comboMatch?.[1]).toBeTruthy();

    // Rich-text contenteditable clear uses Selection API + Backspace, NEVER textContent = ''
    await surface.typeText(ceMatch![1]!, 'Updated thesis', { clear: true });
    const clearDecl = callFnDecls.find((fn) => fn.includes('selectNodeContents')) ?? '';
    expect(clearDecl).toContain('selectNodeContents');
    expect(clearDecl).not.toContain('textContent =');
    expect(
      sock.sent.some((m) => m.method === 'Input.dispatchKeyEvent' && m.params?.key === 'Backspace'),
    ).toBe(true);

    // Two-phase ARIA combobox selectOption clicks trigger then clicks matching [role="option"]
    const comboRes = await surface.selectOption(comboMatch![1]!, ['Section B']);
    expect(comboRes).toEqual({
      ok: true,
      mode: 'aria-combobox',
      selected: ['sec-b'],
      selectedValues: ['sec-b'],
      selectedLabels: ['Section B'],
    });

    // Scroll returns movedPx and updated scrollPercent
    const scrollRes = await surface.scroll({ direction: 'down', amount: 360, ref: null });
    expect(scrollRes).toEqual({
      ok: true,
      direction: 'down',
      amount: 360,
      ref: null,
      movedPx: 360,
      scrollPercent: 50,
      atTop: false,
      atBottom: false,
    });

    // Closed Shadow DOM focused password input is blocked on pressKey via pierce: true
    closedShadowPwdFocused = true;
    await expect(surface.pressKey('x')).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
      details: { reason: 'password_field', takeoverRequired: true, key: 'x' },
    });
  });

  it('controls HTML5 course videos (including OOPIF & SPA hash preservation) and captures clean danmaku-free video moments', async () => {
    const evaluatedExprs: Array<{ expr: string; sessionId?: string }> = [];
    let currentUrl = 'https://www.bilibili.com/video/BV1xx411c7mD?p=2';

    const { surface, sockets } = createHarness((method, params, sessionId) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        evaluatedExprs.push({ expr, sessionId });
        if (expr.includes('querySelectorAll(\'video\')')) {
          if (sessionId === 'oopif-video-sess') {
            return {
              result: {
                value: {
                  hasVideo: true,
                  score: 1200000,
                  currentTime: 125.4,
                  duration: 600,
                  paused: false,
                  playbackRate: 1.5,
                  muted: false,
                  videoWidth: 1920,
                  videoHeight: 1080,
                  rect: { x: 80, y: 60, width: 800, height: 500 },
                  contentRect: { x: 80, y: 85, width: 800, height: 450 },
                  activeCaptionText: 'Gradient descent converges to a local minimum.',
                  pageUrl: currentUrl,
                  pageTitle: 'Lecture 4: Optimization',
                },
              },
            };
          }
          return {
            result: {
              value: {
                hasVideo: false,
                pageUrl: currentUrl,
                pageTitle: 'Lecture 4: Optimization',
              },
            },
          };
        }
        return { result: { value: true } };
      }
      return undefined as unknown as Record<string, unknown>;
    });

    await surface.createContentWindow(CREATE_OPTS);
    const sock = sockets[0]!;
    sock.pushServerEvent('Target.attachedToTarget', {
      sessionId: 'oopif-video-sess',
      waitingForDebugger: false,
      targetInfo: { targetId: 'oopif-v1', type: 'iframe', url: 'https://player.bilibili.com/player.html' },
    }, 'cdp-sess-target-1');
    await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 15); });

    const inspected = (await surface.videoControl({ action: 'set_rate', playbackRate: 1.5 })) as Record<string, unknown>;
    expect(inspected).toMatchObject({
      ok: true,
      found: true,
      hasVideo: true,
      action: 'set_rate',
      currentTime: 125.4,
      duration: 600,
      playbackRate: 1.5,
      videoWidth: 1920,
      videoHeight: 1080,
      activeCaptionText: 'Gradient descent converges to a local minimum.',
      canonicalTimestampUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=125',
    });

    // Capture video moment injects clean-shot style, crops to contentRect (80, 85, 800x450), and cleans up style
    const moment = (await surface.captureVideoMoment({ quality: 85, maxWidth: 400 })) as Record<string, unknown>;
    expect(moment).toMatchObject({
      ok: true,
      hasVideo: true,
      mimeType: 'image/jpeg',
      width: 400,
      height: 225,
      currentTime: 125.4,
      activeCaptionText: 'Gradient descent converges to a local minimum.',
      canonicalTimestampUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=125',
    });
    expect(String(moment.imageDataUrl)).toMatch(/^data:image\/jpeg;base64,/);
    expect(evaluatedExprs.some((e) => e.expr.includes('__dstu_video_clean_shot_style') && e.expr.includes('appendChild'))).toBe(true);
    expect(evaluatedExprs.some((e) => e.expr.includes('__dstu_video_clean_shot_style') && e.expr.includes('st.remove()'))).toBe(true);

    // SPA hash router URL (icourse163.org) must NOT be corrupted by timestamp fragment
    currentUrl = 'https://www.icourse163.org/learn/PKU-1001#/learn/content?type=detail&id=2002';
    const moocInspect = (await surface.videoControl({ action: 'inspect' })) as Record<string, unknown>;
    expect(moocInspect.canonicalTimestampUrl).toBe(currentUrl);
  });

  it('enforces REMOTE_ALLOWED_CDP_DOMAINS in sendCdp and unified OTP/contenteditable/Shadow-DOM/occlusion guards', async () => {
    const describedByBackendId = new Map<number, Record<string, unknown>>([
      // Wrapper <div> containing a password input (must be blocked by unified depth=-1 wrapper recursion)
      [201, { nodeName: 'DIV', attributes: ['class', 'pwd-wrap'], children: [{ nodeName: 'INPUT', attributes: ['type', 'password'] }] }],
      // contenteditable OTP element
      [202, { nodeName: 'DIV', attributes: ['contenteditable', 'true', 'aria-label', '短信验证码'] }],
      // Closed Shadow DOM host containing single-char split-OTP input
      [203, { nodeName: 'DIV', attributes: ['id', 'otp-shadow'], shadowRoots: [{ nodeName: '#document-fragment', children: [{ nodeName: 'INPUT', attributes: ['type', 'text', 'maxlength', '1', 'inputmode', 'numeric'] }] }] }],
      // Benign button covered at hit-test coordinate by a password input
      [204, { nodeName: 'BUTTON', attributes: ['type', 'button'] }],
      [999, { nodeName: 'INPUT', attributes: ['type', 'password'] }],
    ]);
    let hitBackendId = 204;
    let lastIgnorePointerEventsNone: unknown;

    const { surface, sockets } = createHarness((method, params) => {
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['n1', 'n2', 'n3', 'n4'] },
            { nodeId: 'n1', parentId: 'r', role: { value: 'textbox' }, name: { value: 'Field 1' }, backendDOMNodeId: 201 },
            { nodeId: 'n2', parentId: 'r', role: { value: 'textbox' }, name: { value: 'Field 2' }, backendDOMNodeId: 202 },
            { nodeId: 'n3', parentId: 'r', role: { value: 'textbox' }, name: { value: 'Field 3' }, backendDOMNodeId: 203 },
            { nodeId: 'n4', parentId: 'r', role: { value: 'button' }, name: { value: 'Continue' }, backendDOMNodeId: 204 },
          ],
        };
      }
      if (method === 'DOMSnapshot.captureSnapshot') {
        return { strings: [], documents: [] };
      }
      if (method === 'DOM.describeNode') {
        const bid = Number(params.backendNodeId);
        return { node: describedByBackendId.get(bid) ?? { nodeName: 'DIV', attributes: [] } };
      }
      if (method === 'DOM.getNodeForLocation') {
        lastIgnorePointerEventsNone = params.ignorePointerEventsNone;
        return { backendNodeId: hitBackendId };
      }
      return undefined;
    });

    await surface.createContentWindow(CREATE_OPTS);
    const sock = sockets[0]!;

    // 1. Unified CDP domain allowlist blocks dangerous domains before sending any WS frame
    expect(REMOTE_ALLOWED_CDP_DOMAINS.has('Storage')).toBe(false);
    expect(REMOTE_ALLOWED_CDP_DOMAINS.has('Debugger')).toBe(false);
    expect(REMOTE_ALLOWED_CDP_DOMAINS.has('FileSystem')).toBe(false);
    expect(REMOTE_ALLOWED_CDP_DOMAINS.has('SystemInfo')).toBe(false);

    const sentBefore = sock.sent.length;
    const rawSend = (surface as unknown as { sendCdp: (method: string) => Promise<unknown> }).sendCdp.bind(surface);
    for (const forbidden of ['Storage.getCookies', 'SystemInfo.getInfo', 'FileSystem.getDirectory', 'Debugger.enable', 'Inspector.enable']) {
      await expect(rawSend(forbidden)).rejects.toThrow(/not whitelisted/);
    }
    expect(sock.sent).toHaveLength(sentBefore);

    // 2. Unified password/OTP/contenteditable/Shadow-DOM guards block all three wrapped/shadow/OTP targets
    await surface.snapshot({ interactiveOnly: true });
    await expect(surface.typeText('e1', 'secret')).rejects.toMatchObject({ kind: 'Bridge', code: 'BLOCKED' });
    await expect(surface.typeText('e2', '123456')).rejects.toMatchObject({ kind: 'Bridge', code: 'BLOCKED' });
    await expect(surface.click('e3')).rejects.toMatchObject({ kind: 'Bridge', code: 'BLOCKED' });

    // 3. Unified occlusion check uses ignorePointerEventsNone=true and blocks if a password field sits at the click coordinate
    hitBackendId = 999;
    await expect(surface.click('e4')).rejects.toMatchObject({ kind: 'Bridge', code: 'BLOCKED' });
    expect(lastIgnorePointerEventsNone).toBe(true);
  });

  it('positions SoM overlays accurately on scrolled pages in both viewport and fullPage modes', async () => {
    const somScripts: string[] = [];
    const { surface } = createHarness((method, params) => {
      if (method === 'DOM.getBoxModel') {
        // DOM.getBoxModel returns viewport-relative quad [100, 200, 220, 200, 220, 240, 100, 240]
        return { model: { content: [100, 200, 220, 200, 220, 240, 100, 240] } };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        if (expr.includes('data-ds-som-overlay') && expr.includes('appendChild')) {
          somScripts.push(expr);
          return { result: { value: 1 } };
        }
      }
      return undefined;
    });

    await surface.createContentWindow(CREATE_OPTS);
    await surface.snapshot({ interactiveOnly: true });

    await surface.screenshot({ annotate: true, fullPage: false });
    await surface.screenshot({ annotate: true, fullPage: true });
    expect(somScripts).toHaveLength(2);

    const evalBoxInScrolledDom = (script: string, scrollX: number, scrollY: number) => {
      interface MiniEl {
        id: string;
        style: Record<string, string>;
        textContent: string;
        children: MiniEl[];
        parentNode: MiniEl | null;
        setAttribute(k: string, v: string): void;
        appendChild(c: MiniEl): MiniEl;
        removeChild(c: MiniEl): MiniEl;
      }
      const makeEl = (): MiniEl => ({
        id: '',
        style: {},
        textContent: '',
        children: [],
        parentNode: null,
        setAttribute() { /* noop */ },
        appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
        removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; },
      });
      const docEl = makeEl();
      const doc = { documentElement: docEl, body: makeEl(), querySelector: () => null, createElement: () => makeEl() };
      const fn = new Function('window', 'document', `return ${script};`) as (w: unknown, d: unknown) => number;
      fn({ scrollX, scrollY }, doc);
      return docEl.children[0]!.children[0]!;
    };

    // Viewport screenshot on scrolled page (scrollX=40, scrollY=300): fixed at raw viewport (100, 200)
    const vpBox = evalBoxInScrolledDom(somScripts[0]!, 40, 300);
    expect(vpBox.style.cssText).toContain('position:fixed;');
    expect(vpBox.style.left).toBe('100px');
    expect(vpBox.style.top).toBe('200px');

    // Full-page screenshot on scrolled page (scrollX=40, scrollY=300): absolute at document (140, 500)
    const fullBox = evalBoxInScrolledDom(somScripts[1]!, 40, 300);
    expect(fullBox.style.cssText).toContain('position:absolute;');
    expect(fullBox.style.left).toBe('140px');
    expect(fullBox.style.top).toBe('500px');
  });

  it('preserves numeric modifierMask in remoteInput key press without injecting spurious Shift', async () => {
    const { surface, sockets } = createHarness();
    await surface.createContentWindow(CREATE_OPTS);
    const sock = sockets[0]!;

    await surface.remoteInput({ kind: 'key', action: 'press', key: 'A', modifiers: 2 });
    const keyEvents = sock.sent.filter((m) => m.method === 'Input.dispatchKeyEvent');
    expect(keyEvents).toHaveLength(2);
    expect(keyEvents[0]?.params).toMatchObject({
      type: 'rawKeyDown',
      key: 'a',
      code: 'KeyA',
      modifiers: 2,
    });
    expect(keyEvents[0]?.params?.text).toBeUndefined();
    expect(keyEvents[1]?.params).toMatchObject({
      type: 'keyUp',
      key: 'a',
      code: 'KeyA',
      modifiers: 2,
    });
  });

  it('fails closed on Runtime.evaluate exceptionDetails and blocks password inputs inside nested OOPIFs while isolating background tab video probes', async () => {
    let throwEvalException = false;
    let nestedIframePasswordFocused = false;
    const videoProbeSessions: Array<string | undefined> = [];
    const styleSessions: Array<string | undefined> = [];

    const { surface, sockets } = createHarness((method, params, sessionId) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        if (throwEvalException) {
          return {
            result: { type: 'object', subtype: 'error', description: 'TypeError: poisoned getter' },
            exceptionDetails: {
              text: 'Uncaught',
              exception: { description: 'TypeError: poisoned getter' },
            },
          };
        }
        if (expr.includes('activeElement')) {
          if (nestedIframePasswordFocused && sessionId === 'oopif-nested-b') {
            return {
              result: {
                value: { nodeName: 'INPUT', attributes: ['type', 'password', 'name', 'mfa_pin'], splitOtpGroup: false },
              },
            };
          }
          return { result: { value: { nodeName: 'BODY', attributes: [], splitOtpGroup: false } } };
        }
        if (expr.includes("querySelectorAll('video')")) {
          videoProbeSessions.push(sessionId);
          if (sessionId === 'tab2-nested-video') {
            return {
              result: {
                value: {
                  hasVideo: true,
                  score: 900000,
                  currentTime: 30,
                  duration: 120,
                  paused: false,
                  playbackRate: 1,
                  videoWidth: 1280,
                  videoHeight: 720,
                  rect: { x: 0, y: 0, width: 640, height: 360 },
                  contentRect: { x: 0, y: 0, width: 640, height: 360 },
                  activeCaptionText: '',
                  pageUrl: 'https://example.com/lecture',
                  pageTitle: 'Lecture',
                },
              },
            };
          }
          return { result: { value: { hasVideo: false } } };
        }
        if (expr.includes('__dstu_video_clean_shot_style')) {
          styleSessions.push(sessionId);
          return { result: { value: true } };
        }
      }
      if (method === 'DOM.getNodeForLocation') {
        return { backendNodeId: 500 };
      }
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'DIV', attributes: [] } };
      }
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720, scale: 1 } };
      }
      return undefined;
    });

    await surface.createContentWindow(CREATE_OPTS);
    const sock = sockets[0]!;

    // 1. Runtime.evaluate exceptionDetails must fail closed on pressKey and clickAt
    throwEvalException = true;
    const sentBeforeException = sock.sent.length;
    await expect(surface.pressKey('a')).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
      details: expect.objectContaining({ reason: 'password_check_failed' }),
    });
    await expect(surface.clickAt(100, 120)).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
      details: expect.objectContaining({ reason: 'password_check_failed' }),
    });
    const dispatchedDuringException = sock.sent
      .slice(sentBeforeException)
      .filter((m) => m.method === 'Input.dispatchKeyEvent' || m.method === 'Input.dispatchMouseEvent');
    expect(dispatchedDuringException).toHaveLength(0);
    throwEvalException = false;

    // 2. Nested OOPIF (cdp-sess-target-1 -> oopif-outer-a -> oopif-nested-b): focused password input blocks pressKey & remoteInput
    sock.pushServerEvent('Target.attachedToTarget', {
      sessionId: 'oopif-outer-a',
      waitingForDebugger: false,
      targetInfo: { targetId: 'iframe-a', type: 'iframe', url: 'https://auth.example.org/outer' },
    }, 'cdp-sess-target-1');
    await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 15); });
    sock.pushServerEvent('Target.attachedToTarget', {
      sessionId: 'oopif-nested-b',
      waitingForDebugger: false,
      targetInfo: { targetId: 'iframe-b', type: 'iframe', url: 'https://mfa.example.org/inner' },
    }, 'oopif-outer-a');
    await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 15); });

    nestedIframePasswordFocused = true;
    const sentBeforeNested = sock.sent.length;
    await expect(surface.pressKey('5')).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
      details: expect.objectContaining({ reason: 'password_field' }),
    });
    await expect(surface.remoteInput({ kind: 'key', action: 'text', text: '5' })).rejects.toMatchObject({
      kind: 'Bridge',
      code: 'BLOCKED',
      details: expect.objectContaining({ reason: 'password_field' }),
    });
    const dispatchedDuringNested = sock.sent
      .slice(sentBeforeNested)
      .filter((m) => m.method === 'Input.dispatchKeyEvent' || m.method === 'Input.insertText');
    expect(dispatchedDuringNested).toHaveLength(0);
    nestedIframePasswordFocused = false;

    // 3. Background tab iframe isolation for videoControl & captureVideoMoment
    await surface.newTab('https://example.com/lecture');
    sock.pushServerEvent('Target.attachedToTarget', {
      sessionId: 'tab2-outer',
      waitingForDebugger: false,
      targetInfo: { targetId: 't2-if-a', type: 'iframe', url: 'https://player.example.com/outer' },
    }, 'cdp-sess-target-2');
    await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 15); });
    sock.pushServerEvent('Target.attachedToTarget', {
      sessionId: 'tab2-nested-video',
      waitingForDebugger: false,
      targetInfo: { targetId: 't2-if-b', type: 'iframe', url: 'https://player.example.com/inner' },
    }, 'tab2-outer');
    await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 15); });

    const moment = (await surface.captureVideoMoment()) as Record<string, unknown>;
    expect(moment.ok).toBe(true);
    expect(videoProbeSessions).toContain('tab2-nested-video');
    expect(videoProbeSessions).not.toContain('oopif-outer-a');
    expect(videoProbeSessions).not.toContain('oopif-nested-b');
    expect(styleSessions).toContain('tab2-nested-video');
    expect(styleSessions).not.toContain('oopif-outer-a');
    expect(styleSessions).not.toContain('oopif-nested-b');
  });

  it('redacts and blocks camelCase and digit-suffixed password/OTP fields across snapshot, click, clickAt, typeText, pressKey, setInputFiles, and remoteInput while allowing benign fields', async () => {
    const describedNodes = new Map<number, { nodeName: string; attributes: string[] }>([
      [201, { nodeName: 'INPUT', attributes: ['type', 'text', 'name', 'userPassword'] }],
      [202, { nodeName: 'INPUT', attributes: ['type', 'text', 'id', 'confirmPassword'] }],
      [203, { nodeName: 'INPUT', attributes: ['type', 'text', 'id', 'password1'] }],
      [204, { nodeName: 'INPUT', attributes: ['type', 'text', 'name', 'otpCode'] }],
      [205, { nodeName: 'INPUT', attributes: ['type', 'text', 'id', 'otp1'] }],
      [206, { nodeName: 'INPUT', attributes: ['type', 'text', 'name', 'totpCode'] }],
      [207, { nodeName: 'INPUT', attributes: ['type', 'text', 'name', 'mfaCode'] }],
      [208, { nodeName: 'INPUT', attributes: ['type', 'text', 'name', '2faCode'] }],
      [209, { nodeName: 'INPUT', attributes: ['type', 'text', 'name', 'passcode1'] }],
      [210, { nodeName: 'INPUT', attributes: ['type', 'text', 'name', 'passwd1'] }],
      [211, { nodeName: 'INPUT', attributes: ['type', 'text', 'name', 'footpath'] }],
      [212, { nodeName: 'INPUT', attributes: ['type', 'text', 'name', '2fast'] }],
    ]);

    let hitNodeId = 201;
    let activeNode: { nodeName: string; attributes: string[]; splitOtpGroup: boolean } = {
      nodeName: 'INPUT',
      attributes: ['type', 'text', 'name', 'otpCode'],
      splitOtpGroup: false,
    };

    const { surface, sockets } = createHarness((method, params) => {
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            {
              nodeId: 'root',
              role: { value: 'RootWebArea' },
              childIds: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12'],
            },
            { nodeId: 'f1', parentId: 'root', role: { value: 'textbox' }, name: { value: 'userPassword' }, value: { value: 'Hunter2!' }, backendDOMNodeId: 201 },
            { nodeId: 'f2', parentId: 'root', role: { value: 'textbox' }, name: { value: 'confirmPassword' }, value: { value: 'Hunter2!' }, backendDOMNodeId: 202 },
            { nodeId: 'f3', parentId: 'root', role: { value: 'textbox' }, name: { value: 'password1' }, value: { value: 'PassOne!' }, backendDOMNodeId: 203 },
            { nodeId: 'f4', parentId: 'root', role: { value: 'textbox' }, name: { value: 'otpCode' }, value: { value: '987654' }, backendDOMNodeId: 204 },
            { nodeId: 'f5', parentId: 'root', role: { value: 'textbox' }, name: { value: 'otp1' }, value: { value: '123456' }, backendDOMNodeId: 205 },
            { nodeId: 'f6', parentId: 'root', role: { value: 'textbox' }, name: { value: 'totpCode' }, value: { value: '654321' }, backendDOMNodeId: 206 },
            { nodeId: 'f7', parentId: 'root', role: { value: 'textbox' }, name: { value: 'mfaCode' }, value: { value: '246810' }, backendDOMNodeId: 207 },
            { nodeId: 'f8', parentId: 'root', role: { value: 'textbox' }, name: { value: '2faCode' }, value: { value: '135790' }, backendDOMNodeId: 208 },
            { nodeId: 'f9', parentId: 'root', role: { value: 'textbox' }, name: { value: 'passcode1' }, value: { value: '864209' }, backendDOMNodeId: 209 },
            { nodeId: 'f10', parentId: 'root', role: { value: 'textbox' }, name: { value: 'passwd1' }, value: { value: 'Secret99' }, backendDOMNodeId: 210 },
            { nodeId: 'f11', parentId: 'root', role: { value: 'textbox' }, name: { value: 'footpath' }, value: { value: 'River Walk' }, backendDOMNodeId: 211 },
            { nodeId: 'f12', parentId: 'root', role: { value: 'textbox' }, name: { value: '2fast' }, value: { value: 'Race Team' }, backendDOMNodeId: 212 },
          ],
        };
      }
      if (method === 'DOMSnapshot.captureSnapshot') {
        const strings = [
          '', 'input', 'type', 'text', 'name', 'id',
          'userPassword', 'confirmPassword', 'password1', 'otpCode', 'otp1',
          'totpCode', 'mfaCode', '2faCode', 'passcode1', 'passwd1', 'footpath', '2fast',
        ];
        return {
          strings,
          documents: [
            {
              nodes: {
                backendNodeId: [201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212],
                nodeName: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
                attributes: [
                  [2, 3, 4, 6],
                  [2, 3, 5, 7],
                  [2, 3, 5, 8],
                  [2, 3, 4, 9],
                  [2, 3, 5, 10],
                  [2, 3, 4, 11],
                  [2, 3, 4, 12],
                  [2, 3, 4, 13],
                  [2, 3, 4, 14],
                  [2, 3, 4, 15],
                  [2, 3, 4, 16],
                  [2, 3, 4, 17],
                ],
              },
            },
          ],
        };
      }
      if (method === 'DOM.describeNode') {
        const id = Number(params.backendNodeId);
        return { node: describedNodes.get(id) ?? { nodeName: 'DIV', attributes: [] } };
      }
      if (method === 'DOM.getNodeForLocation') {
        return { backendNodeId: hitNodeId };
      }
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720, scale: 1 } };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        if (expr.includes('activeElement')) return { result: { value: activeNode } };
        if (expr.includes('elementFromPoint')) return { result: { value: [describedNodes.get(hitNodeId)] } };
      }
      return undefined;
    });

    await surface.createContentWindow(CREATE_OPTS);
    const sock = sockets[0]!;

    // 1. Snapshot redacts every camelCase & digit-suffixed secret while leaving benign words intact
    const snap = (await surface.snapshot({ interactiveOnly: true })) as Record<string, unknown>;
    const snapText = String(snap.text);
    for (const secret of ['Hunter2!', 'PassOne!', '987654', '123456', '654321', '246810', '135790', '864209', 'Secret99']) {
      expect(snapText).not.toContain(secret);
    }
    expect(snapText).toContain('textbox "userPassword" value="[REDACTED]" [ref=e1]');
    expect(snapText).toContain('textbox "otpCode" value="[REDACTED]" [ref=e4]');
    expect(snapText).toContain('textbox "2faCode" value="[REDACTED]" [ref=e8]');
    expect(snapText).toContain('textbox "footpath" value="River Walk" [ref=e11]');
    expect(snapText).toContain('textbox "2fast" value="Race Team" [ref=e12]');

    // 2. click, typeText, and setInputFiles block camelCase/digit-suffixed refs without dispatching input
    const beforeBlocked = sock.sent.length;
    for (const ref of ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9', 'e10']) {
      await expect(surface.click(ref)).rejects.toMatchObject({ kind: 'Bridge', code: 'BLOCKED', details: { reason: 'password_field' } });
      await expect(surface.typeText(ref, 'secret')).rejects.toMatchObject({ kind: 'Bridge', code: 'BLOCKED', details: { reason: 'password_field' } });
      await expect(surface.setInputFiles(ref, [{ path: '/tmp/doc.pdf' }])).rejects.toMatchObject({ kind: 'Bridge', code: 'BLOCKED', details: { reason: 'password_field' } });
    }

    // 3. clickAt and remoteInput mouse block camelCase/digit-suffixed coordinate targets
    for (const nodeId of [201, 204, 205, 208]) {
      hitNodeId = nodeId;
      await expect(surface.clickAt(150, 220)).rejects.toMatchObject({ kind: 'Bridge', code: 'BLOCKED', details: { reason: 'password_field' } });
      await expect(surface.remoteInput({ kind: 'mouse', action: 'click', x: 150, y: 220, button: 'left' })).rejects.toMatchObject({
        kind: 'Bridge',
        code: 'BLOCKED',
        details: { reason: 'password_field' },
      });
    }

    // 4. pressKey and remoteInput key block when activeElement is a camelCase/digit-suffixed OTP/password input
    for (const attrs of [
      ['type', 'text', 'name', 'userPassword'],
      ['type', 'text', 'name', 'otpCode'],
      ['type', 'text', 'id', 'otp1'],
      ['type', 'text', 'name', '2faCode'],
    ]) {
      activeNode = { nodeName: 'INPUT', attributes: attrs, splitOtpGroup: false };
      await expect(surface.pressKey('1')).rejects.toMatchObject({ kind: 'Bridge', code: 'BLOCKED', details: { reason: 'password_field' } });
      await expect(surface.remoteInput({ kind: 'key', action: 'text', text: '1' })).rejects.toMatchObject({
        kind: 'Bridge',
        code: 'BLOCKED',
        details: { reason: 'password_field' },
      });
    }

    const dispatchedWhileBlocked = sock.sent
      .slice(beforeBlocked)
      .filter((m) =>
        m.method === 'Input.insertText'
        || m.method === 'Input.dispatchMouseEvent'
        || m.method === 'Input.dispatchKeyEvent'
        || m.method === 'DOM.setFileInputFiles',
      );
    expect(dispatchedWhileBlocked).toHaveLength(0);

    // 5. Benign fields (footpath, 2fast) remain fully interactive
    hitNodeId = 211;
    activeNode = { nodeName: 'INPUT', attributes: ['type', 'text', 'name', 'footpath'], splitOtpGroup: false };
    await expect(surface.typeText('e11', 'Trail')).resolves.toMatchObject({ ok: true, ref: 'e11' });
    await expect(surface.typeText('e12', 'Speed')).resolves.toMatchObject({ ok: true, ref: 'e12' });
    await expect(surface.pressKey('a')).resolves.toMatchObject({ ok: true, key: 'a' });
  });
});
