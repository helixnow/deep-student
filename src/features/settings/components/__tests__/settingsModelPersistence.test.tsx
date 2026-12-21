import React, { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiConfig, ModelAssignments } from '@/types';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { createDefaultSystemConfig } from '../settingsConfigDefaults';
import { ModelsTab } from '../ModelsTab';
import { useSettingsConfig } from '../useSettingsConfig';
import { useSettingsConfigSources } from '../useSettingsConfigSources';
import { useSettingsVendorState } from '../useSettingsVendorState';
import type { UseSettingsConfigDeps } from '../hookDepsTypes';
import { resolveVoiceInputModelAssignment } from '@/voice-input/modelSelection';

const { invoke, getSetting } = vi.hoisted(() => {
  Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
  return { invoke: vi.fn(), getSetting: vi.fn() };
});

vi.mock('../DimensionManagement', () => ({ DimensionManagement: () => null }));
vi.mock('../OcrEngineCard', () => ({ OcrEngineCard: () => null }));
vi.mock('@/features/learning-hub/embeddingReadiness', () => ({
  useEmbeddingReadiness: () => 'ready', isVectorIndexUnavailable: () => false,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/utils/settingsApi', () => ({ getSetting, saveSetting: vi.fn(), saveSettings: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

const snapshot = { model2_config_id: 'old', translation_display_mode: 'aligned' } as ModelAssignments;
const chat: ApiConfig = {
  id: 'chat', name: 'Chat', model: 'example-chat', enabled: true, baseUrl: 'https://example.invalid',
  apiKey: '', modelAdapter: 'general', isEmbedding: false, isReranker: false, isReasoning: false, isMultimodal: false,
};
let assignments: ModelAssignments;
let apis: ApiConfig[];
const persistAssignments = vi.fn(async (next: ModelAssignments) => {
  assignments = { ...next };
  window.dispatchEvent(new CustomEvent('model_assignments_changed'));
});

function useSettingsModels() {
  const [config, setConfig] = useState(createDefaultSystemConfig);
  const sources = useSettingsConfigSources({
    config, setConfig, modelAssignments: snapshot, themeMode: 'light', themePalette: 'default',
  });
  const handlers = useSettingsConfig({
    config, setConfig, setLoading: vi.fn(), setExtra: vi.fn(), setActiveTab: vi.fn(),
    activeTab: 'models', modelAssignments: snapshot, vendors: [], modelProfiles: [],
    resolvedApiConfigs: [], refreshVendors: undefined, refreshProfiles: undefined,
    refreshApiConfigsFromBackend: vi.fn(), persistAssignments, saving: false, setSaving: vi.fn(),
    loading: false, updateIndicatorRaf: vi.fn(), t: ((key: string) => key) as UseSettingsConfigDeps['t'],
  });
  return { config, setConfig, sources, ...handlers };
}

function useVendorEditor(persistModelProfiles = vi.fn()) {
  return useSettingsVendorState({
    resolvedApiConfigs: apis, vendorLoading: false, vendorSaving: false, vendors: [], modelProfiles: [],
    config: createDefaultSystemConfig(), modelAssignments: snapshot, activeTab: 'apis', loading: false,
    t: ((key: string) => key) as UseSettingsConfigDeps['t'],
    persistAssignments, persistModelProfiles, upsertModelProfile: vi.fn(), deleteModelProfile: vi.fn(),
    upsertVendor: vi.fn(), deleteVendorById: vi.fn(), refreshVendors: undefined, refreshProfiles: undefined,
    refreshApiConfigsFromBackend: vi.fn(), isSmallScreen: false, setScreenPosition: vi.fn(),
    setRightPanelType: vi.fn(), closeRightPanel: vi.fn(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getSetting.mockReset().mockResolvedValue(null);
  assignments = { ...snapshot, review_analysis_model_config_id: 'saved-elsewhere' };
  apis = [chat, { ...chat, id: 'translate' }, { ...chat, id: 'speech', model: 'whisper-1', isAudioTranscription: true }];
  invoke.mockReset().mockImplementation(async (cmd: string) => {
    if (cmd === 'get_model_assignments') return { ...assignments };
    if (cmd === 'get_api_configurations') return apis;
    throw new Error('Unexpected command ' + cmd);
  });
});

describe('settings model persistence against an isolated command store', () => {
  it('merges a batch preset with the latest values in unassigned slots after a delayed manual save', async () => {
    const manual = renderHook(useSettingsModels);
    const preset = renderHook(() => useVendorEditor());
    const first = deferred<void>();
    persistAssignments.mockImplementationOnce(async next => {
      await first.promise;
      assignments = next;
    });
    let save!: Promise<ModelAssignments>;
    let apply!: Promise<void>;
    await act(async () => { save = manual.result.current.saveSingleAssignmentField('translation_display_mode', 'streaming'); });
    await act(async () => {
      apply = preset.result.current.handleApplyPreset({ ...snapshot, model2_config_id: 'chat', translation_display_mode: null });
    });
    const pending = persistAssignments.mock.calls.length;
    await act(async () => { first.resolve(); await Promise.all([save, apply]); });
    expect(pending).toBe(1);
    expect(assignments).toMatchObject({
      model2_config_id: 'chat', translation_display_mode: 'streaming', review_analysis_model_config_id: 'saved-elsewhere',
    });
  });

  it('restores only untouched references after an intervening choice and failed profile removal', async () => {
    assignments = { ...assignments, translation_model_config_id: 'old' };
    const failure = vi.fn(async () => {
      assignments = { ...assignments, translation_model_config_id: 'translate' };
      throw new Error('profile write failed');
    });
    const { result } = renderHook(() => useVendorEditor(failure));
    act(() => result.current.handleDeleteModelProfile({ ...chat, id: 'old', label: 'Old', vendorId: 'one' }));
    await act(async () => result.current.confirmDeleteModelProfile());
    expect(persistAssignments).toHaveBeenCalledTimes(2);
    expect(assignments).toMatchObject({
      model2_config_id: 'old', translation_model_config_id: 'translate', review_analysis_model_config_id: 'saved-elsewhere',
    });
  });

  it('serializes whole-object writes and preserves values that changed outside this render', async () => {
    const { result, unmount } = renderHook(useSettingsModels);
    const first = deferred<void>();
    persistAssignments.mockImplementationOnce(async next => {
      await first.promise;
      assignments = next;
      window.dispatchEvent(new CustomEvent('model_assignments_changed'));
    });
    let writes!: Promise<ModelAssignments[]>;
    await act(async () => {
      const save = result.current.saveSingleAssignmentField;
      writes = Promise.all([
        save('model2_config_id', 'chat'),
        save('translation_model_config_id', 'translate'),
        save('translation_display_mode', 'streaming'),
        save('voice_input_asr_model_config_id', 'speech'),
      ]);
    });
    const pendingCount = persistAssignments.mock.calls.length;
    await act(async () => { first.resolve(); await writes; });
    expect(pendingCount).toBe(1);
    expect(assignments).toMatchObject({
      model2_config_id: 'chat', translation_model_config_id: 'translate', translation_display_mode: 'streaming',
      voice_input_asr_model_config_id: 'speech', review_analysis_model_config_id: 'saved-elsewhere',
    });
    unmount();
    const reopen = renderHook(useSettingsModels);
    await act(async () => { await reopen.result.current.loadConfig(); });
    const shown = reopen.result.current.config;
    expect(shown).toMatchObject({ model2ConfigId: 'chat', translation_model_config_id: 'translate', translation_display_mode: 'streaming' });
    expect(resolveVoiceInputModelAssignment(shown, shown.apiConfigs)).toMatchObject({ configId: 'speech', status: 'ready' });
  });

  it('does not overwrite other assignments when a read fails, and allows a retry after rejected writes', async () => {
    const { result } = renderHook(useSettingsModels);
    await act(async () => { await result.current.loadConfig(); });
    invoke.mockRejectedValueOnce(new Error('read failed'));
    const save = result.current.saveSingleAssignmentField;
    await expect(save('translation_display_mode', 'streaming')).rejects.toThrow('read failed');
    expect(persistAssignments).not.toHaveBeenCalled();
    persistAssignments.mockRejectedValueOnce(new Error('write failed'));
    await expect(save('translation_display_mode', 'streaming')).rejects.toThrow('write failed');
    expect(assignments.translation_display_mode).toBe('aligned');
    await act(async () => { await save('translation_display_mode', 'streaming'); });
    expect(assignments).toMatchObject({ translation_display_mode: 'streaming', review_analysis_model_config_id: 'saved-elsewhere' });
    expect(showGlobalNotification).toHaveBeenCalledTimes(2);
  });

  it('ignores late initial reads and stale change events without dropping newer names or assignments', async () => {
    const slowSettings = deferred<string>();
    getSetting.mockReturnValueOnce(slowSettings.promise);
    const { result } = renderHook(useSettingsModels);
    let loading!: Promise<void>;
    await act(async () => { loading = result.current.loadConfig(); });
    const oldAssignments = deferred<ModelAssignments>();
    const oldApis = deferred<ApiConfig[]>();
    invoke.mockImplementationOnce(() => oldAssignments.promise).mockImplementationOnce(() => oldApis.promise);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('model_assignments_changed'));
      window.dispatchEvent(new CustomEvent('api_configurations_changed'));
    });
    assignments = { ...assignments, model2_config_id: chat.id };
    apis = [{ ...chat, name: 'Renamed' }];
    await act(async () => {
      window.dispatchEvent(new CustomEvent('model_assignments_changed'));
      window.dispatchEvent(new CustomEvent('api_configurations_changed'));
    });
    await waitFor(() => expect(result.current.config.model2ConfigId).toBe(chat.id));
    await act(async () => {
      oldAssignments.resolve(snapshot);
      oldApis.resolve([chat]);
      slowSettings.resolve('true');
      await loading;
    });
    expect(result.current.config.model2ConfigId).toBe('chat');
    expect(result.current.config.apiConfigs[0]?.name).toBe('Renamed');
  });

  it('refreshes capability-only edits and keeps the last catalog on read failure', async () => {
    const { result } = renderHook(useSettingsModels);
    await act(async () => { await result.current.loadConfig(); });
    const refresh = () => act(async () => { window.dispatchEvent(new CustomEvent('api_configurations_changed')); });
    apis = apis.map(api => ({ ...api, isMultimodal: true, isReranker: true }));
    await refresh();
    expect(result.current.config.apiConfigs[0]).toMatchObject({ isMultimodal: true, isReranker: true });
    invoke.mockRejectedValueOnce(new Error('offline'));
    await refresh();
    expect(result.current.config.apiConfigs).toEqual(apis);
    apis = [];
    await refresh();
    expect(result.current.config.apiConfigs).toEqual([]);
  });
});

function AssignmentPanel() {
  const { config, setConfig, sources, saveSingleAssignmentField } = useSettingsModels();
  return (
    <ModelsTab
      config={config}
      setConfig={setConfig}
      apiConfigs={config.apiConfigs}
      getAllEnabledApis={() => config.apiConfigs.filter(api => !api.isAudioTranscription)}
      toUnifiedModelInfo={models => models.map(api => ({ ...api, isDisabled: !api.enabled }))}
      getAsrApis={() => config.apiConfigs.filter(api => api.isAudioTranscription)}
      getRerankerApis={() => []}
      getEmbeddingApis={() => []}
      getImageGenerationApis={() => []}
      saveSingleAssignmentField={saveSingleAssignmentField}
      modelLoadState={sources.modelLoadState}
      retryModels={sources.retryModels}
    />
  );
}

describe('assignment selector interaction', () => {
  it('can reach search by keyboard, cancel, then select and reopen without losing other slots', async () => {
    const user = userEvent.setup();
    apis = [{ ...chat, name: 'Available Chat' }];
    const view = render(<AssignmentPanel />);
    const core = await screen.findByTestId('core-study-models-section');
    const trigger = within(core).getAllByRole('button')[0]!;
    expect(trigger).toHaveTextContent('old');
    trigger.focus();
    await user.keyboard('{Enter}');
    const search = await screen.findByRole('searchbox');
    await user.tab();
    expect(search).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    expect(persistAssignments).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    const popup = await screen.findByRole('dialog');
    const choice = within(popup).getByRole('button', { name: /Available Chat/ });
    await user.click(choice);
    await waitFor(() => expect(trigger).toHaveTextContent('Available Chat'));
    expect(assignments.review_analysis_model_config_id).toBe('saved-elsewhere');
    view.unmount();
    render(<AssignmentPanel />);
    const reopened = await screen.findByTestId('core-study-models-section');
    expect(within(reopened).getAllByRole('button')[0]).toHaveTextContent('Available Chat');
  });

  it('separates load errors from an empty catalog and offers an in-place retry', async () => {
    const user = userEvent.setup();
    invoke.mockRejectedValueOnce(new Error('offline'));
    apis = [];
    render(<AssignmentPanel />);
    const alert = await screen.findByRole('alert');
    await user.click(within(alert).getByRole('button'));
    await screen.findByTestId('core-study-models-section');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/API/);
    expect(persistAssignments).not.toHaveBeenCalled();
  });

  it.each(['deleted', 'disabled', 'incompatible'])('rejects a %s choice before writing, but still allows clearing', async change => {
    const { result } = renderHook(useSettingsModels);
    await act(async () => { await result.current.loadConfig(); });
    apis = change === 'deleted' ? [] : [{ ...chat, enabled: change !== 'disabled', isEmbedding: change === 'incompatible' }];
    const save = result.current.saveSingleAssignmentField;
    await expect(save('model2_config_id', chat.id)).rejects.toThrow();
    expect(persistAssignments).not.toHaveBeenCalled();
    await act(async () => { await save('model2_config_id', null); });
    expect(assignments.model2_config_id).toBeNull();
    expect(assignments.review_analysis_model_config_id).toBe('saved-elsewhere');
  });
});
