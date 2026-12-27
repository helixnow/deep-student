import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ModelProfile, VendorConfig } from '@/types';
import { VendorDetailPanel } from '../VendorDetailPanel';
import {
  VendorSettingsProvider, type ModelLibraryActions, type ModelRemoval, type VendorSettingsContextValue,
} from '../VendorSettingsContext';
import { convertProfileToApiConfig } from '../modelConverters';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { count?: number }) => values?.count == null ? key : key + ' ' + values.count,
    i18n: { language: 'en-US', resolvedLanguage: 'en-US' },
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

vi.mock('../VendorModelFetcher', () => ({
  supportsModelFetching: () => true,
  VendorModelFetcher: ({ existingProfiles, autoFetch }: { existingProfiles: ModelProfile[]; autoFetch: number }) => (
    <input aria-label="directory" defaultValue={autoFetch + '/' + existingProfiles.length} />
  ),
}));

const vendor: VendorConfig = {
  id: 'sample', name: 'Sample', baseUrl: 'https://example.invalid/v1', providerType: 'custom', authMode: 'none', apiKey: '',
};
const first: ModelProfile = {
  id: 'first', vendorId: vendor.id, model: 'shared', label: 'First', modelAdapter: 'general', enabled: true,
  isReasoning: false, isEmbedding: false, isMultimodal: false, isReranker: false,
};
const second = { ...first, id: 'second', label: 'Second' };
const builtin = { ...first, id: 'builtin', label: 'Template', isBuiltin: true };
const locked = { ...first, id: 'locked', label: 'Managed', isReadOnly: true };
const profiles = [first, second, builtin, locked];

const management = (key: string) => 'settings:model_management.' + key;
const button = (key: string) => screen.getByRole('button', { name: management(key) });
const manager = () => within(screen.getByRole('group', { name: management('manage') }));

function setup() {
  const user = userEvent.setup();
  const update = vi.fn<ModelLibraryActions['update']>().mockResolvedValue(true);
  const remove = vi.fn<ModelLibraryActions['remove']>().mockResolvedValue(true);
  const summary: ModelRemoval = {
    profileIds: [first.id, second.id], originals: [first, second], skipped: 2,
    slots: ['model2_config_id', 'translation_model_config_id'],
  };
  const prepareRemoval = vi.fn(() => summary);
  const library = { profiles, update, remove, prepareRemoval, sync: vi.fn(), importRequest: 0 };
  const panel = (options: Partial<VendorSettingsContextValue> = {}) => (
    <VendorSettingsProvider value={{
      selectedVendor: vendor,
      selectedVendorModels: profiles.map(profile => ({ profile, api: convertProfileToApiConfig(profile, vendor) })),
      modelLibrary: library, vendorFormData: {}, onAddVendorModels: vi.fn(), ...options,
    } as VendorSettingsContextValue}>
      <VendorDetailPanel />
    </VendorSettingsProvider>
  );
  const view = render(panel());
  return { user, update, remove, prepareRemoval, library, summary,
    rerender: (options: Partial<VendorSettingsContextValue>) => view.rerender(panel(options)) };
}

describe('imported model management', () => {
  it('keeps explicit profile IDs across reorder, excludes stale selections and submits one patch per action', async () => {
    const { user, library, update, rerender } = setup();
    await user.click(button('manage'));
    expect(button('all')).toHaveFocus();
    expect(button('disable')).toBeDisabled();
    await user.click(manager().getByText('First'));
    const secondBox = manager().getByRole('checkbox', { name: /Second/ });
    secondBox.focus();
    await user.keyboard(' ');
    expect(secondBox).toBeChecked();
    await user.click(button('disable'));
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenLastCalledWith(['first', 'second'], { enabled: false });
    await user.click(button('enable'));
    expect(update).toHaveBeenLastCalledWith(['first', 'second'], { enabled: true });
    await user.click(button('favorite'));
    expect(update).toHaveBeenLastCalledWith(['first', 'second'], { isFavorite: true });
    rerender({ modelLibrary: { ...library, profiles: [builtin, { ...second, isFavorite: true }] } });
    await user.click(button('unfavorite'));
    expect(update).toHaveBeenLastCalledWith(['second'], { isFavorite: false });
    await user.click(button('all'));
    expect(manager().getAllByRole('checkbox').every(row => row.getAttribute('aria-checked') === 'true')).toBe(true);
    await user.click(button('none'));
    expect(button('edit')).toBeDisabled();
    await user.click(button('done'));
    expect(button('manage')).toHaveFocus();
  });

  it('offers to unfavorite a selection once each model has a favorite, including multiple profiles of the same model', async () => {
    const { user, library, update, rerender } = setup();
    const alias = { ...second, model: 'SHARED' };
    const distinct = { ...locked, model: 'other' };
    const favorite = { ...first, isFavorite: true };
    rerender({ modelLibrary: { ...library, profiles: [favorite, alias, distinct] } });
    await user.click(button('manage'));
    await user.click(manager().getByText('Second'));
    expect(button('favorite')).toBeEnabled();
    await user.click(button('all'));
    expect(button('favorite')).toBeEnabled();
    rerender({ modelLibrary: { ...library, profiles: [favorite, alias, { ...distinct, isFavorite: true }] } });
    await user.click(button('unfavorite'));
    expect(update).toHaveBeenCalledWith([first.id, second.id, distinct.id], { isFavorite: false });
    rerender({ modelLibrary: { ...library, profiles: [first, alias, distinct] } });
    expect(button('favorite')).toBeEnabled();
  });

  it('previews assignments, skips protected rows and requests fresh confirmation after a failed removal', async () => {
    const { user, prepareRemoval, remove, summary } = setup();
    await user.click(button('manage'));
    const deletion = manager().getByRole('button', { name: 'common:actions.delete' });
    await user.click(manager().getByText('Template'));
    await user.click(manager().getByText('Managed'));
    expect(deletion).toBeDisabled();
    expect(button('edit')).toBeDisabled();
    expect(manager().getByText(management('protected_hint'))).toBeInTheDocument();
    await user.click(button('all'));
    await user.click(deletion);
    expect(prepareRemoval).toHaveBeenCalledWith(profiles.map(profile => profile.id));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText(management('skipped') + ' 2')).toBeInTheDocument();
    for (const slot of summary.slots) {
      expect(dialog.getByText('settings:model_library.slots.' + slot)).toBeInTheDocument();
    }
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(remove).not.toHaveBeenCalled();
    await user.click(deletion);
    remove.mockResolvedValueOnce(false);
    const confirm = await screen.findByRole('button', { name: 'common:actions.confirm_delete' });
    await user.click(confirm);
    expect(remove).toHaveBeenCalledWith(summary);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(deletion).toBeEnabled();
    const revised: ModelRemoval = { ...summary, slots: ['image_generation_model_config_id'] };
    prepareRemoval.mockReturnValueOnce(revised);
    await user.click(deletion);
    expect(await screen.findByText('settings:model_library.slots.image_generation_model_config_id')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'common:actions.confirm_delete' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenLastCalledWith(revised);
    expect(button('disable')).toBeDisabled();
  });

  it('applies editable properties to the original selection and does not expose writes during a save', async () => {
    const { user, update, rerender } = setup();
    await user.click(button('manage'));
    await user.click(manager().getByText('Second'));
    await user.click(button('disable'));
    rerender({ vendorBusy: true });
    button('disable').blur();
    expect(button('edit')).toBeDisabled();
    expect(button('favorite')).toBeDisabled();
    expect(manager().getByRole('checkbox', { name: /Second/ })).toBeDisabled();
    rerender({ vendorBusy: false });
    expect(button('disable')).toHaveFocus();
    await user.click(button('edit'));
    const dialog = within(await screen.findByRole('dialog'));
    await user.type(dialog.getByLabelText('settings:bulk_model_edit.parameter.temperature'), '0.5');
    await user.click(dialog.getByRole('button', { name: 'settings:bulk_model_edit.apply 1' }));
    expect(update).toHaveBeenCalledWith(['second'], { temperature: 0.5 });
  });

  it('opens only a requested directory, retains pending choices during management and resets for new requests', async () => {
    const { user, library, rerender } = setup();
    expect(screen.queryByLabelText('directory')).toBeNull();
    const request = { ...library, importRequest: 1 };
    rerender({ modelLibrary: request, selectedVendorModels: [] });
    const directory = screen.getByLabelText('directory');
    expect(directory).toHaveValue('1/4');
    await user.type(directory, ' draft');
    await user.click(button('manage'));
    expect(directory).not.toBeVisible();
    await user.click(button('done'));
    expect(directory).toHaveValue('1/4 draft');
    await user.click(screen.getByRole('button', { name: 'settings:vendor_panel.collapse_model_import' }));
    rerender({ modelLibrary: { ...request } });
    expect(screen.queryByLabelText('directory')).toBeNull();
    rerender({ modelLibrary: { ...request, importRequest: 2 } });
    expect(screen.getByLabelText('directory')).toHaveValue('2/4');
    rerender({ selectedVendor: { ...vendor, id: 'next' } });
    expect(screen.queryByLabelText('directory')).toBeNull();
  });
});
