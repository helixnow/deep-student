/** chat_v2/tools/dstu_executor.rs. Mutations delegate to the same DSTU command cores. */
import type { Context } from '@deepseek-ai/cordis';
import * as path from '../../../../platform/util/path.ts';
import type { ExecutionContext, ToolCall, ToolExecutor, ToolResultInfo } from '../../../chat/api.ts';
import { stripToolNamespace } from '../../../agent-skills/portable.ts';
import type { RuntimeRoot } from '../../../agent-workspace/api.ts';
import type { VfsReposService } from '../../../vfs-repos/api.ts';
import { normalizeRuntimeRelativePath } from './runtime-relative-path.ts';
import { fs } from '../local-runtime.ts';
import { rustTrim, utf8ByteLength } from '../../../../platform/util/portable.ts';
import { CommandError } from '../../../../kernel/api.ts';
import type { VfsFolder, DstuNode } from '../../api.ts';
import type { VfsUploadFileParams, VfsUploadFileResult } from '../upload-file.ts';
import { DstuFailure } from '../dstu-error.ts';
import { createFolderCommand, renameFolderCommand } from '../folders.ts';
import { moveCommand, renameCommand } from '../dstu-move.ts';
import { deleteCommand } from '../dstu-delete.ts';
import { restoreCommand, purgeCommand, listTrashCommand, type DstuTrashDeps } from '../dstu-trash.ts';
import { setFavoriteCommand } from '../dstu-favorite.ts';
import { createFolderNode, createdEvent, updatedEvent } from '../dstu-types.ts';
import { fileToDstuNode } from '../node-converters.ts';
import { emitDstuWatchEvent } from '../locations.ts';
import { extractResourceInfo } from '../path-utils.ts';
import { vfsRepositories } from '../../repository/services.ts';
import { parseSerdeJson } from '../../repository/json.ts';
import {
  enforceScopedDstuEntity,
  enforceScopedTargetFolder,
  extraMemoryRootsFromServices,
  filterTrashedNodesForScope,
  isHiddenResourceTitle,
  resolveTurnScopeWithConn,
  type ResolvedResourceTurnScope,
} from './resource-scope.ts';
import {
  directoryMimeTypeFromName,
  executeDirectoryImport,
  type BilibiliDirectoryImporterPort,
  type DirectoryImportDeps,
  type TextbookDirectoryImporterPort,
} from './directory-import.ts';
import type { MindmapXmlParser } from './mindmap-import-xml.ts';

export const DSTU_TOOL_NAMES = [
  'dstu_folder_create',
  'dstu_folder_rename',
  'dstu_rename',
  'dstu_move',
  'dstu_delete',
  'dstu_restore',
  'dstu_list_trash',
  'dstu_set_favorite',
  'dstu_purge',
  'dstu_upload_file',
  'dstu_import_directory',
] as const;

type Args = Record<string, unknown>;
const object = (value: unknown): Args => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Args) : {});
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function dstuToolError(code: string, msg: string, hint: string, retryable: boolean): string {
  return JSON.stringify({ code, message: msg, hint, retryable });
}
export function invalidArgs(msg: string, hint: string): string {
  return dstuToolError('INVALID_ARGS', msg, hint, false);
}
function fail(raw: string): never {
  throw new Error(raw);
}
function backendError(action: string, error: unknown): Error {
  let raw = message(error);
  if (error instanceof CommandError && typeof error.value === 'object' && error.value !== null) {
    const value = error.value as { type: DstuFailure['type']; message: string };
    if (typeof value.type === 'string' && typeof value.message === 'string') {
      raw = new DstuFailure(value.type, value.message).message;
    }
  }
  try {
    parseSerdeJson(raw);
    return new Error(raw);
  } catch {
    return new Error(
      dstuToolError(
        'DSTU_OPERATION_FAILED',
        `${action} failed: ${raw}`,
        'Refresh the target resource and verify that its path still exists before retrying.',
        false,
      ),
    );
  }
}
function unavailable(name: string): never {
  return fail(
    dstuToolError(
      'SERVICE_UNAVAILABLE',
      `required backend service is unavailable: ${name}`,
      'Restart the desktop app and retry after all backend services initialize.',
      true,
    ),
  );
}
export function requiredString(args: unknown, key: string): string {
  const value = object(args)[key];
  if (typeof value !== 'string' || rustTrim(value) === '') {
    return fail(invalidArgs(`${key} must be a non-empty string`, `Provide the required '${key}' argument.`));
  }
  return rustTrim(value);
}
function optionalString(args: unknown, key: string): string | null {
  const value = object(args)[key];
  if (value == null) return null;
  if (typeof value !== 'string') return fail(invalidArgs(`${key} must be a string`, `Correct the type of '${key}'.`));
  const trimmed = rustTrim(value);
  if (trimmed === '') return fail(invalidArgs(`${key} cannot be empty when provided`, `Omit '${key}' or provide a non-empty string.`));
  return trimmed;
}
function requiredBool(args: unknown, key: string): boolean {
  const value = object(args)[key];
  if (typeof value !== 'boolean') return fail(invalidArgs(`${key} must be a boolean`, `Provide '${key}' as true or false.`));
  return value;
}
function optionalBool(args: unknown, key: string): boolean | null {
  const value = object(args)[key];
  if (value == null) return null;
  if (typeof value !== 'boolean') return fail(invalidArgs(`${key} must be a boolean`, `Provide '${key}' as true or false.`));
  return value;
}
function optionalInt(args: unknown, key: string, min: number, max: number): number | null {
  const values = object(args);
  if (!Object.hasOwn(values, key) || values[key] == null) return null;
  const value = values[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return fail(invalidArgs(`${key} must be an integer between ${min} and ${max}`, `Provide '${key}' within ${min}..${max}.`));
  }
  return value;
}
export function rejectUnknownArgs(args: unknown, allowed: readonly string[]): void {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return fail(invalidArgs('tool arguments must be a JSON object', 'Send named arguments matching the tool schema.'));
  }
  const unknown = Object.keys(args).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    fail(invalidArgs(`unknown argument: ${unknown}`, 'Use only the fields declared by the DSTU tool schema.'));
  }
}
export function parseTrashPagination(args: unknown): [number, number] {
  rejectUnknownArgs(args, ['limit', 'offset']);
  const values = object(args);
  const limit = Object.hasOwn(values, 'limit') ? values.limit : 20;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0) {
    return fail(invalidArgs('limit must be an integer', 'Use a value from 1 to 20.'));
  }
  if (limit < 1 || limit > 20) {
    return fail(invalidArgs('limit must be between 1 and 20', 'Reduce the page size and use offset to continue reading.'));
  }
  const offset = Object.hasOwn(values, 'offset') ? values.offset : 0;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
    return fail(invalidArgs('offset must be a non-negative integer', 'Use offset >= 0.'));
  }
  if (offset > 4294967295) {
    return fail(invalidArgs('offset exceeds the supported range', 'Use a smaller pagination offset.'));
  }
  return [limit, offset];
}
export function requiredUploadLocator(args: unknown): [string, string] {
  const root = optionalString(args, 'root_id');
  const relative = optionalString(args, 'relative_path');
  if (root !== null && relative !== null) return [root, relative];
  return root === null && relative === null
    ? fail(invalidArgs('an upload source is required', 'Provide root_id and relative_path from an authorized runtime source.'))
    : fail(invalidArgs('upload source is incomplete', 'Provide both root_id and relative_path.'));
}

const asciiLower = (s: string) => s.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
export function mimeTypeFromName(name: string): string {
  return directoryMimeTypeFromName(name);
}

export type DstuRuntimeRootContext = Partial<
  Pick<ExecutionContext, 'session_id' | 'skill_package_roots' | 'tauri_window' | 'study_context'>
> & {
  isCancelled?: () => boolean;
};

/** L05 runtime authorization; no local root whitelist is substituted. */
export interface DstuUploadRoots {
  rootById(rootId: string, context: DstuRuntimeRootContext): RuntimeRoot;
  revalidate(root: RuntimeRoot): string;
}
/** L11 policy + L13b vfs_upload_file business entry, including all indexing/OCR side effects. */
export interface DstuUploadPort {
  isSupportedUploadType(name: string, mimeType: string): boolean;
  maxUploadSizeBytes(mimeType: string, name?: string): number;
  stageFromPath?(sourcePath: string, name: string, maxBytes: number): Promise<{ uploadId: string; size: number }>;
  upload(params: VfsUploadFileParams, context?: DstuRuntimeRootContext): Promise<VfsUploadFileResult>;
}
export type DstuToolContext = Pick<
  ExecutionContext,
  'message_id' | 'block_id' | 'variant_id' | 'skill_state_version' | 'round_id' | 'emitter' | 'emitToolCallStart' | 'saveToolBlock' | 'isCancelled'
> &
  Partial<
    Pick<
      ExecutionContext,
      'services' | 'chat_v2_db' | 'session_id' | 'skill_package_roots' | 'tauri_window' | 'study_context' | 'study_context_resolution' | 'canvas_note_id'
    >
  >;

export interface DstuToolDeps extends DstuTrashDeps {
  services?: Context;
  extraMemoryRoots?: () => readonly (string | null | undefined)[];
  roots?: DstuUploadRoots;
  upload?: DstuUploadPort;
  repos?: VfsReposService;
  mindmapXml?: () => MindmapXmlParser | undefined;
  textbookImporter?: () => TextbookDirectoryImporterPort | undefined;
  apkgImporter?: DirectoryImportDeps['apkgImporter'];
  bilibiliImporter?: () => BilibiliDirectoryImporterPort | undefined;
  isPlainTextCodeExtension?: (ext: string) => boolean;
}

async function operation<T>(action: string, fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw backendError(action, error);
  }
}

export class DstuToolExecutor implements ToolExecutor {
  private readonly deps: DstuToolDeps;
  constructor(deps: DstuToolDeps) {
    this.deps = deps;
  }
  name(): string {
    return 'DstuToolExecutor';
  }
  canHandle(name: string): boolean {
    return (DSTU_TOOL_NAMES as readonly string[]).includes(stripToolNamespace(name));
  }
  hasDynamicSensitivity(name: string): boolean {
    return stripToolNamespace(name) === 'dstu_import_directory';
  }
  sensitivityLevel(name: string): 'low' | 'medium' | 'high' {
    const short = stripToolNamespace(name);
    return short === 'dstu_purge' ? 'high' : ['dstu_list_trash', 'dstu_set_favorite'].includes(short) ? 'low' : 'medium';
  }
  sensitivityLevelForCall(name: string, args: unknown): 'low' | 'medium' | 'high' {
    const short = stripToolNamespace(name);
    if (short === 'dstu_import_directory' && object(args).mode === 'inspect') {
      return 'low';
    }
    return this.sensitivityLevel(name);
  }
  concurrencyClass(name: string): 'read_only' | 'serial' {
    return stripToolNamespace(name) === 'dstu_list_trash' ? 'read_only' : 'serial';
  }
  private async folderNode(folder: VfsFolder): Promise<DstuNode> {
    const parentId = folder.parentId;
    const parentPath = parentId == null ? '' : await operation('build folder path', () =>
      vfsRepositories().folders.buildFolderPath(this.deps.database.getConnSafe(), parentId),
    );
    return {
      ...createFolderNode(folder.id, `${parentPath.replace(/\/+$/, '')}/${folder.id}`, folder.title),
      createdAt: folder.createdAt,
      updatedAt: folder.updatedAt,
      metadata: {
        parentId: folder.parentId ?? null,
        icon: folder.icon ?? null,
        color: folder.color ?? null,
        isExpanded: folder.isExpanded,
        isFavorite: folder.isFavorite,
        sortOrder: folder.sortOrder,
      },
    };
  }
  private resolveScope(ctx: DstuToolContext): ResolvedResourceTurnScope {
    return resolveTurnScopeWithConn(
      this.deps.database.getConnSafe(),
      { ...ctx, services: ctx.services ?? this.deps.services },
      this.deps.extraMemoryRoots?.() ?? [],
    );
  }
  private async dispatch(name: string, args: unknown, ctx: DstuToolContext): Promise<unknown> {
    const deps = this.deps;
    const scope = await operation('resolve study space scope', () => this.resolveScope(ctx));
    switch (name) {
      case 'dstu_folder_create': {
        rejectUnknownArgs(args, ['title', 'parent_id', 'icon', 'color']);
        const title = requiredString(args, 'title');
        if (isHiddenResourceTitle(title)) {
          return fail(invalidArgs('folder title is reserved for system data', 'Choose a normal user-visible folder title.'));
        }
        const parent = optionalString(args, 'parent_id');
        const effectiveParent = await operation('validate parent folder scope', () =>
          enforceScopedTargetFolder(parent, scope),
        );
        const icon = optionalString(args, 'icon');
        const color = optionalString(args, 'color');
        const folder = await operation('create folder', () => createFolderCommand(deps, title, effectiveParent, icon, color));
        const node = await this.folderNode(folder);
        emitDstuWatchEvent(deps, createdEvent(node.path, node));
        return { success: true, action: 'folder_create', folder, node, path: node.path, entity_ids: [node.id] };
      }
      case 'dstu_folder_rename': {
        rejectUnknownArgs(args, ['folder_id', 'title']);
        const id = requiredString(args, 'folder_id');
        const title = requiredString(args, 'title');
        if (isHiddenResourceTitle(title)) {
          return fail(invalidArgs('folder title is reserved for system data', 'Choose a normal user-visible folder title.'));
        }
        await operation('validate folder scope', () =>
          enforceScopedDstuEntity(deps.database.getConnSafe(), 'folders', id, scope),
        );
        await operation('rename folder', () => renameFolderCommand(deps, id, title));
        const folder = await operation('read renamed folder', () =>
          vfsRepositories().folders.getFolder(deps.database.getConnSafe(), id),
        );
        if (folder === null) {
          fail(
            dstuToolError(
              'DSTU_INCONSISTENT_RESULT',
              'folder was renamed but could not be loaded',
              'Refresh the folder tree before retrying any mutation.',
              true,
            ),
          );
        }
        const node = await this.folderNode(folder);
        emitDstuWatchEvent(deps, updatedEvent(node.path, node));
        return { success: true, action: 'folder_rename', folder, node, path: node.path, entity_ids: [node.id] };
      }
      case 'dstu_rename': {
        rejectUnknownArgs(args, ['path', 'new_name']);
        const source = requiredString(args, 'path');
        const newName = requiredString(args, 'new_name');
        if (isHiddenResourceTitle(newName)) {
          return fail(invalidArgs('new_name is reserved for system data', 'Choose a normal user-visible title.'));
        }
        await operation('validate resource scope', () => {
          const parsed = extractResourceInfo(source);
          enforceScopedDstuEntity(deps.database.getConnSafe(), parsed.resourceType, parsed.id, scope);
        });
        const node = await operation('rename resource', () => renameCommand(deps, source, newName));
        return { success: true, action: 'rename', previous_path: source, path: node.path, node, entity_ids: [node.id] };
      }
      case 'dstu_move': {
        rejectUnknownArgs(args, ['src', 'dst']);
        const src = requiredString(args, 'src');
        const dst = requiredString(args, 'dst');
        await operation('validate move scope', () => {
          const conn = deps.database.getConnSafe();
          const parsedSrc = extractResourceInfo(src);
          enforceScopedDstuEntity(conn, parsedSrc.resourceType, parsedSrc.id, scope);
          if (parsedSrc.resourceType === 'folders' && scope.rootFolderId !== null && parsedSrc.id === scope.rootFolderId) {
            throw new Error(`Cannot move Study Space root folder '${scope.rootFolderId}'.`);
          }
          const trimmedDst = rustTrim(dst);
          if (trimmedDst === '' || trimmedDst === '/') {
            if (scope.allowedFolderIds !== null) {
              throw new Error('Cannot move resource out of the current isolated Study Space to global root.');
            }
          } else {
            const parsedDst = extractResourceInfo(dst);
            if (parsedDst.resourceType !== 'folders') {
              throw new Error('Destination must be a folder');
            }
            enforceScopedTargetFolder(parsedDst.id, scope);
          }
        });
        const node = await operation('move resource', () => moveCommand(deps, src, dst));
        return { success: true, action: 'move', source_path: src, destination_path: dst, path: node.path, node, entity_ids: [node.id] };
      }
      case 'dstu_delete':
      case 'dstu_purge': {
        rejectUnknownArgs(args, ['path']);
        const source = requiredString(args, 'path');
        const action = name === 'dstu_delete' ? 'delete' : 'purge';
        await operation('validate delete scope', () => {
          const parsed = extractResourceInfo(source);
          enforceScopedDstuEntity(deps.database.getConnSafe(), parsed.resourceType, parsed.id, scope);
          if (parsed.resourceType === 'folders' && scope.allowedFolderIds !== null && scope.rootFolderId !== null && parsed.id === scope.rootFolderId) {
            throw new Error(`Cannot ${action} active Study Space root folder '${scope.rootFolderId}'.`);
          }
        });
        await operation(`${action} resource`, () => (name === 'dstu_delete' ? deleteCommand(deps, source) : purgeCommand(deps, source)));
        return { success: true, action, path: source };
      }
      case 'dstu_restore': {
        rejectUnknownArgs(args, ['path']);
        const source = requiredString(args, 'path');
        await operation('validate restore scope', () => {
          const parsed = extractResourceInfo(source);
          enforceScopedDstuEntity(deps.database.getConnSafe(), parsed.resourceType, parsed.id, scope);
        });
        const node = await operation('restore resource', () => restoreCommand(deps, source));
        return { success: true, action: 'restore', path: node.path, trash_path: source, node, entity_ids: [node.id] };
      }
      case 'dstu_list_trash': {
        const [limit, offset] = parseTrashPagination(args);
        const needScopeFilter = scope.excludedFolderIds.size > 0 || scope.allowedFolderIds !== null;
        if (!needScopeFilter) {
          const items = await operation('list trash', () => listTrashCommand(deps, limit + 1, offset, null));
          const has_more = items.length > limit;
          if (has_more) items.length = limit;
          return {
            success: true,
            action: 'list_trash',
            items,
            count: items.length,
            limit,
            offset,
            has_more,
            next_offset: has_more ? Math.min(4294967295, offset + items.length) : null,
          };
        }
        const filtered = await operation('list scoped trash', () => {
          const conn = deps.database.getConnSafe();
          const collected: DstuNode[] = [];
          const targetCount = offset + limit + 1;
          const batchSize = 100;
          let rawOffset = 0;
          for (let page = 0; page < 50 && collected.length < targetCount; page += 1) {
            const batch = listTrashCommand(deps, batchSize, rawOffset, null);
            if (batch.length === 0) break;
            collected.push(...filterTrashedNodesForScope(conn, batch, scope));
            if (batch.length < batchSize) break;
            rawOffset += batch.length;
          }
          return collected;
        });
        const sliced = filtered.slice(offset, offset + limit + 1);
        const has_more = sliced.length > limit;
        if (has_more) sliced.length = limit;
        return {
          success: true,
          action: 'list_trash',
          items: sliced,
          count: sliced.length,
          limit,
          offset,
          has_more,
          next_offset: has_more ? Math.min(4294967295, offset + sliced.length) : null,
        };
      }
      case 'dstu_set_favorite': {
        rejectUnknownArgs(args, ['path', 'favorite']);
        const source = requiredString(args, 'path');
        const favorite = requiredBool(args, 'favorite');
        await operation('validate favorite scope', () => {
          const parsed = extractResourceInfo(source);
          enforceScopedDstuEntity(deps.database.getConnSafe(), parsed.resourceType, parsed.id, scope);
        });
        await operation('set favorite', () => setFavoriteCommand(deps, { path: source, favorite }));
        return { success: true, action: 'set_favorite', path: source, favorite };
      }
      case 'dstu_upload_file':
        return this.uploadFile(args, ctx, scope);
      case 'dstu_import_directory':
        return this.importDirectory(args, ctx, scope);
      default:
        return fail(
          dstuToolError('UNKNOWN_TOOL', `unsupported DSTU tool: ${name}`, 'Use one of the registered builtin-dstu_* tools.', false),
        );
    }
  }
  private async uploadFile(args: unknown, ctx: DstuToolContext, scope: ResolvedResourceTurnScope): Promise<unknown> {
    rejectUnknownArgs(args, ['root_id', 'relative_path', 'folder_id', 'name', 'mime_type']);
    const [rootId, relativePath] = requiredUploadLocator(args);
    const roots = this.deps.roots ?? unavailable('runtime roots');
    let relative: string;
    try {
      relative = normalizeRuntimeRelativePath(relativePath);
    } catch (error) {
      return fail(dstuToolError('INVALID_UPLOAD_PATH', message(error), "Use a relative path below the selected runtime root without '..'.", false));
    }
    if (relative === '') return fail(invalidArgs('relative_path must identify a file', 'Provide the file path relative to root_id.'));
    const root = await operation('resolve runtime root', () => roots.rootById(rootId, ctx));
    const base = await operation('revalidate runtime root', () => roots.revalidate(root));
    let current = base;
    for (const part of relative.split(path.sep).filter((p) => p !== '' && p !== '.')) {
      current = path.join(current, part);
      const stat = await operation('inspect upload source', () => fs.lstatSync(current));
      if (stat.isSymbolicLink()) {
        return fail(
          dstuToolError('UNSAFE_UPLOAD_PATH', 'upload source must not traverse symbolic links', 'Use the canonical file inside an authorized runtime root.', false),
        );
      }
    }
    const source = await operation('resolve upload source', () => fs.realpathSync(path.join(base, relative)));
    const containment = path.relative(base, source);
    if (containment === '..' || containment.startsWith(`..${path.sep}`) || path.isAbsolute(containment)) {
      return fail(dstuToolError('UNSAFE_UPLOAD_PATH', 'upload source escapes the selected runtime root', 'Use a file contained by root_id.', false));
    }
    const sourceName = path.basename(source);
    if (rustTrim(sourceName) === '') {
      return fail(invalidArgs('upload source has no valid UTF-8 file name', 'Provide an explicit name or select a normally named file.'));
    }
    const name = optionalString(args, 'name') ?? sourceName;
    if (isHiddenResourceTitle(name)) {
      return fail(invalidArgs('name is reserved for system data', 'Choose a normal user-visible file name.'));
    }
    const components = name.split(path.sep).filter((p, index) => p !== '' && (p !== '.' || index === 0));
    const componentCount = components.length + (path.isAbsolute(name) ? 1 : 0);
    if (utf8ByteLength(name) > 255 || /\p{Cc}/u.test(name) || componentCount !== 1) {
      return fail(invalidArgs('name must be a plain file name of at most 255 bytes', 'Remove path separators and control characters from name.'));
    }
    const mimeType = asciiLower(optionalString(args, 'mime_type') ?? directoryMimeTypeFromName(name, this.deps.isPlainTextCodeExtension));
    const upload = this.deps.upload ?? unavailable('VFS upload service');
    if (!upload.isSupportedUploadType(name, mimeType)) {
      return fail(
        dstuToolError(
          'UNSUPPORTED_FILE_TYPE',
          `unsupported file type: ${name} (${mimeType})`,
          'Use a supported image, PDF, Office, text, ebook, audio, or video file.',
          false,
        ),
      );
    }
    const folderId = await operation('validate target folder scope', () =>
      enforceScopedTargetFolder(optionalString(args, 'folder_id'), scope),
    );
    const stat = await operation('stat upload source', () => fs.statBig(source));
    if (!stat.isFile()) {
      return fail(dstuToolError('INVALID_UPLOAD_SOURCE', 'upload source is not a regular file', 'Choose a supported file rather than a directory or device.', false));
    }
    const max = upload.maxUploadSizeBytes(mimeType, name);
    if (stat.size > BigInt(max)) {
      return fail(dstuToolError('UPLOAD_TOO_LARGE', `file is ${stat.size} bytes; maximum for this type is ${max} bytes`, 'Choose a smaller file.', false));
    }
    if (ctx.isCancelled()) {
      return fail(dstuToolError('CANCELLED', 'upload cancelled before VFS mutation', 'No VFS file was created; retry only if still needed.', true));
    }

    let stagedUploadId: string | null = null;
    if (typeof upload.stageFromPath === 'function') {
      const staged = await operation('stage upload source', () => upload.stageFromPath!(source, name, max));
      stagedUploadId = staged.uploadId;
    }

    const result = await operation('upload file', () =>
      upload.upload(
        {
          name,
          mimeType,
          ...(stagedUploadId !== null ? { stagedUploadId } : { localSourcePath: source }),
          fileType: null,
          folderId,
          spaceId: ctx.study_context?.spaceId ?? null,
        },
        ctx,
      ),
    );
    const node = fileToDstuNode(result.file);
    emitDstuWatchEvent(this.deps, result.isNew ? createdEvent(node.path, node) : updatedEvent(node.path, node));
    return {
      success: true,
      action: 'upload_file',
      node,
      source_id: result.sourceId,
      resource_id: result.file.resourceId ?? null,
      path: node.path,
      name: result.file.fileName,
      mime_type: result.file.mimeType ?? null,
      size: result.file.size,
      folder_id: folderId,
      placement: result.placement ?? 'canonical',
      ...(result.mountId ? { mount_id: result.mountId } : {}),
      is_new: result.isNew,
      resource_hash: result.resourceHash,
      ocr_status: result.ocrStatus,
      index_status: result.indexStatus,
      entity_ids: [node.id],
    };
  }
  private async importDirectory(args: unknown, ctx: DstuToolContext, scope: ResolvedResourceTurnScope): Promise<unknown> {
    rejectUnknownArgs(args, [
      'root_id',
      'relative_path',
      'folder_id',
      'mode',
      'create_subfolder',
      'subfolder_title',
      'limit',
      'offset',
    ]);
    const rootId = requiredString(args, 'root_id');
    const relativePath = optionalString(args, 'relative_path') ?? '.';
    const rawMode = optionalString(args, 'mode') ?? 'inspect';
    if (rawMode !== 'inspect' && rawMode !== 'import') {
      return fail(invalidArgs("mode must be 'inspect' or 'import'", "Pass mode: 'inspect' to preview or 'import' to ingest."));
    }
    const folderTitle = optionalString(args, 'subfolder_title');
    if (folderTitle !== null && isHiddenResourceTitle(folderTitle)) {
      return fail(invalidArgs('subfolder_title is reserved for system data', 'Choose a normal user-visible folder title.'));
    }
    const rawRequestedFolder = optionalString(args, 'folder_id');
    const folderId = rawMode === 'import' || rawRequestedFolder !== null
      ? await operation('validate target folder scope', () => enforceScopedTargetFolder(rawRequestedFolder, scope))
      : scope.rootFolderId;
    const createSubfolder = optionalBool(args, 'create_subfolder');
    const limit = optionalInt(args, 'limit', 1, 500);
    const offset = optionalInt(args, 'offset', 0, 0xffff_ffff);
    const roots = this.deps.roots ?? unavailable('runtime roots');
    const upload = this.deps.upload ?? unavailable('VFS upload service');
    const repos = this.deps.repos ?? vfsRepositories();

    const result = await operation('import directory', () =>
      executeDirectoryImport(
        {
          database: this.deps.database,
          repos,
          log: this.deps.log,
          emit: this.deps.emit,
          roots,
          upload,
          mindmapXml: this.deps.mindmapXml,
          textbookImporter: this.deps.textbookImporter,
          bilibiliImporter: this.deps.bilibiliImporter,
          apkgImporter: this.deps.apkgImporter,
          isPlainTextCodeExtension: this.deps.isPlainTextCodeExtension,
        },
        {
          mode: rawMode,
          rootId,
          relativePath,
          folderTitle,
          targetFolderId: folderId,
          createSubfolder,
          spaceId: ctx.study_context?.spaceId ?? null,
          sessionId: ctx.session_id ?? null,
          limit,
          offset,
          toolContext: ctx,
        },
      ),
    );

    return {
      success: result.success,
      action: 'import_directory',
      mode: result.mode,
      root_label: result.rootLabel,
      root_folder_id: result.rootFolderId,
      root_folder_title: result.rootFolderTitle,
      root_folder_path: result.rootFolderPath,
      total_entries: result.totalEntries,
      summary: result.summary,
      limit: result.limit,
      offset: result.offset,
      has_more: result.hasMore,
      next_offset: result.nextOffset,
      entries: result.entries,
      entity_ids: result.entityIds,
    };
  }
  async execute(call: ToolCall, ctx: DstuToolContext): Promise<ToolResultInfo> {
    const start = performance.now();
    ctx.emitToolCallStart(call.name, call.arguments, call.id);
    let result: ToolResultInfo;
    try {
      if (!this.canHandle(call.name)) {
        fail(dstuToolError('UNKNOWN_TOOL', `unsupported DSTU tool: ${call.name}`, 'Use one of the registered builtin-dstu_* tools.', false));
      }
      const output = await this.dispatch(stripToolNamespace(call.name), call.arguments, ctx);
      const durationMs = Math.floor(performance.now() - start);
      ctx.emitter.emitEndWithMeta('tool_call', ctx.block_id, { result: output, durationMs }, ctx.variant_id, ctx.skill_state_version, ctx.round_id);
      result = { toolCallId: call.id, blockId: ctx.block_id, toolName: call.name, input: call.arguments, output, success: true, durationMs };
    } catch (error) {
      const detail = message(error);
      const durationMs = Math.floor(performance.now() - start);
      ctx.emitter.emitErrorWithMeta('tool_call', ctx.block_id, detail, ctx.variant_id, ctx.skill_state_version, ctx.round_id);
      result = { toolCallId: call.id, blockId: ctx.block_id, toolName: call.name, input: call.arguments, output: null, success: false, error: detail, durationMs };
    }
    try {
      ctx.saveToolBlock(result);
    } catch (error) {
      this.deps.log.warn('[DstuToolExecutor] failed to save tool block: %s', message(error));
    }
    return result;
  }
}
