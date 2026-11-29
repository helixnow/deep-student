import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const { invokeMock, showGlobalNotificationMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  showGlobalNotificationMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: vi.fn(),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: showGlobalNotificationMock,
}));

vi.mock('@/utils/tauriApi', () => ({
  TauriAPI: {
    getSetting: vi.fn(),
    saveSetting: vi.fn(),
    deleteSetting: vi.fn(),
  },
}));

import { SiliconFlowSection } from '../SiliconFlowSection';
import { VendorApiKeySection } from '../VendorApiKeySection';
import { TauriAPI } from '@/utils/tauriApi';

const installLocalStorageMock = () => {
  let store: Record<string, string> = {};
  const storage = {
    getItem: vi.fn((key: string) => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store[key] = String(value);
    }),
    removeItem: vi.fn((key: string) => {
      delete store[key];
    }),
    clear: vi.fn(() => {
      store = {};
    }),
  };
  Object.defineProperty(window, 'localStorage', {
    value: storage,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
  });
};

describe('API key clearing confirmation', () => {
  beforeEach(() => {
    installLocalStorageMock();
    vi.clearAllMocks();
    vi.useRealTimers();
    localStorage.clear();
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    (TauriAPI.getSetting as any).mockResolvedValue(null);
    (TauriAPI.saveSetting as any).mockResolvedValue(undefined);
    (TauriAPI.deleteSetting as any).mockResolvedValue(undefined);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_vendor_configs') {
        return [
          {
            id: 'builtin-siliconflow',
            name: 'SiliconFlow',
            providerType: 'siliconflow',
            baseUrl: 'https://api.siliconflow.cn/v1',
            apiKey: '',
            apiKeys: [],
            headers: {},
            isBuiltin: true,
          },
        ];
      }
      return undefined;
    });
  });

  afterEach(() => {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.useRealTimers();
  });

  test('requires a second click before clearing the SiliconFlow key via vendor configs and removes legacy localStorage', async () => {
    localStorage.setItem('siliconflow_api_key', 'legacy-key');

    render(<SiliconFlowSection variant="inline" onCreateConfig={vi.fn()} />);

    const input = await screen.findByPlaceholderText(/API Key 已配置/);
    expect(input).toBeInTheDocument();

    const clearButton = screen.getByRole('button', { name: /^清除$/ });
    fireEvent.click(clearButton);

    expect(screen.getByRole('button', { name: /^确认清除$/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^确认清除$/ }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'save_vendor_configs',
        expect.objectContaining({
          configs: expect.arrayContaining([
            expect.objectContaining({ id: 'builtin-siliconflow', apiKey: '' }),
          ]),
        }),
      );
    });
    expect(TauriAPI.deleteSetting).not.toHaveBeenCalledWith('builtin-siliconflow.api_key');
    expect(TauriAPI.deleteSetting).not.toHaveBeenCalledWith('siliconflow.api_key');
    expect(localStorage.getItem('siliconflow_api_key')).toBeNull();
  });

  test('requires a second click before clearing a generic vendor API key', () => {
    const onClear = vi.fn();

    render(
      <VendorApiKeySection
        vendor={{
          id: 'vendor-1',
          name: 'Vendor',
          providerType: 'openai',
          baseUrl: 'https://example.test/v1',
          apiKey: 'sk-test',
          headers: {},
        }}
        onSave={vi.fn()}
        onClear={onClear}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /清除/ }));

    expect(onClear).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /确认清除/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /确认清除/ }));

    expect(onClear).toHaveBeenCalledTimes(1);
  });

  test('does not show a reveal toggle for a masked generic vendor API key', () => {
    render(
      <VendorApiKeySection
        vendor={{
          id: 'vendor-1',
          name: 'Vendor',
          providerType: 'openai',
          baseUrl: 'https://example.test/v1',
          apiKey: '***',
          headers: {},
        }}
        onSave={vi.fn()}
        onClear={vi.fn()}
      />
    );

    const input = screen.getByPlaceholderText(/API Key 已配置/);
    expect(input).toBeInTheDocument();
    expect(input).not.toHaveClass('pr-12');
    expect(screen.queryByRole('button', { name: /显示 API 密钥/ })).not.toBeInTheDocument();
  });

  test('keeps the generic vendor reveal toggle inside the input shell without absolute overlay', () => {
    render(
      <VendorApiKeySection
        vendor={{
          id: 'vendor-1',
          name: 'Vendor',
          providerType: 'openai',
          baseUrl: 'https://example.test/v1',
          apiKey: 'sk-test',
          headers: {},
        }}
        onSave={vi.fn()}
        onClear={vi.fn()}
      />
    );

    const input = screen.getByPlaceholderText(/API Key 已配置/);
    expect(input).toHaveValue('');
    const revealButton = screen.getByRole('button', { name: /显示 API 密钥/ });

    expect(input).toHaveClass('api-key-field__input');
    expect(input).not.toHaveClass('pr-12');
    expect(revealButton).toHaveAttribute('aria-pressed', 'false');
    expect(revealButton).not.toHaveClass('absolute', 'inset-y-0', 'right-0');
    expect(revealButton).toHaveClass('api-key-field__toggle');
    expect(revealButton.className).not.toContain('rounded-[var(--button-radius)]');
  });

  test('keeps the SiliconFlow reveal toggle inside the input shell without absolute overlay', async () => {
    render(
      <SiliconFlowSection
        variant="inline"
        vendor={{
          id: 'builtin-siliconflow',
          name: 'SiliconFlow',
          providerType: 'siliconflow',
          baseUrl: 'https://api.siliconflow.cn/v1',
          apiKey: 'sf-key',
          headers: {},
          isBuiltin: true,
        }}
        onSave={vi.fn()}
        onClear={vi.fn()}
        onCreateConfig={vi.fn()}
      />,
    );

    const input = await screen.findByPlaceholderText(/API Key 已配置/);
    const revealButton = screen.getByRole('button', { name: /^显示API密钥$/ });

    expect(input).toHaveClass('api-key-field__input');
    expect(input).not.toHaveClass('pr-12');
    expect(revealButton).toHaveAttribute('aria-pressed', 'false');
    expect(revealButton).not.toHaveClass('absolute', 'inset-y-0', 'right-0');
    expect(revealButton).toHaveClass('api-key-field__toggle');
    expect(revealButton.className).not.toContain('rounded-[var(--button-radius)]');
  });

  test('does not save a vendor API key until the user clicks save', async () => {
    vi.useFakeTimers();
    const onSave = vi.fn().mockResolvedValue(undefined);
    const showMessage = vi.fn();

    render(
      <VendorApiKeySection
        vendor={{
          id: 'vendor-1',
          name: 'Vendor',
          providerType: 'openai',
          baseUrl: 'https://example.test/v1',
          apiKey: '',
          headers: {},
        }}
        onSave={onSave}
        onClear={vi.fn()}
        showMessage={showMessage}
      />
    );

    const input = screen.getByPlaceholderText(/输入 API 密钥/);
    fireEvent.paste(input, { clipboardData: { getData: () => '  sk-pasted-value\n' } });

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/已粘贴，保存后才会使用/)).toBeInTheDocument();
    expect(input).toHaveValue('sk-pasted-value');
    await vi.advanceTimersByTimeAsync(900);
    expect(onSave).not.toHaveBeenCalled();
    vi.useRealTimers();

    fireEvent.click(screen.getByRole('button', { name: /save api key|保存 API 密钥/i }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith('sk-pasted-value');
    });
    expect(showMessage).toHaveBeenCalledWith('success', expect.stringMatching(/saved|已保存/i));
  });

  test('does not save a SiliconFlow API key until the user clicks save and emits a single error toast on failure', async () => {
    vi.useFakeTimers();
    const onSave = vi.fn().mockRejectedValueOnce(new Error('save failed')).mockResolvedValueOnce(undefined);
    const showMessage = vi.fn();

    render(
      <SiliconFlowSection
        variant="inline"
        vendor={{
          id: 'builtin-siliconflow',
          name: 'SiliconFlow',
          providerType: 'siliconflow',
          baseUrl: 'https://api.siliconflow.cn/v1',
          apiKey: '',
          headers: {},
          isBuiltin: true,
        }}
        onSave={onSave}
        onClear={vi.fn()}
        onCreateConfig={vi.fn()}
        showMessage={showMessage}
      />,
    );

    const input = screen.getByPlaceholderText('输入您的 SiliconFlow API 密钥');
    fireEvent.paste(input, { clipboardData: { getData: () => '  sk-silicon-pasted\n' } });

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/已粘贴，保存后才会使用/)).toBeInTheDocument();
    expect(input).toHaveValue('sk-silicon-pasted');
    await vi.advanceTimersByTimeAsync(900);
    expect(onSave).not.toHaveBeenCalled();
    vi.useRealTimers();

    // First click fails -> emits exactly ONE error toast (no double notification)
    fireEvent.click(screen.getByRole('button', { name: /save api key|保存 API 密钥/i }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith('sk-silicon-pasted');
    });
    expect(showMessage).toHaveBeenCalledTimes(1);
    expect(showMessage).toHaveBeenCalledWith('error', expect.any(String));
    expect(showGlobalNotificationMock).not.toHaveBeenCalled();
    expect(TauriAPI.saveSetting).not.toHaveBeenCalledWith('builtin-siliconflow.api_key', expect.anything());
    expect(TauriAPI.saveSetting).not.toHaveBeenCalledWith('siliconflow.api_key', expect.anything());

    // Second click succeeds
    showMessage.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /save api key|保存 API 密钥/i }));
    await waitFor(() => {
      expect(showMessage).toHaveBeenCalledWith('success', expect.any(String));
    });
  });

  test('enables SiliconFlow models fetching via fetch_vendor_models when vendor apiKey is masked (***)', async () => {
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'fetch_vendor_models') {
        return [
          { id: 'deepseek-ai/DeepSeek-V3.2', label: 'DeepSeek-V3.2' },
          { id: 'black-forest-labs/flux-image-gen', label: 'Flux Image' },
        ];
      }
      return undefined;
    });

    render(
      <SiliconFlowSection
        variant="models"
        vendor={{
          id: 'builtin-siliconflow',
          name: 'SiliconFlow',
          providerType: 'siliconflow',
          baseUrl: 'https://api.siliconflow.cn/v1',
          apiKey: '***',
          headers: {},
          isBuiltin: true,
        }}
        onCreateConfig={vi.fn()}
      />,
    );

    const fetchBtn = screen.getByRole('button', { name: /获取模型列表/ });
    expect(fetchBtn).toBeEnabled();

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('fetch_vendor_models', {
        vendorId: 'builtin-siliconflow',
      });
    });

    // Filtered out `image` model, leaving only 1 text model
    await waitFor(() => {
      expect(screen.getAllByText('共 1 个模型').length).toBeGreaterThan(0);
    });
    expect(TauriAPI.getSetting).not.toHaveBeenCalledWith('builtin-siliconflow.api_key');
    expect(TauriAPI.getSetting).not.toHaveBeenCalledWith('siliconflow.api_key');
  });
});
