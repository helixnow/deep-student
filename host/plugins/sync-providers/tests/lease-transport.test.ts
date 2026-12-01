import { afterEach, expect, it, vi } from 'vitest';
import type { HttpService } from '../../../platform/http/api.ts';
import { acquireSyncTargetLeaseWithTtl } from '../api.ts';
import { setHttpLookup } from '../src/http.ts';
import { fs } from '../src/local-fs.ts';
import { S3Storage } from '../src/s3.ts';
import { clearCancelToken, clearStatusHook, MIN_MULTIPART_SIZE, setCancelToken, setStatusHook } from '../src/traits.ts';
import { WebDavStorage } from '../src/webdav.ts';
import { MemoryStorage } from './memory_storage.ts';

afterEach(() => {
  clearCancelToken();
  clearStatusHook();
  setHttpLookup(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function mockFile(size: number): void {
  const stat = { size, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
  vi.spyOn(fs, 'stat').mockResolvedValue(stat);
  vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
  vi.spyOn(fs, 'open').mockImplementation(async () => {
    let left = size;
    return {
      read: async (buffer, offset = 0, length = buffer.length - offset) => {
        const bytesRead = Math.min(length, left);
        buffer.fill(0, offset, offset + bytesRead);
        left -= bytesRead;
        return { bytesRead };
      },
      write: vi.fn(), writeFile: vi.fn(), sync: vi.fn(), stat: async () => stat, close: async () => {},
    };
  });
}

function mockHttp(fetch: HttpService['fetch']): void {
  setHttpLookup(() => ({ fetch, fetchBytes: vi.fn(), isPublicUrl: vi.fn(), checkPublicPinned: vi.fn() }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

it('interrupts a WebDAV file PUT retry delay on heartbeat failure', async () => {
  vi.useFakeTimers();
  mockFile(5);
  const backing = new MemoryStorage();
  const lease = await acquireSyncTargetLeaseWithTtl(backing, 'device', 900);
  setCancelToken(lease.lossSignal);
  const retrying = deferred<void>();
  setStatusHook(status => { if (status.includes('自动重试')) retrying.resolve(); });
  const fetch = vi.fn<HttpService['fetch']>(async () => new Response(null, { status: 503, headers: { 'retry-after': '2' } }));
  mockHttp(fetch);
  const dav = new WebDavStorage({ endpoint: 'https://dav.example.invalid', username: 'user', password: 'test' }, '', { rateLimitEnv: '0' });

  try {
    const upload = dav.putFile('upload.bin', '/memory/upload.bin');
    const failed = expect(upload).rejects.toThrow('云同步已取消');
    await Promise.race([retrying.promise, upload]);
    await backing.delete(lease.key);
    await vi.advanceTimersByTimeAsync(301);
    await failed;
    expect(lease.lossSignal.reason).toMatchObject({ message: expect.stringContaining('同步租约在操作完成前消失') });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.method).toBe('PUT');
  } finally { await lease.release(); }
});

it.each(['during the part', 'after the last part'] as const)('S3 sends no completion if the lease expires %s', async when => {
  vi.useFakeTimers();
  mockFile(MIN_MULTIPART_SIZE);
  const backing = new MemoryStorage();
  const lease = await acquireSyncTargetLeaseWithTtl(backing, 'device', 900);
  setCancelToken(lease.lossSignal, () => { lease.heartbeatFailure(); });
  const renewal = deferred<Uint8Array | null>();
  if (when === 'during the part') vi.spyOn(backing, 'get').mockReturnValueOnce(renewal.promise);
  const started = deferred<AbortSignal>();
  const requests: string[] = [];
  mockHttp(async (input, init) => {
    const query = new URL(input).searchParams;
    requests.push(init?.method ?? 'unknown');
    if (init?.method === 'GET') return new Response('<ListMultipartUploadsResult/>');
    if (query.has('uploads')) return new Response('<InitiateMultipartUploadResult><UploadId>part-upload</UploadId></InitiateMultipartUploadResult>');
    if (init?.method === 'PUT') {
      if (when === 'after the last part') return new Response(null, { headers: { etag: 'part-etag' } });
      const signal = init.signal!;
      started.resolve(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    throw new Error(`Unexpected S3 request ${init?.method} ${input}`);
  });
  const s3 = new S3Storage({ endpoint: 'https://s3.example.invalid', bucket: 'bucket', accessKeyId: 'key', secretAccessKey: 'test', pathStyle: true }, '');

  try {
    const upload = s3.putFile('upload.bin', '/memory/upload.bin', (done, total) => {
      if (when === 'after the last part' && done === total) vi.setSystemTime(Date.now() + 901);
    });
    const failed = expect(upload).rejects.toThrow('云同步已取消');
    if (when === 'during the part') {
      const partSignal = await Promise.race([started.promise, upload]);
      await vi.advanceTimersByTimeAsync(901);
      expect(partSignal).toHaveProperty('aborted', true);
    }
    await failed;
    expect(lease.lossSignal.reason).toMatchObject({ message: '租约已过期' });
    const expectedPartRequests = when === 'during the part' ? ['PUT'] : ['PUT', 'PUT'];
    expect(requests).toEqual(['GET', 'POST', ...expectedPartRequests, 'DELETE']);
  } finally {
    renewal.resolve(backing.bytes(lease.key));
    await lease.release();
  }
});
