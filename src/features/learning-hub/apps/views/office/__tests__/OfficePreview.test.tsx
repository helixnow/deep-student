import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import OfficePreview from '../OfficePreview';
import { RichDocumentPreview } from '../../RichDocumentPreview';
import { convertOffice, officeCapabilities, OfficeClient } from '../officeClient';

vi.mock('@/ui-kernel/bootstrap', () => ({ getAppKernel: vi.fn() }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../DocxPreview', () => ({ default: () => <div>Word text</div> }));
vi.mock('../../UnifiedPreviewToolbar', () => ({ UnifiedPreviewToolbar: () => null }));
vi.mock('@/features/pdf/components/TextbookPdfViewer', () => ({
  default: ({ isActive }: { isActive?: boolean }) => <div data-active={isActive}>PDF pages</div>,
}));
vi.mock('../officeClient', () => ({
  OfficeClient: { open: vi.fn() }, convertOffice: vi.fn(), officeCapabilities: vi.fn(),
}));

function preview(native: boolean, resourceId?: string) {
  vi.mocked(officeCapabilities).mockResolvedValue({ native, convert: true });
  render(<OfficePreview allowNative kind="pptx" previewType="pptx" fileName="slides.pptx" base64Content="AQID"
    showToolbar resourceId={resourceId} zoomScale={1} fontScale={1} onZoomChange={vi.fn()} onFontChange={vi.fn()}
    onZoomReset={vi.fn()} onFontReset={vi.fn()} lightweight={<div>Slide text</div>} />);
}

afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

describe('Office preview fallback', () => {
  it('loads a visible unfocused document in a split pane', async () => {
    vi.mocked(officeCapabilities).mockResolvedValue({ native: false, convert: true });
    vi.mocked(convertOffice).mockResolvedValue({ base64: 'JVBERg==', pageCount: 1 });
    render(<OfficePreview allowNative isActive={false} isVisible kind="docx" previewType="docx"
      fileName="sample.docx" base64Content="AQID" showToolbar={false} zoomScale={1} fontScale={1}
      onZoomChange={vi.fn()} onFontChange={vi.fn()} onZoomReset={vi.fn()} onFontReset={vi.fn()} lightweight={null} />);
    expect(await screen.findByText('PDF pages')).toHaveAttribute('data-active', 'true');
  });

  it('skips conversion when opening the original would drop its equations', async () => {
    vi.mocked(OfficeClient.open).mockRejectedValue(new Error('OFFICE_UNSUPPORTED_CONTENT'));
    preview(true, 'sample-slides');
    expect(await screen.findByText('Slide text')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('officeEditor.formulaPreview');
    expect(convertOffice).not.toHaveBeenCalled();
  });

  it('explains the equation fallback on conversion-only hosts', async () => {
    vi.mocked(convertOffice).mockRejectedValue({ error: { message: 'OFFICE_UNSUPPORTED_CONTENT' } });
    preview(false);
    expect(await screen.findByText('Slide text')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('officeEditor.formulaPreview');
  });

  it('retains the ordinary conversion path for unrelated errors', async () => {
    vi.mocked(OfficeClient.open).mockRejectedValue(new Error('unavailable'));
    vi.mocked(convertOffice).mockRejectedValue(new Error('unavailable'));
    preview(true);
    expect(await screen.findByText('Slide text')).toBeVisible();
    expect(convertOffice).toHaveBeenCalledWith('pptx', 'AQID');
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('local WebUI Word preview', () => {
  function openWord(kind: 'mobile' | 'desktop', convert: boolean) {
    vi.stubGlobal('__DS_WEBUI__', true);
    vi.stubGlobal('__DS_PLATFORM__', { kind, os: 'macos' });
    vi.mocked(officeCapabilities).mockResolvedValue({ native: true, convert });
    render(<RichDocumentPreview kind="docx" previewType="docx" fileName="sample.docx" base64Content="AQID"
      showToolbar={false} zoomScale={1} fontScale={1} onZoomChange={vi.fn()} onFontChange={vi.fn()}
      onZoomReset={vi.fn()} onFontReset={vi.fn()} />);
  }

  it('uses PDF conversion without opening an interactive session in mobile layout', async () => {
    vi.mocked(convertOffice).mockResolvedValue({ base64: 'JVBERg==', pageCount: 1 });
    openWord('mobile', true);
    expect(await screen.findByText('PDF pages')).toBeVisible();
    expect(convertOffice).toHaveBeenCalledWith('docx', 'AQID');
    expect(OfficeClient.open).not.toHaveBeenCalled();
  });

  it('warns about lost equations and opens the original Word view from the mobile PDF preview', async () => {
    vi.mocked(convertOffice).mockResolvedValue({ base64: 'JVBERg==', pageCount: 1 });
    openWord('mobile', true);
    expect(await screen.findByText('PDF pages')).toBeVisible();
    expect(screen.getByText('officeSelection.convertedHint')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'officeEditor.lightweight' }));
    expect(await screen.findByText('Word text')).toBeVisible();
    expect(screen.queryByText('PDF pages')).toBeNull();
    expect(OfficeClient.open).not.toHaveBeenCalled();
    expect(convertOffice).toHaveBeenCalledOnce();
  });

  it('uses the mobile reader when conversion is unavailable', async () => {
    openWord('mobile', false);
    expect(await screen.findByText('Word text')).toBeVisible();
    expect(OfficeClient.open).not.toHaveBeenCalled();
    expect(convertOffice).not.toHaveBeenCalled();
  });

  it('still tries desktop Writer and never labels a Word error as a slide equation', async () => {
    vi.mocked(OfficeClient.open).mockRejectedValue(new Error('unavailable'));
    vi.mocked(convertOffice).mockRejectedValue(new Error('OFFICE_UNSUPPORTED_CONTENT'));
    openWord('desktop', true);
    expect(await screen.findByText('Word text')).toBeVisible();
    expect(OfficeClient.open).toHaveBeenCalledWith('docx', 'AQID', false);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
