import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import * as core from '@tauri-apps/api/core';

import { convertApiConfigToProfile, convertProfileToApiConfig } from '../modelConverters';
import { useSettingsVendorState } from '../useSettingsVendorState';
import { SiliconFlowSection } from '../SiliconFlowSection';
import { VendorDetailPanel } from '../VendorDetailPanel';
import { VendorSettingsProvider } from '../VendorSettingsContext';
import { getKnowledgeModelCapability } from '../knowledgeModelCapabilities';
import type { ApiConfig, ModelAssignments, ModelProfile, VendorConfig } from '@/types';

const defaultAssignments: ModelAssignments = {
  model2_config_id: null,
  anki_card_model_config_id: null,
  qbank_ai_grading_model_config_id: null,
  embedding_model_config_id: null,
  reranker_model_config_id: null,
  chat_title_model_config_id: null,
  exam_sheet_ocr_model_config_id: null,
  translation_model_config_id: null,
  vl_embedding_model_config_id: null,
  vl_reranker_model_config_id: null,
  memory_decision_model_config_id: null,
  voice_input_asr_model_config_id: null,
  image_generation_model_config_id: null,
  compaction_model_config_id: null,
  translation_display_mode: null,
};

const createDeps = (overrides: Partial<Parameters<typeof useSettingsVendorState>[0]> = {}) => ({
  resolvedApiConfigs: [],
  vendorLoading: false,
  vendorSaving: false,
  vendors: [] as VendorConfig[],
  modelProfiles: [],
  modelAssignments: defaultAssignments,
  config: {} as Parameters<typeof useSettingsVendorState>[0]['config'],
  t: ((key: string) => key) as Parameters<typeof useSettingsVendorState>[0]['t'],
  loading: false,
  upsertVendor: vi.fn(async (vendor: VendorConfig) => ({ ...vendor, id: vendor.id || 'new-vendor' })),
  upsertModelProfile: vi.fn(),
  deleteModelProfile: vi.fn(),
  persistAssignments: vi.fn(),
  persistModelProfiles: vi.fn(),
  persistVendors: vi.fn(),
  closeRightPanel: vi.fn(),
  refreshVendors: undefined,
  refreshProfiles: undefined,
  refreshApiConfigsFromBackend: vi.fn(),
  isSmallScreen: false,
  setScreenPosition: vi.fn(),
  setRightPanelType: vi.fn(),
  activeTab: 'apis',
  deleteVendorById: vi.fn(),
  ...overrides,
});

describe('useSettingsVendorState add vendor flow', () => {
  it.each([false, true])('closes the mobile model editor only after a successful save (success: %s)', async (saveSucceeds) => {
    const vendor: VendorConfig = {
      id: 'vendor-custom',
      name: 'Custom',
      providerType: 'custom',
      baseUrl: 'https://example.invalid/v1',
      apiKey: '',
    };
    const deps = createDeps({
      vendors: [vendor],
      isSmallScreen: true,
      upsertModelProfile: saveSucceeds
        ? vi.fn().mockResolvedValue({})
        : vi.fn().mockRejectedValue(new Error('save failed')),
    });
    const { result } = renderHook(() => useSettingsVendorState(deps));
    act(() => result.current.handleOpenModelEditor(vendor));
    const draft = { ...result.current.modelEditor!.api, model: 'custom-model' };

    await act(async () => {
      await result.current.handleSaveModelProfileAndClose(draft);
    });

    expect(deps.upsertModelProfile).toHaveBeenCalledTimes(1);
    if (saveSucceeds) {
      expect(result.current.modelEditor).toBeNull();
      expect(deps.closeRightPanel).toHaveBeenCalledTimes(1);
    } else {
      expect(result.current.modelEditor).not.toBeNull();
      expect(deps.closeRightPanel).not.toHaveBeenCalled();
    }
  });

  it('keeps the saved provider selected across the catalog reload and falls back after removal', async () => {
    const first: VendorConfig = { id: 'first', name: 'First', providerType: 'custom', baseUrl: 'https://first.invalid', apiKey: '' };
    const added = { ...first, id: 'added', name: 'Added', baseUrl: 'https://second.invalid' };
    const deps = createDeps({ vendors: [first] });
    const { result, rerender } = renderHook(useSettingsVendorState, { initialProps: deps });
    rerender({ ...deps, vendorLoading: true });
    await act(async () => { await result.current.handleSaveVendorModal(added); });
    expect(result.current.selectedVendorId).toBe(added.id);
    rerender({ ...deps, vendors: [first, added] });
    expect(result.current.selectedVendor?.id).toBe(added.id);
    rerender(deps);
    expect(result.current.selectedVendorId).toBe(first.id);
  });

  it('opens the add-vendor form without immediately persisting a default vendor', () => {
    const deps = createDeps();
    const { result } = renderHook(() => useSettingsVendorState(deps));

    act(() => {
      result.current.handleOpenVendorModal(null);
    });

    expect(deps.upsertVendor).not.toHaveBeenCalled();
    expect(result.current.vendorModalOpen).toBe(true);
    expect(result.current.editingVendor).toBeNull();
  });

  it('reuses the updated provider in a batch without assigning another account at the same endpoint its key', async () => {
    const first: VendorConfig = { id: 'first', name: 'First', providerType: 'custom', baseUrl: 'https://first.invalid', apiKey: '' };
    const second = { ...first, id: 'second', apiKey: '***' };
    const deps = createDeps({ vendors: [first, second] });
    const { result } = renderHook(() => useSettingsVendorState(deps));
    act(() => result.current.handleOpenModelEditor(first));
    const draft = { ...result.current.modelEditor!.api, apiKey: 'draft' };
    const outcome = await result.current.handleBatchCreateConfigs([
      { ...draft, model: 'one', tempId: 'a' },
      { ...draft, model: 'two', tempId: 'b', vendorId: second.id, apiKey: second.apiKey },
      { ...draft, model: 'three', tempId: 'c' },
    ]);

    expect(outcome.success).toBe(true);
    expect(deps.upsertVendor).toHaveBeenCalledTimes(1);
    expect(deps.upsertVendor).toHaveBeenCalledWith(expect.objectContaining({ id: first.id, apiKey: 'draft' }));
    expect(deps.persistModelProfiles).toHaveBeenCalledWith([
      expect.objectContaining({ vendorId: first.id, model: 'one' }),
      expect.objectContaining({ vendorId: second.id, model: 'two' }),
      expect.objectContaining({ vendorId: first.id, model: 'three' }),
    ]);
  });

  it.each(['single', 'batch', 'save', 'clear'])('invalidates the masked directory before the %s profile write settles', async action => {
    const vendor = { id: 'provider', name: 'Provider', providerType: 'siliconflow', baseUrl: 'https://example.test/v1', apiKey: '***' };
    const failure = new Error('profile failed');
    const write = Promise.withResolvers<never>();
    const persist = vi.fn(() => write.promise);
    const deps = createDeps({ vendors: [vendor], persistModelProfiles: persist, upsertModelProfile: persist });
    const { result, rerender } = renderHook(useSettingsVendorState, { initialProps: deps });
    act(() => result.current.handleOpenModelEditor(vendor));
    const draft = { ...result.current.modelEditor!.api, apiKey: 'replacement', model: 'new-model' };
    const profile = convertApiConfigToProfile({ ...draft, model: 'previous' }, vendor.id);
    rerender({ ...deps, modelProfiles: [{ ...profile, enabled: false }] });
    const updates: unknown[] = [];
    const collect = (event: Event) => updates.push((event as CustomEvent).detail);
    window.addEventListener('siliconflow-apikey-changed', collect);
    try {
      const operation = action === 'single' ? result.current.handleSiliconFlowConfig(draft)
        : action === 'batch' ? result.current.handleBatchCreateConfigs([{ ...draft, tempId: 'new' }])
        : action === 'save' ? result.current.handleSaveVendorApiKey(vendor.id, draft.apiKey)
        : result.current.handleClearVendorApiKey(vendor.id);
      await act(async () => {});
      const beforeFailure = [...updates];
      write.reject(failure);
      await operation.catch(() => {});
      expect(persist).toHaveBeenCalledTimes(1);
      expect(beforeFailure).toEqual([{ vendorId: vendor.id, hasKey: action !== 'clear' }]);
      expect(updates).toEqual(beforeFailure);
    } finally {
      window.removeEventListener('siliconflow-apikey-changed', collect);
    }
  });

  it('refreshes a sibling directory once and reports one error when the batch profile write fails', async () => {
    const vendor = { id: 'provider', name: 'Provider', providerType: 'siliconflow', baseUrl: 'https://example.test/v1', apiKey: '***' };
    const write = Promise.withResolvers<void>();
    const deps = createDeps({ vendors: [vendor], persistModelProfiles: () => write.promise });
    const { result } = renderHook(() => useSettingsVendorState(deps));
    const directory = vi.fn().mockResolvedValueOnce([{ id: 'original-model' }]).mockResolvedValue([{ id: 'new-model' }]);
    const invoke = vi.spyOn(core, 'invoke').mockImplementation(async (command, args) => {
      if (command === 'fetch_vendor_models') return directory(args);
      if (command === 'get_model_assignments') return defaultAssignments;
      return [];
    });
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const notify = vi.fn();
    window.addEventListener('showGlobalNotification', notify);
    try {
      render(<>
        <SiliconFlowSection variant="inline" vendor={vendor} onCreateConfig={vi.fn()} onBatchCreateConfigs={result.current.handleBatchCreateConfigs} />
        <SiliconFlowSection variant="models" vendor={vendor} onCreateConfig={vi.fn()} />
      </>);
      fireEvent.click(screen.getByRole('button', { name: /请选择模型|从列表中选择一个模型/ }));
      fireEvent.click(await screen.findByRole('button', { name: /original-model/ }));
      const input = screen.getByPlaceholderText(/API Key 已配置/);
      fireEvent.change(input, { target: { value: 'replacement' } });
      fireEvent.click(screen.getByRole('button', { name: '一键分配' }));
      await screen.findByRole('button', { name: /new-model/ });
      expect(notify).not.toHaveBeenCalled();
      await act(async () => write.reject(new Error('profile failed')));
      expect(screen.queryByText('original-model')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /创建API配置|创建接口配置/ })).toBeDisabled();
      expect(input).toHaveValue('');
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][0].detail.type).toBe('error');
      expect(directory.mock.calls).toEqual([[{ vendorId: vendor.id }], [{ vendorId: vendor.id }]]);
    } finally {
      write.resolve();
      window.removeEventListener('showGlobalNotification', notify);
      invoke.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('announces only committed credential changes from the vendor editor and modal', async () => {
    const vendor = { id: 'provider', name: 'Provider', providerType: 'siliconflow', baseUrl: 'https://example.test/v1', apiKey: '***' };
    const deps = createDeps({ vendors: [vendor] });
    const { result } = renderHook(() => useSettingsVendorState(deps));
    const collect = vi.fn();
    window.addEventListener('siliconflow-apikey-changed', collect);
    try {
      await act(async () => result.current.handleSaveVendorModal({ ...vendor, name: 'Renamed' }));
      vi.mocked(deps.upsertVendor).mockRejectedValueOnce(new Error('write failed'));
      await expect(result.current.handleSaveVendorApiKey(vendor.id, 'draft')).rejects.toThrow('write failed');
      expect(collect).not.toHaveBeenCalled();
      act(() => result.current.handleStartEditVendor({ ...vendor, apiKey: 'replacement' }));
      await act(async () => result.current.handleSaveEditVendor());
      await act(async () => result.current.handleSaveVendorModal({ ...vendor, apiKeys: ['backup'] }));
      expect(collect).toHaveBeenCalledTimes(2);
      for (const [event] of collect.mock.calls) expect(event.detail).toEqual({ vendorId: vendor.id, hasKey: true });
    } finally {
      window.removeEventListener('siliconflow-apikey-changed', collect);
    }
  });

  it('does not redirect a missing account credential to another account at the same endpoint', async () => {
    const vendor: VendorConfig = { id: 'first', name: 'First', providerType: 'siliconflow', baseUrl: 'https://example.invalid' };
    const deps = createDeps({ vendors: [vendor] });
    const { result } = renderHook(() => useSettingsVendorState(deps));
    act(() => result.current.handleOpenModelEditor(vendor));
    const draft = { ...result.current.modelEditor!.api, vendorId: 'removed', apiKey: 'draft', model: 'one' };
    expect(await result.current.handleSiliconFlowConfig(draft)).toBeNull();
    expect(deps.upsertVendor).not.toHaveBeenCalled();
    expect(deps.upsertModelProfile).not.toHaveBeenCalled();
  });

  it('returns the assignment write failure to the one-click caller so a retry can finish', async () => {
    const persistAssignments = vi.fn().mockRejectedValueOnce(new Error('assignment failed')).mockResolvedValue(undefined);
    const { result } = renderHook(() => useSettingsVendorState(createDeps({ persistAssignments })));
    const mapping = { 'settings:mapping_keys.model2_configured': 'new-model' };
    await expect(result.current.handleBatchConfigsCreated(mapping)).rejects.toThrow('assignment failed');
    await result.current.handleBatchConfigsCreated(mapping);
    expect(persistAssignments).toHaveBeenCalledTimes(2);
    expect(persistAssignments).toHaveBeenLastCalledWith(expect.objectContaining({ model2_config_id: 'new-model' }));
  });

  it('builds new model drafts with the vendor api protocol inherited into runtime config', () => {
    const vendor: VendorConfig = {
      id: 'vendor-openai',
      name: 'OpenAI Responses Vendor',
      providerType: 'openai',
      apiProtocol: 'openai_responses',
      supportsOpenAIResponses: true,
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '***',
    };
    const deps = createDeps({ vendors: [vendor], modelProfiles: [] });
    const { result } = renderHook(() => useSettingsVendorState(deps));

    act(() => {
      result.current.handleOpenModelEditor(vendor);
    });

    const draft = result.current.modelEditor?.api as ApiConfig;
    expect(draft.apiProtocol).toBeUndefined();
    expect(draft.supportsOpenAIResponses).toBe(true);
    const profile = convertApiConfigToProfile(draft, vendor.id);
    expect(profile.apiProtocol).toBeUndefined();
    expect(convertProfileToApiConfig(profile, vendor).apiProtocol).toBe('openai_responses');
    expect(convertProfileToApiConfig(profile, { ...vendor, apiProtocol: 'openai_chat_completions' }).apiProtocol)
      .toBe('openai_chat_completions');
  });
});


describe('saved vendor endpoint edits', () => {
  const original = 'https://a.example.invalid/v1';
  const target = 'https://b.example.invalid/v1';
  const button = (name: string) => screen.getByRole('button', { name });
  const change = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });
  const save = async () => act(async () => { fireEvent.click(button('保存')); });

  function renderEditor(overrides: Partial<VendorConfig> = {}) {
    const vendor: VendorConfig = {
      id: 'relay', name: 'Relay', providerType: 'custom', baseUrl: original, apiKey: '***', ...overrides,
    };
    const deps = createDeps({ vendors: [vendor] });
    function Editor() {
      const state = useSettingsVendorState(deps);
      return (
        <VendorSettingsProvider value={{
          ...state, vendors: deps.vendors, vendorSaving: false, isSmallScreen: false,
          onReorderVendors: state.handleReorderVendors, handleCancelAddModel: vi.fn(),
        }}>
          <VendorDetailPanel />
        </VendorSettingsProvider>
      );
    }
    render(<Editor />);
    return deps.upsertVendor;
  }

  it.each([
    ['***', 'https://A.example.invalid:443/other'],
    ['', target],
  ])('saves %s without prompting when no existing credential would move to %s', async (apiKey, baseUrl) => {
    const upsert = renderEditor({ apiKey });
    fireEvent.click(button('编辑'));
    change(screen.getByDisplayValue(original), baseUrl);
    expect(screen.queryByLabelText('API 密钥')).not.toBeInTheDocument();
    await save();
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ baseUrl, apiKey }));
  });

  it('preserves a custom gateway’s saved protocol and credentials when quick-editing only its path', async () => {
    const upsert = renderEditor({ apiProtocol: 'openai_responses', supportsOpenAIResponses: true });
    fireEvent.click(screen.getByRole('button', { name: /a\.example\.invalid/ }));
    const url = screen.getByDisplayValue(original);
    const baseUrl = 'https://a.example.invalid:443/new/path';
    change(url, baseUrl);
    await act(async () => { fireEvent.blur(url); });
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl, apiKey: '***', apiProtocol: 'openai_responses', supportsOpenAIResponses: true,
    }));
  });

  it('hands a quick URL change to the editor and never saves an empty or masked replacement', async () => {
    const upsert = renderEditor();
    fireEvent.click(screen.getByRole('button', { name: /a\.example\.invalid/ }));
    const url = screen.getByDisplayValue(original);
    url.focus();
    change(url, target);
    fireEvent.keyDown(url, { key: 'Enter' });
    const key = screen.getByLabelText('API 密钥');
    expect(key).toHaveFocus();
    expect(key).toHaveAttribute('type', 'password');
    expect(key).toHaveValue('');
    await save();
    change(key, '***');
    await save();
    expect(upsert).not.toHaveBeenCalled();
    change(key, 'test-only');
    await save();
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: target, apiKey: 'test-only' }));
  });

  it('requires each backup and header unless explicitly omitted, and focuses the first missing value', async () => {
    const upsert = renderEditor({ apiKeys: ['***'], headers: { Authorization: '***' } });
    fireEvent.click(button('编辑'));
    change(screen.getByDisplayValue(original), target);
    change(screen.getByLabelText('API 密钥'), 'test-only');
    await save();
    expect(screen.getByLabelText('备用 API 密钥 1')).toHaveFocus();
    fireEvent.click(screen.getAllByRole('button', { name: '新地址不使用此项' })[0]);
    await save();
    const header = screen.getByLabelText('请求头 Authorization 的值');
    expect(header).toHaveFocus();
    expect(upsert).not.toHaveBeenCalled();
    change(header, 'Bearer test-only');
    await save();
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      apiKey: 'test-only', apiKeys: [], headers: { Authorization: 'Bearer test-only' },
    }));
  });

  it('keeps a draft on path edits, drops it on the next server, and restores saved values on return', async () => {
    const upsert = renderEditor({ apiProtocol: 'openai_chat_completions', supportsOpenAIResponses: true });
    fireEvent.click(button('编辑'));
    const url = screen.getByDisplayValue(original);
    change(url, target);
    change(screen.getByLabelText('API 密钥'), 'test-only');
    change(url, target + '/path');
    expect(screen.getByLabelText('API 密钥')).toHaveValue('test-only');
    change(url, 'https://c.example.invalid/v1');
    expect(screen.getByLabelText('API 密钥')).toHaveValue('');
    change(url, original);
    expect(screen.queryByLabelText('API 密钥')).not.toBeInTheDocument();
    await save();
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: original, apiKey: '***', apiProtocol: 'openai_chat_completions', supportsOpenAIResponses: true,
    }));
  });
});

describe('useSettingsVendorState bulk import capability inference (embed-gateway prefix)', () => {
  const gwVendor: VendorConfig = {
    id: 'vendor-embed-gw',
    name: 'Embed Gateway',
    providerType: 'custom',
    baseUrl: 'https://gw.example/v1',
    apiKey: 'sk-test',
  };

  const importModels = async (modelIds: string[]) => {
    const deps = createDeps({ vendors: [gwVendor], modelProfiles: [] });
    const { result } = renderHook(() => useSettingsVendorState(deps));
    await act(async () => {
      await result.current.handleAddVendorModels(
        gwVendor,
        modelIds.map(modelId => ({ modelId, label: modelId }))
      );
    });
    expect(deps.persistModelProfiles).toHaveBeenCalledTimes(1);
    const profiles = deps.persistModelProfiles.mock.calls[0][0] as Array<{
      model: string;
      isEmbedding: boolean;
      isReranker: boolean;
      isMultimodal: boolean;
      isReasoning: boolean;
      supportsTools: boolean;
      maxOutputTokens?: number;
      reasoningEffort?: string;
    }>;
    return Object.fromEntries(profiles.map(p => [p.model, p]));
  };

  it('imports prefixed VL embedding as multimodal embedding without tool flags', async () => {
    const byModel = await importModels(['embed-gateway_qwen3-vl-embedding']);
    const p = byModel['embed-gateway_qwen3-vl-embedding'];
    expect(p.isEmbedding).toBe(true);
    expect(p.isReranker).toBe(false);
    expect(p.isMultimodal).toBe(true);
    expect(p.isReasoning).toBe(false);
    expect(p.supportsTools).toBe(false);
  });

  it('imports prefixed VL rerank as vl reranker (bindable, no embedding flag)', async () => {
    const byModel = await importModels(['embed-gateway_qwen3-vl-rerank']);
    const p = byModel['embed-gateway_qwen3-vl-rerank'];
    expect(p.isEmbedding).toBe(false);
    expect(p.isReranker).toBe(true);
    expect(p.isMultimodal).toBe(true);
    expect(p.supportsTools).toBe(false);
  });

  it('imports tongyi-embedding-vision-plus dated snapshot as multimodal embedding', async () => {
    const byModel = await importModels(['embed-gateway_tongyi-embedding-vision-plus-2026-03-06']);
    const p = byModel['embed-gateway_tongyi-embedding-vision-plus-2026-03-06'];
    expect(p.isEmbedding).toBe(true);
    expect(p.isMultimodal).toBe(true);
    expect(p.supportsTools).toBe(false);
  });

  it('imports prefixed text rerank without chat-record inheritance (no tools/reasoning)', async () => {
    const byModel = await importModels(['embed-gateway_qwen3.7-text-rerank']);
    const p = byModel['embed-gateway_qwen3.7-text-rerank'];
    expect(p.isEmbedding).toBe(false);
    expect(p.isReranker).toBe(true);
    expect(p.isMultimodal).toBe(false);
    expect(p.isReasoning).toBe(false);
    expect(p.supportsTools).toBe(false);
  });

  it('imports prefixed qwen3.8-max as a chat model with registry max output and xhigh default', async () => {
    const byModel = await importModels(['embed-gateway_qwen3.8-max']);
    const p = byModel['embed-gateway_qwen3.8-max'];
    expect(p.isEmbedding).toBe(false);
    expect(p.isReranker).toBe(false);
    expect(p.isReasoning).toBe(true);
    expect(p.supportsTools).toBe(true);
    expect(p.maxOutputTokens).toBe(131072);
    expect(p.reasoningEffort).toBe('xhigh');
  });

  it('binds imported embedding/rerank models to the right knowledge slots', async () => {
    const byModel = await importModels([
      'embed-gateway_qwen3-vl-embedding',
      'embed-gateway_qwen3-vl-rerank',
      'embed-gateway_tongyi-embedding-vision-plus-2026-03-06',
      'embed-gateway_qwen3.7-text-rerank',
      'embed-gateway_qwen3.8-max',
    ]);
    const bindingOf = (model: string) =>
      getKnowledgeModelCapability({
        isEmbedding: byModel[model].isEmbedding,
        isReranker: byModel[model].isReranker,
        isMultimodal: byModel[model].isMultimodal,
      });
    expect(bindingOf('embed-gateway_qwen3-vl-embedding')).toBe('multimodal_embedding');
    expect(bindingOf('embed-gateway_qwen3-vl-rerank')).toBe('vl_reranker');
    expect(bindingOf('embed-gateway_tongyi-embedding-vision-plus-2026-03-06')).toBe('multimodal_embedding');
    expect(bindingOf('embed-gateway_qwen3.7-text-rerank')).toBe('text_reranker');
    expect(bindingOf('embed-gateway_qwen3.8-max')).toBeNull();
  });
});

describe('useSettingsVendorState model validation and deduplication (G22)', () => {
  const vendor: VendorConfig = {
    id: 'vendor-custom',
    name: 'Custom',
    providerType: 'custom',
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'sk-test',
  };

  it('rejects saving empty/whitespace-only model IDs in modal and inline editors', async () => {
    const deps = createDeps({ vendors: [vendor], modelProfiles: [] });
    const { result } = renderHook(() => useSettingsVendorState(deps));

    act(() => result.current.handleOpenModelEditor(vendor));
    const blankModalDraft = { ...result.current.modelEditor!.api, model: '   ' };
    await act(async () => {
      await result.current.handleSaveModelProfile(blankModalDraft);
    });
    expect(deps.upsertModelProfile).not.toHaveBeenCalled();
    expect(result.current.modelEditor).not.toBeNull();

    act(() => result.current.handleAddModelInline(vendor));
    const blankInlineDraft = { ...result.current.inlineEditState!.api, model: '' };
    await act(async () => {
      await result.current.handleSaveInlineEdit(blankInlineDraft);
    });
    expect(deps.upsertModelProfile).not.toHaveBeenCalled();
    expect(result.current.inlineEditState).not.toBeNull();
  });

  it('deduplicates (vendorId, model) on save by merging into existing profile ID and preserving favorite', async () => {
    const existingProfile = {
      id: 'existing-profile-1',
      vendorId: vendor.id,
      label: 'gpt-4o',
      model: 'gpt-4o',
      modelAdapter: 'general',
      isMultimodal: false,
      isReasoning: false,
      isEmbedding: false,
      isReranker: false,
      enabled: true,
      status: 'enabled' as const,
      isFavorite: true,
    };
    const deps = createDeps({
      vendors: [vendor],
      modelProfiles: [existingProfile],
      upsertModelProfile: vi.fn().mockResolvedValue(existingProfile),
    });
    const { result } = renderHook(() => useSettingsVendorState(deps));

    act(() => result.current.handleOpenModelEditor(vendor));
    const duplicateDraft = {
      ...result.current.modelEditor!.api,
      id: 'new-temp-id',
      name: '  ',
      model: ' GPT-4O ',
      isFavorite: false,
    };
    await act(async () => {
      await result.current.handleSaveModelProfile(duplicateDraft);
    });

    expect(deps.upsertModelProfile).toHaveBeenCalledTimes(1);
    expect(deps.upsertModelProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'existing-profile-1',
        vendorId: vendor.id,
        model: 'GPT-4O',
        label: 'GPT-4O',
        isFavorite: true,
      })
    );
  });

  it('skips blank model IDs during bulk handleAddVendorModels', async () => {
    const deps = createDeps({ vendors: [vendor], modelProfiles: [] });
    const { result } = renderHook(() => useSettingsVendorState(deps));

    await act(async () => {
      await result.current.handleAddVendorModels(vendor, [
        { modelId: '', label: 'Empty' },
        { modelId: '   ', label: 'Whitespace' },
        { modelId: 'gpt-5', label: '  ' },
      ]);
    });

    expect(deps.persistModelProfiles).toHaveBeenCalledTimes(1);
    const saved = deps.persistModelProfiles.mock.calls[0][0] as Array<{ model: string; label: string }>;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ model: 'gpt-5', label: 'gpt-5' });
  });

  it('normalizes apiProtocol when saving official native URLs in handleSaveEditVendor and handleSaveVendorBaseUrl', async () => {
    const vendor: VendorConfig = {
      id: 'vendor-custom-native',
      name: 'Custom Gateway',
      providerType: 'custom',
      apiProtocol: 'openai_chat_completions',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-test',
    };
    const deps = createDeps({ vendors: [vendor], modelProfiles: [] });
    const { result } = renderHook(() => useSettingsVendorState(deps));

    // handleSaveEditVendor with api.anthropic.com normalizes protocol to anthropic_messages
    act(() => {
      result.current.handleStartEditVendor(vendor);
      result.current.setVendorFormData(prev => ({
        ...prev,
        baseUrl: 'https://api.anthropic.com',
      }));
    });
    await act(async () => {
      await result.current.handleSaveEditVendor();
    });
    expect(deps.upsertVendor).toHaveBeenCalledWith(
      expect.objectContaining({
        id: vendor.id,
        baseUrl: 'https://api.anthropic.com',
        apiProtocol: 'anthropic_messages',
      }),
    );

    // handleSaveVendorBaseUrl with generativelanguage.googleapis.com normalizes protocol to google_generate_content
    await act(async () => {
      await result.current.handleSaveVendorBaseUrl(vendor.id, 'https://generativelanguage.googleapis.com');
    });
    expect(deps.upsertVendor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: vendor.id,
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiProtocol: 'google_generate_content',
      }),
    );
  });

  it('does not overwrite an existing custom-labeled profile when adding the same model with default empty custom name', async () => {
    const vendor: VendorConfig = {
      id: 'vendor-openai',
      name: 'OpenAI',
      providerType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
    };
    const customLabeledProfile = convertApiConfigToProfile(
      {
        id: 'profile-custom-label',
        name: 'GPT-4o 学术精读',
        vendorId: vendor.id,
        vendorName: vendor.name,
        providerType: 'openai',
        apiKey: 'sk-test',
        baseUrl: vendor.baseUrl,
        model: 'gpt-4o',
        isMultimodal: true,
        isReasoning: false,
        enabled: true,
        modelAdapter: 'openai',
        maxOutputTokens: 8192,
        temperature: 0.2,
        supportsTools: true,
        isFavorite: true,
      },
      vendor.id,
    );
    const upsertModelProfile = vi.fn().mockResolvedValue({});
    const deps = createDeps({
      vendors: [vendor],
      modelProfiles: [customLabeledProfile],
      upsertModelProfile,
    });
    const { result } = renderHook(() => useSettingsVendorState(deps));

    act(() => result.current.handleOpenModelEditor(vendor));
    const draftWithoutCustomName: ApiConfig = {
      ...result.current.modelEditor!.api,
      id: 'profile-new-default',
      model: 'gpt-4o',
      name: '',
      temperature: 0.7,
    };

    await act(async () => {
      await result.current.handleSaveModelProfile(draftWithoutCustomName);
    });

    expect(upsertModelProfile).toHaveBeenCalledTimes(1);
    const savedNew = upsertModelProfile.mock.calls[0][0];
    expect(savedNew.id).toBe('profile-new-default');
    expect(savedNew.id).not.toBe('profile-custom-label');
    expect(savedNew.label).toBe('gpt-4o');
    expect(savedNew.temperature).toBe(0.7);

    // Exact normalized name match ('GPT-4o' vs existing default 'gpt-4o') still deduplicates cleanly
    const defaultProfile = { ...savedNew, id: 'profile-existing-default', label: 'gpt-4o', isFavorite: true };
    const upsertDupe = vi.fn().mockResolvedValue({});
    const dupeDeps = createDeps({
      vendors: [vendor],
      modelProfiles: [customLabeledProfile, defaultProfile],
      upsertModelProfile: upsertDupe,
    });
    const { result: dupeResult } = renderHook(() => useSettingsVendorState(dupeDeps));
    act(() => dupeResult.current.handleOpenModelEditor(vendor));
    await act(async () => {
      await dupeResult.current.handleSaveModelProfile({
        ...dupeResult.current.modelEditor!.api,
        id: 'profile-another-default',
        model: 'GPT-4o',
        name: '  ',
      });
    });
    expect(upsertDupe).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'profile-existing-default',
        label: 'GPT-4o',
        isFavorite: true,
      }),
    );
  });

  it('clears inline model draft state when switching selectedVendorId', () => {
    const secondVendor: VendorConfig = {
      id: 'vendor-second',
      name: 'Second',
      providerType: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-2',
    };
    const deps = createDeps({ vendors: [vendor, secondVendor], modelProfiles: [] });
    const { result } = renderHook(() => useSettingsVendorState(deps));

    act(() => result.current.handleAddModelInline(vendor));
    expect(result.current.inlineEditState).not.toBeNull();
    expect(result.current.isAddingNewModel).toBe(true);

    act(() => result.current.setSelectedVendorId(secondVendor.id));
    expect(result.current.inlineEditState).toBeNull();
    expect(result.current.isAddingNewModel).toBe(false);
  });

  it('updates apiProtocol and supportsOpenAIResponses bidirectionally in handleSaveVendorBaseUrl', async () => {
    const responsesVendor: VendorConfig = {
      id: 'vendor-openai-switch',
      name: 'Switchable',
      providerType: 'custom',
      baseUrl: 'https://api.openai.com/v1',
      apiProtocol: 'openai_responses',
      supportsOpenAIResponses: true,
      apiKey: 'sk-test',
    };
    const upsertVendor = vi.fn(async (v: VendorConfig) => v);
    const deps = createDeps({ vendors: [responsesVendor], upsertVendor });
    const { result } = renderHook(() => useSettingsVendorState(deps));

    await act(async () => {
      await result.current.handleSaveVendorBaseUrl(responsesVendor.id, 'https://api.siliconflow.cn/v1');
    });
    expect(upsertVendor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        baseUrl: 'https://api.siliconflow.cn/v1',
        apiProtocol: 'openai_chat_completions',
        supportsOpenAIResponses: false,
      }),
    );

    await act(async () => {
      await result.current.handleSaveVendorBaseUrl(responsesVendor.id, 'https://api.anthropic.com');
    });
    expect(upsertVendor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        baseUrl: 'https://api.anthropic.com',
        apiProtocol: 'anthropic_messages',
        supportsOpenAIResponses: false,
      }),
    );

    const nonResponsesVendor: VendorConfig = {
      ...responsesVendor,
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiProtocol: 'openai_chat_completions',
      supportsOpenAIResponses: false,
    };
    const depsToOpenAi = createDeps({ vendors: [nonResponsesVendor], upsertVendor });
    const { result: resultToOpenAi } = renderHook(() => useSettingsVendorState(depsToOpenAi));
    await act(async () => {
      await resultToOpenAi.current.handleSaveVendorBaseUrl(nonResponsesVendor.id, 'https://api.openai.com/v1');
    });
    expect(upsertVendor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        baseUrl: 'https://api.openai.com/v1',
        apiProtocol: 'openai_responses',
        supportsOpenAIResponses: true,
      }),
    );
  });

  it('clears referencing modelAssignments when disabling a model profile and guards concurrent saves', async () => {
    const activeProfile = convertApiConfigToProfile(
      {
        id: 'profile-assigned',
        name: 'Assigned Model',
        vendorId: vendor.id,
        vendorName: vendor.name,
        providerType: vendor.providerType,
        apiKey: vendor.apiKey ?? '',
        baseUrl: vendor.baseUrl,
        model: 'gpt-4o-mini',
        modelAdapter: 'general',
        isMultimodal: false,
        isReasoning: false,
        isEmbedding: false,
        isReranker: false,
        enabled: true,
      },
      vendor.id,
    );
    let resolveSave: ((v: unknown) => void) | null = null;
    const upsertModelProfile = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    const persistAssignments = vi.fn().mockResolvedValue(undefined);
    const deps = createDeps({
      vendors: [vendor],
      modelProfiles: [activeProfile],
      modelAssignments: {
        ...createDeps().modelAssignments,
        chat: activeProfile.id,
        fast: activeProfile.id,
      },
      upsertModelProfile: vi.fn().mockResolvedValue({ ...activeProfile, enabled: false, status: 'disabled' }),
      persistAssignments,
    });
    const { result } = renderHook(() => useSettingsVendorState(deps));

    await act(async () => {
      await result.current.handleToggleModelProfile(activeProfile, false);
    });
    expect(persistAssignments).toHaveBeenCalledWith(
      expect.objectContaining({
        chat: null,
        fast: null,
      }),
    );

    const slowDeps = createDeps({
      vendors: [vendor],
      modelProfiles: [],
      upsertModelProfile: upsertModelProfile as never,
    });
    const { result: slowResult } = renderHook(() => useSettingsVendorState(slowDeps));
    act(() => slowResult.current.handleOpenModelEditor(vendor));
    const validDraft: ApiConfig = {
      ...slowResult.current.modelEditor!.api,
      id: 'profile-concurrent',
      model: 'gpt-4.1',
      name: 'GPT-4.1',
    };

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = slowResult.current.handleSaveModelProfile(validDraft);
      p2 = slowResult.current.handleSaveModelProfile(validDraft);
    });
    expect(upsertModelProfile).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveSave?.({ ...activeProfile, id: 'profile-concurrent', model: 'gpt-4.1' });
      await Promise.all([p1, p2]);
    });
    expect(upsertModelProfile).toHaveBeenCalledTimes(1);
  });
});

describe('model edits across refreshes and partial writes', () => {
  const vendor: VendorConfig = {
    id: 'one', name: 'First', providerType: 'custom', baseUrl: 'https://example.invalid', apiKey: '',
  };
  const profile = {
    id: 'source', vendorId: vendor.id, label: 'Source', model: 'example-chat', modelAdapter: 'general',
    enabled: true, isMultimodal: false, isEmbedding: false, isReranker: false, isReasoning: false,
  };
  const duplicate = { ...profile, id: 'target', label: 'Target' };
  const existing = { ...defaultAssignments, model2_config_id: profile.id, translation_model_config_id: profile.id };

  it.each(['disabled', 'Disabled'])('shows the effective switch for a profile with a legacy %s status', async status => {
    const legacy = { ...profile, status };
    const deps = createDeps({ vendors: [vendor], modelProfiles: [legacy] });
    const { result } = renderHook(() => useSettingsVendorState(deps));
    render(
      <VendorSettingsProvider value={{
        ...result.current, vendors: deps.vendors, vendorSaving: false, isSmallScreen: false,
        onReorderVendors: result.current.handleReorderVendors, handleCancelAddModel: vi.fn(),
      }}>
        <VendorDetailPanel />
      </VendorSettingsProvider>,
    );
    expect(screen.getByRole('switch', { name: profile.label })).not.toBeChecked();
    act(() => result.current.handleOpenModelEditor(vendor, legacy));
    await act(async () => result.current.handleSaveModelProfile({ ...result.current.modelEditor!.api, name: 'Renamed' }));
    expect(deps.upsertModelProfile).toHaveBeenCalledWith(expect.objectContaining({
      label: 'Renamed', enabled: false, status: 'disabled',
    }));
  });

  it('keeps a new inline draft open when a previous vendor save completes', async () => {
    const other = { ...vendor, id: 'two', name: 'Second' };
    let finish!: () => void;
    const deps = createDeps({
      vendors: [vendor, other],
      upsertModelProfile: vi.fn(() => new Promise<typeof profile>(resolve => { finish = () => resolve(profile); })),
    });
    const { result } = renderHook(() => useSettingsVendorState(deps));
    act(() => result.current.handleAddModelInline(vendor));
    const old = { ...result.current.inlineEditState!.api, model: 'first-chat', enabled: false };
    let saving!: Promise<void>;
    act(() => { saving = result.current.handleSaveInlineEdit(old); });
    act(() => result.current.setSelectedVendorId(other.id));
    act(() => result.current.handleAddModelInline(other));
    const nextDraft = result.current.inlineEditState;
    await act(async () => { finish(); await saving; });
    expect(result.current.inlineEditState).toBe(nextDraft);
    expect(result.current.isAddingNewModel).toBe(true);
  });

  it('does not delete the original profile if remapping assignments on duplicate rename fails', async () => {
    const deps = createDeps({
      vendors: [vendor], modelProfiles: [profile, duplicate], modelAssignments: existing,
      persistAssignments: vi.fn().mockRejectedValueOnce(new Error('assignment rejected')),
    });
    const { result } = renderHook(() => useSettingsVendorState(deps));
    act(() => result.current.handleOpenModelEditor(vendor, profile));
    const edit = { ...result.current.modelEditor!.api, name: duplicate.label };
    await act(async () => result.current.handleSaveModelProfile(edit));
    expect(deps.persistModelProfiles).not.toHaveBeenCalled();
    expect(result.current.modelEditor).not.toBeNull();
    await act(async () => result.current.handleSaveModelProfile(edit));
    expect(deps.persistAssignments).toHaveBeenLastCalledWith(expect.objectContaining({ model2_config_id: duplicate.id }));
    expect(deps.persistModelProfiles).toHaveBeenCalledWith([expect.objectContaining({ id: duplicate.id })]);
    expect(result.current.modelEditor).toBeNull();
  });

  it('keeps the assigned target enabled when a disabled alias is renamed to match it', async () => {
    const source = { ...profile, enabled: false, status: 'disabled' };
    const deps = createDeps({
      vendors: [vendor], modelProfiles: [source, duplicate],
      modelAssignments: { ...defaultAssignments, translation_model_config_id: duplicate.id },
    });
    const { result } = renderHook(() => useSettingsVendorState(deps));
    act(() => result.current.handleOpenModelEditor(vendor, source));
    await act(async () => result.current.handleSaveModelProfile({ ...result.current.modelEditor!.api, name: duplicate.label }));
    expect(deps.persistModelProfiles).toHaveBeenCalledWith([
      expect.objectContaining({ id: duplicate.id, enabled: true, status: 'enabled' }),
    ]);
    expect(deps.persistAssignments).not.toHaveBeenCalled();
  });

  it('restores references when profile removal fails and rechecks references at confirmation', async () => {
    const fail = vi.fn().mockRejectedValue(new Error('profile write rejected'));
    const deps = createDeps({
      vendors: [vendor], modelProfiles: [profile, duplicate], modelAssignments: existing,
      persistModelProfiles: fail, deleteModelProfile: fail,
    });
    const { result, rerender } = renderHook(props => useSettingsVendorState(props), { initialProps: deps });
    act(() => result.current.handleDeleteModelProfile(profile));
    const changed = { ...existing, translation_model_config_id: duplicate.id };
    rerender({ ...deps, modelAssignments: changed });
    await act(async () => result.current.confirmDeleteModelProfile());
    expect(deps.persistAssignments).toHaveBeenNthCalledWith(1, { ...changed, model2_config_id: null });
    expect(deps.persistAssignments).toHaveBeenNthCalledWith(2, changed);
  });

  it('does not re-enable or unfavorite a model when saving an older label draft', async () => {
    const deps = createDeps({ vendors: [vendor], modelProfiles: [profile] });
    const { result, rerender } = renderHook(props => useSettingsVendorState(props), { initialProps: deps });
    act(() => result.current.handleOpenModelEditor(vendor, profile));
    const edit = { ...result.current.modelEditor!.api, name: 'Renamed' };
    rerender({ ...deps, modelProfiles: [{ ...profile, enabled: false, isFavorite: true, status: 'disabled' }] });
    await act(async () => result.current.handleSaveModelProfile(edit));
    expect(deps.upsertModelProfile).toHaveBeenCalledWith(expect.objectContaining({
      label: 'Renamed', enabled: false, status: 'disabled', isFavorite: true,
    }));
  });
});

describe('provider model library', () => {
  const vendor: VendorConfig = { id: 'account', name: 'Example', providerType: 'custom', baseUrl: 'https://example.test/v1', apiKey: '***' };
  const buildProfile = (id: string, extra: Partial<ModelProfile> = {}): ModelProfile => ({
    id, vendorId: vendor.id, label: id, model: id, modelAdapter: 'general', status: 'enabled',
    enabled: true, isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false, ...extra,
  });
  const plain = buildProfile('plain', { temperature: 0.5, extraBody: { stream: true } });
  const disabled = buildProfile('off', { enabled: false, status: 'disabled' });
  const preset = buildProfile('preset', { isBuiltin: true });
  const locked = buildProfile('locked', { isReadOnly: true });
  const other = buildProfile('other', { vendorId: 'elsewhere' });
  const depsForLibrary = () => createDeps({
    vendors: [vendor], modelProfiles: [plain, disabled, preset, locked, other],
    modelAssignments: { ...defaultAssignments, model2_config_id: plain.id, translation_model_config_id: other.id, translation_display_mode: 'aligned' },
  });

  it('requests selection without importing or reviving intentionally disabled models on key rotation', async () => {
    const deps = depsForLibrary();
    const { result } = renderHook(() => useSettingsVendorState(deps));
    await act(async () => result.current.handleSaveVendorApiKey(vendor.id, 'replacement'));
    expect(deps.persistModelProfiles).not.toHaveBeenCalled();
    expect(result.current.modelLibrary.importRequest).toBe(1);
    await act(async () => result.current.handleSaveVendorModal({ ...vendor, authMode: 'none', apiKey: '' }));
    expect(result.current.modelLibrary.importRequest).toBe(2);
    expect(deps.persistModelProfiles).not.toHaveBeenCalled();
  });

  it('restores only models paused by clearing the last credential, even after reopening', async () => {
    const deps = depsForLibrary();
    const { result, unmount } = renderHook(() => useSettingsVendorState(deps));
    await act(async () => result.current.handleClearVendorApiKey(vendor.id));
    const paused = vi.mocked(deps.persistModelProfiles).mock.calls[0][0];
    expect(paused.slice(0, 4).every(p => !p.enabled)).toBe(true);
    expect(paused.at(-1)).toEqual(other);
    unmount();
    const reopened = createDeps({ vendors: [{ ...vendor, apiKey: '' }], modelProfiles: paused });
    const next = renderHook(() => useSettingsVendorState(reopened));
    await act(async () => next.result.current.handleSaveVendorApiKey(vendor.id, 'new'));
    expect(vi.mocked(reopened.persistModelProfiles).mock.calls[0][0]).toEqual(deps.modelProfiles);
    expect(next.result.current.modelLibrary.importRequest).toBe(1);
  });

  it('does not redirect a late save to another account', async () => {
    const pending = Promise.withResolvers<VendorConfig>();
    const second = { ...vendor, id: 'other' };
    const deps = createDeps({ vendors: [vendor, second], upsertVendor: () => pending.promise });
    const { result } = renderHook(() => useSettingsVendorState(deps));
    const save = result.current.handleSaveVendorApiKey(vendor.id, 'replacement');
    act(() => result.current.setSelectedVendorId(second.id));
    await act(async () => { pending.resolve(vendor); await save; });
    expect(result.current.modelLibrary.importRequest).toBe(0);
    act(() => result.current.setSelectedVendorId(vendor.id));
    expect(result.current.modelLibrary.importRequest).toBe(0);
  });

  it('merges selected additions and confirmed removals once while protecting presets, read-only rows and other accounts', async () => {
    const deps = depsForLibrary();
    const { result } = renderHook(() => useSettingsVendorState(deps));
    const library = result.current.modelLibrary;
    const summary = library.prepareRemoval([plain.id, preset.id, locked.id, other.id, plain.id]);
    expect(summary).toMatchObject({ profileIds: [plain.id], slots: ['model2_config_id'], skipped: 3 });
    await act(async () => library.sync([
      { modelId: ' item ', label: ' Added ', contextWindow: 65536, maxOutputTokens: 2048 },
      { modelId: 'ITEM', label: 'Repeated' },
      { modelId: 'off', label: 'Already imported' },
    ], summary));
    expect(deps.persistModelProfiles).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.persistModelProfiles).mock.calls[0][0]).toEqual([
      disabled, preset, locked, other,
      expect.objectContaining({ vendorId: vendor.id, model: 'item', label: 'Added', contextWindow: 65536, maxOutputTokens: 2048 }),
    ]);
    expect(deps.persistAssignments).toHaveBeenCalledWith({ ...deps.modelAssignments, model2_config_id: null });
  });

  it.each(['new-model', 'off'])('rejects a mixed import after a different profile starts using %s', async model => {
    const deps = depsForLibrary();
    const { result, rerender } = renderHook(useSettingsVendorState, { initialProps: deps });
    const confirmation = result.current.modelLibrary.prepareRemoval([plain.id]);
    const added = buildProfile('concurrent', { model: model.toUpperCase(), enabled: false });
    rerender({ ...deps, modelProfiles: [...deps.modelProfiles, added] });
    await act(async () => {
      await expect(result.current.modelLibrary.sync([{ modelId: model, label: 'Add' }], confirmation))
        .rejects.toThrow('settings:api.config_conflict');
    });
    expect(deps.persistModelProfiles).not.toHaveBeenCalled();
    expect(deps.persistAssignments).not.toHaveBeenCalled();
  });

  it('refuses an add-only request captured before another window added the same model', async () => {
    const deps = depsForLibrary();
    const { result, rerender } = renderHook(useSettingsVendorState, { initialProps: deps });
    const library = result.current.modelLibrary;
    rerender({ ...deps, modelProfiles: [...deps.modelProfiles, buildProfile('concurrent', { model: ' shared ' })] });
    await act(async () => {
      await expect(library.sync([{ modelId: 'SHARED', label: 'Old' }])).rejects.toThrow('settings:api.config_conflict');
    });
    expect(deps.persistModelProfiles).not.toHaveBeenCalled();
  });

  it('rejects an import captured before replacing a masked credential on the same account', async () => {
    const deps = depsForLibrary();
    const { result } = renderHook(() => useSettingsVendorState(deps));
    const previous = result.current.modelLibrary;
    await act(async () => result.current.handleSaveVendorApiKey(vendor.id, 'replacement'));
    await act(async () => {
      await expect(previous.sync([{ modelId: 'outdated', label: 'Old' }])).rejects.toThrow();
    });
    expect(deps.persistModelProfiles).not.toHaveBeenCalled();
  });

  it('preserves intervening changes and refuses to overwrite the same field from a stale selection', async () => {
    const deps = depsForLibrary();
    const { result, rerender } = renderHook(useSettingsVendorState, { initialProps: deps });
    const selected = result.current.modelLibrary;
    const changed = { ...plain, temperature: 1 };
    rerender({ ...deps, modelProfiles: [changed] });
    await act(async () => { expect(await selected.update([plain.id], { temperature: 0 })).toBe(false); });
    expect(deps.persistModelProfiles).not.toHaveBeenCalled();
    await act(async () => { expect(await selected.update([plain.id], { isFavorite: true })).toBe(true); });
    expect(deps.persistModelProfiles).toHaveBeenCalledWith([{ ...changed, isFavorite: true }]);
  });

  it('favorites one profile per model, prefers a selected preset and counts only actual changes', async () => {
    const chat = buildProfile('chat', { model: ' shared ' });
    const translation = buildProfile('translation', { model: 'SHARED', isBuiltin: true });
    const elsewhere = { ...other, model: 'shared', isFavorite: true };
    const t = vi.fn((key: string) => key);
    const deps = createDeps({ vendors: [vendor], modelProfiles: [chat, translation, plain, elsewhere],
      t: t as unknown as Parameters<typeof useSettingsVendorState>[0]['t'] });
    const { result, rerender } = renderHook(useSettingsVendorState, { initialProps: deps });
    const ids = [chat.id, translation.id, plain.id];
    await act(async () => { expect(await result.current.modelLibrary.update(ids, { isFavorite: true })).toBe(true); });
    const saved = vi.mocked(deps.persistModelProfiles).mock.calls[0][0];
    expect(saved).toEqual([chat, { ...translation, isFavorite: true }, { ...plain, isFavorite: true }, elsewhere]);
    expect(t).toHaveBeenCalledWith('settings:model_library.favorite_partial', { count: 2, skipped: 1 });
    rerender({ ...deps, modelProfiles: saved });
    await act(async () => { expect(await result.current.modelLibrary.update(ids, { isFavorite: true })).toBe(false); });
    expect(deps.persistModelProfiles).toHaveBeenCalledTimes(1);
    await act(async () => { expect(await result.current.modelLibrary.update(ids, { isFavorite: false })).toBe(true); });
    expect(vi.mocked(deps.persistModelProfiles).mock.calls[1][0]).toEqual([
      chat, { ...translation, isFavorite: false }, { ...plain, isFavorite: false }, elsewhere,
    ]);
  });

  it('keeps an unselected favorite even when it appeared after selection and the selected alias is built in', async () => {
    const alias = { ...preset, model: 'PLAIN' };
    const t = vi.fn((key: string) => key);
    const deps = createDeps({ vendors: [vendor], modelProfiles: [alias, plain, disabled],
      t: t as unknown as Parameters<typeof useSettingsVendorState>[0]['t'] });
    const { result, rerender } = renderHook(useSettingsVendorState, { initialProps: deps });
    const library = result.current.modelLibrary;
    const favorite = { ...plain, isFavorite: true };
    rerender({ ...deps, modelProfiles: [alias, favorite, disabled] });
    await act(async () => { expect(await library.update([alias.id], { isFavorite: true })).toBe(false); });
    expect(deps.persistModelProfiles).not.toHaveBeenCalled();
    expect(t).toHaveBeenCalledWith('settings:model_library.favorite_conflict');
    await act(async () => { expect(await library.update([alias.id, disabled.id], { isFavorite: true })).toBe(true); });
    expect(deps.persistModelProfiles).toHaveBeenCalledWith([alias, favorite, { ...disabled, isFavorite: true }]);
    expect(t).toHaveBeenCalledWith('settings:model_library.favorite_partial', { count: 1, skipped: 1 });
  });

  it.each([
    [{ ...vendor, apiKey: '' }, vendor],
    [vendor, { ...vendor, apiKey: '' }],
    [{ ...vendor, apiKey: '', apiKeys: ['***'] }, { ...vendor, apiKey: '', apiKeys: [] }],
  ])('rejects a stale directory if a credential was added or removed', async (initial, current) => {
    const deps = createDeps({ vendors: [initial] });
    const { result, rerender } = renderHook(useSettingsVendorState, { initialProps: deps });
    const library = result.current.modelLibrary;
    rerender({ ...deps, vendors: [current] });
    await act(async () => {
      await expect(library.sync([{ modelId: 'stale', label: 'Old' }])).rejects.toThrow();
    });
    expect(deps.persistModelProfiles).not.toHaveBeenCalled();
  });

  it('requires fresh confirmation after an assignment or selected profile changes', async () => {
    const deps = depsForLibrary();
    const { result, rerender } = renderHook(useSettingsVendorState, { initialProps: deps });
    const confirmation = result.current.modelLibrary.prepareRemoval([plain.id]);
    rerender({ ...deps, modelAssignments: { ...deps.modelAssignments, memory_decision_model_config_id: plain.id } });
    await act(async () => { expect(await result.current.modelLibrary.remove(confirmation)).toBe(false); });
    rerender({ ...deps, modelProfiles: [{ ...plain, label: 'Changed' }] });
    await act(async () => { expect(await result.current.modelLibrary.remove(confirmation)).toBe(false); });
    expect(deps.persistModelProfiles).not.toHaveBeenCalled();
    expect(deps.persistAssignments).not.toHaveBeenCalled();
  });

  it('blocks repeated submissions and restores affected slots on standalone profile failure', async () => {
    const deps = depsForLibrary();
    const pending = Promise.withResolvers<void>();
    vi.mocked(deps.persistModelProfiles).mockReturnValueOnce(pending.promise);
    const { result } = renderHook(() => useSettingsVendorState(deps));
    const library = result.current.modelLibrary;
    const summary = library.prepareRemoval([plain.id]);
    let removal!: Promise<boolean>;
    await act(async () => { removal = library.remove(summary); });
    expect(result.current.vendorBusy).toBe(true);
    expect(await library.remove(summary)).toBe(false);
    await act(async () => { pending.reject(new Error('write failed')); expect(await removal).toBe(false); });
    expect(deps.persistModelProfiles).toHaveBeenCalledTimes(1);
    expect(deps.persistAssignments).toHaveBeenLastCalledWith(deps.modelAssignments);
    expect(result.current.vendorBusy).toBe(false);
  });

  it('rejects the entire patch when one selected model requires image generation', async () => {
    const image = buildProfile('image', { model: 'gpt-image-1', isImageGeneration: true });
    const deps = createDeps({ vendors: [vendor], modelProfiles: [plain, image] });
    const { result } = renderHook(() => useSettingsVendorState(deps));
    await act(async () => {
      expect(await result.current.modelLibrary.update([plain.id, image.id], { isReasoning: true })).toBe(false);
    });
    expect(deps.persistModelProfiles).not.toHaveBeenCalled();
  });

  it('edits only eligible attributes and keeps custom data and identity intact', async () => {
    const deps = depsForLibrary();
    const { result } = renderHook(() => useSettingsVendorState(deps));
    const ids = deps.modelProfiles.map(p => p.id);
    await act(async () => { expect(await result.current.modelLibrary.update(ids, { temperature: 0, isReasoning: true })).toBe(true); });
    const saved = vi.mocked(deps.persistModelProfiles).mock.calls[0][0];
    expect(saved[0]).toMatchObject({ ...plain, temperature: 0, isReasoning: true, supportsReasoning: true });
    expect(saved[1]).toMatchObject({ ...disabled, temperature: 0, isReasoning: true });
    expect(saved.slice(2)).toEqual([preset, locked, other]);
    await act(async () => { await result.current.modelLibrary.update(ids, { isFavorite: true }); });
    const favorites = vi.mocked(deps.persistModelProfiles).mock.calls[1][0];
    expect(favorites.slice(0, 4).every(p => p.isFavorite)).toBe(true);
    expect(favorites.at(-1)).toEqual(other);
    await act(async () => { await result.current.modelLibrary.update(ids, { enabled: false }); });
    const paused = vi.mocked(deps.persistModelProfiles).mock.calls[2][0];
    expect(paused.slice(0, 4).every(p => !p.enabled && p.status === 'disabled')).toBe(true);
    expect(deps.persistAssignments).toHaveBeenCalledTimes(1);
  });
});
