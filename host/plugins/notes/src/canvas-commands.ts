// notes_manager.rs Canvas commands: read / append / replace / set.
// Section rules live in ./markdown.ts; only wiring stays in index.ts.
import { CommandError } from '../../../kernel/api.ts';
import { AppError } from '../../../platform/errors/api.ts';
import type {
  NativeRegex, NativeRegexPattern, RegexMatch,
} from '../../../platform/native/regex/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { VfsNote } from '../api.ts';
import { noteUpdateStorage, noteManagerStorage } from '../repository/errors.ts';
import { noteRepository } from '../repository/notes.ts';
import {
  getNoteScopePlacement, isHiddenSystemTitle, loadExcludedSystemAndMemoryFolderIds,
} from '../repository/scope-guard.ts';
import { appendToSection, extractSectionContent, getHeadingLevel, trim, trimEnd, trimStart } from './markdown.ts';
import { rustTrim, rustTrimEnd } from '../../../platform/util/index.ts';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readNote(conn: SqlExecutor, noteId: string): [VfsNote, string] {
  return noteManagerStorage(() => {
    const placement = getNoteScopePlacement(conn, noteId);
    if (!placement.exists || isHiddenSystemTitle(placement.title)) {
      throw new CommandError(AppError.not_found('笔记不存在或已被删除'));
    }
    if (placement.folderId !== null) {
      const excludedFolderIds = loadExcludedSystemAndMemoryFolderIds(conn);
      if (excludedFolderIds.has(placement.folderId)) {
        throw new CommandError(AppError.not_found('笔记不存在或已被删除'));
      }
    }
    const found = noteRepository.getNoteWithContent(noteId, conn);
    if (found === null || isHiddenSystemTitle(found[0].title)) {
      throw new CommandError(AppError.not_found('笔记不存在或已被删除'));
    }
    return found;
  }, 'VFS 读取笔记失败');
}

export function canvasRead(conn: SqlExecutor, noteId: string, section: string | null | undefined): string {
  const [, content] = readNote(conn, noteId);
  if (section !== null && section !== undefined && rustTrim(section).length > 0) {
    const extracted = extractSectionContent(content, section);
    if (extracted === null) {
      throw new CommandError(AppError.not_found(`章节 '${section}' 未找到`));
    }
    return extracted;
  }
  return content;
}

export function canvasAppend(
  conn: SqlExecutor,
  noteId: string,
  content: string,
  section: string | null | undefined,
): null {
  const [, current] = readNote(conn, noteId);
  let next: string;
  if (section !== null && section !== undefined && rustTrim(section).length > 0) {
    const appended = appendToSection(current, section, content);
    if (appended === null) throw new CommandError(AppError.not_found(`章节 '${section}' 未找到`));
    next = appended;
  } else {
    next = rustTrim(current).length === 0 ? content : `${rustTrimEnd(current)}\n\n${content}`;
  }
  noteUpdateStorage(() => noteRepository.updateNote(noteId, { content: next }, conn));
  return null;
}

/**
 * Content replacement shared by the command path. `isRegex` goes through F7
 * `nativeRegex` (the `regex` crate wasm engine): JS `RegExp` is a different
 * dialect and a different replacement syntax, so it is never used here.
 */
export type CanvasNativeRegex = Pick<NativeRegex, 'compile' | 'findIter' | 'replaceAll'>;

export interface ReplaceContentOptions {
  section?: string | null;
  replaceAll?: boolean;
}

function stripAtxClosingHashes(text: string): string {
  const trimmed = trimEnd(text);
  const stripped = trimmed.replace(/#+$/, '');
  if (stripped.length !== trimmed.length) {
    const beforeHashes = trimEnd(stripped);
    if (beforeHashes.length < stripped.length && beforeHashes !== '') return beforeHashes;
  }
  return trimmed;
}

/**
 * Resolves exact UTF-16 character offsets `{ headingStart, bodyStart, end }` of a
 * Markdown section while ignoring `#` lines inside fenced code blocks (` ``` ` / ` ~~~ `).
 */
export function resolveMarkdownSectionOffsets(
  content: string,
  sectionQuery: string,
): { headingStart: number; bodyStart: number; end: number; level: number } | null {
  const query = trim(sectionQuery);
  if (query === '') return null;
  const queryHashes = /^#+/.exec(query)?.[0].length ?? 0;
  const wantLevel = queryHashes > 0 && queryHashes <= 6 ? queryHashes : null;
  const wantText = (wantLevel === null ? query : trim(query.slice(wantLevel))).toLowerCase();
  if (wantText === '') return null;

  let fence: string | null = null;
  let headingStart = -1;
  let bodyStart = -1;
  let sectionLevel = 0;
  let pos = 0;

  while (pos <= content.length) {
    const nl = content.indexOf('\n', pos);
    const lineEnd = nl === -1 ? content.length : nl;
    const rawLine = nl !== -1 && lineEnd > pos && content[lineEnd - 1] === '\r'
      ? content.slice(pos, lineEnd - 1)
      : content.slice(pos, lineEnd);
    const nextLineStart = nl === -1 ? content.length : nl + 1;

    const prefix = trimStart(rawLine);
    const marker = prefix.startsWith('```') ? '```' : prefix.startsWith('~~~') ? '~~~' : null;
    if (marker !== null) {
      if (fence === marker) fence = null;
      else if (fence === null) fence = marker;
    } else if (fence === null) {
      const trimmed = trim(rawLine);
      const level = getHeadingLevel(trimmed);
      if (level !== null) {
        if (headingStart >= 0) {
          if (level <= sectionLevel) {
            return { headingStart, bodyStart, end: pos, level: sectionLevel };
          }
        } else if (wantLevel === null || wantLevel === level) {
          const title = stripAtxClosingHashes(trim(trimmed.slice(level))).toLowerCase();
          if (title === wantText || trimmed.toLowerCase() === query.toLowerCase()) {
            headingStart = pos;
            bodyStart = nextLineStart;
            sectionLevel = level;
          }
        }
      }
    }

    if (nl === -1) break;
    pos = nextLineStart;
  }

  if (headingStart < 0) return null;
  return { headingStart, bodyStart, end: content.length, level: sectionLevel };
}

function countNonOverlappingMatches(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    count += 1;
    from = idx + needle.length;
  }
  return count;
}

export async function replaceContent(
  content: string,
  search: string,
  replace: string,
  isRegex: boolean,
  nativeRegex?: CanvasNativeRegex,
  options?: ReplaceContentOptions,
): Promise<{ next: string; count: number }> {
  if (search.length === 0) throw new CommandError(AppError.validation('搜索内容不能为空'));
  const sectionRaw = options?.section;
  const section = typeof sectionRaw === 'string' && rustTrim(sectionRaw).length > 0 ? rustTrim(sectionRaw) : null;
  const replaceAll = options?.replaceAll ?? true;

  let sliceStart = 0;
  let sliceEnd = content.length;
  let headingStart = 0;
  if (section !== null) {
    const offsets = resolveMarkdownSectionOffsets(content, section);
    if (offsets === null) {
      throw new CommandError(AppError.not_found(`章节 '${section}' 未找到`));
    }
    headingStart = offsets.headingStart;
    sliceStart = offsets.bodyStart;
    sliceEnd = offsets.end;
  }

  const runOnSlice = async (targetSlice: string): Promise<{ replacedSlice: string; count: number }> => {
    if (!isRegex) {
      const count = countNonOverlappingMatches(targetSlice, search);
      if (count === 0) return { replacedSlice: targetSlice, count: 0 };
      if (!replaceAll && count > 1) {
        throw new CommandError(AppError.validation(
          `找到 ${count} 处匹配项；replace_all=false 时要求目标唯一定位以免误改其他段落，请补充上下文、指定 section 或显式设置 replace_all=true`,
        ));
      }
      if (!replaceAll) {
        const firstIdx = targetSlice.indexOf(search);
        return {
          replacedSlice: targetSlice.slice(0, firstIdx) + replace + targetSlice.slice(firstIdx + search.length),
          count: 1,
        };
      }
      return { replacedSlice: targetSlice.split(search).join(replace), count };
    }
    if (nativeRegex === undefined) {
      throw new CommandError(AppError.internal('正则引擎不可用（Context.nativeRegex）'));
    }
    let pattern: NativeRegexPattern;
    try {
      pattern = await nativeRegex.compile(search);
    } catch (error) {
      // notes_manager.rs: AppError::validation(format!("无效的正则表达式: {}", e))
      // where `e` is `regex::Error` Display; the engine keeps that text verbatim.
      throw new CommandError(AppError.validation(`无效的正则表达式: ${errorMessage(error)}`));
    }
    try {
      const matches: RegexMatch[] = await nativeRegex.findIter(pattern, targetSlice);
      if (matches.length === 0) return { replacedSlice: targetSlice, count: 0 };
      if (!replaceAll && matches.length > 1) {
        throw new CommandError(AppError.validation(
          `找到 ${matches.length} 处正则匹配项；replace_all=false 时要求目标唯一定位以免误改其他段落，请收紧模式、指定 section 或显式设置 replace_all=true`,
        ));
      }
      const replacedSlice = await nativeRegex.replaceAll(pattern, targetSlice, replace);
      return { replacedSlice, count: matches.length };
    } catch (error) {
      if (error instanceof CommandError) throw error;
      throw new CommandError(AppError.internal(`正则替换执行失败: ${errorMessage(error)}`));
    }
  };

  let slice = content.slice(sliceStart, sliceEnd);
  let outcome = await runOnSlice(slice);
  if (outcome.count === 0 && section !== null && trimStart(search).startsWith('#')) {
    sliceStart = headingStart;
    slice = content.slice(sliceStart, sliceEnd);
    outcome = await runOnSlice(slice);
  }
  if (outcome.count === 0) {
    return { next: content, count: 0 };
  }
  return {
    next: content.slice(0, sliceStart) + outcome.replacedSlice + content.slice(sliceEnd),
    count: outcome.count,
  };
}

export async function canvasReplace(
  conn: SqlExecutor,
  noteId: string,
  search: string,
  replace: string,
  isRegex: boolean,
  nativeRegex?: CanvasNativeRegex,
): Promise<number> {
  if (search.length === 0) throw new CommandError(AppError.validation('搜索内容不能为空'));
  const [, content] = readNote(conn, noteId);
  const { next, count } = await replaceContent(content, search, replace, isRegex, nativeRegex);
  if (count > 0) {
    noteUpdateStorage(() => noteRepository.updateNote(noteId, { content: next }, conn));
  }
  return count;
}

export function canvasSet(conn: SqlExecutor, noteId: string, content: string): null {
  readNote(conn, noteId);
  noteUpdateStorage(() => noteRepository.updateNote(noteId, { content }, conn));
  return null;
}
