import type { Context } from '@deepseek-ai/cordis';
import { CommandError } from '../../../../kernel/api.ts';
import type { FilesService } from '../../../../platform/files/api.ts';
import type { VfsDatabase } from '../../../vfs/api.ts';
import type { VfsIndexService } from '../../../vfs-index/api.ts';
import * as attachments from '../attachments.ts';
import * as files from '../files.ts';
import { filestreamCheckAccess } from '../filestream.ts';
import * as mediaCache from '../media-cache.ts';
import * as notes from '../notes.ts';
import * as paths from '../paths.ts';
import * as pdf from '../pdf.ts';
import * as resources from '../resources.ts';

export const resourceCommands = [
  'vfs_create_or_reuse',
  'vfs_decrement_ref',
  'vfs_get_resource',
  'vfs_increment_ref',
  'vfs_resource_exists',
] as const;

export const listCommands = [
  'vfs_list_essays',
  'vfs_list_exam_sheets',
  'vfs_list_textbooks',
  'vfs_list_translations',
  'vfs_search_all',
] as const;

export const pathCommands = ['vfs_get_resource_path', 'vfs_update_path_cache'] as const;

export const attachmentCommands = [
  'vfs_get_attachment_config',
  'vfs_set_attachment_root_folder',
  'vfs_create_attachment_root_folder',
  'vfs_get_or_create_attachment_root_folder',
  'vfs_get_attachment',
  'vfs_get_attachment_content',
  'vfs_delete_attachment',
] as const;

export const mediaCommands = [
  'vfs_get_media_cache_stats',
  'vfs_clear_media_cache',
  'vfs_get_resource_ocr_info',
  'vfs_clear_resource_ocr',
  'vfs_get_resource_text_chunks',
] as const;

export const pdfCommands = [
  'vfs_cancel_pdf_processing',
  'vfs_get_batch_pdf_processing_status',
  'vfs_get_pdf_page_image',
  'vfs_get_pdf_processing_status',
  'vfs_list_pending_pdf_processing',
  'vfs_retry_pdf_processing',
  'vfs_start_pdf_processing',
] as const;

export const fileCommands = [
  'vfs_delete_file',
  'vfs_get_blob_base64',
  'vfs_get_file',
  'vfs_get_file_content',
  'vfs_list_files',
] as const;

function assertObjectRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CommandError(`INVALID_ARGUMENT: ${label} must be a non-null object`);
  }
  return value as Record<string, unknown>;
}

function assertRequiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CommandError(`INVALID_ARGUMENT: ${field} must be a non-empty string`);
  }
  return value;
}

export function registerFilesAndMediaHandlers(
  ctx: Context,
  database: VfsDatabase,
  filesService: () => FilesService,
  noteDeps: notes.NoteDeps,
): void {
  const repos = ctx.vfsRepo;
  const maintenance = ctx.vfsMaintenance;
  const indexService = ctx.vfsIndex as VfsIndexService;
  const conn = () => database.getConnSafe();

  ctx.commands.register<{ path: string }>('filestream_check_access', ({ path }) =>
    path === '' ? false : filestreamCheckAccess(ctx, path, database.blobsDir(), filesService()));

  const attachmentDeps: attachments.AttachmentDeps = {
    conn: () => database.getConnSafe(),
    blobsDir: () => database.blobsDir(),
    blobScope: () => filesService().scope(database.blobsDir()),
    config: ctx.vfs.attachmentConfig,
    folders: repos.folders,
    files: repos.files,
    log: ctx.logger,
    service: {
      getById: id => repos.attachments.getById(conn(), id, { resolveAlias: true }),
      resolveFileId: (id, options) => repos.attachments.resolveFileId(conn(), id, options),
      getContent: id => repos.attachments.getContent(conn(), database.blobsDir(), id),
      getContentBounded: (id, limit, hash) => repos.attachments.getContentBounded(conn(), database.blobsDir(), id, limit, hash),
      deleteAttachment: id => repos.attachments.deleteAttachment(conn(), id),
    },
  };
  ctx.commands.register('vfs_get_attachment_config', () => attachments.getConfig(attachmentDeps));
  ctx.commands.register<{ folderId: string }>('vfs_set_attachment_root_folder', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.folderId, 'folderId');
    return attachments.setRootFolder(attachmentDeps, args.folderId);
  });
  ctx.commands.register<{ title: string }>('vfs_create_attachment_root_folder', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.title, 'title');
    return attachments.createRootFolder(attachmentDeps, args.title);
  });
  ctx.commands.register('vfs_get_or_create_attachment_root_folder', () => attachments.getOrCreateRootFolder(attachmentDeps));
  ctx.commands.register<{ attachmentId: string }>('vfs_get_attachment', ({ attachmentId }) =>
    attachments.get(attachmentDeps, attachmentId));
  ctx.commands.register<{ attachmentId: string; maxBytes?: number | null; expectedImageHash?: string | null }>(
    'vfs_get_attachment_content', async ({ attachmentId, maxBytes, expectedImageHash }) => {
    // Question images use the async blob service directly. Other attachment reads use the local view.
    if (!attachmentId.startsWith('img_')) {
      const ready = repos.attachments.readyForRead?.();
      if (ready) await ready;
    }
    return attachments.content(attachmentDeps, attachmentId, maxBytes ?? null, expectedImageHash);
  });
  ctx.commands.register<{ attachmentId: string }>('vfs_delete_attachment', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.attachmentId, 'attachmentId');
    return attachments.remove(attachmentDeps, args.attachmentId);
  });

  const mediaDeps: mediaCache.MediaCacheDeps = {
    get maintenance() { return maintenance; },
    conn: () => database.getConnSafe(),
    blobsDir: () => database.blobsDir(),
    repos,
    get files() { return filesService(); },
    log: ctx.logger,
  };
  ctx.commands.register('vfs_get_media_cache_stats', () => mediaCache.stats(mediaDeps));
  ctx.commands.register<{ params: mediaCache.ClearMediaCacheParams }>('vfs_clear_media_cache', ({ params }) =>
    mediaCache.clear(mediaDeps, params));
  ctx.commands.register<{ resourceId: string }>('vfs_get_resource_ocr_info', ({ resourceId }) =>
    mediaCache.ocrInfo(mediaDeps, resourceId));
  ctx.commands.register<{ resourceId: string }>('vfs_clear_resource_ocr', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.resourceId, 'resourceId');
    return mediaCache.clearOcr(mediaDeps, args.resourceId);
  });
  ctx.commands.register<{ resourceId: string }>('vfs_get_resource_text_chunks', ({ resourceId }) =>
    mediaCache.textChunks(mediaDeps, resourceId));

  const resourceDeps: resources.ResourceDeps = {
    conn: () => database.getConn(),
    resources: repos.resources,
    textbooks: repos.textbooks,
    exams: repos.exams,
    translations: repos.translations,
    essays: repos.essays,
    log: ctx.logger,
  };
  ctx.commands.register<{ params: resources.CreateResourceInput }>('vfs_create_or_reuse', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertObjectRecord(rec.params, 'params');
    return resources.createOrReuse(resourceDeps, args.params);
  });
  ctx.commands.register<{ resourceId: string }>('vfs_get_resource', ({ resourceId }) =>
    resources.getResource(resourceDeps, resourceId));
  ctx.commands.register<{ resourceId: string }>('vfs_resource_exists', ({ resourceId }) =>
    resources.resourceExists(resourceDeps, resourceId));
  ctx.commands.register<{ resourceId: string }>('vfs_increment_ref', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.resourceId, 'resourceId');
    return resources.incrementRef(resourceDeps, args.resourceId);
  });
  ctx.commands.register<{ resourceId: string }>('vfs_decrement_ref', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.resourceId, 'resourceId');
    return resources.decrementRef(resourceDeps, args.resourceId);
  });

  ctx.commands.register<{ params?: resources.ListInput | null }>('vfs_list_textbooks', ({ params }) =>
    resources.listTextbooks(resourceDeps, params ?? null));
  ctx.commands.register<{ params?: resources.ListInput | null }>('vfs_list_exam_sheets', ({ params }) =>
    resources.listExamSheets(resourceDeps, params ?? null));
  ctx.commands.register<{ params?: resources.ListInput | null }>('vfs_list_translations', ({ params }) =>
    resources.listTranslations(resourceDeps, params ?? null));
  ctx.commands.register<{ params?: resources.ListInput | null }>('vfs_list_essays', ({ params }) =>
    resources.listEssays(resourceDeps, params ?? null));
  ctx.commands.register<{ params: resources.SearchAllInput }>('vfs_search_all', ({ params }) =>
    resources.searchAll({
      ...resourceDeps,
      listNotes: (search, limit, offset) => notes.listNotes(noteDeps, { search, limit, offset }),
    }, params));

  const pathDeps: paths.PathDeps = {
    get maintenance() { return maintenance; },
    log: ctx.logger,
  };
  ctx.commands.register<{ sourceId: string }>('vfs_get_resource_path', ({ sourceId }) =>
    paths.getResourcePath(pathDeps, sourceId));
  ctx.commands.register<{ folderId: string }>('vfs_update_path_cache', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.folderId, 'folderId');
    return paths.updatePathCache(pathDeps, args.folderId);
  });

  const fileDeps: files.FileDeps = {
    conn: () => database.getConn(),
    files: repos.files,
    blobs: repos.blobs,
    resources: repos.resources,
    blobsDir: () => database.blobsDir(),
    readBytes: path => filesService().readBytes(path),
    deleteIndex: resourceId => files.deleteIndexFull(ctx.vfsIndexMaintenance, indexService.lance, ctx.logger, resourceId),
    log: ctx.logger,
  };
  ctx.commands.register<{ fileId: string }>('vfs_get_file', ({ fileId }) => files.getFile(fileDeps, fileId));
  ctx.commands.register<{ fileType?: string | null; limit?: number | null; offset?: number | null }>(
    'vfs_list_files',
    ({ fileType, limit, offset }) => files.listFiles(fileDeps, fileType ?? null, limit ?? null, offset ?? null),
  );
  ctx.commands.register<{ fileId: string }>('vfs_get_file_content', ({ fileId }) => files.getFileContent(fileDeps, fileId));
  ctx.commands.register<{ blobHash: string }>('vfs_get_blob_base64', ({ blobHash }) => files.getBlobBase64(fileDeps, blobHash));
  ctx.commands.register<{ fileId: string }>('vfs_delete_file', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.fileId, 'fileId');
    return files.deleteFile(fileDeps, args.fileId);
  });

  const pdfDeps: pdf.PdfDeps = {
    conn: () => database.getConn(),
    files: repos.files,
    blobs: repos.blobs,
    resources: repos.resources,
    pdf: indexService.pdf,
    blobsDir: () => database.blobsDir(),
    hostFiles: () => ctx.get('files') as FilesService,
    log: ctx.logger,
  };
  ctx.commands.register<{ fileId: string }>('vfs_get_pdf_processing_status', ({ fileId }) =>
    pdf.getPdfProcessingStatus(pdfDeps, fileId));
  ctx.commands.register<{ fileId: string }>('vfs_cancel_pdf_processing', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.fileId, 'fileId');
    return pdf.cancelPdfProcessing(pdfDeps, args.fileId);
  });
  ctx.commands.register<{ fileId: string }>('vfs_retry_pdf_processing', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.fileId, 'fileId');
    return pdf.retryPdfProcessing(pdfDeps, args.fileId);
  });
  ctx.commands.register<{ fileId: string; startFromStage?: string | null }>(
    'vfs_start_pdf_processing',
    (args) => {
      const rec = assertObjectRecord(args, 'args');
      assertRequiredString(rec.fileId, 'fileId');
      return pdf.startPdfProcessing(pdfDeps, args.fileId, args.startFromStage ?? null);
    },
  );
  ctx.commands.register<{ fileIds: string[] }>(
    'vfs_get_batch_pdf_processing_status',
    ({ fileIds }) => pdf.getBatchPdfProcessingStatus(pdfDeps, fileIds),
  );
  ctx.commands.register<{ limit?: number | null }>(
    'vfs_list_pending_pdf_processing',
    ({ limit }) => pdf.listPendingPdfProcessing(pdfDeps, limit ?? null),
  );
  ctx.commands.register<{ resourceId: string; pageIndex: number }>(
    'vfs_get_pdf_page_image',
    ({ resourceId, pageIndex }) => pdf.getPdfPageImage(pdfDeps, resourceId, pageIndex),
  );
}
