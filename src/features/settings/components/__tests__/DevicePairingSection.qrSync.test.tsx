import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeCrispQrPixelSize,
  encodeQrCodeMatrix,
  extractPairingCodeFromText,
  QrCodeSvg,
  renderQrCodeSvgString,
} from '../../utils/qrCodeSvg';
import { DevicePairingSection } from '../DevicePairingSection';

const mockCreatePairingCode = vi.fn(async (opts: { pin: string }) => ({
  pairingCode: `DSPAIR1:mock_payload_for_${opts.pin}`,
  summary: {
    cloudProvider: 'webdav',
    llmProviders: 2,
    includeSkills: true,
    includePlugins: true,
  },
  expiresAt: Date.now() + 15 * 60 * 1000,
}));

const mockApplyPairingCode = vi.fn(async () => ({
  summary: {
    cloudProvider: 'webdav',
    llmProviders: 2,
    includeSkills: true,
    includePlugins: true,
  },
}));

const mockInvoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
  if (cmd === 'get_setting') return null;
  if (cmd === 'data_governance_create_pairing_code') {
    return mockCreatePairingCode(args as { pin: string });
  }
  if (cmd === 'data_governance_apply_pairing_code') {
    return mockApplyPairingCode();
  }
  return null;
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: [string, Record<string, unknown>?]) => mockInvoke(...args),
}));

describe('QR Code encoder & DevicePairingSection workflow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('encodes UTF-8 payloads into valid ISO/IEC 18004 QR matrices with finder patterns', () => {
    const sample =
      'DSPAIR1:eyJ2IjoxLCJub25jZSI6InRlc3QiLCJjaXBoZXJ0ZXh0IjoiYWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoifQ==';
    const modules = encodeQrCodeMatrix(sample, 'M');
    const size = modules.length;
    const version = (size - 17) / 4;

    expect(version).toBeGreaterThanOrEqual(1);
    expect(version).toBeLessThanOrEqual(40);
    expect(size).toBe(17 + version * 4);

    // Top-left, top-right, bottom-left finder centers (row 3, col 3) must be dark
    expect(modules[3][3]).toBe(true);
    expect(modules[3][size - 4]).toBe(true);
    expect(modules[size - 4][3]).toBe(true);
  });

  it('renders QrCodeSvg and standalone SVG string with embedded DSPAIR1 metadata for offline file import', () => {
    const code = 'DSPAIR1:eyJ2IjoxfQ==';
    render(<QrCodeSvg value={code} ariaLabel="Test QR" />);

    const svg = screen.getByTestId('device-pairing-qr-svg');
    expect(svg).toHaveAttribute('data-pairing-code', code);
    expect(svg.querySelector('desc')?.textContent).toBe(code);

    const svgString = renderQrCodeSvgString(code);
    expect(extractPairingCodeFromText(svgString)).toBe(code);
  });

  it('snaps dense 650-char DSPAIR1 QR codes to crisp integer px/module >= 300px with crispEdges and overflow-safe container', async () => {
    const longPayload = `DSPAIR1:${'A'.repeat(642)}`;
    expect(longPayload.length).toBe(650);

    const { unmount } = render(<QrCodeSvg value={longPayload} margin={4} ariaLabel="Dense QR" />);

    const svg = screen.getByTestId('device-pairing-qr-svg');
    expect(svg).toHaveAttribute('shape-rendering', 'crispEdges');

    const rect = svg.querySelector('rect');
    const path = svg.querySelector('path');
    expect(rect).toHaveAttribute('fill', '#FFFFFF');
    expect(rect).toHaveAttribute('shape-rendering', 'crispEdges');
    expect(path).toHaveAttribute('fill', '#000000');
    expect(path).toHaveAttribute('shape-rendering', 'crispEdges');

    const viewBoxParts = (svg.getAttribute('viewBox') ?? '').split(' ').map(Number);
    const totalModules = viewBoxParts[2]!;
    const renderedWidth = Number(svg.getAttribute('width'));
    const renderedHeight = Number(svg.getAttribute('height'));

    expect(renderedWidth).toBe(renderedHeight);
    expect(renderedWidth).toBeGreaterThanOrEqual(300);
    expect(renderedWidth % totalModules).toBe(0);
    expect(renderedWidth / totalModules).toBeGreaterThanOrEqual(3);
    expect(computeCrispQrPixelSize(totalModules, 312, 3)).toBe(renderedWidth);

    const svgClass = svg.getAttribute('class') ?? '';
    expect(svgClass).toContain('max-w-full');
    expect(svgClass).toContain('h-auto');

    unmount();

    mockCreatePairingCode.mockResolvedValueOnce({
      pairingCode: longPayload,
      summary: {
        cloudProvider: 'webdav',
        llmProviders: 2,
        includeSkills: true,
        includePlugins: true,
      },
      expiresAt: Date.now() + 15 * 60 * 1000,
    });

    render(<DevicePairingSection cloudConfigured />);
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith('get_setting', { key: 'sync.include_skills' });
    });

    fireEvent.click(screen.getByText('随机生成 6 位 PIN'));
    fireEvent.click(screen.getByTestId('generate-pairing-qr-btn'));

    const panel = await screen.findByTestId('device-pairing-qr-panel');
    const frame = screen.getByTestId('device-pairing-qr-frame');
    const renderedSvg = screen.getByTestId('device-pairing-qr-svg');

    expect(panel.className).toContain('w-full');
    expect(panel.className).toContain('min-w-0');
    expect(frame.className).toContain('bg-white');
    expect(frame.className).toContain('max-w-full');
    expect(renderedSvg).toHaveAttribute('shape-rendering', 'crispEdges');
    expect(Number(renderedSvg.getAttribute('width'))).toBeGreaterThanOrEqual(300);
    expect(renderedSvg.getAttribute('class') ?? '').toContain('max-w-full');
    expect(renderedSvg.getAttribute('class') ?? '').toContain('h-auto');
  });

  it('generates a 6-digit PIN, exports pairing code, renders QR SVG, and triggers snapshot upload callback', async () => {
    const onRunSync = vi.fn();
    render(<DevicePairingSection onRunSync={onRunSync} cloudConfigured />);

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith('get_setting', { key: 'sync.include_skills' });
    });

    // Click random 6-digit PIN generator
    fireEvent.click(screen.getByText('随机生成 6 位 PIN'));
    const pinInput = screen.getByPlaceholderText(
      '输入 6 位数字 PIN（或点击右侧随机生成）',
    ) as HTMLInputElement;
    expect(pinInput.value).toMatch(/^\d{6}$/);

    // Click generate QR button
    fireEvent.click(screen.getByTestId('generate-pairing-qr-btn'));

    expect(await screen.findByTestId('device-pairing-qr-panel')).toBeInTheDocument();
    expect(screen.getByTestId('device-pairing-qr-svg')).toHaveAttribute(
      'data-pairing-code',
      `DSPAIR1:mock_payload_for_${pinInput.value}`,
    );

    // Trigger one-click generate + push snapshot
    fireEvent.click(screen.getByText('生成并立即推送本机最新快照'));
    await waitFor(() => {
      expect(onRunSync).toHaveBeenCalledWith('upload');
    });
  });

  it('preserves data_governance.pending_full_snapshot_push when onRunSync throws or returns false and clears it only after successful push', async () => {
    const onRunSync = vi.fn<(direction: 'upload' | 'download' | 'bidirectional') => Promise<boolean>>();
    render(<DevicePairingSection onRunSync={onRunSync} cloudConfigured />);

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith('get_setting', { key: 'sync.include_skills' });
    });

    const pinInput = screen.getByPlaceholderText(
      '输入 6 位数字 PIN（或点击右侧随机生成）',
    );
    fireEvent.change(pinInput, { target: { value: '123456' } });

    const pushBtn = screen.getByText('生成并立即推送本机最新快照');

    // 1. onRunSync throws -> flag must remain non-empty (not cleared in finally)
    mockInvoke.mockClear();
    onRunSync.mockRejectedValueOnce(new Error('WebDAV 503 Unavailable'));
    fireEvent.click(pushBtn);

    await waitFor(() => {
      expect(onRunSync).toHaveBeenCalledWith('upload');
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });
    expect(mockInvoke).toHaveBeenCalledWith('save_setting', {
      key: 'data_governance.pending_full_snapshot_push',
      value: expect.stringMatching(/^\d+-[a-z0-9-]+$/i),
    });
    expect(mockInvoke).not.toHaveBeenCalledWith('save_setting', {
      key: 'data_governance.pending_full_snapshot_push',
      value: '',
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      'data_governance_create_pairing_code',
      expect.anything(),
    );

    // 2. onRunSync returns false -> flag must still remain non-empty (not cleared)
    mockInvoke.mockClear();
    onRunSync.mockResolvedValueOnce(false);
    fireEvent.click(pushBtn);

    await waitFor(() => {
      expect(onRunSync).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });
    expect(mockInvoke).toHaveBeenCalledWith('save_setting', {
      key: 'data_governance.pending_full_snapshot_push',
      value: expect.stringMatching(/^\d+-[a-z0-9-]+$/i),
    });
    expect(mockInvoke).not.toHaveBeenCalledWith('save_setting', {
      key: 'data_governance.pending_full_snapshot_push',
      value: '',
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      'data_governance_create_pairing_code',
      expect.anything(),
    );

    // 3. Retry succeeds -> renderer leaves token cleanup to the Host (avoids cross-window races) and generates QR
    mockInvoke.mockClear();
    onRunSync.mockResolvedValueOnce(true);
    fireEvent.click(pushBtn);

    expect(await screen.findByTestId('device-pairing-qr-panel')).toBeInTheDocument();
    expect(mockInvoke).toHaveBeenCalledWith('save_setting', {
      key: 'data_governance.pending_full_snapshot_push',
      value: expect.stringMatching(/^\d+-[a-z0-9-]+$/i),
    });
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      mockInvoke.mockClear();
      onRunSync.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      fireEvent.click(pushBtn);
      await waitFor(() => {
        expect(onRunSync).toHaveBeenCalledTimes(4);
      });
      fireEvent.click(pushBtn);
      await waitFor(() => {
        expect(onRunSync).toHaveBeenCalledTimes(5);
      });
      const tokens = mockInvoke.mock.calls
        .filter(([cmd, args]) => cmd === 'save_setting' && (args as { key?: string })?.key === 'data_governance.pending_full_snapshot_push')
        .map(([, args]) => (args as { value: string }).value);
      expect(tokens.length).toBeGreaterThanOrEqual(2);
      expect(new Set(tokens).size).toBe(tokens.length);
    } finally {
      dateNowSpy.mockRestore();
    }
    expect(mockInvoke).not.toHaveBeenCalledWith('save_setting', {
      key: 'data_governance.pending_full_snapshot_push',
      value: '',
    });
    expect(mockInvoke).toHaveBeenCalledWith(
      'data_governance_create_pairing_code',
      expect.objectContaining({ pin: '123456' }),
    );
  });

  it('imports a pairing code in receive mode and triggers one-click pull sync', async () => {
    const onApplied = vi.fn();
    const onRunSync = vi.fn();
    render(
      <DevicePairingSection
        onApplied={onApplied}
        onRunSync={onRunSync}
        cloudConfigured
      />,
    );

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith('get_setting', { key: 'sync.include_skills' });
    });

    // Switch to receive tab
    fireEvent.click(screen.getByRole('tab', { name: /新设备扫码/ }));

    fireEvent.change(screen.getByPlaceholderText('DSPAIR1:...'), {
      target: { value: 'DSPAIR1:eyJ2IjoxfQ==' },
    });
    fireEvent.change(screen.getByPlaceholderText('6 位数字 PIN'), {
      target: { value: '123456' },
    });

    fireEvent.click(screen.getByTestId('apply-pairing-code-btn'));

    await waitFor(() => {
      expect(onApplied).toHaveBeenCalledTimes(1);
    });

    // One-click bidirectional sync button appears after pairing succeeds
    const biSyncBtn = await screen.findByText('立即执行双向云同步');
    fireEvent.click(biSyncBtn);
    expect(onRunSync).toHaveBeenCalledWith('bidirectional');
  });

  it('mounts DevicePairingSection prominently in SyncTab and SyncSettingsSection and exposes quick entry in OverviewTab', () => {
    const syncTabSource = readFileSync(
      resolve(process.cwd(), 'src/features/settings/components/data-governance/SyncTab.tsx'),
      'utf-8',
    );
    const overviewTabSource = readFileSync(
      resolve(process.cwd(), 'src/features/settings/components/data-governance/OverviewTab.tsx'),
      'utf-8',
    );
    const syncSettingsSource = readFileSync(
      resolve(process.cwd(), 'src/features/settings/components/SyncSettingsSection.tsx'),
      'utf-8',
    );

    expect(syncTabSource).toContain('<DevicePairingSection');
    expect(syncSettingsSource).toContain('<DevicePairingSection');
    expect(overviewTabSource).toContain('overview-qr-sync-card');
  });
});
