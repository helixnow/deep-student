import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import enSync from '@/locales/en-US/sync.json';
import zhSync from '@/locales/zh-CN/sync.json';
import {
  canEncodeQrCode,
  encodeQrCodeMatrix,
  QrCodeSvg,
  tryEncodeQrCodeMatrix,
} from '../../utils/qrCodeSvg';
import { DevicePairingSection } from '../DevicePairingSection';

const defaultMockInvokeImpl = async (cmd: string, args?: Record<string, unknown>) => {
  if (cmd === 'get_setting') return null;
  if (cmd === 'data_governance_create_pairing_code') {
    return {
      pairingCode: `DSPAIR1:generated_payload_${String(args?.pin ?? '')}`,
      summary: {
        cloudProvider: 'webdav',
        llmProviders: 1,
        includeSkills: true,
        includePlugins: true,
      },
      expiresAt: Date.now() + 15 * 60 * 1000,
    };
  }
  if (cmd === 'data_governance_apply_pairing_code') {
    return {
      summary: {
        cloudProvider: 'webdav',
        llmProviders: 1,
        includeSkills: true,
        includePlugins: true,
      },
    };
  }
  return null;
};

const mockInvoke = vi.hoisted(() => vi.fn());
const mockCopyText = vi.hoisted(() => vi.fn(async () => true));
const mockNotify = vi.hoisted(() => vi.fn());
const mockDecodePairingImage = vi.hoisted(() => vi.fn());
const mockDecodePairingFrame = vi.hoisted(() => vi.fn());

let currentLang = 'zh-CN';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: [string, Record<string, unknown>?]) => mockInvoke(...args),
}));

vi.mock('@/utils/clipboardUtils', () => ({
  copyTextToClipboard: (...args: [string]) => mockCopyText(...args),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => mockNotify(...args),
}));

vi.mock('../../utils/decodePairingQr', () => ({
  decodePairingImage: (...args: [File]) => mockDecodePairingImage(...args),
  decodePairingFrame: (...args: unknown[]) => mockDecodePairingFrame(...args),
}));

function lookupSyncLocaleKey(
  lang: string,
  key: string,
  options?: Record<string, unknown>,
): string | null {
  if (!key.startsWith('sync:')) return null;
  const dict = lang.toLowerCase().startsWith('en') ? enSync : zhSync;
  const parts = key.slice('sync:'.length).split('.');
  let cur: unknown = dict;
  for (const part of parts) {
    cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[part] : undefined;
  }
  if (typeof cur !== 'string') return null;
  if (!options) return cur;
  return cur.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (placeholder, name) => {
    const replacement = options[name];
    return replacement == null ? placeholder : String(replacement);
  });
}

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: (ns?: string | string[]) => {
      const base = actual.useTranslation(ns);
      return {
        ...base,
        t: (key: string, options?: any) => {
          const fromSync = lookupSyncLocaleKey(
            currentLang,
            key,
            typeof options === 'object' && options !== null ? options : undefined,
          );
          if (fromSync !== null) return fromSync;
          return base.t(key, options);
        },
        i18n: {
          ...base.i18n,
          get language() {
            return currentLang;
          },
        },
      };
    },
  };
});

describe('DevicePairingSection QR import fallback & one-click copy UX', () => {
  beforeEach(() => {
    currentLang = 'zh-CN';
    vi.clearAllMocks();
    mockInvoke.mockImplementation(defaultMockInvokeImpl);
  });

  it('shows actionable alternatives and one-click focus into the manual pairing-code paste box when QR decode fails (zh-CN)', async () => {
    mockDecodePairingImage.mockResolvedValueOnce(null);

    render(<DevicePairingSection cloudConfigured />);
    await waitFor(() => expect(mockInvoke).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('tab', { name: /新设备扫码/ }));

    const fileInput = screen.getByTestId('import-qr-file-input');
    const badFile = new File([new Uint8Array([137, 80, 78, 71])], 'not-a-qr.png', {
      type: 'image/png',
    });
    fireEvent.change(fileInput, { target: { files: [badFile] } });

    const errorBanner = await screen.findByTestId('pairing-qr-import-error');
    expect(errorBanner).toHaveAttribute('role', 'alert');
    // Only one role="alert" banner should be rendered
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(errorBanner.textContent).toContain('复制配对文本码粘贴导入');
    expect(errorBanner.textContent).toContain('仅裁剪二维码区域');
    expect(errorBanner.textContent).toContain('6 位配对码');

    const fallbackPasteBtn = screen.getByTestId('pairing-qr-fallback-paste-btn');
    expect(fallbackPasteBtn).toHaveTextContent('改用粘贴配对码');
    expect(screen.getByTestId('pairing-qr-retry-import-btn')).toHaveTextContent('重新选择图片');

    const pasteBox = screen.getByTestId('pairing-code-paste-input') as HTMLTextAreaElement;
    expect(document.activeElement).not.toBe(pasteBox);

    fireEvent.click(fallbackPasteBtn);
    expect(document.activeElement).toBe(pasteBox);
    expect(pasteBox.className).toContain('border-primary');

    // Once the user pastes a pairing code, the stale QR import error clears cleanly
    fireEvent.change(pasteBox, { target: { value: 'DSPAIR1:pasted_code_123' } });
    expect(screen.queryByTestId('pairing-qr-import-error')).not.toBeInTheDocument();
  });

  it('shows localized English actionable fallback error and focuses paste input in en-US mode with zero leaked CJK', async () => {
    currentLang = 'en-US';
    mockDecodePairingImage.mockRejectedValueOnce(new Error('无法加载所选图片'));

    render(<DevicePairingSection cloudConfigured />);
    await waitFor(() => expect(mockInvoke).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('tab', { name: /新设备扫码|Scan/ }));

    const fileInput = screen.getByTestId('import-qr-file-input');
    const corruptFile = new File(['corrupt'], 'corrupt.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [corruptFile] } });

    const errorBanner = await screen.findByTestId('pairing-qr-import-error');
    expect(errorBanner).toHaveAttribute('role', 'alert');
    expect(errorBanner.textContent).toContain('Copy and paste the pairing text code below');
    expect(errorBanner.textContent).toContain('Crop tightly around the QR code area');
    expect(errorBanner.textContent).toContain('6-digit pairing PIN');

    const fallbackBtn = screen.getByTestId('pairing-qr-fallback-paste-btn');
    expect(fallbackBtn).toHaveTextContent('Paste pairing code instead');
    expect(fallbackBtn.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    expect(screen.getByTestId('pairing-qr-retry-import-btn')).toHaveTextContent('Choose another image');

    const pasteBox = screen.getByTestId('pairing-code-paste-input');
    fireEvent.click(fallbackBtn);
    expect(document.activeElement).toBe(pasteBox);
  });

  it('populates the pairing code and focuses the 6-digit PIN field when QR screenshot import succeeds', async () => {
    mockDecodePairingImage.mockResolvedValueOnce('DSPAIR1:decoded_from_screenshot_999');

    render(<DevicePairingSection cloudConfigured />);
    await waitFor(() => expect(mockInvoke).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('tab', { name: /新设备扫码/ }));

    const fileInput = screen.getByTestId('import-qr-file-input');
    const screenshotFile = new File([new Uint8Array([1, 2, 3])], 'desktop-screenshot.png', {
      type: 'image/png',
    });
    fireEvent.change(fileInput, { target: { files: [screenshotFile] } });

    await waitFor(() => {
      expect(screen.getByTestId('pairing-code-paste-input')).toHaveValue(
        'DSPAIR1:decoded_from_screenshot_999',
      );
    });
    expect(screen.queryByTestId('pairing-qr-import-error')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByPlaceholderText('6 位数字 PIN'));
  });

  it('exposes a prominent one-click "复制配对码" button right beside the generated QR code on the sender side', async () => {
    render(<DevicePairingSection cloudConfigured />);
    await waitFor(() => expect(mockInvoke).toHaveBeenCalled());

    const pinInput = screen.getByPlaceholderText('输入 6 位数字 PIN（或点击右侧随机生成）');
    fireEvent.change(pinInput, { target: { value: '654321' } });
    fireEvent.click(screen.getByTestId('generate-pairing-qr-btn'));

    const qrPanel = await screen.findByTestId('device-pairing-qr-panel');
    const copyBtn = screen.getByTestId('copy-pairing-code-btn');
    const downloadBtn = screen.getByTestId('download-pairing-qr-btn');
    const codeOutput = screen.getByTestId('device-pairing-code-output');

    expect(qrPanel).toContainElement(copyBtn);
    expect(copyBtn).toHaveTextContent('复制配对码');
    // Copy button sits directly next to the QR code & download button, BEFORE the long code textarea
    expect(
      copyBtn.compareDocumentPosition(codeOutput) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(copyBtn.parentElement).toBe(downloadBtn.parentElement);

    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(mockCopyText).toHaveBeenCalledWith('DSPAIR1:generated_payload_654321');
    });
    expect(mockNotify).toHaveBeenCalledWith('success', expect.stringContaining('配对码已复制'));
  });

  it('enforces QR Version 40 capacity boundaries in canEncodeQrCode and renders QrCodeSvg fallback without throwing', () => {
    const maxAsciiPayload = 'A'.repeat(2953);
    const overflowAsciiPayload = 'A'.repeat(2954);

    expect(canEncodeQrCode(maxAsciiPayload, 'L')).toBe(true);
    expect(canEncodeQrCode(overflowAsciiPayload, 'L')).toBe(false);
    expect(tryEncodeQrCodeMatrix(overflowAsciiPayload, 'L')).toBeNull();
    expect(() => encodeQrCodeMatrix(overflowAsciiPayload, 'L')).toThrow();

    const oversizedCode = `DSPAIR1:${'A'.repeat(3500)}`;
    const { rerender, container } = render(
      <QrCodeSvg
        value={oversizedCode}
        fallback={<div data-testid="custom-qr-fallback">Fallback content</div>}
      />,
    );
    expect(screen.queryByTestId('device-pairing-qr-svg')).not.toBeInTheDocument();
    expect(screen.getByTestId('custom-qr-fallback')).toHaveTextContent('Fallback content');

    rerender(<QrCodeSvg value={oversizedCode} />);
    expect(screen.queryByTestId('device-pairing-qr-svg')).not.toBeInTheDocument();
    expect(container.firstChild).toBeNull();
  });

  it('gracefully degrades to text-only pairing when backend returns an oversized DSPAIR1 code (zh-CN)', async () => {
    const oversizedCode = `DSPAIR1:${'A'.repeat(3500)}`;
    mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'data_governance_create_pairing_code') {
        return {
          pairingCode: oversizedCode,
          summary: {
            cloudProvider: 'webdav',
            llmProviders: 6,
            includeSkills: true,
            includePlugins: true,
          },
          expiresAt: Date.now() + 15 * 60 * 1000,
        };
      }
      return defaultMockInvokeImpl(cmd, args);
    });

    render(<DevicePairingSection cloudConfigured />);
    await waitFor(() => expect(mockInvoke).toHaveBeenCalled());

    const pinInput = screen.getByPlaceholderText(zhSync.pairing.pinPlaceholder);
    fireEvent.change(pinInput, { target: { value: '246810' } });
    fireEvent.click(screen.getByTestId('generate-pairing-qr-btn'));

    const qrPanel = await screen.findByTestId('device-pairing-qr-panel');
    expect(screen.queryByTestId('device-pairing-qr-svg')).not.toBeInTheDocument();
    expect(screen.queryByTestId('device-pairing-qr-frame')).not.toBeInTheDocument();

    const fallbackNotice = screen.getByTestId('device-pairing-qr-overflow-fallback');
    expect(fallbackNotice).toHaveAttribute('role', 'status');
    expect(fallbackNotice).toHaveTextContent(zhSync.pairing.qrOverflowTitle);
    expect(fallbackNotice).toHaveTextContent('复制配对码');
    expect(fallbackNotice.textContent).not.toMatch(/Version 40|2953/i);

    // Status message reflects text-only pairing instead of claiming a QR code was generated
    const statusTexts = screen.getAllByRole('status').map((el) => el.textContent ?? '');
    expect(statusTexts.some((txt) => txt.includes('已生成加密配对码，内容超出二维码容量'))).toBe(
      true,
    );
    expect(statusTexts.some((txt) => txt.includes('已生成同步二维码'))).toBe(false);

    expect(screen.getByTestId('device-pairing-pin-display')).toHaveTextContent('246810');
    expect(screen.getByTestId('device-pairing-expiry-hint')).toBeInTheDocument();

    const downloadBtn = screen.getByTestId('download-pairing-qr-btn');
    expect(downloadBtn).toBeDisabled();
    expect(downloadBtn).toHaveAttribute('title', zhSync.pairing.downloadQrUnavailableTitle);

    const codeOutput = screen.getByTestId('device-pairing-code-output') as HTMLTextAreaElement;
    expect(codeOutput).toHaveValue(oversizedCode);
    expect(Number(codeOutput.getAttribute('rows'))).toBe(6);
    expect(codeOutput.className).toContain('max-h-40');
    expect(codeOutput.className).toContain('overflow-y-auto');
    expect(codeOutput.className).not.toContain('max-h-none');

    const copyBtn = screen.getByTestId('copy-pairing-code-btn');
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(mockCopyText).toHaveBeenCalledWith(oversizedCode);
    });

    expect(qrPanel).toContainElement(screen.getByText(zhSync.pairing.clearCodeBtn));
  });

  it('gracefully degrades to text-only pairing in en-US with zero leaked CJK characters', async () => {
    currentLang = 'en-US';
    const oversizedCode = `DSPAIR1:${'B'.repeat(3500)}`;
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_setting') return null;
      if (cmd === 'data_governance_create_pairing_code') {
        return {
          pairingCode: oversizedCode,
          summary: {
            cloudProvider: 's3',
            llmProviders: 5,
            includeSkills: true,
            includePlugins: false,
          },
          expiresAt: Date.now() + 15 * 60 * 1000,
        };
      }
      return null;
    });

    render(<DevicePairingSection cloudConfigured />);
    await waitFor(() => expect(mockInvoke).toHaveBeenCalled());

    const pinInput = screen.getByPlaceholderText(enSync.pairing.pinPlaceholder);
    fireEvent.change(pinInput, { target: { value: '135790' } });
    fireEvent.click(screen.getByTestId('generate-pairing-qr-btn'));

    const qrPanel = await screen.findByTestId('device-pairing-qr-panel');
    expect(screen.queryByTestId('device-pairing-qr-svg')).not.toBeInTheDocument();

    const fallbackNotice = screen.getByTestId('device-pairing-qr-overflow-fallback');
    expect(fallbackNotice).toHaveAttribute('role', 'status');
    expect(fallbackNotice).toHaveTextContent(enSync.pairing.qrOverflowTitle);
    expect(fallbackNotice.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    expect(fallbackNotice.textContent).not.toMatch(/Version 40|2953/i);

    const downloadBtn = screen.getByTestId('download-pairing-qr-btn');
    expect(downloadBtn).toBeDisabled();
    expect(downloadBtn.getAttribute('title')).toBe(enSync.pairing.downloadQrUnavailableTitle);
    expect(downloadBtn.getAttribute('title')).not.toMatch(/[\u4e00-\u9fff]/);

    expect(screen.getByTestId('device-pairing-pin-display')).toHaveTextContent('135790');
    expect(screen.getByTestId('device-pairing-expiry-hint')).toBeInTheDocument();

    const codeOutput = screen.getByTestId('device-pairing-code-output') as HTMLTextAreaElement;
    expect(codeOutput).toHaveValue(oversizedCode);
    expect(Number(codeOutput.getAttribute('rows'))).toBe(6);
    expect(codeOutput.className).toContain('max-h-40');
    expect(codeOutput.className).toContain('overflow-y-auto');

    // Entire QR panel and generated status banner must contain zero CJK characters in en-US
    expect(qrPanel.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    const statusBanners = screen.getAllByRole('status');
    for (const banner of statusBanners) {
      expect(banner.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    }

    fireEvent.click(screen.getByTestId('copy-pairing-code-btn'));
    await waitFor(() => {
      expect(mockCopyText).toHaveBeenCalledWith(oversizedCode);
    });
  });
});
