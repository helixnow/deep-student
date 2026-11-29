import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { probeGatewayProtocolsMock, resolveApiKeyMock } = vi.hoisted(() => ({
  probeGatewayProtocolsMock: vi.fn(),
  resolveApiKeyMock: vi.fn(),
}));

vi.mock('@/components/onboarding/byok/endpointProber', () => ({
  probeGatewayProtocols: probeGatewayProtocolsMock,
}));

vi.mock('../vendorModelService', () => ({
  resolveApiKey: resolveApiKeyMock,
}));

import { VendorConfigModal } from '../VendorConfigModal';

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: () => undefined,
  },
  useTranslation: () => ({
    t: (key: string, options?: any) => {
      const labels: Record<string, string> = {
        'settings:vendor_modal.title_new': '添加供应商',
        'settings:vendor_modal.subtitle': '配置供应商的 API 凭据和基础参数',
        'settings:vendor_modal.name_label': '供应商名称',
        'settings:vendor_modal.name_placeholder': '请输入供应商名称',
        'settings:vendor_modal.provider_label': '供应商类型',
        'settings:vendor_modal.protocol_label': 'API 协议',
        'settings:vendor_modal.providers.custom': '自定义',
        'settings:vendor_modal.providers.deepseek': 'DeepSeek',
        'settings:vendor_modal.providers.qwen': '通义千问',
        'settings:vendor_modal.providers.zhipu': '智谱',
        'settings:vendor_modal.providers.moonshot': 'Moonshot',
        'settings:vendor_modal.providers.openrouter': 'OpenRouter',
        'settings:vendor_modal.protocols.openai_chat_completions': 'OpenAI Chat Completions',
        'settings:vendor_modal.protocols.openai_responses': 'OpenAI Responses',
        'settings:vendor_modal.protocols.anthropic_messages': 'Anthropic Messages',
        'settings:vendor_modal.protocols.google_generate_content': 'Google GenerateContent',
        'settings:vendor_modal.base_url_label': '接口地址',
        'common:actions.cancel': '取消',
        'common:actions.save': '保存',
      };
      return labels[key] ?? options?.defaultValue ?? key;
    },
  }),
}));

vi.mock('@/components/ui/shad/Select', async () => {
  const React = await import('react');

  type SelectContextValue = {
    value?: string;
    onValueChange?: (value: string) => void;
    options: Array<{ value: string; label: string }>;
  };

  const SelectContext = React.createContext<SelectContextValue | null>(null);

  const collectOptions = (children: React.ReactNode): Array<{ value: string; label: string }> => {
    const options: Array<{ value: string; label: string }> = [];
    React.Children.forEach(children, child => {
      if (!React.isValidElement(child)) {
        return;
      }
      if ((child.type as any).__mockSelectItem) {
        options.push({
          value: child.props.value,
          label: typeof child.props.children === 'string' ? child.props.children : String(child.props.children),
        });
        return;
      }
      if (child.props?.children) {
        options.push(...collectOptions(child.props.children));
      }
    });
    return options;
  };

  const Select = ({ value, onValueChange, children }: any) => {
    const options = collectOptions(children);
    return (
      <SelectContext.Provider value={{ value, onValueChange, options }}>
        <div>{children}</div>
      </SelectContext.Provider>
    );
  };

  const SelectTrigger = ({ children, ...props }: any) => {
    const ctx = React.useContext(SelectContext);
    return (
      <select
        aria-label={props['aria-label']}
        className={props.className}
        value={ctx?.value ?? ''}
        onChange={e => ctx?.onValueChange?.(e.target.value)}
      >
        {ctx?.options.map(option => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    );
  };

  const SelectValue = () => null;
  const SelectContent = ({ children }: any) => <>{children}</>;
  const SelectItem = ({ children }: any) => <>{children}</>;
  (SelectItem as any).__mockSelectItem = true;

  return {
    Select,
    SelectTrigger,
    SelectValue,
    SelectContent,
    SelectItem,
  };
});

describe('VendorConfigModal add vendor flow', () => {
  beforeEach(() => {
    probeGatewayProtocolsMock.mockReset();
    resolveApiKeyMock.mockReset();
    resolveApiKeyMock.mockResolvedValue(null);
  });

  it('uses a single protocol selector for OpenAI-compatible providers and persists responses compatibility from that choice', async () => {
    const user = userEvent.setup();
    const handleSave = vi.fn();

    render(
      <VendorConfigModal
        open
        vendor={null}
        onClose={vi.fn()}
        onSave={handleSave}
      />,
    );

    expect(await screen.findByRole('heading', { name: '添加供应商' })).toBeInTheDocument();

    const nameInput = screen.getByLabelText('供应商名称');
    const [, protocolSelect] = screen.getAllByRole('combobox');
    const baseUrlInput = screen.getByLabelText('接口地址');

    await user.type(nameInput, 'Responses 代理');
    await user.type(baseUrlInput, 'https://proxy.example.com/v1');
    expect(screen.queryByLabelText('Supports OpenAI Responses')).not.toBeInTheDocument();
    expect(protocolSelect).toHaveValue('openai_chat_completions');
    await user.selectOptions(protocolSelect, 'openai_responses');
    expect(protocolSelect).toHaveValue('openai_responses');
    await user.click(screen.getByRole('button', { name: '保存' }));

    expect(handleSave).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Responses 代理',
      apiProtocol: 'openai_responses',
      supportsOpenAIResponses: true,
      baseUrl: 'https://proxy.example.com/v1',
      apiKey: '',
    }));
  }, 15000);

  it('offers the responses protocol for official DeepSeek and defaults to it since V4-Flash GA', async () => {
    const user = userEvent.setup();
    const handleSave = vi.fn();

    render(
      <VendorConfigModal
        open
        vendor={null}
        onClose={vi.fn()}
        onSave={handleSave}
      />,
    );

    const nameInput = screen.getByLabelText('供应商名称');
    const [providerSelect, protocolSelect] = screen.getAllByRole('combobox');
    const baseUrlInput = screen.getByLabelText('接口地址');

    await user.type(nameInput, 'DeepSeek 官方');
    await user.type(baseUrlInput, 'https://api.deepseek.com/v1');
    await user.selectOptions(providerSelect, 'deepseek');

    // 2026-07-31 V4-Flash 正式版公测：官方 Responses API 已开放，协议下拉提供
    // openai_responses 且默认选中（模型级门控在 ShadApiEditModal 按模型收敛）。
    expect(screen.getByRole('option', { name: 'OpenAI Responses' })).toBeInTheDocument();
    expect(protocolSelect).toHaveValue('openai_responses');

    await user.click(screen.getByRole('button', { name: '保存' }));

    expect(handleSave).toHaveBeenCalledWith(expect.objectContaining({
      providerType: 'deepseek',
      apiProtocol: 'openai_responses',
      supportsOpenAIResponses: true,
      baseUrl: 'https://api.deepseek.com/v1',
    }));
  }, 15000);

  it('persists chat completions as not declaring responses support', async () => {
    const user = userEvent.setup();
    const handleSave = vi.fn();

    render(
      <VendorConfigModal
        open
        vendor={null}
        onClose={vi.fn()}
        onSave={handleSave}
      />,
    );

    const nameInput = screen.getByLabelText('供应商名称');
    const [, protocolSelect] = screen.getAllByRole('combobox');
    const baseUrlInput = screen.getByLabelText('接口地址');

    await user.type(nameInput, 'Chat Vendor');
    await user.type(baseUrlInput, 'https://proxy.example.com/v1');
    await user.selectOptions(protocolSelect, 'openai_chat_completions');
    await user.click(screen.getByRole('button', { name: '保存' }));

    expect(handleSave).toHaveBeenCalledWith(expect.objectContaining({
      apiProtocol: 'openai_chat_completions',
      supportsOpenAIResponses: false,
    }));
  }, 15000);

  it('preserves chat completions default and Responses capability when editing unlocked CC-default vendors', async () => {
    const user = userEvent.setup();
    const handleSave = vi.fn();

    render(
      <VendorConfigModal
        open
        vendor={{
          id: 'builtin-zhipu',
          name: '智谱',
          providerType: 'zhipu',
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          apiKey: '',
          supportsOpenAIResponses: true,
        }}
        onClose={vi.fn()}
        onSave={handleSave}
      />,
    );

    const [, protocolSelect] = screen.getAllByRole('combobox');
    expect(protocolSelect).toHaveValue('openai_chat_completions');
    expect(screen.getByRole('option', { name: 'OpenAI Chat Completions' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'OpenAI Responses' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Anthropic Messages' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '保存' }));

    expect(handleSave).toHaveBeenCalledWith(expect.objectContaining({
      providerType: 'zhipu',
      apiProtocol: 'openai_chat_completions',
      supportsOpenAIResponses: true,
    }));
  }, 15000);

  it('exposes all four protocols for custom gateways', async () => {
    render(
      <VendorConfigModal
        open
        vendor={null}
        onClose={vi.fn()}
        onSave={vi.fn()}
      />,
    );

    expect(await screen.findByRole('option', { name: 'OpenAI Chat Completions' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'OpenAI Responses' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Anthropic Messages' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Google GenerateContent' })).toBeInTheDocument();
  }, 15000);

  it('persists tri-state enablePromptCacheKey and hides it for non-OpenAI protocols', async () => {
    const user = userEvent.setup();
    const handleSave = vi.fn();

    render(
      <VendorConfigModal
        open
        vendor={null}
        onClose={vi.fn()}
        onSave={handleSave}
      />,
    );

    const nameInput = screen.getByLabelText('供应商名称');
    const baseUrlInput = screen.getByLabelText('接口地址');
    const [, protocolSelect, cacheSelect] = screen.getAllByRole('combobox');

    expect(cacheSelect).toHaveValue('auto');
    await user.type(nameInput, 'Cache Relay');
    await user.type(baseUrlInput, 'https://relay.example.com/v1');
    await user.selectOptions(cacheSelect, 'off');
    expect(cacheSelect).toHaveValue('off');

    // Switching to Anthropic Messages hides the cache routing control
    await user.selectOptions(protocolSelect, 'anthropic_messages');
    expect(screen.getAllByRole('combobox')).toHaveLength(2);

    // Switching back to OpenAI Chat restores it and keeps the selected 'off' value
    await user.selectOptions(protocolSelect, 'openai_chat_completions');
    const [, , restoredCacheSelect] = screen.getAllByRole('combobox');
    expect(restoredCacheSelect).toHaveValue('off');

    await user.selectOptions(restoredCacheSelect, 'on');
    await user.click(screen.getByRole('button', { name: '保存' }));

    expect(handleSave).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Cache Relay',
      enablePromptCacheKey: true,
    }));
  }, 15000);

  it('auto-fills official default Base URLs on provider switch and probes custom gateway protocols', async () => {
    const user = userEvent.setup();
    const handleSave = vi.fn();
    probeGatewayProtocolsMock.mockResolvedValue({
      baseUrl: 'https://relay.example.com/v1',
      supportedProtocols: ['openai_chat_completions', 'openai_responses'],
      recommendedProtocol: 'openai_chat_completions',
      protocols: {
        openai_chat_completions: {
          protocol: 'openai_chat_completions',
          url: 'https://relay.example.com/v1/chat/completions',
          supported: true,
          httpStatus: 400,
          reason: 'supported',
        },
        openai_responses: {
          protocol: 'openai_responses',
          url: 'https://relay.example.com/v1/responses',
          supported: true,
          httpStatus: 422,
          reason: 'supported',
        },
        anthropic_messages: {
          protocol: 'anthropic_messages',
          url: 'https://relay.example.com/v1/messages',
          supported: false,
          httpStatus: 404,
          reason: 'not_supported',
        },
      },
      supportsOpenAIChatCompletions: true,
      supportsOpenAIResponses: true,
      supportsAnthropicMessages: false,
      latencyMs: 12,
    });

    render(
      <VendorConfigModal
        open
        vendor={null}
        onClose={vi.fn()}
        onSave={handleSave}
      />,
    );

    const [providerSelect] = screen.getAllByRole('combobox');
    const baseUrlInput = screen.getByLabelText('接口地址');

    // Switching to minimax auto-fills official URL & hides custom probe button
    await user.selectOptions(providerSelect, 'minimax');
    expect(baseUrlInput).toHaveValue('https://api.minimax.io/anthropic');
    expect(screen.queryByRole('button', { name: 'Detect protocols' })).not.toBeInTheDocument();

    // Switching to doubao replaces default URL because it was still another provider's default
    await user.selectOptions(providerSelect, 'doubao');
    expect(baseUrlInput).toHaveValue('https://ark.cn-beijing.volces.com/api/v3');

    // Switching back to custom and typing a custom relay enables protocol detection
    await user.selectOptions(providerSelect, 'custom');
    await user.clear(baseUrlInput);
    await user.type(baseUrlInput, 'https://relay.example.com/v1');
    const detectBtn = screen.getByRole('button', { name: 'Detect protocols' });
    expect(detectBtn).toBeEnabled();
    await user.click(detectBtn);

    expect(probeGatewayProtocolsMock).toHaveBeenCalledWith(
      'https://relay.example.com/v1',
      '',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(await screen.findByTestId('gateway-protocol-probe-status')).toBeInTheDocument();

    // Clicking the supported OpenAI Responses chip switches protocol directly
    await user.click(screen.getByRole('button', { name: 'OpenAI Responses' }));
    await user.type(screen.getByLabelText('供应商名称'), 'Probed Relay');
    await user.click(screen.getByRole('button', { name: '保存' }));

    expect(handleSave).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Probed Relay',
      apiProtocol: 'openai_responses',
      supportsOpenAIResponses: true,
    }));
  }, 15000);

  it('enforces same-origin secret boundary and clear-key guard before probing stored vendor API keys', async () => {
    const user = userEvent.setup();
    resolveApiKeyMock.mockResolvedValue('sk-stored-secret');
    probeGatewayProtocolsMock.mockResolvedValue({
      baseUrl: 'https://other-host.example.com/v1',
      supportedProtocols: ['openai_chat_completions'],
      recommendedProtocol: 'openai_chat_completions',
      protocols: {
        openai_chat_completions: {
          protocol: 'openai_chat_completions',
          url: 'https://other-host.example.com/v1/chat/completions',
          supported: true,
          httpStatus: 400,
          reason: 'supported',
        },
        openai_responses: {
          protocol: 'openai_responses',
          url: 'https://other-host.example.com/v1/responses',
          supported: false,
          httpStatus: 404,
          reason: 'not_supported',
        },
        anthropic_messages: {
          protocol: 'anthropic_messages',
          url: 'https://other-host.example.com/v1/messages',
          supported: false,
          httpStatus: 404,
          reason: 'not_supported',
        },
      },
      supportsOpenAIChatCompletions: true,
      supportsOpenAIResponses: false,
      supportsAnthropicMessages: false,
      latencyMs: 8,
    });

    render(
      <VendorConfigModal
        open
        vendor={{
          id: 'vendor-saved-relay',
          name: 'Saved Relay',
          providerType: 'custom',
          apiProtocol: 'openai_chat_completions',
          baseUrl: 'https://saved-host.example.com/v1',
          apiKey: '***',
        }}
        onClose={vi.fn()}
        onSave={vi.fn()}
      />,
    );

    // Same origin: resolves stored key
    await user.click(screen.getByRole('button', { name: 'Detect protocols' }));
    expect(resolveApiKeyMock).toHaveBeenCalledTimes(1);
    expect(probeGatewayProtocolsMock).toHaveBeenLastCalledWith(
      'https://saved-host.example.com/v1',
      'sk-stored-secret',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // Changing to a different origin must NOT resolve or leak stored secret
    resolveApiKeyMock.mockClear();
    const baseUrlInput = screen.getByLabelText('接口地址');
    await user.clear(baseUrlInput);
    await user.type(baseUrlInput, 'https://other-host.example.com/v1');
    await user.click(screen.getByRole('button', { name: 'Detect protocols' }));
    expect(resolveApiKeyMock).not.toHaveBeenCalled();
    expect(probeGatewayProtocolsMock).toHaveBeenLastCalledWith(
      'https://other-host.example.com/v1',
      '',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  }, 15000);

  it('preserves existing protocol and shows localized hint when probe is inconclusive (auth_required)', async () => {
    const user = userEvent.setup();
    const handleSave = vi.fn();
    probeGatewayProtocolsMock.mockResolvedValue({
      baseUrl: 'https://relay.example.com/v1',
      supportedProtocols: [],
      recommendedProtocol: 'openai_chat_completions',
      protocols: {
        openai_chat_completions: {
          protocol: 'openai_chat_completions',
          url: 'https://relay.example.com/v1/chat/completions',
          supported: false,
          httpStatus: 401,
          reason: 'auth_required',
        },
        openai_responses: {
          protocol: 'openai_responses',
          url: 'https://relay.example.com/v1/responses',
          supported: false,
          httpStatus: 401,
          reason: 'auth_required',
        },
        anthropic_messages: {
          protocol: 'anthropic_messages',
          url: 'https://relay.example.com/v1/messages',
          supported: false,
          httpStatus: 401,
          reason: 'auth_required',
        },
      },
      supportsOpenAIChatCompletions: false,
      supportsOpenAIResponses: false,
      supportsAnthropicMessages: false,
      latencyMs: 10,
    });

    render(
      <VendorConfigModal
        open
        vendor={{
          id: 'vendor-responses',
          name: 'Auth Relay',
          providerType: 'custom',
          apiProtocol: 'openai_responses',
          supportsOpenAIResponses: true,
          baseUrl: 'https://relay.example.com/v1',
          apiKey: '',
        }}
        onClose={vi.fn()}
        onSave={handleSave}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Detect protocols' }));
    expect(await screen.findByTestId('gateway-protocol-probe-empty-hint')).toHaveTextContent(
      /Authentication required/i,
    );

    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(handleSave).toHaveBeenCalledWith(expect.objectContaining({
      apiProtocol: 'openai_responses',
      supportsOpenAIResponses: true,
    }));
  }, 15000);

  it('hides Detect protocols on single-protocol providers even with custom base URLs', async () => {
    const user = userEvent.setup();
    const handleSave = vi.fn();

    render(
      <VendorConfigModal
        open
        vendor={{
          id: 'vendor-sf',
          name: 'SiliconFlow Proxy',
          providerType: 'siliconflow',
          baseUrl: 'https://relay.example.com/v1',
          supportsOpenAIResponses: true,
          apiKey: '',
        }}
        onClose={vi.fn()}
        onSave={handleSave}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Detect protocols' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(handleSave).toHaveBeenCalledWith(expect.objectContaining({
      providerType: 'siliconflow',
      apiProtocol: 'openai_chat_completions',
      supportsOpenAIResponses: false,
    }));
  }, 15000);

  it('passes vendorId to probeGatewayProtocols for masked custom vendors only on same origin', async () => {
    const user = userEvent.setup();
    resolveApiKeyMock.mockResolvedValue(null);
    probeGatewayProtocolsMock.mockResolvedValue({
      baseUrl: 'https://saved-host.example.com/v1',
      supportedProtocols: ['openai_chat_completions'],
      recommendedProtocol: 'openai_chat_completions',
      protocols: {
        openai_chat_completions: {
          protocol: 'openai_chat_completions',
          url: 'https://saved-host.example.com/v1/chat/completions',
          supported: true,
          httpStatus: 400,
          reason: 'supported',
        },
        openai_responses: {
          protocol: 'openai_responses',
          url: 'https://saved-host.example.com/v1/responses',
          supported: false,
          httpStatus: 404,
          reason: 'not_supported',
        },
        anthropic_messages: {
          protocol: 'anthropic_messages',
          url: 'https://saved-host.example.com/v1/messages',
          supported: false,
          httpStatus: 404,
          reason: 'not_supported',
        },
      },
      supportsOpenAIChatCompletions: true,
      supportsOpenAIResponses: false,
      supportsAnthropicMessages: false,
      latencyMs: 6,
    });

    render(
      <VendorConfigModal
        open
        vendor={{
          id: 'vendor-masked-relay',
          name: 'Masked Relay',
          providerType: 'custom',
          apiProtocol: 'openai_chat_completions',
          baseUrl: 'https://saved-host.example.com/v1',
          apiKey: '***',
        }}
        onClose={vi.fn()}
        onSave={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Detect protocols' }));
    expect(probeGatewayProtocolsMock).toHaveBeenLastCalledWith(
      'https://saved-host.example.com/v1',
      '',
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        vendorId: 'vendor-masked-relay',
      }),
    );

    const baseUrlInput = screen.getByLabelText('接口地址');
    await user.clear(baseUrlInput);
    await user.type(baseUrlInput, 'https://other-host.example.com/v1');
    await user.click(screen.getByRole('button', { name: 'Detect protocols' }));
    const lastCall = probeGatewayProtocolsMock.mock.calls.at(-1);
    expect(lastCall?.[0]).toBe('https://other-host.example.com/v1');
    expect(lastCall?.[1]).toBe('');
    expect(lastCall?.[2]?.vendorId).toBeUndefined();
  }, 15000);
});
