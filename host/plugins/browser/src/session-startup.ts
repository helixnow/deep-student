import { randomUUID } from 'node:crypto';
import type { BrowserSurfaceCreateOptions, OpenSessionOptions } from '../api.ts';
import { initScriptForSession } from './bridge.ts';
import { bridgeErrorMessage } from './command-result.ts';
import { browserValidation } from './error.ts';
import { BrowserSession } from './session.ts';
import { DEFAULT_HEIGHT, DEFAULT_WIDTH, defaultProfileDir } from './window-policy.ts';

/** Prepare the private session and its matching native window without opening or publishing either. */
export function prepareBrowserSession(options: OpenSessionOptions, activeDir: string, now: Date) {
  let url: URL;
  try { url = new URL(options.url); }
  catch (error) {
    throw browserValidation(`invalid URL: ${error instanceof Error ? error.message : String(error)}`);
  }

  const profileDir = defaultProfileDir(activeDir);
  const sessionId = `bs_${randomUUID()}`;
  const nonce = Buffer.from(randomUUID().replace(/-/g, ''), 'hex').subarray(0, 16);
  const boundScript = initScriptForSession(sessionId, nonce.toString('hex'));
  if (!boundScript.ok) throw browserValidation(bridgeErrorMessage(boundScript.error));

  const session = new BrowserSession(
    sessionId, options.url, profileDir,
    options.fromAgent ? options.chatSessionId ?? null : null,
    options.displayName ?? null, now,
  );
  // The web bridge starts sending frames before the open command returns.
  const createOptions: BrowserSurfaceCreateOptions & { browserSessionId: string } = {
    browserSessionId: sessionId,
    url: url.toString(),
    title: options.displayName ?? 'Browser',
    width: options.width ?? DEFAULT_WIDTH,
    height: options.height ?? DEFAULT_HEIGHT,
    focused: options.focused ?? true,
    profileDir,
    initializationScript: boundScript.value,
    ...(options.headless === true ? { headless: true } : {}),
    ...(options.ephemeral === true ? { ephemeral: true } : {}),
  };
  return { session, nonce, createOptions };
}
