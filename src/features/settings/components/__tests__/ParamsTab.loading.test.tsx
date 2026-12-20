import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTranslation } from 'react-i18next';
import type { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { saveSetting } from '@/utils/settingsApi';
import { showGlobalNotification } from '@/components/UnifiedNotification';

import { ParamsTab } from '../ParamsTab';
import { useSettingsParamsSection } from '../useSettingsParamsSection';
import type { SettingsExtra } from '../hookDepsTypes';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty' as const, init: () => {} },
  useTranslation: () => ({
    t: (key: string, fallback?: string | Record<string, unknown>) =>
      typeof fallback === 'string' ? fallback : key,
  }),
}));

vi.mock('../PdfSettingsSection', () => ({
  PdfSettingsSection: () => <div>PdfSettingsSection</div>,
}));

vi.mock('../OcrSettingsSection', () => ({
  OcrSettingsSection: () => <div>OcrSettingsSection</div>,
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/utils/settingsApi', () => ({ saveSetting: vi.fn() }));

const timeoutKey = 'chat.stream.timeout_ms';
const autoCancelKey = 'chat.stream.auto_cancel_on_timeout';
const ftsKey = 'rag.hybrid.fts_prefilter.enabled';
const invoke = vi.fn();

// The shell owns the state and handlers while navigation remounts the tab.
function Harness({ visible = true }: { visible?: boolean }) {
  const [extra, setExtra] = React.useState<SettingsExtra>({});
  const { t } = useTranslation();
  const props = { extra, setExtra, invoke: invoke as typeof tauriInvoke };
  const handlers = useSettingsParamsSection({ ...props, t });
  return visible ? <ParamsTab {...props} {...handlers} /> : null;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function editTimeout(value: string) {
  const input = screen.getByRole('spinbutton');
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
}

beforeEach(() => {
  vi.mocked(showGlobalNotification).mockClear();
  vi.mocked(saveSetting).mockReset().mockResolvedValue(undefined);
  invoke.mockReset().mockImplementation(async (_cmd, { key }) => key === timeoutKey ? '120000' : null);
});

describe('ParamsTab loading states', () => {
  it('does not render async-loaded switches until params are loaded', () => {
    render(
      <ParamsTab
        extra={{ paramsLoaded: false }}
        setExtra={vi.fn()}
        invoke={null}
        handleSaveChatStreamTimeout={vi.fn()}
        handleToggleChatStreamAutoCancel={vi.fn()}
      />,
    );

    expect(screen.queryByRole('switch', { name: 'common:settings.chat_stream.auto_cancel_label' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'settings:field_labels.semantic_search_fts_filter' })).not.toBeInTheDocument();
    expect(screen.getByRole('spinbutton')).toBeDisabled();
  });

  it('keeps a failed read distinct from an empty setting and allows retry without writing defaults', async () => {
    invoke.mockImplementation(async (_cmd, { key }) => {
      if (key === timeoutKey) throw new Error('read failed');
      return null;
    });
    render(<Harness />);
    const retry = await screen.findByRole('button', { name: 'common:retry' });
    invoke.mockImplementation(async (_cmd, { key }) => key === timeoutKey ? '90001' : null);
    fireEvent.click(retry);
    const input = await screen.findByDisplayValue('91');
    fireEvent.blur(input);
    expect(saveSetting).not.toHaveBeenCalled();
  });

  it('ignores stale reads from the first StrictMode mount', async () => {
    const first = deferred<string>();
    let timeoutReads = 0;
    invoke.mockImplementation(async (_cmd, { key }) => {
      if (key !== timeoutKey) return null;
      return ++timeoutReads === 1 ? first.promise : '120000';
    });
    render(<React.StrictMode><Harness /></React.StrictMode>);
    const input = await screen.findByDisplayValue('120');
    fireEvent.change(input, { target: { value: '45' } });
    await act(async () => first.resolve('30000'));
    expect(input).toHaveValue(45);
  });

  it('does not overwrite an in-progress edit when the previous save completes after switching tabs', async () => {
    const first = deferred<void>();
    vi.mocked(saveSetting).mockReturnValueOnce(first.promise);
    const view = render(<Harness />);
    await screen.findByDisplayValue('120');
    editTimeout('30');
    view.rerender(<Harness visible={false} />);
    view.rerender(<Harness />);
    const input = screen.getByRole('spinbutton');
    fireEvent.change(input, { target: { value: '45' } });
    await act(async () => first.resolve());
    expect(input).toHaveValue(45);
    fireEvent.blur(input);
    await waitFor(() => expect(saveSetting).toHaveBeenLastCalledWith(timeoutKey, '45000'));
  });

  it('serializes successive writes including reverting to the initial value while the first write is pending', async () => {
    const first = deferred<void>();
    vi.mocked(saveSetting).mockReturnValueOnce(first.promise);
    render(<Harness />);
    await screen.findByDisplayValue('120');
    editTimeout('30');
    editTimeout('120');
    expect(saveSetting).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve());
    expect(saveSetting).toHaveBeenLastCalledWith(timeoutKey, '120000');
    expect(screen.getByRole('spinbutton')).toHaveValue(120);
  });

  it('can retry a failed queued revert even when the original save also failed', async () => {
    const first = deferred<void>();
    vi.mocked(saveSetting).mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('second failure'));
    render(<Harness />);
    await screen.findByDisplayValue('120');
    editTimeout('30');
    editTimeout('120');
    await act(async () => first.reject(new Error('first failure')));
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
    expect(saveSetting).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'common:retry' })).not.toBeInTheDocument());
  });

  it('keeps legacy FTS fallback read-only when there is no current key', async () => {
    invoke.mockImplementation(async (_cmd, { key }) => key === 'search.chat.semantic.fts_prefilter.enabled' ? '0' : null);
    render(<Harness />);
    const toggle = await screen.findByRole('switch', { name: 'settings:field_labels.semantic_search_fts_filter' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(invoke).toHaveBeenLastCalledWith('save_setting', { key: ftsKey, value: '1' });
  });

  it('retains failed edits and lets the user retry without retyping', async () => {
    vi.mocked(saveSetting).mockRejectedValueOnce(new Error('write failed'));
    const view = render(<Harness />);
    await screen.findByDisplayValue('120');
    editTimeout('30');
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith('error', expect.any(String)));
    view.rerender(<Harness visible={false} />);
    view.rerender(<Harness />);
    expect(screen.getByRole('spinbutton')).toHaveValue(30);
    fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith('success', expect.any(String)));
    expect(vi.mocked(saveSetting).mock.calls).toEqual([[timeoutKey, '30000'], [timeoutKey, '30000']]);
    expect(screen.queryByRole('button', { name: 'common:retry' })).not.toBeInTheDocument();
  });

  it('rejects out-of-range values, but preserves explicit zero and empty reset', async () => {
    render(<Harness />);
    await screen.findByDisplayValue('120');
    editTimeout('86401');
    expect(saveSetting).not.toHaveBeenCalled();
    editTimeout('0');
    await waitFor(() => expect(saveSetting).toHaveBeenCalledWith(timeoutKey, '0'));
    editTimeout('');
    await waitFor(() => expect(saveSetting).toHaveBeenCalledWith(timeoutKey, ''));
  });

  it.each([
    [autoCancelKey, 'common:settings.chat_stream.auto_cancel_label'],
    [ftsKey, 'settings:field_labels.semantic_search_fts_filter'],
  ])('blocks a second %s write across tab changes, rolls back on failure and permits retry', async (key, name) => {
    const pending = deferred<void>();
    const view = render(<Harness />);
    const toggle = () => screen.getByRole('switch', { name });
    await screen.findByDisplayValue('120');
    if (key === ftsKey) invoke.mockReturnValueOnce(pending.promise);
    else vi.mocked(saveSetting).mockReturnValueOnce(pending.promise);
    fireEvent.click(toggle());
    view.rerender(<Harness visible={false} />);
    view.rerender(<Harness />);
    expect(toggle()).toBeDisabled();
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    await act(async () => pending.reject(new Error('write failed')));
    expect(toggle()).toBeEnabled();
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(toggle());
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith('success', expect.any(String)));
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    if (key === ftsKey) expect(invoke).toHaveBeenCalledWith('save_setting', { key, value: '0' });
    else expect(saveSetting).toHaveBeenCalledWith(key, '0');
  });
});
