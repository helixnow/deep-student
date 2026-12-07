import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TextFilePreview } from '../TextFilePreview';

const mockLaunchWorkbenchApp = vi.fn();
const mockIsWorkbenchHostEnabled = vi.fn(() => true);
const mockCopyText = vi.fn().mockResolvedValue(undefined);
const mockNotify = vi.fn();
const mockOpenUrl = vi.fn().mockResolvedValue(undefined);
const mockAnchorReveal = vi.fn().mockResolvedValue({ ok: true, outcome: 'revealed-in-open-pane' });

vi.mock('@/ui-kernel/bootstrap', () => ({
  getAppKernel: () => ({
    anchors: {
      reveal: (...args: unknown[]) => mockAnchorReveal(...args),
    },
  }),
}));

vi.mock('@/shared/workbenchHost', () => ({
  isWorkbenchHostEnabled: () => mockIsWorkbenchHostEnabled(),
  launchWorkbenchApp: (...args: unknown[]) => mockLaunchWorkbenchApp(...args),
}));

vi.mock('@/utils/clipboardUtils', () => ({
  copyTextToClipboard: (...args: unknown[]) => mockCopyText(...args),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => mockNotify(...args),
}));

vi.mock('@/utils/urlOpener', () => ({
  openUrl: (...args: unknown[]) => mockOpenUrl(...args),
}));

vi.mock('@/utils/lazyStyles', () => ({
  ensureKatexStyles: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' },
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mockIsWorkbenchHostEnabled.mockReturnValue(true);
});

afterEach(() => cleanup());

describe('TextFilePreview webpage source return & BibTeX copy', () => {
  it('renders open-in-browser and copy-BibTeX buttons when sourceUrl and bibtex are provided', async () => {
    const bibtex = '@article{vaswani2017attention,\n  title={Attention Is All You Need}\n}';
    render(
      <TextFilePreview
        fileName="attention.md"
        content="# Attention Is All You Need\n\nSaved webpage."
        sourceUrl="https://arxiv.org/abs/1706.03762"
        bibtex={bibtex}
      />
    );

    const openBtn = screen.getByTestId('tfp-open-source-url');
    fireEvent.click(openBtn);
    expect(mockLaunchWorkbenchApp).toHaveBeenCalledWith({
      typeId: 'browser',
      payload: {
        url: 'https://arxiv.org/abs/1706.03762',
        showContent: true,
        fromAgent: false,
      },
      reason: 'api',
    });

    const bibtexBtn = screen.getByTestId('tfp-copy-bibtex');
    fireEvent.click(bibtexBtn);
    await waitFor(() => {
      expect(mockCopyText).toHaveBeenCalledWith(bibtex);
      expect(mockNotify).toHaveBeenCalledWith('success', 'learningHub:filePreview.bibtexCopied');
    });
  });

  it('omits webpage buttons when sourceUrl is non-http or metadata is absent', () => {
    render(
      <TextFilePreview
        fileName="notes.md"
        content="# Local Notes"
        sourceUrl="javascript:alert(1)"
      />
    );

    expect(screen.queryByTestId('tfp-open-source-url')).toBeNull();
    expect(screen.queryByTestId('tfp-copy-bibtex')).toBeNull();
  });

  it('routes inline links in archived webpage Markdown to built-in Workbench browser and ds-anchor URIs to AnchorRegistry', () => {
    render(
      <TextFilePreview
        fileName="archived-paper.md"
        content={[
          '---',
          'source: https://arxiv.org/abs/1706.03762',
          'trust_origin: web_untrusted',
          '---',
          '',
          '[Section 3.2 Highlight](https://arxiv.org/abs/1706.03762#:~:text=Scaled%20Dot-Product)',
          '',
          '[Video Anchor](ds-anchor://v1/custom/browser?id=vid_1234567890abcdef&loc=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV1xx%3Ft%3D90&p.mode=video&p.timeSec=90)',
        ].join('\n')}
      />,
    );

    fireEvent.click(screen.getByText('Section 3.2 Highlight'));
    expect(mockLaunchWorkbenchApp).toHaveBeenCalledWith({
      typeId: 'browser',
      payload: {
        url: 'https://arxiv.org/abs/1706.03762#:~:text=Scaled%20Dot-Product',
        showContent: true,
        fromAgent: false,
      },
      reason: 'api',
    });
    expect(mockOpenUrl).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Video Anchor'));
    expect(mockAnchorReveal).toHaveBeenCalledWith(
      'ds-anchor://v1/custom/browser?id=vid_1234567890abcdef&loc=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV1xx%3Ft%3D90&p.mode=video&p.timeSec=90',
      { splitIfClosed: true, pulse: true },
    );
  });
});
