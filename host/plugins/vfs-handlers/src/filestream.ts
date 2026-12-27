import { extensionPermitted, visibleStreamRoot } from '../../../platform/files/stream-path.ts';
export { extensionPermitted, hasHiddenSegmentWithin, isAllowedMediaExtension } from '../../../platform/files/stream-path.ts';
import { FileError, type FileKind, type FileScope } from '../../../platform/files/api.ts';
import type { Context } from '@deepseek-ai/cordis';

/** `ctx.files` 中访问检查用到的部分（移动端同一套异步语义）。 */
export interface FilestreamFiles {
  stat(path: string, options?: { readonly followSymlinks?: boolean }): Promise<{ readonly kind: FileKind }>;
  /** 只能对允许根内的目录建作用域；根外目录抛 `OutsideRoots`。 */
  scope(directory: string): FileScope;
}

/**
 * 真实路径与“普通文件”判定交给 `ctx.files` 作用域：作用域对目标做真实路径包含判断，
 * 符号链接不能借它离开根目录（替代 Rust 的 `canonicalize` + `metadata().is_file()`）。
 * 白名单根不在允许根内（桌面 `~/Documents` 等）时 `ctx.files` 无法为其建作用域，
 * 此时只做词法包含判断；移动端没有这类根。
 */
async function isRegularFileWithin(files: FilestreamFiles, root: string, relative: string): Promise<boolean> {
  let scope: FileScope;
  try { scope = files.scope(root); } catch (error) {
    if (error instanceof FileError && error.kind === 'OutsideRoots') return true;
    return false;
  }
  try { return (await scope.stat(relative)).kind === 'file'; } catch { return false; }
}

export async function checkAccess(
  files: FilestreamFiles,
  file: string,
  roots: readonly string[],
  blobs: readonly string[],
  windows?: boolean,
): Promise<boolean> {
  const matched = visibleStreamRoot(file, roots, windows);
  if (!matched || !extensionPermitted(file, blobs, windows)) return false;
  return isRegularFileWithin(files, matched.root, matched.relative);
}

/**
 * Rust `canonicalize` fails for an empty or missing path (before the Shell request).
 * Paths outside every allowed root cannot be probed by `ctx.files`; the whitelist decides them.
 */
async function canonicalizable(files: FilestreamFiles, file: string): Promise<boolean> {
  if (file === '') return false;
  try { await files.stat(file); return true; }
  catch (error) { return error instanceof FileError && error.kind === 'OutsideRoots'; }
}

export async function filestreamCheckAccess(ctx: Context, file: string, blobsDir: string, files: FilestreamFiles): Promise<boolean> {
  // Rust canonicalizes before resolving the whitelist.
  if (!(await canonicalizable(files, file))) return false;
  const roots = await ctx.shell.request<string[]>('app.pdfStreamAllowedDirs', {});
  return checkAccess(files, file, [...roots, blobsDir], [blobsDir], ctx.app.platform === 'win32');
}
