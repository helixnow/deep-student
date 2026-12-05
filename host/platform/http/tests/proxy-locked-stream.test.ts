import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProxyHttpClient } from '../proxy.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createProxyHttpClient dead loopback proxy fallback & locked ReadableStream guard', () => {
  it('falls back to direct connection for replayable bodies and rethrows proxy error when ReadableStream is locked', async () => {
    const warnings: string[] = [];
    const client = createProxyHttpClient(
      { HTTPS_PROXY: 'http://localhost:7890' },
      {
        platformProxy: async () => null,
        logger: { info: () => {}, warn: (msg) => warnings.push(msg) },
      },
    );

    try {
      let attemptCount = 0;
      const connRefusedError = Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        attemptCount += 1;
        if (attemptCount === 1) {
          throw connRefusedError;
        }
        if (init?.body instanceof ReadableStream && init.body.locked) {
          throw new TypeError('ReadableStream is locked');
        }
        return new Response('direct-ok', { status: 200 });
      });

      // 1. Replayable string body retries via direct agent and succeeds.
      const res = await client.fetch('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ prompt: 'hi' }),
      });
      expect(await res.text()).toBe('direct-ok');
      expect(attemptCount).toBe(2);
      expect(warnings.some((w) => w.includes('已自动降级直连'))).toBe(true);

      // 2. Locked ReadableStream body must NOT retry globalThis.fetch with a locked stream;
      //    it must rethrow the original proxy connection error cleanly.
      attemptCount = 0;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('stream-chunk'));
          controller.close();
        },
      });
      const reader = stream.getReader();
      try {
        await expect(
          client.fetch('https://api.example.com/v1/chat/completions', {
            method: 'POST',
            body: stream,
          }),
        ).rejects.toBe(connRefusedError);
        expect(attemptCount).toBe(1);
      } finally {
        reader.releaseLock();
      }
    } finally {
      await client.close();
    }
  });
});
