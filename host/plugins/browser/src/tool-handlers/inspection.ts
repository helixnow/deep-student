// Inspection, screenshot, content extraction, and console/network observation handlers:
// `browser_snapshot`, `browser_screenshot`, `browser_extract_content`, `browser_observe`.

import {
  TaskObjectHandleBuilder, derivedEdge, hashTransformParams, managedLocator, withParamsHash,
  type TaskObjectHandle,
} from '../../../agent-skills/api.ts';
import type { JsonValue } from '../command-result.ts';
import type { BrowserScreenshotOptions } from '../remote-cdp-surface.ts';
import { boundSharedTitle, sanitizeSharedOrigin } from '../session.ts';
import {
  errorText, exposedStateUrl, formatToolError, isObject, optionalNonEmptyString,
  redactUrlsInJsonValue, requireServiceMethod, snapshotArgs, truncateSnapshot, wrapUntrustedContent,
  type BrowserToolHandler, type BrowserToolHandlerContext, type BrowserToolHandlerInvocation,
} from './context.ts';

const EXTRACT_CONTENT_MODES = new Set(['article', 'table', 'list', 'formula', 'metadata']);

async function handleExtractContent(
  runtime: BrowserToolHandlerContext,
  { args, initialGeneration }: BrowserToolHandlerInvocation,
): Promise<Record<string, JsonValue>> {
  const { service, state } = runtime.requireActiveSession();
  const extractContent = requireServiceMethod(service, 'extractContent', '当前浏览器面不支持正文提取');
  runtime.assertNotTakenOver(service, 'browser_extract_content', initialGeneration);
  const parsed = snapshotArgs(args);
  const rawMode = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : undefined;
  if (rawMode !== undefined && rawMode !== '' && !EXTRACT_CONTENT_MODES.has(rawMode)) {
    throw formatToolError('BROWSER_INVALID_ARGS', 'mode 必须为 article、table、list、formula 或 metadata');
  }
  const mode = rawMode !== undefined && rawMode !== '' ? rawMode : undefined;
  const raw = await extractContent(state.id, {
    maxChars: parsed.maxChars, startIndex: parsed.startIndex, ...(mode === undefined ? {} : { mode }),
  });
  runtime.assertNotTakenOver(service, 'browser_extract_content', initialGeneration);
  const obj = isObject(raw) ? raw : {};
  const markdown = typeof obj.markdown === 'string' ? obj.markdown : typeof raw === 'string' ? raw : JSON.stringify(raw);
  const [slice, truncated, totalChars] = truncateSnapshot(markdown, 0, parsed.maxChars);
  const effectiveTruncated = typeof obj.truncated === 'boolean' ? obj.truncated : truncated;
  const rawPageUrl = typeof obj.url === 'string' ? obj.url : state.url;
  const sanitizedOrigin = state.sharedTab?.origin || sanitizeSharedOrigin(rawPageUrl);
  const pageUrl = state.sharedTab?.kind === 'user_tab' ? (sanitizedOrigin || '') : rawPageUrl;
  return {
    ok: true,
    action: 'extract_content',
    url: pageUrl,
    origin: sanitizedOrigin,
    title: boundSharedTitle(typeof obj.title === 'string' ? obj.title : state.title),
    session_id: state.id,
    content: wrapUntrustedContent(pageUrl, slice, runtime.now(), 'browser_extract'),
    truncated: effectiveTruncated,
    total_chars: typeof obj.totalChars === 'number' ? obj.totalChars : totalChars,
    start_index: parsed.startIndex,
    max_chars: parsed.maxChars,
    hints: { next_start_index: effectiveTruncated ? parsed.startIndex + parsed.maxChars : null },
  };
}

async function handleObserve(
  runtime: BrowserToolHandlerContext,
  { args, initialGeneration }: BrowserToolHandlerInvocation,
): Promise<Record<string, JsonValue>> {
  const kind = typeof args.kind === 'string' ? args.kind.trim().toLowerCase() : '';
  if (!['console', 'network', 'both'].includes(kind)) {
    throw formatToolError('BROWSER_INVALID_ARGS', 'kind 必须为 console、network 或 both');
  }
  const level = optionalNonEmptyString(args, 'level') ?? undefined;
  const statusMin = typeof args.status_min === 'number' && Number.isFinite(args.status_min) ? Math.trunc(args.status_min) : undefined;
  const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
    ? Math.max(1, Math.min(200, Math.trunc(args.limit))) : 50;
  const { service, state } = runtime.requireActiveSession();
  runtime.assertNotTakenOver(service, 'browser_observe', initialGeneration);

  const payload: Record<string, JsonValue> = {};
  if (kind === 'console' || kind === 'both') {
    payload.console = typeof service.consoleLogs === 'function'
      ? await service.consoleLogs(state.id, { ...(level === undefined ? {} : { level }), limit })
      : [];
    runtime.assertNotTakenOver(service, 'browser_observe', initialGeneration);
  }
  if (kind === 'network' || kind === 'both') {
    payload.network = typeof service.networkLogs === 'function'
      ? await service.networkLogs(state.id, { ...(statusMin === undefined ? {} : { statusMin }), limit })
      : [];
    runtime.assertNotTakenOver(service, 'browser_observe', initialGeneration);
  }
  const latestState = service.getActiveState() ?? state;
  const exposedUrl = exposedStateUrl(latestState);
  const sanitizedPayload = latestState.sharedTab?.kind === 'user_tab' ? redactUrlsInJsonValue(payload) : payload;
  return {
    ok: true, action: 'observe', kind, url: exposedUrl, session_id: state.id,
    observations: wrapUntrustedContent(exposedUrl, JSON.stringify(sanitizedPayload, null, 2), runtime.now(), 'browser_observe'),
  };
}

function unavailableScreenshot(
  sessionId: string, url: string, capability: string, reasonCode: string, reason: string,
): Record<string, JsonValue> {
  return {
    ok: true, action: 'screenshot_capability', available: false, capability, reasonCode, reason,
    session_id: sessionId, url, object_handle: null,
  };
}

function parseScreenshotOptions(args: Record<string, JsonValue>): BrowserScreenshotOptions & { region?: [number, number, number, number] } {
  const options: BrowserScreenshotOptions & { region?: [number, number, number, number] } = {};
  if (typeof args.full_page === 'boolean') options.fullPage = args.full_page;
  if (typeof args.annotate === 'boolean') options.annotate = args.annotate;
  if (typeof args.max_width === 'number' && Number.isFinite(args.max_width)) options.maxWidth = Math.trunc(args.max_width);
  if (typeof args.quality === 'number' && Number.isFinite(args.quality)) options.quality = Math.trunc(args.quality);
  if (args.region !== undefined) {
    if (
      !Array.isArray(args.region) || args.region.length !== 4
      || !args.region.every((n): n is number => typeof n === 'number' && Number.isFinite(n))
      || args.region[2]! <= args.region[0]! || args.region[3]! <= args.region[1]!
    ) {
      throw formatToolError('BROWSER_INVALID_ARGS', 'region 必须为有效的 [x0, y0, x1, y1] 且满足 x1 > x0, y1 > y0');
    }
    options.region = [args.region[0]!, args.region[1]!, args.region[2]!, args.region[3]!];
  }
  return options;
}

async function handleScreenshot(
  runtime: BrowserToolHandlerContext,
  { args, ctx, initialGeneration }: BrowserToolHandlerInvocation,
): Promise<Record<string, JsonValue>> {
  const { service, state } = runtime.requireActiveSession('BROWSER_NO_SESSION', '浏览器未打开');
  runtime.assertNotTakenOver(service, 'browser_screenshot', initialGeneration);
  const exposedUrl = exposedStateUrl(state);
  if (typeof service.screenshot !== 'function') {
    return unavailableScreenshot(
      state.id, exposedUrl, 'browser_visible_webview_screenshot',
      'PLATFORM_API_UNAVAILABLE', '当前 Tauri/Wry 平台未提供嵌入式 WebView 可见区域截图接口',
    );
  }
  const shot = await service.screenshot(state.id, parseScreenshotOptions(args));
  runtime.assertNotTakenOver(service, 'browser_screenshot', initialGeneration);
  if (shot.available === false) {
    return unavailableScreenshot(
      state.id, exposedUrl, shot.capability,
      'reasonCode' in shot ? shot.reasonCode : 'PLATFORM_API_UNAVAILABLE',
      'reason' in shot ? shot.reason : '截图不可用',
    );
  }
  if (!shot.dataBase64) {
    return unavailableScreenshot(state.id, exposedUrl, shot.capability, 'PLATFORM_API_UNAVAILABLE', '截图返回空数据');
  }

  const uuid = globalThis.crypto.randomUUID();
  const fileName = `${uuid}.${shot.mimeType === 'image/jpeg' ? 'jpg' : 'png'}`;
  const relativeDisplay = `browser-screenshots/${fileName}`;
  const rootDir = await runtime.resolveScreenshotRoot(ctx.ids.sessionId, service);
  let artifactPath: string | null = null;
  let locator: string | null = null;
  let objectHandle: TaskObjectHandle | null = null;

  if (rootDir !== null) {
    const written = await runtime.writeScreenshotArtifact(rootDir, fileName, shot.dataBase64).catch(error => {
      runtime.log('warn', '[BrowserToolExecutor] screenshot write failed: ' + errorText(error));
      throw formatToolError('BROWSER_SCREENSHOT_SAVE_FAILED', '截图文件保存失败');
    });
    artifactPath = written.artifactPath;
    locator = `runtime://artifacts/${relativeDisplay}`;
    const handleSourceUri = exposedUrl || 'about:blank';
    try {
      objectHandle = new TaskObjectHandleBuilder(`browser_screenshot:${uuid}`, 'file', fileName, 'browser_screenshot')
        .sourceUri(handleSourceUri)
        .tool('browser_screenshot')
        .derivedEdge(withParamsHash(
          derivedEdge(handleSourceUri, 'browser.screenshot'),
          hashTransformParams({
            url: exposedUrl, mime_type: shot.mimeType, width: shot.width, height: shot.height, annotated: shot.annotated === true,
          }),
        ))
        .mediaType(shot.mimeType)
        .sizeBytes(written.sizeBytes)
        .sha256(written.sha256)
        .locator(managedLocator('artifacts', relativeDisplay))
        .capabilities({ readable: true, materializable: true, writable: false, shareable: false, sendable: true, deletable: true })
        .build();
    } catch (error) {
      runtime.log('warn', `[BrowserToolExecutor] screenshot TaskObjectHandle build failed: ${errorText(error)}`);
    }
  }

  service.recordScreenshotArtifact?.({
    path: artifactPath, locator, width: shot.width, height: shot.height, capturedAt: runtime.now().toISOString(),
  });
  const publicOutput: Record<string, JsonValue> = {
    ok: true, action: 'screenshot', available: true, capability: shot.capability, session_id: state.id,
    url: exposedUrl, width: shot.width, height: shot.height, mime_type: shot.mimeType,
    annotated: shot.annotated === true, artifact_path: artifactPath !== null ? fileName : null,
    locator, object_handle: objectHandle as unknown as JsonValue,
  };
  if (artifactPath !== null) {
    // The local image reader needs the full path only during this round. Even the unbudgeted receipt is persisted.
    Object.defineProperty(publicOutput, Symbol.for('dstu.browser.screenshotArtifactPath'), { value: artifactPath });
  }
  return publicOutput;
}

export const INSPECTION_HANDLERS: Readonly<Record<string, BrowserToolHandler>> = {
  browser_snapshot: (runtime, { args, initialGeneration }) => {
    const { service, state } = runtime.requireActiveSession();
    return runtime.takeSnapshot(service, state, snapshotArgs(args), initialGeneration);
  },
  browser_screenshot: handleScreenshot,
  browser_extract_content: handleExtractContent,
  browser_observe: handleObserve,
};
