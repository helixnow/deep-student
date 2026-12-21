// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMobileClipboardHandler } from '../../src/shell/clipboard.ts';

const handler = createMobileClipboardHandler();
function invoke(command: string, args = {}) {
  return handler({ command, payload: { contentType: 'application/json', data: JSON.stringify(args) }, headers: {} });
}

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'execCommand');
  document.body.replaceChildren();
});

describe('mobile clipboard plugin', () => {
  it.each(['ok', 'false', 'throw'])('clears the fallback and restores the current editor on %s', async outcome => {
    let reject!: (error: Error) => void;
    const writeText = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const text = '  中文🙂\n  example  ';
    const trigger = document.createElement('button');
    const field = document.createElement('input');
    document.body.append(trigger, field);
    trigger.focus();
    let stage!: HTMLTextAreaElement;
    const execute = vi.fn(() => {
      stage = document.activeElement as HTMLTextAreaElement;
      if (outcome === 'throw') throw new Error('blocked');
      return outcome === 'ok';
    });
    Object.defineProperty(document, 'execCommand', { value: execute, configurable: true });
    const pending = invoke('write_text', { text });
    field.value = 'preserve draft';
    field.focus();
    field.setSelectionRange(2, 8, 'backward');
    reject(new Error('denied'));

    if (outcome === 'ok') await expect(pending).resolves.toBeNull();
    else await expect(pending).rejects.toThrow();
    expect(execute).toHaveBeenCalledExactlyOnceWith('copy');
    expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([2, 8, 'backward']);
    expect(stage.isConnected).toBe(false);
    expect(stage.value).toBe('');
  });

  it('never reports a rejected write or a non-text read as successful', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: async () => false, readText: async () => false } });
    await expect(invoke('write_text', { text: 'sample' })).rejects.toThrow();
    await expect(invoke('read_text')).rejects.toThrow();
  });
});
