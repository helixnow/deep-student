import { describe, expect, it } from 'vitest';
import {
  bridgeCodexNonstreamResponse, normalizeCodexErrorResponse, readCodexResponseBodyLimited,
} from '../src/openai-codex/response.ts';

const read = (response: Response) => readCodexResponseBodyLimited(response, 4, '正文');
const readError = { error_type: 'LLM', message: '读取 OpenAI Codex 正文失败' };

describe('Codex response body ownership', () => {
  it.each([true, false])('cancels oversize input once and unlocks it (declared length: %s)', async declared => {
    let pulls = 0, cancellations = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { pulls++; controller.enqueue(new Uint8Array(3)); },
      cancel() { cancellations++; throw new Error('transport already closed'); },
    }, { highWaterMark: 0 });
    const response = new Response(stream, { headers: declared ? { 'content-length': '6' } : {} });

    await expect(read(response)).rejects.toMatchObject({ error_type: 'LLM', message: 'OpenAI Codex 正文超过大小限制' });
    expect(pulls).toBe(declared ? 0 : 2);
    expect(cancellations).toBe(1);
    expect(response.bodyUsed).toBe(true);
    expect(stream.locked).toBe(false);
    await expect(read(response)).rejects.toMatchObject(readError);
    expect(cancellations).toBe(1);
  });

  it('releases the reader after an upstream read error', async () => {
    const response = new Response(new ReadableStream({ pull(controller) { controller.error(new Error('disconnected')); } }));
    await expect(read(response)).rejects.toMatchObject(readError);
    expect(response.bodyUsed).toBe(true);
    expect(response.body?.locked).toBe(false);
  });

  it('does not take a borrowed reader or resume a partially consumed response', async () => {
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(1));
        controller.enqueue(Uint8Array.of(2));
        controller.close();
      },
    }));
    const owner = response.body!.getReader();
    try {
      await expect(read(response)).rejects.toMatchObject(readError);
      expect(response.bodyUsed).toBe(false);
      expect(response.body?.locked).toBe(true);
      expect((await owner.read()).value).toEqual(Uint8Array.of(1));
    } finally { owner.releaseLock(); }
    await expect(read(response)).rejects.toMatchObject(readError);
    expect(response.body?.locked).toBe(false);
  });

  it('leaves pass-through bodies untouched and consumes a body at the limit only once', async () => {
    const response = new Response('okay', { headers: { 'content-type': 'application/json', 'content-length': '4' } });
    expect(await normalizeCodexErrorResponse(response)).toBe(response);
    expect(await bridgeCodexNonstreamResponse(response)).toBe(response);
    expect(response.bodyUsed).toBe(false);
    expect(response.body?.locked).toBe(false);
    expect(await read(response)).toEqual(new TextEncoder().encode('okay'));
    expect(response.bodyUsed).toBe(true);
    expect(response.body?.locked).toBe(false);
    await expect(read(response)).rejects.toMatchObject(readError);
  });

  it('unlocks the SSE source and hands out a fresh readable response', async () => {
    const source = new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
    const bridged = await bridgeCodexNonstreamResponse(source);
    expect(source.bodyUsed).toBe(true);
    expect(source.body?.locked).toBe(false);
    expect(bridged.bodyUsed).toBe(false);
    expect(bridged.body?.locked).toBe(false);
    expect(await bridged.json()).toMatchObject({ status: 'completed', output: [] });
  });
});
