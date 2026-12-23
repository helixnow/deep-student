import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';
import { clearPdfCache } from '@/hooks/usePdfLoader';
import type { TextbookPdfViewer } from '@/features/pdf/components/TextbookPdfViewer';
import TextbookContentView from '../TextbookContentView';

type ReaderProps = React.ComponentProps<typeof TextbookPdfViewer>;
const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  stream: vi.fn(() => true),
  reader: vi.fn<(props: ReaderProps) => void>(),
  save: vi.fn(async () => ({ ok: true })),
  updateBookmarks: vi.fn(async () => {}),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/utils/platform', () => ({
  supportsStreamProtocol: mocks.stream, isMobilePlatform: () => !mocks.stream(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@/debug-panel/debugMasterSwitch', () => ({ debugLog: { warn: vi.fn(), log: vi.fn() } }));
vi.mock('@/dstu', () => ({ dstu: { setMetadata: mocks.save } }));
vi.mock('@/api/vfsFileApi', () => ({ vfsFileApi: { updateBookmarks: mocks.updateBookmarks } }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/features/pdf/components/TextbookPdfViewer', () => ({
  TextbookPdfViewer: (props: ReaderProps) => {
    mocks.reader(props);
    return <div data-testid="reader">{props.filePath || props.file?.name}</div>;
  },
}));
vi.mock('../usePreviewPdfPageRefs', () => ({ usePreviewPdfPageRefs: () => ({}) }));
vi.mock('@/features/learning-hub/useReferenceToChat', () => ({ useReferenceToChat: () => ({}) }));
vi.mock('../EpubPreview', () => ({ default: () => null }));
vi.mock('../TextFilePreview', () => ({ TextFilePreview: () => null }));
vi.mock('../RichDocumentPreview', () => ({ RichDocumentPreview: () => null }));
vi.mock('@/components/custom-scroll-area', () => ({ CustomScrollArea: () => null }));

function book(id: string, filePath?: string): DstuNode {
  return {
    id, sourceId: id, path: '/' + id, type: 'textbook', name: id + '.pdf',
    size: 4, createdAt: 1, updatedAt: 2,
    metadata: { filePath, readingProgress: { page: 5 } },
  };
}

const lastReader = () => mocks.reader.mock.lastCall![0];

describe('textbook PDF loading and persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.stream.mockReturnValue(true);
    mocks.invoke.mockImplementation(async (command, args) => {
      switch (command) {
        case 'vfs_get_file_blob_path': return '/blob/' + args.id;
        case 'pdfstream_check_access': return { available: args.path !== '/missing.pdf' };
        case 'get_file_size': return 4;
        case 'read_file_bytes': return new Uint8Array([37, 80, 68, 70]).buffer;
        default: throw new Error(command);
      }
    });
  });

  afterEach(() => {
    cleanup();
    clearPdfCache();
    vi.useRealTimers();
  });

  it('waits for access validation and opens the streamable fallback exactly once', async () => {
    render(<TextbookContentView node={book('a', '/missing.pdf')} />);
    expect(mocks.reader).not.toHaveBeenCalled();
    await screen.findByText('/blob/a');
    expect(mocks.invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      'pdfstream_check_access', 'vfs_get_file_blob_path', 'pdfstream_check_access', 'get_file_size',
    ]);
    expect(lastReader().readingProgress?.page).toBe(5);
  });

  it('uses a single blob lookup when no original path is present', async () => {
    render(<TextbookContentView node={book('a')} />);
    await screen.findByText('/blob/a');
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'vfs_get_file_blob_path')).toHaveLength(1);
  });

  it('uses IPC bytes on native mobile even with an original path', async () => {
    mocks.stream.mockReturnValue(false);
    render(<TextbookContentView node={book('mobile', '/local.pdf')} />);
    await act(async () => {});
    expect(lastReader().file).toBeInstanceOf(File);
    expect(lastReader().filePath).toBe('');
    expect(mocks.invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      'vfs_get_file_blob_path', 'get_file_size', 'read_file_bytes',
    ]);
  });

  it('defers a new background book and keeps the activated reader mounted and paused when hidden', async () => {
    const node = book('b', '/local.pdf');
    const { rerender } = render(<TextbookContentView node={node} isActive={false} />);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.reader).not.toHaveBeenCalled();
    rerender(<TextbookContentView node={node} isActive />);
    const reader = await screen.findByText('/local.pdf');
    expect(lastReader().isActive).toBe(true);
    rerender(<TextbookContentView node={node} isActive={false} />);
    expect(screen.getByTestId('reader')).toBe(reader);
    expect(lastReader().isActive).toBe(false);
  });

  it('paints an unfocused comparison pane without activating a different hidden book', async () => {
    const { rerender } = render(<TextbookContentView node={book('a')} isActive={false} isVisible />);
    await screen.findByText('/blob/a');
    expect(lastReader().isActive).toBe(true);
    mocks.invoke.mockClear();
    rerender(<TextbookContentView node={book('b')} isActive={false} isVisible={false} />);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(screen.queryByTestId('reader')).toBeNull();
  });

  it('offers a retry for a stalled load and ignores its late result', async () => {
    vi.useFakeTimers();
    let finish!: (path: string) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
    render(<TextbookContentView node={book('slow')} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'common:retry' })); });
    expect(screen.getByTestId('reader')).toHaveTextContent('/blob/slow');
    await act(async () => { finish('/old.pdf'); });
    expect(screen.getByTestId('reader')).toHaveTextContent('/blob/slow');
  });

  it('flushes edits to the previous book and never writes its delayed callbacks into the next book', async () => {
    const { rerender, unmount } = render(<TextbookContentView node={book('a', '/a.pdf')} />);
    await screen.findByText('/a.pdf');
    const old = lastReader();
    const mark = { id: 'm', page: 8, title: 'Chapter', createdAt: 1 };
    act(() => {
      old.onProgressChange!({ page: 8 });
      old.onBookmarksChange!([mark]);
    });
    rerender(<TextbookContentView node={book('b', '/b.pdf')} />);
    await screen.findByText('/b.pdf');
    act(() => {
      lastReader().onProgressChange!({ page: 12 });
      old.onProgressChange!({ page: 9 });
      old.onBookmarksChange!([{ ...mark, title: 'Late' }]);
    });
    expect(lastReader().bookmarks).toEqual([]);
    await act(async () => { unmount(); });
    expect(mocks.save.mock.calls).toEqual([
      ['/a', { bookmarks: [mark] }],
      ['/a', { readingProgress: { page: 8 } }],
      ['/b', { readingProgress: { page: 12 } }],
    ]);
    expect(mocks.updateBookmarks).toHaveBeenCalledExactlyOnceWith('a', [mark]);
  });
});
