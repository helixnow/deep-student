import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiConfig } from '@/types';
import { OcrEngineCard } from '../OcrEngineCard';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/components/ui/ProviderIcon', () => ({ ProviderIcon: () => null }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

const api = (id: string, overrides: Partial<ApiConfig> = {}) => ({
  id, model: 'vision-' + id, name: 'Model ' + id, enabled: true, isMultimodal: true, ...overrides,
} as ApiConfig);
const engine = (id: string, enabled = true) => ({
  configId: id, model: 'vision-' + id, name: 'Model ' + id, engineType: 'generic_vlm',
  enabled, priority: 0, isFree: false, supportsGrounding: false,
});
let engines: ReturnType<typeof engine>[];
let thinking: boolean;
const host = async (command: string, args?: Record<string, any>) => {
  if (command === 'get_available_ocr_models') return engines.map(row => ({ ...row }));
  if (command === 'get_ocr_engines') return [{ engineType: 'generic_vlm' }];
  if (command === 'get_ocr_thinking_enabled') return thinking;
  if (command === 'set_ocr_thinking_enabled') thinking = args!.enabled;
  else if (command === 'add_ocr_engine') engines.push(engine(args!.configId));
  else if (command === 'remove_ocr_engine') engines = engines.filter(row => row.configId !== args!.configId);
  else if (command === 'update_ocr_engine_priority') engines = args!.engineList.map(
    ({ configId, enabled }: { configId: string; enabled: boolean }) => engine(configId, enabled),
  );
  else throw new Error(command);
  return true;
};

const report = vi.fn();
const card = (apis = [api('a'), api('b')], chat = apis) => (
  <OcrEngineCard apiConfigs={apis} getAllEnabledApis={() => chat} toUnifiedModelInfo={rows => rows}
    onConfiguredChange={report} />
);
const row = (name: string) => screen.getByRole('group', { name });
const toggle = (name: string) => within(row(name)).getByRole('switch');
const add = () => screen.getByRole('button', { name: /ocr.add_engine/ });
async function chooseModel() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: /ocr.add_engine/ }));
  const trigger = screen.getByRole('button', { name: /select_multimodal_model/ });
  await user.click(trigger);
  return { user, trigger };
}

describe('OCR engine configuration', () => {
  beforeEach(() => {
    engines = [engine('a')];
    thinking = false;
    report.mockReset();
    notify.mockReset();
    invoke.mockReset().mockImplementation(host);
  });

  it('keeps load failure distinct from an empty list and retries without changing the summary', async () => {
    invoke.mockRejectedValueOnce(new Error('offline'));
    render(card());
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(report).not.toHaveBeenCalled();
    expect(screen.queryByText('settings:ocr.no_engines')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
    await waitFor(() => expect(report).toHaveBeenLastCalledWith(true));
  });

  it('ignores a stale focus refresh that finishes after a toggle', async () => {
    render(card());
    await screen.findByText('Model a');
    let resolve!: (rows: typeof engines) => void;
    invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    fireEvent(window, new Event('focus'));
    fireEvent.click(toggle('Model a'));
    await waitFor(() => expect(report).toHaveBeenLastCalledWith(false));
    await act(async () => resolve([engine('a')]));
    expect(toggle('Model a')).not.toBeChecked();
    expect(report).toHaveBeenLastCalledWith(false);
  });

  it('rolls back a failed write even when the bridge remains offline', async () => {
    render(card());
    await screen.findByText('Model a');
    invoke.mockRejectedValue({ message: 'offline' });
    fireEvent.click(toggle('Model a'));
    await waitFor(() => expect(notify).toHaveBeenCalled());
    expect(toggle('Model a')).toBeChecked();
    expect(report).toHaveBeenLastCalledWith(true);
    expect(notify.mock.calls[0][1]).not.toContain('[object Object]');
  });

  it('keeps thinking changes exclusive, restores them on return, and rolls back an explicit refusal', async () => {
    render(card());
    await screen.findByText('Model a');
    const control = screen.getByRole('switch', { name: 'settings:ocr.thinking_label' });
    let resolve!: (ok: boolean) => void;
    invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    fireEvent.click(control);
    expect(control).toBeDisabled();
    expect(add()).toBeDisabled();
    await act(async () => resolve(false));
    expect(control).not.toBeChecked();
    thinking = true;
    fireEvent(window, new Event('online'));
    await waitFor(() => expect(control).toBeChecked());
  });

  it('excludes disabled, missing and non-visual configurations from readiness and test dispatch', async () => {
    engines = [engine('a'), engine('b'), engine('gone')];
    render(card([api('a', { enabled: false }), api('b', { isMultimodal: false })]));
    await screen.findByText('Model a');
    expect(report).toHaveBeenLastCalledWith(false);
    expect(screen.getAllByText('settings:searchEngine.unavailable')).toHaveLength(3);
    expect(screen.queryByText('settings:ocr.primary')).toBeNull();
    expect(screen.queryByRole('button', { name: /comparison_test/ })).toBeNull();
  });

  it('offers dedicated OCR profiles even when absent from the chat list, with keyboard access to search', async () => {
    const vision = api('b', { model: 'PaddlePaddle/PaddleOCR-VL-1.5', name: '' });
    render(card([api('a'), vision], [api('a')]));
    const { user, trigger } = await chooseModel();
    await user.tab();
    expect(screen.getByRole('searchbox')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    await user.keyboard('{Enter}');
    const option = await screen.findByRole('button', { name: /PaddleOCR/ });
    await user.click(option);
    expect(invoke).toHaveBeenCalledWith('add_ocr_engine', { configId: 'b', model: vision.model, name: vision.model });
    expect(await screen.findByRole('group', { name: 'Model b' })).toBeVisible();
  });

  it('does not announce add success if the readback fails and recovers without duplicate writes', async () => {
    render(card());
    const { user } = await chooseModel();
    const option = screen.getByRole('button', { name: /vision-b|Model b/ });
    let fail = false;
    invoke.mockImplementation(async (command, args) => {
      if (command === 'add_ocr_engine') fail = true;
      if (command === 'get_available_ocr_models' && fail) throw new Error('offline');
      return host(command, args);
    });
    await user.click(option);
    expect(notify).not.toHaveBeenCalledWith('success', expect.anything());
    fail = false;
    fireEvent.click(await screen.findByRole('button', { name: 'common:retry' }));
    expect(await screen.findByRole('group', { name: 'Model b' })).toBeVisible();
    expect(invoke.mock.calls.filter(([command]) => command === 'add_ocr_engine')).toHaveLength(1);
  });

  it('persists order, toggles, and a confirmed removal, leaving cancelled removals untouched', async () => {
    engines.push(engine('b'));
    const user = userEvent.setup();
    const page = render(card());
    await user.click(await screen.findByRole('button', { name: /move_up Model b/ }));
    await user.click(toggle('Model a'));
    expect(engines.map(item => [item.configId, item.enabled])).toEqual([['b', true], ['a', false]]);
    await user.click(screen.getByRole('button', { name: /delete Model b/ }));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(engines).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: /delete Model b/ }));
    await user.click(await screen.findByRole('button', { name: 'common:delete' }));
    await waitFor(() => expect(engines).toHaveLength(1));
    page.unmount();
    render(card());
    await screen.findByText('Model a');
    expect(toggle('Model a')).not.toBeChecked();
    expect(screen.queryByText('Model b')).toBeNull();
    expect(report).toHaveBeenLastCalledWith(false);
  });
});

it('keeps the selected image when reasoning fails to save and discards prior results on profile replacement', async () => {
  engines = [engine('a')];
  thinking = false;
  report.mockReset();
  notify.mockReset();
  invoke.mockReset().mockImplementation(async (cmd, args) => {
    if (cmd === 'set_ocr_thinking_enabled') throw new Error('offline');
    if (cmd === 'test_ocr_engine') return {
      success: true, engineName: 'Model a', engineType: 'generic_vlm', text: 'first result', regions: [], elapsedMs: 12,
    };
    return host(cmd, args);
  });
  const view = render(card());
  fireEvent.click(await screen.findByRole('button', { name: 'settings:ocr.engine_test' }));
  fireEvent.change(document.querySelector('input[type=file]')!, {
    target: { files: [new File(['local'], 'test.png', { type: 'image/png' })] },
  });
  fireEvent.load(await screen.findByAltText('settings:ocr.test_image'));
  await act(async () => fireEvent.click(screen.getByRole('switch', { name: 'settings:ocr.thinking_label' })));
  expect(screen.getByAltText('settings:ocr.test_image')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /ocr.start_test/ }));
  await screen.findByText('first result');
  engines = [{ ...engine('a'), model: 'new-vision', name: 'Replacement' }];
  view.rerender(card([api('a', { model: 'new-vision', name: 'Replacement' })]));
  await waitFor(() => expect(screen.queryByText('first result')).toBeNull());
  expect(await screen.findByRole('group', { name: 'Replacement' })).toBeVisible();
  expect(screen.getByAltText('settings:ocr.test_image')).toBeVisible();
});

describe('OCR engine identity, keyboard operations and other windows', () => {
  beforeEach(() => {
    engines = [engine('a'), engine('b'), engine('c')].map((item, priority) => ({ ...item, priority }));
    thinking = false;
    report.mockReset();
    notify.mockReset();
    invoke.mockReset().mockImplementation(host);
  });

  const editor = () => card([api('a'), api('b'), api('c')]);

  it('keeps duplicate names distinct across moves, even within one vendor and model', async () => {
    engines = engines.map(item => ({ ...item, model: 'same', name: '同名 OCR' }));
    const apis = engines.map(item => api(item.configId, {
      name: item.name, model: item.model, vendorName: item.configId === 'a' ? 'Alpha' : 'Beta',
    }));
    render(card(apis));
    const labels = () => screen.getAllByRole('group').map(group => group.getAttribute('aria-label')!);
    await screen.findAllByRole('group');
    const before = labels();
    expect(new Set(before).size).toBe(3);
    for (const name of before) {
      expect(name).toContain('同名 OCR');
      expect(within(row(name)).getByRole('switch', { name })).toBeVisible();
      expect(screen.getByRole('button', { name: 'settings:a11y.delete ' + name })).toBeVisible();
    }
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd !== 'update_ocr_engine_priority') return host(cmd, args);
      engines = args.engineList.map(({ configId }: { configId: string }) =>
        engines.find(item => item.configId === configId)!);
      return true;
    });
    await userEvent.setup().click(screen.getByRole('button', { name: 'settings:ocr.move_up ' + before[2] }));
    expect(labels()).toEqual([before[0], before[2], before[1]]);
  });

  it('keeps focus on the moved engine at the first and last positions and after a removal', async () => {
    const user = userEvent.setup();
    render(editor());
    const move = await screen.findByRole('button', { name: /move_up Model b/ });
    move.focus();
    await user.keyboard('{Enter}');
    expect(toggle('Model b')).toHaveFocus();
    const down = screen.getByRole('button', { name: /move_down Model b/ });
    down.focus();
    await user.keyboard('{Enter}');
    expect(down).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(toggle('Model b')).toHaveFocus();
    await user.keyboard(' ');
    expect(toggle('Model b')).not.toBeChecked();
    expect(toggle('Model b')).toHaveFocus();
    const remove = screen.getByRole('button', { name: /delete Model b/ });
    remove.focus();
    await user.keyboard('{Enter}{Escape}');
    await waitFor(() => expect(remove).toHaveFocus());
    await user.keyboard('{Enter}');
    await user.click(await screen.findByRole('button', { name: 'common:delete' }));
    await waitFor(() => expect(toggle('Model c')).toHaveFocus());
  });

  it('keeps a pending move exclusive without taking focus back after the user tabs elsewhere', async () => {
    const user = userEvent.setup();
    render(editor());
    const move = await screen.findByRole('button', { name: /move_down Model a/ });
    let release!: (ok: boolean) => void;
    invoke.mockImplementationOnce(() => new Promise(done => { release = done; }));
    move.focus();
    await user.keyboard('{Enter}');
    expect(move).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'update_ocr_engine_priority')).toHaveLength(1);
    await user.tab();
    const destination = document.activeElement;
    expect(destination).not.toBe(document.body);
    await act(async () => release(false));
    expect(destination).toHaveFocus();
    expect(screen.getAllByRole('group')[0]).toBe(row('Model a'));
  });

  it('reads back a merged switch, and sends the list as originally seen', async () => {
    render(editor());
    const move = await screen.findByRole('button', { name: /move_up Model b/ });
    const original = engines.map(item => ({ ...item }));
    invoke.mockImplementationOnce(async () => {
      engines = [engine('b'), engine('a'), engine('c', false)];
      return true;
    });
    await userEvent.setup().click(move);
    expect(invoke).toHaveBeenCalledWith('update_ocr_engine_priority', expect.objectContaining({ base: original }));
    expect(toggle('Model c')).not.toBeChecked();
    expect(screen.getAllByRole('group')[0]).toBe(row('Model b'));
  });

  it('confirms the original row across a refresh and reloads a conflict without reporting success', async () => {
    const user = userEvent.setup();
    render(editor());
    await user.click(await screen.findByRole('button', { name: /delete Model b/ }));
    const original = engines[1];
    engines[1] = { ...engine('b'), name: 'Replacement' };
    await act(async () => { fireEvent(window, new Event('online')); });
    invoke.mockRejectedValueOnce({ error_type: 'Conflict' });
    await user.click(screen.getByRole('button', { name: 'common:delete' }));
    expect(invoke).toHaveBeenCalledWith('remove_ocr_engine', { configId: 'b', base: original });
    expect(row('Replacement')).toBeVisible();
    expect(notify).toHaveBeenCalledWith('error', 'settings:ocr.edit_conflict');
    expect(notify).not.toHaveBeenCalledWith('success', expect.anything());
  });

  it('labels the engine used first for free text, prioritizing dedicated OCR within enabled rows', async () => {
    engines[1] = { ...engine('b'), engineType: 'paddle_ocr_vl' };
    render(editor());
    const primary = await screen.findByText('settings:ocr.primary');
    expect(row('Model b')).toContainElement(primary);
    await userEvent.setup().click(toggle('Model b'));
    expect(row('Model a')).toContainElement(screen.getByText('settings:ocr.primary'));
  });
});

describe('OCR save focus and retries', () => {
  beforeEach(() => {
    engines = [engine('a')];
    thinking = false;
    notify.mockReset();
    invoke.mockReset().mockImplementation(host);
  });

  it('moves from the last removed engine to Add, and from Add to the rebuilt engine', async () => {
    const user = userEvent.setup();
    render(card());
    const remove = await screen.findByRole('button', { name: /delete Model a/ });
    remove.focus();
    await user.keyboard('{Enter}');
    const confirm = await screen.findByRole('button', { name: 'common:delete' });
    confirm.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(add()).toHaveFocus());
    expect(screen.getByText('settings:ocr.no_engines')).toBeVisible();
    await user.keyboard('{Enter}');
    const trigger = screen.getByRole('button', { name: /select_multimodal_model/ });
    trigger.focus();
    await user.keyboard('{Enter}');
    const option = await screen.findByRole('button', { name: /vision-a|Model a/ });
    option.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(toggle('Model a')).toHaveFocus());
  });

  it('returns to the selector after a failed add and accepts a keyboard retry', async () => {
    render(card());
    const { user, trigger } = await chooseModel();
    invoke.mockRejectedValueOnce({ message: 'offline' });
    const option = screen.getByRole('button', { name: /vision-b|Model b/ });
    option.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(notify).toHaveBeenCalledWith('error', 'settings:ocr.saveFailed');
    expect(engines).toHaveLength(1);
    await user.keyboard('{Enter}');
    await user.click(await screen.findByRole('button', { name: /vision-b|Model b/ }));
    expect(engines.map(e => e.configId)).toEqual(['a', 'b']);
  });

  it('restores the reasoning switch when disabling it blurred the control', async () => {
    render(card());
    const control = await screen.findByRole('switch', { name: 'settings:ocr.thinking_label' });
    let finish!: () => void;
    invoke.mockImplementationOnce(() => {
      // jsdom ignores blur() on a disabled button. Emulate Chromium blur before React commits disabled.
      control.blur();
      return new Promise(done => { finish = () => done(true); });
    });
    control.focus();
    fireEvent.click(control);
    expect(control).toBeDisabled();
    expect(document.body).toHaveFocus();
    await act(async () => finish());
    expect(control).toHaveFocus();
    expect(control).toBeChecked();
  });
});

it('respects a fresher host capability check when the local model catalogue is stale', async () => {
  engines = [engine('a'), engine('b')];
  thinking = false;
  report.mockReset();
  invoke.mockReset().mockImplementation(async (cmd, args) => cmd === 'get_available_ocr_models'
    ? [{ ...engines[0], unavailable: true }, engines[1]] : host(cmd, args));
  render(card());
  await screen.findByText('Model a');
  expect(row('Model b')).toContainElement(screen.getByText('settings:ocr.primary'));
  expect(toggle('Model a')).toHaveAccessibleDescription('settings:searchEngine.unavailable');
  expect(toggle('Model a')).toBeChecked();
  expect(screen.getByRole('button', { name: 'settings:ocr.engine_test' })).toBeVisible();
});
