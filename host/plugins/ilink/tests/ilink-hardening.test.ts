import { describe, expect, it, vi } from 'vitest';
import {
  CREDENTIALS_KEY,
  IlinkBotPlugin,
  MAX_CONTEXT_TOKENS,
  type RemoteDispatchInput,
} from '../src/bot.ts';
import {
  emptyCredentials,
  IlinkClient,
  type IlinkCredentials,
  type WeixinMessage,
} from '../src/client.ts';

function createMemorySettings(initialCredentials: IlinkCredentials) {
  const secrets = new Map<string, string>([
    [CREDENTIALS_KEY, JSON.stringify(initialCredentials)],
  ]);
  const settings = {
    get: () => null,
    save: () => undefined,
    delete: () => false,
    getSecret: async (key: string) => secrets.get(key) ?? null,
    saveSecret: async (key: string, value: string) => {
      secrets.set(key, value);
    },
    deleteSecret: async (key: string) => secrets.delete(key),
  };
  const readCredentials = (): IlinkCredentials => {
    const raw = secrets.get(CREDENTIALS_KEY);
    if (raw === undefined) throw new Error('missing credentials');
    return JSON.parse(raw) as IlinkCredentials;
  };
  return { settings, readCredentials };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('IlinkBotPlugin lifecycle and credential hardening (F07)', () => {
  it('drains in-flight remote tasks gracefully before run() and stop()/dispose() settle', async () => {
    const { settings } = createMemorySettings({
      ...emptyCredentials(),
      accountId: 'acc',
      token: 'tok',
      userId: 'owner',
    });
    const gate = deferred<void>();
    const dispatchStarted = deferred<void>();
    let replySent = false;

    const client = new IlinkClient();
    let polls = 0;
    const poll = vi.spyOn(client, 'getUpdates').mockImplementation(async () => {
      if (polls++ === 0) {
        return {
          msgs: [{
            message_id: 1,
            from_user_id: 'owner',
            session_id: 's1',
            context_token: 'ctx-1',
            item_list: [{ text_item: { text: '慢任务' } }],
          }],
          get_updates_buf: 'cursor-1',
        };
      }
      await dispatchStarted.promise;
      controller.abort();
      return { msgs: [] };
    });
    const send = vi.spyOn(client, 'sendText').mockImplementation(async () => {
      replySent = true;
      return {};
    });

    const controller = new AbortController();
    const plugin = new IlinkBotPlugin({
      client,
      events: { emit: () => undefined },
      log: () => undefined,
      drainTimeoutMs: 2_000,
      tasks: {
        isControlMessage: () => false,
        dispatch: async () => {
          dispatchStarted.resolve();
          await gate.promise;
          return { kind: 'reply', text: '处理完成' };
        },
        cancelSession: async () => true,
      },
    });

    try {
      let runResolved = false;
      const runPromise = plugin
        .run({ settings, signal: controller.signal, config: null, desktop: true })
        .then(() => { runResolved = true; });

      await dispatchStarted.promise;
      await vi.waitFor(() => expect(controller.signal.aborted).toBe(true));

      // Task is still in flight, so run() and dispose() must wait rather than drop it.
      await Promise.resolve();
      expect(plugin.pendingTaskCount()).toBe(1);
      expect(runResolved).toBe(false);

      let disposeResolved = false;
      const disposePromise = plugin.dispose().then(() => { disposeResolved = true; });
      await Promise.resolve();
      expect(disposeResolved).toBe(false);

      gate.resolve();
      await Promise.all([runPromise, disposePromise]);
      expect(runResolved).toBe(true);
      expect(disposeResolved).toBe(true);
      expect(replySent).toBe(true);
      expect(plugin.pendingTaskCount()).toBe(0);
    } finally {
      poll.mockRestore();
      send.mockRestore();
    }
  });

  it('bounds graceful drain by drainTimeoutMs and logs a warning for stuck tasks', async () => {
    const { settings } = createMemorySettings({
      ...emptyCredentials(),
      accountId: 'acc',
      token: 'tok',
      userId: 'owner',
    });
    const dispatchStarted = deferred<void>();
    const neverEnding = deferred<void>();
    const logs: string[] = [];

    const client = new IlinkClient();
    let polls = 0;
    const poll = vi.spyOn(client, 'getUpdates').mockImplementation(async () => {
      if (polls++ === 0) {
        return {
          msgs: [{
            message_id: 1,
            from_user_id: 'owner',
            session_id: 's1',
            context_token: 'ctx-1',
            item_list: [{ text_item: { text: '挂起任务' } }],
          }],
        };
      }
      await dispatchStarted.promise;
      controller.abort();
      return { msgs: [] };
    });

    const controller = new AbortController();
    const plugin = new IlinkBotPlugin({
      client,
      events: { emit: () => undefined },
      log: (msg) => logs.push(msg),
      drainTimeoutMs: 40,
      tasks: {
        isControlMessage: () => false,
        dispatch: async () => {
          dispatchStarted.resolve();
          await neverEnding.promise;
          return { kind: 'ignored' };
        },
        cancelSession: async () => true,
      },
    });

    try {
      const startedAt = performance.now();
      await plugin.run({ settings, signal: controller.signal, config: null, desktop: true });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect(logs.some((line) => line.includes('graceful drain timed out'))).toBe(true);
    } finally {
      neverEnding.resolve();
      await plugin.stop(500);
      poll.mockRestore();
    }
  });

  it('bounds credentials.contextTokens with LRU eviction including numeric peer IDs', async () => {
    expect(MAX_CONTEXT_TOKENS).toBe(500);

    // Seed with oversized pre-existing credentials to confirm startup trimming too.
    const seeded: Record<string, string> = {};
    for (let i = 1; i <= 6; i += 1) seeded[`seed-${i}`] = `seed-tok-${i}`;

    const { settings, readCredentials } = createMemorySettings({
      ...emptyCredentials(),
      accountId: 'acc',
      token: 'tok',
      userId: '100',
      contextTokens: seeded,
    });

    const messages: WeixinMessage[] = [
      // Numeric peer IDs prove LRU order does not degrade to JS integer-key sorting.
      { message_id: 1, from_user_id: '100', context_token: 'tok-100', item_list: [{ text_item: { text: 'a' } }] },
      { message_id: 2, from_user_id: '2', context_token: 'tok-2', item_list: [{ text_item: { text: 'b' } }] },
      { message_id: 3, from_user_id: '50', context_token: 'tok-50', item_list: [{ text_item: { text: 'c' } }] },
      // Touch '100' again so it becomes MRU; '2' is now the oldest of these three.
      { message_id: 4, from_user_id: '100', context_token: 'tok-100-v2', item_list: [{ text_item: { text: 'd' } }] },
      // Add two more peers with maxContextTokens=3 -> '2' and '50' must be evicted, '100' retained!
      { message_id: 5, from_user_id: '7', context_token: 'tok-7', item_list: [{ text_item: { text: 'e' } }] },
      { message_id: 6, from_user_id: '9', context_token: 'tok-9', item_list: [{ text_item: { text: 'f' } }] },
    ];

    const controller = new AbortController();
    const client = new IlinkClient();
    let polls = 0;
    const poll = vi.spyOn(client, 'getUpdates').mockImplementation(async () => {
      if (polls++ === 0) return { msgs: messages, get_updates_buf: 'cursor-lru' };
      controller.abort();
      return { msgs: [] };
    });

    const plugin = new IlinkBotPlugin({
      client,
      events: { emit: () => undefined },
      log: () => undefined,
      maxContextTokens: 3,
      tasks: {
        isControlMessage: () => false,
        dispatch: async () => ({ kind: 'ignored' }),
        cancelSession: async () => true,
      },
    });

    try {
      await plugin.run({ settings, signal: controller.signal, config: null, desktop: true });
      const saved = readCredentials();
      expect(Object.keys(saved.contextTokens)).toHaveLength(3);
      expect(saved.contextTokens).toEqual({
        '100': 'tok-100-v2',
        '7': 'tok-7',
        '9': 'tok-9',
      });
    } finally {
      poll.mockRestore();
    }
  });

  it('passes isolated credential snapshots so later cursor/token updates never mutate in-flight tasks', async () => {
    const { settings } = createMemorySettings({
      ...emptyCredentials(),
      accountId: 'acc',
      token: 'tok',
      userId: 'owner',
    });

    const captured: RemoteDispatchInput[] = [];
    const releaseFirst = deferred<void>();
    const firstEntered = deferred<void>();

    const client = new IlinkClient();
    let polls = 0;
    const poll = vi.spyOn(client, 'getUpdates').mockImplementation(async () => {
      if (polls === 0) {
        polls += 1;
        return {
          msgs: [{
            message_id: 1,
            from_user_id: 'owner',
            session_id: 's1',
            context_token: 'tok-v1',
            item_list: [{ text_item: { text: 'first' } }],
          }],
          get_updates_buf: 'cursor-1',
        };
      }
      if (polls === 1) {
        polls += 1;
        await firstEntered.promise;
        return {
          msgs: [{
            message_id: 2,
            from_user_id: 'owner',
            session_id: 's1',
            context_token: 'tok-v2',
            item_list: [{ text_item: { text: 'second' } }],
          }],
          get_updates_buf: 'cursor-2',
        };
      }
      controller.abort();
      return { msgs: [] };
    });

    const controller = new AbortController();
    const plugin = new IlinkBotPlugin({
      client,
      events: { emit: () => undefined },
      log: () => undefined,
      tasks: {
        isControlMessage: () => false,
        dispatch: async (input) => {
          captured.push(input);
          if (input.text === 'first') {
            firstEntered.resolve();
            await releaseFirst.promise;
          } else {
            releaseFirst.resolve();
          }
          return { kind: 'ignored' };
        },
        cancelSession: async () => true,
      },
    });

    try {
      await plugin.run({ settings, signal: controller.signal, config: null, desktop: true });
      expect(captured).toHaveLength(2);
      // First task's credential snapshot must remain untouched after second poll updated token & cursor.
      expect(captured[0]!.credentials.contextTokens.owner).toBe('tok-v1');
      expect(captured[0]!.credentials.getUpdatesBuf).toBe('');
      expect(captured[1]!.credentials.contextTokens.owner).toBe('tok-v2');
      expect(captured[1]!.credentials.getUpdatesBuf).toBe('cursor-1');
    } finally {
      poll.mockRestore();
    }
  });

  it('waits for an in-flight saveCredentials inside pollLoop before stop() resolves and dispatches zero post-stop tasks', async () => {
    const base = createMemorySettings({
      ...emptyCredentials(),
      accountId: 'acc',
      token: 'tok',
      userId: 'owner',
    });
    const saveStarted = deferred<void>();
    const saveRelease = deferred<void>();
    const settings = {
      ...base.settings,
      saveSecret: async (key: string, value: string) => {
        saveStarted.resolve();
        await saveRelease.promise;
        await base.settings.saveSecret(key, value);
      },
    };

    const client = new IlinkClient();
    let polls = 0;
    const poll = vi.spyOn(client, 'getUpdates').mockImplementation(async () => {
      if (polls++ === 0) {
        return {
          msgs: [{
            message_id: 1,
            from_user_id: 'owner',
            session_id: 's1',
            context_token: 'ctx-new',
            item_list: [{ text_item: { text: '不应派发' } }],
          }],
          get_updates_buf: 'cursor-should-not-commit',
        };
      }
      return { msgs: [] };
    });

    const dispatch = vi.fn(async () => ({ kind: 'ignored' as const }));
    const plugin = new IlinkBotPlugin({
      client,
      events: { emit: () => undefined },
      log: () => undefined,
      drainTimeoutMs: 2_000,
      tasks: {
        isControlMessage: () => false,
        dispatch,
        cancelSession: async () => true,
      },
    });

    const controller = new AbortController();
    try {
      const runPromise = plugin.run({ settings, signal: controller.signal, config: null, desktop: true });
      await saveStarted.promise;

      let stopResolved = false;
      const stopPromise = plugin.stop(2_000).then(() => { stopResolved = true; });
      // stop() must wait for activePoll to unwind rather than resolving while saveCredentials is pending.
      await Promise.resolve();
      await Promise.resolve();
      expect(stopResolved).toBe(false);

      saveRelease.resolve();
      await Promise.all([stopPromise, runPromise]);
      expect(stopResolved).toBe(true);
      expect(dispatch).not.toHaveBeenCalled();
      expect(plugin.pendingTaskCount()).toBe(0);
      // Cursor must not advance past a batch aborted before dispatch.
      expect(base.readCredentials().getUpdatesBuf).toBe('');
    } finally {
      poll.mockRestore();
    }
  });

  it('validates timeoutMs up front in stop() and bounds hung poll unwinding within timeoutMs', async () => {
    const base = createMemorySettings({
      ...emptyCredentials(),
      accountId: 'acc',
      token: 'tok',
      userId: 'owner',
    });
    const saveStarted = deferred<void>();
    const saveRelease = deferred<void>();
    const logs: string[] = [];
    const settings = {
      ...base.settings,
      saveSecret: async (key: string, value: string) => {
        saveStarted.resolve();
        await saveRelease.promise;
        await base.settings.saveSecret(key, value);
      },
    };

    const client = new IlinkClient();
    const poll = vi.spyOn(client, 'getUpdates').mockResolvedValueOnce({
      msgs: [{
        message_id: 1,
        from_user_id: 'owner',
        session_id: 's1',
        context_token: 'ctx-hung',
        item_list: [{ text_item: { text: '挂起保存后不应派发' } }],
      }],
      get_updates_buf: 'cursor-hung',
    });

    const dispatch = vi.fn(async () => ({ kind: 'ignored' as const }));
    const plugin = new IlinkBotPlugin({
      client,
      events: { emit: () => undefined },
      log: (msg) => logs.push(msg),
      tasks: {
        isControlMessage: () => false,
        dispatch,
        cancelSession: async () => true,
      },
    });

    try {
      // Invalid timeoutMs must reject even with zero in-flight tasks and no active poll.
      await expect(plugin.stop(-1)).rejects.toThrow(RangeError);
      await expect(plugin.stop(Number.NaN)).rejects.toThrow(RangeError);
      await expect(plugin.stop(Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);

      const controller = new AbortController();
      const runPromise = plugin.run({ settings, signal: controller.signal, config: null, desktop: true });
      await saveStarted.promise;

      const startedAt = performance.now();
      await plugin.stop(40);
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect(logs.some((line) => line.includes('graceful stop timed out'))).toBe(true);

      // Even after the hung saveCredentials eventually resolves, pollLoop must exit without dispatching.
      saveRelease.resolve();
      await runPromise;
      expect(dispatch).not.toHaveBeenCalled();
      expect(base.readCredentials().getUpdatesBuf).toBe('');
    } finally {
      poll.mockRestore();
    }
  });
});
