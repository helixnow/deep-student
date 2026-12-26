/**
 * {@link HostTransport} 的 Node / Electron 实现。全部按结构类型描述 Electron 对象，kernel 不依赖 electron 包。
 */
import type { HostTransport } from './connection.ts';
import type { HostToMain } from './protocol.ts';

/** Electron `MessagePortMain` 与 Node `worker_threads.MessagePort` 的公共形状。 */
export interface PortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: unknown) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  off?(event: 'message', listener: (event: unknown) => void): unknown;
  off?(event: 'close', listener: () => void): unknown;
  removeListener?(event: 'message', listener: (event: unknown) => void): unknown;
  removeListener?(event: 'close', listener: () => void): unknown;
  start?(): void;
  close(): void;
}

function detachPortListener(
  port: PortLike,
  event: 'message' | 'close',
  listener: ((event: unknown) => void) | (() => void),
): void {
  if (typeof port.off === 'function') {
    port.off(event as 'message', listener as (event: unknown) => void);
  } else if (typeof port.removeListener === 'function') {
    port.removeListener(event as 'message', listener as (event: unknown) => void);
  }
}

/**
 * MessagePort 传输。`unwrap` 从 'message' 事件中取出数据：Electron `MessagePortMain` 的事件是
 * `{ data, ports }`，Node `MessagePort` 的事件就是数据本身。
 */
export function messagePortTransport(port: PortLike, unwrap: (event: unknown) => unknown = (event) => event): HostTransport {
  return bindMessagePort(port, unwrap);
}

function bindMessagePort(port: PortLike, unwrap: (event: unknown) => unknown, initial?: unknown): HostTransport {
  let closed = false;
  const messageListeners: Array<(event: unknown) => void> = [];
  const closeListeners: Array<() => void> = [];

  const unbindAll = (): void => {
    initial = undefined;
    for (const listener of messageListeners.splice(0)) {
      detachPortListener(port, 'message', listener);
    }
    for (const listener of closeListeners.splice(0)) {
      detachPortListener(port, 'close', listener);
    }
  };

  return {
    send(message: HostToMain) {
      if (!closed) port.postMessage(message);
    },
    onMessage(listener) {
      if (closed) return;
      if (initial !== undefined) {
        const message = initial;
        initial = undefined;
        listener(message);
        if (closed) return;
      }
      const wrapped = (event: unknown): void => {
        if (!closed) listener(unwrap(event));
      };
      messageListeners.push(wrapped);
      port.on('message', wrapped);
      port.start?.();
    },
    onClose(listener) {
      if (closed) return;
      const wrapped = (): void => {
        if (closed) return;
        closed = true;
        unbindAll();
        listener();
      };
      closeListeners.push(wrapped);
      port.on('close', wrapped);
    },
    close() {
      if (closed) return;
      closed = true;
      unbindAll();
      port.close();
    },
  };
}

/** 浏览器 / Web Worker / WebView 的 `MessagePort`（EventTarget 形状）。 */
export interface WebPortLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message' | 'close', listener: (event: unknown) => void): void;
  removeEventListener?(type: 'message' | 'close', listener: (event: unknown) => void): void;
  start(): void;
  close(): void;
}

/**
 * 浏览器 `MessagePort` 传输（移动端 Host 跑在 Web Worker 中）。消息在 `event.data`；
 * `close` 事件只有较新的引擎才会触发，旧引擎上对端断开只能由外壳显式发送 `shutdown`。
 */
export function webMessagePortTransport(port: WebPortLike): HostTransport {
  return messagePortTransport({
    postMessage: message => port.postMessage(message),
    on: (event: 'message' | 'close', listener: (event: unknown) => void) => port.addEventListener(event, listener),
    off: (event: 'message' | 'close', listener: (event: unknown) => void) => port.removeEventListener?.(event, listener),
    start: () => port.start(),
    close: () => port.close(),
  }, event => (event as { data?: unknown }).data);
}

/** Electron `utilityProcess` 中的 `process.parentPort`（`Electron.ParentPort`）。 */
export interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown; ports: PortLike[] }) => void): unknown;
  off?(event: 'message', listener: (event: { data: unknown; ports: PortLike[] }) => void): unknown;
  removeListener?(event: 'message', listener: (event: { data: unknown; ports: PortLike[] }) => void): unknown;
}

function detachParentPortListener(
  parentPort: ParentPortLike,
  listener: (event: { data: unknown; ports: PortLike[] }) => void,
): void {
  if (typeof parentPort.off === 'function') {
    parentPort.off('message', listener);
  } else if (typeof parentPort.removeListener === 'function') {
    parentPort.removeListener('message', listener);
  }
}

/**
 * Electron utilityProcess：main 可以
 * - 直接用 `child.postMessage(msg)` 与 Host 通信（parentPort 即传输），或
 * - 先 `child.postMessage({ kind: 'connect' }, [port])` 转移一个 `MessagePortMain`，之后全部消息走该端口。
 *
 * 由 main 发出的第一条消息决定：带端口则采用端口，否则采用 parentPort；第一条消息若本身是协议消息
 * （带 `kind` 且不是 `connect`）则照常投递。parentPort 没有关闭事件，父进程退出时 utilityProcess 随之结束。
 */
export function electronParentPortTransport(parentPort: ParentPortLike): Promise<HostTransport> {
  return new Promise((resolve) => {
    const first = (event: { data: unknown; ports: PortLike[] }) => {
      detachParentPortListener(parentPort, first);
      const port = event.ports?.[0];
      const data = event.data as { kind?: unknown } | null;
      const initial = data && typeof data === 'object' && typeof data.kind === 'string' && data.kind !== 'connect' ? event.data : undefined;
      if (port) {
        resolve(bindMessagePort(port, (e) => (e as { data: unknown }).data, initial));
        return;
      }
      let closed = false;
      let listener: ((message: unknown) => void) | null = null;
      const pending: unknown[] = initial === undefined ? [] : [initial];
      const onParentMessage = (e: { data: unknown; ports: PortLike[] }): void => {
        if (closed) return;
        if (listener) listener(e.data);
        else pending.push(e.data);
      };
      parentPort.on('message', onParentMessage);
      resolve({
        send: (message) => {
          if (!closed) parentPort.postMessage(message);
        },
        onMessage(l) {
          if (closed) return;
          // Keep the live queue until replay ends. Reentrant arrivals append in order,
          // and close() empties the same queue to stop delivery immediately.
          try {
            for (const message of pending) l(message);
          } finally {
            pending.length = 0;
            if (!closed) listener = l;
          }
        },
        onClose() {
          // parentPort 不会单独关闭；父进程退出时本进程被终止。
        },
        close() {
          if (closed) return;
          closed = true;
          listener = null;
          pending.length = 0;
          detachParentPortListener(parentPort, onParentMessage);
        },
      });
    };
    parentPort.on('message', first);
  });
}

/** `child_process.fork(..., { serialization: 'advanced' })` 的 IPC 通道（测试与 headless 运行）。 */
export interface NodeProcessLike {
  send?(message: unknown): boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'disconnect', listener: () => void): unknown;
  off?(event: 'message', listener: (message: unknown) => void): unknown;
  off?(event: 'disconnect', listener: () => void): unknown;
  removeListener?(event: 'message', listener: (message: unknown) => void): unknown;
  removeListener?(event: 'disconnect', listener: () => void): unknown;
  disconnect?(): void;
  connected?: boolean;
}

function detachProcessListener(
  proc: NodeProcessLike,
  event: 'message' | 'disconnect',
  listener: ((message: unknown) => void) | (() => void),
): void {
  if (typeof proc.off === 'function') {
    proc.off(event as 'message', listener as (message: unknown) => void);
  } else if (typeof proc.removeListener === 'function') {
    proc.removeListener(event as 'message', listener as (message: unknown) => void);
  }
}

export function nodeIpcTransport(proc: NodeProcessLike): HostTransport {
  if (typeof proc.send !== 'function') throw new Error('nodeIpcTransport: process has no IPC channel (not started with child_process.fork)');
  const sendFn = proc.send.bind(proc);
  let closed = false;
  const messageListeners: Array<(message: unknown) => void> = [];
  const disconnectListeners: Array<() => void> = [];

  const unbindAll = (): void => {
    for (const listener of messageListeners.splice(0)) {
      detachProcessListener(proc, 'message', listener);
    }
    for (const listener of disconnectListeners.splice(0)) {
      detachProcessListener(proc, 'disconnect', listener);
    }
  };

  return {
    send(message: HostToMain) {
      if (!closed && proc.connected !== false) sendFn(message);
    },
    onMessage(listener) {
      if (closed) return;
      const wrapped = (message: unknown): void => {
        if (!closed) listener(message);
      };
      messageListeners.push(wrapped);
      proc.on('message', wrapped);
    },
    onClose(listener) {
      if (closed) return;
      const wrapped = (): void => {
        if (closed) return;
        closed = true;
        unbindAll();
        listener();
      };
      disconnectListeners.push(wrapped);
      proc.on('disconnect', wrapped);
    },
    close() {
      if (closed) return;
      closed = true;
      unbindAll();
      if (proc.connected) proc.disconnect?.();
    },
  };
}
