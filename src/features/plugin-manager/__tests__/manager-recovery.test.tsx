import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { PluginManagerPanel } from '../PluginManagerPanel';
import { PluginManagerController } from '../controller';
import { HostPluginManagerAdapter, MANAGER_COMMANDS } from '../host-adapter';
import type { PluginConfigState } from '../types';
import { FakePluginManagerAdapter, managedPlugin } from './fixtures';

vi.mock('react-i18next', async () => (await import('./i18nMock')).i18nMock());
const notify = vi.hoisted(() => vi.fn());
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));

const first = managedPlugin({ id: 'community.first', origin: 'community', configurable: true });
const config: PluginConfigState = {
  schema: { type: 'object', dict: {
    label: { type: 'string' }, scale: { type: 'number', meta: { min: 0 } }, enabled: { type: 'boolean' },
  } },
  values: { label: 'initial', scale: 1, enabled: true, hidden: 'original' },
  revision: 'profile-v2',
};

function setup(adapter = new FakePluginManagerAdapter([first])) {
  adapter.config = config;
  const controller = new PluginManagerController(adapter);
  const user = userEvent.setup();
  render(<PluginManagerPanel controller={controller} />);
  const open = async (id = first.id) => {
    await user.click(await screen.findByRole('button', { name: `查看 ${id} 的详情` }));
    return screen.findByRole('dialog');
  };
  return { adapter, controller, user, open };
}

describe('plugin management recovery', () => {
  it.each(['resolved', 'rejected'])('ignores an earlier read (%s) after reopening the same plugin', async outcome => {
    const { adapter, user, open } = setup();
    let finish!: () => void;
    vi.spyOn(adapter, 'readConfig').mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'resolved'
        ? resolve({ ...config, values: { label: 'obsolete' }, revision: 'profile-v1' })
        : reject(new Error('offline'));
    }));
    await open();
    expect(screen.getByText('正在读取配置')).toBeVisible();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await open();
    const input = await screen.findByRole('textbox', { name: 'label' });
    await user.type(input, ' draft');
    await act(async () => { finish(); });
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue('initial draft');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(adapter.calls.saveConfig).toEqual([{
      id: first.id, values: { ...config.values, label: 'initial draft' }, revision: 'profile-v2',
    }]);
  });

  it('keeps edits over a failed conflict reload and only merges them into the fresh host values on explicit save', async () => {
    const { adapter, user, open } = setup();
    adapter.saveResult = { ok: false, code: 'REVISION_CONFLICT' };
    await open();
    const form = await screen.findByTestId('plugin-config-form');
    const label = within(form).getByLabelText('label');
    await user.type(label, ' edited');
    await user.click(within(form).getByRole('button', { name: '保存' }));
    const retry = await screen.findByRole('button', { name: '重新读取' });
    vi.spyOn(adapter, 'readConfig').mockRejectedValueOnce(new Error('offline'));
    await user.click(retry);
    expect(await screen.findByText('offline')).toBeVisible();
    expect(label).toBeInTheDocument();
    expect(label).toHaveValue('initial edited');
    expect(adapter.calls.saveConfig).toHaveLength(1);

    adapter.config = { ...config, revision: 'profile-v3', values: { label: 'other', scale: 3, enabled: false, hidden: 'new' } };
    adapter.saveResult = null;
    await user.click(retry);
    expect(await screen.findByText('修订号 profile-v3')).toBeVisible();
    expect(label).toHaveValue('initial edited');
    expect(within(form).getByLabelText('scale')).toHaveValue(3);
    expect(within(form).getByRole('checkbox')).not.toBeChecked();
    expect(adapter.calls.saveConfig).toHaveLength(1);
    await user.click(within(form).getByRole('button', { name: '保存' }));
    expect(adapter.calls.saveConfig[1]).toEqual({
      id: first.id, values: { ...adapter.config.values, label: 'initial edited' }, revision: 'profile-v3',
    });
  });

  it('accepts a decimal when the schema has no integral step', async () => {
    const { adapter, user, open } = setup();
    await open();
    const scale = await screen.findByRole('spinbutton');
    fireEvent.change(scale, { target: { value: '1.25' } });
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(adapter.calls.saveConfig[0]?.values.scale).toBe(1.25);
  });

  it('offers an inventory retry instead of presenting failed reads as empty lists', async () => {
    const adapter = new FakePluginManagerAdapter([first]);
    adapter.listError = new Error('offline');
    const { user } = setup(adapter);
    const error = await screen.findByTestId('plugin-manager-error');
    expect(screen.queryByTestId('plugin-manager-empty')).toBeNull();
    expect(screen.queryByTestId('plugin-mine-empty')).toBeNull();
    adapter.listError = null;
    await user.click(within(error).getByRole('button', { name: '重试' }));
    expect(await screen.findByTestId('plugin-card')).toHaveAttribute('data-plugin-id', first.id);
    expect(screen.queryByTestId('plugin-manager-error')).toBeNull();
  });

  it('returns keyboard focus to the active filter when enabling removes the opener from the results', async () => {
    const { adapter, user, open } = setup(new FakePluginManagerAdapter([{ ...first, enabled: false, runtime: 'stopped' }]));
    const filter = await screen.findByRole('radio', { name: '已停用' });
    await user.click(filter);
    const detail = await open();
    adapter.plugins = [first];
    within(detail).getByRole('switch').focus();
    await user.keyboard(' ');
    await screen.findByTestId('plugin-no-matches');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(filter).toHaveFocus();
  });

  it('keeps a pending toggle failure on the original plugin after switching drawers', async () => {
    const other = { ...first, id: 'community.second' };
    const { adapter, user, open } = setup(new FakePluginManagerAdapter([first, other]));
    let fail!: () => void;
    vi.spyOn(adapter, 'setEnabled').mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new Error('offline'));
    }));
    await user.click(within(await open()).getByRole('switch'));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const second = await open(other.id);
    await act(async () => { fail(); });
    expect(within(second).queryByTestId('plugin-manager-error')).toBeNull();
    expect(screen.getByTestId('plugin-manager-error')).toHaveTextContent(first.id);
    expect(within(second).getByRole('switch')).toBeEnabled();
  });

  it('shows toggle errors in the matching drawer and clears them on retry', async () => {
    const { adapter, open, user } = setup();
    const dialog = await open();
    adapter.setEnabledResult = { ok: false, code: 'PLUGIN_UNLOAD_BLOCKED', detail: 'busy' };
    const toggle = within(dialog).getByRole('switch');
    await user.click(toggle);
    expect(toggle).toBeChecked();
    expect(within(dialog).queryByTestId('plugin-manager-error')).toHaveTextContent('PLUGIN_UNLOAD_BLOCKED');
    adapter.plugins = [{ ...first, enabled: false, runtime: 'stopped' }];
    adapter.setEnabledResult = { ok: true };
    await user.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(within(dialog).queryByTestId('plugin-manager-error')).toBeNull();
  });

  it('never reports toggle success on a failed readback and keeps the existing list available for retry', async () => {
    const { adapter, user } = setup();
    const toggle = await screen.findByRole('switch');
    notify.mockClear();
    adapter.listError = new Error('offline');
    await user.click(toggle);
    const error = await screen.findByTestId('plugin-manager-error');
    expect(notify).not.toHaveBeenCalledWith('success', expect.any(String));
    expect(toggle).toBeChecked();
    adapter.listError = null;
    adapter.plugins = [{ ...first, enabled: false, runtime: 'stopped' }];
    await user.click(within(error).getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('switch')).not.toBeChecked();
    expect(adapter.calls.setEnabled).toHaveLength(1);
  });

  it('does not resurrect a removed plugin’s drawer and its old settings when the id appears again', async () => {
    const { adapter, open, controller, user } = setup();
    await open();
    await user.type(await screen.findByLabelText('label'), ' draft');
    adapter.plugins = [];
    await act(async () => { await controller.refresh(); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    adapter.plugins = [{ ...first, version: '2.0.0' }];
    await act(async () => { await controller.refresh(); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(controller.getSnapshot().config).toBeNull();
  });

  it('keeps the post-toggle inventory when a config read for the same profile revision answers first', async () => {
    let enabled = true;
    let revision = 'r1';
    let release!: () => void;
    const invoke = vi.fn(async (command: string) => {
      if (command === MANAGER_COMMANDS.list) {
        if (revision === 'r2') await new Promise<void>(resolve => { release = resolve; });
        return { revision, plugins: [{ ...first, enabled, state: enabled ? 'running' : 'disabled', hasConfig: true }] };
      }
      if (command === MANAGER_COMMANDS.setEnabled) {
        enabled = false;
        revision = 'r2';
        return { revision };
      }
      if (command === MANAGER_COMMANDS.config) return { revision, schema: null, values: {} };
      throw new Error('Unexpected call');
    });
    const controller = new PluginManagerController(new HostPluginManagerAdapter({
      platform: 'desktop', invoke: invoke as never, choosePackage: vi.fn(),
    }));
    await controller.start();
    const toggle = controller.setEnabled(first.id, false);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await controller.openConfig(first.id);
    release();
    await toggle;
    expect(controller.getSnapshot().plugins[0].enabled).toBe(false);
  });
});
