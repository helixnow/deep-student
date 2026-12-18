/** Desktop image archive adapter for the shared exam-sheet session implementation. */
import { existsSync, realpathSync } from 'node:fs';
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
  if (path.isAbsolute(normalized)) return normalized;

  const stripped = normalized.startsWith('images/') ? normalized.slice('images/'.length) : normalized;
  const trimmed = stripped.replace(/^\/+/, '');
  if (trimmed.split('/').some(part => part === '..')) {
    log?.warn(`路径遍历拦截: ${relativePath} 包含 ..`);
    return imagesDir;
  }
  const candidate = path.join(imagesDir, trimmed);

  try {
    const canonical = path.resolve(candidate);
    const base = path.resolve(imagesDir);
    if (existsSync(candidate) && existsSync(imagesDir)) {
      const realCandidate = realPathOrNull(candidate);
      const realBase = realPathOrNull(imagesDir);
      if (realCandidate !== null && realBase !== null) {
        if (realCandidate === realBase || realCandidate.startsWith(realBase + path.sep)) {
          return realCandidate;
        }
        log?.warn(`路径遍历拦截: ${canonical} 不在 ${base} 内`);
        return imagesDir;
      }
    }
  } catch (error) {
    // canonicalize 失败时退回组件级检查；仅记录，不改变解析结果。
    log?.warn(`路径规范化失败，回退到组件检查: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (candidate.replaceAll('\\', '/').split('/').some(part => part === '..')) {
    log?.warn(`路径遍历拦截: ${candidate} 包含 ..`);
    return imagesDir;
  }
  return candidate;
}

function realPathOrNull(value: string): string | null {
  try {
    return realpathSync(value);
  } catch {
    return null;
  }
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
