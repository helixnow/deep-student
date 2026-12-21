import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OcrSettingsSection } from '../OcrSettingsSection';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));

const settings = new Map<string, string>();
const preview = 'indexing.pdf_preview_max_pages';
const threshold = 'ocr.pdf_text_threshold';
const host = async (command: string, { key, value }: { key: string; value?: string }) => {
  if (command === 'get_setting' || command === 'vfs_get_indexing_config') return settings.get(key) ?? null;
  if (command === 'save_setting' || command === 'vfs_set_indexing_config') {
    settings.set(key, value!);
    return;
  }
  throw new Error(command);
};

describe('OCR strategy and document import settings', () => {
  beforeEach(() => {
    settings.clear();
    invoke.mockReset().mockImplementation(host);
    notify.mockReset();
  });

  it('saves zero in the same store as upload, then restores the named slider and custom preview limit', async () => {
    settings.set(preview, '87');
    const page = render(<OcrSettingsSection />);
    const slider = await screen.findByRole('slider');
    fireEvent.change(slider, { target: { value: '0' } });
    await waitFor(() => expect(notify).toHaveBeenCalledWith('success', 'common:config_saved'));
    expect(settings.get(threshold)).toBe('0');
    page.unmount();
    render(<OcrSettingsSection />);
    expect(await screen.findByRole('slider', { name: 'settings:ocr.pdf.threshold' })).toHaveValue('0');
    expect(screen.getByRole('button', { name: /settings:ocr.pdf.preview_max_pages/ })).toHaveAttribute('data-value', '87');
  });

  it.each([['0', '0'], ['250chars', '100'], ['+350', '350']])('parses stored threshold %s like the upload service', async (raw, expected) => {
    settings.set(threshold, raw);
    settings.set(preview, '50abc');
    render(<OcrSettingsSection />);
    expect(await screen.findByRole('slider')).toHaveValue(expected);
    expect(screen.getByRole('button', { name: /settings:ocr.pdf.preview_max_pages/ })).toHaveAttribute('data-value', '0');
  });

  it('offers retry on failed reads without showing defaults as saved values', async () => {
    settings.set('ocr.enabled', 'false');
    invoke.mockRejectedValueOnce(new Error('offline'));
    render(<OcrSettingsSection />);
    await screen.findByRole('alert');
    expect(screen.queryByRole('switch')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
    expect(await screen.findByRole('switch', { name: 'settings:ocr.general.enabled' })).not.toBeChecked();
    expect(screen.getByRole('slider')).toBeDisabled();
    expect(screen.getByRole('button', { name: /preview_max_pages/ })).toBeEnabled();
  });

  it('ignores a slower first mount read when StrictMode already restored newer settings', async () => {
    let resolve!: (value: string) => void;
    invoke.mockImplementationOnce(() => new Promise<string>(done => { resolve = done; }));
    settings.set('ocr.enabled', 'false');
    render(<React.StrictMode><OcrSettingsSection /></React.StrictMode>);
    const toggle = await screen.findByRole('switch', { name: 'settings:ocr.general.enabled' });
    expect(toggle).not.toBeChecked();
    await act(async () => resolve('true'));
    expect(toggle).not.toBeChecked();
  });

  it('keeps controls locked through a partial reset and reconciles every stored value after the last write', async () => {
    settings.set('ocr.images', 'false');
    settings.set(threshold, '450');
    settings.set(preview, '50');
    let finish!: () => void;
    invoke.mockImplementation(async (command, args) => {
      if (command === 'save_setting' && args.key === 'ocr.images') throw new Error('write failed');
      if (command === 'vfs_set_indexing_config') await new Promise<void>(resolve => { finish = resolve; });
      return host(command, args);
    });
    render(<OcrSettingsSection />);
    const reset = await screen.findByRole('button', { name: 'common:actions.reset' });
    await act(async () => fireEvent.click(reset));
    expect(reset).toBeDisabled();
    expect(notify).not.toHaveBeenCalled();
    await act(async () => finish());
    await waitFor(() => expect(notify).toHaveBeenCalledWith('error', expect.any(String)));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('slider')).toHaveValue('100');
    expect(screen.getByRole('switch', { name: 'settings:ocr.images.enabled' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: /preview_max_pages/ })).toHaveAttribute('data-value', '0');
  });
});

it('keeps dragging and keyboard repeats responsive while persisting only the latest queued value', async () => {
  settings.clear();
  notify.mockReset();
  let release!: () => void;
  const writes: string[] = [];
  invoke.mockReset().mockImplementation(async (command, args) => {
    if (command === 'save_setting') {
      writes.push(args.value);
      if (writes.length === 1) await new Promise<void>(done => { release = done; });
      else return false;
    }
    return host(command, args);
  });
  render(<OcrSettingsSection />);
  const slider = await screen.findByRole('slider');
  fireEvent.change(slider, { target: { value: '200' } });
  expect(slider).toBeEnabled();
  fireEvent.change(slider, { target: { value: '250' } });
  fireEvent.change(slider, { target: { value: '300' } });
  expect(slider).toHaveValue('300');
  expect(writes).toEqual(['200']);
  await act(async () => release());
  expect(writes).toEqual(['200', '300']);
  expect(settings.get(threshold)).toBe('200');
  expect(slider).toHaveValue('200');
  expect(notify).toHaveBeenCalledExactlyOnceWith('error', 'settings:ocr.saveFailed');
});
