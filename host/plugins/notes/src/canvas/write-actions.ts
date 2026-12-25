// Mutation actions for CanvasToolExecutor: note_create, note_delete,
// note_update_tags, and OCC backend read-modify-write (append / set / replace).
import type { ExecutionContext } from '../../../../kernel/agent-api.ts';
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { charCount, rustTrim, takeChars } from '../../../../platform/util/index.ts';
import type { VfsNote } from '../../api.ts';
import { notesLog } from '../../repository/log.ts';
import { noteRepository } from '../../repository/notes.ts';
import { isHiddenSystemTitle } from '../../repository/scope-guard.ts';
import { replaceContent } from '../canvas-commands.ts';
import {
  ADDED_CONTENT_CHARS,
  booleanFlagArg,
  canvasToolNames,
  isRevisionConflict,
  NOTE_ORIGIN_PROP_KEY,
  noteCasError,
  noteCreateError,
  optionalFolderId,
  optionalSection,
  parseAppendPosition,
  parseReplaceAll,
  PREVIEW_CHARS,
  requireExpectedRevision,
  stringArg,
  stringArrayArg,
  toolErrorText,
  type Args,
  type CanvasToolExecutorPorts,
} from './args.ts';
import { appendMarkdownContent } from './markdown-sections.ts';
import {
  assertNoteWritableInCanvasScope,
  contextMessageId,
  contextSessionId,
  emitNoteDeletedWatch,
  emitNoteUpdatedWatch,
  noteNodePath,
  type ResolvedCanvasTurnScope,
} from './scope-and-watch.ts';

/** `note_create` backend path: create in the requested folder, then record the origin. */
export function createNoteInVfs(
  conn: SqlExecutor,
  title: string,
  content: string,
  tags: readonly string[],
  folderId: string | null,
  origin: unknown | null,
): { payload: Record<string, unknown>; noteId: string } {
  let noteId: string;
  let noteTitle: string;
  try {
    const note = noteRepository.createNoteInFolder(
      { title, content, tags: [...tags] }, folderId, conn);
    noteId = note.id;
    noteTitle = note.title;
  } catch (error) {
    throw new Error(noteCreateError(error));
  }
  if (origin !== null && origin !== undefined) {
    // Origin recording must never fail note creation; the note already exists.
    try {
      noteRepository.updateNoteMetadata(noteId, {
        props: { [NOTE_ORIGIN_PROP_KEY]: JSON.stringify(origin) },
      }, conn);
    } catch (error) {
      notesLog.warnError(`[CanvasToolExecutor] Failed to record note origin for ${noteId}`, error);
    }
  }
  return {
    payload: {
      noteId,
      title: noteTitle,
      wordCount: charCount(content),
      folderId,
      success: true,
    },
    noteId,
  };
}

export function executeNoteCreate(
  conn: SqlExecutor,
  args: Args,
  ctx: ExecutionContext,
  scope: ResolvedCanvasTurnScope,
): Record<string, unknown> {
  const rawTitle = args.title;
  if (typeof rawTitle !== 'string') throw new Error('缺少必需参数: title');
  if (rustTrim(rawTitle).length === 0) throw new Error('笔记标题不能为空');
  if (isHiddenSystemTitle(rawTitle)) {
    throw new Error('禁止通过 note_create 创建系统保留命名（__*__）的笔记');
  }
  const content = stringArg(args, 'content') ?? '';
  const tags = stringArrayArg(args.tags) ?? [];
  const explicitFolderArg = optionalFolderId(args, false) ?? null;

  let folderId: string | null;
  if (explicitFolderArg !== null) {
    folderId = explicitFolderArg === 'root' ? null : explicitFolderArg;
    if (folderId !== null && scope.excludedFolderIds.has(folderId)) {
      throw new Error('目标文件夹属于系统或记忆目录，禁止通过 note_create 写入');
    }
    if (scope.allowedFolderIds !== null && (folderId === null || !scope.allowedFolderIds.has(folderId))) {
      throw new Error('目标文件夹不在当前学习空间允许范围内，禁止跨空间创建笔记');
    }
  } else {
    folderId = scope.rootFolderId;
    if (folderId !== null && scope.excludedFolderIds.has(folderId)) {
      throw new Error('目标文件夹属于系统或记忆目录，禁止通过 note_create 写入');
    }
    if (scope.allowedFolderIds !== null && (folderId === null || !scope.allowedFolderIds.has(folderId))) {
      throw new Error('当前学习空间未绑定可用的根文件夹，请显式指定学习空间内的 folder_id');
    }
  }

  const origin = {
    kind: 'chat',
    sessionId: contextSessionId(ctx),
    messageId: contextMessageId(ctx),
  };
  const { payload, noteId } = createNoteInVfs(conn, rawTitle, content, tags, folderId, origin);
  emitNoteUpdatedWatch(ctx, noteId, conn);
  return payload;
}

export function executeNoteDelete(
  conn: SqlExecutor,
  noteId: string,
  args: Args,
  ctx: ExecutionContext,
  scope: ResolvedCanvasTurnScope,
): Record<string, unknown> {
  assertNoteWritableInCanvasScope(conn, noteId, scope);
  const expected = requireExpectedRevision(
    args, '软删除笔记前必须提供 note_read 返回的 expected_updated_at');
  const note = noteRepository.getNote(noteId, conn);
  if (note === null) throw new Error(`笔记不存在: ${noteId}`);
  noteRepository.deleteNoteIfVersion(noteId, expected, conn);
  emitNoteDeletedWatch(ctx, noteId);
  return {
    success: true,
    noteId,
    path: noteNodePath(noteId),
    softDeleted: true,
    reversible: true,
    restoreWith: 'builtin-dstu_restore',
  };
}

export function executeNoteUpdateTags(
  conn: SqlExecutor,
  noteId: string,
  args: Args,
  ctx: ExecutionContext,
  scope: ResolvedCanvasTurnScope,
): Record<string, unknown> {
  assertNoteWritableInCanvasScope(conn, noteId, scope);
  const expected = requireExpectedRevision(
    args, '更新笔记标签前必须提供 note_read 返回的 expected_updated_at');
  const tags = stringArrayArg(args.tags);
  if (tags === undefined) {
    throw new Error('tags 必须是字符串数组');
  }
  if (tags.some((tag) => rustTrim(tag).length === 0)) {
    throw new Error('tags 不允许包含空字符串');
  }
  const previous = noteRepository.getNote(noteId, conn);
  if (previous === null) throw new Error(`笔记不存在: ${noteId}`);
  const updated = noteRepository.updateNote(noteId, { tags, expectedUpdatedAt: expected }, conn);
  emitNoteUpdatedWatch(ctx, updated.id, conn);
  return {
    success: true,
    noteId: updated.id,
    tags: updated.tags,
    previousTags: previous.tags,
    updatedAt: updated.updatedAt,
    reversible: true,
  };
}

function commitNoteContentCas(
  conn: SqlExecutor,
  ctx: ExecutionContext,
  noteId: string,
  content: string,
  expected: string,
  operationLabel: string,
): VfsNote {
  let updated: VfsNote;
  try {
    updated = noteRepository.updateNote(noteId, { content, expectedUpdatedAt: expected }, conn);
  } catch (error) {
    throw new Error(noteCasError(operationLabel, toolErrorText(error), isRevisionConflict(error)));
  }
  emitNoteUpdatedWatch(ctx, noteId, conn);
  return updated;
}

export async function executeNoteWriteBackend(
  ports: CanvasToolExecutorPorts,
  stripped: string,
  noteId: string,
  args: Args,
  ctx: ExecutionContext,
): Promise<Record<string, unknown>> {
  const expected = requireExpectedRevision(
    args, '笔记后端 read-modify-write 缺少 expected_updated_at');
  const conn = ports.conn();
  const before = noteRepository.getNoteWithContent(noteId, conn);
  if (before === null) throw new Error('读取笔记失败: 笔记不存在或已被删除');
  const [, beforeContent] = before;

  if (stripped === canvasToolNames.NOTE_APPEND) {
    const content = stringArg(args, 'content');
    if (content === null) throw new Error('缺少必需参数: content');
    const section = optionalSection(args);
    const position = parseAppendPosition(args);
    const after = appendMarkdownContent(beforeContent, content, section, position);
    const updated = commitNoteContentCas(conn, ctx, noteId, after, expected, '追加内容 CAS 失败');
    return {
      noteId,
      success: true,
      affectedCount: charCount(content),
      backendExecuted: true,
      beforePreview: takeChars(beforeContent, PREVIEW_CHARS),
      afterPreview: takeChars(after, PREVIEW_CHARS),
      addedContent: takeChars(content, ADDED_CONTENT_CHARS),
      updatedAt: updated.updatedAt,
    };
  }

  if (stripped === canvasToolNames.NOTE_SET) {
    const content = stringArg(args, 'content');
    if (content === null) throw new Error('缺少必需参数: content');
    const updated = commitNoteContentCas(conn, ctx, noteId, content, expected, '设置内容 CAS 失败');
    return {
      noteId,
      success: true,
      wordCount: charCount(content),
      backendExecuted: true,
      beforePreview: takeChars(beforeContent, PREVIEW_CHARS),
      afterPreview: takeChars(content, PREVIEW_CHARS),
      updatedAt: updated.updatedAt,
    };
  }

  if (stripped === canvasToolNames.NOTE_REPLACE) {
    const search = stringArg(args, 'search');
    if (search === null) throw new Error('缺少必需参数: search');
    if (search.length === 0) throw new Error('搜索模式不能为空');
    const replacement = stringArg(args, 'replace');
    if (replacement === null) throw new Error('缺少必需参数: replace');
    const isRegex = booleanFlagArg(args, 'isRegex', 'is_regex');
    const section = optionalSection(args);
    const replaceAll = parseReplaceAll(args) ?? true;
    let replaced;
    try {
      replaced = await replaceContent(
        beforeContent,
        search,
        replacement,
        isRegex,
        ports.nativeRegex?.(),
        { section, replaceAll },
      );
    } catch (error) {
      throw new Error(toolErrorText(error));
    }
    if (replaced.count === 0) throw new Error('未找到要替换的内容');
    const updated = commitNoteContentCas(conn, ctx, noteId, replaced.next, expected, '替换内容 CAS 失败');
    return {
      noteId,
      success: true,
      replaceCount: replaced.count,
      backendExecuted: true,
      newWordCount: charCount(replaced.next),
      searchPattern: search,
      replaceWith: replacement,
      ...(section !== null ? { section } : {}),
      beforePreview: takeChars(beforeContent, PREVIEW_CHARS),
      afterPreview: takeChars(replaced.next, PREVIEW_CHARS),
      updatedAt: updated.updatedAt,
    };
  }

  throw new Error(`未知的写入操作: ${stripped}`);
}
