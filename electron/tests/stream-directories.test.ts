import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { PathResolver } from '../shell/paths.ts';
import { streamDirectories } from '../shell/stream-directories.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'media-folders-')));
  roots.push(root);
  const home = join(root, 'home');
  const app = join(home, '.local', 'share', 'study');
  for (const folder of [app, join(home, 'Movies'), join(home, 'Videos'), join(home, '课程')]) {
    mkdirSync(folder, { recursive: true });
  }
  const resolve = (videoDir: string) => streamDirectories(new PathResolver({
    identifier: 'study', tempDir: join(root, 'temp'), fallbackHome: home,
    platform: process.platform === 'win32' ? 'win32' : 'linux',
    windowsKnownFolders: { profile: home, videos: videoDir },
    env: { HOME: home }, resourceDir: null,
  }, () => `XDG_VIDEOS_DIR="${videoDir}"`), [app, app]);
  return { home, app, resolve };
}

it('keeps system and conventional video folders without granting the entire home', () => {
  const { app, home, resolve } = setup();
  const dirs = resolve(join(home, '课程'));
  expect(dirs).toContain(app);
  expect(new Set(dirs).size).toBe(dirs.length);
  for (const name of ['Movies', 'Videos', '课程']) expect(dirs).toContain(join(home, name));
  expect(dirs).not.toContain(home);
  expect(resolve(home)).not.toContain(home);
});

it('does not grant the home directory through a linked video folder', () => {
  const { home, resolve } = setup();
  const videos = join(home, 'Videos');
  rmSync(videos, { recursive: true });
  symlinkSync(home, videos, 'junction');
  expect(resolve(videos)).not.toContain(home);
  expect(resolve(videos)).not.toContain(videos);
});
