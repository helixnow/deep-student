/**
 * Legacy AX-lite DOM bridge envelope parsing, synchronous page eval script builders,
 * scroll-option translation, and file-input payload extractors.
 *
 * Pure module with zero `electron` imports.
 */
import {
  BRIDGE_GLOBAL,
  BrowserBridgeError,
  type BrowserBase64FilePayload,
} from './protocol-types.ts';

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Rust `Duration` 的 Debug 输出（`3s`、`1.5s`、`100ms`）。 */
export function durationDebug(milliseconds: number): string {
  if (milliseconds >= 1_000) return `${milliseconds / 1_000}s`;
  return `${milliseconds}ms`;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

/**
 * `bridge.rs::parse_bridge_json` + `BridgeEnvelope::into_result`。
 * WebView2/WKWebView 对字符串结果会再编码一层，因此字符串结果要解套一次。
 */
export function parseBridgeEnvelope(raw: unknown): unknown {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? null);
  const trimmed = text.trim();
  if (trimmed === '') throw new Error('invalid JSON from bridge: empty script result');

  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(`invalid JSON from bridge: ${messageOf(error)}; raw=${truncate(trimmed, 200)}`);
  }
  if (typeof value === 'string') {
    const nested = value;
    try {
      value = JSON.parse(nested);
    } catch (error) {
      throw new Error(
        `invalid JSON from bridge: nested string parse: ${messageOf(error)}; inner=${truncate(nested, 200)}`,
      );
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('invalid JSON from bridge: expected an envelope object');
  }
  const envelope = value as Record<string, unknown>;
  if (typeof envelope.ok !== 'boolean') {
    throw new Error("invalid JSON from bridge: missing boolean field 'ok'");
  }
  if (envelope.ok) return envelope.data ?? null;

  const body = envelope.error;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('bridge error UNKNOWN: bridge returned ok=false without error');
  }
  const record = body as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code : 'UNKNOWN';
  const message =
    typeof record.message === 'string' ? record.message : 'bridge returned ok=false without error';
  if (typeof record.code === 'string' && typeof record.message === 'string') {
    // Rust Option<Value>: absent and null are None; false/0/empty and nested values are Some.
    throw new BrowserBridgeError({
      code,
      message,
      ...(record.details == null ? {} : { details: record.details }),
    });
  }
  throw new Error(`bridge error ${code}: ${message}`);
}

/** 将 `browser.scroll` 的 `{ direction, amount, ref }` 参数转换为 `ax-lite` 桥脚本期望的 `{ to | dx | dy, ref }`。 */
export function translateAxLiteScrollOptions(options: {
  direction: string | null;
  amount: number | null;
  ref: string | null;
}): { to?: 'top' | 'bottom'; dx?: number; dy?: number; ref?: string } {
  const direction = (options.direction ?? 'down').trim().toLowerCase();
  const amount =
    typeof options.amount === 'number' && Number.isFinite(options.amount)
      ? Math.abs(options.amount)
      : 480;
  const refPart = typeof options.ref === 'string' && options.ref !== '' ? { ref: options.ref } : {};
  if (direction === 'top') return { to: 'top', ...refPart };
  if (direction === 'bottom') return { to: 'bottom', ...refPart };
  if (direction === 'up') return { dx: 0, dy: -amount, ...refPart };
  if (direction === 'left') return { dx: -amount, dy: 0, ...refPart };
  if (direction === 'right') return { dx: amount, dy: 0, ...refPart };
  return { dx: 0, dy: amount, ...refPart };
}

function buildBridgeEnvelopeScript(
  methodName: string,
  missingMessage: string,
  invocationBody: string,
): string {
  return `(function(){
  try {
    var b = window.${BRIDGE_GLOBAL};
    if (!b || typeof b.${methodName} !== 'function') {
      return JSON.stringify({
        ok:false, v:1, epoch:0,
        error:{code:'NOT_READY', message:'${missingMessage}'}
      });
    }
    ${invocationBody}
  } catch (e) {
    return JSON.stringify({
      ok:false, v:1, epoch:0,
      error:{code:'EVAL_THROW', message: String(e && e.message || e)}
    });
  }
})()`;
}

/** `bridge.rs::call_script`（同步方法；Promise 结果视为桥实现错误）。 */
export function buildCallScript(method: string, argsJson: string): string {
  return buildBridgeEnvelopeScript(
    method,
    `${BRIDGE_GLOBAL} missing or ${method} not a function`,
    `var result = b.${method}(${argsJson});
    if (result && typeof result.then === 'function') {
      throw new Error('async bridge methods are not supported in sync eval path');
    }
    return JSON.stringify(result);`,
  );
}

/** `bridge.rs::BridgeClient::type_text` 的多位置参数脚本。 */
export function buildTypeScript(argsJson: string): string {
  return buildBridgeEnvelopeScript(
    'type',
    'bridge type missing',
    `var args = ${argsJson};
    var result = b.type(args[0], args[1], args[2] || {});
    return JSON.stringify(result);`,
  );
}

/** `bridge.rs::BridgeClient::set_input_files` 的多位置参数脚本。 */
export function buildSetInputFilesScript(argsJson: string): string {
  return buildBridgeEnvelopeScript(
    'setInputFiles',
    'bridge setInputFiles missing',
    `var args = ${argsJson};
    return JSON.stringify(b.setInputFiles(args[0], args[1]));`,
  );
}

/** 从 `setInputFiles` 入参提取纯文件路径数组；非路径列表返回 null。 */
export function extractCanonicalFilePaths(files: unknown): string[] | null {
  if (!Array.isArray(files) || files.length === 0) return null;
  const paths: string[] = [];
  for (const item of files) {
    if (typeof item === 'string' && item.trim() !== '') {
      paths.push(item);
      continue;
    }
    if (typeof item === 'object' && item !== null) {
      const candidate = (item as { path?: unknown }).path;
      if (typeof candidate === 'string' && candidate.trim() !== '') {
        paths.push(candidate);
        continue;
      }
    }
    return null;
  }
  return paths;
}

/** 从 `setInputFiles` 入参提取 base64 文件载荷数组；形状不符返回 null。 */
export function extractBase64FilePayloads(files: unknown): BrowserBase64FilePayload[] | null {
  if (!Array.isArray(files) || files.length === 0) return null;
  const payloads: BrowserBase64FilePayload[] = [];
  for (const item of files) {
    if (typeof item !== 'object' || item === null) return null;
    const record = item as { name?: unknown; base64?: unknown; mimeType?: unknown; lastModified?: unknown };
    if (typeof record.name !== 'string' || typeof record.base64 !== 'string') return null;
    payloads.push({
      name: record.name,
      base64: record.base64,
      ...(typeof record.mimeType === 'string' && record.mimeType !== '' ? { mimeType: record.mimeType } : {}),
      ...(typeof record.lastModified === 'number' && Number.isFinite(record.lastModified)
        ? { lastModified: record.lastModified }
        : {}),
    });
  }
  return payloads;
}
