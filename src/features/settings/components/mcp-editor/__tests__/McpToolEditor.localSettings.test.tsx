import React from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { getSetting } from '@/utils/settingsApi';
import { createDefaultSystemConfig } from '../../settingsConfigDefaults';
import { useSettingsConfig } from '../../useSettingsConfig';
import { useMcpEditorSection } from '../../McpEditorSection';
import { normalizeMcpToolList } from '../../mcpUtils';
import { renderMcpToolEditorEmbedded } from '../McpToolEditorEmbedded';
import type { McpToolModalState } from '../types';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/mcp/builtinMcpServer', () => ({ BUILTIN_SERVER_ID: '__builtin__tools' }));
vi.mock('@/components/UnifiedErrorHandler', () => ({ useUnifiedErrorHandler: () => ({ errors: [] }) }));
vi.mock('../mcpServerOps', () => ({ createMcpServerOps: () => ({ handleTestServer: vi.fn(async () => {}) }) }));
vi.mock('@/mcp/mcpService', () => ({
  McpService: {
    refreshTools: vi.fn(), refreshPrompts: vi.fn(), refreshResources: vi.fn(),
    getCachedToolsSnapshot: () => ({}), getCachedPromptsSnapshot: () => ({}),
    getCachedResourcesSnapshot: () => ({}),
  },
}));

const t = ((key: string) => key) as TFunction;

async function reload() {
  const hook = renderHook(() => {
    const [config, setConfig] = React.useState(createDefaultSystemConfig);
    const { loadConfig } = useSettingsConfig({
      config, setConfig, setLoading: vi.fn(), setExtra: vi.fn(), setActiveTab: vi.fn(), activeTab: 'mcp',
      vendors: [], modelProfiles: [], resolvedApiConfigs: [], refreshVendors: vi.fn(), refreshProfiles: vi.fn(),
      modelAssignments: {} as never, refreshApiConfigsFromBackend: vi.fn(), persistAssignments: vi.fn(),
      saving: false, setSaving: vi.fn(), loading: false, updateIndicatorRaf: vi.fn(), t,
    });
    return { loadConfig, config };
  });
  await act(async () => { await hook.result.current.loadConfig(); });
  const value = hook.result.current.config;
  hook.unmount();
  return value;
}

async function openPanel() {
  const submit = { current: null as (() => Promise<void>) | null };
  const refresh = vi.fn();
  const initial = await reload();
  function Panel() {
    const [config, setConfig] = React.useState(initial);
    const [mcpToolModal, setMcpToolModal] = React.useState<McpToolModalState>({
      open: true, mode: 'form', index: null, jsonInput: '',
      draft: { id: 'fixture', name: '', transportType: 'sse', endpoint: 'https://test.invalid/sse' },
    });
    return renderMcpToolEditorEmbedded({
      config, setConfig, isSmallScreen: true, t, mcpToolModal, setMcpToolModal, mcpToolSubmitRef: submit,
      closeRightPanel: vi.fn(), showMcpApiKey: false, setShowMcpApiKey: vi.fn(), refreshSnapshots: refresh,
    });
  }
  const view = render(<Panel />);
  fireEvent.change(screen.getByLabelText(/server_name/), { target: { value: 'Browser' } });
  return { submit, refresh, view };
}

async function openList() {
  const initial = await reload();
  return renderHook(() => {
    const [config, setConfig] = React.useState(initial);
    const section = useMcpEditorSection({
      config, setConfig, isSmallScreen: false, t, setScreenPosition: vi.fn(), setRightPanelType: vi.fn(),
      activeTab: 'mcp', setActiveTab: vi.fn(), extra: {}, setExtra: vi.fn(), handleSave: vi.fn(),
      normalizedMcpServers: normalizeMcpToolList(config.mcpTools), mcpStatusInfo: null, setMcpStatusInfo: vi.fn(),
    });
    return { section, config };
  });
}

it('reloads the browser settings shell and the MCP service from the same save without a native bridge', async () => {
  // Vitest supplies an isolated in-memory storage per file.
  localStorage.setItem('deep-student-config', JSON.stringify({ theme: 'dark', mcpTools: [] }));
  const { submit, refresh, view } = await openPanel();
  await act(async () => { await submit.current?.(); });
  expect(refresh).toHaveBeenCalledTimes(1);
  view.unmount();
  const config = await reload();
  const tools = JSON.parse((await getSetting('mcp.tools.list'))!);
  expect(tools).toMatchObject([{ id: 'fixture', name: 'Browser' }]);
  expect(config.theme).toBe('dark');
  expect(config.mcpTools).toEqual(tools);
});

it('rolls back the service key when the combined settings write fails, then retries from the form', async () => {
  const before = JSON.stringify({ theme: 'dark', mcpTools: [] });
  localStorage.setItem('deep-student-config', before);
  localStorage.setItem('mcp.tools.list', '[]');
  const { submit, refresh } = await openPanel();
  const write = localStorage.setItem.bind(localStorage);
  const failure = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
    if (key === 'deep-student-config') throw new Error('quota');
    write(key, value);
  });
  try {
    await act(async () => { await submit.current?.(); });
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('quota');
    expect(screen.getByLabelText(/server_name/)).toHaveValue('Browser');
    expect(await getSetting('mcp.tools.list')).toBe('[]');
    expect(await getSetting('deep-student-config')).toBe(before);
  } finally {
    failure.mockRestore();
  }
  await act(async () => { await submit.current?.(); });
  expect((await reload()).mcpTools).toMatchObject([{ name: 'Browser' }]);
});

it('keeps credentials in the dedicated browser list across panel save, reopen, disable and removal', async () => {
  localStorage.setItem('deep-student-config', JSON.stringify({ theme: 'dark', mcpTools: [] }));
  localStorage.setItem('mcp.tools.list', '[]');
  const { submit, view } = await openPanel();
  fireEvent.change(screen.getByLabelText(/api_key/), { target: { value: 'synthetic-private' } });
  await act(async () => { await submit.current?.(); });
  view.unmount();
  const readTools = () => JSON.parse(localStorage.getItem('mcp.tools.list')!);
  expect(readTools()).toMatchObject([{ apiKey: 'synthetic-private' }]);
  expect.soft(localStorage.getItem('deep-student-config')).not.toContain('synthetic-private');
  const ui = await openList();
  expect(ui.result.current.section.mcpServers).toMatchObject([{ apiKey: 'synthetic-private' }]);
  await act(async () => { expect(await ui.result.current.section.handleSaveMcpServer({ enabled: false }, 'fixture')).toBe(true); });
  expect.soft(readTools()).toMatchObject([{ apiKey: 'synthetic-private', enabled: false }]);
  expect.soft(JSON.stringify(ui.result.current.config)).not.toContain('synthetic-private');
  ui.unmount();
  const again = await openList();
  expect.soft(again.result.current.section.mcpServers).toMatchObject([{ apiKey: 'synthetic-private', enabled: false }]);
  await act(async () => { expect(await again.result.current.section.handleDeleteMcpTool('fixture')).toBe(true); });
  expect(readTools()).toEqual([]);
  expect(await reload()).toMatchObject({ theme: 'dark', mcpTools: [] });
});

it('uses the newest browser list, preserves preference edits, and rejects a stale deletion', async () => {
  const initial = { id: 'one', name: 'First', enabled: true, transportType: 'sse', url: 'http://127.0.0.1:1/one' };
  const changed = { ...initial, name: 'Peer', headers: { 'X-Test': 'synthetic-private' } };
  localStorage.setItem('deep-student-config', JSON.stringify({ mcpTools: [initial] }));
  localStorage.setItem('mcp.tools.list', JSON.stringify([initial]));
  const ui = await openList();
  localStorage.setItem('mcp.tools.list', JSON.stringify([changed]));
  localStorage.setItem('deep-student-config', JSON.stringify({ theme: 'light', other: 42 }));
  await act(async () => { expect.soft(await ui.result.current.section.handleDeleteMcpTool('one')).toBe(false); });
  await act(async () => {
    expect(await ui.result.current.section.handleAddMcpTool({
      id: 'two', name: 'Second', transportType: 'sse', url: 'http://127.0.0.1:1/two?access=synthetic-private',
      enabled: false, env: { UNIT: 'synthetic-private' }, oauth: { clientSecret: 'synthetic-private' },
    })).toBe(true);
  });
  expect(JSON.parse(localStorage.getItem('mcp.tools.list')!)).toMatchObject([changed, { id: 'two', enabled: false }]);
  const prefs = localStorage.getItem('deep-student-config')!;
  expect(JSON.parse(prefs)).toMatchObject({ theme: 'light', other: 42 });
  expect(prefs).not.toContain('synthetic-private');
});
