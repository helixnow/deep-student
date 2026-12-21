import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { EditorView } from '@codemirror/view';
import { createInstance } from 'i18next';
import zh from '@/locales/zh-CN/settings.json';
import en from '@/locales/en-US/settings.json';
import zhCommon from '@/locales/zh-CN/common.json';
import enCommon from '@/locales/en-US/common.json';
import { getSetting } from '@/utils/settingsApi';
import { useMcpEditorSection } from '../../McpEditorSection';
import { normalizeMcpToolList } from '../../mcpUtils';
import type { McpToolConfig } from '../../hookDepsTypes';
import type { SystemConfig } from '../../types';

const bridge = vi.hoisted(() => ({
  stored: '[]',
  write: vi.fn(async (_value: string) => {}),
  notify: vi.fn(),
  invoke: vi.fn(),
  refresh: vi.fn(async () => {}),
}));

// Keep the actual settings adapter, normalizer, editor components and CodeMirror.
// Only the native store and connection side effects are replaced.
vi.mock('@/utils/shared', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/shared')>(), isTauriRuntime: true,
}));
vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  invoke: async (command: string, args: { key: string; value: string }) => {
    if (args.key !== 'mcp.tools.list') throw new Error('Unexpected setting');
    if (command === 'get_setting') return bridge.stored;
    if (command !== 'save_setting') throw new Error('Unexpected command');
    await bridge.write(args.value);
    bridge.stored = args.value;
  },
}));
vi.mock('../runtime', () => ({ invoke: bridge.invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: bridge.notify }));
vi.mock('@/components/UnifiedErrorHandler', () => ({ useUnifiedErrorHandler: () => ({ errors: [] }) }));
vi.mock('@/utils/platform', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/platform')>(),
  isMobilePlatform: () => true,
  isAndroid: () => true,
}));
vi.mock('@/mcp/mcpService', () => ({
  McpService: {
    refreshTools: bridge.refresh, refreshPrompts: vi.fn(), refreshResources: vi.fn(),
    getCachedToolsSnapshot: () => ({}), getCachedPromptsSnapshot: () => ({}),
    getCachedResourcesSnapshot: () => ({}),
  },
}));
vi.mock('@/mcp/tauriStdioTransport', () => ({ isTauriStdioSupported: () => false }));
vi.mock('@/mcp/mcpFrontendTester', () => ({}));
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: language.t, i18n: language }),
}));

const language = createInstance();
const saved = async () => normalizeMcpToolList(await getSetting('mcp.tools.list')) as McpToolConfig[];
const alpha: McpToolConfig = {
  id: 'a', name: 'Alpha', enabled: false, transportType: 'streamable_http',
  url: 'https://alpha.invalid/mcp', apiKey: 'fake-alpha', env: { PLAN: 'same', ALT: 'same' },
};
const beta = { ...alpha, name: 'Beta', id: 'b', apiKey: 'fake-beta', url: 'https://beta.invalid/mcp' };

beforeAll(async () => {
  // CodeMirror measures the caret on focus. jsdom has no Range geometry.
  Range.prototype.getClientRects ??= () => document.body.getClientRects();
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  await language.init({
    lng: 'zh-CN', fallbackLng: false, defaultNS: 'settings',
    resources: { 'zh-CN': { settings: zh, common: zhCommon }, 'en-US': { settings: en, common: enCommon } },
    interpolation: { escapeValue: false },
  });
});

beforeEach(async () => {
  vi.clearAllMocks();
  await language.changeLanguage('zh-CN');
});

function editor(list: McpToolConfig[] = []) {
  bridge.stored = JSON.stringify(list);
  const setScreenPosition = vi.fn();
  let section!: ReturnType<typeof useMcpEditorSection>;
  let config!: SystemConfig;
  function Settings({ width }: { width: number }) {
    const [current, setConfig] = useState<SystemConfig>({ mcpTools: normalizeMcpToolList(list) } as SystemConfig);
    config = current;
    section = useMcpEditorSection({
      config, setConfig, isSmallScreen: width < 768, t: language.t, setScreenPosition,
      setRightPanelType: vi.fn(), activeTab: 'mcp', setActiveTab: vi.fn(), extra: {}, setExtra: vi.fn(),
      handleSave: vi.fn(), normalizedMcpServers: normalizeMcpToolList(config.mcpTools),
      mcpStatusInfo: null, setMcpStatusInfo: vi.fn(),
    });
    return width < 768 ? section.renderMcpToolEditorEmbedded() : section.renderMcpToolEditor();
  }
  const view = render(<Settings width={360} />);
  return {
    create: () => act(() => section.handleCreateMcpTool()),
    edit: (i = 0) => act(() => section.handleEditMcpTool(section.mcpServers[i], i + 1)),
    dismiss: () => act(() => section.setMcpToolModal(prev => ({ ...prev, open: false, error: null }))),
    resize: (width: number) => view.rerender(<Settings width={width} />),
    submit: () => act(async () => { await section.mcpToolSubmitRef.current?.(); }),
    get section() { return section; },
    get list() { return config.mcpTools; },
    setScreenPosition,
  };
}

const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));
const change = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
function jsonEditor() {
  const node = screen.getByRole('textbox', { name: language.t('settings:mcp_json_config.label') });
  return EditorView.findFromDOM(node)!;
}
function pasteJson(value: string) {
  const view = jsonEditor();
  act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } }));
}

it('keeps an edited server’s other configuration when saving the form after rotation', async () => {
  const server = {
    ...alpha,
    headers: { Authorization: 'fake-authorization' }, extension: { retries: 0, active: false },
    fetch: { type: 'streamable_http' as const, url: alpha.url!, custom: { regions: ['A', 'B'] } },
  };
  const ui = editor([server, beta]);
  ui.edit();
  tab('图形表单');
  change(screen.getByLabelText(/服务器名称/), '甲');
  ui.resize(768);
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(ui.section.mcpToolModal.open).toBe(false));
  expect(await saved()).toMatchObject([{ ...server, name: '甲' }, beta]);
  ui.resize(430);
  ui.edit();
  expect(JSON.parse(jsonEditor().state.doc.toString()).mcpServers.甲.headers).toEqual(server.headers);
});

it.each([390, 844])('round-trips a pasted server through settings and a fresh JSON editor at %ipx', async width => {
  const ui = editor([beta]);
  ui.create();
  ui.resize(width);
  tab('JSON');
  const config = {
    type: 'sse', url: 'https://copy.invalid/sse', headers: { 'X-Test': 'fixture' },
    oauth: { client_id: 'example', scopes: ['read'] }, env: { UNIT: '值', TEST: '值' },
    vendor: { sequence: [0, false, null] },
  };
  const payload = JSON.stringify({ mcpServers: { Copy: config } });
  pasteJson(payload);
  tab('图形表单');
  expect(jsonEditor().state.doc.toString()).toBe(payload);
  if (width < 768) await ui.submit();
  else fireEvent.click(screen.getByRole('button', { name: '新建' }));
  await waitFor(() => expect(ui.section.mcpToolModal.open).toBe(false));
  const rows = await saved();
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual(beta);
  expect(rows[1]).toMatchObject({ name: 'Copy', enabled: true, transportType: 'sse',
    headers: config.headers, oauth: config.oauth, vendor: config.vendor, env: config.env });
  ui.edit(1);
  expect(JSON.parse(jsonEditor().state.doc.toString()).mcpServers.Copy).toMatchObject(config);
});

function syncServers(list: McpToolConfig[]) {
  bridge.stored = JSON.stringify(list);
  act(() => {
    window.dispatchEvent(new CustomEvent('systemSettingsChanged', {
      detail: { settingKey: 'mcp.tools.list', value: bridge.stored },
    }));
  });
}

it('tracks the original server through reorder even when its editable ID changes', async () => {
  const ui = editor([alpha, beta]);
  ui.edit();
  tab('图形表单');
  change(screen.getByLabelText('ID'), 'renamed-a');
  syncServers([beta, alpha]);
  expect(ui.list?.map(row => row.id)).toEqual(['b', 'a']);
  await ui.submit();
  expect(await saved()).toMatchObject([beta, { ...alpha, id: 'renamed-a' }]);
});

it('keeps the draft if its server was removed, instead of replacing the next row', async () => {
  const ui = editor([alpha, beta]);
  ui.edit();
  const raw = jsonEditor().state.doc.toString();
  syncServers([beta]);
  await ui.submit();
  expect(bridge.write).not.toHaveBeenCalled();
  expect(await saved()).toEqual([beta]);
  expect(jsonEditor().state.doc.toString()).toBe(raw);
  expect(screen.getByRole('alert')).toBeInTheDocument();
});

it('does not carry revealed credentials or a previous editor’s save into the next server', async () => {
  const ui = editor([alpha, beta]);
  ui.edit();
  tab('图形表单');
  fireEvent.click(screen.getByRole('button', { name: '显示密码' }));
  expect(screen.getByDisplayValue('fake-alpha')).toHaveAttribute('type', 'text');
  let finish!: () => void;
  bridge.write.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  let save!: Promise<void>;
  act(() => { save = ui.section.mcpToolSubmitRef.current!(); });
  ui.dismiss();
  ui.edit(1);
  tab('图形表单');
  change(screen.getByLabelText(/服务器名称/), 'Beta draft');
  expect.soft(screen.getByDisplayValue('fake-beta')).toHaveAttribute('type', 'password');
  // The secure list is re-read before the write starts.
  await waitFor(() => expect(bridge.write).toHaveBeenCalledTimes(1));
  await act(async () => { finish(); await save; });
  expect(ui.setScreenPosition).not.toHaveBeenCalledWith('center');
  expect(screen.getByLabelText(/服务器名称/)).toHaveValue('Beta draft');
  expect(bridge.write).toHaveBeenCalledTimes(1);
});

it('serializes top-bar saves across 767 → 768 → 767 and allows retry after a failed write', async () => {
  const ui = editor([alpha]);
  ui.edit();
  tab('图形表单');
  change(screen.getByLabelText(/服务器名称/), '修改');
  let fail!: () => void;
  bridge.write.mockImplementationOnce(() => new Promise<void>((_, reject) => {
    fail = () => reject(new Error('offline'));
  }));
  let save!: Promise<void>;
  act(() => { save = ui.section.mcpToolSubmitRef.current!(); });
  ui.resize(768);
  expect.soft(screen.getByRole('button', { name: /保存/ })).toBeDisabled();
  ui.resize(767);
  await ui.submit();
  await act(async () => { fail(); await save; });
  expect(bridge.write).toHaveBeenCalledTimes(1);
  expect(await saved()).toEqual([alpha]);
  expect(screen.getByRole('alert')).toHaveTextContent(/保存/);
  expect(screen.getByLabelText(/服务器名称/)).toHaveValue('修改');
  await ui.submit();
  expect(bridge.write).toHaveBeenCalledTimes(2);
  expect((await saved())[0].name).toBe('修改');
  expect(ui.section.mcpToolSubmitRef.current).toBeNull();
});

it.each([
  ['multiple servers', '{"mcpServers":{"a":{"command":"A"},"b":{"command":"B"}}}'],
  ['missing config', '{"mcpServers":{}}'],
  ['a blank variable', '{"name":"demo","command":"A","env":{" ":"value"}}'],
  ['a repeated JSON variable', '{"name":"demo","command":"A","env":{"KEY":"a","K\\u0045Y":"b"}}'],
  ['a pasted redaction', '{"name":"demo","type":"sse","url":"https://alpha.invalid/mcp","apiKey":"<redacted>"}'],
])('keeps JSON containing %s editable without a partial write', async (_, raw) => {
  const ui = editor([alpha]);
  ui.edit();
  pasteJson(raw);
  await ui.submit();
  expect(bridge.write).not.toHaveBeenCalled();
  expect(await saved()).toEqual([alpha]);
  expect(jsonEditor().state.doc.toString()).toBe(raw);
  expect(screen.getByRole('alert')).toBeInTheDocument();
});

it('keeps row identity, IME commits, equal values, order and field errors through keyboard mode changes', async () => {
  const ui = editor();
  ui.create();
  change(screen.getByLabelText(/服务器名称/), '中文服务器');
  change(screen.getByLabelText(/HTTP 服务地址/), 'https://fixture.invalid/mcp');
  const add = screen.getByRole('button', { name: '添加环境变量' });
  fireEvent.click(add);
  const first = screen.getByLabelText('第 1 个环境变量名称');
  expect.soft(first).toHaveFocus();
  first.focus();
  for (const [composition, committed] of [['ji', '计'], ['计hua', '计划'], ['计划值', '计划值']]) {
    fireEvent.compositionStart(first);
    fireEvent.input(first, { target: { value: composition }, isComposing: true });
    expect(first).toHaveFocus();
    fireEvent.input(first, { target: { value: committed }, isComposing: true });
    fireEvent.compositionEnd(first, { data: committed });
    expect(first).toHaveValue(committed);
  }
  fireEvent.click(add);
  const second = screen.getByLabelText('第 2 个环境变量名称');
  const long = '中文🙂'.repeat(500);
  change(screen.getByLabelText('第 1 个环境变量 计划值 的值'), long);
  change(screen.getByLabelText('第 2 个环境变量 ENV_1 的值'), long);
  change(second, '计划值');
  expect(second).toHaveAccessibleDescription(zh.mcp_server_edit.env_name_duplicate);
  const form = screen.getByRole('tab', { name: '图形表单' });
  form.focus();
  fireEvent.keyDown(form, { key: 'ArrowRight' });
  expect.soft(first).toHaveFocus();
  expect(form).toHaveAttribute('aria-selected', 'true');
  change(second, '  ');
  expect(second).toHaveAccessibleDescription(zh.mcp_server_edit.env_name_required);
  await ui.submit();
  expect.soft(second).toHaveFocus();
  expect(bridge.write).not.toHaveBeenCalled();
  change(second, 'TEST');
  ui.resize(767);
  ui.resize(768);
  ui.resize(844);
  expect(screen.getByRole('dialog', { name: '新增 MCP 工具' })).toBeInTheDocument();
  const active = screen.getByRole('tab', { name: '图形表单' });
  fireEvent.keyDown(active, { key: 'End' });
  const json = JSON.parse(jsonEditor().state.doc.toString());
  expect(Object.entries(json.mcpServers.中文服务器.env)).toEqual([['计划值', long], ['TEST', long]]);
  ui.resize(430);
  tab('图形表单');
  expect(screen.getByLabelText('第 1 个环境变量 计划值 的值')).toHaveValue(long);
  expect(screen.getByLabelText('第 2 个环境变量 TEST 的值')).toHaveValue(long);
  await ui.submit();
  const [created] = await saved();
  expect(created.id).toMatch(/^mcp_\d+$/);
  expect(Object.entries(created.env!)).toEqual([['计划值', long], ['TEST', long]]);
});

it('can undo a row removal after rotation, discard another deletion and reopen unchanged', async () => {
  const ui = editor([alpha]);
  ui.edit();
  tab('图形表单');
  const remove = screen.getByRole('button', { name: '移除第 1 个环境变量 PLAN' });
  remove.focus();
  fireEvent.click(remove);
  expect(screen.getByLabelText('第 1 个环境变量名称')).toHaveValue('ALT');
  expect.soft(document.activeElement).not.toBe(document.body);
  ui.resize(844);
  fireEvent.click(screen.getByRole('button', { name: /撤销.*PLAN/ }));
  expect(screen.getByLabelText('第 1 个环境变量名称')).toHaveFocus();
  expect(screen.getByLabelText('第 1 个环境变量 PLAN 的值')).toHaveValue('same');
  fireEvent.click(screen.getByRole('button', { name: '移除第 2 个环境变量 ALT' }));
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  ui.resize(360);
  ui.edit();
  tab('图形表单');
  expect(screen.queryByRole('button', { name: /撤销/ })).toBeNull();
  expect(screen.getAllByRole('button', { name: /移除第/ })).toHaveLength(2);
  expect(bridge.write).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '移除第 2 个环境变量 ALT' }));
  tab('JSON');
  expect(JSON.parse(jsonEditor().state.doc.toString()).mcpServers.Alpha.env).toEqual({ PLAN: 'same' });
  await ui.submit();
  expect((await saved())[0].env).toEqual({ PLAN: 'same' });
  ui.edit();
  tab('图形表单');
  expect(screen.getAllByRole('button', { name: /移除第/ })).toHaveLength(1);
  expect(screen.queryByRole('button', { name: /撤销/ })).toBeNull();
});

it('edits the effective fields of an older wrapped server without restoring stale credentials', async () => {
  const server = { ...alpha,
    headers: { 'X-Fixture': 'stored' },
    mcpServers: { Alpha: { type: 'streamable_http', url: 'https://old.invalid/', apiKey: '***' } },
  };
  const ui = editor([server]);
  ui.edit();
  tab('图形表单');
  expect(screen.getByLabelText(/HTTP 服务地址/)).toHaveValue(alpha.url);
  expect(screen.getByDisplayValue('fake-alpha')).toHaveAttribute('type', 'password');
  change(screen.getByLabelText(/服务器名称/), 'Edited');
  await ui.submit();
  expect(await saved()).toMatchObject([{ ...alpha, name: 'Edited', headers: server.headers }]);
  ui.edit();
  const config = JSON.parse(jsonEditor().state.doc.toString()).mcpServers.Edited;
  expect(config).toMatchObject({ apiKey: alpha.apiKey, headers: server.headers, env: alpha.env });
});

it('preserves explicit stdio argument boundaries, cwd, framing and duplicate values without launching a process', async () => {
  const ui = editor();
  ui.create();
  tab('JSON');
  const stdio = {
    command: 'fixture-only', args: ['a,b', '  literal  ', '', 'a,b'], env: { ONE: 'x', TWO: 'x' },
    framing: 'content_length', cwd: '/fixture-only',
  };
  pasteJson(JSON.stringify({ mcpServers: { Local: stdio } }));
  tab('图形表单');
  ui.resize(844);
  tab('JSON');
  expect(JSON.parse(jsonEditor().state.doc.toString()).mcpServers.Local).toEqual(stdio);
  fireEvent.click(screen.getByRole('button', { name: '新建' }));
  await waitFor(() => expect(ui.section.mcpToolModal.open).toBe(false));
  expect(await saved()).toMatchObject([{ ...stdio, transportType: 'stdio' }]);
});

it('refuses a built-in or occupied ID and keeps the source unchanged when copying to a unique ID', async () => {
  const ui = editor([alpha]);
  ui.edit();
  const text = jsonEditor().state.doc.toString();
  ui.dismiss();
  ui.create();
  tab('JSON');
  pasteJson(text);
  tab('图形表单');
  const id = screen.getByLabelText('ID');
  for (const value of ['a', '__builtin__tools']) {
    change(id, value);
    await ui.submit();
    expect(bridge.write).not.toHaveBeenCalled();
    expect(id).toHaveFocus();
    expect(id).toHaveAccessibleDescription(zh.mcp_errors.duplicate_id);
  }
  change(id, 'copy');
  change(screen.getByLabelText(/服务器名称/), 'Copy');
  await ui.submit();
  expect(await saved()).toMatchObject([alpha, { ...alpha, id: 'copy', name: 'Copy', enabled: true }]);
});

it('accepts a URL-only legacy websocket record without converting its protocol', async () => {
  const ui = editor([{ id: 'old', name: 'Old', url: 'wss://fixture.invalid/ws' }]);
  ui.edit();
  tab('图形表单');
  expect(screen.getByDisplayValue('wss://fixture.invalid/ws')).toBeInTheDocument();
  await ui.submit();
  expect(await saved()).toMatchObject([{ transportType: 'websocket', url: 'wss://fixture.invalid/ws' }]);
});

it('keeps validation associated with the right field after typing and rotation, then clears panel navigation', async () => {
  await language.changeLanguage('en-US');
  const ui = editor();
  ui.create();
  await ui.submit();
  expect(screen.getByLabelText(/Server Name/)).toHaveFocus();
  expect(screen.getByLabelText(/Server Name/)).toHaveAccessibleDescription(en.validations.enter_tool_name);
  const endpoint = screen.getByLabelText(/HTTP Server Address/);
  expect.soft(endpoint).toHaveAccessibleDescription(en.validations.invalid_http_url);
  change(screen.getByLabelText(/Server Name/), 'Long name'.repeat(120));
  expect.soft(endpoint).toHaveAccessibleDescription(en.validations.invalid_http_url);
  ui.resize(844);
  expect.soft(screen.getByLabelText(/HTTP Server Address/)).toHaveAccessibleDescription(en.validations.invalid_http_url);
  fireEvent.keyDown(screen.getByLabelText(/HTTP Server Address/), { key: 'Escape' });
  expect(ui.section.mcpToolModal.open).toBe(false);
  expect(ui.setScreenPosition).toHaveBeenLastCalledWith('center');
});

it('restores keyboard focus after deleting the last row, without reusing the removed row’s identity', async () => {
  await language.changeLanguage('en-US');
  const user = userEvent.setup();
  const ui = editor();
  ui.create();
  const add = screen.getByRole('button', { name: 'Add Environment Variable' });
  add.focus();
  await user.keyboard('{Enter}');
  const first = screen.getByRole('textbox', { name: 'Environment variable 1 name' });
  expect(first).toHaveFocus();
  await user.keyboard('FIRST{Tab}alpha{Tab}');
  expect(screen.getByRole('button', { name: 'Remove environment variable 1 FIRST' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(add).toHaveFocus();
  await user.keyboard('{Enter}SECOND{Tab}beta');
  await user.click(screen.getByRole('button', { name: 'Undo removal of environment variable 1 FIRST' }));
  expect(screen.getByRole('textbox', { name: 'Value of environment variable 1 FIRST' })).toHaveValue('alpha');
  expect(screen.getByRole('textbox', { name: 'Value of environment variable 2 SECOND' })).toHaveValue('beta');
});

it('blocks a masked API key at the affected input and supports deliberate clearing', async () => {
  const ui = editor([alpha]);
  ui.edit();
  tab('图形表单');
  const key = screen.getByDisplayValue('fake-alpha');
  change(key, '••••••••');
  await ui.submit();
  expect(bridge.write).not.toHaveBeenCalled();
  expect.soft(key).toHaveFocus();
  expect(key).toHaveAccessibleDescription(zh.mcp_errors.masked_value);
  change(key, '');
  await ui.submit();
  expect((await saved())[0].apiKey).toBeFalsy();
});

it('makes each stdio hint reachable by its field name and keeps composition Escape local', () => {
  const ui = editor([{ id: 'local', name: 'Local', transportType: 'stdio', command: 'fixture-only' }]);
  ui.edit();
  ui.resize(844);
  tab('图形表单');
  const command = screen.getByLabelText(zh.mcp_descriptions.command_label);
  fireEvent.keyDown(command, { key: 'Escape', isComposing: true });
  expect(ui.section.mcpToolModal.open).toBe(true);
  expect(screen.queryAllByRole('button', { name: '' })).toHaveLength(0);
});

it('ignores a settings read that was already in flight before a successful edit', async () => {
  const ui = editor([alpha, beta]);
  ui.edit();
  tab('图形表单');
  change(screen.getByLabelText(/服务器名称/), 'Updated');
  let finish!: (raw: string) => void;
  const earlier = new Promise<string>(resolve => { finish = resolve; });
  bridge.invoke.mockReturnValueOnce(earlier);
  window.dispatchEvent(new CustomEvent('systemSettingsChanged', {
    detail: { settingKey: 'mcp.tools.list' },
  }));
  expect(bridge.invoke).toHaveBeenCalledWith('get_setting', { key: 'mcp.tools.list' });
  await ui.submit();
  expect((await saved())[0].name).toBe('Updated');
  await act(async () => { finish(JSON.stringify([alpha, beta])); await earlier; });
  expect(ui.list?.[0].name).toBe('Updated');
  ui.edit();
  expect(JSON.parse(jsonEditor().state.doc.toString()).mcpServers.Updated).toBeDefined();
});

it('does not replace an externally changed credential or a draft with an out-of-date snapshot', async () => {
  const ui = editor([alpha]);
  ui.edit();
  tab('图形表单');
  change(screen.getByLabelText(/服务器名称/), 'My draft');
  syncServers([{ ...alpha, apiKey: 'rotated-fixture' }]);
  await ui.submit();
  expect(bridge.write).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent(zh.mcp_errors.server_changed);
  expect(screen.getByLabelText(/服务器名称/)).toHaveValue('My draft');
  expect((await saved())[0].apiKey).toBe('rotated-fixture');
});

it('does not save copied redaction markers in authorization headers over actual values', async () => {
  const ui = editor([{ ...alpha, headers: { Authorization: 'Bearer stored-fixture' } }]);
  ui.edit();
  const raw = jsonEditor().state.doc.toString().replace('stored-fixture', '<redacted>');
  pasteJson(raw);
  await ui.submit();
  expect(bridge.write).not.toHaveBeenCalled();
  expect(jsonEditor().state.doc.toString()).toBe(raw);
  expect(screen.getByRole('alert')).toHaveTextContent(zh.mcp_errors.masked_value);
});

it('does not resurrect extensions or environment values explicitly removed from JSON', async () => {
  const ui = editor();
  ui.create();
  tab('JSON');
  const base = { type: 'sse', url: 'https://copy.invalid/sse' };
  pasteJson(JSON.stringify({ mcpServers: { New: { ...base, vendor: { retries: 1 }, env: { OLD: 'fixture' } } } }));
  await ui.submit();
  ui.edit();
  const raw = JSON.parse(jsonEditor().state.doc.toString());
  expect(raw.mcpServers.New.vendor).toEqual({ retries: 1 });
  pasteJson(JSON.stringify({ mcpServers: { New: base } }));
  await ui.submit();
  const [stored] = await saved();
  expect(stored.env).toEqual({});
  expect(stored.vendor).toBeUndefined();
  expect(stored.mcpServers).toBeUndefined();
});

it('keeps the focused environment field and selection across a layout change during composition', async () => {
  const ui = editor([alpha, beta]);
  ui.edit();
  tab('图形表单');
  const first = screen.getByLabelText<HTMLInputElement>('第 1 个环境变量 PLAN 的值');
  first.focus();
  fireEvent.compositionStart(first);
  fireEvent.input(first, { target: { value: '连续输入' }, isComposing: true });
  first.setSelectionRange(1, 3);
  await act(async () => { ui.resize(768); });
  const rotated = screen.getByLabelText<HTMLInputElement>('第 1 个环境变量 PLAN 的值');
  expect.soft(rotated).toHaveValue('连续输入');
  expect.soft(rotated).toHaveFocus();
  expect.soft([rotated.selectionStart, rotated.selectionEnd]).toEqual([1, 3]);
  fireEvent.compositionStart(rotated);
  fireEvent.input(rotated, { target: { value: '连续输入二' }, isComposing: true });
  rotated.setSelectionRange(1, 3);
  await act(async () => { ui.resize(767); });
  const returned = screen.getByLabelText<HTMLInputElement>('第 1 个环境变量 PLAN 的值');
  expect(returned).toHaveValue('连续输入二');
  expect(returned).toHaveFocus();
  expect([returned.selectionStart, returned.selectionEnd]).toEqual([1, 3]);
  fireEvent.compositionStart(returned);
  fireEvent.input(returned, { target: { value: '未提交' }, isComposing: true });
  ui.edit(1);
  tab('图形表单');
  const other = screen.getByLabelText('第 1 个环境变量 PLAN 的值');
  expect(other).not.toHaveFocus();
  expect(other).toHaveValue('same');
  await ui.submit();
  expect((await saved())[1].env).toEqual(beta.env);
});

it('retains JSON-only options in a flat import when the saved server is reopened', async () => {
  const ui = editor();
  ui.create();
  tab('JSON');
  const options = { enabled: false, count: 0, names: ['}{', '"env":', '测试'] };
  const flat = { name: 'Web', id: 'custom-id', type: 'sse', url: 'https://copy.invalid/sse', options };
  pasteJson(JSON.stringify(flat));
  await ui.submit();
  expect(await saved()).toMatchObject([flat]);
  ui.edit();
  const reopened = JSON.parse(jsonEditor().state.doc.toString());
  expect(reopened.mcpServers.Web.options).toEqual(options);
  tab('图形表单');
  expect(jsonEditor().state.doc.toString()).toBe(JSON.stringify(reopened, null, 2));
});

it('does not submit a second session while a dismissed write is failing or show its error on that session', async () => {
  const ui = editor([alpha, beta]);
  ui.edit();
  let fail!: () => void;
  bridge.write.mockImplementationOnce(() => new Promise<void>((_, reject) => {
    fail = () => reject(new Error('first request failed'));
  }));
  let pending!: Promise<void>;
  act(() => { pending = ui.section.mcpToolSubmitRef.current!(); });
  expect.soft(screen.queryByRole('status')).toHaveTextContent(zhCommon.actions.saving);
  ui.dismiss();
  ui.edit(1);
  tab('图形表单');
  change(screen.getByLabelText(/服务器名称/), 'Second');
  await ui.submit();
  expect(bridge.write).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('alert')).toHaveTextContent(zh.mcp_errors.save_in_progress);
  await act(async () => { fail(); await pending; });
  expect(screen.queryByText(/first request failed/)).toBeNull();
  expect(screen.getByLabelText(/服务器名称/)).toHaveValue('Second');
  await ui.submit();
  expect(await saved()).toMatchObject([alpha, { ...beta, name: 'Second' }]);
});

it('keeps mobile transport choices consistent in landscape and drops obsolete HTTP addresses on save', async () => {
  const ui = editor();
  ui.create();
  change(screen.getByLabelText(/服务器名称/), 'Socket');
  change(screen.getByLabelText(/HTTP 服务地址/), 'https://old.invalid/');
  const openChoices = () => fireEvent.click(screen.getByRole('button', { name: zh.mcp_descriptions.transport_type }));
  openChoices();
  expect(screen.queryByText(zh.mcp.transport.stdio)).toBeNull();
  fireEvent.click(screen.getByText(zh.mcp.transport.websocket));
  change(screen.getByLabelText(zh.mcp.websocket_url), 'wss://new.invalid/ws');
  ui.resize(844);
  openChoices();
  expect(screen.getByText(zh.mcp.transport.sse)).toBeInTheDocument();
  expect(screen.queryByText(zh.mcp.transport.stdio)).toBeNull();
  ui.resize(430);
  await ui.submit();
  const [row] = await saved();
  expect(row).toMatchObject({ name: 'Socket', transportType: 'websocket', url: 'wss://new.invalid/ws' });
  expect(row.fetch).toBeUndefined();
  expect(row.endpoint).toBeUndefined();
});

it('rebases a draft on a silent peer reorder, addition and deletion without restoring removed rows', async () => {
  const ui = editor([alpha, beta]);
  ui.edit();
  tab('图形表单');
  change(screen.getByLabelText(/服务器名称/), 'Edited');
  const peer = { ...beta, id: 'peer', name: 'Peer' };
  bridge.stored = JSON.stringify([peer, alpha]);
  await ui.submit();
  expect(await saved()).toMatchObject([peer, { ...alpha, name: 'Edited' }]);
  expect(ui.list).toEqual(await saved());
});

it('preserves a conflicting draft and opens the newest server after dismissing it', async () => {
  const ui = editor([alpha]);
  ui.edit();
  tab('图形表单');
  change(screen.getByLabelText(/服务器名称/), 'Draft');
  const changed = { ...alpha, apiKey: 'synthetic-peer' };
  bridge.stored = JSON.stringify([changed]);
  await ui.submit();
  expect(bridge.write).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent(zh.mcp_errors.server_changed);
  expect(screen.getByLabelText(/服务器名称/)).toHaveValue('Draft');
  ui.dismiss();
  ui.edit();
  expect(JSON.parse(jsonEditor().state.doc.toString()).mcpServers.Alpha.apiKey).toBe(changed.apiKey);
});

it('refuses to replace malformed or ambiguous stored rows with an apparently empty settings list', async () => {
  const ui = editor();
  ui.create();
  change(screen.getByLabelText(/服务器名称/), 'New');
  change(screen.getByLabelText(/HTTP 服务地址/), 'http://127.0.0.1:1/mcp');
  for (const value of ['[{', '[null]', JSON.stringify([alpha, alpha])]) {
    bridge.stored = value;
    await ui.submit();
    expect(bridge.stored).toBe(value);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByLabelText(/服务器名称/)).toHaveValue('New');
  }
  bridge.stored = JSON.stringify([beta]);
  await ui.submit();
  expect(bridge.write).toHaveBeenCalledTimes(1);
  expect(await saved()).toMatchObject([beta, { name: 'New' }]);
});

it('keeps a disabled server’s wrapped data and rejects a stale deletion and duplicate ID', async () => {
  const wrapped = { ...alpha, enabled: true, mcpServers: { Alpha: { options: { timeout: 99 } } } };
  const ui = editor([wrapped]);
  bridge.stored = JSON.stringify([wrapped, beta]);
  await act(async () => { expect(await ui.section.handleSaveMcpServer({ enabled: false }, 'a')).toBe(true); });
  expect(await saved()).toEqual([{ ...wrapped, enabled: false }, beta]);
  const changed = { ...alpha, name: 'Other window' };
  bridge.stored = JSON.stringify([changed, beta]);
  await act(async () => { expect(await ui.section.handleDeleteMcpTool('a')).toBe(false); });
  await act(async () => { expect(await ui.section.handleAddMcpTool(beta)).toBe(false); });
  expect(await saved()).toEqual([changed, beta]);
  expect(bridge.write).toHaveBeenCalledTimes(1);
});

it('does not show backend payloads on a failed write and focuses the error before retrying', async () => {
  await language.changeLanguage('en-US');
  const ui = editor([alpha]);
  ui.edit();
  tab(en.mcp_descriptions.form_mode);
  const title = 'Edited 中文 ' + 'W'.repeat(80);
  change(screen.getByLabelText(new RegExp(en.mcp_server_edit.server_name)), title);
  ui.resize(844);
  bridge.write.mockRejectedValueOnce(new Error('sensitive fixture detail'));
  const save = screen.getByRole('button', { name: enCommon.actions.save });
  save.focus();
  await userEvent.setup().keyboard('{Enter}');
  const alert = await screen.findByRole('alert');
  expect.soft(alert).not.toHaveTextContent('sensitive fixture detail');
  expect(alert).toHaveFocus();
  expect(await saved()).toEqual([alpha]);
  ui.resize(430);
  expect(screen.getByRole('alert')).toHaveTextContent(en.mcp_descriptions.save_failed);
  expect(screen.getByLabelText(new RegExp(en.mcp_server_edit.server_name))).toHaveValue(title);
  await ui.submit();
  expect(await saved()).toMatchObject([{ ...alpha, name: title }]);
});

it('applies both successful changes to the same settings window in commit order', async () => {
  const ui = editor([alpha, beta]);
  await act(async () => {
    const results = await Promise.all([
      ui.section.handleSaveMcpServer({ name: 'Edited' }, 'a'),
      ui.section.handleDeleteMcpTool('b'),
    ]);
    expect(results).toEqual([true, true]);
  });
  expect(await saved()).toEqual([{ ...alpha, name: 'Edited' }]);
  expect(ui.list).toEqual(await saved());
});
