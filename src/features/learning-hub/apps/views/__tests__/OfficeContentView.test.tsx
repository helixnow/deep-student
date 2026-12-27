import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';
import type { OfficeStreamSource } from '../office/officeClient';
import FileContentView from '../FileContentView';
import TextbookContentView from '../TextbookContentView';

const { invoke, t, register, copy, openExternal } = vi.hoisted(() => ({
  invoke: vi.fn(), t: (key: string) => key, register: vi.fn(), copy: vi.fn(), openExternal: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke,
  convertFileSrc: (path: string, scheme: string) => `${scheme}://localhost/${encodeURIComponent(path)}`,
}));
vi.mock('@/utils/systemFileOpener', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/systemFileOpener')>(), openFileExternally: openExternal,
}));
vi.mock('@/utils/fileManager', () => ({ fileManager: { saveFromSource: copy } }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: async () => '/books/found.docx' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));
vi.mock('@/i18n', () => ({ default: { t } }));
vi.mock('@/ui-kernel/bootstrap', () => ({
  getAppKernel: () => ({ anchors: { registerAnchorRevealHandler: register } }),
}));
vi.mock('@/hooks/useTheme', () => ({ default: () => ({ isDarkMode: false }) }));
vi.mock('@/utils/pdfDebug', () => ({ usePdfRenderTracker: vi.fn() }));
vi.mock('@/features/pdf/components/EnhancedPdfViewer', () => ({
  EnhancedPdfViewer: ({ url, toolbarVariant }: { url: string; toolbarVariant: string }) =>
    <div data-testid="pdf" data-toolbar={toolbarVariant}>{url}</div>,
}));
vi.mock('@/features/pdf/components/PdfSelectionActions', () => ({ PdfSelectionActions: () => null }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/hooks/usePdfLoader', () => ({ usePdfLoader: () => ({}) }));
vi.mock('../usePreviewPdfPageRefs', () => ({ usePreviewPdfPageRefs: () => ({}) }));
vi.mock('../usePdfFocusListener', () => ({ usePdfFocusListener: () => [] }));
vi.mock('@/features/learning-hub/useReferenceToChat', () => ({ useReferenceToChat: () => ({}) }));
vi.mock('../previewPersistence', () => ({ createPreviewPersistController: () => ({ dispose: vi.fn() }) }));
vi.mock('../EpubPreview', () => ({ default: () => null }));
vi.mock('../TextFilePreview', () => ({ TextFilePreview: () => null }));
vi.mock('../media/MediaStudyView', () => ({ MediaStudyView: () => null }));
vi.mock('../office/OfficeEditor', () => ({ default: () => <div>Editor</div> }));
vi.mock('../UnifiedPreviewToolbar', () => ({
  UnifiedPreviewToolbar: ({ previewType }: { previewType: string }) => <div role="toolbar">{previewType}</div>,
}));
vi.mock('../PptxPreview', () => ({
  default: ({ slideSource, base64Content }: { slideSource?: OfficeStreamSource; base64Content: string }) =>
    <div data-testid="slides" data-base64={base64Content}>{JSON.stringify(slideSource)}</div>,
}));
vi.mock('../XlsxPreview', () => ({ default: () => <div>Sheet</div> }));

const large = 113.5 * 1024 * 1024;
const inlineLimit = 48 * 1024 * 1024;
const pdfstreamUrl = 'pdfstream://localhost/%2Fcache%2Fmath%20%231%25.pdf';
const converted = { pdfstreamUrl, pageCount: 3 };
const commands = () => invoke.mock.calls.map(([command]) => command);
function node(type: 'file' | 'textbook', name: string, size = large, filePath?: string): DstuNode {
  const id = type === 'file' ? 'file_sample' : 'tb_sample';
  return { id, name, path: '/' + id, type, size, createdAt: 1, updatedAt: 1, metadata: { filePath } };
}

describe('Office content loading', () => {
  beforeEach(() => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'desktop', os: 'linux' });
    invoke.mockImplementation(async (command, { request }) => {
      if (command === 'get_file_size') return large;
      if (command === 'vfs_get_file_blob_path') return '/blob/office';
      if (command === 'office_document' && request.op === 'convert') return converted;
      throw new Error(command);
    });
  });
  afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

  it('converts a large VFS presentation only once the pane is visible, without fetching bytes', async () => {
    const file = node('file', 'slides.pptx');
    const { rerender } = render(<FileContentView node={file} isActive={false} />);
    await act(async () => {});
    expect(invoke).not.toHaveBeenCalled();
    rerender(<FileContentView node={file} isActive={false} isVisible />);
    const pdf = await screen.findByTestId('pdf');
    expect(pdf).toHaveTextContent(pdfstreamUrl);
    expect(pdf).toHaveAttribute('data-toolbar', 'preview');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('office_document', {
      request: { op: 'convert', format: 'pptx', fileId: file.id, priority: 'foreground' },
    });
    rerender(<FileContentView node={file} isActive={false} />);
    expect(screen.getByTestId('pdf')).toBe(pdf);
  });

  it('uses a local textbook path after a single stat, even when the recorded size is small', async () => {
    const path = '/books/notes.docx';
    render(<TextbookContentView node={node('textbook', 'notes.docx', 12, path)} />);
    expect(await screen.findByTestId('pdf')).toHaveTextContent(pdfstreamUrl);
    expect(invoke.mock.calls).toEqual([
      ['get_file_size', { path }],
      ['office_document', { request: { op: 'convert', format: 'docx', path, priority: 'foreground' } }],
    ]);
    expect(screen.getByText('officeSelection.convertedHint')).toBeVisible();
    expect(screen.queryByText('officeEditor.lightweight')).toBeNull();
    const handler = register.mock.lastCall![1];
    expect(handler.reveal({ locator: 'docx:4' }, {})).toBe(false);
    act(() => { expect(handler.reveal({ locator: 'docx:3', params: { paragraph: '2' } }, {})).toBe(true); });
    expect(screen.getByTestId('pdf')).toBeVisible();
  });

  it.each(['file', 'textbook'] as const)('checks the %s blob size before reading an unmeasured spreadsheet', async type => {
    const View = type === 'file' ? FileContentView : TextbookContentView;
    const book = node(type, 'data.xlsx', 0);
    invoke.mockResolvedValueOnce('/blob/sheet').mockResolvedValueOnce(inlineLimit + 1);
    render(<View node={book} />);
    expect(await screen.findByTestId('pdf')).toHaveTextContent(pdfstreamUrl);
    expect(commands()).toEqual(['vfs_get_file_blob_path', 'get_file_size', 'office_document']);
    expect(invoke).toHaveBeenLastCalledWith('office_document', {
      request: { op: 'convert', format: 'xlsx', fileId: book.id, priority: 'foreground' },
    });
  });

  it('uses the imported copy when the original textbook is unavailable', async () => {
    invoke.mockRejectedValueOnce(new Error('missing'));
    const book = node('textbook', 'slides.pptx', large, '/missing.pptx');
    render(<TextbookContentView node={book} />);
    expect(await screen.findByTestId('pdf')).toHaveTextContent(pdfstreamUrl);
    expect(commands()).toEqual(['get_file_size', 'office_document']);
    expect(invoke).toHaveBeenLastCalledWith('office_document', {
      request: { op: 'convert', format: 'pptx', fileId: book.id, priority: 'foreground' },
    });
  });

  it('relinks a large textbook when both its original and its imported copy are unavailable', async () => {
    const book = node('textbook', 'missing.docx', large, '/books/missing.docx');
    invoke.mockRejectedValueOnce(new Error('missing original'))
      .mockRejectedValueOnce(new Error('missing copy'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('missing original'));
    render(<TextbookContentView node={book} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('file.loadFailed');
    expect(screen.getByRole('button', { name: 'common:retry' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'textbook:relink.action' }));
    expect(await screen.findByTestId('pdf')).toHaveTextContent(pdfstreamUrl);
    expect(invoke).toHaveBeenCalledWith('textbooks_relink', { id: book.id, newPath: '/books/found.docx' });
    expect(invoke).toHaveBeenLastCalledWith('office_document', {
      request: { op: 'convert', format: 'docx', fileId: book.id, priority: 'foreground' },
    });
    expect(commands()).toEqual(['get_file_size', 'office_document', 'textbooks_relink', 'get_file_size', 'office_document']);
  });

  it.each(['file', 'textbook'] as const)('uses the original %s source for slides with equations', async type => {
    const View = type === 'file' ? FileContentView : TextbookContentView;
    const path = type === 'textbook' ? '/books/equations.pptx' : undefined;
    const slides = node(type, 'equations.pptx', large, path);
    if (path) invoke.mockResolvedValueOnce(large);
    invoke.mockRejectedValueOnce({ error: { message: 'OFFICE_UNSUPPORTED_CONTENT' } });
    render(<View node={slides} />);
    const viewer = await screen.findByTestId('slides');
    expect(viewer).toHaveAttribute('data-base64', '');
    expect(JSON.parse(viewer.textContent!)).toEqual(path ? { path } : { fileId: slides.id });
    expect(screen.getByRole('status')).toHaveTextContent('officeEditor.formulaPreview');
    expect(screen.getByRole('toolbar')).toHaveTextContent('pptx');
    expect(screen.queryByTestId('pdf')).toBeNull();
    expect(commands()).toEqual(path ? ['get_file_size', 'office_document'] : ['office_document']);
  });

  it.each(['OFFICE_OPERATION_FAILED', 'OFFICE_INVALID_REQUEST', 'OFFICE_UNAUTHORIZED'])(
    'keeps the error readable without opening the slide reader after %s', async error => {
      invoke.mockRejectedValueOnce(new Error(error));
      render(<FileContentView node={node('file', 'slides.pptx')} />);
      expect(await screen.findByRole('alert')).toHaveTextContent('file.loadFailed');
      expect(screen.getByText('file.loadFailed')).toHaveClass('text-foreground');
      expect(screen.queryByTestId('slides')).toBeNull();
      expect(commands()).toEqual(['office_document']);
    },
  );

  it('retries conversion without falling back to a whole-file read', async () => {
    invoke.mockRejectedValueOnce(new Error('OFFICE_BUSY'));
    render(<FileContentView node={node('file', 'slides.pptx')} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('file.loadFailed');
    expect(screen.getByRole('button', { name: 'file.saveToDevice' })).toBeVisible();
    expect(screen.queryByTestId('slides')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
    expect(await screen.findByTestId('pdf')).toHaveTextContent(pdfstreamUrl);
    expect(commands()).toEqual(['office_document', 'office_document']);
  });

  it('offers an explicit external open when a large Office preview is unavailable', async () => {
    invoke.mockRejectedValueOnce(new Error('OFFICE_BUSY')).mockResolvedValueOnce('slides.pptx');
    render(<FileContentView node={node('file', 'slides.pptx')} />);
    const button = await screen.findByRole('button', { name: 'common:openExternal' });
    expect(openExternal).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(button); });
    expect(openExternal).toHaveBeenCalledWith('slides.pptx');
    expect(commands()).toEqual(['office_document', 'vfs_get_file_blob_path']);
  });

  it('saves the streamed original directly when conversion is busy', async () => {
    invoke.mockRejectedValueOnce(new Error('OFFICE_BUSY'));
    copy.mockResolvedValueOnce({ canceled: true });
    render(<FileContentView node={node('file', 'slides.pptx')} />);
    const button = await screen.findByRole('button', { name: 'file.saveToDevice' });
    await act(async () => { fireEvent.click(button); });
    expect(copy).toHaveBeenCalledWith(expect.objectContaining({ sourcePath: '/blob/office', defaultFileName: 'slides.pptx' }));
    expect(commands()).toEqual(['office_document', 'vfs_get_file_blob_path']);
  });

  it('never downloads an unavailable streamed file through unbounded inline content', async () => {
    invoke.mockRejectedValueOnce(new Error('missing copy')).mockResolvedValueOnce(null);
    render(<FileContentView node={node('file', 'slides.pptx')} />);
    const button = await screen.findByRole('button', { name: 'file.saveToDevice' });
    await act(async () => { fireEvent.click(button); });
    expect(commands()).toEqual(['office_document', 'vfs_get_file_blob_path']);
  });

  it('ignores a late conversion after switching resources', async () => {
    let finish!: (value: typeof converted) => void;
    invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const file = node('file', 'old.docx');
    const { rerender } = render(<FileContentView node={file} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    rerender(<FileContentView node={{ ...file, id: 'file_new', name: 'new.pptx' }} />);
    expect(await screen.findByTestId('pdf')).toHaveTextContent(pdfstreamUrl);
    await act(async () => finish({ pdfstreamUrl: 'pdfstream://localhost/old.pdf', pageCount: 1 }));
    expect(screen.getByTestId('pdf')).toHaveTextContent(pdfstreamUrl);
    expect(commands()).toEqual(['office_document', 'office_document']);
  });

  it('keeps native editing at the inline limit', async () => {
    invoke.mockResolvedValueOnce('/blob/file').mockResolvedValueOnce(inlineLimit)
      .mockResolvedValueOnce(new Uint8Array([1, 2, 3]).buffer)
      .mockResolvedValueOnce({ native: true, convert: true })
      .mockResolvedValueOnce({ sessionId: 'editor', info: {} });
    const { unmount } = render(<FileContentView node={node('file', 'notes.docx', inlineLimit)} />);
    expect(await screen.findByText('Editor')).toBeVisible();
    expect(invoke).toHaveBeenLastCalledWith('office_document', {
      request: { op: 'open', format: 'docx', base64: 'AQID', readOnly: false },
    });
    await act(async () => unmount());
    expect(invoke).toHaveBeenLastCalledWith('office_document', {
      request: { op: 'close', sessionId: 'editor' },
    });
  });

  it('preserves inline textbook content when there is no VFS blob', async () => {
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ found: true, content: 'AQID' })
      .mockResolvedValueOnce({ native: false, convert: true });
    render(<TextbookContentView node={node('textbook', 'old.xlsx', 3)} />);
    expect(await screen.findByText('Sheet')).toBeVisible();
    expect(commands()).toEqual(['vfs_get_file_blob_path', 'vfs_get_attachment_content', 'office_document']);
    expect(invoke).toHaveBeenLastCalledWith('office_document', { request: { op: 'capabilities' } });
  });

  it('keeps the mobile size guard and the inline attachment reader', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    const { rerender } = render(<FileContentView node={node('file', 'large.xlsx')} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('learningHub:file.previewTooLarge');
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ found: true, content: 'AQID' });
    rerender(<FileContentView node={{ ...node('file', 'small.xlsx', 3), id: 'att_sheet' }} />);
    expect(await screen.findByText('Sheet')).toBeVisible();
    expect(commands()).toEqual(['vfs_get_file_blob_path', 'vfs_get_attachment_content']);
  });
});
