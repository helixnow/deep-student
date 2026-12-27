import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLearningHubSidebarController } from '../../useLearningHubSidebarController';
import { UnifiedDragDropZone, FILE_TYPES } from '@/components/shared/UnifiedDragDropZone';
import * as uploads from '@/utils/stagedUpload';
import { libraryFileSizeError } from '../libraryImportSize';
import { captureBrowserDrop } from '../../../../../web/shared/browserFileDrop';

type Payload = {
  type: 'enter' | 'drop' | 'leave';
  paths?: string[];
  entries?: { path: string; kind: 'directory' | 'file' }[];
  position?: { x: number; y: number };
};

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), create: vi.fn(), staged: vi.fn(), dialog: vi.fn(), notify: vi.fn(), open: vi.fn(),
  native: false, space: { activeSpaceId: 'alpha' },
  handlers: new Set<(event: { payload: Payload }) => void>(),
  finder: {
    currentPath: { viewKind: 'folder', folderId: 'fld_a', typeFilter: null, breadcrumbs: [] },
    selectedIds: new Set(), searchQuery: '', items: [], history: [], inlineEdit: {},
    refresh: vi.fn(), queryItemsForPath: vi.fn(),
  },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async (fn: (event: { payload: Payload }) => void) => {
    mocks.handlers.add(fn);
    return () => mocks.handlers.delete(fn);
  } }),
}));
vi.mock('@/utils/guardedListen', () => ({ guardedListen: async () => () => {} }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: mocks.dialog }));
vi.mock('@/utils/platform', () => ({ isAndroidMobileShell: () => !mocks.native, isWebUiShell: () => false }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mocks.notify }));
vi.mock('@/debug-panel/hooks/usePageLifecycle', () => ({ usePageMount: vi.fn() }));
vi.mock('@/debug-panel/debugMasterSwitch', () => ({ debugLog: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/i18n', () => ({ default: { language: 'en-US', t: (key: string) => key } }));
vi.mock('react-i18next', () => {
  const t = (key: string, options?: { size?: string; names?: string }) =>
    options?.size ? key + ' ' + options.size : options?.names ?? key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/hooks/useViewVisibility', () => ({ useViewVisibility: () => ({ isActive: true }) }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isSmallScreen: false }) }));
vi.mock('@/stores/studySpaceStore', () => ({
  useStudySpaceStore: Object.assign((selector: (state: typeof mocks.space) => unknown) => selector(mocks.space), {
    getState: () => mocks.space,
  }),
}));
vi.mock('@/features/learning-hub/stores/finderStore', () => {
  const store = Object.assign(() => mocks.finder, { getState: () => mocks.finder });
  return { useFinderStoreFor: () => store };
});
vi.mock('@/features/learning-hub/hooks', () => ({
  useVfsContextInject: () => ({ getReferenceTarget: () => null }),
}));
vi.mock('@/features/learning-hub/components/finder', () => ({ FinderQuickAccess: () => null }));
vi.mock('@/features/learning-hub/sidebar/useMemoryFolderDisplay', () => ({
  useMemoryFolderDisplay: () => ({ displayBreadcrumbs: [] }),
}));
vi.mock('@/features/learning-hub/sidebar/useFinderHostLifecycle', () => ({ useFinderHostLifecycle: vi.fn() }));
vi.mock('@/features/learning-hub/sidebar/finderLoadEffect', () => ({ runFinderLoadEffect: vi.fn() }));
vi.mock('@/features/learning-hub/sidebar/useDstuWatchRefresh', () => ({ useDstuWatchRefresh: vi.fn() }));
vi.mock('@/features/learning-hub/sidebar/favoriteCount', () => ({ subscribeFavoriteCount: vi.fn() }));
vi.mock('@/features/learning-hub/sidebar/useSidebarChatActions', () => ({
  useSidebarReferenceToChat: vi.fn(), useMakeCardsAction: vi.fn(),
}));
vi.mock('@/command-palette/hooks/useCommandEvents', () => ({ useCommandEvents: vi.fn() }));
vi.mock('@/dstu', () => ({ dstu: {} }));
vi.mock('@/dstu/adapters/notesDstuAdapter', () => ({ notesDstuAdapter: {} }));
vi.mock('@/dstu/adapters/attachmentDstuAdapter', () => ({
  attachmentDstuAdapter: { create: mocks.create, createFromStagedUpload: mocks.staged },
}));
vi.mock('@/dstu/adapters/textbookDstuAdapter', () => ({ textbookDstuAdapter: {} }));
vi.mock('@/utils/tauriApi', () => ({ TauriAPI: {} }));

function Finder({ hostId = 'finder', visible = true, open = mocks.open }: { hostId?: string; visible?: boolean; open?: typeof mocks.open }) {
  const state = useLearningHubSidebarController({ mode: 'fullscreen', hostId, sessionActive: visible, onOpenApp: open });
  return <>
    <button onClick={state.handleNewTextbook}>Import</button>
    <input type="file" ref={state.finderFileInputRef} multiple data-testid="input" onChange={state.handleWebFileInputChange} />
    <UnifiedDragDropZone zoneId="learning-hub-finder" enabled={state.isDragDropEnabled}
      validateLibraryFileSize={(name, size) => libraryFileSizeError(name, size, state.t)}
      onFilesDropped={state.handleFilesDrop} onPathsDropped={state.handlePathsDrop}
      acceptedFileTypes={[FILE_TYPES.IMAGE, FILE_TYPES.DOCUMENT, FILE_TYPES.CODE]} />
  </>;
}

function changeFolder(id: string) {
  mocks.finder.currentPath = { ...mocks.finder.currentPath, folderId: id };
}

const input = () => screen.getByTestId('input') as HTMLInputElement;
const pick = () => fireEvent.click(screen.getByText('Import'));
const choose = (name = 'data.csv') => fireEvent.change(input(), { target: { files: [new File(['abc'], name)] } });
const result = { ok: true, value: { id: 'file_1', type: 'file', name: 'sample', path: '/file_1' } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.native = false;
  mocks.space.activeSpaceId = 'alpha';
  changeFolder('fld_a');
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  mocks.create.mockResolvedValue(result);
  mocks.staged.mockResolvedValue(result);
  mocks.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'get_file_size') return 3;
    if (cmd === 'read_file_bytes') return new Uint8Array([1, 2, 3]);
    if (cmd === 'staged_upload_from_path') return { uploadId: 'u', size: 3 };
    if (cmd === 'vfs_import_directory') return { rootFolderId: 'fld_new', entries: [], hasMore: false };
    throw new Error(cmd);
  });
});
afterEach(() => {
  cleanup();
  mocks.handlers.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Finder picker ownership', () => {
  describe.each(['web', 'native'])('%s shared imports', route => {
    it.each(['first', 'repeat'])('keeps feedback for a %s association with its mounted picker', async attempt => {
      mocks.native = route === 'native';
      changeFolder('fld_b');
      const create = mocks.native ? mocks.staged : mocks.create;
      const shared = { ...result, value: { ...result.value, name: 'lesson.mp4', metadata: { sharedImport: true } } };
      const view = render(<Finder />);
      const select = async () => {
        if (mocks.native) mocks.dialog.mockResolvedValueOnce(['lesson.mp4']);
        await act(async () => {
          pick();
          if (!mocks.native) choose('lesson.mp4');
        });
      };
      if (attempt === 'repeat') {
        create.mockResolvedValueOnce(shared);
        await select();
        await waitFor(() => expect(mocks.open).toHaveBeenCalledOnce());
        expect(mocks.notify.mock.calls.map(([kind, key]) => [kind, key])).toEqual([
          ['info', 'finder.dragDrop.sharedImport'], ['success', 'finder.dragDrop.importSuccess'],
        ]);
        expect(mocks.finder.refresh).toHaveBeenCalledOnce();
        vi.clearAllMocks();
      }

      const pending = Promise.withResolvers<typeof shared>();
      create.mockReturnValueOnce(pending.promise);
      await select();
      await waitFor(() => expect(create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: 'lesson.mp4' }), 'file', expect.objectContaining({ folderId: 'fld_b' })));
      view.unmount();
      render(<Finder />);
      await act(async () => { pending.resolve(shared); });
      expect(mocks.notify).not.toHaveBeenCalled();
      expect(mocks.finder.refresh).not.toHaveBeenCalled();
      expect(mocks.open).not.toHaveBeenCalled();
    });
  });

  it.each(['folder', 'space', 'host', 'away and back'])('discards a late result after switching %s, then reopens', async (mode) => {
    const view = render(<Finder />);
    pick();
    if (mode === 'space') mocks.space.activeSpaceId = 'beta';
    if (mode === 'folder' || mode === 'away and back') changeFolder('fld_b');
    view.rerender(<Finder hostId={mode === 'host' ? 'second' : 'finder'} />);
    if (mode === 'away and back') {
      changeFolder('fld_a');
      view.rerender(<Finder />);
    }
    await act(async () => { choose('old.csv'); });
    expect(mocks.create).not.toHaveBeenCalled();
    pick();
    await act(async () => { choose('new.csv'); });
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'new.csv' }), 'file',
      expect.objectContaining({ folderId: mocks.finder.currentPath.folderId }));
  });

  it('releases cancel and empty change, ignores a late change and supports direct empty-state clicks', async () => {
    render(<Finder />);
    const click = vi.spyOn(input(), 'click');
    pick();
    pick();
    expect(click).toHaveBeenCalledTimes(1);
    fireEvent(input(), new Event('cancel'));
    await act(async () => { choose('stale.csv'); });
    expect(mocks.create).not.toHaveBeenCalled();
    pick();
    fireEvent.change(input(), { target: { files: [] } });
    input().click();
    await act(async () => { choose(); });
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it('releases a WebView missing cancel, without discarding a delayed change or a new selection', async () => {
    vi.useFakeTimers();
    const view = render(<Finder />);
    const click = vi.spyOn(input(), 'click');
    pick();
    fireEvent.focus(window);
    act(() => vi.advanceTimersByTime(500));
    pick();
    expect(click).toHaveBeenCalledTimes(2);
    fireEvent.focus(window);
    await act(async () => { choose(); });
    pick();
    act(() => vi.advanceTimersByTime(600));
    await act(async () => { choose('next.csv'); });
    expect(mocks.create.mock.calls.map(([file]) => file.name)).toEqual(['data.csv', 'next.csv']);
    pick();
    fireEvent.focus(window);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('accepts a slow provider change after the focus cancellation grace period', async () => {
    vi.useFakeTimers();
    render(<Finder />);
    pick();
    fireEvent.focus(window);
    act(() => vi.advanceTimersByTime(900));
    await act(async () => { choose('downloaded.csv'); });
    expect(mocks.create).toHaveBeenCalledOnce();
  });

  it('drops the pending selection when its host is hidden and reactivated', async () => {
    const view = render(<Finder />);
    pick();
    view.rerender(<Finder visible={false} />);
    view.rerender(<Finder />);
    await act(async () => { choose('stale.csv'); });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('invalidates an outstanding native selection when the destination changes', async () => {
    mocks.native = true;
    const dialog = Promise.withResolvers<string[]>();
    mocks.dialog.mockReturnValueOnce(dialog.promise);
    const view = render(<Finder />);
    pick();
    pick();
    expect(mocks.dialog).toHaveBeenCalledTimes(1);
    changeFolder('fld_b');
    view.rerender(<Finder />);
    await act(async () => { dialog.resolve(['/old.png']); });
    expect(mocks.invoke).not.toHaveBeenCalled();
    mocks.dialog.mockResolvedValueOnce(['/fresh.png']);
    await act(async () => { pick(); });
    await waitFor(() => expect(mocks.staged).toHaveBeenCalledOnce());
    expect(mocks.staged.mock.calls[0][2]).toEqual({ folderId: 'fld_b' });
  });

  it('keeps a confirmed upload in its folder without auto-opening it over a different view', async () => {
    const create = Promise.withResolvers<typeof result>();
    mocks.create.mockReturnValueOnce(create.promise);
    const view = render(<Finder />);
    pick();
    await act(async () => { choose('lecture.mp3'); });
    expect(mocks.create.mock.calls[0][2].folderId).toBe('fld_a');
    changeFolder('fld_b');
    view.rerender(<Finder />);
    await act(async () => { create.resolve(result); });
    expect(mocks.open).not.toHaveBeenCalled();
    expect(mocks.finder.refresh).not.toHaveBeenCalled();
  });
});

async function ready() {
  const zone = document.querySelector<HTMLElement>('[data-zone-id]')!;
  Object.defineProperties(zone, { offsetWidth: { value: 240 }, offsetHeight: { value: 300 } });
  zone.getBoundingClientRect = () => new DOMRect(0, 0, 240, 300);
  await act(async () => { await Promise.resolve(); });
  expect(mocks.handlers.size).toBe(1);
}
function emit(paths: string[]) {
  const entries = paths.map(path => ({ path, kind: path === '/Dir' ? 'directory' as const : 'file' as const }));
  for (const fn of Array.from(mocks.handlers)) fn({ payload: { type: 'drop', position: { x: 25, y: 25 }, paths, entries } });
}

describe('Finder bridge handoff', () => {
  it('keeps a staged target when a parent rerenders without changing destinations', async () => {
    const view = render(<Finder />);
    await ready();
    const deliver = captureBrowserDrop();
    view.rerender(<Finder open={vi.fn()} />);
    await act(async () => { expect(deliver(() => emit(['/original.png']))).toBe(true); });
    await waitFor(() => expect(mocks.staged).toHaveBeenCalledOnce());
    expect(mocks.staged.mock.calls[0][2].folderId).toBe('fld_a');
  });

  it('accepts the same media paths as the native picker in mixed drops', async () => {
    render(<Finder />);
    await ready();
    await act(async () => { emit(['/Dir', '/talk.mp3']); });
    await waitFor(() => expect(mocks.staged).toHaveBeenCalledOnce());
    expect(mocks.staged.mock.calls[0][0].name).toBe('talk.mp3');
  });

  it('does not deliver browser staging to the next folder', async () => {
    const view = render(<Finder />);
    await ready();
    const deliver = captureBrowserDrop();
    changeFolder('fld_b');
    view.rerender(<Finder />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { expect(deliver(() => emit(['/staged.png']))).toBe(false); });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('hands a native folder and loose file to one original target without copying the file into JS', async () => {
    const dir = Promise.withResolvers<unknown>();
    const invoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((cmd, ...args) => cmd === 'vfs_import_directory' ? dir.promise : invoke(cmd, ...args));
    const view = render(<Finder />);
    await ready();
    await act(async () => { emit(['/Dir', '/loose.png']); });
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('vfs_import_directory',
      expect.objectContaining({ targetFolderId: 'fld_a' })));
    changeFolder('fld_b');
    view.rerender(<Finder />);
    await act(async () => { dir.resolve({ entries: [], rootFolderId: 'fld_sub', hasMore: false }); });
    await waitFor(() => expect(mocks.staged).toHaveBeenCalledOnce());
    expect(mocks.staged.mock.calls[0][2]).toEqual({ folderId: 'fld_a' });
    expect(mocks.invoke.mock.calls.map(([cmd]) => cmd)).not.toContain('read_file_bytes');
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe('Finder media size limits', () => {
  const MiB = 1024 ** 2;
  const mediaLimit = 4096 * MiB;

  function file(name: string, size: number, type = '') {
    const input = new File([], name, { type });
    Object.defineProperties(input, {
      size: { value: size },
      arrayBuffer: { value: vi.fn().mockRejectedValue(new Error('unexpected full read')) },
    });
    return input;
  }

  it.each(['pick', 'drop'])('admits only supported media above the attachment limit on Web %s', async mode => {
    const stage = vi.spyOn(uploads, 'stageBlobUpload').mockResolvedValueOnce('lecture').mockResolvedValueOnce('book');
    render(<Finder />);
    const files = [
      file('lecture.MP4', 200 * MiB + 1),
      file('book.m4b', mediaLimit),
      file('oversize.mp4', mediaLimit + 1),
      file('notes.pdf', 200 * MiB + 1, 'video/mp4'),
      file('photo.png', 50 * MiB + 1, 'audio/mpeg'),
    ];
    if (mode === 'pick') {
      pick();
      fireEvent.change(input(), { target: { files } });
    } else {
      fireEvent.drop(document.querySelector('[data-zone-id]')!, { dataTransfer: { files, items: [] } });
    }
    await waitFor(() => expect(mocks.finder.refresh).toHaveBeenCalledOnce());
    const expected = [['lecture.MP4', 'video/mp4'], ['book.m4b', 'audio/mp4']];
    if (mode === 'pick') {
      expect(stage.mock.calls.map(([f]) => f)).toEqual(files.slice(0, 2));
      expect(mocks.staged.mock.calls.map(([file]) => [file.name, file.mimeType])).toEqual(expected);
      expect(mocks.staged.mock.calls.map(([file, type, meta]) => [file.uploadId, file.size, type, meta.folderId])).toEqual([
        ['lecture', 200 * MiB + 1, 'file', 'fld_a'], ['book', mediaLimit, 'file', 'fld_a'],
      ]);
      expect(mocks.create).not.toHaveBeenCalled();
    } else {
      expect(stage).not.toHaveBeenCalled();
      expect(mocks.create.mock.calls.map(([f, , meta]) => [f.name, meta.mimeType])).toEqual(expected);
    }
    for (const f of files) expect(f.arrayBuffer).not.toHaveBeenCalled();
    const messages = mocks.notify.mock.calls.flat().join(' ');
    for (const text of ['oversize.mp4', '4096.0', 'notes.pdf', '200.0', 'photo.png', '50.0']) {
      expect(messages).toContain(text);
    }
  });

  it('checks selected notes before reading their text and bounds nested media before staging', async () => {
    render(<Finder />);
    const note = file('lesson.md', 200 * MiB + 1, 'video/mp4');
    pick();
    fireEvent.change(input(), { target: { files: [note] } });
    await waitFor(() => expect(mocks.notify).toHaveBeenCalledWith('error', 'finder.dragDrop.importFailed',
      expect.stringContaining('200.0')));
    const video = file('large.mp4', mediaLimit + 1);
    const tree = { name: 'Clips', isDirectory: true, createReader: () => ({
      readEntries: vi.fn().mockImplementationOnce(read => read([
        { name: video.name, isFile: true, file: (resolve: (item: File) => void) => resolve(video) },
      ])).mockImplementation(read => read([])),
    }) };
    fireEvent.drop(document.querySelector('[data-zone-id]')!, { dataTransfer: {
      files: [], items: [{ kind: 'file', webkitGetAsEntry: () => tree }],
    } });
    await waitFor(() => expect(mocks.notify).toHaveBeenCalledWith('warning', expect.stringContaining('4096.0')));
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it.each(['pick', 'drop'])('preflights native %s once per path and stages only the accepted file', async mode => {
    const sizes = new Map([
      ['lesson.Mp4', mediaLimit], ['oversize.webm', mediaLimit + 1],
      ['document.pdf', 200 * MiB + 1], ['photo.jpg', 50 * MiB + 1],
    ]);
    mocks.native = true;
    mocks.invoke.mockImplementation(async (cmd, { path }) => {
      if (cmd === 'get_file_size') return sizes.get(path);
      if (cmd === 'staged_upload_from_path') return { uploadId: 'media', size: sizes.get(path) };
      throw new Error(cmd);
    });
    render(<Finder />);
    await ready();
    if (mode === 'pick') {
      mocks.dialog.mockResolvedValueOnce([...sizes.keys()]);
      pick();
    } else {
      await act(async () => { emit([...sizes.keys()]); });
    }
    await waitFor(() => expect(mocks.finder.refresh).toHaveBeenCalledOnce());
    expect(mocks.staged).toHaveBeenCalledExactlyOnceWith(
      { uploadId: 'media', name: 'lesson.Mp4', mimeType: 'video/mp4', size: mediaLimit },
      'file', { folderId: 'fld_a' },
    );
    expect(mocks.invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      ...Array(sizes.size).fill('get_file_size'), 'staged_upload_from_path',
    ]);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.notify.mock.calls.flat().join(' ')).toContain('4096.0');
  });

  it('rejects known empty native media before staging', async () => {
    render(<Finder />);
    await ready();
    mocks.invoke.mockResolvedValueOnce(0);
    await act(async () => { emit(['empty.mp4']); });
    expect(mocks.notify).toHaveBeenCalledWith('warning', expect.stringContaining('emptyFileReason'));
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('get_file_size', { path: 'empty.mp4' });
    expect(mocks.staged).not.toHaveBeenCalled();
  });

  it.each([0, mediaLimit + 1])('discards staged media of invalid size %s when the picker has no metadata', async size => {
    mocks.native = true;
    mocks.dialog.mockResolvedValueOnce(['talk.weba']);
    mocks.invoke.mockImplementation(async cmd => {
      if (cmd === 'get_file_size') throw new Error('size unavailable');
      if (cmd === 'staged_upload_from_path') return { uploadId: 'staged', size };
      if (cmd !== 'staged_upload_abort') throw new Error(cmd);
    });
    render(<Finder />);
    pick();
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('staged_upload_abort', { uploadId: 'staged' }));
    expect(mocks.staged).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith('error', 'finder.dragDrop.importFailed',
      expect.stringContaining(size ? '4096.0' : 'emptyFileReason'));
  });
});
