import { expect, it, vi } from 'vitest';
import type { LLMManager, UnifiedModel2StreamInput } from '../api.ts';
import { establishModel2, type Model2Prepared } from '../src/model2_transport.ts';
import { runStreamAttempts } from '../src/routing.ts';
import { makeConfig } from './support.ts';

it.each([true, false])('checks before resending the prepared body after HTTP 429 (still allowed = %s)', async allowed => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '0' } }))
    .mockResolvedValueOnce(new Response(null, { status: 200 }));
  const isDeliveryCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValue(allowed);
  const input: UnifiedModel2StreamInput = {
    subject: '', streamEvent: 'chat_test', taskContext: 'chat_v2', context: {}, chatHistory: [],
    enableChainOfThought: false, enableThinking: false, sink: { emit() {} }, isDeliveryCurrent,
  };
  const prepared = { request: { body: { messages: ['checked content'] }, headers: [], url: 'https://offline.invalid' },
    codexRequest: null } as unknown as Model2Prepared;
  const manager = { consumePendingCancel: async () => false } as unknown as LLMManager;
  const request = runStreamAttempts({ maxRetries: 1 }, () => establishModel2(prepared, makeConfig({}), input, 'req', manager,
    new AbortController().signal, fetcher, {} as never));
  if (allowed) {
    const terminal = await request;
    expect(terminal.kind).toBe('ok');
    if (terminal.kind === 'ok') terminal.value.close();
  }
  else await expect(request).rejects.toMatchObject({ message: expect.stringContaining('读取权限已变化') });
  expect(fetcher).toHaveBeenCalledTimes(allowed ? 2 : 1);
  expect(isDeliveryCurrent).toHaveBeenCalledTimes(2);
});

it.each(['stale', 'cancel', 'deny'])('guards the final model dispatch without retrying a local %s', async failure => {
  const fetcher = vi.fn<typeof fetch>();
  const cancel = new AbortController();
  const beforeModelDispatch = vi.fn(() => { throw new Error('503 local claim failure'); });
  const input: UnifiedModel2StreamInput = {
    subject: '', streamEvent: 'chat_test', taskContext: 'chat_v2', context: {}, chatHistory: [],
    enableChainOfThought: false, enableThinking: false, sink: { emit() {} }, beforeModelDispatch,
    isDeliveryCurrent: vi.fn(() => {
      if (failure === 'cancel') cancel.abort();
      return failure !== 'stale';
    }),
  };
  const prepared = { request: { body: {}, headers: [], url: 'https://offline.invalid' },
    codexRequest: null } as unknown as Model2Prepared;
  const manager = { consumePendingCancel: async () => false } as unknown as LLMManager;
  const request = runStreamAttempts({ maxRetries: 2 }, () =>
    establishModel2(prepared, makeConfig({}), input, 'req', manager, cancel.signal, fetcher, {} as never));
  if (failure === 'cancel') await expect(request).resolves.toEqual({ kind: 'aborted' });
  else await expect(request).rejects.toMatchObject({
    message: expect.stringContaining(failure === 'stale' ? '读取权限已变化' : '取消'),
  });
  expect(input.isDeliveryCurrent).toHaveBeenCalledTimes(1);
  expect(beforeModelDispatch).toHaveBeenCalledTimes(failure === 'deny' ? 1 : 0);
  expect(fetcher).not.toHaveBeenCalled();
});
