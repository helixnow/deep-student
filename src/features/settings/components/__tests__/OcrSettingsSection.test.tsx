import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const invokeMock = vi.fn();
const saveSettingMock = vi.fn();
const showNotificationMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@/utils/settingsApi', () => ({
  saveSetting: (...args: unknown[]) => saveSettingMock(...args),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => showNotificationMock(...args),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown> | string) => {
      if (typeof opts === 'object' && opts !== null && 'count' in opts) {
        return `${key}:${String(opts.count)}`;
      }
      return key;
    },
  }),
}));

vi.mock('@/components/ui/app-menu', () => ({
  AppSelect: ({
    value,
    onValueChange,
    options,
    disabled,
  }: {
    value: string;
    onValueChange: (v: string) => void;
    options: Array<{ value: string; label: string }>;
    disabled?: boolean;
  }) => (
    <select
      aria-label="pdf-preview-max-pages"
      value={value}
      disabled={disabled}
      onChange={(e) => onValueChange(e.target.value)}
    >
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  ),
}));

import { OcrSettingsSection } from '../OcrSettingsSection';

describe('OcrSettingsSection PDF preview max pages setting', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    saveSettingMock.mockReset();
    showNotificationMock.mockReset();
    saveSettingMock.mockResolvedValue(undefined);
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_setting') return null;
      if (cmd === 'vfs_get_indexing_config' && args?.key === 'indexing.pdf_preview_max_pages') {
        return '50';
      }
      if (cmd === 'vfs_set_indexing_config') return null;
      return null;
    });
  });

  it('loads indexing.pdf_preview_max_pages, updates via vfs_set_indexing_config, and toggles large-PDF hint', async () => {
    const user = userEvent.setup();
    render(<OcrSettingsSection />);

    const select = await screen.findByLabelText('pdf-preview-max-pages') as HTMLSelectElement;
    expect(select.value).toBe('50');
    expect(screen.queryByText('settings:ocr.pdf.preview_max_pages_large_hint')).toBeNull();

    await user.selectOptions(select, '0');
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('vfs_set_indexing_config', {
        key: 'indexing.pdf_preview_max_pages',
        value: '0',
      });
    });
    expect(select.value).toBe('0');
    expect(screen.getByText('settings:ocr.pdf.preview_max_pages_large_hint')).toBeTruthy();
  });

  it('rolls back selection and reports real error when vfs_set_indexing_config fails', async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_setting') return null;
      if (cmd === 'vfs_get_indexing_config' && args?.key === 'indexing.pdf_preview_max_pages') {
        return '100';
      }
      if (cmd === 'vfs_set_indexing_config') {
        throw new Error('config rejected');
      }
      return null;
    });

    render(<OcrSettingsSection />);
    const select = await screen.findByLabelText('pdf-preview-max-pages') as HTMLSelectElement;
    expect(select.value).toBe('100');

    await user.selectOptions(select, '0');
    await waitFor(() => {
      expect(showNotificationMock).toHaveBeenCalledWith('error', 'config rejected');
    });
    expect(select.value).toBe('100');
  });
});
