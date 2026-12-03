/** Textbook commands (`src/cmd/textbooks.rs`) and `builtin-textbooks_add` Agent tool executor. */
import * as path from '../../../platform/util/path.ts';
import type { Context } from '@deepseek-ai/cordis';
import { CommandError } from '../../../kernel/api.ts';
import { AppError } from '../../../platform/errors/api.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import type { Commands } from '../../../../contracts/ipc/generated/L18-media-docs.ts';
import {
  normalizeRuntimeRelativePath,
  resolveStagedFileInTempRoot,
  type RuntimeRootsService,
} from '../../agent-workspace/api.ts';
import { stripToolNamespace, type AgentToolsService } from '../../agent-skills/api.ts';
import type { ExecutionContext, ToolCall, ToolExecutor, ToolResultInfo } from '../../chat/api.ts';
import type { VfsDatabase } from '../../vfs/api.ts';
import type { JsonValue, VfsTextbook } from '../../vfs-repos/api.ts';
import type { DocsService, MediaService, TextbookImportItemReceipt } from '../api.ts';
import type { MediaPluginDeps } from './plugin-deps.ts';
import {
  MAX_TEXTBOOK_IMPORT_BYTES,
  TextbookFileError,
  extensionOf,
  hashFileSha256,
  readAllBytesBounded,
  toTextbook,
} from './textbooks.ts';
import { textbooksAdd, textbooksAddWithReceipts, type TextbooksAddDeps } from './textbooks-add.ts';

export interface TextbookCommandDeps {
  docs: DocsService;
  plugin: MediaPluginDeps;
}

const ALLOWED_TOOL_ARGS = ['root_id', 'relative_paths', 'staged_upload_ids', 'folder_id', 'space_id'] as const;

function toolErrorJson(code: string, message: string, hint: string, retryable: boolean): string {
  return JSON.stringify({ code, message, hint, retryable });
}

function parseToolObject(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(toolErrorJson('INVALID_ARGUMENT', 'tool arguments must be a JSON object', 'Pass named fields defined by builtin-textbooks_add.', false));
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!(ALLOWED_TOOL_ARGS as readonly string[]).includes(key)) {
      throw new Error(toolErrorJson('INVALID_ARGUMENT', `unknown argument: ${key}`, 'Use only root_id, relative_paths, staged_upload_ids, folder_id, or space_id.', false));
    }
  }
  return obj;
}

function optionalTrimmedString(obj: Record<string, unknown>, key: string): string | null {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) return null;
  if (typeof obj[key] !== 'string') {
    throw new Error(toolErrorJson('INVALID_ARGUMENT', `${key} must be a string`, `Provide '${key}' as a non-empty string.`, false));
  }
  const trimmed = rustTrim(obj[key] as string);
  if (trimmed === '') {
    throw new Error(toolErrorJson('INVALID_ARGUMENT', `${key} cannot be empty`, `Omit '${key}' or provide a non-empty string.`, false));
  }
  return trimmed;
}

function optionalStringList(obj: Record<string, unknown>, key: string): string[] | null {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) return null;
  const raw = obj[key];
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== 'string' || rustTrim(entry) === '')) {
    throw new Error(toolErrorJson('INVALID_ARGUMENT', `${key} must be an array of non-empty strings`, `Provide '${key}' as string[].`, false));
  }
  if (raw.length > 100) {
    throw new Error(toolErrorJson('INVALID_ARGUMENT', `${key} exceeds maximum batch size (100)`, 'Import at most 100 files per call.', false));
  }
  return raw.map((entry) => rustTrim(entry as string));
}

class TextbooksAddToolExecutor implements ToolExecutor {
  private readonly ctx: Context;
  private readonly buildAddDeps: () => TextbooksAddDeps;
  private readonly log: ReturnType<Context['logger']>;

  constructor(ctx: Context, buildAddDeps: () => TextbooksAddDeps, log: ReturnType<Context['logger']>) {
    this.ctx = ctx;
    this.buildAddDeps = buildAddDeps;
    this.log = log;
  }

  name(): string {
    return 'TextbooksAddToolExecutor';
  }

  canHandle(toolName: string): boolean {
    return stripToolNamespace(toolName) === 'textbooks_add';
  }

  sensitivityLevel(): 'medium' {
    return 'medium';
  }

  concurrencyClass(): 'serial' {
    return 'serial';
  }

  async execute(call: ToolCall, execCtx: ExecutionContext): Promise<ToolResultInfo> {
    const start = performance.now();
    execCtx.emitToolCallStart(call.name, call.arguments, call.id);
    let result: ToolResultInfo;
    try {
      const output = await this.runAdd(call.arguments, execCtx);
      const durationMs = Math.floor(performance.now() - start);
      execCtx.emitter.emitEndWithMeta(
        'tool_call',
        execCtx.block_id,
        { result: output, durationMs },
        execCtx.variant_id,
        execCtx.skill_state_version,
        execCtx.round_id,
      );
      result = {
        toolCallId: call.id,
        blockId: execCtx.block_id,
        toolName: call.name,
        input: call.arguments,
        output,
        success: true,
        durationMs,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const durationMs = Math.floor(performance.now() - start);
      execCtx.emitter.emitErrorWithMeta(
        'tool_call',
        execCtx.block_id,
        detail,
        execCtx.variant_id,
        execCtx.skill_state_version,
        execCtx.round_id,
      );
      result = {
        toolCallId: call.id,
        blockId: execCtx.block_id,
        toolName: call.name,
        input: call.arguments,
        output: null,
        success: false,
        error: detail,
        durationMs,
      };
    }
    try {
      execCtx.saveToolBlock(result);
    } catch (error) {
      this.log.warn('[TextbooksAddToolExecutor] failed to save tool block: %s', error instanceof Error ? error.message : String(error));
    }
    return result;
  }

  private async runAdd(rawArgs: unknown, execCtx: ExecutionContext): Promise<Record<string, unknown>> {
    const args = parseToolObject(rawArgs);
    const rootId = optionalTrimmedString(args, 'root_id');
    const relativePaths = optionalStringList(args, 'relative_paths') ?? [];
    const stagedUploadIds = optionalStringList(args, 'staged_upload_ids') ?? [];
    const folderId = optionalTrimmedString(args, 'folder_id') ?? execCtx.study_context?.rootFolderId ?? null;
    const spaceId = optionalTrimmedString(args, 'space_id') ?? execCtx.study_context?.spaceId ?? null;

    if (relativePaths.length > 0 && rootId === null) {
      throw new Error(toolErrorJson('INVALID_ARGUMENT', 'root_id is required when relative_paths is provided', 'Authorize a runtime root first and pass both root_id and relative_paths.', false));
    }
    if (relativePaths.length === 0 && stagedUploadIds.length === 0) {
      throw new Error(toolErrorJson('INVALID_ARGUMENT', 'provide relative_paths (with root_id) or staged_upload_ids', 'Pass at least one authorized relative path or staged upload ID.', false));
    }
    if (execCtx.isCancelled()) {
      throw new Error(toolErrorJson('CANCELLED', 'textbooks_add cancelled before execution', 'Retry only if still needed.', true));
    }

    const preFailedReceipts: TextbookImportItemReceipt[] = [];
    const resolvedSources: string[] = [];
    const displaySourceByRaw = new Map<string, string>();

    if (relativePaths.length > 0) {
      const runtimeRoots = this.ctx.get('runtimeRoots') as RuntimeRootsService | undefined;
      if (runtimeRoots === undefined) {
        throw new Error(toolErrorJson('SERVICE_UNAVAILABLE', 'runtimeRoots service is unavailable', 'Restart the desktop host and retry.', true));
      }
      const root = runtimeRoots.rootById(rootId!, execCtx);
      const base = runtimeRoots.revalidate(root);

      for (const rawRel of relativePaths) {
        let normalized: string;
        try {
          normalized = normalizeRuntimeRelativePath(rawRel);
          if (normalized === '') throw new Error('relative_path must identify a file');
        } catch (error) {
          preFailedReceipts.push({
            source: rawRel,
            fileName: path.basename(rawRel) || rawRel,
            status: 'failed',
            encrypted: false,
            error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }

        try {
          const resolved = resolveStagedFileInTempRoot(base, normalized).path;
          resolvedSources.push(resolved);
          displaySourceByRaw.set(resolved, rawRel);
        } catch (error) {
          preFailedReceipts.push({
            source: rawRel,
            fileName: path.basename(normalized) || rawRel,
            status: 'failed',
            encrypted: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    for (const rawStagedId of stagedUploadIds) {
      const cleanId = rawStagedId.startsWith('dstu-staged:')
        ? rustTrim(rawStagedId.slice('dstu-staged:'.length))
        : rawStagedId;
      const spec = `dstu-staged:${cleanId}`;
      resolvedSources.push(spec);
      displaySourceByRaw.set(spec, rawStagedId);
    }

    let importedTextbooks: Commands['textbooks_add']['result'] = [];
    let backendReceipts: TextbookImportItemReceipt[] = [];
    if (resolvedSources.length > 0) {
      const outcome = await textbooksAddWithReceipts(this.buildAddDeps(), {
        sources: resolvedSources,
        folderId,
        spaceId,
      });
      importedTextbooks = outcome.textbooks;
      backendReceipts = outcome.receipts.map((receipt) => ({
        ...receipt,
        source: displaySourceByRaw.get(receipt.source) ?? receipt.source,
      }));
    }

    const items = [...preFailedReceipts, ...backendReceipts];
    const importedCount = items.filter((item) => item.status === 'imported').length;
    const reusedCount = items.filter((item) => item.status === 'reused').length;
    const failedCount = items.filter((item) => item.status === 'failed').length;

    return {
      success: failedCount === 0 && importedCount + reusedCount > 0,
      action: 'textbooks_add',
      folder_id: folderId,
      space_id: spaceId,
      imported_count: importedCount,
      reused_count: reusedCount,
      failed_count: failedCount,
      textbook_ids: importedTextbooks.map((tb) => tb.id),
      items,
    };
  }
}

export function registerTextbookCommands(ctx: Context, { docs, plugin }: TextbookCommandDeps): void {
  const { vfsDatabase, vfsRepo } = plugin;
  ctx.commands.register<Commands['textbooks_update_bookmarks']['args'], boolean>(
    'textbooks_update_bookmarks',
    ({ id, bookmarks }) => {
      try {
        vfsRepo().textbooks.updateBookmarks(vfsDatabase().getConnSafe(), id, bookmarks as JsonValue[]);
        return true;
      } catch (error) {
        throw new CommandError(
          AppError.database(`VFS 更新书签失败: ${error instanceof Error ? error.message : String(error)}`),
        );
      }
    },
  );
  const textbooksLog = ctx.logger('media.textbooks');
  // `emit_textbook_watch_event`（textbooks.rs:63-82）：Tauri 2 `Window::emit` 是全局广播（target Any）。
  const emitTextbookWatchEvent = (textbookId: string, eventType: string): void => {
    const dstuPath = `/${textbookId}`;
    const watchEvent = { type: eventType, path: dstuPath };
    try {
      ctx.backendEvents.emit(`dstu:change:${dstuPath}`, watchEvent);
    } catch (error) {
      textbooksLog.warn(
        `[Textbooks] Failed to emit dstu:change:${eventType} for ${textbookId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    try {
      ctx.backendEvents.emit('dstu:change', watchEvent);
    } catch (error) {
      textbooksLog.warn(
        `[Textbooks] Failed to emit global dstu:change:${eventType} for ${textbookId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };
  const relinkFailure = (error: unknown): never => {
    if (error instanceof CommandError) throw error;
    if (error instanceof TextbookFileError) throw new CommandError(error.appError);
    throw error;
  };
  ctx.commands.register<Commands['textbooks_relink']['args'], Commands['textbooks_relink']['result']>(
    'textbooks_relink',
    async ({ id, newPath }) => {
      const database = ctx.get('vfsDatabase') as VfsDatabase | undefined;
      if (database === undefined) {
        throw new CommandError(AppError.configuration('VFS database not configured'));
      }
      const textbooks = vfsRepo().textbooks;
      const loadTextbook = (): VfsTextbook => {
        let textbook: VfsTextbook | null;
        try {
          textbook = textbooks.getTextbook(database.getConnSafe(), id);
        } catch (error) {
          throw new CommandError(
            AppError.database(`VFS 查询教材失败: ${error instanceof Error ? error.message : String(error)}`),
          );
        }
        if (textbook === null) {
          throw new CommandError(AppError.not_found(`教材不存在: ${id}`));
        }
        return textbook;
      };
      const textbook = loadTextbook();
      let newSha256: string;
      try {
        newSha256 = await hashFileSha256(newPath);
      } catch (error) {
        return relinkFailure(error);
      }
      if (newSha256 !== textbook.sha256) {
        throw new CommandError(AppError.validation('所选文件与原文件内容不一致，请选择同一个文件'));
      }
      const extension = extensionOf(textbook.fileName);
      let conn;
      try {
        conn = database.getConnSafe();
      } catch (error) {
        throw new CommandError(
          AppError.database(`获取 VFS 连接失败: ${error instanceof Error ? error.message : String(error)}`),
        );
      }
      try {
        textbooks.setOriginalPathWithConn(conn, id, newPath);
      } catch (error) {
        throw new CommandError(
          AppError.database(`更新 original_path 失败: ${error instanceof Error ? error.message : String(error)}`),
        );
      }
      let bytes: Uint8Array;
      try {
        bytes = await readAllBytesBounded(newPath, MAX_TEXTBOOK_IMPORT_BYTES);
      } catch (error) {
        return relinkFailure(error);
      }
      try {
        textbooks.attachBlobIfMissing(conn, database.blobsDir(), id, bytes, null, extension);
      } catch (error) {
        throw new CommandError(
          AppError.database(`补存 blob 失败: ${error instanceof Error ? error.message : String(error)}`),
        );
      }
      const updated = loadTextbook();
      emitTextbookWatchEvent(id, 'updated');
      return toTextbook(updated);
    },
  );

  const buildAddDeps = (): TextbooksAddDeps => ({
    database: () => ctx.get('vfsDatabase') as VfsDatabase | undefined,
    repos: vfsRepo,
    docs,
    renderPdfPreview: (conn, blobsDir, bytes, progress) =>
      vfsRepo().attachmentProcessing.renderPdf(conn, blobsDir, bytes, undefined, progress),
    pdfProcessing: () => plugin.pdfService(),
    emit: (event, payload) => {
      ctx.backendEvents.emit(event, payload);
    },
    emitWatchEvent: (textbookId, eventType) => {
      emitTextbookWatchEvent(textbookId, eventType);
    },
    log: textbooksLog,
  });

  const mediaService = ctx.get('media') as MediaService | undefined;
  if (mediaService) {
    mediaService.addTextbooksWithReceipts = (args) => textbooksAddWithReceipts(buildAddDeps(), args);
  }

  ctx.inject(['agentTools'], (scoped) => {
    const tools = scoped.get('agentTools') as AgentToolsService;
    const registration = tools.registerToolExecutors([
      new TextbooksAddToolExecutor(scoped, buildAddDeps, textbooksLog),
    ]);
    return () => registration.dispose();
  });

  // src/cmd/textbooks.rs:114-700 `textbooks_add`。Tauri 2 `Window::emit` 为全局广播（target Any）。
  ctx.commands.register<Commands['textbooks_add']['args'], Commands['textbooks_add']['result']>(
    'textbooks_add',
    (args) => textbooksAdd(buildAddDeps(), args),
  );
}
