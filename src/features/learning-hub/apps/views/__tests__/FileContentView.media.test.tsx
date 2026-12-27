import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';
import { LARGE_FILE_THRESHOLD } from '@/utils/base64FileUtils';
import type { MediaStudyViewProps } from '../media/MediaStudyView';
import { MEDIA_LOAD_TIMEOUT_MS } from '../media/useMediaPlayback';
import FileContentView from '../FileContentView';

const mock = vi.hoisted(() => ({
  invoke: vi.fn(),
  mobileBlob: vi.fn(),
  open: vi.fn(),
  copy: vi.fn(),
  notify: vi.fn(),
  canOpen: vi.fn(),
  stream: vi.fn(),
  mobile: vi.fn(),
  createUrl: vi.fn(),
  revokeUrl: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mock.invoke }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mock.notify }));
vi.mock('@/hooks/usePdfLoader', () => ({ usePdfLoader: () => ({}) }));
vi.mock('@/features/pdf/components/TextbookPdfViewer', () => ({ TextbookPdfViewer: () => null }));
vi.mock('../usePreviewPdfPageRefs', () => ({ usePreviewPdfPageRefs: () => ({}) }));
vi.mock('../usePdfFocusListener', () => ({ usePdfFocusListener: () => [] }));
vi.mock('@/features/learning-hub/useReferenceToChat', () => ({ useReferenceToChat: () => ({}) }));
vi.mock('../previewPersistence', () => ({ createPreviewPersistController: () => ({ dispose: vi.fn() }) }));
vi.mock('../EpubPreview', () => ({ default: () => null }));
vi.mock('../TextFilePreview', () => ({ TextFilePreview: () => null }));
vi.mock('../RichDocumentPreview', () => ({
  // Exercise the bounded fallback without desktop conversion.
  isDesktopOfficePreview: () => false,
  RichDocumentPreview: () => null,
}));
vi.mock('../../../dragDropRouting', () => ({ markdownConversionHandler: vi.fn() }));
vi.mock('@/utils/fileManager', () => ({ fileManager: { saveFromSource: mock.copy } }));
vi.mock('@/utils/systemFileOpener', () => ({ canOpenFilesExternally: mock.canOpen, openFileExternally: mock.open }));
vi.mock('@/utils/platform', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/platform')>(), isMobilePlatform: mock.mobile,
}));
vi.mock('../media/mediaStreamSource', () => ({ getMediaStreamUrl: mock.stream }));
vi.mock('../media/mobileMediaBlob', () => ({ getMobileMediaBlob: mock.mobileBlob }));
vi.mock('../media/MediaStudyView', async () => {
  const { useMediaPlayback } = await import('../media/useMediaPlayback');
  return {
    MediaStudyView({ src, onError, kind, sourceSizeBytes }: MediaStudyViewProps) {
      const { mediaRef } = useMediaPlayback<HTMLVideoElement>({ src, onError });
      return <video ref={mediaRef} src={src} data-testid={kind} data-size={sourceSizeBytes} />;
    },
  };
});

const file: DstuNode = {
  id: 'file_lecture', name: 'lecture.mp4', path: '/lecture.mp4', type: 'file',
  size: 150 * 1024 * 1024, createdAt: 1, updatedAt: 1,
};
const renderFile = async (changes: Partial<DstuNode> = {}) => {
  const view = render(<FileContentView node={{ ...file, ...changes }} />);
  await act(async () => {});
  return view;
};
const media = () => screen.getByTestId('video');
const calls = () => mock.invoke.mock.calls.map(([name]) => name);
const click = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};
function fail(code: number, target = media()) {
  Object.defineProperty(target, 'error', { value: { code, message: 'private decoder details' }, configurable: true });
  fireEvent.error(target);
}

describe('local file playback recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mock.canOpen.mockReturnValue(true);
    mock.mobile.mockReturnValue(false);
    mock.mobileBlob.mockResolvedValue(null);
    mock.copy.mockResolvedValue({ canceled: false, path: 'copy.mp4' });
    mock.stream.mockResolvedValue('filestream://localhost/lecture.mp4');
    mock.createUrl.mockReturnValue('blob:lesson');
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = mock.createUrl;
      static revokeObjectURL = mock.revokeUrl;
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
    mock.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'vfs_get_file_blob_path') return 'lecture.mp4';
      throw new Error(cmd);
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it.each([[3, 'mediaDecodeFailed'], [4, 'mediaUnsupported']] as const)(
    'surfaces error %i for a large stream without falling back to a complete read',
    async (code, key) => {
      await renderFile();
      expect(media().dataset.size).toBe(String(file.size));
      fail(code);
      act(() => vi.advanceTimersByTime(5000));
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('learningHub:file.' + key);
      expect(alert).not.toHaveTextContent('previewTooLarge');
      expect(alert).not.toHaveTextContent('private decoder details');
      expect(calls()).toEqual(['vfs_get_file_blob_path']);
      await click('learningHub:file.openInPlayer');
      expect(mock.open).toHaveBeenCalledWith('lecture.mp4');
      await click('learningHub:file.saveMedia');
      expect(mock.copy).toHaveBeenCalledWith(expect.objectContaining({ sourcePath: 'lecture.mp4' }));
      expect(mock.open).toHaveBeenCalledTimes(1);
      await click('common:retry');
      expect(mock.stream).toHaveBeenCalledTimes(2);
      expect(media()).toBeInTheDocument();
    },
  );

  it.each(['network', 'timeout'])('reconnects once after %s and then keeps the actionable cause', async reason => {
    await renderFile();
    const first = media();
    const interrupt = () => {
      if (reason === 'network') fail(2);
      else act(() => vi.advanceTimersByTime(MEDIA_LOAD_TIMEOUT_MS));
    };
    interrupt();
    expect(screen.getByRole('status')).toHaveTextContent('mediaReconnecting');
    act(() => vi.advanceTimersByTime(1000));
    expect(media()).not.toBe(first);
    expect(media().getAttribute('src')).toBe('filestream://localhost/lecture.mp4');
    interrupt();
    act(() => vi.advanceTimersByTime(MEDIA_LOAD_TIMEOUT_MS * 2));
    expect(screen.getByRole('alert')).toHaveTextContent(reason === 'network' ? 'mediaNetworkError' : 'mediaTimeout');
    expect(calls()).toEqual(['vfs_get_file_blob_path']);
    await click('common:retry');
    interrupt();
    expect(screen.getByRole('status')).toHaveTextContent('mediaReconnecting');
  });

  it('drops a pending reconnect and stale callbacks on a node switch', async () => {
    const view = await renderFile();
    const old = media();
    fail(2);
    mock.stream.mockResolvedValue('filestream://localhost/next.mp3');
    await act(async () => view.rerender(<FileContentView node={{ ...file, id: 'file_next', name: 'next.mp3' }} />));
    fail(3, old);
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByTestId('audio')).toHaveAttribute('src', 'filestream://localhost/next.mp3');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps desktop-only actions off the WebUI when the stream is unavailable', async () => {
    mock.stream.mockResolvedValue(null);
    mock.canOpen.mockReturnValue(false);
    await renderFile();
    expect(screen.getByRole('alert')).toHaveTextContent('mediaSourceUnavailable');
    expect(screen.queryByText('learningHub:file.openInPlayer')).toBeNull();
    expect(calls()).toEqual(['vfs_get_file_blob_path']);
    await click('learningHub:file.saveMedia');
    expect(mock.copy).toHaveBeenCalledTimes(1);
    expect(mock.open).not.toHaveBeenCalled();
  });

  it('never requests inline content for large media when the disk path is missing, even on save', async () => {
    mock.invoke.mockResolvedValue(null);
    await renderFile();
    await click('learningHub:file.saveMedia');
    expect(calls()).toEqual(['vfs_get_file_blob_path', 'vfs_get_file_blob_path']);
    expect(mock.notify).toHaveBeenCalledWith('error', 'learningHub:file.loadFailed');
  });

  it('bounds legacy reads without retrying a failed attachment via an unrestricted command', async () => {
    mock.invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ found: false });
    await renderFile({ size: undefined });
    expect(screen.getByRole('alert')).toHaveTextContent('mediaSourceUnavailable');
    expect(calls()).toEqual(['vfs_get_file_blob_path', 'vfs_get_attachment_content']);
    expect(mock.invoke).toHaveBeenLastCalledWith('vfs_get_attachment_content', {
      attachmentId: file.id, maxBytes: LARGE_FILE_THRESHOLD,
    });
  });

  it.each([LARGE_FILE_THRESHOLD + 1, Number.NaN, 0])('rejects unsafe file size %s before a buffer read', async size => {
    mock.stream.mockResolvedValue(null);
    mock.invoke.mockResolvedValueOnce('lecture.mp4').mockResolvedValueOnce(size);
    await renderFile({ size: undefined });
    expect(screen.getByRole('alert')).toHaveTextContent('mediaSourceUnavailable');
    expect(calls()).toEqual(['vfs_get_file_blob_path', 'get_file_size']);
  });

  it('retains small-file fallback when streaming is unavailable', async () => {
    mock.stream.mockResolvedValue(null);
    mock.invoke.mockResolvedValueOnce('lecture.mp4').mockResolvedValueOnce(8).mockResolvedValueOnce(new ArrayBuffer(8));
    const view = await renderFile({ size: 8 });
    expect(media()).toHaveAttribute('src', 'blob:lesson');
    expect(media()).toHaveAttribute('data-size', '8');
    fail(3);
    expect(screen.getByRole('alert')).toHaveTextContent('mediaDecodeFailed');
    view.unmount();
    expect(mock.revokeUrl).toHaveBeenCalledWith('blob:lesson');
  });

  it.each([
    { mobile: true, strict: true }, { mobile: false, strict: true },
    { mobile: true, strict: false }, { mobile: false, strict: false },
  ])('keeps recovery actions when a small file grows (mobile=$mobile, bounded reader=$strict)', async ({ mobile, strict }) => {
    const limit = mobile ? 30 * 1024 * 1024 : LARGE_FILE_THRESHOLD;
    mock.mobile.mockReturnValue(mobile);
    if (mobile) mock.stream.mockResolvedValue(null);
    mock.invoke.mockResolvedValueOnce('lecture.mp4').mockResolvedValueOnce(8)
      .mockImplementationOnce(async (_, { maxBytes }) => {
        if (strict && maxBytes === limit) throw new Error('file grew');
        return { byteLength: limit + 1 };
      });

    await renderFile({ size: 8 });
    if (!mobile) await act(async () => fail(4));

    expect(mock.invoke).toHaveBeenLastCalledWith('read_file_bytes', { path: 'lecture.mp4', maxBytes: limit });
    expect(mock.createUrl).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(mobile ? 'mediaSourceUnavailable' : 'mediaUnsupported');
    expect(screen.getByRole('button', { name: 'common:retry' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'learningHub:file.saveMedia' })).toBeEnabled();
    if (!mobile) expect(screen.getByRole('button', { name: 'learningHub:file.openInPlayer' })).toBeEnabled();
  });

  it('uses a mobile file snapshot without streaming, reading bytes or copying to base64', async () => {
    mock.mobile.mockReturnValue(true);
    const blob = new Blob(['media']);
    mock.mobileBlob.mockResolvedValue(blob);
    const view = await renderFile();
    expect(mock.createUrl).toHaveBeenCalledWith(blob);
    expect(mock.stream).not.toHaveBeenCalled();
    expect(calls()).toEqual(['vfs_get_file_blob_path']);
    expect(media()).toHaveAttribute('src', 'blob:lesson');
    fail(2);
    expect(screen.getByRole('alert')).toHaveTextContent('mediaNetworkError');
    expect(screen.queryByText('learningHub:file.openInPlayer')).toBeNull();
    view.unmount();
    expect(mock.revokeUrl).toHaveBeenCalledTimes(1);
  });

  it('does not issue an object URL for a stale mobile file lookup', async () => {
    let finish!: (blob: Blob) => void;
    mock.mobileBlob.mockReturnValueOnce(new Promise<Blob>(resolve => { finish = resolve; }));
    const view = await renderFile();
    view.unmount();
    await act(async () => finish(new Blob(['media'])));
    expect(mock.createUrl).not.toHaveBeenCalled();
  });

  it('keeps failed mobile file access out of unrestricted fallback paths', async () => {
    mock.mobileBlob.mockRejectedValueOnce(new Error('private storage path'));
    await renderFile();
    expect(screen.getByRole('alert')).toHaveTextContent('mediaSourceUnavailable');
    expect(screen.getByRole('alert')).not.toHaveTextContent('private storage path');
    expect(calls()).toEqual(['vfs_get_file_blob_path']);
  });

  it('opens a named copy of a .bin resource and respects save cancellation', async () => {
    mock.invoke.mockResolvedValue('content.bin');
    await renderFile();
    fail(3);
    mock.copy.mockResolvedValueOnce({ canceled: true });
    await click('learningHub:file.openInPlayer');
    expect(mock.open).not.toHaveBeenCalled();
    await click('learningHub:file.openInPlayer');
    expect(mock.copy).toHaveBeenCalledWith(expect.objectContaining({
      sourcePath: 'content.bin', defaultFileName: file.name,
    }));
    expect(mock.open).toHaveBeenCalledWith('copy.mp4');
  });

  it('rechecks disk size before compatibility fallback and preserves the original failure', async () => {
    mock.invoke.mockResolvedValueOnce('lecture.mp4').mockResolvedValueOnce(LARGE_FILE_THRESHOLD + 1);
    await renderFile({ size: 2048 });
    await act(async () => fail(4));
    expect(screen.getByRole('alert')).toHaveTextContent('mediaUnsupported');
    expect(calls()).toEqual(['vfs_get_file_blob_path', 'get_file_size']);
  });

  it('keeps a single verified small-file fallback for unsupported stream protocols', async () => {
    mock.invoke.mockResolvedValueOnce('lecture.mp4').mockResolvedValueOnce(8).mockResolvedValueOnce(new ArrayBuffer(8));
    await renderFile({ size: 8 });
    await act(async () => fail(4));
    expect(media()).toHaveAttribute('src', 'blob:lesson');
    fail(4);
    expect(screen.getByRole('alert')).toHaveTextContent('mediaUnsupported');
    expect(calls()).toEqual(['vfs_get_file_blob_path', 'get_file_size', 'read_file_bytes']);
  });

  it.each(['lecture.mp4.exe', '../lecture.mp4', 'folder\\lecture.mp4', 'lecture\u202emp4.mp4'])(
    'does not use a media MIME type to authorize the name %s for external opening', async name => {
      await renderFile({ name, metadata: { mimeType: 'video/mp4' } });
      fail(3);
      expect(screen.queryByText('learningHub:file.openInPlayer')).toBeNull();
      await click('learningHub:file.saveMedia');
      expect(mock.open).not.toHaveBeenCalled();
    },
  );

  it('does not open a renamed copy when its final extension changes', async () => {
    mock.invoke.mockResolvedValue('content.bin');
    mock.copy.mockResolvedValueOnce({ canceled: false, path: 'copy.mp4.exe' });
    await renderFile();
    fail(3);
    await click('learningHub:file.openInPlayer');
    expect(mock.open).not.toHaveBeenCalled();
    expect(mock.notify).toHaveBeenCalledWith('error', 'learningHub:file.externalOpenFailed');
  });

  it('also offers external open on the large document status page', async () => {
    mock.invoke.mockResolvedValue('lecture.pptx');
    await renderFile({ name: 'lecture.pptx' });
    expect(screen.getByRole('alert')).toHaveTextContent('previewTooLarge');
    await click('common:openExternal');
    expect(mock.open).toHaveBeenCalledWith('lecture.pptx');
  });
});
