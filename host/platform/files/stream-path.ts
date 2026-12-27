/** Shared lexical checks for the media preflight and the canonical protocol path. */
import { MEDIA_MIME } from './media-types.ts';
import * as path from '../util/path.ts';
import { isWithin, parseAbsolute, relativePath } from './path.ts';

const previewExtensions = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'heic', 'pdf', 'bin',
]);

export function isAllowedMediaExtension(extension: string): boolean {
  const ext = extension.toLowerCase();
  return Object.hasOwn(MEDIA_MIME, ext) || previewExtensions.has(ext);
}

/** A hidden ancestor of an explicit root is not part of the requested media path. */
export function visibleStreamRoot(file: string, roots: readonly string[], windows = path.sep === '\\') {
  const flavor = windows ? 'win32' : 'posix';
  const child = parseAbsolute(file, flavor).parsed;
  if (!child) return null;
  let matched: { root: string; relative: string; depth: number } | null = null;
  for (const root of roots) {
    const parent = parseAbsolute(root, flavor).parsed;
    if (!parent || !isWithin(child, parent, flavor) || (matched && parent.parts.length <= matched.depth)) continue;
    matched = { root, relative: relativePath(child, parent), depth: parent.parts.length };
  }
  if (!matched || matched.relative.split('/').some(part => part.startsWith('.'))) return null;
  return matched;
}

export function hasHiddenSegmentWithin(file: string, roots: readonly string[], windows = path.sep === '\\'): boolean {
  return visibleStreamRoot(file, roots, windows) === null;
}

export function extensionPermitted(file: string, blobs: readonly string[], windows = path.sep === '\\'): boolean {
  if (visibleStreamRoot(file, blobs, windows)) return true;
  return isAllowedMediaExtension((windows ? path.win32 : path.posix).extname(file).slice(1));
}
