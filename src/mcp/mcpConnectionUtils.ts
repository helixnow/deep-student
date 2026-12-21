import i18next from 'i18next';
import { getErrorMessage } from '../utils/errorUtils';

function isZodIssueItem(item: unknown): boolean {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  return (
    typeof record.code === 'string' &&
    (Array.isArray(record.path) ||
      Array.isArray(record.unionErrors) ||
      Array.isArray(record.errors) ||
      typeof record.expected === 'string')
  );
}

function isSerializedZodIssueArray(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.endsWith(']')) return false;

  const candidate = trimmed.startsWith('[')
    ? trimmed
    : trimmed.includes('"code"') && trimmed.includes('[')
      ? trimmed.slice(trimmed.indexOf('['))
      : '';
  if (!candidate.startsWith('[')) return false;

  try {
    const parsed: unknown = JSON.parse(candidate);
    return Array.isArray(parsed) && parsed.length > 0 && parsed.every(isZodIssueItem);
  } catch {
    return false;
  }
}

function isZodValidationError(error: unknown, depth = 0): boolean {
  if (depth > 2 || error == null) return false;
  if (typeof error === 'string') {
    return isSerializedZodIssueArray(error);
  }
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (record.name === 'ZodError') return true;
    if (Array.isArray(record.issues) && record.issues.length > 0 && record.issues.every(isZodIssueItem)) {
      return true;
    }
    if (typeof record.message === 'string' && isSerializedZodIssueArray(record.message)) {
      return true;
    }
    if ('cause' in record && isZodValidationError(record.cause, depth + 1)) {
      return true;
    }
  }
  return false;
}

/**
 * 将 MCP 连接/协议校验错误转为面向用户的可读提示，
 * 避免 `@modelcontextprotocol/sdk` 在收到非 JSON-RPC 2.0 响应时将原始 Zod JSON 数组直接透出到界面。
 */
export function formatMcpConnectionError(error: unknown): string {
  const raw = getErrorMessage(error);
  if (isZodValidationError(error) || isSerializedZodIssueArray(raw)) {
    return i18next.t('mcp:service.invalid_protocol_response', {
      defaultValue: 'Server response is not a valid MCP protocol message. Please check the endpoint URL.',
    });
  }
  return raw;
}

/**
 * 为 `@tauri-apps/plugin-http` 包装按请求隔离的 `AbortController`。
 *
 * `@tauri-apps/plugin-http` 在传入的 `AbortSignal` 上注册 `fetch_cancel` / `fetch_cancel_body`
 * 监听器且请求结束后不会主动移除。MCP `StreamableHTTPClientTransport` 会在多个请求间复用同一个
 * `_abortController`，导致关闭传输层时对已消耗/关闭的资源 ID 批量触发无效取消。
 * 通过每次请求独立的子 `AbortController` 并在请求失败或响应体结束/取消时解绑父信号监听，
 * 阻止陈旧资源 ID 上的取消调用与监听器泄漏。
 */
export function createPerRequestAbortFetch(baseFetch: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const parentSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (!parentSignal) {
      return await baseFetch(input, init);
    }

    const controller = new AbortController();
    let cleaned = false;
    const onParentAbort = () => {
      cleaned = true;
      controller.abort(parentSignal.reason);
    };
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      parentSignal.removeEventListener('abort', onParentAbort);
    };

    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    const requestInit: RequestInit = { ...init, signal: controller.signal };
    let response: Response;
    try {
      response = await baseFetch(input, requestInit);
    } catch (error) {
      cleanup();
      throw error;
    }

    if (!response.body) {
      cleanup();
      return response;
    }

    const rawBody = response.body;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const wrappedBody = new ReadableStream<Uint8Array>({
      start() {
        reader = rawBody.getReader();
      },
      async pull(streamController) {
        if (!reader) {
          cleanup();
          streamController.close();
          return;
        }
        try {
          const { done, value } = await reader.read();
          if (done) {
            cleanup();
            streamController.close();
            return;
          }
          if (value !== undefined) {
            streamController.enqueue(value);
          }
        } catch (error) {
          cleanup();
          streamController.error(error);
        }
      },
      async cancel(reason) {
        cleanup();
        try {
          if (reader) {
            await reader.cancel(reason);
          } else {
            await rawBody.cancel(reason);
          }
        } catch {
          // best-effort cancel
        }
      },
    });

    const wrappedResponse = new Response(wrappedBody, {
      status: response.status,
      statusText: response.statusText,
    });
    Object.defineProperty(wrappedResponse, 'url', { value: response.url, writable: false });
    Object.defineProperty(wrappedResponse, 'headers', { value: response.headers, writable: false });
    const originalClone = wrappedResponse.clone.bind(wrappedResponse);
    Object.defineProperty(wrappedResponse, 'clone', {
      value: () => {
        const cloned = originalClone();
        Object.defineProperty(cloned, 'url', { value: response.url, writable: false });
        Object.defineProperty(cloned, 'headers', { value: response.headers, writable: false });
        return cloned;
      },
    });
    return wrappedResponse;
  }) as typeof fetch;
}

export const isTauriStreamChannelCompatError = (error: unknown): boolean => {
  const msg = getErrorMessage(error).toLowerCase();
  return msg.includes('fetch_read_body') && msg.includes('streamchannel');
};

/** Probe and live traffic must not replay an MCP POST in the browser after a proxy or connection error. */
export function createMcpHttpFetch(transport: typeof fetch): typeof fetch {
  const send = createPerRequestAbortFetch(transport);
  return async (input, init) => {
    try {
      // plugin-http passes the proxy options through to the shell, which resolves each redirect separately.
      const options = { proxy: { bypassLoopback: true }, ...init };
      return await send(input, options);
    } catch (error) {
      if (!isTauriStreamChannelCompatError(error)) throw error;
      return fetch(input, init);
    }
  };
}
