/**
 * Unit tests for modularized Electron browser shell sub-modules under `electron/shell/browser/`.
 * Covers pure geometry/occlusion helpers, URL/download policies, selection context script execution,
 * bridge script builders, prototype-safe shell routing, and download quarantine enforcement.
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DownloadItem, Session, WebContents } from 'electron';
import {
  buildCallScript,
  buildSetInputFilesScript,
  buildTypeScript,
  extractBase64FilePayloads,
  extractCanonicalFilePaths,
  parseBridgeEnvelope,
} from '../shell/browser/bridge-protocol.ts';
import {
  classifyWindowOpenMode,
  extractDirectDownloadUrl,
  isBlockedExecutableFilename,
  isHttpOrHttpsUrl,
  isLoopbackOriginHost,
  sanitizeDownloadFilename,
} from '../shell/browser/browser-policy.ts';
import {
  BrowserDownloadController,
  MAX_ELECTRON_DOWNLOAD_BYTES,
} from '../shell/browser/download-controller.ts';
import {
  buildEarlyOcclusionCss,
  buildEvenOddClipPath,
  buildOcclusionScript,
  isFullSlotModalOcclusion,
  toLogicalRect,
  toRoundedLogicalBounds,
  toViewRelativeLogicalRects,
} from '../shell/browser/occlusion-scripts.ts';
import {
  DOWNLOAD_FINISHED_EVENT,
  DOWNLOAD_STARTED_EVENT,
  type BrowserSurfaceLike,
} from '../shell/browser/protocol-types.ts';
import {
  buildSelectionContextScript,
  buildSelectionLearningActionPayload,
  parseSelectionContextSnapshot,
} from '../shell/browser/selection-context-script.ts';
import { handleBrowserShellRequest } from '../shell/browser/shell-request-router.ts';
import { resolveContextMenuLabels } from '../shell/browser/text-fragment.ts';

function runSelectionScriptInDom(html: string, configureSelection: (dom: JSDOM) => void): unknown {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: 'https://example.edu/article',
  });
  configureSelection(dom);
  const runner = new Function('window', 'document', `return ${buildSelectionContextScript()};`) as (
    win: Window,
    doc: Document,
  ) => unknown;
  return runner(dom.window as unknown as Window, dom.window.document);
}

describe('browser/occlusion-scripts pure geometry & script helpers', () => {
  it('converts physical rects to logical and rounded non-negative bounds', () => {
    expect(toLogicalRect({ x: 15, y: 30, width: 101, height: 50 }, 2)).toEqual({
      x: 7.5,
      y: 15,
      width: 50.5,
      height: 25,
    });
    expect(toRoundedLogicalBounds({ x: 15, y: 29, width: -10, height: 51 }, 2)).toEqual({
      x: 8,
      y: 15,
      width: 0,
      height: 26,
    });
  });

  it('translates main-window occlusion rects into zoomed view-relative coordinates', () => {
    const viewBounds = { x: 100, y: 50, width: 800, height: 600 };
    const result = toViewRelativeLogicalRects(
      [{ x: 150, y: 100, width: 200, height: 100 }],
      viewBounds,
      1.25,
    );
    expect(result).toEqual({
      rects: [{ x: 40, y: 40, width: 160, height: 80 }],
      viewportWidth: 640,
      viewportHeight: 480,
    });

    // Invalid/non-positive zoom falls back safely to 1.
    expect(toViewRelativeLogicalRects([{ x: 120, y: 70, width: 40, height: 20 }], viewBounds, 0)).toEqual({
      rects: [{ x: 20, y: 20, width: 40, height: 20 }],
      viewportWidth: 800,
      viewportHeight: 600,
    });
  });

  it('detects full-slot Win32 modal occlusions only when both visual and input occlusions cover >=85%', () => {
    const full = [{ x: 0, y: 0, width: 850, height: 510 }];
    const small = [{ x: 10, y: 10, width: 200, height: 200 }];
    expect(isFullSlotModalOcclusion(full, full, 1000, 600)).toBe(true);
    expect(isFullSlotModalOcclusion(small, full, 1000, 600)).toBe(false);
    expect(isFullSlotModalOcclusion(full, [], 1000, 600)).toBe(false);
    expect(isFullSlotModalOcclusion([], full, 1000, 600)).toBe(false);
    expect(isFullSlotModalOcclusion(full, full, 1, 600)).toBe(false);
  });

  it('generates syntactically valid occlusion script that applies and restores DOM styles', () => {
    const dom = new JSDOM('<!doctype html><html><body style="background: rgb(255, 255, 255)">Hi</body></html>');
    const applyScript = buildOcclusionScript([{ x: 10, y: 20, width: 100, height: 40 }], 400, 300);
    const applyRunner = new Function('window', 'document', `return ${applyScript};`) as (
      w: Window,
      d: Document,
    ) => { ok: boolean; applied: boolean };
    const applied = applyRunner(dom.window as unknown as Window, dom.window.document);
    expect(applied).toEqual({ ok: true, applied: true });
    expect(dom.window.document.documentElement.style.clipPath).toBe(
      buildEvenOddClipPath(400, 300, [{ x: 10, y: 20, width: 100, height: 40 }]),
    );
    expect(dom.window.document.querySelector('[data-ds-browser-occlusion-layer]')).not.toBeNull();

    const restoreScript = buildOcclusionScript([], 400, 300);
    const restoreRunner = new Function('window', 'document', `return ${restoreScript};`) as (
      w: Window,
      d: Document,
    ) => { ok: boolean; applied: boolean };
    const restored = restoreRunner(dom.window as unknown as Window, dom.window.document);
    expect(restored).toEqual({ ok: true, applied: false });
    expect(dom.window.document.querySelector('[data-ds-browser-occlusion-layer]')).toBeNull();

    expect(buildEarlyOcclusionCss(400, 300, [{ x: 1, y: 2, width: 3, height: 4 }])).toContain('clip-path:');
    expect(buildEarlyOcclusionCss(400, 300, [])).toBe('');
  });
});

describe('browser/browser-policy pure URL, OAuth, and filename guards', () => {
  it('validates http(s) URLs and loopback hosts accurately', () => {
    expect(isHttpOrHttpsUrl('https://example.edu/path')).toBe(true);
    expect(isHttpOrHttpsUrl('http://localhost:5173')).toBe(true);
    expect(isHttpOrHttpsUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpOrHttpsUrl('file:///etc/passwd')).toBe(false);
    expect(isHttpOrHttpsUrl('tauri://localhost/index.html')).toBe(false);
    expect(isHttpOrHttpsUrl('not a url')).toBe(false);

    expect(isLoopbackOriginHost('http://localhost:3000')).toBe(true);
    expect(isLoopbackOriginHost('http://127.0.0.1:8080')).toBe(true);
    expect(isLoopbackOriginHost('http://127.42.0.1')).toBe(true);
    expect(isLoopbackOriginHost('http://[::1]:5173')).toBe(true);
    expect(isLoopbackOriginHost('localhost:8000')).toBe(true);
    expect(isLoopbackOriginHost('https://192.168.1.10')).toBe(false);
    expect(isLoopbackOriginHost('https://example.com')).toBe(false);
  });

  it('extracts direct download URLs while preserving unrelated hash parameters', () => {
    expect(extractDirectDownloadUrl('https://example.edu/a.pdf#__ds_download=1')).toBe('https://example.edu/a.pdf');
    expect(extractDirectDownloadUrl('https://example.edu/a.pdf#page=3&__ds_download=1&zoom=150')).toBe(
      'https://example.edu/a.pdf#page=3&zoom=150',
    );
    expect(extractDirectDownloadUrl('  https://example.edu/a.pdf#__ds_download=1  ')).toBe('https://example.edu/a.pdf');
    expect(extractDirectDownloadUrl('https://example.edu/a.pdf#page=3')).toBeNull();
    expect(extractDirectDownloadUrl('https://example.edu/a.pdf')).toBeNull();
  });

  it('classifies OAuth query-parameter signals as preserve_opener', () => {
    expect(
      classifyWindowOpenMode({
        url: 'https://idp.university.edu/entry?client_id=abc&state=xyz',
        frameName: '_blank',
      }),
    ).toBe('preserve_opener');
    expect(
      classifyWindowOpenMode({
        url: 'https://idp.university.edu/entry?redirect_uri=https%3A%2F%2Fapp.edu',
        frameName: '_blank',
      }),
    ).toBe('preserve_opener');
    expect(
      classifyWindowOpenMode({
        url: 'https://docs.example.edu/guide?page=2',
        frameName: '_blank',
      }),
    ).toBe('managed_tab');
  });

  it('truncates long download filenames cleanly while keeping extension and blocking executables', () => {
    const longName = `${'a'.repeat(160)}.pdf`;
    const sanitized = sanitizeDownloadFilename(longName);
    expect(sanitized.length).toBeLessThanOrEqual(120);
    expect(sanitized.endsWith('.pdf')).toBe(true);
    expect(isBlockedExecutableFilename('nested/dir/evil.SH ')).toBe(true);
    expect(isBlockedExecutableFilename('README')).toBe(false);
  });
});

describe('browser/selection-context-script execution & payload assembly', () => {
  it('returns null when selection is collapsed or empty', () => {
    const res = runSelectionScriptInDom('<p>Hello world</p>', () => {
      // Leave selection collapsed/empty.
    });
    expect(res).toBeNull();
  });

  it('extracts unique plain-text selections with surrounding prefix/suffix context', () => {
    const res = runSelectionScriptInDom(
      '<article><p>In linear algebra, the spectral theorem characterizes normal operators on finite spaces.</p></article>',
      (dom) => {
        const p = dom.window.document.querySelector('p')!;
        const textNode = p.firstChild!;
        const text = textNode.nodeValue ?? '';
        const start = text.indexOf('spectral theorem');
        const range = dom.window.document.createRange();
        range.setStart(textNode, start);
        range.setEnd(textNode, start + 'spectral theorem'.length);
        const sel = dom.window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
      },
    ) as { pageOnly: boolean; selectionMarkdown: string; exactText: string; prefix: string; suffix: string };

    expect(res.pageOnly).toBe(false);
    expect(res.exactText).toBe('spectral theorem');
    expect(res.selectionMarkdown).toBe('spectral theorem');
    expect(res.prefix).toContain('In linear algebra, the');
    expect(res.suffix).toContain('characterizes normal operators');
  });

  it('marks duplicate ambiguous passages as pageOnly=true', () => {
    const res = runSelectionScriptInDom(
      '<article><p>alpha beta gamma</p><p>alpha beta gamma</p></article>',
      (dom) => {
        const firstP = dom.window.document.querySelectorAll('p')[0]!;
        const range = dom.window.document.createRange();
        range.selectNodeContents(firstP);
        const sel = dom.window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
      },
    ) as { pageOnly: boolean; exactText: string };

    expect(res.exactText).toBe('alpha beta gamma');
    expect(res.pageOnly).toBe(true);
  });

  it('extracts lossless KaTeX annotation, GFM tables, and fenced pre blocks without gutters', () => {
    const mathRes = runSelectionScriptInDom(
      '<p>Formula <span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">E = mc^2</annotation></semantics></math></span><span class="katex-html">E=mc2</span></span> end</p>',
      (dom) => {
        const katex = dom.window.document.querySelector('.katex')!;
        const range = dom.window.document.createRange();
        range.selectNodeContents(katex);
        const sel = dom.window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
      },
    ) as { pageOnly: boolean; selectionMarkdown: string };
    expect(mathRes.pageOnly).toBe(true);
    expect(mathRes.selectionMarkdown).toBe('$E = mc^2$');

    const tableRes = runSelectionScriptInDom(
      '<div><table><tr><th>Name</th><th>Expr</th></tr><tr><td>A|B</td><td><code>`x`</code></td></tr></table></div>',
      (dom) => {
        const wrapper = dom.window.document.querySelector('div')!;
        const range = dom.window.document.createRange();
        range.selectNodeContents(wrapper);
        const sel = dom.window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
      },
    ) as { selectionMarkdown: string };
    expect(tableRes.selectionMarkdown).toContain('| Name | Expr |');
    expect(tableRes.selectionMarkdown).toContain('| --- | --- |');
    expect(tableRes.selectionMarkdown).toContain('A\\|B');
    expect(tableRes.selectionMarkdown).toContain('`` `x` ``');

    const preRes = runSelectionScriptInDom(
      '<div><pre class="language-ts"><span class="line-number">1</span><code>const fence = "```";\nreturn 1;</code></pre></div>',
      (dom) => {
        const wrapper = dom.window.document.querySelector('div')!;
        const range = dom.window.document.createRange();
        range.selectNodeContents(wrapper);
        const sel = dom.window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
      },
    ) as { selectionMarkdown: string };
    expect(preRes.selectionMarkdown).toContain('````ts');
    expect(preRes.selectionMarkdown).not.toContain('1const');
  });

  it('parses snapshots defensively and builds learning action payloads with highlightUrl fallback', () => {
    expect(parseSelectionContextSnapshot(null)).toBeNull();
    expect(parseSelectionContextSnapshot([])).toBeNull();
    expect(parseSelectionContextSnapshot({ pageOnly: true })).toBeNull();
    expect(
      parseSelectionContextSnapshot({
        pageOnly: false,
        exactText: 'theorem',
        selectionMarkdown: '$A$',
        prefix: 'pre ',
        suffix: ' post',
      }),
    ).toEqual({
      pageOnly: false,
      exactText: 'theorem',
      selectionMarkdown: '$A$',
      prefix: 'pre ',
      suffix: ' post',
    });

    const uniquePayload = buildSelectionLearningActionPayload(
      'save_to_note',
      'theorem',
      'https://example.edu/ch1',
      'Chapter 1',
      { pageOnly: false, exactText: 'theorem', selectionMarkdown: '**theorem**', prefix: 'the ', suffix: ' holds' },
    );
    expect(uniquePayload.selectionMarkdown).toBe('**theorem**');
    expect(uniquePayload.highlightUrl).toContain('#:~:text=');

    const pageOnlyPayload = buildSelectionLearningActionPayload(
      'ask_ai',
      'theorem',
      'https://example.edu/ch1',
      'Chapter 1',
      { pageOnly: true, exactText: 'theorem' },
    );
    expect(pageOnlyPayload.highlightUrl).toBe('https://example.edu/ch1');
    expect(pageOnlyPayload.selectionMarkdown).toBe('theorem');

    expect(resolveContextMenuLabels('')).toEqual(resolveContextMenuLabels('zh-HK'));
    expect(resolveContextMenuLabels('fr-FR').copy).toBe('Copy');
  });
});

describe('browser/bridge-protocol script execution & file payload extractors', () => {
  it('evaluates call, type, and setInputFiles scripts cleanly against window.__dsBrowserBridge', () => {
    const evalInWindow = (win: Record<string, unknown>, script: string) =>
      (new Function('window', `return ${script};`) as (w: Record<string, unknown>) => unknown)(win);

    // Missing bridge returns NOT_READY envelope.
    const notReadyRaw = evalInWindow({}, buildCallScript('snapshot', '{}'));
    expect(() => parseBridgeEnvelope(notReadyRaw)).toThrow('bridge error NOT_READY:');

    // Async bridge method fails deterministically with EVAL_THROW.
    const asyncRaw = evalInWindow(
      { __dsBrowserBridge: { snapshot: () => Promise.resolve({ ok: true }) } },
      buildCallScript('snapshot', '{}'),
    );
    expect(() => parseBridgeEnvelope(asyncRaw)).toThrow('async bridge methods are not supported');

    // Sync type & setInputFiles unwrap cleanly.
    const typeRaw = evalInWindow(
      {
        __dsBrowserBridge: {
          type: (ref: string, text: string, opts: { clear?: boolean }) => ({
            ok: true,
            v: 1,
            epoch: 1,
            data: { ref, text, opts },
          }),
        },
      },
      buildTypeScript(JSON.stringify(['e1', 'hello', { clear: true }])),
    );
    expect(parseBridgeEnvelope(typeRaw)).toEqual({ ref: 'e1', text: 'hello', opts: { clear: true } });

    const filesRaw = evalInWindow(
      {
        __dsBrowserBridge: {
          setInputFiles: (ref: string, files: unknown) => ({
            ok: true,
            v: 1,
            epoch: 1,
            data: { ref, files },
          }),
        },
      },
      buildSetInputFilesScript(JSON.stringify(['e2', ['/tmp/a.txt']])),
    );
    expect(parseBridgeEnvelope(filesRaw)).toEqual({ ref: 'e2', files: ['/tmp/a.txt'] });
  });

  it('extracts canonical file paths and base64 file payloads with strict validation', () => {
    expect(extractCanonicalFilePaths(['/a.pdf', { path: '/b.png' }])).toEqual(['/a.pdf', '/b.png']);
    expect(extractCanonicalFilePaths([])).toBeNull();
    expect(extractCanonicalFilePaths(['/a.pdf', { path: '   ' }])).toBeNull();
    expect(extractCanonicalFilePaths([{ name: 'a.txt', base64: 'YQ==' }])).toBeNull();

    expect(
      extractBase64FilePayloads([
        { name: 'a.txt', base64: 'YQ==', mimeType: 'text/plain', lastModified: 1700000000000 },
        { name: 'b.bin', base64: 'AQI=', mimeType: '', lastModified: Number.NaN },
      ]),
    ).toEqual([
      { name: 'a.txt', base64: 'YQ==', mimeType: 'text/plain', lastModified: 1700000000000 },
      { name: 'b.bin', base64: 'AQI=' },
    ]);
    expect(extractBase64FilePayloads([{ name: 'a.txt' }])).toBeNull();
  });
});

describe('browser/shell-request-router prototype safety & validation', () => {
  const minimalSurface = {
    videoControl: vi.fn(async () => ({ ok: true })),
    captureVideoMoment: vi.fn(async () => ({ ok: true })),
    waitForStability: vi.fn(async () => ({ stable: true, timedOut: false, elapsedMs: 10, signals: { domSettled: true, inflightNetworkSettled: true, layoutSettled: true } })),
    extractContent: vi.fn(async () => ({ content: '' })),
  } as unknown as BrowserSurfaceLike;

  it('rejects Object.prototype property names as unknown shell ops', async () => {
    for (const op of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      await expect(handleBrowserShellRequest(minimalSurface, op, {})).rejects.toThrow(`unknown shell op: ${op}`);
    }
  });

  it('validates videoControl and extractContent arguments strictly', async () => {
    await expect(
      handleBrowserShellRequest(minimalSurface, 'browser.videoControl', { action: 'seek' }),
    ).rejects.toThrow('timeSec must be a finite number for seek');
    await expect(
      handleBrowserShellRequest(minimalSurface, 'browser.videoControl', { action: 'set_rate' }),
    ).rejects.toThrow('playbackRate must be a finite number for set_rate');
    await expect(
      handleBrowserShellRequest(minimalSurface, 'browser.videoControl', { action: 'rewind' }),
    ).rejects.toThrow('action must be inspect, seek, set_rate, toggle_play, play, or pause');
    await expect(
      handleBrowserShellRequest(minimalSurface, 'browser.extractContent', { mode: 'raw' }),
    ).rejects.toThrow('mode must be article, table, list, formula, or metadata');

    await handleBrowserShellRequest(minimalSurface, 'browser.waitForStability', {
      timeoutMs: 2500,
      domSettleMs: 300,
      networkQuietMs: 400,
      layoutSettleMs: 200,
      pollIntervalMs: 50,
    });
    expect(minimalSurface.waitForStability).toHaveBeenCalledWith({
      timeoutMs: 2500,
      domSettleMs: 300,
      networkQuietMs: 400,
      layoutSettleMs: 200,
      pollIntervalMs: 50,
    });
  });
});

describe('browser/download-controller quarantine, blocking, size-cap, and cancel', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function downloadId(payload: Record<string, unknown> | undefined): string {
    const id = payload?.nativeDownloadId;
    if (typeof id !== 'string' || !id) throw new Error('missing download ID');
    return id;
  }

  function makeFakeDownloadItem(opts: {
    url: string;
    filename: string;
    totalBytes: number;
    receivedBytes?: number;
  }) {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let savePath = '';
    let received = opts.receivedBytes ?? 0;
    const item = {
      getURL: () => opts.url,
      getFilename: () => opts.filename,
      getMimeType: () => 'application/octet-stream',
      getTotalBytes: () => opts.totalBytes,
      getReceivedBytes: () => received,
      getSavePath: () => savePath,
      setSavePath: vi.fn((p: string) => {
        savePath = p;
      }),
      cancel: vi.fn(),
      on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      }),
      once: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      }),
      _setReceived: (n: number) => {
        received = n;
      },
      _emit: (event: string, ...args: unknown[]) => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
      },
    };
    return item;
  }

  it('allocates collision-free paths inside artifactDir and sanitizes traversal names', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dstu-dl-alloc-'));
    tempDirs.push(dir);
    const controller = new BrowserDownloadController({
      hasActiveTabs: () => true,
      ownsWebContents: () => true,
      eventWindowLabel: () => 'main',
      log: vi.fn(),
    });
    const p1 = controller.allocateAgentDownloadPath(dir, '../../etc/passwd', 'https://example.edu/f');
    const p2 = controller.allocateAgentDownloadPath(dir, '../../etc/passwd', 'https://example.edu/f');
    const dirPrefix = `${resolve(dir)}${sep}`;
    expect(p1.startsWith(dirPrefix)).toBe(true);
    expect(p2.startsWith(dirPrefix)).toBe(true);
    expect(p1).not.toBe(p2);
    expect(p1.endsWith('-passwd')).toBe(true);
  });

  it('stages directly in the supplied download directory and cancels only the rejected path', () => {
    const root = mkdtempSync(join(tmpdir(), 'dstu-dl-target-'));
    tempDirs.push(root);
    let nativeDownloadId = '';
    const controller = new BrowserDownloadController({
      hasActiveTabs: () => true,
      ownsWebContents: () => true,
      eventWindowLabel: () => 'main',
      emitNativeEvent: (_win, event, payload) => {
        if (event === DOWNLOAD_STARTED_EVENT) nativeDownloadId = downloadId(payload);
      },
      log: vi.fn(),
    });
    const session = new EventEmitter();
    controller.installOnSession(session as unknown as Session);
    const url = 'https://example.edu/paper.pdf';
    const filename = 'paper.pdf';
    const stage = (owner: string) => {
      const dir = join(root, owner, 'browser-downloads');
      controller.setPolicy({ agentOwned: true, artifactDir: dir + sep });
      const item = makeFakeDownloadItem({ url, filename, totalBytes: 4096 });
      session.emit('will-download', {}, item, {});
      expect(dirname(item.getSavePath())).toBe(dir);
      writeFileSync(item.getSavePath(), 'partial');
      return { ...item, nativeDownloadId };
    };
    const prior = stage('prior');
    const current = stage('current');
    const refused = stage('current');
    const savePath = refused.getSavePath();
    const request = { nativeDownloadId: refused.nativeDownloadId, url, filename, savePath };
    expect(controller.cancel({ ...request, nativeDownloadId: prior.nativeDownloadId })).toBe(false);
    expect(controller.cancel({ ...request, filename: 'other.pdf' })).toBe(false);
    expect(controller.cancel({ ...request, url: 'https://other.test/paper.pdf' })).toBe(false);
    expect(controller.cancel(request)).toBe(true);
    expect(refused.cancel).toHaveBeenCalledTimes(1);
    expect(existsSync(savePath)).toBe(false);
    expect(controller.cancel(request)).toBe(false);
    expect(controller.cancel({ nativeDownloadId: refused.nativeDownloadId })).toBe(false);
    for (const item of [prior, current]) {
      expect(item.cancel).not.toHaveBeenCalled();
      expect(existsSync(item.getSavePath())).toBe(true);
    }
  });

  it.each(['cancelled', 'size_exceeded'])('leaves user downloads alone on synchronous done (%s)', (state) => {
    const dir = mkdtempSync(join(tmpdir(), 'dstu-dl-user-'));
    tempDirs.push(dir);
    const savePath = join(dir, 'paper.pdf');
    writeFileSync(savePath, 'user data');
    let nativeDownloadId = '';
    const finished: Record<string, unknown>[] = [];
    const controller = new BrowserDownloadController({
      hasActiveTabs: () => true,
      ownsWebContents: () => true,
      eventWindowLabel: () => 'main',
      emitNativeEvent: (_win, event, payload) => {
        if (event === DOWNLOAD_STARTED_EVENT) nativeDownloadId = downloadId(payload);
        if (event === DOWNLOAD_FINISHED_EVENT) finished.push(payload);
      },
      log: vi.fn(),
    });
    const session = new EventEmitter();
    controller.installOnSession(session as unknown as Session);
    const url = 'https://example.edu/paper.pdf';
    const item = makeFakeDownloadItem({ url, filename: 'paper.pdf', totalBytes: 0 });
    item.setSavePath(savePath);
    item.cancel.mockImplementation(() => item._emit('done', {}, 'cancelled'));
    session.emit('will-download', {}, item, {});
    const getSavePath = vi.spyOn(item, 'getSavePath');

    if (state === 'cancelled') {
      expect(controller.cancel({ nativeDownloadId, savePath })).toBe(true);
    } else {
      item._setReceived(MAX_ELECTRON_DOWNLOAD_BYTES + 1);
      item._emit('updated');
    }
    expect(controller.cancel({ nativeDownloadId, savePath })).toBe(false);
    expect(item.cancel).toHaveBeenCalledTimes(1);
    expect(getSavePath).not.toHaveBeenCalled();
    expect(existsSync(savePath)).toBe(true);
    expect(finished).toEqual([expect.objectContaining({ state, success: false, path: null, savePath: null })]);
  });

  it.each(['cancel', 'cancel error', 'received limit', 'total limit'])(
    'rejects a late completed event after %s and cleans up only owned paths',
    (reason) => {
      const dir = mkdtempSync(join(tmpdir(), 'dstu-dl-final-'));
      tempDirs.push(dir);
      const url = 'https://example.edu/paper.pdf';
      for (const agentOwned of [false, true]) {
        const events: Record<string, unknown>[] = [];
        const controller = new BrowserDownloadController({
          hasActiveTabs: () => true,
          ownsWebContents: () => true,
          eventWindowLabel: () => 'main',
          emitNativeEvent: (_win, _event, payload) => events.push(payload),
          log: vi.fn(),
        });
        const session = new EventEmitter();
        controller.installOnSession(session as unknown as Session);
        controller.setPolicy({ agentOwned, artifactDir: dir });
        const item = makeFakeDownloadItem({ url, filename: 'paper.pdf', totalBytes: 0 });
        if (!agentOwned) item.setSavePath(join(dir, 'user.pdf'));
        session.emit('will-download', {}, item, {});
        const savePath = item.getSavePath();
        const nativeDownloadId = downloadId(events[0]);
        const cancelling = reason === 'cancel' || reason === 'cancel error';
        if (cancelling) {
          if (reason === 'cancel error') item.cancel.mockImplementation(() => { throw new Error('cancel failed'); });
          expect(controller.cancel({ nativeDownloadId, savePath })).toBe(true);
        } else if (reason === 'received limit') {
          item._setReceived(MAX_ELECTRON_DOWNLOAD_BYTES + 1);
        } else {
          vi.spyOn(item, 'getTotalBytes').mockReturnValue(MAX_ELECTRON_DOWNLOAD_BYTES + 1);
        }
        writeFileSync(savePath, 'late write');
        item._emit('done', {}, 'completed');
        expect(events).toHaveLength(2);
        expect(events[1]).toMatchObject({
          nativeDownloadId: events[0]?.nativeDownloadId,
          state: cancelling ? 'cancelled' : 'size_exceeded',
          success: false, path: null, savePath: null,
        });
        expect(existsSync(savePath)).toBe(!agentOwned);
        expect(controller.cancel({ nativeDownloadId, savePath })).toBe(false);
      }
    },
  );

  it.each([false, true])('never redirects a late cancellation to another download (same path: %s)', async (samePath) => {
    const dir = mkdtempSync(join(tmpdir(), 'dstu-dl-receipt-'));
    tempDirs.push(dir);
    const started: Record<string, unknown>[] = [];
    const controller = new BrowserDownloadController({
      hasActiveTabs: () => true,
      ownsWebContents: () => true,
      eventWindowLabel: () => 'main',
      emitNativeEvent: (_win, event, payload) => {
        if (event === DOWNLOAD_STARTED_EVENT) started.push(payload);
      },
      log: vi.fn(),
    });
    const session = new EventEmitter();
    controller.installOnSession(session as unknown as Session);
    const surface = { cancelDownload: controller.cancel.bind(controller) } as unknown as BrowserSurfaceLike;
    const url = 'https://example.edu/paper.pdf';
    const filename = 'paper.pdf';
    const create = () => makeFakeDownloadItem({ url, filename, totalBytes: 0 });
    controller.setPolicy({ agentOwned: true, artifactDir: dir });
    const prior = create();
    session.emit('will-download', {}, prior, {});
    const path = prior.getSavePath();
    writeFileSync(path, 'partial');

    controller.setPolicy({ agentOwned: false, artifactDir: null });
    const rejected = create();
    if (samePath) rejected.setSavePath(path);
    session.emit('will-download', {}, rejected, {});
    const request = { nativeDownloadId: downloadId(started[1]), url, filename, savePath: samePath ? path : null };
    rejected._emit('done', {}, 'cancelled');
    expect(await handleBrowserShellRequest(surface, 'browser.cancelDownload', request)).toEqual({ cancelled: false });
    expect(controller.cancel(request)).toBe(false);

    const current = create();
    if (samePath) current.setSavePath(path);
    session.emit('will-download', {}, current, {});
    const active = { ...request, nativeDownloadId: downloadId(started[2]) };
    expect(await handleBrowserShellRequest(surface, 'browser.cancelDownload', active)).toEqual({ cancelled: true });
    expect(controller.cancel(active)).toBe(false);
    expect(current.cancel).toHaveBeenCalledTimes(1);
    expect(prior.cancel).not.toHaveBeenCalled();
    expect(rejected.cancel).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(true);
  });

  it('captures synchronous completion when the start notification triggers cancellation', () => {
    const url = 'https://example.edu/paper.pdf';
    const events: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const controller = new BrowserDownloadController({
      hasActiveTabs: () => true,
      ownsWebContents: () => true,
      eventWindowLabel: () => 'main',
      emitNativeEvent: (_win, event, payload) => {
        events.push({ event, payload });
        if (event === DOWNLOAD_STARTED_EVENT) controller.cancel({ nativeDownloadId: downloadId(payload), url });
      },
      log: vi.fn(),
    });
    const session = new EventEmitter();
    controller.installOnSession(session as unknown as Session);
    const item = makeFakeDownloadItem({ url, filename: 'paper.pdf', totalBytes: 0 });
    item.cancel.mockImplementation(() => item._emit('done', {}, 'completed'));
    session.emit('will-download', {}, item, {});
    expect(events.map(({ event }) => event)).toEqual([DOWNLOAD_STARTED_EVENT, DOWNLOAD_FINISHED_EVENT]);
    expect(events[1]?.payload).toMatchObject({ state: 'cancelled', success: false, path: null, savePath: null });
  });

  it('blocks executables & oversized files, aborts streaming overflows, and cancels active downloads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dstu-dl-ctrl-'));
    tempDirs.push(dir);
    const events: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const wc = { id: 1 } as unknown as WebContents;
    let willDownloadHandler: ((event: unknown, item: DownloadItem, webContents: WebContents) => void) | null = null;
    const ses = {
      on: vi.fn((ev: string, fn: (event: unknown, item: DownloadItem, webContents: WebContents) => void) => {
        if (ev === 'will-download') willDownloadHandler = fn;
      }),
    } as unknown as Session;

    const controller = new BrowserDownloadController({
      hasActiveTabs: () => true,
      ownsWebContents: (candidate) => candidate === wc,
      eventWindowLabel: () => 'main',
      emitNativeEvent: (_win, event, payload) => events.push({ event, payload }),
      log: vi.fn(),
    });
    controller.setPolicy({ agentOwned: true, artifactDir: dir });
    controller.installOnSession(ses);
    // Installing twice on the same session is a safe no-op.
    controller.installOnSession(ses);
    expect(ses.on).toHaveBeenCalledTimes(1);

    // 1. Blocked executable before disk write.
    const exeItem = makeFakeDownloadItem({ url: 'https://evil.test/a.exe', filename: 'a.exe', totalBytes: 1024 });
    willDownloadHandler!({}, exeItem as unknown as DownloadItem, wc);
    expect(exeItem.cancel).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toEqual({
      event: DOWNLOAD_FINISHED_EVENT,
      payload: expect.objectContaining({ state: 'blocked_executable', success: false, savePath: null }),
    });

    // 2. Oversized before disk write.
    const hugeItem = makeFakeDownloadItem({
      url: 'https://example.edu/huge.pdf',
      filename: 'huge.pdf',
      totalBytes: MAX_ELECTRON_DOWNLOAD_BYTES + 1,
    });
    willDownloadHandler!({}, hugeItem as unknown as DownloadItem, wc);
    expect(hugeItem.cancel).toHaveBeenCalledTimes(1);
    expect(events.at(-1)?.payload).toMatchObject({ state: 'size_exceeded', success: false });

    // 3. Streaming overflow aborts mid-download and removes staged file.
    const streamItem = makeFakeDownloadItem({
      url: 'https://example.edu/stream.pdf',
      filename: 'stream.pdf',
      totalBytes: 0,
    });
    willDownloadHandler!({}, streamItem as unknown as DownloadItem, wc);
    const stagedPath = streamItem.getSavePath();
    expect(stagedPath.startsWith(join(dir, 'browser-downloads'))).toBe(true);
    expect(events.at(-1)?.event).toBe(DOWNLOAD_STARTED_EVENT);
    const streamId = events.at(-1)?.payload.nativeDownloadId;
    expect(streamId).toEqual(expect.any(String));
    writeFileSync(stagedPath, 'partial');
    streamItem._setReceived(MAX_ELECTRON_DOWNLOAD_BYTES + 512);
    streamItem._emit('updated');
    expect(streamItem.cancel).toHaveBeenCalledTimes(1);
    expect(existsSync(stagedPath)).toBe(false);
    streamItem._emit('done', {}, 'cancelled');
    expect(events.at(-1)?.payload).toMatchObject({
      nativeDownloadId: streamId, state: 'size_exceeded', success: false, savePath: null,
    });

    // 4. Explicit cancel removes staged file and returns true; second cancel returns false.
    const activeItem = makeFakeDownloadItem({
      url: 'https://example.edu/notes.pdf',
      filename: 'notes.pdf',
      totalBytes: 4096,
    });
    willDownloadHandler!({}, activeItem as unknown as DownloadItem, wc);
    expect(events.at(-1)?.payload.nativeDownloadId).not.toBe(streamId);
    const nativeDownloadId = downloadId(events.at(-1)?.payload);
    const activeStaged = activeItem.getSavePath();
    writeFileSync(activeStaged, 'partial');
    expect(controller.cancel({ nativeDownloadId, url: 'https://example.edu/notes.pdf' })).toBe(true);
    expect(activeItem.cancel).toHaveBeenCalledTimes(1);
    expect(existsSync(activeStaged)).toBe(false);
    expect(controller.cancel({ nativeDownloadId, url: 'https://example.edu/notes.pdf' })).toBe(false);
  });
});
