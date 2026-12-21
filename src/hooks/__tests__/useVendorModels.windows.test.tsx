import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ModelAssignments, ModelProfile, VendorConfig } from '@/types';
import { useVendorModels } from '../useVendorModels';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke,
}));

const vendor = { id: 'a', name: 'A', providerType: 'openai', baseUrl: 'https://fixture.invalid',
  supportsOpenaiResponses: false, apiKey: '***', apiKeys: ['***'] };
const one = { id: 'one', model: 'one', label: 'One', vendorId: 'a' } as ModelProfile;
const other = { ...one, id: 'other', label: 'Other', model: 'other' };
let accounts: typeof vendor[];
let profiles: ModelProfile[];
let assignments: Partial<ModelAssignments>;

beforeEach(() => {
  accounts = [vendor];
  profiles = [one];
  assignments = { model2_config_id: 'one' };
  invoke.mockReset().mockImplementation(async (cmd: string) => {
    if (cmd === 'get_vendor_configs') return accounts;
    if (cmd === 'get_model_profiles') return profiles;
    if (cmd === 'get_model_assignments') return assignments;
    return null;
  });
});

async function openSettings() {
  const { result } = renderHook(useVendorModels);
  await waitFor(() => expect(result.current.loading).toBe(false));
  return result;
}

it('sends the edit source in wire casing and displays the host result including another window’s vendor', async () => {
  const result = await openSettings();
  const updated: VendorConfig = { ...result.current.vendors[0], name: 'Renamed' };
  accounts = [{ ...vendor, name: 'Renamed' }, { ...vendor, id: 'b' }];
  await act(async () => { await result.current.upsertVendor(updated); });
  expect(invoke).toHaveBeenCalledWith('save_vendor_configs', {
    configs: [{ ...vendor, name: 'Renamed' }], base: [vendor],
  });
  expect(result.current.vendors.map(v => v.id)).toEqual(['a', 'b']);
});

it('uses the rendered list for a row toggle and the freshly read list for an editor submission', async () => {
  const result = await openSettings();
  const toggled = { ...one, isFavorite: true };
  profiles = [toggled, other];
  await act(async () => { await result.current.upsertModelProfile(toggled); });
  expect(invoke).toHaveBeenCalledWith('save_model_profiles', { profiles: [toggled], base: [one] });
  expect(result.current.modelProfiles).toEqual(profiles);
  const fresh = [toggled, { ...other, label: 'Updated' }];
  const edited = [{ ...toggled, label: 'Edited' }, fresh[1]];
  await act(async () => { await result.current.persistModelProfiles(edited, fresh); });
  expect(invoke).toHaveBeenCalledWith('save_model_profiles', { profiles: edited, base: fresh });
});

it('carries the exact read before a slot edit, even if it differs from the earlier render', async () => {
  const result = await openSettings();
  const current = { ...result.current.modelAssignments, translation_model_config_id: 'other' };
  const next = { ...current, model2_config_id: null };
  assignments = { ...next, chat_title_model_config_id: 'other' };
  await act(async () => { await result.current.saveModelAssignments(next, current); });
  expect(invoke).toHaveBeenCalledWith('save_model_assignments', { assignments: next, base: current });
  expect(result.current.modelAssignments.chat_title_model_config_id).toBe('other');
});

it('retains a newer assignment refresh while the catalog is waiting for providers', async () => {
  const session = await openSettings();
  let finish!: (value: typeof accounts) => void;
  const slowRead = new Promise<typeof accounts>(resolve => { finish = resolve; });
  invoke.mockReturnValueOnce(slowRead);
  let refresh!: Promise<void>;
  act(() => { refresh = session.current.loadAll(); });
  const next = { ...session.current.modelAssignments, model2_config_id: 'other' };
  assignments = next;
  await act(async () => { await session.current.saveModelAssignments(next); });
  expect(session.current.modelAssignments.model2_config_id).toBe('other');
  await act(async () => { finish(accounts); await refresh; });
  expect(session.current.modelAssignments.model2_config_id).toBe('other');
});

it('bases deletion on the version in the confirmation even after the visible list refreshes', async () => {
  const session = await openSettings();
  const confirmed = session.current.vendors[0];
  accounts = [{ ...vendor, name: 'New name' }];
  profiles = [{ ...one, label: 'New label' }, other];
  await act(async () => { await session.current.loadAll(); });
  await act(async () => { await session.current.deleteModelProfile(one.id, one); });
  expect(invoke).toHaveBeenCalledWith('save_model_profiles', { profiles: [other], base: [one, other] });
  await act(async () => { await session.current.deleteVendor(confirmed.id, confirmed); });
  expect(invoke).toHaveBeenCalledWith('save_vendor_configs', { configs: [], base: [vendor] });
  expect(invoke.mock.calls.some(([cmd]) => cmd === 'save_model_assignments')).toBe(false);
});
