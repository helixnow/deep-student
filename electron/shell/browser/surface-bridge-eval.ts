/**
 * Electron screenshot fallback / image resizing and legacy AX-lite page-bridge script evaluation.
 */
import { nativeImage, type NativeImage, type WebContents } from 'electron';
import type { CdpImageResizeResult } from '../browser-cdp.ts';
import {
  buildCallScript,
  durationDebug,
  messageOf,
  parseBridgeEnvelope,
} from './bridge-protocol.ts';
import {
  DEFAULT_READY_TIMEOUT_MS,
  type BrowserScreenshotResult,
} from './protocol-types.ts';
import type { TabState } from './tab-types.ts';

/** 截图空图重试：3 次 × 100ms，覆盖导航刚完成/合成器繁忙的短暂空帧。 */
const SCREENSHOT_ATTEMPTS = 3;
const SCREENSHOT_RETRY_MS = 100;

export function resizeCapturedImage(
  buffer: Buffer,
  mimeType: 'image/png' | 'image/jpeg',
  maxWidth: number,
  quality: number,
): CdpImageResizeResult {
  let image = nativeImage.createFromBuffer(buffer);
  if (image.isEmpty()) {
    return {
      dataBase64: buffer.toString('base64'),
      width: 0,
      height: 0,
      mimeType,
    };
  }
  const originalSize = image.getSize();
  if (maxWidth > 0 && originalSize.width > maxWidth) {
    image = image.resize({ width: maxWidth });
  }
  const size = image.getSize();
  const encoded =
    mimeType === 'image/png'
      ? image.toPNG()
      : image.toJPEG(Math.max(1, Math.min(100, Math.round(quality))));
  return {
    dataBase64: encoded.toString('base64'),
    width: size.width,
    height: size.height,
    mimeType,
  };
}

/**
 * `capturePage()` 在页面刚导航完成或合成器负载高时可能短暂返回空图；
 * 重试仍为空才按 `PLATFORM_API_UNAVAILABLE` 处理，绝不用 DOM 快照冒充。
 */
export async function captureWebContentsWithRetry(
  contents: WebContents,
): Promise<BrowserScreenshotResult> {
  for (let attempt = 1; attempt <= SCREENSHOT_ATTEMPTS; attempt += 1) {
    let image: NativeImage;
    try {
      image = await contents.capturePage();
    } catch (error) {
      throw new Error(`failed to capture browser-content screenshot: ${messageOf(error)}`);
    }
    if (!image.isEmpty()) {
      const size = image.getSize();
      return {
        available: true,
        capability: 'browser_visible_webview_screenshot',
        mimeType: 'image/png',
        dataBase64: image.toPNG().toString('base64'),
        width: size.width,
        height: size.height,
      };
    }
    if (attempt < SCREENSHOT_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, SCREENSHOT_RETRY_MS));
    }
  }
  return {
    available: false,
    capability: 'browser_visible_webview_screenshot',
    reasonCode: 'PLATFORM_API_UNAVAILABLE',
    reason: 'browser-content surface has no visible pixels',
  };
}

export async function evalBridgeScript(
  contents: WebContents,
  script: string,
  timeoutMs: number,
): Promise<unknown> {
  let evaluation: Promise<{ outcome: 'value'; value: unknown } | { outcome: 'error'; error: unknown }>;
  try {
    evaluation = contents.executeJavaScript(script).then(
      (value: unknown) => ({ outcome: 'value' as const, value }),
      (error: unknown) => ({ outcome: 'error' as const, error }),
    );
  } catch (error) {
    throw new Error(`eval failed: ${messageOf(error)}`);
  }

  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`bridge call timed out after ${durationDebug(timeoutMs)}`));
    }, timeoutMs);
  });
  try {
    const settled = await Promise.race([evaluation, timeout]);
    if (settled.outcome === 'error') throw new Error(`eval failed: ${messageOf(settled.error)}`);
    return parseBridgeEnvelope(settled.value);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function evalBridgeScriptWithReadyRetry(
  getActiveTab: (error?: string) => TabState,
  script: string,
  timeoutMs: number,
): Promise<unknown> {
  const retryDeadline = Date.now() + Math.min(timeoutMs, DEFAULT_READY_TIMEOUT_MS);
  for (;;) {
    try {
      const contents = getActiveTab('webview not found: browser-content').webContents;
      return await evalBridgeScript(contents, script, timeoutMs);
    } catch (error) {
      const msg = messageOf(error);
      const tab = getActiveTab('webview not found: browser-content');
      const stillLoading =
        tab.pendingLoad !== null ||
        (!tab.webContents.isDestroyed() && tab.webContents.isLoading());
      if (msg.includes('bridge error NOT_READY:') && stillLoading && Date.now() < retryDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        continue;
      }
      throw error;
    }
  }
}

export async function callAxLiteBridge(
  getActiveTab: (error?: string) => TabState,
  log: (message: string) => void,
  method: string,
  argsJson: string,
  timeoutMs: number,
): Promise<unknown> {
  const script = buildCallScript(method, argsJson);
  try {
    return await evalBridgeScriptWithReadyRetry(getActiveTab, script, timeoutMs);
  } catch (error) {
    log(`[browser.bridge] bridge call failed method=${method} error=${messageOf(error)}`);
    throw error;
  }
}
