/** Desktop image archive adapter for the shared exam-sheet session implementation. */
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { Context } from '@deepseek-ai/cordis';
import { hostPath as path } from '../../../platform/util/path.ts';
import {
  ExamSheetSessionCore as SessionCore,
  ExamSheetSessionCordisService as SessionService,
  type ExamSheetSessionDeps as SessionDeps,
} from './exam-sheet-session-core.ts';
export { ExamSheetSessionError, type RgbaImageInput } from './exam-sheet-session-core.ts';

export interface ExamSheetSessionDeps extends Omit<SessionDeps, 'files' | 'resolveImagePath'> {
  imagesDir(): string;
}

/** `FileManager::resolve_image_path` traversal confinement. */
export function resolveImagePath(imagesDir: string, relativePath: string, log?: { warn(message: string): void }): string {
  // Rust receives raw archive paths; accept both separators, but never let a `\..\` component
  // bypass the traversal check or leak a mixed-separator path into `existsSync` / `path.join`.
  const normalized = relativePath.replaceAll('\\', '/');
  const outside = (value: string) => path.isAbsolute(value) || value.split('/').includes('..');
  let stripped = normalized.replace(/^images\//, '');
  if (path.isAbsolute(normalized)) {
    const relativeTo = (root: string) => path.relative(root, normalized).replaceAll('\\', '/');
    stripped = relativeTo(imagesDir);
    // A parent may be an alias (e.g. /var on macOS). Accept our own realpath result,
    // but never dereference the supplied path before checking its components below.
    if (outside(stripped) && lstatSync(imagesDir, { throwIfNoEntry: false })?.isDirectory()) {
      stripped = relativeTo(realpathSync(imagesDir));
    }
  }
  if (outside(stripped)) {
    log?.warn(`路径遍历拦截: ${relativePath} 超出图片目录或包含 ..`);
    return imagesDir;
  }

  // Check parents even when a new crop or archive file does not exist yet.
  let candidate = imagesDir;
  for (const part of stripped.split('/')) {
    candidate = path.join(candidate, part);
    if (lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('整卷图片路径不能包含符号链接');
    }
  }
  return existsSync(candidate) ? realpathSync(candidate) : candidate;
}

const files: ReturnType<SessionDeps['files']> = {
  exists: async file => existsSync(file),
  mkdir: async dir => { await mkdir(dir, { recursive: true }); },
  copyFile: (from, to) => copyFile(from, to),
  readBytes: file => readFile(file),
  writeBytes: (file, bytes) => writeFile(file, bytes),
  rm: file => rm(file),
};

function desktopDeps(deps: ExamSheetSessionDeps): SessionDeps {
  return {
    ...deps,
    files: () => files,
    resolveImagePath: relative => resolveImagePath(deps.imagesDir(), relative, deps.log),
  };
}

export class ExamSheetSessionCore extends SessionCore {
  constructor(deps: ExamSheetSessionDeps) { super(desktopDeps(deps)); }
}

export class ExamSheetSessionCordisService extends SessionService {
  constructor(ctx: Context, deps: ExamSheetSessionDeps) { super(ctx, desktopDeps(deps)); }
}
