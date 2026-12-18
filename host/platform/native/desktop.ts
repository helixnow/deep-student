import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { existsSync } from 'node:fs';
import type { NativeClient, NativeRequest } from './api.ts';

/** Electron passes a fixed, app-owned binary. Neither the renderer nor the model chooses a program. */
export function nativeDesktop(executable: string, owner = process.ppid): NativeClient {
  if (!isAbsolute(executable) || !existsSync(executable)) throw new Error('native_unavailable');
  return <T>(request: NativeRequest, signal?: AbortSignal) => new Promise<T>((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('cancelled')); return; }
    // One bounded request per helper. No shared input queue, shell, files, or network service.
    const child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    let force: ReturnType<typeof setTimeout> | undefined;
    const stop = (reason: string): void => {
      if (failure) return;
      failure = new Error(reason);
      if (process.platform === 'win32') child.stdin.end();
      else child.kill('SIGTERM');
      force = setTimeout(() => child.kill('SIGKILL'), 1500);
    };
    const cancel = () => stop('cancelled');
    const timeout = setTimeout(() => stop('native_timeout'), request.op === 'request' ? 120_000 : 15_000);
    signal?.addEventListener('abort', cancel, { once: true });
    child.stdin.on('error', () => stop('native_unavailable'));
    child.on('error', error => { failure ??= error; });
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 12 * 1024 * 1024) stop('frame_too_large');
      else chunks.push(chunk);
    });
    child.once('close', code => {
      clearTimeout(timeout);
      clearTimeout(force);
      signal?.removeEventListener('abort', cancel);
      if (failure || code !== 0) { reject(failure ?? new Error('native_failed')); return; }
      try {
        const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (typeof reply.error === 'string') reject(new Error(reply.error));
        else resolve(reply as T);
      } catch { reject(new Error('invalid_native_reply')); }
    });
    const payload = JSON.stringify({ ...request, owner });
    if (process.platform === 'win32') child.stdin.write(payload + '\n');
    else child.stdin.end(payload);
  });
}
