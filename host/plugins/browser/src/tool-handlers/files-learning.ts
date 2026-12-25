// File upload, download polling, and learning-bridge VFS ingestion handlers:
// `browser_file_upload`, `browser_downloads`, `browser_save_page`, `browser_import_download`.

import {
  TaskObjectHandleBuilder, derivedEdge, hashTransformParams, managedLocator, withParamsHash,
  type TaskObjectHandle,
} from '../../../agent-skills/api.ts';
import { normalizeRuntimeRelativePath, type RuntimeRoot } from '../../../agent-workspace/api.ts';
import type { JsonValue } from '../command-result.ts';
import { boundSharedTitle, sanitizeSharedOrigin } from '../session.ts';
import { isUploadRootKind, mimeTypeForName } from '../tool-executor.ts';
import {
  MAX_DOWNLOAD_WAIT_MS, MAX_UPLOAD_FILES, MAX_UPLOAD_TOTAL_BYTES,
  errorText, exposedStateUrl, formatToolError, isObject, optionalBoolean, optionalNonEmptyString,
  requireRef, requireServiceMethod, wrapUntrustedSnapshot,
  type BrowserToolHandler, type BrowserToolHandlerContext, type BrowserToolHandlerInvocation,
} from './context.ts';

async function handleFileUpload(
  runtime: BrowserToolHandlerContext,
  { args, ctx }: BrowserToolHandlerInvocation,
): Promise<Record<string, JsonValue>> {
  const ref = requireRef(args);
  const files = args.files;
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_UPLOAD_FILES) {
    throw formatToolError('BROWSER_INVALID_ARGS', 'files 数量必须为 1..=10');
  }
  const { service, state: active } = runtime.requireActiveSession();
  const roots = runtime.ports.runtimeRoots?.() ?? null;
  if (roots === null) throw formatToolError('BROWSER_FILE_UNAVAILABLE', 'browser_file_upload 需要 L05 runtimeRoots 服务');

  const chatSessionId = ctx.ids.sessionId;
  const bridgeFiles: JsonValue[] = [];
  const resultFiles: JsonValue[] = [];
  let totalBytes = 0;

  for (const entry of files) {
    if (!isObject(entry)) throw formatToolError('BROWSER_INVALID_ARGS', 'file 缺少 root_id');
    const rootIdRaw = entry.root_id ?? entry.rootId;
    const rootId = typeof rootIdRaw === 'string' ? rootIdRaw.trim() : '';
    if (rootId === '') throw formatToolError('BROWSER_INVALID_ARGS', 'file 缺少 root_id');
    const relativeRaw = entry.relative_path ?? entry.relativePath;
    if (typeof relativeRaw !== 'string') throw formatToolError('BROWSER_INVALID_ARGS', 'file 缺少 relative_path');

    let normalized: string;
    try { normalized = normalizeRuntimeRelativePath(relativeRaw); }
    catch (error) { throw formatToolError('BROWSER_FILE_UNAUTHORIZED', errorText(error)); }
    if (normalized === '') throw formatToolError('BROWSER_INVALID_ARGS', 'relative_path 必须指向文件');

    let root: RuntimeRoot;
    try { root = roots.rootById(rootId, { session_id: chatSessionId }); }
    catch (error) { throw formatToolError('BROWSER_FILE_UNAUTHORIZED', errorText(error)); }
    if (!isUploadRootKind(root.kind)) {
      throw formatToolError('BROWSER_FILE_UNAUTHORIZED', '仅允许 workspace、authorized runtime root 或本任务 artifacts 文件');
    }
    let rootCanonical: string;
    try { rootCanonical = roots.revalidate(root); }
    catch (error) { throw formatToolError('BROWSER_FILE_UNAUTHORIZED', errorText(error)); }

    const loaded = await runtime.readAuthorizedUploadFile({
      rootCanonical, normalizedRel: normalized, currentTotalBytes: totalBytes, maxTotalBytes: MAX_UPLOAD_TOTAL_BYTES,
    });
    totalBytes += loaded.sizeBytes;

    const mimeType = mimeTypeForName(loaded.name);
    const normalizedRootId = root.kind === 'artifact' ? 'artifacts' : rootId;
    const locator = `runtime://${normalizedRootId}/${loaded.relativeDisplay}`;
    let objectHandle: TaskObjectHandle;
    try {
      objectHandle = new TaskObjectHandleBuilder(
        `browser_upload:${globalThis.crypto.randomUUID()}`, 'file', loaded.name, 'runtime_root',
      )
        .sourceUri(locator)
        .tool('browser_file_upload')
        .derivedEdge(withParamsHash(derivedEdge(locator, 'browser.file_upload'), hashTransformParams({ locator, mime_type: mimeType })))
        .mediaType(mimeType)
        .sizeBytes(loaded.sizeBytes)
        .sha256(loaded.sha256)
        .locator(managedLocator(normalizedRootId, loaded.relativeDisplay))
        .capabilities({ readable: true, materializable: true, writable: false, shareable: false, sendable: true, deletable: false })
        .build();
    } catch (error) {
      throw formatToolError('BROWSER_FILE_UNAUTHORIZED', errorText(error));
    }

    bridgeFiles.push({ name: loaded.name, mimeType, base64: loaded.base64, path: loaded.targetCanonical });
    resultFiles.push({
      name: loaded.name, root_id: normalizedRootId, relative_path: loaded.relativeDisplay, locator,
      sha256: loaded.sha256, size_bytes: loaded.sizeBytes, object_handle: objectHandle as unknown as JsonValue,
    });
  }

  const bridgeResult = await runtime.bridgeMaybeTakeover(service, () => service.setInputFiles(active.id, ref, bridgeFiles));
  const output: Record<string, JsonValue> = {
    ok: true, action: 'file_upload', ref, element: args.element ?? null, files: resultFiles,
    result: bridgeResult, url: exposedStateUrl(active), session_id: active.id, submitted: false,
  };
  await runtime.attachPostActionSnapshot(output, {
    service, beforeState: active, afterState: active, args, label: 'file upload', defaultInclude: true, autoDiff: false,
  });
  return output;
}

async function handleDownloads(
  runtime: BrowserToolHandlerContext,
  { args, ctx }: BrowserToolHandlerInvocation,
): Promise<Record<string, JsonValue>> {
  const { service, state } = runtime.requireActiveSession();
  const chatSessionId = ctx.ids.sessionId;
  const wait = optionalBoolean(args, 'wait_for_terminal', true);
  const rawTimeout = args.timeout_ms;
  const timeoutMs = Math.min(
    typeof rawTimeout === 'number' && Number.isInteger(rawTimeout) && rawTimeout >= 0 ? rawTimeout : 15_000,
    MAX_DOWNLOAD_WAIT_MS,
  );
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    runtime.assertNotTakenOver(service, 'browser_downloads');
    const latestState = service.getActiveState() ?? state;
    const rawDownloads = service.listDownloads(state.id);
    const downloads = latestState.sharedTab?.kind === 'user_tab'
      ? rawDownloads
          .filter(item => item.chatSessionId === chatSessionId)
          .map(item => ({ ...item, url: sanitizeSharedOrigin(item.url) ?? latestState.sharedTab!.origin }))
      : rawDownloads;
    const pending = downloads.some(item => item.state === 'started' || item.state === 'processing');
    const timedOut = wait && pending && performance.now() >= deadline;
    if (!wait || !pending || timedOut) {
      return { ok: true, session_id: state.id, downloads: downloads as unknown as JsonValue, pending, timed_out: timedOut };
    }
    await new Promise<void>(resolve => { setTimeout(resolve, 100); });
  }
}

async function handleSavePage(
  runtime: BrowserToolHandlerContext,
  { args, ctx }: BrowserToolHandlerInvocation,
): Promise<Record<string, JsonValue>> {
  const { service, state } = runtime.requireActiveSession();
  const savePageToVfs = requireServiceMethod(service, 'savePageToVfs', '当前浏览器服务尚未注册 learning-bridge 网页入库能力');
  const rawMode = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : 'article';
  if (rawMode !== 'article' && rawMode !== 'full') {
    throw formatToolError('BROWSER_INVALID_ARGS', 'mode 必须为 article 或 full');
  }
  const saved = await savePageToVfs({
    sessionId: state.id,
    chatSessionId: ctx.ids.sessionId,
    title: optionalNonEmptyString(args, 'title'),
    folderId: optionalNonEmptyString(args, 'folder_id'),
    mode: rawMode,
  });
  const isUserTab = state.sharedTab?.kind === 'user_tab';
  const safePdfUrl = (() => {
    if (!saved.pdfUrl) return null;
    if (!isUserTab) return saved.pdfUrl;
    try { const parsed = new URL(saved.pdfUrl); return parsed.search === '' && parsed.hash === '' ? saved.pdfUrl : null; }
    catch { return null; }
  })();
  const exposedSaveUrl = isUserTab ? (sanitizeSharedOrigin(saved.url) ?? exposedStateUrl(state)) : saved.url;
  const safeBibtex = !saved.bibtex ? null : wrapUntrustedSnapshot(
    exposedSaveUrl,
    isUserTab
      ? saved.bibtex.replace(/(url\s*=\s*\{)(https?:\/\/[^}\s]+)(\})/gi, (_, pre: string, rawUrl: string, post: string) => (
        `${pre}${sanitizeSharedOrigin(rawUrl) ?? exposedSaveUrl}${post}`
      ))
      : saved.bibtex,
    runtime.now(),
  );
  return {
    ok: saved.ok,
    action: 'save_page',
    session_id: state.id,
    url: exposedSaveUrl,
    title: boundSharedTitle(saved.title),
    vfs_path: saved.vfsPath ?? null,
    document_id: saved.documentId ?? null,
    ...(saved.fileId ? { file_id: saved.fileId } : {}),
    trust_origin: saved.trustOrigin,
    indexed: saved.indexed,
    ...(safePdfUrl !== null ? { pdf_url: safePdfUrl } : {}),
    ...(saved.doi ? { doi: saved.doi } : {}),
    ...(safeBibtex !== null ? { bibtex: safeBibtex } : {}),
    ...(saved.chars !== undefined ? { chars: saved.chars } : {}),
    ...(saved.error !== undefined && saved.error !== null ? { error: saved.error } : {}),
  };
}

async function handleImportDownload(
  runtime: BrowserToolHandlerContext,
  { args, ctx }: BrowserToolHandlerInvocation,
): Promise<Record<string, JsonValue>> {
  const { service, state } = runtime.requireActiveSession();
  const importDownloadToVfs = requireServiceMethod(
    service, 'importDownloadToVfs', '当前浏览器服务尚未注册 learning-bridge 下载入库能力',
  );
  const imported = await importDownloadToVfs({
    sessionId: state.id,
    chatSessionId: ctx.ids.sessionId,
    downloadId: optionalNonEmptyString(args, 'download_id'),
    folderId: optionalNonEmptyString(args, 'folder_id'),
    title: optionalNonEmptyString(args, 'title'),
  });
  return {
    ok: imported.ok,
    action: 'import_download',
    session_id: state.id,
    download_id: imported.downloadId,
    filename: imported.filename,
    vfs_path: imported.vfsPath ?? null,
    document_id: imported.documentId ?? null,
    sha256: imported.sha256 ?? null,
    indexed: imported.indexed,
    ...(imported.error !== undefined && imported.error !== null ? { error: imported.error } : {}),
  };
}

export const FILES_LEARNING_HANDLERS: Readonly<Record<string, BrowserToolHandler>> = {
  browser_file_upload: handleFileUpload,
  browser_downloads: handleDownloads,
  browser_save_page: handleSavePage,
  browser_import_download: handleImportDownload,
};
