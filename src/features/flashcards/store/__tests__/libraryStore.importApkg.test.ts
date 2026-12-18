/**
 * libraryStore.importApkg 移动端虚拟 URI 分支契约：
 * - content:// 等虚拟 URI：先经后端 copy_file 落盘应用私有 tmp（含 .apkg 扩展名
 *   预检），再走同一条 import_apkg_to_library；导入后清理 tmp（best-effort）。
 * - 桌面端真实路径：保持直传，不产生 tmp。
 * - 非 .apkg 显示名：友好友拒绝，不触发后端 zip 解析错误。
 * - 不透明 document ID（无扩展名）：落盘为 import_*.apkg 后按 ZIP 魔数校验内容。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());
const copyFileMock = vi.hoisted(() => vi.fn());
const mkdirMock = vi.hoisted(() => vi.fn());
const removeMock = vi.hoisted(() => vi.fn());
const openMock = vi.hoisted(() => vi.fn());
const writeFileMock = vi.hoisted(() => vi.fn());
const usesAndroidSafMock = vi.hoisted(() => vi.fn(() => false));
const isWebUiShellMock = vi.hoisted(() => vi.fn(() => false));

function fakeHandle(bytes: number[]) {
  return {
    read: vi.fn(async (buf: Uint8Array) => {
      buf.set(bytes.slice(0, buf.length));
      return Math.min(bytes.length, buf.length);
    }),
    close: vi.fn(async () => undefined),
  };
}

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@tauri-apps/api/path', () => ({
  appDataDir: async () => '/data/app/com.deepstudent.app',
  join: async (...parts: string[]) => parts.join('/'),
}));
vi.mock('@tauri-apps/plugin-fs', () => ({
  mkdir: mkdirMock,
  remove: removeMock,
  open: openMock,
  writeFile: writeFileMock,
}));
vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/platform')>()),
  isWebUiShell: isWebUiShellMock,
}));
vi.mock('@/utils/fileManager', () => ({
  fileManager: {
    pickSingleFile: vi.fn(),
  },
  isVirtualUri: (path: string) => path.startsWith('content://'),
  extractFileName: (path: string) => decodeURIComponent(path.split('/').pop() || path),
  usesAndroidSaf: usesAndroidSafMock,
}));
vi.mock('@/utils/chatApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/chatApi')>()),
  copyFile: copyFileMock,
}));

import { fileManager } from '@/utils/fileManager';
import { useFlashcardsLibraryStore } from '../libraryStore';

const pickMock = fileManager.pickSingleFile as ReturnType<typeof vi.fn>;

describe('libraryStore.importApkg virtual URI staging', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usesAndroidSafMock.mockReturnValue(false);
    isWebUiShellMock.mockReturnValue(false);
    useFlashcardsLibraryStore.getState().reset();
  });

  it('stages content:// picks into app-private tmp then imports via the same command', async () => {
    pickMock.mockResolvedValue('content://com.android.providers.downloads/documents/abc%3Adeck.apkg');
    copyFileMock.mockResolvedValue(undefined);
    mkdirMock.mockResolvedValue(undefined);
    removeMock.mockResolvedValue(undefined);
    invokeMock.mockResolvedValue({ importedCards: 12, mediaImported: 26, mediaSkipped: 2, documentId: 'doc-1', reviewEnqueue: { enqueued: 12, withHistory: 5, suspended: 1 } });

    const outcome = await useFlashcardsLibraryStore.getState().importApkg();

    expect(outcome).toEqual({ status: 'imported', importedCards: 12, mediaImported: 26, mediaSkipped: 2, documentId: 'doc-1', reviewEnqueued: 12, reviewWithHistory: 5, reviewSuspended: 1 });
    // 落盘目录与文件名（带随机 UUID 前缀防并发覆盖；SAF document ID 中的 `:` 净化为 `_`，扩展名保留）
    const stagedArg = copyFileMock.mock.calls[0]?.[1] as string;
    expect(copyFileMock).toHaveBeenCalledWith(
      'content://com.android.providers.downloads/documents/abc%3Adeck.apkg',
      expect.stringMatching(/^\/data\/app\/com\.deepstudent\.app\/tmp_apkg_import\/[^/]+_abc_deck\.apkg$/),
    );
    // 走原导入命令的是落盘后的真实路径
    expect(invokeMock).toHaveBeenCalledWith('import_apkg_to_library', {
      path: stagedArg,
    });
    // 导入后清理 tmp（含目录递归建）
    expect(mkdirMock).toHaveBeenCalledWith('/data/app/com.deepstudent.app/tmp_apkg_import', { recursive: true });
    expect(removeMock).toHaveBeenCalledWith(stagedArg);
  });

  it('keeps the desktop path flow unchanged without staging', async () => {
    pickMock.mockResolvedValue('C:\\Users\\me\\Downloads\\deck.apkg');
    invokeMock.mockResolvedValue({ importedCards: 3 });

    const outcome = await useFlashcardsLibraryStore.getState().importApkg();

    expect(outcome).toEqual({ status: 'imported', importedCards: 3, reviewEnqueued: 0, reviewWithHistory: 0 });
    expect(copyFileMock).not.toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith('import_apkg_to_library', {
      path: 'C:\\Users\\me\\Downloads\\deck.apkg',
    });
    expect(removeMock).not.toHaveBeenCalled();
  });

  it('enters the refresh phase only after the import returns new cards', async () => {
    pickMock.mockResolvedValue('/Downloads/new.apkg');
    const phases: (string | null)[] = [];
    const unsubscribe = useFlashcardsLibraryStore.subscribe((state, previous) => {
      if (state.importPhase !== previous.importPhase) phases.push(state.importPhase);
    });
    invokeMock.mockImplementationOnce(async () => {
      expect(phases).toEqual(['importing']);
      return { importedCards: 12 };
    });
    const refresh = vi.spyOn(useFlashcardsLibraryStore.getState(), 'refresh').mockImplementation(async () => {
      expect(phases).toEqual(['importing', 'refreshing']);
      return true;
    });
    try {
      expect(await useFlashcardsLibraryStore.getState().importApkg()).toMatchObject({ status: 'imported' });
      expect(refresh).toHaveBeenCalledOnce();
      expect(phases).toEqual(['importing', 'refreshing', null]);
    } finally {
      refresh.mockRestore();
      unsubscribe();
    }
  });

  it('keeps the current library and skips additional queries for a duplicate package', async () => {
    pickMock.mockResolvedValue('/Downloads/same.apkg');
    invokeMock.mockResolvedValue({ importedCards: 0, documentId: 'doc-1' });
    useFlashcardsLibraryStore.setState({ total: 17 });

    const result = await useFlashcardsLibraryStore.getState().importApkg();

    expect(result).toMatchObject({ status: 'imported', importedCards: 0, documentId: 'doc-1' });
    expect(useFlashcardsLibraryStore.getState().total).toBe(17);
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual(['import_apkg_to_library']);
  });

  it('rejects non-apkg display names with a friendly error before staging', async () => {
    pickMock.mockResolvedValue('content://storage/document/notes.txt');

    const outcome = await useFlashcardsLibraryStore.getState().importApkg();

    expect(outcome.status).toBe('failed');
    expect(copyFileMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(useFlashcardsLibraryStore.getState().actionError).toBeTruthy();
  });

  it('accepts opaque content:// document IDs and validates the staged file by ZIP magic', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
    pickMock.mockResolvedValue('content://com.android.providers.downloads.documents/document/msf%3A1234');
    copyFileMock.mockResolvedValue(undefined);
    mkdirMock.mockResolvedValue(undefined);
    removeMock.mockResolvedValue(undefined);
    openMock.mockResolvedValue(fakeHandle([0x50, 0x4b, 0x03, 0x04, 0x14]));
    invokeMock.mockResolvedValue({ importedCards: 4 });

    const outcome = await useFlashcardsLibraryStore.getState().importApkg();

    const staged = copyFileMock.mock.calls[0]?.[1] as string;
    expect(staged).toMatch(/^\/data\/app\/com\.deepstudent\.app\/tmp_apkg_import\/[^/]+_import\.apkg$/);
    expect(outcome).toEqual({ status: 'imported', importedCards: 4, reviewEnqueued: 0, reviewWithHistory: 0 });
    expect(copyFileMock).toHaveBeenCalledWith(
      'content://com.android.providers.downloads.documents/document/msf%3A1234',
      staged,
    );
    expect(openMock).toHaveBeenCalledWith(staged, { read: true });
    expect(invokeMock).toHaveBeenCalledWith('import_apkg_to_library', { path: staged });
    expect(removeMock).toHaveBeenCalledWith(staged);
    vi.restoreAllMocks();
  });

  it('rejects opaque content:// picks whose content is not a ZIP and cleans up', async () => {
    pickMock.mockResolvedValue('content://com.android.providers.media.documents/document/446');
    copyFileMock.mockResolvedValue(undefined);
    mkdirMock.mockResolvedValue(undefined);
    removeMock.mockResolvedValue(undefined);
    openMock.mockResolvedValue(fakeHandle([0x25, 0x50, 0x44, 0x46]));

    const outcome = await useFlashcardsLibraryStore.getState().importApkg();

    expect(outcome.status).toBe('failed');
    expect(invokeMock).not.toHaveBeenCalled();
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(useFlashcardsLibraryStore.getState().actionError).toBeTruthy();
  });

  it('still reports success when tmp cleanup fails after a successful import', async () => {
    pickMock.mockResolvedValue('content://storage/deck.apkg');
    copyFileMock.mockResolvedValue(undefined);
    removeMock.mockRejectedValue(new Error('locked'));
    invokeMock.mockResolvedValue({ importedCards: 1 });

    const outcome = await useFlashcardsLibraryStore.getState().importApkg();

    expect(outcome).toEqual({ status: 'imported', importedCards: 1, reviewEnqueued: 0, reviewWithHistory: 0 });
    expect(removeMock).toHaveBeenCalled();
  });

  it('stages a dropped/picked DOM File via plugin-fs instead of /api/files/stage on native shells (Issue #612)', async () => {
    isWebUiShellMock.mockReturnValue(false);
    usesAndroidSafMock.mockReturnValue(true);
    mkdirMock.mockResolvedValue(undefined);
    writeFileMock.mockResolvedValue(undefined);
    removeMock.mockResolvedValue(undefined);
    invokeMock.mockResolvedValue({ importedCards: 8, reviewEnqueue: { enqueued: 8, withHistory: 0 } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const apkgFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00])], 'vocab.apkg', {
      type: 'application/octet-stream',
    });

    const outcome = await useFlashcardsLibraryStore.getState().importApkg({ file: apkgFile });

    const stagedFile = writeFileMock.mock.calls[0]?.[0] as string;
    expect(outcome).toEqual({ status: 'imported', importedCards: 8, reviewEnqueued: 8, reviewWithHistory: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mkdirMock).toHaveBeenCalledWith('/data/app/com.deepstudent.app/tmp_apkg_import', { recursive: true });
    expect(stagedFile).toMatch(/^\/data\/app\/com\.deepstudent\.app\/tmp_apkg_import\/[^/]+_vocab\.apkg$/);
    expect(writeFileMock).toHaveBeenCalledWith(
      stagedFile,
      expect.any(Uint8Array),
    );
    expect(invokeMock).toHaveBeenCalledWith('import_apkg_to_library', {
      path: stagedFile,
    });
    expect(removeMock).toHaveBeenCalledWith(stagedFile);
    fetchSpy.mockRestore();
  });

  it('uses /api/files/stage only in WebUI shell when importing a DOM File', async () => {
    isWebUiShellMock.mockReturnValue(true);
    invokeMock.mockResolvedValue({ importedCards: 5 });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ path: '/tmp/webui-staged/deck.apkg' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const apkgFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'deck.apkg');
    const outcome = await useFlashcardsLibraryStore.getState().importApkg({ file: apkgFile });

    expect(outcome).toEqual({ status: 'imported', importedCards: 5, reviewEnqueued: 0, reviewWithHistory: 0 });
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/files/stage?name=deck.apkg',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(writeFileMock).not.toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith('import_apkg_to_library', {
      path: '/tmp/webui-staged/deck.apkg',
    });
    fetchSpy.mockRestore();
  });

  it('passes MIME fallbacks to Android file picker and cleans up /deep-student/tmp/dialog-picks in finally', async () => {
    usesAndroidSafMock.mockReturnValue(true);
    removeMock.mockResolvedValue(undefined);
    pickMock.mockResolvedValue('/deep-student/tmp/dialog-picks/uuid-1/vocab.apkg');
    invokeMock.mockResolvedValue({ importedCards: 2 });

    const outcome = await useFlashcardsLibraryStore.getState().importApkg();

    expect(outcome).toEqual({ status: 'imported', importedCards: 2, reviewEnqueued: 0, reviewWithHistory: 0 });
    expect(pickMock).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: [{ name: 'Anki Deck', extensions: ['apkg', 'application/octet-stream', 'application/zip'] }],
      }),
    );
    expect(invokeMock).toHaveBeenCalledWith('import_apkg_to_library', {
      path: '/deep-student/tmp/dialog-picks/uuid-1/vocab.apkg',
    });
    expect(removeMock).toHaveBeenCalledWith('/deep-student/tmp/dialog-picks/uuid-1', { recursive: true });
  });

  it('cleans up /deep-student/tmp/dialog-picks even when import_apkg_to_library throws and uses distinct UUID prefixes for concurrent staging', async () => {
    usesAndroidSafMock.mockReturnValue(true);
    removeMock.mockResolvedValue(undefined);
    pickMock.mockResolvedValue('/deep-student/tmp/dialog-picks/uuid-fail/broken.apkg');
    invokeMock.mockRejectedValueOnce(new Error('corrupt zip'));

    const failed = await useFlashcardsLibraryStore.getState().importApkg();
    expect(failed.status).toBe('failed');
    expect(removeMock).toHaveBeenCalledWith('/deep-student/tmp/dialog-picks/uuid-fail', { recursive: true });

    writeFileMock.mockResolvedValue(undefined);
    invokeMock.mockResolvedValue({ importedCards: 1 });
    const fileA = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'same.apkg');
    const fileB = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'same.apkg');
    await Promise.all([
      useFlashcardsLibraryStore.getState().importApkg({ file: fileA }),
      useFlashcardsLibraryStore.getState().importApkg({ file: fileB }),
    ]);
    const writtenPaths = writeFileMock.mock.calls.map(([p]) => p as string);
    expect(writtenPaths).toHaveLength(2);
    expect(writtenPaths[0]).not.toBe(writtenPaths[1]);
  });
});
