import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UiKernel } from '@/ui-kernel/kernel';
import { UiKernelProvider } from '@/ui-kernel/react';
import settingsPlugin from '@/ui-plugins/official/settings';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import { MobileHeaderProvider, MobileLayoutProvider, useSetMobileHeaderActiveView } from '@/components/layout';
import common from '@/locales/en-US/common.json';
import settings from '@/locales/en-US/settings.json';
import type { ModelProfile, VendorConfig } from '@/types';
import { Settings } from '../Settings';

const { invoke, notify, viewport } = vi.hoisted(() => {
  Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
  return { invoke: vi.fn(), notify: vi.fn(), viewport: { small: false } };
});

vi.mock('react-i18next', async original => {
  const translations = new Map<string, ReturnType<typeof i18next.getFixedT>>();
  return {
    ...await original<typeof import('react-i18next')>(),
    useTranslation: (ns?: string | string[]) => {
      const key = [ns].flat().join('|');
      if (!translations.has(key)) translations.set(key, i18n.getFixedT(null, ns ?? 'common'));
      return { i18n, t: translations.get(key) };
    },
  };
});
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke,
}));
vi.mock('@/components/UnifiedNotification', async (original) => ({
  ...await original<typeof import('@/components/UnifiedNotification')>(), showGlobalNotification: notify,
}));
vi.mock('@/hooks/useBreakpoint', async (original) => ({
  ...await original<typeof import('@/hooks/useBreakpoint')>(),
  useBreakpoint: () => ({ isSmallScreen: viewport.small, isMobile: viewport.small, isXl: !viewport.small }),
  useIsMobile: () => viewport.small,
}));
vi.mock('@/features/chat/readiness/autoAssignModel', () => ({ autoAssignAllModels: async () => ({ assigned: false }) }));
vi.mock('../../byok', () => ({ QuickByokProvisionerCard: () => null }));
vi.mock('../DimensionManagement', () => ({ DimensionManagement: () => null }));
vi.mock('../OcrEngineCard', () => ({ OcrEngineCard: () => null }));
vi.mock('@/features/learning-hub/embeddingReadiness', () => ({
  useEmbeddingReadiness: () => 'ready', isVectorIndexUnavailable: () => false,
}));

const providers: VendorConfig[] = ['Alpha', 'Beta'].map(name => ({
  id: name, name, providerType: 'custom', baseUrl: 'https://example.invalid/v1', authMode: 'none', apiKey: '',
}));

let kernel: UiKernel;
let vendors: VendorConfig[];
let profiles: ModelProfile[];
const readVendors = vi.fn<() => Promise<VendorConfig[]>>();
const readCatalog = vi.fn<() => Promise<unknown[]>>();
const testConnection = vi.fn();
const saveVendors = vi.fn<(next: VendorConfig[]) => Promise<void>>();
const saveProfiles = vi.fn<(next: ModelProfile[]) => Promise<void>>();
const i18n = i18next.createInstance();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { resolve, promise };
}

beforeEach(async () => {
  viewport.small = false;
  testConnection.mockReset();
  vendors = providers;
  profiles = [];
  notify.mockClear();
  readVendors.mockReset().mockImplementation(async () => vendors);
  readCatalog.mockReset().mockResolvedValue([]);
  saveVendors.mockReset().mockImplementation(async next => { vendors = next; });
  saveProfiles.mockReset().mockImplementation(async next => { profiles = next; });
  invoke.mockReset().mockImplementation(async (cmd: string, args) => {
    switch (cmd) {
      case 'get_vendor_configs': return readVendors();
      case 'get_model_profiles': return profiles;
      case 'get_model_assignments': return {};
      case 'get_api_configurations': return readCatalog();
      case 'test_api_connection': return testConnection(args);
      case 'save_vendor_configs': return saveVendors(args.configs);
      case 'save_model_profiles': return saveProfiles(args.profiles);
      default: return null;
    }
  });
  if (!i18n.isInitialized) {
    await i18n.init({ lng: 'en-US', resources: { 'en-US': { common, settings } }, defaultNS: 'common' });
  }
  kernel = new UiKernel();
  await kernel.install(settingsPlugin, { origin: 'builtin' });
  useSettingsShellStore.setState({ activeTab: 'apis' });
});

afterEach(async () => {
  cleanup();
  await kernel.dispose();
  useSettingsShellStore.setState(useSettingsShellStore.getInitialState(), true);
});

function ActiveSettings() {
  const setActive = useSetMobileHeaderActiveView();
  React.useLayoutEffect(() => setActive('settings'), [setActive]);
  return <Settings onBack={vi.fn()} isActive embeddedInWorkbench={!viewport.small} />;
}

function openSettings() {
  return render(
    <UiKernelProvider kernel={kernel}>
      <MobileLayoutProvider>
        <MobileHeaderProvider>
          <ActiveSettings />
        </MobileHeaderProvider>
      </MobileLayoutProvider>
    </UiKernelProvider>
  );
}

const switchTo = (tab: string) => act(() => useSettingsShellStore.getState().setActiveTab(tab));
const addModel = async () => fireEvent.click(await screen.findByRole('button', { name: 'Add Model' }, { timeout: 4000 }));
const provider = (id: string) => screen.getByTestId('vendor-icon-' + id).closest('[role="button"]') as HTMLElement;
const submit = () => document.querySelector<HTMLButtonElement>('form button[type=submit]')!;
const model = () => screen.getByLabelText(common.api_config_modal.model_name);
const edit = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

describe('model sections mounted through the official settings plugin', () => {
  it('distinguishes a failed read and an in-flight retry from a confirmed empty account list', async () => {
    const retry = deferred<VendorConfig[]>();
    readVendors.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(retry.promise);
    openSettings();
    const alert = await screen.findByRole('alert', {}, { timeout: 4000 });
    expect(screen.queryByText('No providers yet')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(screen.queryByRole('button', { name: 'Add Provider' })).toBeNull();
    expect(document.querySelector('[aria-busy="true"]')).toBeTruthy();
    await act(async () => retry.resolve([]));
    expect(await screen.findByText('No providers yet')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Add Provider' })).toBeEnabled();
  });

  it('retries the model catalog separately from providers, even across rapid tab changes', async () => {
    readCatalog.mockRejectedValueOnce(new Error('offline'));
    openSettings();
    await screen.findByTestId('vendor-icon-Alpha', {}, { timeout: 4000 });
    switchTo('models');
    const alert = await screen.findByRole('alert', {}, { timeout: 4000 });
    const pending = deferred<unknown[]>();
    readCatalog.mockReturnValueOnce(pending.promise);
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    switchTo('apis');
    await screen.findByTestId('vendor-icon-Alpha');
    switchTo('models');
    await act(async () => pending.resolve([]));
    await waitFor(() => expect(screen.getByText(settings.api.no_apis_available)).toBeVisible());
    expect(readVendors).toHaveBeenCalledOnce();
    expect(readCatalog).toHaveBeenCalledTimes(2);
  });

  it('restores unsubmitted model input and the advanced parameter draft when revisiting API settings', async () => {
    openSettings();
    await addModel();
    edit(screen.getByDisplayValue('Alpha Model'), 'Unsubmitted');
    fireEvent.click(screen.getByRole('tab', { name: settings.api.modal.advanced_settings }));
    edit(screen.getByRole('spinbutton', { name: settings.api.modal.fields.temperature }), '0.13');
    switchTo('models');
    await screen.findByTestId('specialized-models-toggle', {}, { timeout: 4000 });
    switchTo('apis');
    await screen.findByTestId('vendor-icon-Alpha');
    await waitFor(() => {
      const temperature = screen.getByRole('spinbutton', { name: settings.api.modal.fields.temperature });
      expect(temperature).toHaveValue(0.13);
      expect(temperature).toBeVisible();
    });
    fireEvent.click(screen.getByRole('tab', { name: settings.api.modal.basic_info }));
    expect(screen.getByDisplayValue('Unsubmitted')).toBeVisible();
    expect(saveProfiles).not.toHaveBeenCalled();
  });

  it('keeps independent new-model drafts while changing providers by keyboard and pointer', async () => {
    const user = userEvent.setup();
    openSettings();
    await addModel();
    edit(screen.getByDisplayValue('Alpha Model'), 'Draft A');
    provider('Beta').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByDisplayValue('Draft A')).toBeNull());
    await addModel();
    edit(screen.getByDisplayValue('Beta Model'), 'Draft B');
    fireEvent.click(provider('Alpha'));
    expect(await screen.findByDisplayValue('Draft A')).toBeVisible();
    fireEvent.click(provider('Beta'));
    expect(screen.getByDisplayValue('Draft B')).toBeVisible();
    expect(saveProfiles).not.toHaveBeenCalled();
  });

  it('does not start keyboard sorting when Enter selects a provider', async () => {
    const user = userEvent.setup();
    openSettings();
    await screen.findByTestId('vendor-icon-Beta', {}, { timeout: 4000 });
    const beta = provider('Beta');
    beta.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('heading', { name: 'Beta' })).toBeVisible();
    expect(beta).not.toHaveAttribute('aria-pressed', 'true');
    expect(beta).toHaveAttribute('aria-current', 'true');
    expect(saveVendors).not.toHaveBeenCalled();
  });

  it('retains the draft, reports a rejected write in the editor and retries once', async () => {
    const pending = deferred<void>();
    saveProfiles.mockImplementationOnce(async () => { await pending.promise; throw new Error('offline'); });
    openSettings();
    await addModel();
    edit(model(), 'draft-chat');
    fireEvent.click(submit());
    fireEvent.click(submit());
    await waitFor(() => expect(saveProfiles).toHaveBeenCalledOnce());
    expect(submit()).toBeDisabled();
    expect(submit().form).toHaveAttribute('aria-busy', 'true');
    await act(async () => pending.resolve());
    expect(screen.getByRole('alert')).toHaveTextContent(settings.api.model_save_failed);
    expect(model()).toHaveValue('draft-chat');
    expect(notify).not.toHaveBeenCalledWith('success', expect.anything());
    fireEvent.click(submit());
    await waitFor(() => expect(saveProfiles).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText('draft-chat')).toBeVisible());
    expect(profiles).toMatchObject([{ model: 'draft-chat', vendorId: 'Alpha' }]);
    expect(notify).toHaveBeenCalledWith('success', common.config_saved);
  });

  it('retains input but disables committing against a stale directory while providers reload', async () => {
    const pending = deferred<VendorConfig[]>();
    openSettings();
    await addModel();
    edit(model(), 'still-drafting');
    readVendors.mockReturnValueOnce(pending.promise);
    act(() => { window.dispatchEvent(new CustomEvent('api_configurations_changed')); });
    expect(model()).toHaveValue('still-drafting');
    expect(submit()).toBeDisabled();
    fireEvent.submit(submit().form!);
    expect(saveProfiles).not.toHaveBeenCalled();
    await act(async () => pending.resolve(providers));
    expect(submit()).toBeEnabled();
    expect(model()).toHaveValue('still-drafting');
  });

  it('saves against the latest profiles after another client wrote while the editor was open', async () => {
    openSettings();
    await addModel();
    edit(model(), 'local-chat');
    profiles = [{ vendorId: 'Beta', id: 'other', model: 'new-remote', label: 'Remote', enabled: true } as ModelProfile];
    fireEvent.click(submit());
    await waitFor(() => expect(saveProfiles).toHaveBeenCalledOnce());
    expect(profiles.map(p => p.model)).toEqual(['new-remote', 'local-chat']);
  });

  it('keeps peer tuning and legacy fields on rename, but blocks two different renames', async () => {
    const original = {
      vendorId: 'Alpha', id: 'old', model: 'old', label: 'Original', enabled: true,
      modelAdapter: 'general', temperature: 0.63, reasoningMode: 'off', contextWindow: 512,
      reasoningEffort: 'auto', enableThinking: false, isReasoning: true, supportsReasoning: true,
      isMultimodal: false, isEmbedding: false, isReranker: false,
    };
    profiles = [original];
    openSettings();
    const begin = async (label: string, next: string) => {
      const group = await screen.findByRole('group', { name: label }, { timeout: 4000 });
      const trigger = within(group).getByTitle(common.actions.edit);
      fireEvent.click(trigger);
      edit(await screen.findByDisplayValue(label), next);
      return trigger;
    };
    await begin('Original', 'Renamed');
    profiles = [{ ...original, temperature: 0.19 }];
    fireEvent.click(submit());
    await waitFor(() => expect(profiles).toEqual([{ ...original, label: 'Renamed', temperature: 0.19 }]));
    const trigger = await begin('Renamed', 'My draft');
    profiles = [{ ...profiles[0], label: 'Peer' }];
    fireEvent.click(submit());
    expect(await screen.findByRole('alert')).toHaveTextContent(settings.api.model_save_conflict);
    expect(screen.getByDisplayValue('My draft')).toBeVisible();
    expect(saveProfiles).toHaveBeenCalledOnce();
    await userEvent.setup().click(screen.getByRole('button', { name: common.actions.cancel }));
    expect(await screen.findByRole('group', { name: 'Peer' })).toBeVisible();
    expect(trigger).toHaveFocus();
  });

  it('associates the reasoning controls with their visible labels and saves an explicit toggle', async () => {
    profiles = [{
      vendorId: 'Alpha', id: 'old', model: 'old', label: 'Original', enabled: true,
      modelAdapter: 'general', isReasoning: true, supportsReasoning: true, enableThinking: false,
      isMultimodal: false, isEmbedding: false, isReranker: false,
    }];
    openSettings();
    const group = await screen.findByRole('group', { name: 'Original' }, { timeout: 4000 });
    const user = userEvent.setup();
    await user.click(within(group).getByTitle(common.actions.edit));
    const reasoning = settings.api.modal.reasoning;
    await user.click(await screen.findByRole('tab', { name: reasoning.title }));
    const toggle = screen.getByRole('switch', { name: reasoning.enable_thinking });
    expect(toggle).not.toBeChecked();
    await user.click(screen.getByText(reasoning.enable_thinking));
    expect(toggle).toBeChecked();
    await user.click(submit());
    await waitFor(() => expect(profiles[0].enableThinking).toBe(true));
  });

  it('does not start saving after the window closes during validation', async () => {
    const view = openSettings();
    await addModel();
    edit(model(), 'pending');
    const pending = deferred<VendorConfig[]>();
    readVendors.mockReturnValueOnce(pending.promise);
    fireEvent.click(submit());
    expect(submit().form).toHaveAttribute('aria-busy', 'true');
    view.unmount();
    await act(async () => pending.resolve(providers));
    expect(saveProfiles).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalledWith('success', expect.anything());
  });

  async function openAliasMerge() {
    const source = {
      vendorId: 'Alpha', id: 'source', model: 'chat', label: 'Original', enabled: true,
      modelAdapter: 'general', isReasoning: false, isMultimodal: false, isEmbedding: false, isReranker: false,
    };
    profiles = [source, { ...source, id: 'target', label: 'Existing' }];
    const view = openSettings();
    const group = await screen.findByRole('group', { name: source.label }, { timeout: 4000 });
    fireEvent.click(within(group).getByTitle(common.actions.edit));
    edit(await screen.findByDisplayValue(source.label), 'Existing');
    return view;
  }

  it.each(['close', 'switch'])('cancels an alias merge on %s during the assignment read', async action => {
    const view = await openAliasMerge();
    const pending = deferred<{ model2_config_id: string }>();
    const host = invoke.getMockImplementation()!;
    const read = vi.fn(() => pending.promise);
    invoke.mockImplementation((command, args) => command === 'get_model_assignments' ? read() : host(command, args));
    fireEvent.click(submit());
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    if (action === 'close') view.unmount();
    else fireEvent.click(provider('Beta'));
    await act(async () => pending.resolve({ model2_config_id: 'source' }));
    expect(invoke).not.toHaveBeenCalledWith('save_model_assignments', expect.anything());
    expect(saveProfiles).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalledWith('success', expect.anything());
  });

  it.each([true, false])('finishes an alias merge after the assignment write starts even if closed (saved: %s)', async saved => {
    const view = await openAliasMerge();
    const pending = deferred<void>();
    let assigned = 'source';
    const host = invoke.getMockImplementation()!;
    const write = vi.fn(async (id: string) => {
      await pending.promise;
      assigned = id;
    });
    invoke.mockImplementation((command, args) => {
      if (command === 'get_model_assignments') return Promise.resolve({ model2_config_id: assigned });
      if (command === 'save_model_assignments') return write(args.assignments.model2_config_id);
      return host(command, args);
    });
    if (!saved) saveProfiles.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(submit());
    await waitFor(() => expect(write).toHaveBeenCalledWith('target'));
    view.unmount();
    await act(async () => pending.resolve());
    expect(saveProfiles).toHaveBeenCalledOnce();
    expect(assigned).toBe(saved ? 'target' : 'source');
    expect(profiles.map(p => p.id)).toEqual(saved ? ['target'] : ['source', 'target']);
  });

  it('does not clear assignments separately before disabling a model on the host', async () => {
    profiles = [{
      vendorId: 'Alpha', id: 'assigned', model: 'old', label: 'Assigned', enabled: true,
      modelAdapter: 'general', isReasoning: false, isMultimodal: false, isEmbedding: false, isReranker: false,
    }];
    const host = invoke.getMockImplementation()!;
    invoke.mockImplementation((command, args) => command === 'get_model_assignments'
      ? Promise.resolve({ model2_config_id: 'assigned' }) : host(command, args));
    saveProfiles.mockRejectedValueOnce(new Error('offline'));
    openSettings();
    const toggle = await screen.findByRole('switch', { name: 'Assigned' }, { timeout: 4000 });
    await userEvent.setup().click(toggle);
    await waitFor(() => expect(saveProfiles).toHaveBeenCalledOnce());
    expect(toggle).toBeChecked();
    expect(invoke.mock.calls.some(([command]) => command === 'save_model_assignments')).toBe(false);
  });

  it('keeps a provider selected and its second edit open when an earlier save resolves', async () => {
    vendors = providers.map(vendor => ({ ...vendor, authMode: 'api_key' }));
    const pending = deferred<void>();
    saveVendors.mockImplementationOnce(async next => { await pending.promise; vendors = next; });
    openSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }, { timeout: 4000 }));
    edit(screen.getByDisplayValue('Alpha'), 'Revised');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveVendors).toHaveBeenCalledOnce());
    fireEvent.click(provider('Beta'));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    edit(screen.getByDisplayValue('Beta'), 'Beta draft');
    await act(async () => pending.resolve());
    expect(screen.getByRole('heading', { name: 'Beta' })).toBeVisible();
    expect(screen.getByDisplayValue('Beta draft')).toBeVisible();
    expect(saveVendors).toHaveBeenCalledOnce();
  });

  it('changes capabilities from the keyboard and restores them after switching providers', async () => {
    const user = userEvent.setup();
    openSettings();
    await addModel();
    fireEvent.click(screen.getByRole('tab', { name: settings.api.modal.capabilities.title }));
    const name = settings.api.modal.capabilities.multimodal.title;
    const option = screen.getByRole('button', { name });
    expect(option).toHaveAttribute('aria-pressed', 'false');
    option.focus();
    await user.keyboard(' ');
    expect(option).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(provider('Beta'));
    fireEvent.click(provider('Alpha'));
    expect(await screen.findByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
    expect(saveProfiles).not.toHaveBeenCalled();
  });

  it('routes validation to the missing model field from another editor tab', async () => {
    openSettings();
    await addModel();
    fireEvent.click(screen.getByRole('tab', { name: settings.api.modal.advanced_settings }));
    fireEvent.click(submit());
    await waitFor(() => expect(model()).toHaveFocus());
    expect(notify).toHaveBeenCalledWith('warning', common.model_name_required);
    expect(saveProfiles).not.toHaveBeenCalled();
  });

  it('ignores a late connection test after changing model and offers a working retry', async () => {
    const pending = deferred<{ ok: boolean; latencyMs: number }>();
    testConnection.mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ ok: true, latencyMs: 12 });
    openSettings();
    await addModel();
    edit(model(), 'first');
    const test = screen.getByRole('button', { name: settings.api.modal.test_connection });
    fireEvent.click(test);
    edit(model(), 'second');
    await act(async () => pending.resolve({ ok: true, latencyMs: 650 }));
    expect(screen.queryByText('650 ms')).toBeNull();
    expect(notify.mock.calls.some(([type]) => type === 'success')).toBe(false);
    fireEvent.click(test);
    expect(await screen.findByText(settings.api.modal.test_connection_failed_short)).toBeVisible();
    fireEvent.click(test);
    expect(await screen.findByText('12 ms')).toBeVisible();
    expect(testConnection.mock.calls.map(([args]) => args.model)).toEqual(['first', 'second', 'second']);
  });

  it('does not reuse the cancelled form on immediate reopen, or persist it after the window closes', async () => {
    const view = openSettings();
    await addModel();
    edit(model(), 'cancelled');
    fireEvent.click(screen.getByRole('button', { name: common.actions.cancel }));
    await addModel();
    expect(model()).toHaveValue('');
    edit(model(), 'uncommitted');
    view.unmount();
    openSettings();
    await addModel();
    expect(model()).toHaveValue('');
    expect(saveProfiles).not.toHaveBeenCalled();
  });

  it('uses only this settings instance for mobile header submit and keeps the panel for a retry', async () => {
    viewport.small = true;
    const { container } = openSettings();
    const categories = await waitFor(() => {
      const target = container.querySelector<HTMLElement>('[data-settings-category-list]');
      expect(target).toBeTruthy();
      return target!;
    });
    fireEvent.click(within(categories).getAllByRole('button')[0]);
    await screen.findByTestId('vendor-icon-Alpha', {}, { timeout: 4000 });
    fireEvent.click(provider('Alpha'));
    await addModel();
    const input = await screen.findByLabelText(common.api_config_modal.model_name);
    edit(input, 'mobile-chat');
    const previous = document.createElement('form');
    previous.id = 'settings-model-editor-form';
    const staleSubmit = vi.fn((event: Event) => event.preventDefault());
    previous.onsubmit = staleSubmit;
    container.prepend(previous);
    const header = container.querySelector<HTMLElement>('[data-mobile-shell="header"]')!;
    const save = await within(header).findByRole('button', { name: settings.a11y.save });
    saveProfiles.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(save);
    expect(staleSubmit).not.toHaveBeenCalled();
    expect(await screen.findByText(settings.api.model_save_failed)).toBeVisible();
    expect(input).toHaveValue('mobile-chat');
    fireEvent.click(save);
    await waitFor(() => expect(profiles.map(p => p.model)).toEqual(['mobile-chat']));
    await waitFor(() => expect(screen.queryByDisplayValue('mobile-chat')).toBeNull());
    const group = await screen.findByRole('group', { name: profiles[0].label });
    const trigger = within(group).getByTitle(common.actions.edit);
    const user = userEvent.setup();
    await user.click(trigger);
    await screen.findByDisplayValue('mobile-chat');
    await user.click(within(header).getByRole('button', { name: common.mobile_header.back }));
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('does not clear a second provider test or announce the first result in its place', async () => {
    const first = deferred<{ ok: boolean }>();
    const second = deferred<{ ok: boolean }>();
    profiles = providers.map(({ id }) => ({
      vendorId: id, id: 'model-' + id, model: id + '-chat', label: id + ' test', enabled: true, modelAdapter: 'general',
    } as ModelProfile));
    testConnection.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    openSettings();
    const test = () => screen.getByTitle(settings.api_config.test_button);
    fireEvent.click(await screen.findByTitle(settings.api_config.test_button, {}, { timeout: 4000 }));
    fireEvent.click(provider('Beta'));
    fireEvent.click(test());
    expect(test()).toBeDisabled();
    await act(async () => first.resolve({ ok: true }));
    expect(test()).toBeDisabled();
    expect(notify.mock.calls.some(([type]) => type === 'success')).toBe(false);
    await act(async () => second.resolve({ ok: false }));
    expect(test()).toBeEnabled();
    expect(notify.mock.calls.at(-1)?.[0]).toBe('error');
  });

  it('does not recreate an account or discard the draft if a provider disappeared during editing', async () => {
    openSettings();
    await addModel();
    edit(model(), 'orphan');
    vendors = [providers[1]];
    fireEvent.click(submit());
    await waitFor(() => expect(notify).toHaveBeenCalledWith('error', expect.any(String)));
    expect(saveProfiles).not.toHaveBeenCalled();
    expect(saveVendors).not.toHaveBeenCalled();
    expect(model()).toHaveValue('orphan');
  });

  it('offers refresh for a failed reload without dropping a draft and recovers on reconnect', async () => {
    openSettings();
    await addModel();
    edit(model(), 'keep-this');
    readVendors.mockRejectedValueOnce(new Error('disconnected'));
    await act(async () => { window.dispatchEvent(new CustomEvent('api_configurations_changed')); });
    expect(screen.getByRole('button', { name: common.refresh })).toBeEnabled();
    expect(model()).toHaveValue('keep-this');
    const latest = { ...providers[1], name: 'New Beta' };
    vendors = [providers[0], latest];
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(provider('Beta')).toHaveTextContent('New Beta');
    expect(screen.queryByRole('button', { name: common.refresh })).toBeNull();
    expect(model()).toHaveValue('keep-this');
    expect(saveProfiles).not.toHaveBeenCalled();
  });

  it('retries a failed model catalog on reconnect without remounting the settings window', async () => {
    readCatalog.mockRejectedValueOnce(new Error('offline'));
    useSettingsShellStore.setState({ activeTab: 'models' });
    openSettings();
    await screen.findByRole('alert', {}, { timeout: 4000 });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(await screen.findByText(settings.api.no_apis_available)).toBeVisible();
    expect(readCatalog).toHaveBeenCalledTimes(2);
  });

  it('reports a failed address edit in place and clears stale feedback when the input changes', async () => {
    const user = userEvent.setup();
    saveVendors.mockRejectedValueOnce(new Error('offline'));
    openSettings();
    const summary = await screen.findByText(providers[0].baseUrl, {}, { timeout: 4000 });
    fireEvent.click(summary);
    const address = await screen.findByLabelText(settings.vendor_panel.base_url);
    const next = 'https://example.invalid/v2';
    address.focus();
    edit(address, next);
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(settings.vendor_panel.base_url_save_failed);
    expect(address).toHaveValue(next);
    address.focus();
    edit(address, next + '/api');
    expect(screen.queryByRole('alert')).toBeNull();
    await user.keyboard('{Enter}');
    expect(await screen.findByText(common.config_saved)).toBeVisible();
    expect(vendors.find(item => item.id === 'Alpha')?.baseUrl).toBe(next + '/api');
    expect(saveVendors).toHaveBeenCalledTimes(2);
  });

  it('does not announce a connection success after cancelling during the exit animation', async () => {
    const pending = deferred<{ ok: boolean; latencyMs: number }>();
    testConnection.mockReturnValueOnce(pending.promise);
    openSettings();
    await addModel();
    edit(model(), 'testing');
    fireEvent.click(screen.getByRole('button', { name: settings.api.modal.test_connection }));
    fireEvent.click(screen.getByRole('button', { name: common.actions.cancel }));
    await act(async () => pending.resolve({ ok: true, latencyMs: 20 }));
    expect(notify.mock.calls.some(([type]) => type === 'success')).toBe(false);
    expect(saveProfiles).not.toHaveBeenCalled();
  });

  it('keeps directory refresh available after a failed draft was discarded', async () => {
    saveProfiles.mockRejectedValueOnce(new Error('offline'));
    openSettings();
    await addModel();
    edit(model(), 'discard');
    fireEvent.click(submit());
    await screen.findByText(settings.api.model_save_failed);
    fireEvent.click(screen.getByRole('button', { name: common.actions.cancel }));
    fireEvent.click(provider('Beta'));
    readVendors.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { window.dispatchEvent(new CustomEvent('api_configurations_changed')); });
    fireEvent.click(screen.getByRole('button', { name: common.refresh }));
    await waitFor(() => expect(screen.queryByRole('button', { name: common.refresh })).toBeNull());
    expect(screen.getByRole('heading', { name: 'Beta' })).toBeVisible();
    expect(saveProfiles).toHaveBeenCalledOnce();
  });

  it('tests the current provider address after a directory update without replacing the draft', async () => {
    const pending = deferred<{ ok: boolean; latencyMs: number }>();
    testConnection.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ok: true, latencyMs: 31 });
    openSettings();
    await addModel();
    edit(model(), 'my-chat');
    const test = () => screen.getByRole('button', { name: settings.api.modal.test_connection });
    fireEvent.click(test());
    const latest = { ...providers[0], baseUrl: 'https://example.invalid/v3' };
    vendors = [latest, providers[1]];
    await act(async () => { window.dispatchEvent(new CustomEvent('api_configurations_changed')); });
    expect(screen.getByText(latest.baseUrl)).toBeVisible();
    await act(async () => pending.resolve({ ok: true, latencyMs: 78 }));
    expect(screen.queryByText('78 ms')).toBeNull();
    expect(model()).toHaveValue('my-chat');
    fireEvent.click(test());
    expect(await screen.findByText('31 ms')).toBeVisible();
    expect(testConnection.mock.calls[1][0]).toMatchObject({
      vendorId: 'Alpha', model: 'my-chat', apiBase: latest.baseUrl, authMode: 'none',
    });
    expect(saveProfiles).not.toHaveBeenCalled();
  });

  it('starts clean on immediate reopen of the same saved profile after cancelling', async () => {
    profiles = [{
      vendorId: 'Alpha', id: 'existing', model: 'old', label: 'Saved model', enabled: true, modelAdapter: 'general',
    } as ModelProfile];
    openSettings();
    const group = await screen.findByRole('group', { name: 'Saved model' }, { timeout: 4000 });
    const open = () => fireEvent.click(within(group).getByTitle(common.actions.edit));
    open();
    edit(model(), 'cancelled');
    fireEvent.click(await screen.findByRole('button', { name: common.actions.cancel }));
    open();
    expect(model()).toHaveValue('old');
    expect(saveProfiles).not.toHaveBeenCalled();
  });

  it('discards a running row test if a refresh changes its connection', async () => {
    const pending = deferred<{ ok: boolean }>();
    profiles = [{
      vendorId: 'Alpha', id: 'existing', model: 'test', label: 'Target', enabled: true, modelAdapter: 'general',
    } as ModelProfile];
    testConnection.mockReturnValueOnce(pending.promise);
    openSettings();
    const test = await screen.findByTitle(settings.api_config.test_button, {}, { timeout: 4000 });
    fireEvent.click(test);
    expect(test).toBeDisabled();
    vendors = [{ ...providers[0], baseUrl: 'https://example.invalid/v2' }, providers[1]];
    await act(async () => { window.dispatchEvent(new CustomEvent('api_configurations_changed')); });
    await act(async () => pending.resolve({ ok: true }));
    expect(notify.mock.calls.some(([type]) => type === 'success')).toBe(false);
    expect(screen.getByTitle(settings.api_config.test_button)).toBeEnabled();
  });
});
