import React from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  fetchModelsFromVendorMock,
  showGlobalNotificationMock,
  debugWarnMock,
} = vi.hoisted(() => ({
  fetchModelsFromVendorMock: vi.fn(),
  showGlobalNotificationMock: vi.fn(),
  debugWarnMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (key === 'settings:vendor_model_fetcher.fetch_failed') {
        return `Failed to fetch model list: ${String(options?.error ?? '')}`;
      }
      if (key === 'settings:vendor_model_fetcher.fetch_button') return 'Fetch Model List';
      if (key === 'common:error.unknown_error') return 'Unknown error';
      if (key === 'settings:vendor_model_import.family') return 'Family ' + options?.family;
      if (key === 'settings:model_management.additions') return 'Also adding ' + options?.count;
      return key;
    },
  }),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: showGlobalNotificationMock,
}));

vi.mock('@/debug-panel/debugMasterSwitch', () => ({
  debugLog: {
    log: vi.fn(),
    debug: vi.fn(),
    warn: debugWarnMock,
    info: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../vendorModelService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../vendorModelService')>();
  return {
    ...actual,
    fetchModelsFromVendor: fetchModelsFromVendorMock,
  };
});

import type { ModelProfile, VendorConfig } from '@/types';
import type { ModelLibraryActions } from '../VendorSettingsContext';
import { VendorModelFetcher } from '../VendorModelFetcher';

const unreachableVendor: VendorConfig = {
  id: 'vendor-unreachable',
  name: 'Local Dead Endpoint',
  providerType: 'custom',
  authMode: 'none',
  baseUrl: 'http://127.0.0.1:19999/v1',
  apiKey: '',
  headers: {},
};

describe('VendorModelFetcher', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchModelsFromVendorMock.mockReset();
    showGlobalNotificationMock.mockReset();
    debugWarnMock.mockReset();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    consoleErrorSpy.mockRestore();
  });

  it('shows the missing connection field without an unusable fetch or search control', () => {
    render(
      <VendorModelFetcher
        vendor={{ ...unreachableVendor, baseUrl: '' }}
        existingModelIds={[]}
        onAddModels={vi.fn()}
      />
    );
    expect(screen.getByText('settings:vendor_model_fetcher.need_base_url')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Fetch Model List' })).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(fetchModelsFromVendorMock).not.toHaveBeenCalled();
  });

  it('reveals search after fetching and distinguishes identically named models by their full IDs', async () => {
    const user = userEvent.setup();
    const add = vi.fn(async () => undefined);
    const id = 'provider/reasoning-long-context-v2';
    fetchModelsFromVendorMock.mockResolvedValueOnce([
      { id, label: 'Study model' },
      { id: 'provider/reasoning-long-context-v1', label: 'Study model' },
    ]);
    render(<VendorModelFetcher vendor={unreachableVendor} existingModelIds={[]} onAddModels={add} />);
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(fetchModelsFromVendorMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Fetch Model List' }));
    expect(await screen.findByRole('searchbox')).toBeVisible();
    expect(screen.getAllByText('Study model')).toHaveLength(2);
    await user.click(screen.getByRole('checkbox', { name: /Study model.*reasoning-long-context-v2/ }));
    expect(add).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'settings:vendor_model_import.import' }));
    expect(add).toHaveBeenCalledWith(unreachableVendor, [expect.objectContaining({ modelId: id })]);
  });

  it('surfaces real IPC network error detail in toast and inline alert with zero console.error', async () => {
    const user = userEvent.setup();
    fetchModelsFromVendorMock.mockRejectedValueOnce({
      error_type: 'Network',
      message: 'fetch failed: connect ECONNREFUSED 127.0.0.1:19999',
      details: null,
    });

    render(
      <VendorModelFetcher
        vendor={unreachableVendor}
        existingModelIds={[]}
        onAddModels={vi.fn(async () => undefined)}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Fetch Model List' }));

    await waitFor(() => {
      expect(showGlobalNotificationMock).toHaveBeenCalledTimes(1);
    });

    const [severity, message] = showGlobalNotificationMock.mock.calls[0] as [string, string];
    expect(severity).toBe('error');
    expect(message).toBe('Failed to fetch model list: fetch failed: connect ECONNREFUSED 127.0.0.1:19999');
    expect(message).not.toContain('Unknown error');
    expect(message).not.toMatch(/[\u4e00-\u9fff]/);

    const inlineAlert = screen.getByTestId('vendor-model-fetcher-error');
    expect(inlineAlert).toHaveAttribute('role', 'alert');
    expect(inlineAlert).toHaveTextContent('connect ECONNREFUSED 127.0.0.1:19999');

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(debugWarnMock).toHaveBeenCalledTimes(1);
  });
});

const provider = { ...unreachableVendor, id: 'catalog', name: 'Study' };
const remote = [
  { id: 'gpt-4-small', label: 'Small', contextWindow: 8000, maxOutputTokens: 500 },
  { id: 'GPT-4-SMALL ', label: 'Duplicate' },
  { id: 'gpt-4-medium', label: 'Medium' },
  { id: 'qwen3-fast', label: 'Fast' },
  { id: 'gpt-4-base', label: 'Base' },
];
const profiles = [
  { id: 'builtin', vendorId: provider.id, model: 'GPT-4-BASE', label: 'Base', isBuiltin: true },
  { id: 'locked', vendorId: provider.id, model: 'protected', label: 'Fixed', isReadOnly: true },
  { id: 'first', vendorId: provider.id, model: 'custom', label: 'First' },
  { id: 'second', vendorId: provider.id, model: 'custom', label: 'Second' },
  { id: 'foreign', vendorId: 'other', model: 'other', label: 'Outside' },
] as ModelProfile[];

function picker() {
  const sync = vi.fn<ModelLibraryActions['sync']>(async () => {});
  const prepareRemoval = vi.fn<ModelLibraryActions['prepareRemoval']>(profileIds => ({
    profileIds, skipped: 0, slots: ['translation_model_config_id'],
    originals: profiles.filter(p => profileIds.includes(p.id)),
  }));
  const props = {
    vendor: provider, existingModelIds: ['GPT-4-BASE'], existingProfiles: profiles, autoFetch: 1, onAddModels: vi.fn(),
    modelLibrary: { profiles, importRequest: 1, update: vi.fn(), remove: vi.fn(), sync, prepareRemoval },
  };
  return { props, sync, prepareRemoval, user: userEvent.setup() };
}
const command = (key: string) => screen.getByRole('button', { name: 'settings:vendor_model_import.' + key });
const box = (name: string | RegExp) => screen.getByRole('checkbox', { name });
const filter = () => screen.getByRole('searchbox');

describe('provider model selection', () => {
  beforeEach(() => {
    fetchModelsFromVendorMock.mockReset().mockResolvedValue(remote);
    showGlobalNotificationMock.mockReset();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('starts empty, deduplicates the directory and keeps choices across filtered family selections', async () => {
    const { props, sync, user } = picker();
    render(<React.StrictMode><VendorModelFetcher {...props} /></React.StrictMode>);
    await screen.findByText('Small');
    expect(fetchModelsFromVendorMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Duplicate')).toBeNull();
    expect(screen.queryByText('Base')).toBeNull();
    expect(command('import')).toBeDisabled();
    expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0);
    await user.type(filter(), 'small');
    await user.click(box('Family GPT-4'));
    await user.clear(filter());
    expect(box('Family GPT-4')).toHaveAttribute('aria-checked', 'mixed');
    await user.type(filter(), 'qwen');
    const visible = box('settings:vendor_model_import.select_current');
    await user.click(visible);
    expect(box(/Fast/)).toBeChecked();
    await user.keyboard(' ');
    expect(box(/Fast/)).not.toBeChecked();
    await user.click(visible);
    expect(sync).not.toHaveBeenCalled();
    await user.click(command('import'));
    expect(sync).toHaveBeenCalledExactlyOnceWith([
      { modelId: 'gpt-4-small', label: 'Small', contextWindow: 8000, maxOutputTokens: 500 },
      expect.objectContaining({ modelId: 'qwen3-fast' }),
    ]);
    expect(props.onAddModels).not.toHaveBeenCalled();
  });

  it('confirms the exact imported profile and affected assignments together with additions', async () => {
    const { props, sync, prepareRemoval, user } = picker();
    render(<VendorModelFetcher {...props} />);
    await user.click(await screen.findByText('Small'));
    await user.click(command('imported'));
    expect(box(/Base/)).toBeDisabled();
    expect(box(/Fixed/)).toBeDisabled();
    expect(screen.queryByText('Outside')).toBeNull();
    await user.click(box(/First/));
    expect(box(/Second/)).toBeChecked();
    expect(box(/First/)).not.toBeChecked();
    await user.click(command('apply'));
    expect(prepareRemoval).toHaveBeenCalledExactlyOnceWith(['first']);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('settings:model_library.slots.translation_model_config_id');
    expect(dialog).toHaveTextContent('Also adding 1');
    await user.keyboard('{Escape}');
    expect(sync).not.toHaveBeenCalled();
    expect(box(/First/)).not.toBeChecked();
    await user.click(command('apply'));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'common:actions.confirm_delete' }));
    expect(sync).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ modelId: 'gpt-4-small' })], prepareRemoval.mock.results[1].value);
    expect(sync.mock.calls[0][1]).toBe(prepareRemoval.mock.results[1].value);
  });

  it('limits add-all to search results and never removes an unchecked profile through the shortcut', async () => {
    const { props, sync, user } = picker();
    render(<VendorModelFetcher {...props} />);
    await user.click(await screen.findByText('Small'));
    await user.click(command('imported'));
    await user.click(box(/Second/));
    await user.click(command('available'));
    await user.type(filter(), 'Fast');
    await user.click(screen.getByRole('button', { name: 'settings:vendor_model_fetcher.add_all_new' }));
    expect(sync).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ modelId: 'qwen3-fast' })]);
    await user.clear(filter());
    expect(box(/Small/)).toBeChecked();
    await user.click(command('clear'));
    expect(command('import')).toBeDisabled();
    await user.click(command('imported'));
    expect(box(/Second/)).toBeChecked();
  });

  it('waits for credentials and ignores late account and unmounted responses', async () => {
    const { props, sync } = picker();
    let resolve!: (list: typeof remote) => void;
    fetchModelsFromVendorMock.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const vendor = { ...provider, authMode: 'api_key' as const, apiKey: '' };
    const ui = render(<VendorModelFetcher {...props} vendor={vendor} />);
    expect(fetchModelsFromVendorMock).not.toHaveBeenCalled();
    const connected = { ...vendor, apiKey: '***' };
    ui.rerender(<VendorModelFetcher {...props} vendor={connected} />);
    await waitFor(() => expect(fetchModelsFromVendorMock).toHaveBeenCalledTimes(1));
    ui.rerender(<VendorModelFetcher {...props} vendor={connected} autoFetch={2} />);
    expect(await screen.findByText('Small')).toBeVisible();
    await act(async () => resolve([{ id: 'old', label: 'Previous account' }]));
    expect(screen.queryByText('Previous account')).toBeNull();
    expect(screen.getByText('Small')).toBeVisible();
    let reject!: () => void;
    fetchModelsFromVendorMock.mockReturnValueOnce(new Promise((_, fail) => { reject = () => fail(new Error('obsolete')); }));
    ui.rerender(<VendorModelFetcher {...props} vendor={connected} autoFetch={3} />);
    await waitFor(() => expect(fetchModelsFromVendorMock).toHaveBeenCalledTimes(3));
    ui.unmount();
    await act(async () => reject());
    expect(showGlobalNotificationMock).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it.each(['', '***'])('discards a rejected import when the masked backup key count changes (primary %s)', async apiKey => {
    const { user, props, sync } = picker();
    const vendor = { ...provider, authMode: 'api_key' as const, apiKey, apiKeys: ['***', '***'] };
    const ui = render(<VendorModelFetcher {...props} vendor={vendor} />);
    await user.click(await screen.findByText('Small'));
    sync.mockRejectedValueOnce(new Error('Provider changed'));
    await user.click(command('import'));
    expect(sync).toHaveBeenCalledOnce();
    fetchModelsFromVendorMock.mockResolvedValueOnce([{ id: 'replacement', label: 'Replacement' }]);
    ui.rerender(<VendorModelFetcher {...props} vendor={{ ...vendor, apiKeys: ['***'] }} />);
    expect(screen.queryByText('Small')).toBeNull();
    expect(await screen.findByText('Replacement')).toBeVisible();
    expect(command('import')).toBeDisabled();
    await user.click(command('import'));
    expect(sync).toHaveBeenCalledOnce();
    await user.click(box(/Replacement/));
    await user.click(command('import'));
    expect(sync).toHaveBeenLastCalledWith([expect.objectContaining({ modelId: 'replacement' })]);
  });

  it('ignores a late catalog when another masked backup key was added', async () => {
    const { props, sync } = picker();
    let resolve!: (list: typeof remote) => void;
    fetchModelsFromVendorMock.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const vendor = { ...provider, authMode: 'api_key' as const, apiKey: '', apiKeys: ['***'] };
    const ui = render(<VendorModelFetcher {...props} vendor={vendor} />);
    await waitFor(() => expect(fetchModelsFromVendorMock).toHaveBeenCalledOnce());
    ui.rerender(<VendorModelFetcher {...props} vendor={{ ...vendor, apiKeys: ['***', '***'] }} />);
    expect(await screen.findByText('Small')).toBeVisible();
    await act(async () => resolve([{ id: 'old', label: 'Previous catalog' }]));
    expect(screen.queryByText('Previous catalog')).toBeNull();
    expect(box(/Small/)).not.toBeChecked();
    expect(sync).not.toHaveBeenCalled();
  });

  it('keeps local profiles available when the remote catalog is empty and never submits on refresh', async () => {
    const { user, props, sync } = picker();
    fetchModelsFromVendorMock.mockResolvedValueOnce([]);
    render(<VendorModelFetcher {...props} vendor={{ ...provider, apiKey: 'unused' }} />);
    await screen.findByText('settings:vendor_model_fetcher.empty_result');
    expect(fetchModelsFromVendorMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ authMode: 'none' }), '');
    await user.click(command('imported'));
    await user.click(box(/Second/));
    await user.click(screen.getByRole('button', { name: 'settings:vendor_model_fetcher.refresh' }));
    expect(box(/Second/)).not.toBeChecked();
    await user.click(command('available'));
    expect(await screen.findByText('Small')).toBeVisible();
    expect(sync).not.toHaveBeenCalled();
    expect(command('apply')).toBeEnabled();
  });

  it('drops pending changes and closes a removal prompt when a different provider is selected', async () => {
    const { user, props, sync } = picker();
    const ui = render(<VendorModelFetcher {...props} />);
    await user.click(await screen.findByText('Small'));
    await user.click(command('imported'));
    await user.click(box(/First/));
    await user.click(command('apply'));
    await screen.findByRole('alertdialog');
    ui.rerender(<VendorModelFetcher {...props} vendor={{ ...provider, id: 'other' }} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await screen.findByText('Small')).toBeVisible();
    expect(box(/Small/)).not.toBeChecked();
    expect(command('import')).toBeDisabled();
    await user.click(command('imported'));
    expect(screen.queryByText('First')).toBeNull();
    expect(box(/Outside/)).toBeChecked();
    expect(sync).not.toHaveBeenCalled();
  });

  it('keeps failed selections for retry and blocks duplicate submissions while saving', async () => {
    const { user, props, sync } = picker();
    let fail!: (error: Error) => void;
    sync.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    render(<VendorModelFetcher {...props} />);
    await user.click(await screen.findByText('Small'));
    await user.dblClick(command('import'));
    expect(sync).toHaveBeenCalledTimes(1);
    expect(command('saving')).toBeDisabled();
    await act(async () => fail(new Error('unavailable')));
    expect(box(/Small/)).toBeChecked();
    expect(showGlobalNotificationMock).toHaveBeenCalledTimes(1);
    await user.click(command('import'));
    expect(sync).toHaveBeenCalledTimes(2);
    expect(box(/Small/)).not.toBeChecked();
  });
});
