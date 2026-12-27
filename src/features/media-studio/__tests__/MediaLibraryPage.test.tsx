/**
 * 音视频库页：空态（三点能力 + 导入 + 字幕说明）、列表行（状态徽章 / 进度 / 打开）、
 * 筛选计数、手机布局（底部导入条 + 媒体 accept 的系统选择器）。
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'count' in options ? `${key}:${String(options.count)}` : key,
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));
vi.mock('@/components/shared/UnifiedDragDropZone', () => ({
  FILE_TYPES: { AUDIO: {}, VIDEO: {} },
  UnifiedDragDropZone: ({ children, enabled }: { children: React.ReactNode; enabled?: boolean }) => (
    <div data-testid="dropzone" data-enabled={String(enabled)}>{children}</div>
  ),
}));
vi.mock('@/dstu', () => ({ dstu: { rename: vi.fn(), delete: vi.fn() } }));

const notify = vi.hoisted(() => vi.fn());
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));

import * as core from '@tauri-apps/api/core';
import {
  bilibiliLinkApi, normalizeCreateResult, normalizeLinkDescriptor, normalizeProbe,
} from '@/features/learning-hub/apps/views/media/bilibiliLinkApi';
import { normalizeTranscript } from '@/features/learning-hub/apps/views/media/mediaTranscriptApi';
import * as platform from '@/utils/platform';
import { fileManager } from '@/utils/fileManager';
import type { MediaLibraryItem } from '../api';
import type { MediaLibraryState } from '../useMediaLibrary';
import type { MediaImportController } from '../useMediaImport';
import { MediaLibraryPage } from '../components/MediaLibraryPage';

const T0 = Date.now() - 3_600_000;

function item(id: string, over: Partial<MediaLibraryItem> = {}): MediaLibraryItem {
  return {
    id,
    name: `${id}.mp4`,
    kind: 'video',
    mimeType: 'video/mp4',
    isLink: false,
    coverUrl: null,
    size: 1,
    folderId: null,
    folderName: null,
    folderPath: [],
    createdAt: T0,
    updatedAt: T0,
    durationMs: 600_000,
    transcript: { status: 'none', completedSegments: 0, totalSegments: 0, failedSegments: 0, source: null },
    progress: { lastPositionMs: 0, watchedMs: 0, finished: false },
    lastWatchedAt: null,
    handoutCount: 0,
    ...over,
  };
}

function library(items: MediaLibraryItem[]): MediaLibraryState {
  return { items, loading: false, loaded: true, error: null, refresh: vi.fn(async () => undefined), removeLocal: vi.fn() };
}

function importer(usesFileInput: boolean): MediaImportController {
  return {
    importing: false,
    progress: null,
    pick: vi.fn(),
    importSources: vi.fn(async () => undefined),
    inputRef: { current: null },
    onInputChange: vi.fn(),
    usesFileInput,
  };
}

afterEach(() => {
  cleanup();
  notify.mockClear();
  vi.restoreAllMocks();
});

describe('MediaLibraryPage', () => {
  it('empty library shows restrained title, hint, and import actions (desktop)', () => {
    const imp = importer(false);
    render(<MediaLibraryPage library={library([])} importer={imp} onOpen={vi.fn()} isSmallScreen={false} titlebarTarget={null} />);
    const empty = document.querySelector('[data-media-library-empty]') as HTMLElement;
    expect(within(empty).getByText('mediaStudio:empty.title')).toBeTruthy();
    expect(within(empty).getByText('mediaStudio:empty.subtitleNote')).toBeTruthy();
    expect(within(empty).queryByText('mediaStudio:empty.transcribe')).toBeNull();
    expect(empty.querySelector('.study-shell-empty-state__icon')).toBeNull();
    expect(empty.querySelector('[class*="rounded-2xl"]')).toBeNull();
    fireEvent.click(within(empty).getByRole('button', { name: /mediaStudio:import.button/ }));
    expect(imp.pick).toHaveBeenCalled();
    expect(within(empty).getByRole('button', { name: /mediaStudio:import.bilibili/ })).toBeTruthy();
    expect(screen.getByTestId('dropzone').dataset.enabled).toBe('true');
    expect(document.querySelector('[data-media-import-bar]')).toBeNull();
  });

  it('empty library offers import only once: the classic titlebar keeps just the title', () => {
    const titlebar = document.createElement('div');
    document.body.appendChild(titlebar);
    render(<MediaLibraryPage library={library([])} importer={importer(false)} onOpen={vi.fn()} isSmallScreen={false} titlebarTarget={titlebar} />);
    expect(within(titlebar).getByText('mediaStudio:title')).toBeTruthy();
    expect(within(titlebar).queryByRole('button', { name: /mediaStudio:import.button/ })).toBeNull();
    expect(screen.getAllByRole('button', { name: /mediaStudio:import.button/ })).toHaveLength(1);
    titlebar.remove();
  });

  it('titlebar keeps import when the list has items or failed to load', () => {
    const titlebar = document.createElement('div');
    document.body.appendChild(titlebar);
    const failed = { ...library([]), error: 'boom' };
    const { unmount } = render(<MediaLibraryPage library={failed} importer={importer(false)} onOpen={vi.fn()} isSmallScreen={false} titlebarTarget={titlebar} />);
    expect(within(titlebar).getByRole('button', { name: /mediaStudio:import.button/ })).toBeTruthy();
    unmount();
    render(<MediaLibraryPage library={library([item('a')])} importer={importer(false)} onOpen={vi.fn()} isSmallScreen={false} titlebarTarget={titlebar} />);
    expect(within(titlebar).getByRole('button', { name: /mediaStudio:import.button/ })).toBeTruthy();
    titlebar.remove();
  });

  it('lists rows by recent activity with status chips, progress and filter counts', () => {
    const onOpen = vi.fn();
    const items = [
      item('fresh'),
      item('watching', { progress: { lastPositionMs: 300_000, watchedMs: 300_000, finished: false }, lastWatchedAt: T0 + 1000 }),
      item('running', { transcript: { status: 'running', completedSegments: 2, totalSegments: 8, failedSegments: 0, source: 'asr' }, updatedAt: T0 + 500 }),
      item('done', { transcript: { status: 'completed', completedSegments: 8, totalSegments: 8, failedSegments: 0, source: 'import' } }),
    ];
    render(<MediaLibraryPage library={library(items)} importer={importer(false)} onOpen={onOpen} isSmallScreen={false} titlebarTarget={null} />);

    const rows = Array.from(document.querySelectorAll('[data-media-row]')).map((el) => el.getAttribute('data-media-row'));
    expect(rows).toEqual(['watching', 'running', 'done', 'fresh']);
    const chip = (id: string) => document.querySelector(`[data-media-row="${id}"] [data-transcript-chip]`)?.getAttribute('data-transcript-chip');
    expect(chip('running')).toBe('running');
    expect(chip('done')).toBe('imported');
    expect(chip('fresh')).toBe('none');
    expect(document.querySelector('[data-media-row="watching"] [role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('50');
    expect(document.querySelector('[data-media-row="fresh"] [role="progressbar"]')).toBeNull();

    // 筛选：已转写 → 只剩 done
    fireEvent.click(screen.getByRole('radio', { name: /mediaStudio:filter.transcribed/ }));
    expect(Array.from(document.querySelectorAll('[data-media-row]')).map((el) => el.getAttribute('data-media-row'))).toEqual(['done']);

    fireEvent.click(screen.getByRole('button', { name: 'mediaStudio:row.open' }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'done' }));
  });

  it.each([
    ['srt', 'Srt', '1\n00:00:01,250 --> 00:00:02,500\nA < B'],
    ['vtt', 'Vtt', 'WEBVTT\n\n00:00:01.250 --> 00:00:02.500\nA &lt; B\n'],
    ['txt', 'Txt', 'A < B'],
  ])('exports the selected lesson as %s from the web library menu', async (format, label, content) => {
    vi.spyOn(platform, 'isWebUiShell').mockReturnValue(true);
    notify.mockClear();
    const save = vi.spyOn(fileManager, 'saveTextFile').mockResolvedValue({ canceled: false });
    const lesson = item('lesson.1', {
      transcript: { status: 'partial', completedSegments: 1, totalSegments: 2, failedSegments: 1, source: 'asr' },
    });
    render(<MediaLibraryPage library={library([lesson])} importer={importer(false)} onOpen={vi.fn()} isSmallScreen={false} titlebarTarget={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'mediaStudio:row.more' }));
    const invoke = vi.spyOn(core, 'invoke').mockResolvedValueOnce({
      status: 'partial', progress: null,
      segments: [
        { idx: 0, start_ms: 1250, end_ms: 2500, text: 'A < B', status: 1 },
        { idx: 1, start_ms: 2500, end_ms: 3500, text: 'incomplete', status: 2 },
      ],
    });
    fireEvent.click(screen.getByRole('menuitem', { name: `learningHub:mediaTranscript.export${label}` }));
    await vi.dynamicImportSettled();
    expect(invoke).toHaveBeenCalledWith('media_transcript_get', { resourceId: lesson.id });
    expect(notify).toHaveBeenCalledWith('success', 'learningHub:mediaTranscript.exportSuccess');
    expect(save).toHaveBeenCalledWith({
      defaultFileName: `lesson.1.${format}`,
      content,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    });
  });

  it('phone: collapses import into compact menu without redundant bottom bar, system picker accepts audio/video MIME first, no drag zone', () => {
    const imp = importer(true);
    render(<MediaLibraryPage library={library([item('a')])} importer={imp} onOpen={vi.fn()} isSmallScreen titlebarTarget={null} />);
    expect(document.querySelector('[data-media-import-bar]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /mediaStudio:import.button/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /mediaStudio:import.button/ }));
    expect(imp.pick).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /mediaStudio:import.button/ }));
    expect(screen.getByRole('menuitem', { name: /mediaStudio:import.bilibili/ })).toBeTruthy();
    const input = document.querySelector('[data-media-import-input]') as HTMLInputElement;
    expect(input.multiple).toBe(true);
    expect(input.accept.startsWith('audio/*,video/*')).toBe(true);
    expect(screen.getByTestId('dropzone').dataset.enabled).toBe('false');
    // 桌面窄窗仍保留鼠标可点的菜单。
    expect(screen.getByRole('button', { name: 'mediaStudio:row.more' })).toBeTruthy();
  });

  it('touch: tap opens, hold presents actions without opening, selection remains explicit', async () => {
    vi.spyOn(platform, 'isMobilePlatform').mockReturnValue(true);
    const onOpen = vi.fn();
    render(<MediaLibraryPage library={library([item('a')])} importer={importer(false)} onOpen={onOpen} isSmallScreen titlebarTarget={null} />);
    const row = screen.getByRole('button', { name: 'mediaStudio:row.open' });
    expect(screen.queryByRole('button', { name: 'mediaStudio:row.more' })).toBeNull();
    fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledOnce();
    const touch = { clientX: 96, clientY: 137 };
    fireEvent.pointerDown(row, { ...touch, pointerType: 'touch' });
    fireEvent.touchStart(row, { touches: [touch] });
    const select = await screen.findByRole('menuitem', { name: 'mediaStudio:select.toggle' });
    fireEvent.pointerUp(row, { ...touch, pointerType: 'touch' });
    fireEvent.touchEnd(row, { touches: [] });
    fireEvent.click(row, { detail: 1 });
    expect(onOpen).toHaveBeenCalledOnce();
    expect(screen.getByRole('menuitem', { name: 'mediaStudio:row.rename' })).toBeTruthy();
    fireEvent.click(select);
    const box = screen.getByRole('checkbox', { name: 'mediaStudio:select.row' });
    expect(box.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(box);
    expect(box.getAttribute('aria-checked')).toBe('false');
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it('Bilibili link button opens the import dialog; link rows show a badge without the .bilibili suffix', () => {
    const items = [
      item('link', {
        name: '线性代数 P2 矩阵.bilibili',
        mimeType: 'video/x-bilibili',
        isLink: true,
        coverUrl: 'https://i0.hdslb.com/bfs/archive/a.jpg',
      }),
      item('local'),
    ];
    render(<MediaLibraryPage library={library(items)} importer={importer(false)} onOpen={vi.fn()} isSmallScreen={false} titlebarTarget={null} />);

    const linkRow = document.querySelector('[data-media-row="link"]') as HTMLElement;
    expect(within(linkRow).getByText('线性代数 P2 矩阵')).toBeTruthy();
    expect(linkRow.querySelector('[data-media-link-badge]')).toBeTruthy();
    expect(document.querySelector('[data-media-row="local"] [data-media-link-badge]')).toBeNull();
    // 封面：referrerpolicy 必须先于 src 设置（WebKit 设 src 即发请求，B 站图床拒绝本地 Referer）
    const cover = linkRow.querySelector('img') as HTMLImageElement;
    expect(cover.getAttribute('src')).toBe('https://i0.hdslb.com/bfs/archive/a.jpg');
    const attrs = [...cover.attributes].map((attr) => attr.name);
    expect(attrs.indexOf('referrerpolicy')).toBeLessThan(attrs.indexOf('src'));
    expect(document.querySelector('[data-media-row="local"] img')).toBeNull();
    // 封面加载失败退回图标
    fireEvent.error(cover);
    expect(linkRow.querySelector('img')).toBeNull();

    expect(document.querySelector('[data-bilibili-dialog]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /mediaStudio:import.bilibili/ }));
    expect(document.querySelector('[data-bilibili-dialog="create"]')).toBeTruthy();
  });

  it('hides the internal title in workbench windows while preserving counts and actions', () => {
    const { rerender } = render(
      <MediaLibraryPage
        library={library([])}
        importer={importer(false)}
        onOpen={vi.fn()}
        isSmallScreen={false}
        titlebarTarget={null}
        hideInternalTitle
      />,
    );
    expect(screen.queryByText('mediaStudio:title')).toBeNull();
    expect(document.querySelector('[data-media-library-toolbar]')).toBeNull();

    rerender(
      <MediaLibraryPage
        library={library([item('a')])}
        importer={importer(false)}
        onOpen={vi.fn()}
        isSmallScreen={false}
        titlebarTarget={null}
        hideInternalTitle
      />,
    );
    expect(screen.queryByText('mediaStudio:title')).toBeNull();
    expect(screen.getByText('mediaStudio:count:1')).toBeTruthy();
    expect(screen.getByRole('button', { name: /mediaStudio:import.button/ })).toBeTruthy();
  });
});

describe('MediaLibraryPage subtitle selection', () => {
  const link = (page: number) => normalizeLinkDescriptor({
    bvid: 'BV1111111111', page, url: `https://www.bilibili.com/video/BV1111111111?p=${page}`,
  });
  const probe = normalizeProbe({
    ...link(2), title: '两节课', pages: [{ page: 1, part: '第一节' }, { page: 2, part: '第二节' }],
    tracks: [{ lan: 'zh-CN', lanDoc: '中文' }], defaultLan: 'zh-CN',
  });
  const transcript = normalizeTranscript({ segments: [{ idx: 0, startMs: 0, endMs: 1000, text: 'B', status: 'done' }] });
  const input = () => document.querySelector<HTMLInputElement>('[data-bilibili-link-input]')!;
  const confirm = () => document.querySelector<HTMLButtonElement>('[data-bilibili-confirm]')!;

  function pending<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
    return { promise, resolve, reject };
  }

  function setup(isSmallScreen = false) {
    notify.mockClear();
    const rows = ['a', 'b'].map((id) => item(id, { name: '同名.bilibili', mimeType: 'video/x-bilibili', isLink: true }));
    const lib = library([...rows, item('local', { name: '同名' })]);
    const onOpenId = vi.fn();
    const first = pending<ReturnType<typeof link>>();
    const read = vi.spyOn(bilibiliLinkApi, 'getLink').mockResolvedValue(link(2)).mockReturnValueOnce(first.promise);
    const parse = vi.spyOn(bilibiliLinkApi, 'probe').mockResolvedValue(probe);
    const cancel = vi.spyOn(bilibiliLinkApi, 'cancel').mockResolvedValue(undefined);
    const attach = vi.spyOn(bilibiliLinkApi, 'importSubtitle').mockResolvedValue(transcript);
    const props = { library: lib, importer: importer(false), onOpen: vi.fn(), onOpenId, isSmallScreen, titlebarTarget: null };
    const view = render(<MediaLibraryPage {...props} />);
    const request = (seq: number) => view.rerender(<MediaLibraryPage {...props} bilibiliRequestSeq={seq} />);
    choose('a');
    expect(read).toHaveBeenCalledExactlyOnceWith('a');
    expect(input()).toBeNull();
    return { first, read, parse, cancel, attach, onOpenId, request, refresh: lib.refresh, unmount: view.unmount };
  }

  function choose(id: string) {
    const row = document.querySelector<HTMLElement>(`[data-media-row="${id}"]`)!;
    fireEvent.click(within(row).getByRole('button', { name: 'mediaStudio:row.more' }));
    const action = id === 'local' ? 'fromLink' : 'refetch';
    fireEvent.click(screen.getByRole('menuitem', { name: `learningHub:mediaBilibili.${action}` }));
  }

  it('keeps a confirmed import and its success feedback when the first row answers late', async () => {
    const { first, read, parse, cancel, attach, refresh, onOpenId } = setup();
    const saved = pending<typeof transcript>();
    attach.mockReturnValueOnce(saved.promise);
    choose('b');
    expect(read.mock.calls).toEqual([['a'], ['b']]);
    await screen.findByText(probe.title);
    fireEvent.click(confirm());
    expect(attach).toHaveBeenCalledExactlyOnceWith('b', link(2).url, 2, 'zh-CN', expect.any(String));
    await act(async () => first.resolve(link(1)));
    expect(cancel).not.toHaveBeenCalled();
    expect(parse).toHaveBeenCalledExactlyOnceWith(link(2).url, 2, expect.any(String));
    expect(confirm()).toBeDisabled();
    await act(async () => saved.resolve(transcript));
    expect(refresh).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledExactlyOnceWith('success', 'learningHub:mediaBilibili.attached:1');
    expect(onOpenId).not.toHaveBeenCalled();
  });

  it.each([1, 2])('keeps the last A after A → B → A even if the first A returns P%i', async (page) => {
    const { first, read, parse, attach } = setup();
    const second = pending<ReturnType<typeof link>>();
    read.mockReturnValueOnce(second.promise);
    choose('b');
    choose('a');
    expect(read.mock.calls).toEqual([['a'], ['b'], ['a']]);
    await screen.findByText(probe.title);
    await act(async () => second.resolve(link(1)));
    await act(async () => first.resolve(link(page)));
    expect(notify).not.toHaveBeenCalled();
    expect(parse).toHaveBeenCalledExactlyOnceWith(link(2).url, 2, expect.any(String));
    expect(input()).toHaveValue(link(2).url);
    await act(async () => { fireEvent.click(confirm()); });
    expect(attach).toHaveBeenCalledExactlyOnceWith('a', link(2).url, 2, 'zh-CN', expect.any(String));
  });

  it('ignores the first reply while a second selection of the same resource is pending', async () => {
    const { first, read, parse } = setup();
    const latest = pending<ReturnType<typeof link>>();
    read.mockReturnValueOnce(latest.promise);
    choose('a');
    expect(read.mock.calls).toEqual([['a'], ['a']]);
    await act(async () => first.resolve(link(2)));
    expect(input()).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    await act(async () => latest.resolve(link(2)));
    expect(input()).toHaveValue(link(2).url);
    expect(parse).toHaveBeenCalledOnce();
  });

  it('reports a current failure once, supports retry and keeps a failed import open', async () => {
    const { first, attach, refresh } = setup();
    await act(async () => first.reject(new Error('读取失败')));
    expect(notify).toHaveBeenCalledExactlyOnceWith('error', '读取失败', 'learningHub:mediaBilibili.loadFailed');
    choose('a');
    await screen.findByText(probe.title);
    attach.mockRejectedValueOnce(new Error('导入失败'));
    fireEvent.click(confirm());
    await screen.findByText('导入失败');
    expect(confirm()).toBeEnabled();
    expect(refresh).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledOnce();
  });

  it.each(['escape', 'cancel', 'overlay'])('does not reopen after %s and allows the same row to be selected again', async (via) => {
    const { first, parse, cancel } = setup();
    choose('b');
    await screen.findByText(probe.title);
    if (via === 'escape') fireEvent.keyDown(document, { key: 'Escape' });
    if (via === 'cancel') fireEvent.click(screen.getByRole('button', { name: 'common:cancel' }));
    if (via === 'overlay') fireEvent.click(document.querySelector('[data-overlay-container]')!.firstElementChild!);
    await waitFor(() => expect(input()).toBeNull());
    await act(async () => first.resolve(link(1)));
    expect(input()).toBeNull();
    choose('b');
    await screen.findByText(probe.title);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();
  });

  it.each(['button', 'menu', 'external', 'attach'])('lets %s replace the pending lookup', async (entry) => {
    const { first, read, parse, request, attach, refresh, onOpenId } = setup(entry === 'menu');
    if (entry === 'button') fireEvent.click(document.querySelector('[data-media-bilibili]')!);
    if (entry === 'external') request(1);
    if (entry === 'attach') choose('local');
    if (entry === 'menu') {
      fireEvent.click(screen.getByRole('button', { name: 'mediaStudio:import.button' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'mediaStudio:import.bilibili' }));
    }
    fireEvent.change(input(), { target: { value: 'BV2222222222' } });
    await act(async () => first.resolve(link(1)));
    expect(input()).toHaveValue('BV2222222222');
    expect(document.querySelector('[data-bilibili-dialog]')?.getAttribute('data-bilibili-dialog'))
      .toBe(entry === 'attach' ? 'attach' : 'create');
    expect(read).toHaveBeenCalledOnce();
    expect(parse).not.toHaveBeenCalled();
    const created = entry !== 'external';
    const create = vi.spyOn(bilibiliLinkApi, 'create').mockResolvedValue(normalizeCreateResult({
      fileId: 'saved', name: '同名.bilibili', segments: 3, created,
    }));
    fireEvent.click(screen.getByRole('button', { name: 'learningHub:mediaBilibili.parse' }));
    await screen.findByText(probe.title);
    await act(async () => { fireEvent.click(confirm()); });
    expect(refresh).toHaveBeenCalledOnce();
    if (entry === 'attach') {
      expect(attach).toHaveBeenCalledExactlyOnceWith('local', 'BV2222222222', 2, 'zh-CN', expect.any(String));
      expect(onOpenId).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    } else {
      expect(create).toHaveBeenCalledExactlyOnceWith('BV2222222222', 2, 'zh-CN', expect.any(String));
      expect(onOpenId).toHaveBeenCalledExactlyOnceWith('saved');
      const key = created ? 'created' : 'updated';
      expect(notify).toHaveBeenCalledExactlyOnceWith('success', `learningHub:mediaBilibili.${key}:3`);
    }
  });

  it('keeps batch ownership through a repeated create request and summarizes a stop without opening a file', async () => {
    const { first, request, cancel, refresh, onOpenId } = setup();
    const page = pending<ReturnType<typeof normalizeCreateResult>>();
    const create = vi.spyOn(bilibiliLinkApi, 'create').mockReturnValueOnce(page.promise);
    request(1);
    fireEvent.change(input(), { target: { value: probe.bvid } });
    fireEvent.click(screen.getByRole('button', { name: 'learningHub:mediaBilibili.parse' }));
    await screen.findByText(probe.title);
    fireEvent.click(document.querySelector('[data-bilibili-select-all]')!);
    fireEvent.click(confirm());
    request(2);
    await act(async () => first.reject(new Error('旧的读取失败')));
    expect(cancel).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(cancel).toHaveBeenCalledExactlyOnceWith(create.mock.calls[0][3]);
    await act(async () => page.resolve(normalizeCreateResult({ fileId: 'p1', created: true, segments: 3 })));
    expect(refresh).toHaveBeenCalledOnce();
    expect(onOpenId).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledExactlyOnceWith('warning',
      'learningHub:mediaBilibili.batchDone:1；learningHub:mediaBilibili.batchStopped:1');
    expect(document.querySelector('[data-bilibili-page-check="1"]')).toHaveAttribute('data-state', 'unchecked');
    expect(document.querySelector('[data-bilibili-page-check="2"]')).toHaveAttribute('data-state', 'checked');
  });

  it('allows selection shortcuts while loading and ignores errors after unmount', async () => {
    const { first, unmount } = setup();
    fireEvent.click(document.querySelector('[data-media-select-toggle]')!);
    fireEvent.keyDown(window, { key: 'a', ctrlKey: true });
    expect(screen.getByText('mediaStudio:select.count:3')).toBeTruthy();
    unmount();
    await act(async () => first.reject(new Error('过期读取')));
    expect(notify).not.toHaveBeenCalled();
  });
});
