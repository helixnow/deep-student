import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import en from '@/locales/en-US/learningHub.json';
import zh from '@/locales/zh-CN/learningHub.json';
import type { SidebarT } from '../sidebarConstants';
import type { DstuNode } from '@/dstu';
import { importDroppedFiles, importPathsIntoLibrary, isImportActionInFlight } from '../importActions';
import { importMarkdownNoteFromDialog, useMarkdownNoteImport } from '../useMarkdownNoteImport';
import { AttachImportProgressBanner } from '../AttachImportProgressBanner';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  stage: vi.fn(),
  abort: vi.fn(),
  notify: vi.fn(),
  importFile: vi.fn(),
  importContent: vi.fn(),
  dialog: vi.fn(),
  android: true,
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: mocks.dialog }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mocks.notify }));
vi.mock('@/i18n', () => ({ default: { language: 'en-US' } }));
vi.mock('@/utils/platform', () => ({ isAndroidMobileShell: () => mocks.android, isWebUiShell: () => false }));
vi.mock('@/debug-panel/debugMasterSwitch', () => ({ debugLog: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  lookupDroppedPathKind: (path: string) => path.endsWith('.md') ? 'file' : 'directory',
}));
vi.mock('@/utils/stagedUpload', () => ({ stageBlobUpload: mocks.stage, abortStagedUpload: mocks.abort }));
vi.mock('@/utils/fileManager', () => ({
  extractFileName: (path: string) => path.split('/').pop(),
  extractDisplayFileName: (path: string) => path.split('/').pop(),
}));
vi.mock('@/dstu', () => ({ dstu: {} }));
vi.mock('@/dstu/adapters/notesDstuAdapter', () => ({
  notesDstuAdapter: { importMarkdownFile: mocks.importFile, importMarkdownContent: mocks.importContent },
}));
vi.mock('@/dstu/adapters/attachmentDstuAdapter', () => ({ attachmentDstuAdapter: {} }));
vi.mock('@/dstu/adapters/textbookDstuAdapter', () => ({ textbookDstuAdapter: {} }));
vi.mock('@/utils/tauriApi', () => ({ TauriAPI: {} }));

const i18n = createInstance();
const t = i18n.t.bind(i18n) as SidebarT;

function note(name: string) {
  return { ok: true, value: { id: 'note_' + name, type: 'note', name, path: '/note_' + name } as DstuNode };
}

function makeFile(path: string, content = 'one') {
  const file = new File([content], path.split('/').pop()!, { type: 'application/octet-stream', lastModified: 123 });
  if (path.includes('/')) Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
}

function setup() {
  const onOpenApp = vi.fn();
  const hook = renderHook(
    (folder: string) => useMarkdownNoteImport({ currentCreatableFolderId: folder, t, onOpenApp }),
    { initialProps: 'fld_a' },
  );
  const ctx = {
    ...hook.result.current,
    onOpenApp, t,
    isMountedRef: { current: true },
    currentPath: { viewKind: 'folder' as const, folderId: 'fld_a', typeFilter: null, breadcrumbs: [] },
    currentCreatableFolderId: 'fld_a',
    setImportProgress: vi.fn(),
    setAttachImportProgress: vi.fn(),
    pathsDropHandledRef: { current: false },
    importProgress: { isImporting: false },
    ensureCreatableView: () => true,
    handleRefresh: vi.fn(async () => {}),
  };
  return { ctx, hook };
}

function page(files: string[], opts: { next?: number; reused?: boolean } = {}) {
  return {
    rootFolderId: 'fld_root', totalEntries: 5, hasMore: opts.next != null, nextOffset: opts.next ?? null,
    entries: [
      { kind: 'directory', disposition: 'imported', relativePath: 'unit' },
      ...files.map(relativePath => ({ kind: 'file', disposition: opts.reused ? 'reused' : 'imported', relativePath })),
    ],
  };
}

beforeEach(async () => {
  vi.resetAllMocks();
  mocks.android = true;
  mocks.abort.mockResolvedValue(undefined);
  mocks.stage.mockImplementation(async (file: File) => 'id-' + file.name);
  await i18n.init({ lng: 'en-US', interpolation: { escapeValue: false }, resources: { 'en-US': { translation: en }, 'zh-CN': { translation: zh } } });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('directory drops', () => {
  it('follows each native cursor, ignores folder receipts and separates existing files from new files', async () => {
    const { ctx } = setup();
    mocks.invoke.mockResolvedValueOnce(page(['unit/01.md'], { next: 2 }))
      .mockResolvedValueOnce(page(['unit/02.md', 'unit/03.md']))
      .mockResolvedValueOnce(page(['unit/01.md'], { reused: true }));
    await importPathsIntoLibrary(ctx, ['/One', '/Two']);
    expect(mocks.invoke.mock.calls.map(([, args]) => [args.droppedDirectoryPath, args.offset, args.targetFolderId]))
      .toEqual([['/One', 0, 'fld_a'], ['/One', 2, 'fld_a'], ['/Two', 0, 'fld_a']]);
    expect(mocks.notify).toHaveBeenCalledWith('success', 'Imported 3 files', expect.stringContaining('Two/unit/01.md'));
    expect(ctx.handleRefresh).toHaveBeenCalledOnce();
    expect(ctx.setAttachImportProgress.mock.calls.map(([progress]) => progress)).toEqual([
      { done: 0, total: 2 }, { done: 1, total: 2 }, { done: 2, total: 2 }, null,
    ]);
  });

  it('keeps earlier writes visible after a bad cursor and continues the next folder', async () => {
    const { ctx } = setup();
    mocks.invoke.mockResolvedValueOnce(page(['kept.md'], { next: 0 })).mockResolvedValueOnce(page(['also.md']));
    await importPathsIntoLibrary(ctx, ['/One', '/Two']);
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(mocks.notify).toHaveBeenCalledWith('warning', '2 imported, 1 failed', expect.stringContaining('One'));
    expect(ctx.handleRefresh).toHaveBeenCalledOnce();
  });

  it('keeps upload IDs single-use and reports an all-rejected directory even when a folder was created', async () => {
    const { ctx } = setup();
    mocks.invoke.mockResolvedValueOnce({
      ...page([]), hasMore: true, nextOffset: 1,
      entries: [{ kind: 'file', relativePath: 'data.bin', disposition: 'rejected', reason: 'unsupported' }],
    });
    await importDroppedFiles(ctx, [makeFile('Only/data.bin')]);
    expect(mocks.invoke).toHaveBeenCalledOnce();
    expect(mocks.abort).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith('error', '0 imported, 1 failed', expect.stringContaining('Only/data.bin'));
    expect(ctx.handleRefresh).toHaveBeenCalledOnce();
  });

  it('imports readable siblings after a staging error, preserving nested paths and stable long folder names', async () => {
    const { ctx } = setup();
    const long = '课程'.repeat(26) + '-v23';
    mocks.stage.mockRejectedValueOnce(new Error('provider unavailable'));
    mocks.invoke.mockResolvedValue(page(['nested/a.md', 'ok.md']));
    const files = [makeFile(long + '/bad.md'), makeFile(long + '/' + long + '/a.md'), makeFile(long + '/ok.md')];
    await importDroppedFiles(ctx, files);
    const { folderTitle, stagedEntries } = mocks.invoke.mock.calls[0][1];
    expect(new TextEncoder().encode(folderTitle).length).toBeLessThanOrEqual(100);
    expect(folderTitle).toMatch(/^课程.*-v23$/);
    expect(stagedEntries.map((entry: { relativePath: string }) => entry.relativePath)).toEqual([folderTitle + '/a.md', 'ok.md']);
    expect(mocks.notify).toHaveBeenCalledWith('warning', '2 imported, 1 failed', expect.stringContaining('bad.md (provider unavailable)'));
    await importDroppedFiles(ctx, files);
    expect(mocks.invoke.mock.calls[1][1].folderTitle).toBe(folderTitle);
    expect(mocks.invoke.mock.calls[1][1].stagedEntries).toHaveLength(3);
  });

  it('aborts every unconsumed upload on unmount and starts no queued import', async () => {
    const { ctx } = setup();
    let finish!: (id: string) => void;
    mocks.stage.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
    const a = importDroppedFiles(ctx, [makeFile('Root/a.md'), makeFile('Root/b.md')]);
    const b = importPathsIntoLibrary(ctx, ['/Second']);
    await vi.waitFor(() => expect(mocks.stage).toHaveBeenCalledOnce());
    ctx.isMountedRef.current = false;
    finish('unclaimed');
    await Promise.all([a, b]);
    expect(mocks.abort).toHaveBeenCalledWith('unclaimed');
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(ctx.handleRefresh).not.toHaveBeenCalled();
    expect(isImportActionInFlight(ctx.isMountedRef)).toBe(false);
  });

  it('does not consume the next independent browser drop after a directory-only native callback', async () => {
    const { ctx } = setup();
    mocks.invoke.mockResolvedValueOnce(page(['first.md']));
    mocks.importContent.mockResolvedValue(note('second'));
    ctx.pathsDropHandledRef.current = true;
    await importPathsIntoLibrary(ctx, ['/Folder']);
    await importDroppedFiles(ctx, [makeFile('second.md')]);
    expect(mocks.importContent).toHaveBeenCalledOnce();

    ctx.pathsDropHandledRef.current = true;
    mocks.importFile.mockResolvedValue(note('native'));
    await importPathsIntoLibrary(ctx, ['/Folder/native.md']);
    await importDroppedFiles(ctx, [makeFile('native.md')]);
    expect(mocks.importContent).toHaveBeenCalledOnce();
    expect(mocks.importFile).toHaveBeenCalledOnce();
  });

  it('does not discard a second web directory with a matching root name, and releases rejected uploads', async () => {
    const { ctx } = setup();
    mocks.invoke.mockRejectedValueOnce(new Error('transport lost')).mockResolvedValueOnce(page(['b.md']));
    await Promise.all([
      importDroppedFiles(ctx, [makeFile('Course/a.md')]),
      importDroppedFiles(ctx, [makeFile('Course/b.md')]),
    ]);
    expect(mocks.abort).toHaveBeenCalledTimes(1);
    expect(mocks.abort).toHaveBeenCalledWith('id-a.md');
    expect(mocks.invoke.mock.calls.map(([, args]) => args.stagedEntries[0].relativePath)).toEqual(['a.md', 'b.md']);
    expect(mocks.notify.mock.calls.map(([level]) => level)).toEqual(['error', 'success']);
  });

  it('scopes in-flight paths to their target and continues after a failed root', async () => {
    const { ctx } = setup();
    mocks.invoke.mockRejectedValueOnce(new Error('grant expired')).mockResolvedValueOnce(page(['readable.md']));
    await Promise.all([
      importPathsIntoLibrary(ctx, ['/Same']),
      importPathsIntoLibrary(ctx, ['/Same']),
      importPathsIntoLibrary({ ...ctx, currentCreatableFolderId: 'fld_b' }, ['/Same']),
    ]);
    expect(mocks.invoke.mock.calls.map(([, args]) => args.targetFolderId)).toEqual(['fld_a', 'fld_b']);
    expect(mocks.notify.mock.calls[0][0]).toBe('error');
    expect(mocks.notify.mock.calls[1][0]).toBe('success');
  });
});

describe('local Markdown imports', () => {
  it('keeps namesake files with distinct contents, reports per-file errors and retries only failed inputs once', async () => {
    const { ctx } = setup();
    const files = [makeFile('same.md', 'one'), makeFile('same.md', 'two'), makeFile('three.md', 'abc')];
    mocks.importContent.mockImplementation(async (_: string, content: string) => content === 'one'
      ? note(content)
      : { ok: false, error: { toUserMessage: () => content === 'two' ? 'provider busy' : 'storage full' } });
    await importDroppedFiles(ctx, files, true);
    expect(mocks.importContent).toHaveBeenCalledTimes(3);
    const [level, summary, details, options] = mocks.notify.mock.calls[0];
    expect([level, summary]).toEqual(['warning', '1 imported, 2 failed']);
    expect(details).toBe('Failed files: same.md (provider busy); three.md (storage full)');
    expect(ctx.setAttachImportProgress.mock.calls.map(([value]) => value?.done ?? null)).toEqual([0, 1, 2, 3, null]);
    mocks.importContent.mockResolvedValue(note('back'));
    await Promise.all([options.action.onClick(), options.action.onClick()]);
    expect(mocks.importContent.mock.calls.slice(3).map(([, content, folder]) => [content, folder]).sort())
      .toEqual([['abc', 'fld_a'], ['two', 'fld_a']]);
    expect(ctx.handleRefresh).toHaveBeenCalledTimes(2);
    expect(mocks.notify.mock.calls.at(-1)?.[0]).toBe('success');
  });

  it('isolates a missing native path from its siblings and does not reopen the old target after navigation', async () => {
    const { ctx, hook } = setup();
    let finish!: (node: ReturnType<typeof note>) => void;
    mocks.importFile.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error('not available'));
    const run = importPathsIntoLibrary(ctx, ['/a/lesson.md', '/b/lesson.md']);
    hook.rerender('fld_b');
    finish(note('lesson'));
    await run;
    expect(mocks.importFile.mock.calls).toEqual([
      ['/a/lesson.md', 'lesson.md', 'fld_a'], ['/b/lesson.md', 'lesson.md', 'fld_a'],
    ]);
    expect(ctx.onOpenApp).not.toHaveBeenCalled();
    expect(mocks.notify.mock.calls[0][1]).toBe('1 imported, 1 failed');
    mocks.importFile.mockResolvedValueOnce(note('retry'));
    await mocks.notify.mock.calls[0][3].action.onClick();
    expect(mocks.importFile.mock.calls[2]).toEqual(['/b/lesson.md', 'lesson.md', 'fld_a']);
  });

  it('uses original staged bytes for non-UTF-8, long headings, code indentation and YAML, releasing even a rejected handle', async () => {
    const { ctx } = setup();
    const files = [
      makeFile('long.md', '# ' + '文'.repeat(95) + '\n\n![image](notes_assets/x.png)'),
      makeFile('metadata.md', '---\ntitle: Other\n---\n\nBody'),
      makeFile('code.md', '    # indented code'),
      makeFile('language.md', '# C#\n\nNotes'),
      makeFile('legacy.md', '\uFFFD\uFFFD'),
    ];
    mocks.importFile.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(note('note'));
    const result = await ctx.importMarkdownFileObjects(files);
    expect(result.failedCount).toBe(1);
    expect(result.importedNodes).toHaveLength(4);
    expect(mocks.importContent).not.toHaveBeenCalled();
    for (const file of files) {
      expect(mocks.stage).toHaveBeenCalledWith(file, { name: file.name });
      expect(mocks.importFile).toHaveBeenCalledWith('dstu-staged:id-' + file.name, file.name, 'fld_a');
      expect(mocks.abort).toHaveBeenCalledWith('id-' + file.name);
    }
  });

  it('does not submit an empty, oversized or unrelated document to notes, and keeps image URLs intact', async () => {
    const { ctx } = setup();
    const tooLarge = makeFile('oversized.md');
    Object.defineProperty(tooLarge, 'size', { value: 10 * 1024 * 1024 + 1 });
    const body = '# Chapter\n\n![图](figures/课%201.png)\n![asset](notes_assets/_global/n/x.png)\n![web](https://example.invalid/a.jpg)';
    mocks.importContent.mockResolvedValue(note('Chapter'));
    const result = await ctx.importMarkdownFileObjects([makeFile('a.md', ''), makeFile('b.pdf'), tooLarge, makeFile('chapter.MARKDOWN', body)]);
    expect(result.failedFiles).toEqual(['a.md', 'b.pdf', 'oversized.md']);
    expect(result.firstError).toContain('Empty file');
    expect(mocks.importContent).toHaveBeenCalledOnce();
    expect(mocks.importContent).toHaveBeenCalledWith('chapter.MARKDOWN', body, 'fld_a');
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it('reports a stale list separately from a successful Markdown write, without offering to duplicate it', async () => {
    const { ctx } = setup();
    mocks.importContent.mockResolvedValue(note('saved'));
    ctx.handleRefresh.mockRejectedValue(new Error('offline'));
    await importDroppedFiles(ctx, [makeFile('saved.md')]);
    expect(mocks.notify.mock.calls).toEqual([
      ['success', 'Imported 1 file'],
      ['warning', en.error.refreshFailedRetry],
    ]);
    expect(mocks.importContent).toHaveBeenCalledOnce();
    expect(isImportActionInFlight(ctx.isMountedRef)).toBe(false);
  });

  it('discards delayed reads when the sidebar is gone before a write', async () => {
    const { ctx, hook } = setup();
    let finish!: (content: string) => void;
    const file = makeFile('later.md');
    Object.defineProperty(file, 'text', { value: () => new Promise<string>(resolve => { finish = resolve; }) });
    const run = importDroppedFiles(ctx, [file], true);
    hook.unmount();
    ctx.isMountedRef.current = false;
    finish('# Too late');
    await run;
    expect(mocks.importContent).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(ctx.onOpenApp).not.toHaveBeenCalled();
  });
});

describe('Markdown picker lifecycle', () => {
  it('uses a real DOM input on mobile, releases it after picker rejection and cancellation, then retries', async () => {
    const { ctx } = setup();
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    click.mockImplementationOnce(() => { throw new Error('picker unavailable'); });
    await importMarkdownNoteFromDialog(ctx, 'fld_a');
    expect(mocks.notify).toHaveBeenCalledWith('error', 'picker unavailable');
    const cancelled = importMarkdownNoteFromDialog(ctx, 'fld_a');
    const input = document.querySelector<HTMLInputElement>('input[type=file]')!;
    expect(input.multiple).toBe(true);
    fireEvent(input, new Event('cancel'));
    await cancelled;
    expect(input.isConnected).toBe(false);
    mocks.importContent.mockResolvedValue(note('ok'));
    ctx.handleRefresh.mockRejectedValueOnce(new Error('refresh failed'));
    const retry = importMarkdownNoteFromDialog(ctx, 'fld_a');
    fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [makeFile('mobile.md')] } });
    await retry;
    expect(mocks.importContent).toHaveBeenCalledWith('mobile.md', 'one', 'fld_a');
    expect(mocks.notify.mock.calls.map(([level]) => level)).toEqual(['error', 'success', 'warning']);
    expect(mocks.notify.mock.calls.at(-1)?.[1]).toBe(en.error.refreshFailedRetry);
    expect(ctx.onOpenApp).toHaveBeenCalledOnce();
    expect(document.querySelector('input[type=file]')).toBeNull();
  });

  it('aborts a pending Android picker on folder change or unmount and permits a fresh selection', async () => {
    const { ctx, hook } = setup();
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    const first = importMarkdownNoteFromDialog(ctx, 'fld_a');
    const oldInput = document.querySelector('input[type=file]')!;
    hook.rerender('fld_b');
    await first;
    expect(oldInput.isConnected).toBe(false);
    fireEvent.change(oldInput, { target: { files: [makeFile('stale.md')] } });
    const next = importMarkdownNoteFromDialog({ ...ctx, ...hook.result.current }, 'fld_b');
    expect(document.querySelector('input[type=file]')).not.toBeNull();
    hook.unmount();
    await next;
    expect(document.querySelector('input[type=file]')).toBeNull();
    expect(mocks.importContent).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it('drops a late native selection from a superseded destination', async () => {
    const { ctx, hook } = setup();
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    mocks.android = false;
    let select!: (paths: string[]) => void;
    mocks.dialog.mockReturnValueOnce(new Promise(resolve => { select = resolve; }));
    const pending = importMarkdownNoteFromDialog(ctx, 'fld_a');
    hook.rerender('fld_b');
    select(['/tmp/late.md']);
    await pending;
    expect(mocks.importFile).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it.each([[360, 780], [430, 932], [844, 390], [512, 768]])('announces both counts in the bilingual progress banner at %i × %i', async (width, height) => {
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('innerHeight', height);
    const { rerender } = render(<AttachImportProgressBanner t={t} attachImportProgress={{ done: 51, total: 1200 }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Importing 51 / 1200');
    expect(screen.getByRole('status')).toHaveAttribute('aria-atomic', 'true');
    await act(() => i18n.changeLanguage('zh-CN').then(() => {}));
    rerender(<AttachImportProgressBanner t={t} attachImportProgress={{ done: 1199, total: 1200 }} />);
    expect(screen.getByRole('status')).toHaveTextContent(/1199.*1200/);
    expect(screen.getByRole('status').querySelector('.truncate')).toBeNull();
  });
});
