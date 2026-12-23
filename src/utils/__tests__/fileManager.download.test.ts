import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileManager, usesAndroidSaf } from '../fileManager';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('../tauriApi', () => ({ TauriAPI: {} }));

describe('Android browser and native exports', () => {
  beforeEach(() => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    invoke.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('downloads Markdown and Word through the browser even with Android layout metadata', async () => {
    vi.stubGlobal('__DS_WEBUI__', true);
    vi.useFakeTimers();
    const downloads: string[] = [];
    const makeUrl = vi.fn(() => 'blob:download');
    const release = vi.fn();
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: makeUrl, revokeObjectURL: release }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    expect(usesAndroidSaf()).toBe(false);
    const result = await fileManager.saveTextFile({ defaultFileName: '账本.md', content: '净收入' });
    expect(result).toMatchObject({ canceled: false, path: '账本.md', downloadRequested: true });
    await fileManager.saveBinaryFile({ defaultFileName: '原文.docx', data: new Uint8Array([80, 75]) });
    expect(downloads).toEqual(['账本.md', '原文.docx']);
    expect(makeUrl).toHaveBeenCalledTimes(2);
    expect(invoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(15_000);
    expect(release).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('keeps native Android document saving and cancellation', async () => {
    vi.stubGlobal('__DS_WEBUI__', false);
    invoke.mockResolvedValue(null);
    expect(usesAndroidSaf()).toBe(true);
    expect(await fileManager.saveTextFile({ defaultFileName: '笔记.md', content: '原文' })).toEqual({ canceled: true });
    expect(invoke).toHaveBeenCalledWith('mobile_save_document', new TextEncoder().encode('原文'), expect.objectContaining({
      headers: { 'x-file-name': encodeURIComponent('笔记.md'), 'x-file-mime': 'text/plain' },
    }));
  });
});
