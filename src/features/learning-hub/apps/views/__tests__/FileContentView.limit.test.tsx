import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';
import * as fileBytes from '@/utils/base64FileUtils';
import FileContentView from '../FileContentView';

const mock = vi.hoisted(() => ({
  invoke: vi.fn(), copy: vi.fn(), open: vi.fn(), notify: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mock.invoke }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: { limit?: string }) => key + (options?.limit ?? '') }),
}));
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
  RichDocumentPreview: () => <div>slides</div>,
}));
vi.mock('../media/MediaStudyView', () => ({ MediaStudyView: () => null }));
vi.mock('../../../dragDropRouting', () => ({ markdownConversionHandler: vi.fn() }));
vi.mock('@/utils/fileManager', () => ({ fileManager: { saveFromSource: mock.copy } }));
vi.mock('@/utils/systemFileOpener', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/systemFileOpener')>(), openFileExternally: mock.open,
}));

const doc: DstuNode = {
  id: 'file_slides', name: 'slides.pptx', path: 'slides.pptx', type: 'file', createdAt: 1, updatedAt: 1,
};
const large = 119_039_362;
const maxBytes = fileBytes.LARGE_FILE_THRESHOLD;
const commands = () => mock.invoke.mock.calls.map(([cmd]) => cmd);
async function click(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
}

describe('oversized document recovery', () => {
  beforeEach(() => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'desktop', os: 'macos' });
    mock.copy.mockResolvedValue({ canceled: false, path: 'copy.pptx' });
    mock.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'vfs_get_file_blob_path') return doc.name;
      if (cmd === 'get_file_size') return large;
      throw new Error(cmd);
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('uses separate explicit open and save actions without reading a known oversized file', async () => {
    render(<FileContentView node={{ ...doc, size: large }} />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('100.0 MB');
    expect(alert).toHaveTextContent('slides.pptx · 113.5 MB');
    expect(screen.queryByText('common:retry')).toBeNull();
    expect(commands()).toEqual([]);
    await click('common:saveAs');
    expect(mock.copy).toHaveBeenCalledWith(expect.objectContaining({
      sourcePath: doc.name, defaultFileName: doc.name,
    }));
    expect(mock.open).not.toHaveBeenCalled();
    await click('common:openExternal');
    expect(mock.open).toHaveBeenCalledWith(doc.name);
    expect(commands()).toEqual(['vfs_get_file_blob_path', 'vfs_get_file_blob_path']);
  });

  it('opens a named copy of a generic blob only after the user confirms a safe extension', async () => {
    mock.invoke.mockResolvedValue('content.bin');
    render(<FileContentView node={{ ...doc, size: large }} />);
    mock.copy.mockResolvedValueOnce({ canceled: true }).mockResolvedValueOnce({ canceled: false, path: 'copy.exe' });
    await click('common:openExternal');
    await click('common:openExternal');
    expect(mock.open).not.toHaveBeenCalled();
    await click('common:openExternal');
    expect(mock.open).toHaveBeenCalledWith('copy.pptx');
    expect(mock.open).toHaveBeenCalledTimes(1);
    expect(mock.copy).toHaveBeenCalledWith(expect.objectContaining({ sourcePath: 'content.bin' }));
  });

  it('keeps the disk size when metadata is absent and refuses an inline save if the path disappears', async () => {
    render(<FileContentView node={doc} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('113.5 MB');
    mock.invoke.mockResolvedValueOnce(null);
    await click('common:saveAs');
    expect(commands()).toEqual(['vfs_get_file_blob_path', 'get_file_size', 'vfs_get_file_blob_path']);
    expect(mock.notify).toHaveBeenCalledWith('error', 'learningHub:file.previewLimitSaveFailed');
    expect(mock.copy).not.toHaveBeenCalled();
  });

  it('shows the native mobile limit without promising an unavailable document copy', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'ios' });
    render(<FileContentView node={{ ...doc, size: 31 * 1024 * 1024 }} />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('previewLimitOriginalHint30.0 MB');
    expect(alert).toHaveTextContent('31.0 MB');
    expect(screen.queryByRole('button')).toBeNull();
    expect(commands()).toEqual([]);
  });

  it('continues to offer a download in a mobile browser, without invoking an OS application', async () => {
    vi.stubGlobal('__DS_PLATFORM__', undefined);
    vi.stubGlobal('__DS_WEBUI__', true);
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
    render(<FileContentView node={{ ...doc, size: 31 * 1024 * 1024 }} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('30.0 MB');
    expect(screen.getAllByRole('button')).toHaveLength(1);
    await click('common:saveAs');
    expect(mock.notify).toHaveBeenCalledWith('success', 'common:downloadRequested');
    expect(mock.open).not.toHaveBeenCalled();
  });

  it('distinguishes a one-byte excess from an exact-limit file and clears the status on a switch', async () => {
    const view = render(<FileContentView node={{ ...doc, size: maxBytes + 1 }} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(`${(maxBytes + 1).toLocaleString()} B`);
    mock.invoke.mockResolvedValueOnce(doc.name).mockResolvedValueOnce(maxBytes).mockResolvedValueOnce(new ArrayBuffer(8));
    view.rerender(<FileContentView node={{ ...doc, id: 'file_next', size: maxBytes }} />);
    expect(await screen.findByText('slides')).toBeInTheDocument();
    expect(mock.invoke).toHaveBeenLastCalledWith('read_file_bytes', { path: doc.name, maxBytes });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('counts decoded bytes at the inline boundary without treating base64 padding as content', async () => {
    vi.spyOn(fileBytes, 'LARGE_FILE_THRESHOLD', 'get').mockReturnValue(4);
    mock.invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ found: true, content: btoa('abcd') });
    const view = render(<FileContentView node={doc} />);
    expect(await screen.findByText('slides')).toBeInTheDocument();
    expect(mock.invoke).toHaveBeenLastCalledWith('vfs_get_attachment_content', { attachmentId: doc.id, maxBytes: 4 });
    mock.invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ found: true, content: btoa('abcde') });
    view.rerender(<FileContentView node={{ ...doc, id: 'file_next' }} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('slides.pptx · 5 B');
  });

  it.each([
    `Attachment file too large: ${large} bytes exceeds ${maxBytes} bytes`,
    `Invalid argument 'max_bytes': attachment content exceeds preview limit: ${large} > ${maxBytes} bytes`,
    `Attachment grew beyond the ${maxBytes} byte limit while reading`,
  ])('never retries a refused attachment with an unbounded command (%s)', async error => {
    mock.invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ found: false, content: null, error });
    render(<FileContentView node={{ ...doc, size: 8 }} />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('previewTooLarge');
    expect(alert).not.toHaveTextContent('8 B');
    expect(screen.queryByText('common:retry')).toBeNull();
    expect(commands()).toEqual(['vfs_get_file_blob_path', 'vfs_get_attachment_content']);
    expect(mock.invoke).toHaveBeenLastCalledWith('vfs_get_attachment_content', { attachmentId: doc.id, maxBytes });
  });

  it('keeps missing content retryable when the old file lookup fails', async () => {
    mock.invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ found: false })
      .mockRejectedValueOnce(new Error('private-details'));
    render(<FileContentView node={doc} />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('common:retry');
    expect(alert).not.toHaveTextContent('private-details');
    expect(commands()).toEqual(['vfs_get_file_blob_path', 'vfs_get_attachment_content', 'vfs_get_file_content']);
  });

  it('keeps other attachment errors retryable without leaking details or falling back to an unbounded read', async () => {
    mock.invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ found: false, error: 'private-details' });
    render(<FileContentView node={doc} />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('common:retry');
    expect(alert).not.toHaveTextContent('private-details');
    expect(commands()).toEqual(['vfs_get_file_blob_path', 'vfs_get_attachment_content']);
  });

  it.each(['slides.pptx', 'notes.txt'])('keeps a growing %s bounded after a small stat', async name => {
    mock.invoke.mockResolvedValueOnce(name).mockResolvedValueOnce(8)
      .mockRejectedValueOnce(new Error(`文件过大: 超过读取上限 ${maxBytes} 字节: private-file`));
    render(<FileContentView node={{ ...doc, name, size: 8 }} />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('previewTooLarge');
    expect(alert).not.toHaveTextContent('private-file');
    expect(mock.invoke).toHaveBeenLastCalledWith('read_file_bytes', { path: name, maxBytes });
    expect(commands()).toHaveLength(3);
  });

  it('keeps a recoverable read error retryable and mounts the document after a successful retry', async () => {
    mock.invoke.mockResolvedValueOnce(doc.name).mockResolvedValueOnce(8).mockRejectedValueOnce(new Error('offline'));
    render(<FileContentView node={doc} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    mock.invoke.mockResolvedValueOnce(doc.name).mockResolvedValueOnce(8).mockResolvedValueOnce(new ArrayBuffer(8));
    await click('common:retry');
    expect(await screen.findByText('slides')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
