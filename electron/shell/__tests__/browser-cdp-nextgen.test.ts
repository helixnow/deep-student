import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  BrowserCdpSession,
  buildAxSnapshotTree,
  buildExtractContentScript,
  diffSnapshotTrees,
  isPasswordOrOtpNode,
  stripRefPrefix,
  type CdpAXNode,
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
  const webContents: CdpWebContentsLike = {
    debugger: dbg,
    isDestroyed: () => false,
    getURL: () => 'https://example.com/course/101',
    getTitle: () => 'Course 101',
  };
  const session = new BrowserCdpSession({
    webContents,
    platform: 'darwin',
    onDialog: opts.onDialog,
  });
  return { dbg, session };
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
});
