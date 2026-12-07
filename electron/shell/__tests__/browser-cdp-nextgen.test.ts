import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  BrowserCdpSession,
  CDP_MODIFIER_SHIFT,
  buildAxSnapshotTree,
  buildExtractContentScript,
  computeVideoContentRect,
  diffSnapshotTrees,
  formatPageScrollHeader,
  isPasswordOrOtpNode,
  stripRefPrefix,
  type CdpAXNode,
  type CdpDOMSnapshotResult,
  type CdpJavaScriptDialogInfo,
  type CdpWebContentsLike,
  type DebuggerLike,
} from '../browser-cdp.ts';
import { isBlockedExecutableFilename } from '../browser-protocol.ts';

interface SentCommand {
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

class MockDebugger extends EventEmitter implements DebuggerLike {
  attached = false;
  readonly commands: SentCommand[] = [];
  private readonly handler: (method: string, params?: Record<string, unknown>, sessionId?: string) => unknown;

  constructor(handler: (method: string, params?: Record<string, unknown>, sessionId?: string) => unknown) {
    super();
    this.handler = handler;
  }

  attach(_version?: string): void {
    this.attached = true;
  }

  detach(): void {
    this.attached = false;
  }

  isAttached(): boolean {
    return this.attached;
  }

  async sendCommand(method: string, commandParams?: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    this.commands.push({ method, params: commandParams, sessionId });
    return this.handler(method, commandParams, sessionId);
  }

  emitCdpEvent(method: string, params: Record<string, unknown>, sessionId = ''): void {
    this.emit('message', {}, method, params, sessionId);
  }
}

function createSession(
  handler: (method: string, params?: Record<string, unknown>, sessionId?: string) => unknown,
  opts: { onDialog?: (info: CdpJavaScriptDialogInfo) => void } = {},
) {
  const dbg = new MockDebugger(handler);
  const insertedCss: Array<{ css: string; options?: { cssOrigin?: 'author' | 'user' } }> = [];
  const removedCssKeys: string[] = [];
  const webContents: CdpWebContentsLike = {
    debugger: dbg,
    isDestroyed: () => false,
    getURL: () => 'https://example.com/course/101',
    getTitle: () => 'Course 101',
    insertCSS: async (css, options) => {
      insertedCss.push({ css, options });
      return `video-css-${insertedCss.length}`;
    },
    removeInsertedCSS: async (key) => {
      removedCssKeys.push(key);
    },
  };
  const session = new BrowserCdpSession({
    webContents,
    platform: 'darwin',
    onDialog: opts.onDialog,
  });
  return { dbg, session, insertedCss, removedCssKeys };
}

describe('browser-cdp::Lane W2 next-gen capabilities', () => {
  it('auto-accepts alert dialogs and queues confirm/prompt dialogs with 1 race retry in handleDialog', async () => {
    const seen: CdpJavaScriptDialogInfo[] = [];
    let handleAttempts = 0;
    const { dbg, session } = createSession((method) => {
      if (method === 'Page.handleJavaScriptDialog') {
        handleAttempts += 1;
        if (handleAttempts === 2) throw new Error('No dialog is showing');
      }
      return {};
    }, { onDialog: (d) => seen.push(d) });

    await session.ensureAttached();
    dbg.commands.length = 0;

    dbg.emitCdpEvent('Page.javascriptDialogOpening', {
      type: 'alert',
      message: 'Saved successfully!',
      url: 'https://example.com/course/101',
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(session.getPendingDialog()).toBeNull();
    expect(session.getLastDialog()?.autoHandled).toBe(true);
    expect(session.consumeLastDialog()?.message).toBe('Saved successfully!');
    expect(session.getLastDialog()).toBeNull();

    dbg.emitCdpEvent('Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Enter quiz code',
      defaultPrompt: 'ABC',
      url: 'https://example.com/quiz',
    });
    expect(session.getPendingDialog()?.type).toBe('prompt');
    expect(session.getPendingDialog()?.handled).toBe(false);

    const res = await session.handleDialog(true, 'QUIZ-2026');
    expect(res.handled).toBe(true);
    expect(res.accept).toBe(true);
    expect(res.retried).toBe(true);
    expect(res.dialog?.promptText).toBe('QUIZ-2026');
    expect(session.getPendingDialog()).toBeNull();
    expect(seen).toHaveLength(2);
  });

  it('strips shifting [eN] ref prefixes in diffSnapshotTrees and emits context/ordinal hints for unnamed/duplicate controls', () => {
    expect(stripRefPrefix('  [e12] button "Submit"')).toBe('  button "Submit"');
    const prev = ['[e1] heading(h1) "Syllabus"', '  [e2] button "Enroll"', '  [e3] link "Notes"'].join('\n');
    const curr = ['[e10] heading(h1) "Syllabus"', '  [e11] button "Enroll"', '  [e12] button "Download PDF"', '  [e13] link "Notes"'].join('\n');
    const diff = diffSnapshotTrees(prev, curr);
    expect(diff.unchanged).toBe(3);
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(0);
    expect(diff.tree).toContain('+   [e12] button "Download PDF"');

    const axNodes: CdpAXNode[] = [
      { nodeId: 'root', role: { type: 'role', value: 'RootWebArea' }, childIds: ['row1', 'row2', 'tb'] },
      { nodeId: 'row1', role: { type: 'role', value: 'row' }, name: { type: 'computedString', value: 'Lecture 1' }, backendDOMNodeId: 10, childIds: ['b1'] },
      { nodeId: 'b1', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: 'Open' }, backendDOMNodeId: 11 },
      { nodeId: 'row2', role: { type: 'role', value: 'row' }, name: { type: 'computedString', value: 'Lecture 2' }, backendDOMNodeId: 20, childIds: ['b2'] },
      { nodeId: 'b2', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: 'Open' }, backendDOMNodeId: 21 },
      { nodeId: 'tb', role: { type: 'role', value: 'region' }, name: { type: 'computedString', value: 'Toolbar' }, backendDOMNodeId: 30, childIds: ['iconBtn'] },
      { nodeId: 'iconBtn', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: '' }, backendDOMNodeId: 31 },
    ];
    const built = buildAxSnapshotTree({ axFrames: [{ nodes: axNodes }], domSnapshot: null, interactiveOnly: false });
    const openBtns = built.nodes.filter((n) => n.role === 'button' && n.name === 'Open');
    expect(openBtns[0]?.hint).toBe('in "Lecture 1" #1');
    expect(openBtns[1]?.hint).toBe('in "Lecture 2" #2');
    const unnamed = built.nodes.find((n) => n.role === 'button' && n.name === '');
    expect(unnamed?.hint).toBe('near "Toolbar" #1');
  });

  it('highlights and hides refs via CDP Overlay without DOM injection', async () => {
    const { dbg, session } = createSession((method) => {
      if (method === 'Accessibility.getFullAXTree') {
        return { nodes: [{ nodeId: '1', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: 'Next' }, backendDOMNodeId: 77 }] };
      }
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800 } };
      return {};
    });
    const snap = await session.snapshot();
    const ref = snap.nodes[0]!.ref;
    dbg.commands.length = 0;

    expect(await session.highlightRef(ref)).toEqual({ ok: true, ref, backendDOMNodeId: 77 });
    await session.highlightRef(ref);
    await session.hideHighlight();

    expect(dbg.commands.filter((c) => c.method === 'Overlay.enable')).toHaveLength(1);
    expect(dbg.commands.filter((c) => c.method === 'Overlay.highlightNode')).toHaveLength(2);
    expect(dbg.commands.filter((c) => c.method === 'Overlay.hideHighlight')).toHaveLength(1);
    expect(dbg.commands.some((c) => c.method === 'Runtime.evaluate')).toBe(false);
  });

  it('verifies ref semantics (STALE_SEMANTIC_TARGET on drift), detects modals, captures regions, and resolves node for location', async () => {
    let liveName = 'Save Draft';
    const fakePng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0xc8, 0x00, 0x00, 0x00, 0x64,
    ]).toString('base64');

    const { dbg, session } = createSession((method) => {
      if (method === 'Accessibility.getFullAXTree') {
        return { nodes: [{ nodeId: '1', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: 'Save Draft' }, backendDOMNodeId: 501 }] };
      }
      if (method === 'Accessibility.getPartialAXTree') {
        return { nodes: [{ nodeId: '1', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: liveName }, backendDOMNodeId: 501 }] };
      }
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800 } };
      if (method === 'Runtime.evaluate') return { result: { value: [{ role: 'alertdialog', label: 'Confirm Submit?' }] } };
      if (method === 'Page.captureScreenshot') return { data: fakePng };
      if (method === 'DOM.getNodeForLocation') return { backendNodeId: 501, nodeId: 42, frameId: 'main' };
      if (method === 'DOM.describeNode') return { node: { nodeName: 'BUTTON', attributes: ['role', 'button', 'aria-label', 'Save Draft'] } };
      if (method === 'DOM.getBoxModel') return { model: { border: [10, 20, 110, 20, 110, 60, 10, 60] } };
      return {};
    });

    const snap = await session.snapshot();
    const ref = snap.nodes[0]!.ref;
    expect((await session.verifyRefSemantics(ref, 'button', 'Save Draft')).ok).toBe(true);

    liveName = 'Delete Account';
    await expect(session.verifyRefSemantics(ref, 'button', 'Save Draft')).rejects.toMatchObject({
      data: expect.objectContaining({ code: 'STALE_SEMANTIC_TARGET' }),
    });

    const modal = await session.hasNewModalDialog(0);
    expect(modal.hasNewModal).toBe(true);
    expect(modal.currentCount).toBe(1);
    expect((await session.hasNewModalDialog(1)).hasNewModal).toBe(false);

    const shot = await session.captureRegion({ x: 10, y: 20, width: 200, height: 100 }, { quality: 100 });
    expect(shot.available).toBe(true);
    expect(dbg.commands.find((c) => c.method === 'Page.captureScreenshot')?.params?.clip).toEqual({
      x: 10, y: 20, width: 200, height: 100, scale: 1,
    });

    liveName = 'Save Draft';
    const loc = await session.getNodeForLocation(50, 40);
    expect(loc.found).toBe(true);
    expect(loc.matchedRef).toBe(ref);
    expect(loc.box).toEqual({ x: 10, y: 20, w: 100, h: 40 });
  });

  it('filters hidden elements by computed style, extracts clamped metadata, and blocks remoteInput on focused password fields', async () => {
    const articleScript = buildExtractContentScript(10_000, 0, 'article');
    expect(articleScript).toContain('isHiddenByStyle');
    expect(articleScript).toContain('getComputedStyle');
    expect(articleScript).toContain('opacity <= 0.01');
    expect(articleScript).toContain('fontSize <= 0');
    expect(articleScript).toContain('getBoundingClientRect');

    const metaScript = buildExtractContentScript(4000, 0, 'metadata');
    expect(metaScript).toContain('citation_title');
    expect(metaScript).toContain('citation_doi');
    expect(metaScript).toContain('.slice(0, 200)');

    const { dbg, session } = createSession((method) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: { nodeName: 'INPUT', attributes: ['type', 'password', 'autocomplete', 'current-password'] } } };
      }
      return {};
    });

    await expect(session.remoteInput({ type: 'insertText', text: 'demo' })).rejects.toMatchObject({
      data: expect.objectContaining({
        code: 'BLOCKED',
        details: expect.objectContaining({ reason: 'password_field', takeoverRequired: true }),
      }),
    });
    expect(dbg.commands.some((c) => c.method === 'Input.insertText')).toBe(false);
    await expect(session.remoteInput({ type: 'keyDown', key: 'a' })).rejects.toMatchObject({
      data: expect.objectContaining({
        code: 'BLOCKED',
        details: expect.objectContaining({ reason: 'password_field', takeoverRequired: true }),
      }),
    });
    expect(dbg.commands.some((c) => c.method === 'Input.dispatchKeyEvent')).toBe(false);
  });

  it('Lane F2: clips screenshot({ region }) for both tuple and rect shapes', async () => {
    const fakePng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x64, 0x00, 0x00, 0x00, 0x32,
    ]).toString('base64');
    const { dbg, session } = createSession((method) => {
      if (method === 'Page.captureScreenshot') return { data: fakePng };
      return {};
    });

    await session.screenshot({ region: [20, 40, 120, 90], quality: 100 });
    const tupleClip = dbg.commands.filter((c) => c.method === 'Page.captureScreenshot')[0]?.params?.clip;
    expect(tupleClip).toEqual({ x: 20, y: 40, width: 100, height: 50, scale: 1 });

    await session.screenshot({ region: { x: 15, y: 25, width: 80, height: 45 }, quality: 100 });
    const rectClip = dbg.commands.filter((c) => c.method === 'Page.captureScreenshot')[1]?.params?.clip;
    expect(rectClip).toEqual({ x: 15, y: 25, width: 80, height: 45, scale: 1 });
  });

  it('Lane F2: waitForStability checks MutationObserver + pendingRequests (ignoring WebSocket) + rAF layout without touching epoch/refs', async () => {
    let evalCount = 0;
    const { dbg, session } = createSession((method) => {
      if (method === 'Accessibility.getFullAXTree') {
        return { nodes: [{ nodeId: '1', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: 'Go' }, backendDOMNodeId: 10 }] };
      }
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800 } };
      if (method === 'Runtime.evaluate') {
        evalCount += 1;
        if (evalCount === 1) return { result: { value: true } };
        return { result: { value: { domQuietMs: 300, layoutQuietMs: 200, readyState: 'complete' } } };
      }
      return {};
    });

    await session.snapshot();
    const epochBefore = session.getEpoch();
    expect(session.hasRef('e1')).toBe(true);
    dbg.commands.length = 0;

    // Persistent WebSocket should NOT block stability
    dbg.emitCdpEvent('Network.requestWillBeSent', {
      requestId: 'ws-1',
      type: 'WebSocket',
      request: { url: 'wss://example.com/live', method: 'GET' },
    });
    // In-flight XHR should block stability until loadingFinished
    dbg.emitCdpEvent('Network.requestWillBeSent', {
      requestId: 'xhr-1',
      type: 'XHR',
      request: { url: 'https://example.com/api', method: 'GET' },
    });
    setTimeout(() => {
      dbg.emitCdpEvent('Network.loadingFinished', { requestId: 'xhr-1' });
    }, 30);

    const stability = await session.waitForStability({
      timeoutMs: 1_000,
      domSettleMs: 50,
      networkQuietMs: 40,
      layoutSettleMs: 50,
      pollIntervalMs: 20,
    });
    expect(stability.stable).toBe(true);
    expect(stability.timedOut).toBe(false);
    expect(stability.signals).toEqual({ domSettled: true, inflightNetworkSettled: true, layoutSettled: true });
    expect(session.getEpoch()).toBe(epochBefore);
    expect(session.hasRef('e1')).toBe(true);
    expect(dbg.commands.some((c) => c.method === 'Accessibility.getFullAXTree')).toBe(false);
    expect(dbg.commands.some((c) => c.method === 'DOMSnapshot.captureSnapshot')).toBe(false);
  });

  it('Lane F2: injects OOPIF viewport offsetX/offsetY via DOM.getFrameOwner + DOM.getBoxModel and surfaces pendingDialog on click/pressKey', async () => {
    const { dbg, session } = createSession((method, params, sessionId) => {
      if (method === 'Accessibility.getFullAXTree' && !sessionId) {
        return { nodes: [{ nodeId: 'm1', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: 'MainBtn' }, backendDOMNodeId: 100 }] };
      }
      if (method === 'Accessibility.getFullAXTree' && sessionId === 'oopif-sess-1') {
        return { nodes: [{ nodeId: 'c1', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: 'FrameBtn' }, backendDOMNodeId: 200 }] };
      }
      if (method === 'DOM.getFrameOwner' && params?.frameId === 'frame-oopif-1') {
        return { backendNodeId: 999 };
      }
      if (method === 'DOM.getBoxModel' && params?.backendNodeId === 999) {
        return { model: { content: [120, 80, 520, 80, 520, 380, 120, 380] } };
      }
      if (method === 'DOM.getBoxModel' && params?.backendNodeId === 100) {
        return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
      }
      if (method === 'DOMSnapshot.captureSnapshot') {
        return {
          strings: ['', 'BUTTON', 'block', 'visible', '1', 'pointer', 'auto'],
          documents: [{
            nodes: { backendNodeId: [200], nodeName: [1], attributes: [[]] },
            layout: { nodeIndex: [0], bounds: [[10, 20, 60, 30]], styles: [[2, 3, 4, 5, 6]], text: [0] },
          }],
        };
      }
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'BUTTON', attributes: [] } };
      }
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800 } };
      }
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
        dbg.emitCdpEvent('Page.javascriptDialogOpening', {
          type: 'confirm',
          message: 'Confirm action?',
          url: 'https://example.com/course/101',
        });
      }
      return {};
    });

    await session.ensureAttached();
    dbg.emitCdpEvent('Target.attachedToTarget', {
      sessionId: 'oopif-sess-1',
      targetInfo: { targetId: 'frame-oopif-1', type: 'iframe' },
    });

    const snap = await session.snapshot();
    const frameNode = snap.nodes.find((n) => n.name === 'FrameBtn');
    expect(frameNode?.box).toEqual({ x: 130, y: 100, w: 60, h: 30 });

    const clickRes = (await session.click({ ref: 'e1' })) as Record<string, unknown>;
    expect(clickRes.dialogOpened).toBe(true);
    expect((clickRes.jsDialog as Record<string, unknown>)?.message).toBe('Confirm action?');

    const metaScript = buildExtractContentScript(4000, 0, 'metadata');
    expect(metaScript).toContain('authors: authorsList.slice(0, 12)');
  });

  it('Lane P2: enforces CDP send() hard timeout, per-session pendingRequests cleanup, Fail-Closed password guard, Chinese/contenteditable OTP, dialog 300-char clamp, and executable download block', async () => {
    const hangDbg = new MockDebugger((method) => {
      if (method === 'Accessibility.getFullAXTree') {
        return new Promise(() => {
          // intentionally unresolved to simulate frozen renderer
        });
      }
      return {};
    });
    const hangSession = new BrowserCdpSession({
      webContents: {
        debugger: hangDbg,
        isDestroyed: () => false,
        getURL: () => 'https://example.com',
        getTitle: () => 'Hang',
      },
      commandTimeoutMs: 120,
    });
    await expect(hangSession.snapshot()).rejects.toMatchObject({
      data: expect.objectContaining({ code: 'CDP_TIMEOUT' }),
    });

    const { dbg, session } = createSession((method) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: { domQuietMs: 300, layoutQuietMs: 300, readyState: 'complete' } } };
      }
      return {};
    });
    await session.ensureAttached();
    dbg.emitCdpEvent('Network.requestWillBeSent', {
      requestId: 'main-xhr',
      type: 'XHR',
      request: { url: 'https://example.com/main', method: 'GET' },
    });
    dbg.emitCdpEvent(
      'Network.requestWillBeSent',
      {
        requestId: 'child-xhr',
        type: 'XHR',
        request: { url: 'https://example.com/sub', method: 'GET' },
      },
      'child-sess-1',
    );
    dbg.emitCdpEvent('Target.detachedFromTarget', { sessionId: 'child-sess-1' });
    const unstable = await session.waitForStability({
      timeoutMs: 120,
      domSettleMs: 20,
      networkQuietMs: 20,
      layoutSettleMs: 20,
      pollIntervalMs: 20,
    });
    expect(unstable.stable).toBe(false);
    expect(unstable.signals.inflightNetworkSettled).toBe(false);

    dbg.emitCdpEvent('Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'M'.repeat(450),
      defaultPrompt: 'P'.repeat(420),
      url: 'https://example.com',
    });
    const pending = session.getPendingDialog();
    expect(pending?.message).toHaveLength(300);
    expect(pending?.defaultPrompt).toHaveLength(300);

    expect(isPasswordOrOtpNode({ nodeName: 'INPUT', attributes: ['placeholder', '请输入短信验证码'] })).toBe(true);
    expect(isPasswordOrOtpNode({ nodeName: 'DIV', attributes: ['contenteditable', 'true', 'aria-label', '登录密码'] })).toBe(true);
    expect(isPasswordOrOtpNode({ nodeName: 'INPUT', attributes: ['aria-label', '动态口令'] })).toBe(true);
    expect(isPasswordOrOtpNode({ nodeName: 'INPUT', attributes: ['aria-label', '课程搜索'] })).toBe(false);

    const failSession = createSession((method) => {
      if (method === 'Runtime.evaluate') {
        throw new Error('Execution context was destroyed');
      }
      return {};
    }).session;
    await expect(failSession.pressKey({ key: 'a' })).rejects.toMatchObject({
      data: expect.objectContaining({
        code: 'BLOCKED',
        details: expect.objectContaining({ reason: 'password_check_failed', takeoverRequired: true }),
      }),
    });

    expect(isBlockedExecutableFilename('setup.exe')).toBe(true);
    expect(isBlockedExecutableFilename('install.DMG')).toBe(true);
    expect(isBlockedExecutableFilename('runner.sh ')).toBe(true);
    expect(isBlockedExecutableFilename('script.ps1')).toBe(true);
    expect(isBlockedExecutableFilename('lecture-notes.pdf')).toBe(false);
    expect(isBlockedExecutableFilename('slides.pptx')).toBe(false);
  });

  it('Wave 3 (Cap 2): injects [page: ...] scroll header, returns scroll telemetry, exempts <select> options, runs 2-stage ARIA combobox selectOption, guards [ELEMENT_OCCLUDED], and pierces Closed Shadow Root fields', async () => {
    expect(formatPageScrollHeader({ vw: 1280, vh: 720, scrollY: 720, scrollHeight: 2880 })).toBe(
      '[page: viewport=1280x720 scrollY=720/2880 (33%, 1.0p above, 2.0p below)]',
    );

    const selectSnapshot: CdpDOMSnapshotResult = {
      strings: ['', 'SELECT', 'OPTION', 'block', 'visible', '1', 'default', 'auto'],
      documents: [
        {
          nodes: {
            backendNodeId: [10, 11, 12, 13, 14, 15, 16],
            nodeName: [1, 2, 2, 2, 2, 2, 2],
            attributes: [[], [], [], [], [], [], []],
          },
          layout: {
            nodeIndex: [0, 1, 2, 3, 4, 5, 6],
            bounds: [
              [20, 30, 160, 32],
              [0, 0, 0, 0],
              [0, 0, 0, 0],
              [0, 0, 0, 0],
              [0, 0, 0, 0],
              [0, 0, 0, 0],
              [0, 0, 0, 0],
            ],
            styles: [
              [3, 4, 5, 6, 7],
              [3, 4, 5, 6, 7],
              [3, 4, 5, 6, 7],
              [3, 4, 5, 6, 7],
              [3, 4, 5, 6, 7],
              [3, 4, 5, 6, 7],
              [3, 4, 5, 6, 7],
            ],
            text: [0, 0, 0, 0, 0, 0, 0],
          },
        },
      ],
    };
    const selectAx: CdpAXNode[] = [
      { nodeId: 'r', role: { type: 'role', value: 'RootWebArea' }, childIds: ['sel'] },
      { nodeId: 'sel', role: { type: 'role', value: 'combobox' }, name: { type: 'computedString', value: 'Semester' }, backendDOMNodeId: 10, childIds: ['popup'] },
      { nodeId: 'popup', role: { type: 'role', value: 'MenuListPopup' }, childIds: ['o1', 'o2', 'o3', 'o4', 'o5', 'o6'] },
      { nodeId: 'o1', role: { type: 'role', value: 'option' }, name: { type: 'computedString', value: 'Fall 2024' }, backendDOMNodeId: 11 },
      { nodeId: 'o2', role: { type: 'role', value: 'option' }, name: { type: 'computedString', value: 'Spring 2025' }, backendDOMNodeId: 12 },
      { nodeId: 'o3', role: { type: 'role', value: 'option' }, name: { type: 'computedString', value: 'Fall 2025' }, backendDOMNodeId: 13 },
      { nodeId: 'o4', role: { type: 'role', value: 'option' }, name: { type: 'computedString', value: 'Spring 2026' }, backendDOMNodeId: 14 },
      { nodeId: 'o5', role: { type: 'role', value: 'option' }, name: { type: 'computedString', value: 'Summer 2026' }, backendDOMNodeId: 15 },
      { nodeId: 'o6', role: { type: 'role', value: 'option' }, name: { type: 'computedString', value: 'Fall 2026' }, backendDOMNodeId: 16 },
    ];
    const builtSelect = buildAxSnapshotTree({
      axFrames: [{ nodes: selectAx }],
      domSnapshot: selectSnapshot,
      interactiveOnly: true,
      pageScroll: { vw: 1280, vh: 720, scrollY: 360, scrollHeight: 1440 },
    });
    expect(builtSelect.tree.split('\n')[0]).toBe('[page: viewport=1280x720 scrollY=360/1440 (50%, 0.5p above, 0.5p below)]');
    expect(builtSelect.tree).toContain('options=["Fall 2024", "Spring 2025", "Fall 2025", "Spring 2026", "Summer 2026", ...+1]');
    expect(builtSelect.nodes.filter((n) => n.role === 'option')).toHaveLength(6);

    expect(
      isPasswordOrOtpNode({
        nodeName: 'CUSTOM-INPUT-HOST',
        attributes: ['id', 'field-host'],
        shadowRoots: [
          {
            nodeName: '#document-fragment',
            children: [{ nodeName: 'INPUT', attributes: ['autocomplete', 'one-time-code'] }],
          },
        ],
      }),
    ).toBe(true);

    let occludedMode = true;
    let scrollCall = 0;
    const { dbg, session } = createSession((method, params) => {
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: '1', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: 'Submit Quiz' }, backendDOMNodeId: 101 },
            { nodeId: '2', role: { type: 'role', value: 'combobox' }, name: { type: 'computedString', value: 'Model' }, backendDOMNodeId: 102 },
            { nodeId: '3', role: { type: 'role', value: 'textbox' }, name: { type: 'computedString', value: 'ShadowOtp' }, backendDOMNodeId: 103 },
          ],
        };
      }
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: { clientWidth: 1000, clientHeight: 500, pageY: 250 },
          cssContentSize: { width: 1000, height: 1500 },
        };
      }
      if (method === 'DOM.describeNode') {
        const bid = Number(params?.backendNodeId ?? 0);
        if (bid === 103) {
          return {
            node: {
              nodeName: 'CUSTOM-OTP',
              attributes: [],
              shadowRoots: [
                { nodeName: '#document-fragment', children: [{ nodeName: 'INPUT', attributes: ['autocomplete', 'one-time-code'] }] },
              ],
            },
          };
        }
        if (bid === 999) {
          return { node: { nodeName: 'DIV', attributes: ['role', 'dialog', 'aria-modal', 'true', 'aria-label', 'Modal Dialog'] } };
        }
        return { node: { nodeName: 'DIV', attributes: ['role', 'combobox', 'aria-haspopup', 'listbox'] } };
      }
      if (method === 'DOM.getBoxModel') {
        return { model: { border: [100, 100, 200, 100, 200, 140, 100, 140] } };
      }
      if (method === 'DOM.getNodeForLocation') {
        return { backendNodeId: occludedMode ? 999 : 101 };
      }
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
      }
      if (method === 'Runtime.callFunctionOn') {
        const fnDecl = String(params?.functionDeclaration ?? '');
        if (fnDecl.includes('HTMLSelectElement')) {
          return { result: { value: { ok: false, isAriaCombobox: true, alreadyExpanded: false, controlsId: 'model-popup' } } };
        }
        if (fnDecl.includes('hitEl.closest')) {
          return {
            result: {
              value: occludedMode
                ? { occluded: true, blockerTag: 'div', blockerRole: 'dialog', blockerLabel: 'Modal Dialog' }
                : { occluded: false },
            },
          };
        }
        return {};
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('role="option"')) {
          return { result: { value: { found: true, x: 160, y: 260, value: 'pro', label: 'Gemini Pro' } } };
        }
        if (expr.includes('scrollTop')) {
          scrollCall += 1;
          return {
            result: {
              value:
                scrollCall === 1
                  ? { scrollTop: 100, scrollHeight: 1500, clientHeight: 500 }
                  : { scrollTop: 500, scrollHeight: 1500, clientHeight: 500 },
            },
          };
        }
      }
      return {};
    });

    const snap = await session.snapshot();
    expect(snap.tree.split('\n')[0]).toBe('[page: viewport=1000x500 scrollY=250/1500 (25%, 0.5p above, 1.5p below)]');

    dbg.commands.length = 0;
    await expect(session.click({ ref: 'e3' })).rejects.toMatchObject({
      data: expect.objectContaining({ code: 'BLOCKED' }),
    });
    expect(dbg.commands[0]?.params?.pierce).toBe(true);
    expect(dbg.commands.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false);

    dbg.commands.length = 0;
    await expect(session.click({ ref: 'e1' })).rejects.toMatchObject({
      data: expect.objectContaining({
        code: 'ELEMENT_OCCLUDED',
        message: expect.stringContaining('[ELEMENT_OCCLUDED]'),
      }),
    });
    expect(dbg.commands.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false);

    occludedMode = false;
    const okClick = (await session.click({ ref: 'e1' })) as Record<string, unknown>;
    expect(okClick.ref).toBe('e1');

    dbg.commands.length = 0;
    const comboRes = (await session.selectOption({ ref: 'e2', values: ['Gemini Pro'] })) as Record<string, unknown>;
    expect(comboRes).toMatchObject({
      ref: 'e2',
      mode: 'aria-combobox',
      selectedValues: ['pro'],
      selectedLabels: ['Gemini Pro'],
    });
    const pressedPoints = dbg.commands
      .filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed')
      .map((c) => ({ x: c.params?.x, y: c.params?.y }));
    expect(pressedPoints).toEqual([
      { x: 150, y: 120 },
      { x: 160, y: 260 },
    ]);

    const scrollRes = (await session.scroll({ direction: 'down', amount: 400 })) as Record<string, unknown>;
    expect(scrollRes).toMatchObject({
      movedPx: 400,
      scrollPercent: 50,
      atTop: false,
      atBottom: false,
    });
  });

  it('Wave 3 (Cap 3): wakes contenteditable via center click, clears via selectAllChildren + Backspace, and splits multiline text with Shift+Enter', async () => {
    const { dbg, session } = createSession((method) => {
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: '1', role: { type: 'role', value: 'textbox' }, name: { type: 'computedString', value: 'Rich Note' }, backendDOMNodeId: 301 },
          ],
        };
      }
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800, pageY: 0 }, cssContentSize: { width: 1280, height: 800 } };
      }
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'DIV', attributes: ['contenteditable', 'true', 'class', 'ProseMirror'] } };
      }
      if (method === 'DOM.getBoxModel') {
        return { model: { border: [200, 300, 600, 300, 600, 500, 200, 500] } };
      }
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'editor-obj-1' } };
      }
      return {};
    });

    await session.snapshot();
    dbg.commands.length = 0;

    const typed = (await session.typeText({
      ref: 'e1',
      text: 'First para\nSecond para',
      clear: true,
    })) as Record<string, unknown>;
    expect(typed.richText).toBe(true);
    expect(
      dbg.commands.some(
        (c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed' && c.params?.x === 400 && c.params?.y === 400,
      ),
    ).toBe(true);
    const callFnDecls = dbg.commands
      .filter((c) => c.method === 'Runtime.callFunctionOn')
      .map((c) => String(c.params?.functionDeclaration ?? ''));
    expect(callFnDecls.some((fn) => fn.includes('selectAllChildren'))).toBe(true);
    expect(callFnDecls.some((fn) => fn.includes('textContent ='))).toBe(false);

    const insertedTexts = dbg.commands
      .filter((c) => c.method === 'Input.insertText')
      .map((c) => c.params?.text);
    expect(insertedTexts).toEqual(['First para', 'Second para']);
    expect(
      dbg.commands.some(
        (c) =>
          c.method === 'Input.dispatchKeyEvent' &&
          c.params?.type === 'keyDown' &&
          c.params?.key === 'Enter' &&
          c.params?.modifiers === CDP_MODIFIER_SHIFT,
      ),
    ).toBe(true);
  });

  it('Wave 3 (Cap 4): computes letterbox video rect, controls HTML5 video playback/captions, and hides player chrome during captureVideoMoment', async () => {
    expect(computeVideoContentRect({ x: 0, y: 0, width: 800, height: 600 }, 1920, 1080)).toEqual({
      x: 0,
      y: 75,
      width: 800,
      height: 450,
    });
    expect(computeVideoContentRect({ x: 10, y: 20, width: 1000, height: 500 }, 500, 500)).toEqual({
      x: 260,
      y: 20,
      width: 500,
      height: 500,
    });

    const evalLog: string[] = [];
    const { dbg, session, insertedCss, removedCssKeys } = createSession((method, params) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        evalLog.push(expr);
        return {
          result: {
            value: {
              hasVideo: true,
              score: 10800000,
              currentTime: 125.4,
              duration: 1800,
              paused: false,
              playbackRate: 1.25,
              muted: false,
              videoWidth: 1920,
              videoHeight: 1080,
              rect: { x: 40, y: 60, width: 800, height: 600 },
              activeCaptionText: 'Theorem 3.2: Every compact metric space is complete.',
              pageTitle: 'Topology Lecture 8',
            },
          },
        };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: 'dmlkZW8=' };
      }
      return {};
    });

    const inspected = await session.videoControl({ action: 'inspect' });
    expect(inspected).toMatchObject({
      ok: true,
      found: true,
      currentTime: 125.4,
      duration: 1800,
      activeCaptionText: 'Theorem 3.2: Every compact metric space is complete.',
      contentRect: { x: 40, y: 135, width: 800, height: 450 },
    });
    expect(evalLog[0]).toContain("tr.mode === 'showing'");
    expect(evalLog[0]).not.toContain("tr.mode === 'hidden'");

    evalLog.length = 0;
    dbg.commands.length = 0;
    const [moment, concurrentMoment] = await Promise.all([
      session.captureVideoMoment({ quality: 100 }),
      session.captureVideoMoment({ quality: 100 }),
    ]);
    expect(moment.ok).toBe(true);
    expect(concurrentMoment.ok).toBe(true);
    expect(moment.currentTime).toBe(125.4);
    expect(moment.duration).toBe(1800);
    expect(moment.activeCaptionText).toBe('Theorem 3.2: Every compact metric space is complete.');
    expect(moment.width).toBe(800);
    expect(moment.height).toBe(450);

    const shotCmd = dbg.commands.find((c) => c.method === 'Page.captureScreenshot');
    expect(shotCmd?.params?.clip).toEqual({
      x: 40,
      y: 135,
      width: 800,
      height: 450,
      scale: 1,
    });
    expect(insertedCss).toHaveLength(1);
    expect(insertedCss[0]?.options).toEqual({ cssOrigin: 'user' });
    expect(insertedCss[0]?.css).toContain('bpx-player-row-dm-wrap');
    expect(insertedCss[0]?.css).toContain('ytp-chrome-bottom');
    expect(removedCssKeys).toEqual(['video-css-1']);
  });

  it('Wave 3 (Cap 1): generates Defuddle + 5-layer MathJax/KaTeX extraction, code language fences, single-line table cells, figure/img URLs, and citation PDF/metaTags', () => {
    const articleScript = buildExtractContentScript(16_000, 0, 'article');
    expect(articleScript).toContain('getMathItemsWithin');
    expect(articleScript).toContain('.katex-html, mjx-assistive-mml');
    expect(articleScript).toContain('annotation[encoding="application/x-tex"]');
    expect(articleScript).toContain('script[type^="math/tex" i]');
    expect(articleScript).toContain("getAttribute('data-latex')");
    expect(articleScript).toContain("getAttribute('alttext')");
    expect(articleScript).toContain("tagLower === 'math'");
    expect(articleScript).toContain('wrapFencedCodeBlock');
    expect(articleScript).toContain('wrapInlineCode');
    expect(articleScript).toContain('checkVisibility');
    expect(articleScript).toContain('.line-numbers-rows, .gutter, .hljs-ln-numbers');
    expect(articleScript).toContain('renderFigure');
    expect(articleScript).toContain('new URL(trimmed, location.href).href');
    expect(articleScript).toContain('.replace(/[\\r\\n]+/g, \' \')');

    const metaScript = buildExtractContentScript(4_000, 0, 'metadata');
    expect(metaScript).toContain('citation_pdf_url');
    expect(metaScript).toContain('citation_conference_title');
    expect(metaScript).toContain('link[rel="alternate"][type="application/pdf"]');
    expect(metaScript).toContain('metaTags: metaTags');
  });

  it('F3-1: blocks Closed Shadow DOM on <div>/<span>, single-char split OTP cells, clears stale refs on main-frame navigation, and enables OOPIF domains', async () => {
    expect(
      isPasswordOrOtpNode({
        nodeName: 'DIV',
        shadowRoots: [
          {
            nodeName: '#document-fragment',
            children: [{ nodeName: 'INPUT', attributes: ['type', 'password'] }],
          },
        ],
      }),
    ).toBe(true);
    expect(
      isPasswordOrOtpNode({
        nodeName: 'INPUT',
        attributes: ['type', 'text', 'maxlength', '1', 'inputmode', 'numeric'],
      }),
    ).toBe(true);
    expect(
      isPasswordOrOtpNode({
        nodeName: 'SPAN',
        children: [{ nodeName: 'INPUT', attributes: ['maxlength', '1', 'aria-label', 'Digit 1 of 6'] }],
      }),
    ).toBe(true);
    expect(
      isPasswordOrOtpNode({
        nodeName: 'INPUT',
        attributes: ['type', 'text', 'maxlength', '20', 'aria-label', 'Search query'],
      }),
    ).toBe(false);

    const { dbg, session } = createSession((method, params) => {
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            {
              nodeId: '1',
              backendDOMNodeId: 101,
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'Go' },
            },
          ],
        };
      }
      if (method === 'Runtime.evaluate' && params?.expression === 'document.activeElement') {
        return { result: { objectId: 'closed-div-host' } };
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: { nodeName: 'DIV', attributes: ['id', 'otp-host'] } } };
      }
      if (method === 'DOM.describeNode' && params?.objectId === 'closed-div-host') {
        return {
          node: {
            nodeName: 'DIV',
            shadowRoots: [
              {
                nodeName: '#document-fragment',
                children: [{ nodeName: 'INPUT', attributes: ['maxlength', '1', 'pattern', '[0-9]*'] }],
              },
            ],
          },
        };
      }
      return {};
    });

    await session.snapshot({ interactiveOnly: true });
    expect(session.hasRef('e1')).toBe(true);

    dbg.emitCdpEvent('Target.attachedToTarget', {
      sessionId: 'oopif-sub-1',
      targetInfo: { targetId: 't-sub-1', type: 'iframe' },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(dbg.commands.some((c) => c.method === 'Page.enable' && c.sessionId === 'oopif-sub-1')).toBe(true);
    expect(dbg.commands.some((c) => c.method === 'Network.enable' && c.sessionId === 'oopif-sub-1')).toBe(true);

    dbg.emitCdpEvent('Page.frameNavigated', { frame: { id: 'main-frame' } });
    expect(session.hasRef('e1')).toBe(false);

    await expect(session.pressKey({ key: '1' })).rejects.toThrow('password/OTP');
  });
});
