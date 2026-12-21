import { useRef, useState } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { createDefaultSystemConfig } from '../settingsConfigDefaults';
import { useSettingsPreferenceSave } from '../settingsPreferences';
import { useSettingsConfig } from '../useSettingsConfig';

const key = 'deep-student-config';
const legacyKey = 'ai-mistake-manager-config';
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.removeItem(key);
  localStorage.removeItem(legacyKey);
});

async function openPreferences() {
  const view = renderHook(() => {
    const [config, setConfig] = useState(createDefaultSystemConfig);
    const [loading, setLoading] = useState(true);
    const configLoadedRef = useRef(false);
    const { loadConfig, handleSave } = useSettingsConfig({
      config, setConfig, loading, setLoading, configLoadedRef,
      saving: false, setSaving: vi.fn(), setExtra: vi.fn(),
      activeTab: 'search', setActiveTab: vi.fn(), updateIndicatorRaf: vi.fn(),
      vendors: [], resolvedApiConfigs: [], modelProfiles: [], modelAssignments: {},
      refreshVendors: undefined, refreshProfiles: undefined,
      refreshApiConfigsFromBackend: vi.fn(), persistAssignments: vi.fn(),
      t: ((text: string) => text) as TFunction,
    }, false);
    const save = useSettingsPreferenceSave(!loading && configLoadedRef.current ? config : undefined, handleSave);
    return { config, setConfig, loadConfig, ...save };
  });
  await act(() => view.result.current.loadConfig());
  return view;
}

describe('settings browser preference persistence', () => {
  it('keeps edits from independent open views after migrating an older profile', async () => {
    const profile = { theme: 'dark', webSearchTimeoutMs: 8000, extension: { value: 1 } };
    localStorage.setItem(legacyKey, JSON.stringify(profile));
    const first = await openPreferences();
    expect(first.result.current.config).toMatchObject(profile);
    expect(localStorage.getItem(legacyKey)).toBeNull();
    const second = await openPreferences();
    act(() => {
      first.result.current.setConfig(prev => ({ ...prev, webSearchTimeoutMs: 11000 }));
      second.result.current.setConfig(prev => ({ ...prev, webSearchDeepseekNeedContent: true }));
    });
    await act(async () => {
      expect(await Promise.all([first.result.current.flush(), second.result.current.flush()])).toEqual([true, true]);
    });
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
      ...profile, webSearchTimeoutMs: 11000, webSearchDeepseekNeedContent: true,
    });
  });

  it('does not migrate over a damaged current profile or discard a malformed legacy one', async () => {
    localStorage.setItem(legacyKey, '{"theme":"dark"}');
    localStorage.setItem(key, '');
    const first = await openPreferences();
    expect(localStorage.getItem(key)).toBe('');
    expect(localStorage.getItem(legacyKey)).toBe('{"theme":"dark"}');
    first.unmount();
    localStorage.removeItem(key);
    localStorage.setItem(legacyKey, '[]');
    await openPreferences();
    expect(localStorage.getItem(key)).toBeNull();
    expect(localStorage.getItem(legacyKey)).toBe('[]');
  });

  it('allows the first save on an empty profile and restores the typed values on reopen', async () => {
    const { result, unmount } = await openPreferences();
    expect(result.current.needsSave()).toBe(false);
    expect(localStorage.getItem(key)).toBeNull();
    act(() => result.current.setConfig(prev => ({
      ...prev, webSearchWhitelist: 'one.invalid', webSearchTimeoutMs: 21000, autoSave: false,
    })));
    expect(result.current.needsSave()).toBe(true);
    await act(async () => { expect(await result.current.flush()).toBe(true); });
    unmount();
    const expected = { webSearchWhitelist: 'one.invalid', webSearchTimeoutMs: 21000, autoSave: false };
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(expected);
    const reopened = await openPreferences();
    expect(reopened.result.current.config).toMatchObject(expected);
    expect(reopened.result.current.needsSave()).toBe(false);
  });

  it('merges only changed fields with the latest stored data, including unrecognized extensions', async () => {
    localStorage.setItem(key, JSON.stringify({ webSearchTimeoutMs: 15000, webSearchGoogleKey: 'synthetic' }));
    const { result } = await openPreferences();
    const newer = { webSearchTimeoutMs: 25000, extension: { other: true } };
    localStorage.setItem(key, JSON.stringify(newer));
    act(() => result.current.setConfig(prev => ({ ...prev, webSearchWhitelist: 'next.invalid' })));
    await act(async () => { expect(await result.current.flush()).toBe(true); });
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ ...newer, webSearchWhitelist: 'next.invalid' });
  });

  it.each(['{', 'null', '[]', 'false', ''])('does not overwrite an unreadable newer value %j and retries after repair', async raw => {
    localStorage.setItem(key, '{}');
    const { result } = await openPreferences();
    act(() => result.current.setConfig(prev => ({ ...prev, webSearchWhitelist: 'next.invalid' })));
    localStorage.setItem(key, raw);
    await act(async () => { expect(await result.current.flush()).toBe(false); });
    expect(result.current.status).toBe('failed');
    expect(localStorage.getItem(key)).toBe(raw);
    localStorage.setItem(key, '{"theme":"dark"}');
    await act(async () => { expect(await result.current.flush()).toBe(true); });
    expect(result.current.needsSave()).toBe(false);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ theme: 'dark', webSearchWhitelist: 'next.invalid' });
  });
});
