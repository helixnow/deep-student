import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import './local-runtime-fixture.ts';
import { corsOriginForRequest, DEFAULT_CORS_ORIGIN, handleFileStream } from '../src/protocols.ts';

it('recognizes IPv6 loopback and accepts only exact serialized local HTTP origins', () => {
  for (const origin of ['http://[::1]', 'https://[::1]:4821', 'https://localhost:4821', 'http://127.0.0.1']) {
    expect(corsOriginForRequest(origin)).toBe(origin);
  }
  for (const origin of ['null', 'http://[::1]:42/', 'https://localhost:invalid', 'https://localhost:42/path',
    'http://127.0.0.1:42?query', 'https://study.example.com', 'http://192.0.2.20:4821']) {
    expect(corsOriginForRequest(origin)).toBe(DEFAULT_CORS_ORIGIN);
  }
});

it('permits blobs below a hidden data directory and rejects hidden descendants of the blob root', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'blob-media-')));
  try {
    const blobs = join(root, '.local', 'share', 'study', 'blobs');
    mkdirSync(join(blobs, '.private'), { recursive: true });
    for (const [name, status] of [['recording', 200], [join('.private', 'recording'), 403], ['.recording', 403]] as const) {
      const file = join(blobs, name);
      writeFileSync(file, 'video');
      const reply = handleFileStream({
        method: 'HEAD', url: `filestream://localhost/${encodeURIComponent(file)}?mime=video/mp4`, headers: {},
      }, [root, blobs], [blobs]);
      expect(reply.status).toBe(status);
      if (status === 200) expect(reply.headers['Content-Type']).toBe('video/mp4');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
