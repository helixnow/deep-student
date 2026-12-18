import type { MobileLocalRuntimeBundle } from '../../../platform/files/mobile-local-runtime.ts';
import { posix } from '../../../platform/util/path.ts';
import { normalizeRuntimeRelativePath, safeSessionDir, sessionRootDescriptor, sessionRootDirectory } from './runtime-path-values.ts';
import type { StagedFile } from './runtime-roots.ts';

type SessionKind = 'temp' | 'artifact';

/** OPFS has no symlinks. Only the two app-owned, per-session roots are available on mobile. */
export function createMobileSessionRoots(fs: MobileLocalRuntimeBundle['chat']) {
  function sessionPath(base: string, sessionId: string, kind: SessionKind): string {
    if (fs.realpath(base) !== fs.homeDir()) throw new Error('Session root must be under the app data directory');
    return posix.join(fs.homeDir(), sessionRootDirectory(sessionId, kind), safeSessionDir(sessionId));
  }

  function sessionRoot(base: string, sessionId: string, kind: SessionKind, create: boolean) {
    const path = sessionPath(base, sessionId, kind);
    for (const dir of [posix.dirname(path), path]) {
      if (fs.exists(dir) && fs.lstat(dir).kind !== 'directory') {
        throw new Error('Session runtime root must be a directory');
      }
    }
    if (create && !fs.exists(path)) fs.mkdirp(path);
    return sessionRootDescriptor(kind, path);
  }

  async function cleanupSessionRuntimeRoots(base: string, sessionId: string): Promise<void> {
    const results = await Promise.allSettled((['artifact', 'temp'] as const).map(kind =>
      fs.removeDirForce(sessionPath(base, sessionId, kind))));
    const failures = results.flatMap(result => result.status === 'rejected' ? [String(result.reason)] : []);
    if (failures.length) throw new Error(failures.join('; '));
  }

  function resolveStagedFileInTempRoot(tempRoot: string, relativePath: string): StagedFile {
    // The mobile file view treats both slashes as separators. Use the same rule before joining.
    const relative = normalizeRuntimeRelativePath(relativePath.replaceAll('\\', '/'));
    const root = fs.realpath(tempRoot);
    const path = fs.realpath(posix.join(root, relative));
    if (!path.startsWith(root + '/')) throw new Error('Staged path escapes the session temp root');
    if (!fs.exists(path)) throw new Error(`Staged file not found: ${relativePath}`);
    if (fs.lstat(path).kind !== 'file') throw new Error('Staged path must be a regular file');
    return { path, size: () => fs.stat(path).size, read: () => fs.readBytes(path) };
  }

  return { sessionRoot, cleanupSessionRuntimeRoots, resolveStagedFileInTempRoot };
}
