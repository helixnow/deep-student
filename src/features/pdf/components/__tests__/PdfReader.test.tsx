import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PdfReader } from '../PdfReader';

const host = vi.hoisted(() => ({
  open: vi.fn(), read: vi.fn(), canStream: vi.fn(), web: vi.fn(), android: vi.fn(), convert: vi.fn(),
  create: vi.fn(), revoke: vi.fn(),
  desktop: null as React.ReactNode, mobile: null as React.ReactNode,
}));

vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: host.convert }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: host.open }));
vi.mock('@/utils/tauriApi', () => ({ TauriAPI: { readFileAsBytes: host.read } }));
vi.mock('@/utils/platform', () => ({
  supportsStreamProtocol: host.canStream, isWebUiShell: host.web, isAndroidMobileShell: host.android,
}));
vi.mock('@/utils/fileManager', () => ({ extractFileName: (path: string) => path.split('/').pop() }));
vi.mock('@/utils/pdfDebug', () => ({ usePdfRenderTracker: () => {} }));
vi.mock('@/hooks/useTheme', () => ({ default: () => ({ isDarkMode: false }) }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isSmallScreen: false }) }));
vi.mock('@/components/layout', () => ({
  useMobileHeader: (_id: string, config: { rightActions?: React.ReactNode }) => { host.mobile = config.rightActions; },
}));
vi.mock('@/components/layout/DesktopHeaderContext', () => ({
  useDesktopHeader: (_id: string, config: { actions?: React.ReactNode }) => { host.desktop = config.actions; },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../EnhancedPdfViewer', () => ({
  EnhancedPdfViewer: ({ fileName, url }: { fileName: string; url: string }) =>
    <div data-testid="document" data-url={url}>{fileName}</div>,
}));

function openExternal(detail: unknown) {
  act(() => { window.dispatchEvent(new CustomEvent('OPEN_PDF_FILE', { detail })); });
}

async function selectFile() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'pdf:empty.select_button' })); });
}

describe('standalone PDF reader', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    host.canStream.mockReturnValue(true);
    host.convert.mockImplementation((path: string) => 'pdfstream:' + path);
    host.create.mockReturnValue('blob:local');
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = host.create;
      static revokeObjectURL = host.revoke;
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reports a read error without reopening the picker, then accepts a retry', async () => {
    const picker = vi.spyOn(HTMLInputElement.prototype, 'click');
    host.open.mockResolvedValue('/book.pdf');
    host.read.mockRejectedValueOnce(new Error('file too large')).mockResolvedValueOnce(new Uint8Array([1]));
    render(<PdfReader />);
    await selectFile();
    expect(picker).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('pdf:errors.too_large_simple');
    await selectFile();
    expect(screen.getByTestId('document').textContent).toBe('book.pdf');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the existing name and source on malformed events and stream conversion errors', () => {
    render(<PdfReader />);
    openExternal({ path: '/a.pdf', name: 'A' });
    host.convert.mockImplementationOnce(() => { throw new Error('network'); });
    for (const detail of [{ name: 'B' }, { path: '/c.pdf', name: 'C' }]) {
      openExternal(detail);
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(screen.getByTestId('document').textContent).toBe('A.pdf');
      expect(screen.getByTestId('document').dataset.url).toBe('pdfstream:/a.pdf');
    }
  });

  it('starts a fresh viewer when a file is reopened at the same path', () => {
    render(<PdfReader />);
    openExternal({ path: '/same.pdf' });
    const previous = screen.getByTestId('document');
    expect(previous.textContent).toBe('same.pdf');
    openExternal({ path: '/same.pdf' });
    expect(screen.getByTestId('document')).not.toBe(previous);
  });

  it('cancels the fallback picker on external open and on unmount', async () => {
    host.open.mockRejectedValue(new Error('dialog unavailable'));
    const { unmount } = render(<PdfReader />);
    const picker = () => document.querySelector<HTMLInputElement>('input[type=file]');
    await selectFile();
    const stale = picker()!;
    expect(stale).toBeTruthy();
    openExternal({ path: '/new.pdf' });
    expect(picker()).toBeNull();
    fireEvent.change(stale, { target: { files: [new File(['%PDF'], 'old.pdf')] } });
    expect(screen.getByTestId('document').textContent).toBe('new.pdf');
    render(<>{host.desktop}</>);
    await selectFile();
    expect(picker()).toBeTruthy();
    unmount();
    expect(picker()).toBeNull();
  });

  it.each(['web', 'android'] as const)('uses a local picker on %s, accepts extension-only PDFs and rejects empty replacements', async (platform) => {
    host[platform].mockReturnValue(true);
    render(<PdfReader />);
    await selectFile();
    expect(host.open).not.toHaveBeenCalled();
    const upload = (file: File) => act(async () => {
      fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [file] } });
    });
    await upload(new File(['%PDF'], 'local.PDF'));
    expect(screen.getByTestId('document').textContent).toBe('local.PDF');
    render(<>{host.desktop}</>);
    await selectFile();
    await upload(new File([], 'empty.pdf', { type: 'application/pdf' }));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByTestId('document').textContent).toBe('local.PDF');
    expect(host.read).not.toHaveBeenCalled();
  });

  it('opens paths without pdfstream support via bytes and ignores late reads after a switch', async () => {
    host.canStream.mockReturnValue(false);
    let finish!: (bytes: Uint8Array) => void;
    host.read.mockReturnValueOnce(new Promise<Uint8Array>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(new Uint8Array([0, 1, 2]).subarray(1));
    render(<PdfReader />);
    openExternal({ path: '/slow.pdf' });
    openExternal({ path: '/latest.pdf' });
    expect(host.convert).not.toHaveBeenCalled();
    expect((await screen.findByTestId('document')).textContent).toBe('latest.pdf');
    await act(async () => finish(new Uint8Array([3])));
    expect(screen.getByTestId('document').textContent).toBe('latest.pdf');
    expect(host.create).toHaveBeenCalledTimes(1);
    expect(host.create.mock.calls[0][0].size).toBe(2);
  });

  it('ignores a late read error and keeps the newer document on dialog cancel', async () => {
    let fail!: (error: Error) => void;
    host.open.mockResolvedValueOnce('/old.pdf').mockResolvedValueOnce(null);
    host.read.mockReturnValueOnce(new Promise<Uint8Array>((_, reject) => { fail = reject; }));
    render(<PdfReader />);
    await selectFile();
    openExternal({ name: 'new', data: new Uint8Array([1]) });
    await act(async () => fail(new Error('timed out')));
    render(<>{host.desktop}</>);
    await selectFile();
    expect(host.read).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('document').textContent).toBe('new.pdf');
    expect(host.revoke).not.toHaveBeenCalled();
  });

  it.each(['desktop', 'mobile'] as const)('closes from the %s header and cancels a pending replacement', async (header) => {
    let finish!: (bytes: Uint8Array) => void;
    host.open.mockResolvedValue('/next.pdf');
    host.read.mockReturnValueOnce(new Promise<Uint8Array>((resolve) => { finish = resolve; }));
    render(<PdfReader />);
    openExternal({ name: 'A', data: new Uint8Array([1]) });
    render(<>{host[header]}</>);
    await selectFile();
    fireEvent.click(screen.getByRole('button', { name: 'pdf:actions.close' }));
    await act(async () => finish(new Uint8Array([2])));
    expect(screen.queryByTestId('document')).toBeNull();
    expect(screen.getByText('pdf:empty.title')).toBeTruthy();
    expect(host.revoke).toHaveBeenCalledExactlyOnceWith('blob:local');
  });
});
