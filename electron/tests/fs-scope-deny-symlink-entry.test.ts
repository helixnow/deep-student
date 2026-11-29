/**
 * 受保护目录里的符号链接：deny 也比较目录项本身的位置（请求的字面形态、父目录规范化后拼回最后一个组件），不只比较链接目标；
 * 相对链接目标按链接所在目录解析，不按进程 cwd。文件系统经 `ScopeFileSystem` 注入，任何宿主上都按三个平台的语义运行；
 * 真实文件系统上的一例只在 macOS / Linux 运行（Windows 建符号链接要特权）。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FsScope, type ScopeFileSystem } from '../shell/scope.ts';
import type { ShellPlatform } from '../shell/tauri-config.ts';
import { fakeScopeFs } from './__fixtures__/scope-fs.ts';

const PLATFORMS = [
  ['darwin', posix, '/Users/alice/Library/Application Support/com.deepstudent.app'],
  ['win32', win32, 'C:\\Users\\alice\\AppData\\Roaming\\com.deepstudent.app'],
  ['linux', posix, '/home/alice/.local/share/com.deepstudent.app'],
] as const;

function appDataScope(platform: ShellPlatform, appData: string, fs?: ScopeFileSystem): FsScope {
  const lib = platform === 'win32' ? win32 : posix;
  const scope = new FsScope({ platform, ...(fs === undefined ? {} : { fs }) });
  scope.allowPattern(appData);
  scope.allowPattern(lib.join(appData, '**'));
  scope.forbidPattern(lib.join(appData, 'plugins'));
  scope.forbidPattern(lib.join(appData, 'plugins', '**'));
  return scope;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('symbolic links inside a denied directory', () => {
  it('RF-W23-fs-deny-symlink-entry: a link inside plugins pointing at an allowed file is denied by where the link sits', () => {
    for (const [platform, lib, appData] of PLATFORMS) {
      const profile = lib.join(appData, 'plugins', 'user.profile.json');
      const fs = fakeScopeFs({ platform, entries: [lib.join(appData, 'profile-source.json'), lib.join(appData, 'plugins')], links: { [profile]: lib.join(appData, 'profile-source.json') } });
      const scope = appDataScope(platform, appData, fs);
      expect(scope.isForbidden(profile), platform).toBe(true);
      expect(scope.isAllowed(profile), platform).toBe(false);
      // The target itself stays reachable under its own name (the user exposed it; see the RF's userVisible).
      expect(scope.isAllowed(lib.join(appData, 'profile-source.json')), platform).toBe(true);
    }
  });

  it('RF-W23-fs-deny-symlink-entry: the link is judged at its real location when its parent is reached through another link', () => {
    for (const [platform, lib, appData] of PLATFORMS) {
      const home = lib.dirname(appData);
      const alias = lib.join(lib.dirname(home), 'alias');
      const profile = lib.join(appData, 'plugins', 'user.profile.json');
      const fs = fakeScopeFs({
        platform,
        entries: [lib.join(appData, 'profile-source.json'), lib.join(appData, 'plugins')],
        links: { [profile]: lib.join(appData, 'profile-source.json'), [alias]: home },
      });
      const scope = appDataScope(platform, appData, fs);
      const viaAlias = lib.join(alias, lib.basename(appData), 'plugins', 'user.profile.json');
      expect(scope.isForbidden(viaAlias), `${platform} ${viaAlias}`).toBe(true);
    }
  });

  it('RF-W23-fs-deny-symlink-entry: a relative link target is resolved from the directory holding the link, not from the process cwd', () => {
    for (const [platform, lib, appData] of PLATFORMS) {
      const docs = lib.join(lib.dirname(appData), 'Documents');
      const fs = fakeScopeFs({
        platform,
        entries: [lib.join(docs, 'notes', 'a.md'), lib.join(appData, 'plugins', 'user.profile.json')],
        links: { [lib.join(docs, 'rel.md')]: lib.join('notes', 'a.md'), [lib.join(docs, 'sneaky.json')]: lib.relative(docs, lib.join(appData, 'plugins', 'user.profile.json')) },
      });
      const scope = appDataScope(platform, appData, fs);
      scope.allowPattern(lib.join(docs, '**'));
      expect(scope.isAllowed(lib.join(docs, 'rel.md')), platform).toBe(true);
      expect(scope.isForbidden(lib.join(docs, 'sneaky.json')), platform).toBe(true);
    }
  });

  it('RF-W23-fs-deny-symlink-entry: other paths keep their verdicts (plain files, missing files, links out of plugins)', () => {
    for (const [platform, lib, appData] of PLATFORMS) {
      const fs = fakeScopeFs({ platform, entries: [lib.join(appData, 'notes', 'a.md'), lib.join(appData, 'plugins', 'x.mjs')], links: { [lib.join(appData, 'notes', 'link.md')]: lib.join(appData, 'notes', 'a.md') } });
      const scope = appDataScope(platform, appData, fs);
      for (const fine of ['notes/a.md', 'notes/new.md', 'notes/link.md', 'plugins-notes.txt']) expect(scope.isAllowed(lib.join(appData, fine)), `${platform} ${fine}`).toBe(true);
      for (const denied of ['plugins', 'plugins/x.mjs', 'plugins/new.mjs']) expect(scope.isForbidden(lib.join(appData, denied)), `${platform} ${denied}`).toBe(true);
    }
  });

  it.skipIf(process.platform === 'win32')('RF-W23-fs-deny-symlink-entry: on the real file system a link inside plugins is denied however it is spelled, and a relative link resolves next to itself', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'w23-link-')));
    roots.push(root);
    const appData = join(root, 'appdata');
    mkdirSync(join(appData, 'plugins'), { recursive: true });
    mkdirSync(join(root, 'docs', 'notes'), { recursive: true });
    writeFileSync(join(appData, 'profile-source.json'), '{}');
    writeFileSync(join(root, 'docs', 'notes', 'a.md'), 'A');
    symlinkSync(join(appData, 'profile-source.json'), join(appData, 'plugins', 'user.profile.json'));
    symlinkSync(join('notes', 'a.md'), join(root, 'docs', 'rel.md'));
    symlinkSync(root, join(root, 'alias'));
    const platform: ShellPlatform = process.platform === 'darwin' ? 'darwin' : 'linux';
    const scope = appDataScope(platform, appData);
    scope.allowPattern(join(root, 'docs', '**'));
    expect(scope.isForbidden(join(appData, 'plugins', 'user.profile.json'))).toBe(true);
    expect(scope.isForbidden(join(root, 'alias', 'appdata', 'plugins', 'user.profile.json'))).toBe(true);
    expect(scope.isAllowed(join(appData, 'profile-source.json'))).toBe(true);
    expect(scope.isAllowed(join(root, 'docs', 'rel.md'))).toBe(true);
  });

  it('denies 2-hop dangling symlinks and intermediate-directory chains targeting protected directories across all platforms', () => {
    for (const [platform, lib, appData] of PLATFORMS) {
      const userData = lib.join(lib.dirname(appData), 'UserData');
      const notes = lib.join(appData, 'notes');
      const link1 = lib.join(notes, 'hop1');
      const link2 = lib.join(notes, 'hop2');
      const dirLink1 = lib.join(notes, 'dir1');
      const dirLink2 = lib.join(notes, 'dir2');
      const throughForbidden = lib.join(notes, 'via-plugins');
      const midInForbidden = lib.join(appData, 'plugins', 'mid');
      const cycleA = lib.join(notes, 'cycle-a');
      const cycleB = lib.join(notes, 'cycle-b');
      const okTarget = lib.join(notes, 'ok.md');
      const okHop1 = lib.join(notes, 'ok-hop1');
      const okHop2 = lib.join(notes, 'ok-hop2');

      const fs = fakeScopeFs({
        platform,
        entries: [okTarget, lib.join(appData, 'plugins'), userData],
        links: {
          [link1]: link2,
          [link2]: lib.join(userData, 'Cookies-new'),
          [dirLink1]: dirLink2,
          [dirLink2]: lib.join(appData, 'plugins', 'missing-sub'),
          [throughForbidden]: midInForbidden,
          [midInForbidden]: okTarget,
          [cycleA]: cycleB,
          [cycleB]: cycleA,
          [okHop1]: okHop2,
          [okHop2]: okTarget,
        },
      });
      const scope = appDataScope(platform, appData, fs);
      scope.forbidDirectory(userData, true);

      // 2-hop dangling leaf symlink into $ELECTRON_USERDATA must be denied
      expect(scope.isForbidden(link1), `${platform} 2-hop dangling leaf`).toBe(true);
      expect(scope.isAllowed(link1), `${platform} 2-hop dangling leaf`).toBe(false);

      // 2-hop dangling intermediate directory symlink into plugins must be denied
      const viaDanglingDir = lib.join(dirLink1, 'evil.mjs');
      expect(scope.isForbidden(viaDanglingDir), `${platform} 2-hop dangling dir`).toBe(true);
      expect(scope.isAllowed(viaDanglingDir), `${platform} 2-hop dangling dir`).toBe(false);

      // Multi-hop chain traversing a forbidden directory before landing in allowed must be denied
      expect(scope.isForbidden(throughForbidden), `${platform} through forbidden`).toBe(true);
      expect(scope.isAllowed(throughForbidden), `${platform} through forbidden`).toBe(false);

      // Symlink cycle (>40 hops) must fail closed (ELOOP)
      expect(scope.isForbidden(cycleA), `${platform} cycle`).toBe(true);
      expect(scope.isAllowed(cycleA), `${platform} cycle`).toBe(false);

      // Legitimate 2-hop symlink staying inside allowed stays allowed
      expect(scope.isAllowed(okHop1), `${platform} legitimate 2-hop`).toBe(true);
    }
  });

  it.skipIf(process.platform === 'win32')('on the real filesystem, a 2-hop dangling symlink to a protected userData directory and symlink loops are denied', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'w23-2hop-')));
    roots.push(root);
    const appData = join(root, 'appdata');
    const userData = join(root, 'userdata');
    const notes = join(appData, 'notes');
    mkdirSync(notes, { recursive: true });
    mkdirSync(userData, { recursive: true });

    const hop2 = join(notes, 'hop2');
    const hop1 = join(notes, 'hop1');
    symlinkSync(join(userData, 'nonexistent-secret.txt'), hop2);
    symlinkSync(hop2, hop1);

    const loopA = join(notes, 'loop-a');
    const loopB = join(notes, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);

    const platform: ShellPlatform = process.platform === 'darwin' ? 'darwin' : 'linux';
    const scope = appDataScope(platform, appData);
    scope.forbidDirectory(userData, true);

    expect(scope.isForbidden(hop1)).toBe(true);
    expect(scope.isAllowed(hop1)).toBe(false);
    expect(scope.isForbidden(loopA)).toBe(true);
    expect(scope.isAllowed(loopA)).toBe(false);
  });
});
