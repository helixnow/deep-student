import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
import { fetch as fetchModels } from '@tauri-apps/plugin-http';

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
    invokeMock.mockReset();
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

  describe.each(['custom', 'siliconflow'] as const)('%s key writes', providerType => {
    function editor(onSave: () => Promise<void>, onClear: () => Promise<void>) {
      const vendor = { id: 'vendor', name: 'Vendor', providerType, baseUrl: 'https://example.test/v1', apiKey: '***' };
      const props = { vendor, onSave, onClear, showMessage: vi.fn() };
      render(providerType === 'custom'
        ? <VendorApiKeySection {...props} />
        : <SiliconFlowSection {...props} variant="inline" onCreateConfig={vi.fn()} />);
      const input = screen.getByPlaceholderText(/API Key 已配置/);
      input.focus();
      fireEvent.change(input, { target: { value: 'draft' } });
      return input;
    }

    test('serializes shortcuts and keeps focus and the submitted draft for retry after a failed save', async () => {
      let reject!: () => void;
      const onSave = vi.fn().mockImplementationOnce(() => new Promise<void>((_, fail) => {
        reject = () => fail(new Error('write failed'));
      })).mockResolvedValue(undefined);
      const input = editor(onSave, vi.fn());
      fireEvent.keyDown(input, { key: 's', ctrlKey: true });
      fireEvent.keyDown(input, { key: 's', metaKey: true });
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(input).toHaveAttribute('readonly');
      fireEvent.paste(input, { clipboardData: { getData: () => '  other  ' } });
      expect(input).toHaveValue('draft');
      expect(screen.getByRole('button', { name: '清除' })).toBeDisabled();

      await act(async () => reject());
      expect(input).toHaveFocus();
      expect(input).not.toHaveAttribute('readonly');
      expect(input).toHaveValue('draft');
      await act(async () => { fireEvent.keyDown(input, { key: 's', metaKey: true }); });
      expect(onSave).toHaveBeenCalledTimes(2);
      expect(onSave).toHaveBeenLastCalledWith('draft');
      expect(input).toHaveValue('');
    });

    test('blocks saves and repeated clears until the confirmed clear settles', async () => {
      let finish!: () => void;
      const onSave = vi.fn();
      const onClear = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
      const input = editor(onSave, onClear);
      fireEvent.click(screen.getByRole('button', { name: '清除' }));
      fireEvent.click(screen.getByRole('button', { name: '确认清除' }));
      fireEvent.keyDown(input, { key: 's', ctrlKey: true });
      expect(onSave).not.toHaveBeenCalled();
      expect(onClear).toHaveBeenCalledTimes(1);
      expect(input).toHaveAttribute('readonly');
      expect(screen.getByRole('button', { name: /清除/ })).toBeDisabled();
      expect(screen.getByRole('button', { name: '保存 API 密钥' })).toBeDisabled();

      await act(async () => finish());
      expect(input).not.toHaveAttribute('readonly');
      expect(input).toHaveValue('');
    });
  });

  test.each(['save', 'clear', 'assign', 'fetch'])('excludes concurrent credential writes during %s and unlocks on failure', async action => {
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {};
    const pending = Promise.withResolvers<never>();
    const onSave = vi.fn(() => pending.promise);
    const onClear = vi.fn(() => pending.promise);
    const onBatchCreateConfigs = vi.fn(() => pending.promise);
    render(
      <SiliconFlowSection
        variant="full"
        vendor={{ id: 'provider', name: 'Vendor', providerType: 'siliconflow', baseUrl: 'https://example.test', apiKey: '' }}
        onSave={onSave}
        onClear={onClear}
        onBatchCreateConfigs={onBatchCreateConfigs}
        onCreateConfig={vi.fn()}
      />
    );

    const input = screen.getByPlaceholderText('输入您的 SiliconFlow API 密钥');
    fireEvent.change(input, { target: { value: 'draft' } });
    const button = (name: string | RegExp) => screen.getByRole('button', { name });
    const assign = button('一键分配');
    const fetch = button(/获取模型列表/);
    const save = button('保存 API 密钥');
    if (action === 'clear') {
      fireEvent.click(button('清除'));
      fireEvent.click(button('确认清除'));
    } else {
      fireEvent.click(action === 'assign' ? assign : action === 'fetch' ? fetch : save);
    }
    fireEvent.keyDown(input, { key: 's', ctrlKey: true });
    fireEvent.click(assign);
    fireEvent.click(fetch);
    expect(onSave).toHaveBeenCalledTimes(action === 'fetch' || action === 'save' ? 1 : 0);
    expect(onClear).toHaveBeenCalledTimes(action === 'clear' ? 1 : 0);
    expect(onBatchCreateConfigs).toHaveBeenCalledTimes(action === 'assign' ? 1 : 0);
    expect(input).toHaveAttribute('readonly');
    for (const control of [save, assign, fetch, button(/清除/)]) expect(control).toBeDisabled();

    await act(async () => pending.reject(new Error('write failed')));
    expect(input).toHaveValue('draft');
    expect(input).not.toHaveAttribute('readonly');
    for (const control of [save, assign, fetch]) expect(control).toBeEnabled();
  });

  test('does not submit a draft on automatic fetch and locks it during single-model creation', async () => {
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {};
    invokeMock.mockImplementation(async cmd => cmd === 'fetch_vendor_models' ? [{ id: 'fixture-model' }] : undefined);
    const pending = Promise.withResolvers<string>();
    const onCreateConfig = vi.fn(() => pending.promise);
    const onSave = vi.fn();
    const vendor = { id: 'provider', name: 'Vendor', providerType: 'siliconflow', baseUrl: 'https://example.test', apiKey: '***' };
    render(<SiliconFlowSection variant="full" vendor={vendor} onSave={onSave} onCreateConfig={onCreateConfig} />);
    const input = screen.getByPlaceholderText(/API Key 已配置/);
    fireEvent.change(input, { target: { value: 'draft' } });
    fireEvent.click(screen.getByRole('button', { name: /请选择模型|从列表中选择一个模型/ }));
    fireEvent.click(await screen.findByRole('button', { name: /fixture-model/ }));
    expect(onSave).not.toHaveBeenCalled();
    expect(input).toHaveValue('draft');

    expect(screen.getByText(/API地址/)).toHaveTextContent(vendor.baseUrl);
    const create = screen.getByRole('button', { name: /创建API配置|创建接口配置/ });
    fireEvent.click(create);
    fireEvent.keyDown(input, { key: 's', metaKey: true });
    expect(input).toHaveAttribute('readonly');
    await waitFor(() => expect(onCreateConfig).toHaveBeenCalledTimes(1));
    for (const control of [create, screen.getByRole('button', { name: '一键分配' }), screen.getByRole('button', { name: '清除' })]) {
      expect(control).toBeDisabled();
    }
    await act(async () => pending.resolve('created'));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(onCreateConfig).toHaveBeenCalledWith(expect.objectContaining({
      vendorId: vendor.id, baseUrl: vendor.baseUrl, apiKey: '', model: 'fixture-model',
    }));

    expect(input).not.toHaveAttribute('readonly');
    expect(input).toHaveValue('');
    expect(screen.getByRole('button', { name: '保存 API 密钥' })).toBeDisabled();
  });

  test('assigns every preset to the selected account and retires the saved credential draft', async () => {
    invokeMock.mockImplementation(async cmd => cmd === 'get_available_ocr_models' ? [] : undefined);
    const vendor = { id: 'provider', name: 'Vendor', providerType: 'siliconflow', baseUrl: 'https://example.test', apiKey: '' };
    const onBatchCreateConfigs = vi.fn().mockResolvedValue({ success: true, idMap: {} });
    render(<SiliconFlowSection variant="inline" vendor={vendor} onBatchCreateConfigs={onBatchCreateConfigs} onCreateConfig={vi.fn()} />);
    const input = screen.getByPlaceholderText('输入您的 SiliconFlow API 密钥');
    fireEvent.change(input, { target: { value: 'draft' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '一键分配' })); });
    const configs = onBatchCreateConfigs.mock.calls[0][0];
    expect(configs.length).toBeGreaterThan(1);
    for (const config of configs) {
      expect(config).toMatchObject({ vendorId: vendor.id, baseUrl: vendor.baseUrl, apiKey: 'draft' });
    }
    expect(input).toHaveValue('');
    expect(input).not.toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: '保存 API 密钥' })).toBeDisabled();
  });

  test.each(['custom', 'siliconflow'])('locks writes across %s remounts without blocking a different account or dropping new drafts', async providerType => {
    const pending = Promise.withResolvers<void>();
    const onSave = vi.fn(() => pending.promise);
    const editor = (id: string) => {
      const vendor = { id, name: id, providerType, baseUrl: 'https://example.test', apiKey: '***' };
      const props = { vendor, onSave, onClear: vi.fn() };
      return providerType === 'custom'
        ? <VendorApiKeySection key={id} {...props} />
        : <SiliconFlowSection key={id} {...props} variant="inline" onCreateConfig={vi.fn()} />;
    };
    const { rerender } = render(editor('first'));
    const draft = (value: string) => {
      const input = screen.getByPlaceholderText(/API Key 已配置/);
      expect(input).not.toHaveAttribute('readonly');
      fireEvent.change(input, { target: { value } });
      return input;
    };
    const save = () => screen.getByRole('button', { name: '保存 API 密钥' });
    fireEvent.keyDown(draft('submitted'), { key: 's', ctrlKey: true });
    rerender(editor('second'));
    draft('other');
    expect(save()).toBeEnabled();
    rerender(editor('first'));
    const input = draft('new draft');
    const blocked = save().hasAttribute('disabled');
    fireEvent.keyDown(input, { key: 's', metaKey: true });
    await act(async () => pending.resolve());
    expect(blocked).toBe(true);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue('new draft');
    expect(save()).toBeEnabled();
    expect(screen.getByText('有未保存的更改')).toBeVisible();
  });

  test.each(['clear-other', 'save-other', 'clear-same'])('isolates late credential events during %s', async action => {
    const pending = Promise.withResolvers<void>();
    const vendor = { id: 'first', name: 'Vendor', providerType: 'siliconflow', baseUrl: 'https://example.test', apiKey: '***' };
    const { rerender } = render(
      <SiliconFlowSection key="initial" variant="inline" vendor={vendor} onCreateConfig={vi.fn()}
        onSave={() => pending.promise} onClear={() => pending.promise} />
    );
    const saving = action === 'save-other';
    if (saving) {
      fireEvent.change(screen.getByPlaceholderText(/API Key 已配置/), { target: { value: 'submitted' } });
      fireEvent.click(screen.getByRole('button', { name: '保存 API 密钥' }));
    } else {
      fireEvent.click(screen.getByRole('button', { name: '清除' }));
      fireEvent.click(screen.getByRole('button', { name: '确认清除' }));
    }
    const next = action === 'clear-same' ? vendor : { ...vendor, id: 'second', apiKey: '' };
    rerender(<SiliconFlowSection key="reopened" variant="inline" vendor={next} onCreateConfig={vi.fn()} />);
    const input = screen.getByPlaceholderText(/API Key 已配置|输入您的 SiliconFlow API 密钥/);
    if (!saving) fireEvent.change(input, { target: { value: 'fresh' } });
    await act(async () => pending.resolve());
    if (saving) {
      expect(screen.queryByPlaceholderText(/API Key 已配置/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '一键分配' })).toBeDisabled();
    } else {
      expect(input).toHaveValue('fresh');
      expect(screen.getByText('有未保存的更改')).toBeVisible();
      expect(screen.getByRole('button', { name: '保存 API 密钥' })).toBeEnabled();
    }
  });

  test('blocks model creation in a sibling editor while a credential clear is pending', async () => {
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {};
    invokeMock.mockImplementation(async cmd => cmd === 'fetch_vendor_models' ? [{ id: 'fixture-model' }] : undefined);
    const pending = Promise.withResolvers<void>();
    const vendor = { id: 'shared', name: 'Vendor', providerType: 'siliconflow', baseUrl: 'https://example.test', apiKey: '***' };
    const onCreateConfig = vi.fn();
    render(<>
      <SiliconFlowSection variant="inline" vendor={vendor} onClear={() => pending.promise} onCreateConfig={onCreateConfig} />
      <SiliconFlowSection variant="models" vendor={vendor} onCreateConfig={onCreateConfig} />
    </>);
    fireEvent.click(screen.getByRole('button', { name: /请选择模型|从列表中选择一个模型/ }));
    fireEvent.click(await screen.findByRole('button', { name: /fixture-model/ }));
    const create = screen.getByRole('button', { name: /创建API配置|创建接口配置/ });
    expect(create).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '清除' }));
    fireEvent.click(screen.getByRole('button', { name: '确认清除' }));
    const blocked = create.hasAttribute('disabled');
    fireEvent.click(create);
    await act(async () => pending.resolve());
    expect(blocked).toBe(true);
    expect(onCreateConfig).not.toHaveBeenCalled();
    expect(create).toBeDisabled();
  });

  test('awaits assignment persistence before reporting success and retries without rewriting the stored key', async () => {
    invokeMock.mockImplementation(async cmd => cmd === 'get_available_ocr_models' ? [] : undefined);
    const pending = Promise.withResolvers<void>();
    const onBatchConfigsCreated = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
    const onBatchCreateConfigs = vi.fn().mockResolvedValue({ success: true, idMap: {} });
    const vendor = { id: 'account', name: 'Vendor', providerType: 'siliconflow', baseUrl: 'https://example.test', apiKey: '' };
    const editor = (apiKey: string) => (
      <SiliconFlowSection variant="inline" vendor={{ ...vendor, apiKey }} onCreateConfig={vi.fn()}
        onBatchCreateConfigs={onBatchCreateConfigs} onBatchConfigsCreated={onBatchConfigsCreated} />
    );
    const { rerender } = render(editor(''));
    fireEvent.change(screen.getByPlaceholderText('输入您的 SiliconFlow API 密钥'), { target: { value: 'submitted' } });
    const assign = screen.getByRole('button', { name: '一键分配' });
    await act(async () => { fireEvent.click(assign); });
    rerender(editor('***'));
    const blocked = screen.getByRole('button', { name: '清除' }).hasAttribute('disabled');
    const earlyNotice = showGlobalNotificationMock.mock.calls.length;
    await act(async () => pending.reject(new Error('assignment write failed')));
    expect(blocked).toBe(true);
    expect(earlyNotice).toBe(0);
    expect(showGlobalNotificationMock).toHaveBeenCalledTimes(1);
    expect(showGlobalNotificationMock).toHaveBeenCalledWith('error', expect.any(String));
    expect(assign).toBeEnabled();
    await act(async () => { fireEvent.click(assign); });
    expect(onBatchConfigsCreated).toHaveBeenCalledTimes(2);
    expect(showGlobalNotificationMock).toHaveBeenLastCalledWith('success', expect.any(String));
    for (const config of onBatchCreateConfigs.mock.calls[1][0]) {
      expect(config.apiKey).toBe('');
    }
  });

  test('uses the chosen account address for model discovery without the host', async () => {
    vi.mocked(fetchModels).mockResolvedValueOnce(Response.json({ data: [] }));
    const vendor = { id: 'account', name: 'Vendor', providerType: 'siliconflow', baseUrl: 'https://example.test/alternate/', apiKey: '' };
    render(<SiliconFlowSection variant="full" vendor={vendor} onCreateConfig={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText('输入您的 SiliconFlow API 密钥'), { target: { value: 'draft' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /获取模型列表/ })); });
    expect(fetchModels).toHaveBeenCalledWith('https://example.test/alternate/models', expect.anything());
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

  describe('account model directory', () => {
    const vendor = { id: 'first', name: 'First', providerType: 'siliconflow', baseUrl: 'https://example.test/v1', apiKey: '***' };
    const nextUrl = 'https://example.test/other';
    const directory = (account = vendor, onCreateConfig = vi.fn()) => (
      <SiliconFlowSection variant="models" vendor={account} onCreateConfig={onCreateConfig} />
    );
    const choose = () => screen.getByRole('button', { name: /请选择模型|从列表中选择一个模型/ });
    const create = () => screen.getByRole('button', { name: /创建API配置|创建接口配置/ });

    beforeEach(() => {
      (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {};
      const settings = new Map<string, string>();
      vi.mocked(TauriAPI.getSetting).mockImplementation(async key => settings.get(key) ?? null);
      vi.mocked(TauriAPI.saveSetting).mockImplementation(async (key, value) => { settings.set(key, value); });
      vi.mocked(TauriAPI.deleteSetting).mockImplementation(async key => { settings.delete(key); });
    });

    test('fetches once when manual discovery also saves the first credential', async () => {
      const onSave = vi.fn().mockResolvedValue(undefined);
      invokeMock.mockResolvedValue([{ id: 'current-model' }]);
      render(<SiliconFlowSection variant="full" vendor={{ ...vendor, apiKey: '' }} onSave={onSave} onCreateConfig={vi.fn()} />);
      fireEvent.change(screen.getByPlaceholderText('输入您的 SiliconFlow API 密钥'), { target: { value: 'new' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /获取模型列表/ })); });
      await screen.findByRole('button', { name: /current-model/ });
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(invokeMock).toHaveBeenCalledTimes(1);
    });

    test('keeps manual discovery alive if the masked catalog arrives before the save callback settles', async () => {
      const saved = Promise.withResolvers<void>();
      const editor = (apiKey: string) => (
        <SiliconFlowSection variant="full" vendor={{ ...vendor, apiKey }} onSave={() => saved.promise} onCreateConfig={vi.fn()} />
      );
      invokeMock.mockResolvedValue([{ id: 'current-model' }]);
      const { rerender } = render(editor(''));
      fireEvent.change(screen.getByPlaceholderText('输入您的 SiliconFlow API 密钥'), { target: { value: 'new' } });
      fireEvent.click(screen.getByRole('button', { name: /获取模型列表/ }));
      rerender(editor('***'));
      await act(async () => saved.resolve());
      await screen.findByRole('button', { name: /current-model/ });
      expect(invokeMock).toHaveBeenCalledTimes(1);
    });

    test('ignores a persisted directory with no owner and creates only models from the selected account', async () => {
      await TauriAPI.saveSetting('siliconflow.cached_models', JSON.stringify([{ id: 'legacy', name: 'Legacy', status: 'available' }]));
      await TauriAPI.saveSetting('siliconflow.cached_models_time', String(Date.now()));
      vi.mocked(TauriAPI.saveSetting).mockClear();
      invokeMock.mockImplementation(async (_, { vendorId }) => [{ id: vendorId + '-model' }]);
      const onCreateConfig = vi.fn();
      const { rerender } = render(directory());
      await screen.findByRole('button', { name: /first-model/ });
      const second = { ...vendor, id: 'second' };
      rerender(directory(second, onCreateConfig));
      fireEvent.click(choose());
      fireEvent.click(await screen.findByRole('button', { name: /second-model/ }));
      expect(screen.queryByText('first-model')).not.toBeInTheDocument();
      await act(async () => { fireEvent.click(create()); });
      expect(onCreateConfig).toHaveBeenCalledWith(expect.objectContaining({ vendorId: second.id, model: 'second-model' }));
      expect(TauriAPI.saveSetting).not.toHaveBeenCalled();
    });

    test('rechecks a model selected under the previous credential before creating a profile', async () => {
      invokeMock.mockResolvedValueOnce([{ id: 'original-model' }]).mockResolvedValueOnce([{ id: 'new-model' }]);
      const onCreate = vi.fn();
      const onSave = vi.fn();
      render(<SiliconFlowSection vendor={vendor} onSave={onSave} onCreateConfig={onCreate} />);
      fireEvent.click(choose());
      fireEvent.click(await screen.findByRole('button', { name: /original-model/ }));
      fireEvent.change(screen.getByPlaceholderText(/API Key 已配置/), { target: { value: 'replacement' } });
      await act(async () => { fireEvent.click(create()); });
      expect(onCreate).not.toHaveBeenCalled();
      expect(onSave).toHaveBeenCalledOnce();
      expect(create()).toBeDisabled();
      await screen.findByRole('button', { name: /new-model/ });
      expect(screen.queryByText('original-model')).not.toBeInTheDocument();
      expect(invokeMock).toHaveBeenCalledTimes(2);
    });

    test('invalidates the selection when the same account changes its address', async () => {
      invokeMock.mockResolvedValueOnce([{ id: 'original-model' }]).mockResolvedValueOnce([{ id: 'new-model' }]);
      const { rerender } = render(directory());
      fireEvent.click(choose());
      fireEvent.click(await screen.findByRole('button', { name: /original-model/ }));
      expect(create()).toBeEnabled();
      rerender(directory({ ...vendor, baseUrl: nextUrl }));
      expect(create()).toBeDisabled();
      await screen.findByRole('button', { name: /new-model/ });
      expect(screen.queryByText('original-model')).not.toBeInTheDocument();
    });

    test.each(['clear', 'address', 'remount'])('discards discovery that finishes after %s', async change => {
      const late = Promise.withResolvers<Array<{ id: string }>>();
      invokeMock.mockReturnValueOnce(late.promise).mockResolvedValue([{ id: 'current-model' }]);
      const { rerender } = render(directory());
      await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('fetch_vendor_models', { vendorId: vendor.id }));
      if (change === 'clear') {
        rerender(directory({ ...vendor, apiKey: '' }));
      } else {
        rerender(directory(change === 'address' ? { ...vendor, baseUrl: nextUrl } : { ...vendor, id: 'second' }));
        await screen.findByRole('button', { name: /current-model/ });
      }
      await act(async () => late.resolve([{ id: 'stale-model' }]));
      if (change === 'remount') {
        rerender(<></>);
        rerender(directory({ ...vendor, id: 'second' }));
        await screen.findByRole('button', { name: /current-model/ });
      }
      expect(screen.queryByText('stale-model')).not.toBeInTheDocument();
      expect(TauriAPI.saveSetting).not.toHaveBeenCalled();
      expect(create()).toBeDisabled();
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
