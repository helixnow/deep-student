import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import { canonicalToolName } from './authority-mode.ts';

/** Only screenshot tools can supply an image to the local reader. */
export function isBrowserScreenshotTool(toolName: string): boolean {
  return toolName === 'builtin-browser_screenshot'
    || toolName === 'browser_screenshot'
    || toolName === 'builtin-browser_capture_region'
    || toolName === 'browser_capture_region';
}

function isPack(name: string): boolean {
  return canonicalToolName(name) === 'tool_pack';
}

/** Older filesystem failures may quote the screenshot directory, even in a pack's error sample. */
export function screenshotErrorForModel(name: string, error: string | null): string | null {
  if (!error || !/[\\/]/u.test(error)) return error;
  if (isBrowserScreenshotTool(canonicalToolName(name)) || (isPack(name) && /browser_(?:screenshot|capture_region)/u.test(error))) {
    const code = error.match(/^(?:\[[A-Z_]+\]|ABORTED(?:_BEFORE_DISPATCH)?:)\s*/u)?.[0] ?? '';
    return code + '截图处理失败，请重试。';
  }
  return error;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function screenshotFacts(value: unknown): value is Record<string, unknown> & { latestScreenshot: { path: string } } {
  return record(value) && record(value.latestScreenshot) && typeof value.latestScreenshot.path === 'string';
}

function screenshotFileName(path: string): string | null {
  // A session can be reopened on a different OS. A truncated path may end within a directory.
  return path.endsWith('…') ? null : path.split(/[\\/]/u).pop() || null;
}

function hasScreenshotPreview(name: string, output: Record<string, unknown>): boolean {
  if (output.truncated !== true || typeof output.preview !== 'string') return false;
  return isBrowserScreenshotTool(canonicalToolName(name))
    || ((isPack(name) || canonicalToolName(name) === 'subagent_call')
      && /browser_(?:screenshot|capture_region)|latestScreenshot|artifact_path|waiting_user_reason/u.test(output.preview));
}

/** Keep the original receipt intact for local reads. Old captures can also occur in cancelled and packed results. */
export function screenshotOutputForModel(name: string, output: unknown): unknown {
  const screenshot = isBrowserScreenshotTool(canonicalToolName(name));
  if (!record(output)) return output;
  // JSON previews can stop mid-field. Neither the fragment nor a link back to it is safe to replay.
  if (hasScreenshotPreview(name, output)) return { truncated: true, requiresReread: true };
  const facts = output.host_facts;
  if (!screenshot && !isPack(name) && !screenshotFacts(facts) && !record(output.receipt)) return output;
  const view = { ...output };
  if (screenshotFacts(facts)) {
    const shot = facts.latestScreenshot;
    view.host_facts = { ...facts, latestScreenshot: { ...shot, path: screenshotFileName(shot.path) } };
  }
  if (screenshot && record(view.waiting_user_reason) && typeof view.waiting_user_reason.message === 'string') {
    view.waiting_user_reason = { ...view.waiting_user_reason,
      message: screenshotErrorForModel(name, view.waiting_user_reason.message) };
  }
  if (typeof view.error === 'string') view.error = screenshotErrorForModel(name, view.error);
  if (record(view.receipt)) view.receipt = screenshotOutputForModel(name, view.receipt);
  if (screenshot && record(view.result)) view.result = screenshotOutputForModel(name, view.result);
  if (screenshot && typeof view.artifact_path === 'string') view.artifact_path = screenshotFileName(view.artifact_path);
  if (screenshot && (view.waiting_user === true || view.status === 'waiting_user') && typeof view.message === 'string') {
    view.message = screenshotErrorForModel(name, view.message);
  }
  if (isPack(name) && Array.isArray(view.results)) {
    view.results = view.results.map(item => {
      if (!record(item) || typeof item.tool_name !== 'string') return item;
      return {
        ...item,
        ...('output' in item ? { output: screenshotOutputForModel(item.tool_name, item.output) } : {}),
        ...(typeof item.error === 'string' ? { error: screenshotErrorForModel(item.tool_name, item.error) } : {}),
      };
    });
  }
  return view;
}

/** A workspace receipt can be cut inside a string, before even its type is visible.
 * Follow JSON member names, ignoring brackets and escaped quotes inside text. */
function truncatedCompletion(body: string): string {
  const stack: string[] = [];
  let key = '';
  let type: string | undefined;
  let result = '';
  let copied = 0;
  for (const token of body.matchAll(/"(?:\\.|[^"\\])*(?:"|\\?$)|[{}[\]]/gu)) {
    const value = token[0];
    if (value === '{' || value === '[') stack.push(key);
    else if (value === '}' || value === ']') stack.pop();
    else if (/^\s*:/u.test(body.slice(token.index + value.length))) {
      key = JSON.parse(value);
      continue;
    } else if (key === 'type' && stack.length === 1 && value.endsWith('"') && value.length > 1) {
      type = JSON.parse(value);
    } else if (key === 'path' && stack.length === 3 && stack[1] === 'host_facts' && stack[2] === 'latestScreenshot') {
      let file: string | null;
      try { file = screenshotFileName(JSON.parse(value)); }
      catch { file = null; }
      result += body.slice(copied, token.index) + JSON.stringify(file);
      copied = token.index + value.length;
    }
    key = '';
  }
  return type && type !== 'agent_completion' ? body : result + body.slice(copied);
}

/** Only result messages in the structured workspace feed can be completion envelopes. */
export function workspaceScreenshotsForModel(formatted: string): string {
  const cut = '…[truncated]';
  return formatted.split(/\n(?=来自 [^\n]+?: \[[^\]\n]+\] )/u).map(part => {
    const prefix = part.match(/^来自 [^\n]+?: \[result\] /u)?.[0];
    if (!prefix) return part;
    const body = part.slice(prefix.length).trimEnd();
    if (!body.trimStart().startsWith('{')) return part;
    const suffix = part.slice(prefix.length + body.length);
    if (body.endsWith(cut)) {
      const fragment = body.slice(0, -cut.length);
      try { return prefix + truncatedCompletion(fragment) + cut + suffix; }
      catch { return prefix + cut + suffix; }
    }
    let envelope: unknown;
    try { envelope = JSON.parse(body); }
    catch { return part; }
    if (!record(envelope) || envelope.type !== 'agent_completion' || !screenshotFacts(envelope.host_facts)) return part;
    return prefix + JSON.stringify(screenshotOutputForModel('subagent_call', envelope)) + suffix;
  }).join('\n');
}

/** Old summary and memory fragments can begin inside a filesystem path.
 * Bind the projection to its text, independently of tool authorization. */
export function screenshotTextDigest(text: string): string {
  return sha256HexSync('screenshot-projection-v1\n' + text);
}

export function screenshotProjection(metadata: unknown, text: string): 'legacy' | 'current' | 'changed' {
  if (!record(metadata) || !('screenshotTextDigest' in metadata)) return 'legacy';
  return metadata.screenshotTextDigest === screenshotTextDigest(text) ? 'current' : 'changed';
}

function screenshotResult(name: string, output: unknown): boolean {
  if (isBrowserScreenshotTool(canonicalToolName(name))) return true;
  if (!record(output)) return false;
  if (hasScreenshotPreview(name, output) || screenshotFacts(output.host_facts) || screenshotResult(name, output.receipt)) return true;
  return isPack(name) && Array.isArray(output.results) && output.results.some(item =>
    record(item) && typeof item.tool_name === 'string' && screenshotResult(item.tool_name, item.output));
}

type SourceBlock = { type: string; toolName?: string | null; toolOutput?: unknown };
export function hasScreenshotSource(blocks: Iterable<readonly SourceBlock[]>): boolean {
  for (const batch of blocks) {
    if (batch.some(block => screenshotResult(block.toolName ?? block.type, block.toolOutput))) return true;
  }
  return false;
}

/** A queued fragment can start inside a path. Dates and arithmetic also
 * use slashes, so require an image, a capture directory, or a rooted path. */
export function legacyScreenshotPaths(legacyText: string): Set<string> {
  const paths = new Set<string>();
  // A saved plan can contain a JSON-encoded tool result. Its escaped closing
  // quote is not a directory separator.
  const text = legacyText.replaceAll('\\"', '"');
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}_.@~%+:/\\-]+/gu)) {
    const path = match[0].replace(/[.,:]+$/u, '');
    if (!/[\\/]/u.test(path) || /^(?:https?|runtime):\/\//iu.test(path)) continue;
    if (/browser-screenshots|\.(?:png|jpe?g)\b/iu.test(path)
      || /^(?:[a-z]:[\\/]+|~?\/|\\\\+)[^\\/]+[\\/]/iu.test(path)) paths.add(path.replace(/\\+/gu, '\\'));
  }
  return paths;
}
