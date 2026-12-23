import { nanoid } from 'nanoid';
import type { Context } from '@deepseek-ai/cordis';
import type { Commands } from '../../../../contracts/ipc/generated/L18-media-docs.ts';
import { CommandError } from '../../../kernel/api.ts';
import { AppError } from '../../../platform/errors/api.ts';
import { mobileLocalRuntime } from '../../../platform/files/mobile-local-runtime.ts';
import { webPdf } from '../../../platform/native/pdfium/web.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import { stripToolNamespace } from '../../agent-skills/portable.ts';
import type { AgentToolsService } from '../../agent-skills/api.ts';
import type { ExecutionContext, ToolCall, ToolExecutor, ToolResultInfo } from '../../chat/api.ts';
import { ensureVfsItemFolderPlacement, type VfsItemPlacementReceipt } from '../../vfs/api.ts';
import type { VfsIndexService } from '../../vfs-index/api.ts';
import type { DocsService, MediaService, TextbookImportItemReceipt } from '../api.ts';
import type { PortableMediaDeps } from './register-media-portable.ts';
import { pdfEncryptionError } from './pdf-encryption.ts';
import { extensionOf, toTextbook } from './textbook-record.ts';

const MAX_BYTES = 50 * 1024 * 1024;
const STAGED_ID = /^dstu-staged:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32})$/i;

export function registerMobileTextbooks(
  ctx: Context,
  deps: Pick<PortableMediaDeps, 'vfsDatabase' | 'vfsRepo'>,
  docs: Pick<DocsService, 'extractTextFromBytes' | 'extractPagedTextFromBytes'>,
): void {
  const log = ctx.logger('media.textbooks');
  const validation = (message: string) => new CommandError(AppError.validation(message));
  const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const readSelected = (source: string): { name: string; bytes: Uint8Array } => {
    const id = STAGED_ID.exec(source)?.[1];
    if (!id) throw validation('请选择本地文件后上传');
    const staged = mobileLocalRuntime(ctx).vfs.takeStagedUpload(id);
    try {
      const name = staged.name();
      if (!name || name.length > 255 || /[/\\]/.test(name)
        || Array.from(name).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
        throw validation('文件名无效');
      }
      if (staged.size() > MAX_BYTES) throw validation('教材文件不能超过 50 MB');
      return { name, bytes: staged.readBounded(MAX_BYTES) };
    } finally {
      staged.dispose();
    }
  };
  const watch = (id: string, type: 'created' | 'updated' | 'restored') => {
    const payload = { type, path: `/${id}` };
    for (const channel of [`dstu:change:/${id}`, 'dstu:change']) {
      try {
        ctx.backendEvents.emit(channel, payload);
      } catch (error) {
        log.warn('教材已保存，但更新事件发送失败: %s', describe(error));
      }
    }
  };
  const progress = (name: string, stage: string, percent: number, error: string | null = null) => {
    try {
      ctx.backendEvents.emit('textbook-import-progress', {
        file_name: name,
        stage,
        current_page: null,
        total_pages: null,
        progress: percent,
        error,
      });
    } catch (issue) {
      log.warn('教材导入进度发送失败: %s', describe(issue));
    }
  };
  const inspect = async (name: string, bytes: Uint8Array, extension: string) => {
    if (extension === 'pdf') {
      const header = [0x25, 0x50, 0x44, 0x46, 0x2d];
      if (!header.every((value, i) => bytes[i] === value)) throw validation('所选文件不是有效的 PDF');
      const pdf = await webPdf.open(bytes).catch(error => {
        throw pdfEncryptionError(bytes, name, error) ?? error;
      });
      try {
        return { pageCount: pdf.pageCount, text: null, pages: null };
      } finally {
        await pdf.close();
      }
    }
    const pages = await docs.extractPagedTextFromBytes(name, bytes);
    return {
      pageCount: pages?.length || 1,
      text: pages?.length ? pages.join('\n\n').trim() : await docs.extractTextFromBytes(name, bytes),
      pages: pages?.length ? JSON.stringify(pages) : null,
    };
  };
  const persist = async (name: string, bytes: Uint8Array, sha256: string, extension: string | null) => {
    const database = deps.vfsDatabase();
    const path = await deps.vfsRepo().blobs.persistBlob(database.getConnSafe(), database.blobsDir(), bytes, extension, sha256);
    if (!path) throw new CommandError(AppError.configuration(`无法保存移动端教材：${name}`));
    return path;
  };

  const addTextbooksWithReceipts = async ({
    sources,
    folderId,
    spaceId,
  }: {
    sources: string[];
    folderId?: string | null;
    spaceId?: string | null;
  }): Promise<{ textbooks: Commands['textbooks_add']['result']; receipts: TextbookImportItemReceipt[]; failures: string[] }> => {
    const database = deps.vfsDatabase();
    const repo = deps.vfsRepo();
    const out: Commands['textbooks_add']['result'] = [];
    const receipts: TextbookImportItemReceipt[] = [];
    const failures: string[] = [];
    if (folderId && !repo.folders.folderExists(database.getConnSafe(), folderId)) {
      throw validation('目标文件夹不存在');
    }
    for (const source of sources) {
      let name = '';
      try {
        const file = readSelected(source);
        name = file.name;
        const extension = extensionOf(name);
        if (!extension) throw validation('无法识别文件格式');
        progress(name, 'hashing', 5);
        const sha256 = await ctx.crypto.sha256Hex(file.bytes);
        const existing = repo.textbooks.getBySha256(database.getConnSafe(), sha256);
        progress(name, 'parsing', 15);
        const detail = existing ? null : await inspect(name, file.bytes, extension);
        progress(name, 'saving', 90);
        const path = await persist(name, file.bytes, sha256, extensionOf(existing?.fileName ?? name));
        const { textbook, type, placementReceipt } = database.getConnSafe().transaction(
          (conn) => {
            const current = repo.textbooks.getBySha256(conn, sha256);
            let tb;
            let eventType: 'created' | 'updated' | 'restored';
            let wasActive = false;
            if (current) {
              wasActive = current.status === 'active';
              tb = repo.textbooks.relinkPersistedBlob(
                conn,
                database.blobsDir(),
                current.id,
                sha256,
                file.bytes,
                extensionOf(current.fileName),
                path,
              );
              eventType = wasActive ? 'updated' : 'restored';
              if (eventType === 'restored') {
                repo.textbooks.restoreTextbook(conn, tb.id);
                tb = repo.textbooks.getTextbook(conn, tb.id) ?? tb;
              }
            } else {
              if (!detail) throw validation('教材已删除，请重新选择文件');
              const blob = repo.blobs.storeBlob(conn, database.blobsDir(), file.bytes, null, extension, path);
              tb = repo.textbooks.createTextbookWithPreview(
                conn,
                sha256,
                name,
                file.bytes.length,
                blob.hash,
                null,
                null,
                detail.text,
                detail.pageCount,
              );
              if (detail.pages !== null) repo.textbooks.updateTextbookOcrPagesJson(conn, tb.id, detail.pages);
              eventType = 'created';
            }
            let placement: VfsItemPlacementReceipt | null = null;
            if (folderId) {
              if (wasActive && repo.studySpaces) {
                placement = ensureVfsItemFolderPlacement(conn, repo, {
                  itemType: 'file',
                  itemId: tb.id,
                  targetFolderId: folderId,
                  spaceId: spaceId ?? null,
                });
              } else if (repo.textbooks.getTextbookLocation(conn, tb.id)?.folderId !== folderId) {
                repo.folders.addItemToFolder(conn, {
                  id: `fi_${nanoid(10)}`,
                  folderId,
                  itemType: 'file',
                  itemId: tb.id,
                  sortOrder: 0,
                  createdAt: Date.now(),
                });
                placement = { placement: 'canonical', folderId, canonicalFolderId: folderId };
              }
            }
            return { textbook: tb, type: eventType, placementReceipt: placement };
          },
          { behavior: 'immediate' },
        );
        watch(textbook.id, type);
        out.push(toTextbook(textbook));
        progress(name, 'done', 100);
        const index = ctx.get('vfsIndex') as VfsIndexService | undefined;
        let indexingQueued = false;
        if (type === 'created' && index) {
          indexingQueued = true;
          const task =
            extension === 'pdf'
              ? index.pdf.startPipeline(textbook.id)
              : textbook.resourceId
                ? index.indexing.indexResource(textbook.resourceId)
                : null;
          void task?.catch((error) => log.warn('教材已导入，但索引启动失败: %s', describe(error)));
        }
        receipts.push({
          source,
          fileName: name || textbook.fileName,
          status: type === 'created' ? 'imported' : 'reused',
          textbookId: textbook.id,
          resourceId: textbook.resourceId ?? null,
          placement: placementReceipt?.placement ?? 'canonical',
          ...(placementReceipt?.mountId ? { mountId: placementReceipt.mountId } : {}),
          pageCount: textbook.pageCount ?? null,
          hasPreview: false,
          encrypted: false,
          indexingQueued,
        });
      } catch (error) {
        const message = describe(error);
        progress(name, 'error', 0, message);
        failures.push(name ? `${name}: ${message}` : message);
        receipts.push({
          source,
          fileName: name || source,
          status: 'failed',
          encrypted: /encrypt|加密|受密码保护|password/i.test(message),
          error: message,
        });
      }
    }
    return { textbooks: out, receipts, failures };
  };

  const mediaService = ctx.get('media') as MediaService | undefined;
  if (mediaService) {
    mediaService.addTextbooksWithReceipts = async (args) => {
      const { textbooks, receipts } = await addTextbooksWithReceipts(args);
      return { textbooks, receipts };
    };
  }

  ctx.inject(['agentTools'], (scoped) => {
    const tools = scoped.get('agentTools') as AgentToolsService;
    const mobileExecutor: ToolExecutor = {
      name: () => 'TextbooksAddToolExecutor',
      canHandle: (toolName) => stripToolNamespace(toolName) === 'textbooks_add',
      sensitivityLevel: () => 'medium',
      concurrencyClass: () => 'serial',
      async execute(call: ToolCall, execCtx: ExecutionContext): Promise<ToolResultInfo> {
        const start = performance.now();
        execCtx.emitToolCallStart(call.name, call.arguments, call.id);
        let result: ToolResultInfo;
        try {
          const obj =
            call.arguments !== null && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
              ? (call.arguments as Record<string, unknown>)
              : {};
          if (obj.root_id != null || obj.relative_paths != null) {
            throw new Error('Mobile host only supports staged_upload_ids for builtin-textbooks_add.');
          }
          const rawStaged = Array.isArray(obj.staged_upload_ids) ? obj.staged_upload_ids : [];
          if (rawStaged.length === 0) {
            throw new Error('Provide staged_upload_ids with at least one staged upload ID.');
          }
          const sources = rawStaged.map((item) => {
            const trimmed = rustTrim(String(item));
            return trimmed.startsWith('dstu-staged:') ? trimmed : `dstu-staged:${trimmed}`;
          });
          const folderId =
            typeof obj.folder_id === 'string' && rustTrim(obj.folder_id) !== ''
              ? rustTrim(obj.folder_id)
              : (execCtx.study_context?.rootFolderId ?? null);
          const spaceId =
            typeof obj.space_id === 'string' && rustTrim(obj.space_id) !== ''
              ? rustTrim(obj.space_id)
              : (execCtx.study_context?.spaceId ?? null);
          const outcome = await addTextbooksWithReceipts({ sources, folderId, spaceId });
          const importedCount = outcome.receipts.filter((r) => r.status === 'imported').length;
          const reusedCount = outcome.receipts.filter((r) => r.status === 'reused').length;
          const failedCount = outcome.receipts.filter((r) => r.status === 'failed').length;
          const output = {
            success: failedCount === 0 && importedCount + reusedCount > 0,
            action: 'textbooks_add',
            folder_id: folderId,
            space_id: spaceId,
            imported_count: importedCount,
            reused_count: reusedCount,
            failed_count: failedCount,
            textbook_ids: outcome.textbooks.map((tb) => tb.id),
            items: outcome.receipts,
          };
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
          const detail = describe(error);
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
          log.warn('[TextbooksAddToolExecutor] failed to save tool block: %s', describe(error));
        }
        return result;
      },
    };
    const registration = tools.registerToolExecutors([mobileExecutor]);
    return () => registration.dispose();
  });

  ctx.commands.register<Commands['textbooks_add']['args'], Commands['textbooks_add']['result']>(
    'textbooks_add',
    async ({ sources, folderId }) => {
      const outcome = await addTextbooksWithReceipts({ sources, folderId });
      if (outcome.textbooks.length === 0 && outcome.failures.length) {
        throw validation(outcome.failures.join('; '));
      }
      return outcome.textbooks;
    },
  );

  ctx.commands.register<Commands['textbooks_relink']['args'], Commands['textbooks_relink']['result']>(
    'textbooks_relink',
    async ({ id, newPath }) => {
      const database = deps.vfsDatabase();
      const { textbooks } = deps.vfsRepo();
      const textbook = textbooks.getTextbook(database.getConnSafe(), id);
      if (!textbook) throw new CommandError(AppError.not_found(`教材不存在: ${id}`));
      try {
        const { bytes } = readSelected(newPath);
        const sha256 = await ctx.crypto.sha256Hex(bytes);
        if (sha256 !== textbook.sha256) throw validation('所选文件与原文件内容不一致，请选择同一个文件');
        const extension = extensionOf(textbook.fileName);
        const path = await persist(textbook.fileName, bytes, sha256, extension);
        const updated = database
          .getConnSafe()
          .transaction((conn) => textbooks.relinkPersistedBlob(conn, database.blobsDir(), id, sha256, bytes, extension, path), {
            behavior: 'immediate',
          });
        watch(id, 'updated');
        return toTextbook(updated);
      } catch (error) {
        if (error instanceof CommandError) throw error;
        throw new CommandError(AppError.file_system(describe(error)));
      }
    },
  );
}
