import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApisTab } from '../ApisTab';
import type { ApiConfig, ModelProfile, VendorConfig } from '@/types';

const { breakpointMock, probeGatewayProtocolsMock, resolveApiKeyMock } = vi.hoisted(() => ({
  breakpointMock: { isXl: false },
  probeGatewayProtocolsMock: vi.fn(),
  resolveApiKeyMock: vi.fn(),
}));

vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isXl: breakpointMock.isXl }),
}));

vi.mock('@/components/onboarding/byok/endpointProber', () => ({
  probeGatewayProtocols: probeGatewayProtocolsMock,
}));

vi.mock('../vendorModelService', () => ({
  resolveApiKey: resolveApiKeyMock,
}));

vi.mock('../ShadApiEditModal', async () => {
  const { useState } = await import('react');
  return {
    ShadApiEditModal: ({ api: editorApi }: { api: ApiConfig }) => {
      const [name, setName] = useState(editorApi.name);
      return (
        <input
          aria-label="common:api_config_modal.config_name"
          value={name}
          onChange={event => setName(event.target.value)}
        />
      );
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
    i18n: {
      language: 'zh-CN',
      resolvedLanguage: 'zh-CN',
    },
  }),
  initReactI18next: {
    type: '3rdParty',
    init: () => undefined,
  },
}));

const vendor: VendorConfig = {
  id: 'vendor-openai',
  name: 'OpenAI',
  providerType: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
};

const profile = {
  id: 'profile-gpt-5',
  vendorId: vendor.id,
  label: 'GPT-5',
  model: 'gpt-5',
  enabled: true,
  status: 'enabled',
  isReasoning: true,
  supportsTools: true,
} as ModelProfile;

const api = {
  id: profile.id,
  name: profile.label,
  model: profile.model,
  apiKey: '',
  baseUrl: vendor.baseUrl,
  enabled: true,
  modelAdapter: 'general',
  isReasoning: true,
  supportsTools: true,
} as ApiConfig;

interface RenderSubjectOptions {
  onAddVendorModels?: React.ComponentProps<typeof ApisTab>['onAddVendorModels'];
  inlineEditState?: { profileId: string; api: ApiConfig } | null;
  isAddingNewModel?: boolean;
  isEditingVendor?: boolean;
  vendorOverride?: VendorConfig;
  vendorFormData?: Partial<VendorConfig>;
}

function renderSubject(options: RenderSubjectOptions = {}) {
  const activeVendor = options.vendorOverride ?? vendor;
  const callbacks = {
    handleOpenModelEditor: vi.fn(),
    setInlineEditState: vi.fn(),
    handleAddModelInline: vi.fn(),
    handleCancelAddModel: vi.fn(),
    setVendorFormData: vi.fn(),
  };
  const noop = vi.fn();

  const renderApisTab = (nextOptions: RenderSubjectOptions = options) => {
    const currentVendor = nextOptions.vendorOverride ?? activeVendor;
    return (
      <ApisTab
        vendors={[currentVendor]}
        sortedVendors={[currentVendor]}
        selectedVendor={currentVendor}
        selectedVendorId={currentVendor.id}
        setSelectedVendorId={noop}
        selectedVendorModels={[{ profile, api }]}
        selectedVendorIsSiliconflow={false}
        profileCountByVendor={new Map([[currentVendor.id, 1]])}
        vendorBusy={false}
        vendorSaving={false}
        isEditingVendor={nextOptions.isEditingVendor ?? false}
        vendorFormData={nextOptions.vendorFormData ?? {}}
        setVendorFormData={callbacks.setVendorFormData}
        testingApi={null}
        handleOpenVendorModal={noop}
        handleStartEditVendor={noop}
        handleCancelEditVendor={noop}
        handleSaveEditVendor={noop}
        handleDeleteVendor={noop}
        handleSaveVendorBaseUrl={noop}
        handleSaveVendorApiKey={noop}
        handleClearVendorApiKey={noop}
        handleOpenModelEditor={callbacks.handleOpenModelEditor}
        inlineEditState={nextOptions.inlineEditState ?? null}
        setInlineEditState={callbacks.setInlineEditState}
        handleSaveInlineEdit={vi.fn(async () => undefined)}
        isAddingNewModel={nextOptions.isAddingNewModel ?? false}
        handleAddModelInline={callbacks.handleAddModelInline}
        handleCancelAddModel={callbacks.handleCancelAddModel}
        convertProfileToApiConfig={() => api}
        handleToggleModelProfile={noop}
        handleDeleteModelProfile={noop}
        handleToggleFavorite={noop}
        testApiConnection={vi.fn(async () => undefined)}
        handleSiliconFlowConfig={noop}
        handleBatchCreateConfigs={noop}
        handleBatchConfigsCreated={noop}
        onReorderVendors={noop}
        onAddVendorModels={nextOptions.onAddVendorModels}
      />
    );
  };
  const rendered = render(renderApisTab());

  return {
    ...callbacks,
    rerender: (nextOptions: RenderSubjectOptions = options) => {
      rendered.rerender(renderApisTab(nextOptions));
    },
  };
}

function clickModelEdit() {
  const editButtons = screen.getAllByTitle('common:actions.edit');
  fireEvent.click(editButtons[editButtons.length - 1]);
}

describe('VendorDetailPanel responsive model editor', () => {
  beforeEach(() => {
    breakpointMock.isXl = false;
    probeGatewayProtocolsMock.mockReset();
    resolveApiKeyMock.mockReset();
    resolveApiKeyMock.mockResolvedValue(null);
  });

  it('opens an identified import panel with the missing key hint and can collapse it again', async () => {
    const user = userEvent.setup();
    renderSubject({ onAddVendorModels: vi.fn() });
    const toggle = screen.getByRole('button', { name: 'settings:vendor_panel.fetch_models_button' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const panel = document.getElementById(toggle.getAttribute('aria-controls')!);
    expect(panel).toHaveTextContent('settings:vendor_model_fetcher.need_api_key');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(panel).not.toBeInTheDocument();
  });

  it('puts secondary actions in the first forward tab pass on a cold desktop card', async () => {
    const previousMatchMedia = window.matchMedia;
    window.matchMedia = query => ({
      matches: query.includes('hover: hover'),
      media: query,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
      onchange: null,
    });
    try {
      const user = userEvent.setup();
      renderSubject();
      expect(screen.queryByTitle('settings:api_config.toggle_favorite')).toBeNull();
      const edits = screen.getAllByTitle('common:actions.edit');
      const edit = edits[edits.length - 1];
      act(() => edit.focus());
      for (const title of ['settings:api_config.toggle_favorite', 'settings:api_config.test_button', 'common:actions.delete']) {
        await user.tab();
        expect(document.activeElement).toHaveAttribute('title', title);
      }
      await user.tab();
      expect(document.activeElement).toHaveAttribute('role', 'switch');
      await user.tab({ shift: true });
      expect(document.activeElement).toHaveAttribute('title', 'common:actions.delete');
    } finally {
      window.matchMedia = previousMatchMedia;
    }
  });

  it('opens the dialog editor instead of the squeezed inline editor below xl', () => {
    const callbacks = renderSubject();

    clickModelEdit();

    expect(callbacks.handleOpenModelEditor).toHaveBeenCalledWith(vendor, profile);
    expect(callbacks.setInlineEditState).toHaveBeenCalledWith(null);
  });

  it('opens new models in the dialog editor below xl', () => {
    const callbacks = renderSubject();

    fireEvent.click(screen.getByRole('button', { name: 'settings:vendor_panel.add_model_button' }));

    expect(callbacks.handleOpenModelEditor).toHaveBeenCalledWith(vendor);
    expect(callbacks.setInlineEditState).toHaveBeenCalledWith(null);
    expect(callbacks.handleAddModelInline).not.toHaveBeenCalled();
  });

  it('keeps the inline editor on xl and wider screens', () => {
    breakpointMock.isXl = true;
    const callbacks = renderSubject();

    clickModelEdit();

    expect(callbacks.handleOpenModelEditor).not.toHaveBeenCalled();
    expect(callbacks.setInlineEditState).toHaveBeenCalledWith({
      profileId: profile.id,
      api: expect.objectContaining({ model: profile.model }),
    });
  });

  it('keeps new models in the inline editor on xl and wider screens', () => {
    breakpointMock.isXl = true;
    const callbacks = renderSubject();

    fireEvent.click(screen.getByRole('button', { name: 'settings:vendor_panel.add_model_button' }));

    expect(callbacks.handleAddModelInline).toHaveBeenCalledWith(vendor);
    expect(callbacks.handleOpenModelEditor).not.toHaveBeenCalled();
  });

  it('floats an active inline edit below xl without losing unsaved form state', () => {
    breakpointMock.isXl = true;
    const callbacks = renderSubject({
      inlineEditState: { profileId: profile.id, api },
    });
    const nameInput = screen.getByLabelText('common:api_config_modal.config_name');
    fireEvent.change(nameInput, { target: { value: 'Unsaved GPT name' } });

    breakpointMock.isXl = false;
    callbacks.rerender({ inlineEditState: { profileId: profile.id, api } });

    const editorShell = screen.getByTestId(`responsive-inline-model-editor-${profile.id}`);
    expect(editorShell).toHaveClass('fixed');
    expect(editorShell.parentElement?.parentElement).toBe(document.body);
    expect(screen.getByTestId(`responsive-inline-model-editor-surface-${profile.id}`)).toHaveClass('max-w-[672px]');
    expect(screen.getByLabelText('common:api_config_modal.config_name')).toHaveValue('Unsaved GPT name');
    expect(callbacks.handleOpenModelEditor).not.toHaveBeenCalled();
  });

  it('floats an active inline new-model form below xl without remounting it', () => {
    const newModelApi = { ...api, id: 'new-model', name: 'Unsaved new model', model: '' };
    breakpointMock.isXl = true;
    const callbacks = renderSubject({
      inlineEditState: { profileId: newModelApi.id, api: newModelApi },
      isAddingNewModel: true,
    });
    const nameInput = screen.getByLabelText('common:api_config_modal.config_name');
    fireEvent.change(nameInput, { target: { value: 'Edited new model' } });

    breakpointMock.isXl = false;
    callbacks.rerender({
      inlineEditState: { profileId: newModelApi.id, api: newModelApi },
      isAddingNewModel: true,
    });

    const editorShell = screen.getByTestId('responsive-inline-new-model-editor');
    expect(editorShell).toHaveClass('fixed');
    expect(editorShell.parentElement?.parentElement).toBe(document.body);
    expect(screen.getByTestId('responsive-inline-new-model-editor-surface')).toHaveClass('max-w-[672px]');
    expect(screen.getByLabelText('common:api_config_modal.config_name')).toHaveValue('Edited new model');
    expect(callbacks.handleOpenModelEditor).not.toHaveBeenCalled();
  });

  it('displays active API protocol in view mode and exposes protocol probe + cache routing in edit mode', () => {
    // View mode (unconfigured vendor expands connection section by default)
    renderSubject();
    expect(screen.getByTestId('vendor-view-active-protocol')).toHaveTextContent('openai_responses');

    // Edit mode for a custom gateway exposes Detect protocols and Session Cache Routing
    const customVendor: VendorConfig = {
      id: 'vendor-custom',
      name: 'My Relay',
      providerType: 'custom',
      apiProtocol: 'openai_chat_completions',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-test',
    };
    renderSubject({
      vendorOverride: customVendor,
      isEditingVendor: true,
      vendorFormData: { ...customVendor },
    });
    expect(screen.getByRole('button', { name: 'Detect protocols' })).toBeEnabled();
    expect(screen.getByLabelText('Session Cache Routing')).toBeInTheDocument();
  });

  it('enforces same-origin secret boundary on edit-mode probe and hides probe on single-protocol vendors', async () => {
    resolveApiKeyMock.mockResolvedValue('sk-detail-secret');
    probeGatewayProtocolsMock.mockResolvedValue({
      baseUrl: 'https://other.example.com/v1',
      supportedProtocols: ['openai_chat_completions'],
      recommendedProtocol: 'openai_chat_completions',
      protocols: {
        openai_chat_completions: {
          protocol: 'openai_chat_completions',
          url: 'https://other.example.com/v1/chat/completions',
          supported: true,
          httpStatus: 400,
          reason: 'supported',
        },
        openai_responses: {
          protocol: 'openai_responses',
          url: 'https://other.example.com/v1/responses',
          supported: false,
          httpStatus: 404,
          reason: 'not_supported',
        },
        anthropic_messages: {
          protocol: 'anthropic_messages',
          url: 'https://other.example.com/v1/messages',
          supported: false,
          httpStatus: 404,
          reason: 'not_supported',
        },
      },
      supportsOpenAIChatCompletions: true,
      supportsOpenAIResponses: false,
      supportsAnthropicMessages: false,
      latencyMs: 5,
    });

    const customVendor: VendorConfig = {
      id: 'vendor-custom-origin',
      name: 'Origin Relay',
      providerType: 'custom',
      apiProtocol: 'openai_chat_completions',
      baseUrl: 'https://original.example.com/v1',
      apiKey: '***',
    };

    const { rerender } = renderSubject({
      vendorOverride: customVendor,
      isEditingVendor: true,
      vendorFormData: { ...customVendor, baseUrl: 'https://other.example.com/v1' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Detect protocols' }));
    await screen.findByTestId('gateway-protocol-probe-status');
    expect(resolveApiKeyMock).not.toHaveBeenCalled();
    expect(probeGatewayProtocolsMock).toHaveBeenCalledWith(
      'https://other.example.com/v1',
      '',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(probeGatewayProtocolsMock.mock.calls[0]?.[2]?.vendorId).toBeUndefined();

    rerender({
      vendorOverride: customVendor,
      isEditingVendor: true,
      vendorFormData: { ...customVendor, baseUrl: 'https://other.example.com/v1', apiKey: 'test-only' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Detect protocols' }));
    expect(probeGatewayProtocolsMock).toHaveBeenLastCalledWith(
      'https://other.example.com/v1', 'test-only', { signal: expect.any(AbortSignal) },
    );

    // Single-protocol provider (nvidia) with custom URL must NOT show dead Detect protocols button
    const nvidiaProxy: VendorConfig = {
      id: 'vendor-nvidia-proxy',
      name: 'NVIDIA Proxy',
      providerType: 'nvidia',
      baseUrl: 'https://proxy.example.com/v1',
      apiKey: 'sk-nv',
    };
    rerender({
      vendorOverride: nvidiaProxy,
      isEditingVendor: true,
      vendorFormData: { ...nvidiaProxy },
    });
    expect(screen.queryByRole('button', { name: 'Detect protocols' })).not.toBeInTheDocument();
  });

  it('preserves saved openai_responses on Detect protocols and passes vendorId only on same origin for masked custom vendors', async () => {
    resolveApiKeyMock.mockResolvedValue(null);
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
      latencyMs: 9,
    });

    const savedResponsesVendor: VendorConfig = {
      id: 'vendor-saved-responses',
      name: 'Saved Responses Relay',
      providerType: 'custom',
      apiProtocol: 'openai_responses',
      supportsOpenAIResponses: true,
      baseUrl: 'https://relay.example.com/v1',
      apiKey: '***',
    };

    const callbacks = renderSubject({
      vendorOverride: savedResponsesVendor,
      isEditingVendor: true,
      vendorFormData: { ...savedResponsesVendor },
    });

    const detectButton = screen.getByRole('button', { name: 'Detect protocols' });
    expect(detectButton.className).toContain('[@container_(min-width:420px)]:self-auto');
    expect(detectButton.parentElement?.className).toContain('[@container_(min-width:420px)]:flex-row');
    expect(detectButton.closest('.\\[container-type\\:inline-size\\]')).not.toBeNull();

    fireEvent.click(detectButton);
    await screen.findByTestId('gateway-protocol-probe-status');

    // Same-origin masked custom vendor passes vendorId for secure Host-side auth
    expect(probeGatewayProtocolsMock).toHaveBeenCalledWith(
      'https://relay.example.com/v1',
      '',
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        vendorId: 'vendor-saved-responses',
      }),
    );

    // Clicking Detect must NOT overwrite saved openai_responses back to openai_chat_completions
    const updater = callbacks.setVendorFormData.mock.calls.at(-1)?.[0];
    expect(typeof updater).toBe('function');
    const nextFormState = updater({ ...savedResponsesVendor });
    expect(nextFormState.apiProtocol).toBe('openai_responses');
    expect(nextFormState.supportsOpenAIResponses).toBe(true);

    // Changing Base URL to a different origin must NOT pass vendorId
    probeGatewayProtocolsMock.mockClear();
    callbacks.rerender({
      vendorOverride: savedResponsesVendor,
      isEditingVendor: true,
      vendorFormData: { ...savedResponsesVendor, baseUrl: 'https://different.example.com/v1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Detect protocols' }));
    await screen.findByTestId('gateway-protocol-probe-status');
    expect(probeGatewayProtocolsMock).toHaveBeenCalledWith(
      'https://different.example.com/v1',
      '',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(probeGatewayProtocolsMock.mock.calls[0]?.[2]?.vendorId).toBeUndefined();
  });
});
