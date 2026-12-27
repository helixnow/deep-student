import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { LARGE_FILE_THRESHOLD } from '@/utils/base64FileUtils';
import { CONVERT_MARKDOWN_TO_NOTE_EVENT } from '../../../dragDropRouting';
import FileContentView from '../FileContentView';

const { invoke, copy } = vi.hoisted(() => ({ invoke: vi.fn(), copy: vi.fn(async (_text: string) => true) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: copy }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/ui-kernel/bootstrap', () => ({ getAppKernel: () => null }));
vi.mock('@/utils/lazyStyles', () => ({ ensureKatexStyles: vi.fn() }));
vi.mock('@/hooks/usePdfLoader', () => ({ usePdfLoader: () => ({}) }));
vi.mock('@/features/pdf/components/TextbookPdfViewer', () => ({ TextbookPdfViewer: () => null }));
vi.mock('@/features/pdf/components/PdfSelectionActions', () => ({ PdfSelectionActions: () => null }));
vi.mock('../usePreviewPdfPageRefs', () => ({ usePreviewPdfPageRefs: () => ({}) }));
vi.mock('../usePdfFocusListener', () => ({ usePdfFocusListener: () => [] }));
vi.mock('@/features/learning-hub/useReferenceToChat', () => ({ useReferenceToChat: () => ({}) }));
vi.mock('../previewPersistence', () => ({ createPreviewPersistController: () => ({ dispose: vi.fn() }) }));
vi.mock('../EpubPreview', () => ({ default: () => null }));
vi.mock('../RichDocumentPreview', () => ({ RichDocumentPreview: () => null }));
vi.mock('../media/MediaStudyView', () => ({ MediaStudyView: () => null }));
vi.mock('../saveResourceToDevice', () => ({ saveResourceToDevice: vi.fn() }));
vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));

function file(id: string, name = 'notes.md'): DstuNode {
  return { id, name, path: '/' + id, type: 'file', size: 8, createdAt: 1, updatedAt: 1 };
}

function edit(resourceId?: string) {
  fireEvent(window, new CustomEvent('tfp:agent-markdown-edits', {
    detail: { resourceId, fileName: 'notes.md', edits: [{ old_string: 'Original', new_string: 'Revised' }] },
  }));
}

const convertLabel = 'learningHub:filePreview.convertToNote';

describe('FileContentView text loading and Markdown actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invoke.mockImplementation(async (command: string) => {
      switch (command) {
        case 'vfs_get_file_blob_path': return null;
        case 'vfs_get_file_content': return { found: true, content: btoa('Original') };
        default: throw new Error(command);
      }
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('offers retry for a stalled read and never lets the original request replace the retry result', async () => {
    vi.useFakeTimers();
    let release!: (blobPath: string) => void;
    invoke.mockReturnValueOnce(new Promise<string>(resolve => { release = resolve; }));
    render(<FileContentView node={file('file_slow', 'notes.txt')} />);
    expect(screen.queryByText('common:retry')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    await act(async () => { fireEvent.click(screen.getByText('common:retry')); });
    expect(screen.getByText('Original')).toBeInTheDocument();
    await act(async () => release('/stale/old.txt'));
    expect(screen.getByText('Original')).toBeInTheDocument();
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      'vfs_get_file_blob_path', 'vfs_get_file_blob_path', 'vfs_get_file_content',
    ]);
  });

  it('leaves loading when switching to an unsupported file and drops a late failed lookup', async () => {
    let rejectLookup!: (error: Error) => void;
    invoke.mockReturnValueOnce(new Promise((_, reject) => { rejectLookup = reject; }));
    const { rerender } = render(<FileContentView node={file('file_a')} />);
    rerender(<FileContentView node={file('file_b', 'sample.unknown')} />);
    await act(async () => rejectLookup(new Error('old lookup failed')));
    expect(screen.getByText('learningHub:file.noPreview')).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('does not request oversized raw text through a fallback without a byte limit', async () => {
    render(<FileContentView node={{ ...file('file_big'), size: LARGE_FILE_THRESHOLD + 1 }} />);
    expect(await screen.findByText('learningHub:file.previewTooLarge')).toBeInTheDocument();
    expect(screen.getByText('common:saveAs')).toBeInTheDocument();
    expect(screen.queryByText('common:retry')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps Markdown edits scoped to the requested resource and skips hidden tabs for legacy edits', async () => {
    render(<>
      <FileContentView node={file('file_a')} />
      <FileContentView node={file('file_b')} isActive={false} />
    </>);
    expect(await screen.findAllByText('Original')).toHaveLength(2);
    edit('file_elsewhere');
    expect(screen.queryByText('Revised')).toBeNull();
    edit();
    expect(screen.getByText('Revised')).toBeInTheDocument();
    expect(screen.getByText('Original')).toBeInTheDocument();
  });

  it('keeps the edit and undo history when hiding and reactivating a tab', async () => {
    const node = file('file_a');
    const { rerender } = render(<FileContentView node={node} />);
    await screen.findByText('Original');
    edit(node.id);
    rerender(<FileContentView node={node} isActive={false} />);
    rerender(<FileContentView node={node} isActive />);
    expect(screen.getByText('Revised')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tfp-undo-agent-coedit'));
    expect(screen.getByText('Original')).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('does not allow co-edit or conversion of a read-only file', async () => {
    render(<FileContentView node={file('file_a')} readOnly />);
    await screen.findByText('Original');
    edit('file_a');
    expect(screen.getByText('Original')).toBeInTheDocument();
    expect(screen.queryByText(convertLabel)).toBeNull();
  });

  it('converts current Markdown with the archived source header intact, including after undo', async () => {
    const header = '---\ntrust_origin: web_untrusted\n---\n\n';
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ found: true, content: btoa(header + 'Original') });
    const convert = vi.fn((event: Event) => (event as CustomEvent).detail);
    const unregister = registerEventEntries([
      { target: 'window', type: CONVERT_MARKDOWN_TO_NOTE_EVENT, listener: convert },
    ]);
    try {
      render(<FileContentView node={file('file_a')} />);
      await screen.findByText('Original');
      edit('file_a');
      expect(screen.getByText('Revised')).toBeInTheDocument();
      fireEvent.click(screen.getByText(convertLabel));
      expect(convert.mock.results[0]?.value).toEqual({
        name: 'notes.md', resourceId: 'file_a', content: header + 'Revised',
      });
      fireEvent.click(screen.getByTestId('tfp-undo-agent-coedit'));
      fireEvent.click(screen.getByText(convertLabel));
      expect(convert.mock.results[1]?.value.content).toBe(header + 'Original');
    } finally {
      unregister();
    }
  });

  it('preserves Markdown syntax and GFM autolinks after a long plain run', async () => {
    const markdown = 'x'.repeat(65_000) + ' **bold** https://example.org/\n\nNext';
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ found: true, content: btoa(markdown) });
    const { container } = render(<FileContentView node={file('file_a')} />);
    await screen.findByText(convertLabel);
    expect(container.querySelector('.prose strong')).toHaveTextContent('bold');
    expect(container.querySelector('.prose a')).toHaveAttribute('href', 'https://example.org/');
    expect(container.querySelectorAll('.prose p')).toHaveLength(2);
  });

  it('copies the complete edited Markdown even when the rendered preview is truncated', async () => {
    const suffix = 'x'.repeat(500_000) + 'End';
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ found: true, content: btoa('Original' + suffix) });
    const { container } = render(<FileContentView node={file('file_a')} />);
    await screen.findByText(convertLabel);
    expect(screen.getByText('learningHub:filePreview.textTruncatedDetail')).toBeInTheDocument();
    expect(container.querySelector('.prose p')?.textContent === ('Original' + suffix).slice(0, 500_000)).toBe(true);
    edit('file_a');
    expect(container.querySelector('.prose p')?.textContent === ('Revised' + suffix).slice(0, 500_000)).toBe(true);
    fireEvent.click(screen.getByLabelText('learningHub:filePreview.copy'));
    expect(copy.mock.calls[0]?.[0] === 'Revised' + suffix).toBe(true);
  });
});
