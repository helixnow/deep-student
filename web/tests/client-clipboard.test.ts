// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import type { BridgeTransport } from '../../electron/preload/bridge.ts';
import type { InvokeResultMessage } from '../../electron/shell/bridge-messages.ts';
import { bootstrapWebClient } from '../client/bootstrap.ts';

const bridge = vi.hoisted(() => ({ transport: null as BridgeTransport | null }));
vi.mock('../../electron/preload/bridge.ts', () => ({
  installTauriBridge: (transport: BridgeTransport) => { bridge.transport = transport; },
}));

it('settles each local clipboard request once and preserves the editor through denied writes', async () => {
  vi.stubGlobal('WebSocket', class extends EventTarget {});
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
  const writeText = vi.fn().mockRejectedValue(new Error('denied'));
  const readText = vi.fn().mockImplementation(() => { throw new Error('unavailable'); });
  Object.defineProperty(navigator, 'clipboard', { value: { writeText, readText }, configurable: true });
  const execute = vi.fn();
  Object.defineProperty(document, 'execCommand', { value: execute, configurable: true });
  try {
    bootstrapWebClient();
    const replies: InvokeResultMessage[] = [];
    let settle!: (message: InvokeResultMessage) => void;
    const transport = bridge.transport!;
    transport.subscribe(message => {
      if (message.type === 'result') {
        replies.push(message);
        settle(message);
      }
    });
    const text = '   message\n示例🙂  ';
    const send = (command: string, callback: number) => new Promise<InvokeResultMessage>(resolve => {
      settle = resolve;
      transport.send({
        type: 'invoke', cmd: 'plugin:clipboard-manager|' + command, callback, error: callback + 1,
        headers: {}, payload: { contentType: 'application/json', data: JSON.stringify({ text }) },
      });
    });
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.textContent = 'preserve this text';
    document.body.append(editor);
    editor.focus();
    const selection = document.getSelection()!;
    const node = editor.firstChild!;
    selection.setBaseAndExtent(node, 8, node, 1);
    let stage!: HTMLTextAreaElement;
    execute.mockImplementationOnce(() => {
      stage = document.activeElement as HTMLTextAreaElement;
      selection.removeAllRanges();
      throw new Error('blocked');
    });
    expect((await send('write_text', 1)).callbackId).toBe(2);
    expect(stage.isConnected).toBe(false);
    expect(stage.value).toBe('');
    expect(document.activeElement).toBe(editor);
    expect([selection.anchorOffset, selection.focusOffset]).toEqual([8, 1]);

    writeText.mockImplementationOnce(() => { throw new Error('denied'); });
    execute.mockReturnValueOnce(true);
    expect((await send('write_text', 3)).callbackId).toBe(3);
    writeText.mockResolvedValueOnce(false);
    execute.mockReturnValueOnce(false);
    expect((await send('write_text', 5)).callbackId).toBe(6);
    expect((await send('read_text', 7)).callbackId).toBe(8);
    readText.mockResolvedValueOnce(text);
    expect((await send('read_text', 9)).body).toEqual({ kind: 'json', data: JSON.stringify(text) });
    expect(replies.map(reply => reply.callbackId)).toEqual([2, 3, 6, 8, 9]);
    expect(execute).toHaveBeenCalledTimes(3);
  } finally {
    document.getSelection()?.removeAllRanges();
    document.body.replaceChildren();
    Reflect.deleteProperty(navigator, 'clipboard');
    Reflect.deleteProperty(document, 'execCommand');
    vi.unstubAllGlobals();
  }
});
