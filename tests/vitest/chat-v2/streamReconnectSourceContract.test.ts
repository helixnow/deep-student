import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { StreamTimeoutError } from '../../../host/plugins/chat-pipeline/src/stream-watchdog';
import { isRetryableLlmError } from '../../../host/plugins/chat-pipeline/src/parallel-exec';

const repoRoot = process.cwd();

describe('stream reconnect source contract', () => {
  it('keeps the backend default LLM reconnect attempts at two', () => {
    const toolLoop = readFileSync(join(repoRoot, 'host/plugins/chat-pipeline/src/tool-loop.ts'), 'utf8');
    const turnKernel = readFileSync(join(repoRoot, 'host/plugins/chat-pipeline/src/turn-kernel.ts'), 'utf8');
    const routing = readFileSync(join(repoRoot, 'host/plugins/llm/src/routing.ts'), 'utf8');

    expect(toolLoop).toContain('turn-kernel');
    expect(turnKernel).toContain('runStreamAttempts');
    expect(routing).toMatch(/maxRetries\s*=\s*2/);
  });

  it('retries drained idle timeouts and structured timeout failures while respecting the total deadline', () => {
    expect(isRetryableLlmError({ code: 'REQUEST_TIMEOUT', message: 'request timed out' })).toBe(true);
    expect(isRetryableLlmError({ code: 'STREAM_TIMEOUT', message: 'stream timed out' })).toBe(true);
    expect(isRetryableLlmError(new Error('request timed out'))).toBe(false);
    expect(isRetryableLlmError(new StreamTimeoutError({ kind: 'idleTimeout', idleSecs: 30 }, false))).toBe(true);
    expect(isRetryableLlmError(new StreamTimeoutError({ kind: 'idleTimeout', idleSecs: 30, providerDrained: false }, false))).toBe(false);
    expect(isRetryableLlmError(new StreamTimeoutError({ kind: 'totalTimeout', totalSecs: 120 }, false))).toBe(false);
  });

  it('emits a session-level reconnect event that the frontend can toast', () => {
    const events = readFileSync(join(repoRoot, 'host/plugins/chat/src/events.ts'), 'utf8');
    // handleSessionEvent 实现已自 TauriAdapter.ts 拆至 tauri/sessionEventHandler.ts
    const adapter = [
      'src/features/chat/adapters/TauriAdapter.ts',
      'src/features/chat/adapters/tauri/sessionEventHandler.ts',
    ].map((p) => readFileSync(join(repoRoot, p), 'utf8')).join('\n');

    expect(events).toContain('STREAM_RECONNECT');
    expect(events).toContain('stream_reconnect');
    expect(adapter).toContain("case 'stream_reconnect'");
  });
});
