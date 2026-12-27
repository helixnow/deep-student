import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BaseDirectory, UnknownPathError, type PathResolver } from './paths.ts';

function canonical(dir: string): string {
  try { return realpathSync.native(dir); }
  catch { return resolve(dir); }
}

/** One directory list for desktop, the browser gateway and the media preflight. */
export function streamDirectories(paths: Pick<PathResolver, 'resolveDirectory'>, appDirs: (string | null)[]): string[] {
  const dirs = new Set<string>();
  const get = (directory: number) => {
    try { return paths.resolveDirectory(directory); }
    catch (error) {
      if (!(error instanceof UnknownPathError)) throw error;
      return null;
    }
  };
  const home = get(BaseDirectory.Home);
  const homePath = home && canonical(home);
  function add(dir: string | null) {
    if (!dir || !isAbsolute(dir)) return;
    const root = canonical(dir);
    // A disabled user folder or a link to its parent must not authorize the entire home.
    if (dirname(root) === root) return;
    if (homePath) {
      const rel = relative(root, homePath);
      if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))) return;
    }
    dirs.add(dir);
    dirs.add(root);
  }
  for (const dir of appDirs) add(dir);
  for (const directory of [BaseDirectory.Document, BaseDirectory.Download, BaseDirectory.Temp,
    BaseDirectory.Resource, BaseDirectory.Desktop, BaseDirectory.Picture, BaseDirectory.Video]) {
    add(get(directory));
  }
  // A user can have standard media folders without a configured system video directory.
  if (home) {
    for (const name of ['Documents', 'Downloads', 'Desktop', 'Pictures', 'Movies', 'Videos']) add(join(home, name));
  }
  return [...dirs];
}
