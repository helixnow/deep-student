import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import OfficePreview from '../OfficePreview';
import { convertOffice, officeCapabilities, OfficeClient } from '../officeClient';

vi.mock('@/ui-kernel/bootstrap', () => ({ getAppKernel: vi.fn() }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../officeClient', () => ({
  OfficeClient: { open: vi.fn() }, convertOffice: vi.fn(), officeCapabilities: vi.fn(),
}));

function preview(native: boolean, resourceId?: string) {
  vi.mocked(officeCapabilities).mockResolvedValue({ native, convert: true });
  render(<OfficePreview kind="pptx" previewType="pptx" fileName="slides.pptx" base64Content="AQID"
    showToolbar resourceId={resourceId} zoomScale={1} fontScale={1} onZoomChange={vi.fn()} onFontChange={vi.fn()}
    onZoomReset={vi.fn()} onFontReset={vi.fn()} lightweight={<div>Slide text</div>} />);
}

afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('Office preview fallback', () => {
  it('skips conversion when opening the original would drop its equations', async () => {
    vi.mocked(OfficeClient.open).mockRejectedValue(new Error('OFFICE_UNSUPPORTED_CONTENT'));
    preview(true, 'sample-slides');
    expect(await screen.findByText('Slide text')).toBeVisible();
    expect(screen.queryByRole('status')).toBeNull();
    expect(convertOffice).not.toHaveBeenCalled();
  });

  it('shows the lightweight slide without a banner on conversion-only hosts', async () => {
    vi.mocked(convertOffice).mockRejectedValue({ error: { message: 'OFFICE_UNSUPPORTED_CONTENT' } });
    preview(false);
    expect(await screen.findByText('Slide text')).toBeVisible();
    expect(screen.queryByRole('status')).toBeNull();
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
