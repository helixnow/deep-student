import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OcrEngineTestPanel } from '../OcrEngineTestPanel';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

const model = (id: string, enabled = true) => ({
  configId: id, model: 'vision-' + id, name: 'Vision ' + id, engineType: 'generic_vlm',
  isFree: false, supportsGrounding: false, enabled,
});
const response = (text: string) => ({
  success: true, engineType: 'generic_vlm', engineName: 'Vision a', text, regions: [], elapsedMs: 32, error: null,
});
const panel = (...ids: string[]) => <OcrEngineTestPanel availableModels={ids.map(id => model(id))} />;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC';
const image = () => new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], 'sample.png', { type: 'image/png' });
const fileInput = () => document.querySelector<HTMLInputElement>('input[type=file]')!;
const select = (file: File) => fireEvent.change(fileInput(), { target: { files: [file] } });
const start = () => screen.getByRole('button', { name: /ocr.start_test/ });
async function upload() {
  select(image());
  fireEvent.load(await screen.findByRole('img', { name: 'settings:ocr.test_image' }));
}
function pendingTest() {
  let resolve!: (value: ReturnType<typeof response>) => void;
  invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  return async () => act(async () => resolve(response('stale result')));
}

describe('OCR comparison with isolated images and a local command double', () => {
  beforeEach(() => {
    notify.mockReset();
    invoke.mockReset().mockResolvedValue(response('recognized'));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('opens the picker by keyboard and rejects a dropped PDF without a test call', async () => {
    const user = userEvent.setup();
    const { container } = render(panel('a'));
    const click = vi.spyOn(fileInput(), 'click').mockImplementation(() => {});
    const button = screen.getByRole('button', { name: /ocr.upload_hint/ });
    button.focus();
    await user.keyboard('{Enter}');
    expect(click).toHaveBeenCalledTimes(1);
    fireEvent.drop(container.querySelector('[data-zone-id="ocr-test-upload"]')!, {
      dataTransfer: { files: [new File(['%PDF-1.4'], 'document.pdf', { type: 'application/pdf' })] },
    });
    expect(notify).toHaveBeenCalledWith('warning', 'settings:ocr.select_image_warning');
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(['empty', 'oversize', 'mislabelled'])('blocks %s input before file reading or dispatch', async kind => {
    render(panel('a'));
    const file = kind === 'empty' ? new File([], 'scan.jpg', { type: 'image/jpeg' })
      : kind === 'mislabelled' ? new File(['%PDF'], 'scan.jpg', { type: 'application/pdf' }) : image();
    if (kind === 'oversize') Object.defineProperty(file, 'size', { value: 23 * 1024 * 1024 });
    select(file);
    expect(notify).toHaveBeenCalledWith('warning', expect.any(String));
    expect(screen.queryByRole('img')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps only the newest read and recovers when a later file cannot be read', () => {
    const readers: Reader[] = [];
    class Reader {
      result: string | null = null;
      onload: ((e: { target: Reader }) => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL() { readers.push(this); }
      abort = vi.fn();
      finish(value: string) { this.result = value; this.onload?.({ target: this }); }
    }
    vi.stubGlobal('FileReader', Reader);
    render(panel('a'));
    select(image());
    select(image());
    act(() => readers[1].finish('data:image/png;base64,' + png));
    act(() => readers[0].finish('data:image/png;base64,OLD'));
    expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,' + png);
    select(image());
    act(() => readers[2].onerror?.());
    expect(notify).toHaveBeenCalledWith('error', 'common:image_answer.read_failed');
    expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,' + png);
  });

  it('dispatches only enabled profiles with distinct config ids and isolates a structured offline failure', async () => {
    render(<OcrEngineTestPanel availableModels={[model('a'), model('off', false), model('b')]} />);
    await upload();
    invoke.mockResolvedValueOnce(response('first')).mockRejectedValueOnce({ message: 'Failed to fetch' });
    fireEvent.click(start());
    expect(await screen.findByText('first')).toBeVisible();
    expect(invoke.mock.calls).toEqual(['a', 'b'].map(configId => ['test_ocr_engine', {
      request: {
        imageBase64: 'data:image/png;base64,' + png, configId, engineType: 'generic_vlm',
        expected: { model: 'vision-' + configId },
      },
    }]));
    expect(screen.getByText('Vision b')).toBeVisible();
    expect(screen.getByText(/network_fetch_failed/)).toBeVisible();
    expect(notify).toHaveBeenCalledWith('warning', expect.stringContaining('1/2'));
  });

  it('ties the selected image to its vendor and identifies a stale engine without exposing host details', async () => {
    render(<OcrEngineTestPanel availableModels={[{ ...model('a'), vendorId: 'local' }]} />);
    await upload();
    invoke.mockRejectedValueOnce({ error_type: 'Conflict', message: 'do not display this detail' });
    fireEvent.click(start());
    expect(await screen.findByText('settings:ocr.error: settings:ocr.test_target_changed')).toBeVisible();
    expect(invoke.mock.calls[0][1].request.expected).toEqual({ model: 'vision-a', vendorId: 'local' });
    expect(screen.queryByText(/do not display/)).toBeNull();
  });

  it.each(['clear', 'replace', 'switch', 'unmount', 'cancel'])('drops late completions after %s', async action => {
    const view = render(panel('a'));
    await upload();
    const finish = pendingTest();
    fireEvent.click(start());
    if (action === 'clear') fireEvent.click(screen.getByRole('button', { name: 'common:clear' }));
    if (action === 'replace') select(image());
    if (action === 'switch') view.rerender(panel('b'));
    if (action === 'unmount') view.unmount();
    if (action === 'cancel') fireEvent.click(screen.getByRole('button', { name: 'common:cancel' }));
    await finish();
    expect(notify).not.toHaveBeenCalled();
    expect(screen.queryByText('stale result')).toBeNull();
    if (action === 'switch' || action === 'cancel') expect(start()).toBeEnabled();
  });

  it('guards repeated starts and never lets cancelled work replace a newer result', async () => {
    render(panel('a'));
    await upload();
    const finish = pendingTest();
    const run = start();
    fireEvent.click(run);
    fireEvent.click(run);
    expect(invoke).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'common:cancel' }));
    fireEvent.click(start());
    await screen.findByText('recognized');
    await finish();
    expect(screen.getByText('recognized')).toBeVisible();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('keeps successful results with empty and unsafe failures without echoing provider details', async () => {
    render(panel('a', 'b', 'c'));
    await upload();
    invoke.mockResolvedValueOnce(response('ok')).mockResolvedValueOnce(response('  '))
      .mockResolvedValueOnce({ ...response(''), success: false, error: 'Authorization: Bearer fictional-value' });
    fireEvent.click(start());
    await waitFor(() => expect(notify).toHaveBeenCalledWith('warning', expect.stringContaining('1/3')));
    expect(screen.getByText('ok')).toBeVisible();
    expect(screen.queryByText(/fictional-value/)).toBeNull();
    expect(screen.getByText(/ocr_empty/)).toBeVisible();
  });
});
