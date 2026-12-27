import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyTextToClipboard, readClipboardTextResult, readTextFromClipboard } from '../clipboardUtils';

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  writeText: (text: string) => plugin.writeText(text),
  readText: () => plugin.readText(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));
vi.mock('i18next', () => ({ default: { t: (key: string) => key } }));

const denied = new DOMException('Access denied', 'NotAllowedError');
const fixture = '  标题🙂\n' + '\tline 2  \n    第三行\n'.repeat(500) + '\n  ';
const unavailable = () => ({
  writeText: vi.fn().mockRejectedValue(denied),
  readText: vi.fn().mockRejectedValue(denied),
});
let plugin: ReturnType<typeof unavailable>;
let web: ReturnType<typeof unavailable>;
let invoke: ReturnType<typeof vi.fn>;
let execute: ReturnType<typeof vi.fn>;

function replaceProperty(object: object, name: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(object, name);
  Object.defineProperty(object, name, { value, configurable: true, writable: true });
  return () => {
    if (original) Object.defineProperty(object, name, original);
    else Reflect.deleteProperty(object, name);
  };
}

beforeEach(() => {
  plugin = unavailable();
  web = unavailable();
  invoke = vi.fn().mockRejectedValue(denied);
  execute = vi.fn(() => false);
  const restoreClipboard = replaceProperty(navigator, 'clipboard', web);
  const restoreCommand = replaceProperty(document, 'execCommand', execute);
  return () => {
    restoreClipboard();
    restoreCommand();
  };
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

function mount<K extends keyof HTMLElementTagNameMap>(tag: K) {
  const element = document.createElement(tag);
  document.body.append(element);
  element.focus();
  return element;
}

describe('clipboard transports', () => {
  it('stops at the first successful write and keeps all whitespace', async () => {
    plugin.writeText.mockResolvedValueOnce(undefined);
    invoke.mockResolvedValueOnce(null);
    web.writeText.mockResolvedValueOnce(undefined);
    await expect(copyTextToClipboard(fixture)).resolves.toBe(true);
    expect(invoke).not.toHaveBeenCalled();
    await expect(copyTextToClipboard(fixture)).resolves.toBe(true);
    expect(web.writeText).not.toHaveBeenCalled();
    await expect(copyTextToClipboard(fixture)).resolves.toBe(true);
    expect(plugin.writeText).toHaveBeenCalledTimes(3);
    expect(invoke).toHaveBeenCalledWith('plugin:clipboard-manager|write_text', { text: fixture });
    expect(web.writeText).toHaveBeenCalledWith(fixture);
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not acknowledge explicit false responses as writes', async () => {
    plugin.writeText.mockResolvedValue(false);
    invoke.mockResolvedValue(false);
    web.writeText.mockResolvedValue(false);
    await expect(copyTextToClipboard(fixture)).rejects.toThrow('common:copy_failed');
    expect(execute).toHaveBeenCalledExactlyOnceWith('copy');
  });

  it('reads text without trimming or writing, handling thrown and rejected reads', async () => {
    plugin.readText.mockResolvedValueOnce(fixture).mockImplementationOnce(() => { throw denied; });
    invoke.mockResolvedValueOnce('  IPC  ');
    web.readText.mockResolvedValueOnce('  Web\n');
    await expect(readTextFromClipboard()).resolves.toBe(fixture);
    expect(invoke).not.toHaveBeenCalled();
    await expect(readTextFromClipboard()).resolves.toBe('  IPC  ');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('plugin:clipboard-manager|read_text');
    expect(web.readText).not.toHaveBeenCalled();
    await expect(readTextFromClipboard()).resolves.toBe('  Web\n');
    await expect(readTextFromClipboard()).resolves.toBeNull();
    expect(execute).not.toHaveBeenCalled();
    expect(web.writeText).not.toHaveBeenCalled();
  });

  it('does not leak a non-text result to paste handlers or read again after an empty result', async () => {
    plugin.readText.mockResolvedValueOnce('');
    await expect(readTextFromClipboard()).resolves.toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    web.readText.mockResolvedValueOnce(false);
    await expect(readTextFromClipboard()).resolves.toBeNull();
  });

  it('distinguishes failures from empty reads while preserving the legacy return values', async () => {
    plugin.readText.mockResolvedValueOnce('').mockResolvedValueOnce('');
    await expect(readClipboardTextResult()).resolves.toEqual({ ok: true, text: null });
    await expect(readTextFromClipboard()).resolves.toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockResolvedValueOnce(fixture);
    await expect(readClipboardTextResult()).resolves.toEqual({ ok: true, text: fixture });
    expect(web.readText).not.toHaveBeenCalled();
    web.readText.mockResolvedValueOnce('').mockResolvedValueOnce('');
    await expect(readClipboardTextResult()).resolves.toEqual({ ok: true, text: '' });
    await expect(readTextFromClipboard()).resolves.toBe('');
    await expect(readClipboardTextResult()).resolves.toEqual({ ok: false });
    await expect(readTextFromClipboard()).resolves.toBeNull();
  });

  it('reads the browser directly when a bridge could turn an unavailable API into empty text', async () => {
    const read = () => readClipboardTextResult({ browserOnly: true });
    web.readText.mockResolvedValueOnce(fixture).mockResolvedValueOnce(false);
    await expect(read()).resolves.toEqual({ ok: true, text: fixture });
    await expect(read()).resolves.toEqual({ ok: false });
    Reflect.deleteProperty(navigator, 'clipboard');
    await expect(read()).resolves.toEqual({ ok: false });
    expect(plugin.readText).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps reflected clipboard content out of diagnostics', async () => {
    const sample = 'synthetic clipboard marker';
    plugin.writeText.mockRejectedValue(new Error(sample));
    invoke.mockRejectedValue(sample);
    web.readText.mockRejectedValue(new Error(sample));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(copyTextToClipboard(sample)).rejects.toThrow('common:copy_failed');
      await expect(readTextFromClipboard()).resolves.toBeNull();
      expect(warn.mock.calls.flat().map(String).join(' ')).not.toContain(sample);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('legacy copy', () => {
  it.each(['success', 'false', 'throw'])('clears and removes the selected text and restores focus on %s', async outcome => {
    const trigger = mount('button');
    let staging!: HTMLTextAreaElement;
    let snapshot: unknown;
    execute.mockImplementation(() => {
      staging = document.activeElement as HTMLTextAreaElement;
      snapshot = [staging.value, staging.selectionStart, staging.selectionEnd, staging.readOnly, staging.tabIndex];
      if (outcome === 'throw') throw denied;
      return outcome === 'success';
    });

    const copy = copyTextToClipboard(fixture);
    if (outcome === 'success') await expect(copy).resolves.toBe(true);
    else await expect(copy).rejects.toThrow('common:copy_failed');
    expect(execute).toHaveBeenCalledExactlyOnceWith('copy');
    expect(document.querySelector('textarea')).toBeNull();
    expect(staging.value).toBe('');
    expect(trigger).toHaveFocus();
    expect(snapshot).toEqual([fixture, 0, fixture.length, true, -1]);
  });

  it('does not even blur the field if execCommand is missing', async () => {
    const field = mount('input');
    const blur = vi.fn();
    field.addEventListener('blur', blur);
    Reflect.deleteProperty(document, 'execCommand');
    await expect(copyTextToClipboard(fixture)).rejects.toThrow('common:copy_failed');
    expect(blur).not.toHaveBeenCalled();
    expect(field).toHaveFocus();
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('cleans up even when selection fails before the command', async () => {
    const trigger = mount('button');
    const select = vi.spyOn(HTMLTextAreaElement.prototype, 'select').mockImplementation(() => { throw denied; });
    try {
      await expect(copyTextToClipboard(fixture)).rejects.toThrow('common:copy_failed');
      expect(execute).not.toHaveBeenCalled();
      expect(document.querySelector('textarea')).toBeNull();
      expect(trigger).toHaveFocus();
    } finally {
      select.mockRestore();
    }
  });

  it.each(['input', 'textarea'] as const)('preserves a backwards %s selection and scrolling', async tag => {
    const field = mount(tag);
    field.value = 'ABC 中文🙂 xyz'.repeat(20);
    field.setSelectionRange(4, 8, 'backward');
    field.scrollTop = 50;
    field.scrollLeft = 21;
    execute.mockImplementation(() => {
      // A WebView can collapse the old selection while moving focus.
      field.setSelectionRange(0, 0);
      field.scrollTop = field.scrollLeft = 0;
      return true;
    });
    await copyTextToClipboard(fixture);
    expect(field).toHaveFocus();
    expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([4, 8, 'backward']);
    expect([field.scrollTop, field.scrollLeft]).toEqual([50, 21]);
  });

  it('restores a backwards selection across inline content in the editor', async () => {
    const editor = mount('div');
    editor.setAttribute('contenteditable', 'true');
    editor.innerHTML = '<b>English</b><i>中文</i>';
    editor.focus();
    const first = editor.firstChild!.firstChild!;
    const last = editor.lastChild!.firstChild!;
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(last, 1, first, 3);
    execute.mockImplementation(() => {
      selection.removeAllRanges();
      return false;
    });
    await expect(copyTextToClipboard(fixture)).rejects.toThrow('common:copy_failed');
    expect(editor).toHaveFocus();
    expect(selection.anchorNode).toBe(last);
    expect(selection.focusNode).toBe(first);
    expect([selection.anchorOffset, selection.focusOffset]).toEqual([1, 3]);
  });

  it('protects the field focused while the native request was still pending', async () => {
    let reject!: (error: unknown) => void;
    plugin.writeText.mockReturnValue(new Promise((_, fail) => { reject = fail; }));
    mount('button');
    const pending = copyTextToClipboard(fixture);
    const field = mount('input');
    reject(denied);
    await expect(pending).rejects.toThrow('common:copy_failed');
    expect(field).toHaveFocus();
  });

  it('does not steal focus back from another control that took it during copy', async () => {
    mount('button');
    let next!: HTMLInputElement;
    execute.mockImplementation(() => {
      next = mount('input');
      throw denied;
    });
    await expect(copyTextToClipboard(fixture)).rejects.toThrow('common:copy_failed');
    expect(next).toHaveFocus();
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('keeps keyboard focus on the button when restoring a range focuses the old editor', async () => {
    const editor = mount('div');
    editor.setAttribute('contenteditable', 'true');
    editor.textContent = 'selected';
    const selection = document.getSelection()!;
    const trigger = mount('button');
    selection.selectAllChildren(editor);
    // jsdom collapses the document selection on every focus, including on
    // buttons. Chromium keeps a range when tabbing out of a rich editor.
    const focus = trigger.focus.bind(trigger);
    trigger.focus = options => {
      const range = selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
      focus(options);
      if (range) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
    };
    const restore = selection.setBaseAndExtent.bind(selection);
    const setRange = vi.spyOn(selection, 'setBaseAndExtent').mockImplementation((...args) => {
      editor.focus();
      restore(...args);
    });
    try {
      execute.mockReturnValue(true);
      await expect(copyTextToClipboard(fixture)).resolves.toBe(true);
      expect(trigger).toHaveFocus();
      expect(selection.toString()).toBe('selected');
    } finally {
      setRange.mockRestore();
    }
  });
});
