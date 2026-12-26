/**
 * `webMessagePortTransport`：浏览器 / Web Worker 的 `MessagePort`（EventTarget 形状，消息在 `event.data`）。
 * Node 的全局 `MessageChannel` 同样是 EventTarget，这里用它代替浏览器端口。
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  electronParentPortTransport,
  messagePortTransport,
  nodeIpcTransport,
  webMessagePortTransport,
} from '../transports.ts';
import { HOST_PROTOCOL_VERSION } from '../protocol.ts';

describe('webMessagePortTransport', () => {
  it('delivers event.data to the listener and posts outbound messages on the port', async () => {
    const { port1, port2 } = new MessageChannel();
    const transport = webMessagePortTransport(port1);
    const received: unknown[] = [];
    transport.onMessage(message => received.push(message));

    const outbound: unknown[] = [];
    port2.addEventListener('message', event => outbound.push((event as MessageEvent).data));
    port2.start();

    port2.postMessage({ kind: 'shutdown' });
    transport.send({ kind: 'ready', protocol: HOST_PROTOCOL_VERSION });

    await expect.poll(() => received).toEqual([{ kind: 'shutdown' }]);
    await expect.poll(() => outbound).toEqual([{ kind: 'ready', protocol: HOST_PROTOCOL_VERSION }]);
    transport.close();
    port2.close();
  });

  it('stops sending after close and closes the port once', () => {
    const calls: string[] = [];
    const port = {
      postMessage: () => calls.push('post'),
      addEventListener: () => undefined,
      start: () => calls.push('start'),
      close: () => calls.push('close'),
    };
    const transport = webMessagePortTransport(port);
    transport.close();
    transport.close();
    transport.send({ kind: 'ready', protocol: HOST_PROTOCOL_VERSION });
    expect(calls).toEqual(['close']);
  });

  it('reports the port close event as a transport close', () => {
    const listeners = new Map<string, (event: unknown) => void>();
    const port = {
      postMessage: () => undefined,
      addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.set(type, listener); },
      start: () => undefined,
      close: () => undefined,
    };
    const transport = webMessagePortTransport(port);
    let closed = 0;
    transport.onClose(() => { closed++; });
    listeners.get('close')!({});
    transport.send({ kind: 'ready', protocol: HOST_PROTOCOL_VERSION });
    expect(closed).toBe(1);
  });

  it('PR-01-3: unbinds message and close listeners on close across all transport implementations', async () => {
    // 1. webMessagePortTransport removes addEventListener handlers via removeEventListener
    const webAdded: Array<{ type: string; listener: (event: unknown) => void }> = [];
    const webRemoved: Array<{ type: string; listener: (event: unknown) => void }> = [];
    const webPort = {
      postMessage: () => undefined,
      addEventListener: (type: 'message' | 'close', listener: (event: unknown) => void) => {
        webAdded.push({ type, listener });
      },
      removeEventListener: (type: 'message' | 'close', listener: (event: unknown) => void) => {
        webRemoved.push({ type, listener });
      },
      start: () => undefined,
      close: () => undefined,
    };
    const webTransport = webMessagePortTransport(webPort);
    webTransport.onMessage(() => undefined);
    webTransport.onClose(() => undefined);
    expect(webAdded.length).toBe(2);
    webTransport.close();
    expect(webRemoved).toEqual(webAdded);

    // 2. messagePortTransport unbinds Node/Electron EventEmitter listeners
    const emitterPort = Object.assign(new EventEmitter(), {
      postMessage: () => undefined,
      start: () => undefined,
      close: () => undefined,
    });
    const mpTransport = messagePortTransport(emitterPort);
    mpTransport.onMessage(() => undefined);
    mpTransport.onClose(() => undefined);
    expect(emitterPort.listenerCount('message')).toBe(1);
    expect(emitterPort.listenerCount('close')).toBe(1);
    mpTransport.close();
    expect(emitterPort.listenerCount('message')).toBe(0);
    expect(emitterPort.listenerCount('close')).toBe(0);

    // 3. electronParentPortTransport (direct parentPort mode) unbinds message listener on close
    const parentPort = Object.assign(new EventEmitter(), {
      postMessage: () => undefined,
    });
    const parentTransportPromise = electronParentPortTransport(parentPort);
    parentPort.emit('message', { data: { kind: 'handshake', protocol: HOST_PROTOCOL_VERSION }, ports: [] });
    const parentTransport = await parentTransportPromise;
    expect(parentPort.listenerCount('message')).toBe(1);
    parentTransport.close();
    expect(parentPort.listenerCount('message')).toBe(0);

    // 4. nodeIpcTransport unbinds message and disconnect listeners on close
    const proc = Object.assign(new EventEmitter(), {
      connected: true,
      send: () => true,
      disconnect: () => undefined,
    });
    const ipcTransport = nodeIpcTransport(proc);
    ipcTransport.onMessage(() => undefined);
    ipcTransport.onClose(() => undefined);
    expect(proc.listenerCount('message')).toBe(1);
    expect(proc.listenerCount('disconnect')).toBe(1);
    ipcTransport.close();
    expect(proc.listenerCount('message')).toBe(0);
    expect(proc.listenerCount('disconnect')).toBe(0);
  });
});

describe('Electron parentPort startup messages', () => {
  const handshake = { kind: 'handshake', protocol: HOST_PROTOCOL_VERSION };
  const next = { kind: 'window' };
  const last = { kind: 'shutdown' };

  it('stops draining buffered messages when the first callback closes the transport', async () => {
    const parent = Object.assign(new EventEmitter(), { postMessage() {} });
    const opening = electronParentPortTransport(parent);
    for (const data of [handshake, next, last]) parent.emit('message', { data, ports: [] });
    const transport = await opening;
    const received: unknown[] = [];
    transport.onMessage(message => {
      received.push(message);
      transport.close();
    });

    expect(received).toEqual([handshake]);
    expect(parent.listenerCount('message')).toBe(0);
  });

  it('keeps messages received during startup replay behind the existing buffer', async () => {
    const parent = Object.assign(new EventEmitter(), { postMessage() {} });
    const opening = electronParentPortTransport(parent);
    for (const data of [handshake, next]) parent.emit('message', { data, ports: [] });
    const transport = await opening;
    const received: unknown[] = [];
    transport.onMessage(message => {
      received.push(message);
      if (message === handshake) parent.emit('message', { data: last, ports: [] });
    });
    transport.close();

    expect(received).toEqual([handshake, next, last]);
  });

  it.each(['local', 'peer'])('drops the initial protocol message after %s close of a transferred port', async (side) => {
    const parent = Object.assign(new EventEmitter(), { postMessage() {} });
    const port = Object.assign(new EventEmitter(), { postMessage() {}, close() {} });
    const opening = electronParentPortTransport(parent);
    parent.emit('message', { data: handshake, ports: [port] });
    const transport = await opening;
    const received: unknown[] = [];
    transport.onClose(() => received.push('closed'));
    if (side === 'peer') port.emit('close');
    else transport.close();
    transport.onMessage(message => received.push(message));

    expect(received).toEqual(side === 'peer' ? ['closed'] : []);
    expect(port.listenerCount('message')).toBe(0);
    expect(port.listenerCount('close')).toBe(0);
  });

  it('delivers the initial handshake before starting the transferred port', async () => {
    const parent = Object.assign(new EventEmitter(), { postMessage() {} });
    const port = Object.assign(new EventEmitter(), {
      postMessage() {}, close() {},
      start() { port.emit('message', { data: next }); },
    });
    const opening = electronParentPortTransport(parent);
    parent.emit('message', { data: handshake, ports: [port] });
    const transport = await opening;
    const received: unknown[] = [];
    transport.onMessage(message => received.push(message));
    transport.close();

    expect(received).toEqual([handshake, next]);
  });
});
