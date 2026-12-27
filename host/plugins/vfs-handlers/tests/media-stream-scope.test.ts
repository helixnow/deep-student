import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { createVfsHost } from './harness.ts';

it('checks and serves the same media inside explicit video folders and private app roots', async () => {
  const roots = new Set<string>();
  const vfs = await createVfsHost({ shell(op) {
    if (op !== 'app.pdfStreamAllowedDirs') throw new Error(`Unexpected shell query: ${op}`);
    return [...roots];
  } });
  try {
    const app = join(vfs.root, '.local', 'share', 'study');
    const movies = join(vfs.root, 'Movies');
    const videos = join(vfs.root, 'Videos');
    const blobs = vfs.host.ctx.vfsDatabase.blobsDir();
    for (const dir of [app, movies, videos]) {
      mkdirSync(dir, { recursive: true });
      roots.add(dir);
      roots.add(realpathSync.native(dir));
    }
    for (const [file, allowed] of [
      [join(movies, 'lecture.mp4'), true],
      [join(videos, '讲义.mp4'), true],
      [join(app, 'media', 'recording.mp4'), true],
      [join(blobs, 'hash'), true],
      [join(blobs, '.hidden', 'hash'), false],
      [join(videos, '.hidden', 'clip.mp4'), false],
      [join(movies, 'archive.zip'), false],
      [join(vfs.root, 'Videos-extra', 'clip.mp4'), false],
    ] as const) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'video');
      expect(await vfs.host.invoke('filestream_check_access', { path: file })).toBe(allowed);
      const reply = await vfs.host.protocol('filestream', `filestream://localhost/${encodeURIComponent(file)}`,
        { method: 'HEAD', headers: { Origin: 'http://[::1]:4821' } });
      expect(reply.status).toBe(allowed ? 200 : 403);
      expect(reply.headers['Access-Control-Allow-Origin']).toBe('http://[::1]:4821');
    }
    roots.delete(movies);
    roots.delete(realpathSync.native(movies));
    const path = join(movies, 'lecture.mp4');
    expect(await vfs.host.invoke('filestream_check_access', { path })).toBe(false);
    const reply = await vfs.host.protocol('filestream', `filestream://localhost/${encodeURIComponent(path)}`,
      { headers: { Origin: 'https://study.example.com' } });
    expect(reply.status).toBe(403);
    expect(reply.headers['Access-Control-Allow-Origin']).toBe('tauri://localhost');
  } finally {
    await vfs.dispose();
  }
}, 120_000);
