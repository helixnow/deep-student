/**
 * 通用错误处理工具函数
 * 解决前端显示 [object Object] 的问题
 */

import i18n from '../i18n';

export interface StructuredErrorDetails {
  code?: string;
  message?: string;
  detail?: string;
  hint?: string;
  messageKey?: string;
}

export interface UserFacingErrorOptions {
  includeDetails?: boolean;
  includeHint?: boolean;
}

/**
 * 将任意错误对象转换为可读的错误消息字符串
 * @param error 错误对象
 * @returns 格式化的错误消息
 */
export const getErrorMessage = (error: unknown): string => {
  const details = getErrorDetails(error);
  if (details.message || details.detail || details.code) {
    return sanitizeErrorMessage(details.message ?? details.detail ?? details.code ?? '');
  }

  if (error === null || error === undefined) {
    return i18n.t('common:utils.errors.unknown_error_occurred', {
      defaultValue: 'An unknown error occurred',
    });
  }

  try {
    const stringified = JSON.stringify(error);
    if (!stringified || stringified === '{}') {
      return i18n.t('common:utils.errors.unknown_error_occurred', {
        defaultValue: 'An unknown error occurred',
      });
    }
    return sanitizeErrorMessage(stringified);
  } catch {
    return i18n.t('common:utils.errors.unserializable_error', {
      defaultValue: 'An unserializable error occurred',
    });
  }
};

/**
 * 提取后端结构化错误详情。
 * Tauri invoke 失败通常把 JSON 放在 Error.message 中，部分命令则直接返回错误对象。
 */
export const getErrorDetails = (error: unknown): StructuredErrorDetails => {
  const raw = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : undefined;

  if (raw) {
    const parsed = parseStructuredError(raw);
    if (parsed) return parsed;
    return { message: raw };
  }

  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const nested = typeof record.error === 'string'
      ? parseStructuredError(record.error)
      : record.error && typeof record.error === 'object'
        ? getErrorDetails(record.error)
        : undefined;
    const message = typeof record.message === 'string' ? record.message : undefined;
    const detail = typeof record.detail === 'string' ? record.detail : undefined;
    const code = typeof record.code === 'string'
      ? record.code
      : typeof record.errorCode === 'string'
        ? record.errorCode
        : undefined;
    const hint = typeof record.hint === 'string' ? record.hint : undefined;
    const messageKey = typeof record.message_key === 'string'
      ? record.message_key
      : typeof record.messageKey === 'string'
        ? record.messageKey
        : undefined;

    return {
      code: code ?? nested?.code,
      message: message ?? nested?.message,
      detail: detail ?? nested?.detail,
      hint: hint ?? nested?.hint,
      messageKey: messageKey ?? nested?.messageKey,
    };
  }

  return {};
};

function parseStructuredError(raw: string): StructuredErrorDetails | null {
  const text = raw.trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return null;

  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const nested = parsed.error && typeof parsed.error === 'object'
      ? parsed.error as Record<string, unknown>
      : undefined;
    const message = typeof parsed.message === 'string'
      ? parsed.message
      : typeof parsed.detail === 'string'
        ? parsed.detail
        : typeof parsed.error === 'string'
          ? parsed.error
          : undefined;
    const code = typeof parsed.code === 'string'
      ? parsed.code
      : typeof parsed.errorCode === 'string'
        ? parsed.errorCode
        : undefined;
    const hint = typeof parsed.hint === 'string' ? parsed.hint : undefined;
    const messageKey = typeof parsed.message_key === 'string'
      ? parsed.message_key
      : typeof parsed.messageKey === 'string'
        ? parsed.messageKey
        : undefined;

    const details: StructuredErrorDetails = {
      code: code ?? (typeof nested?.code === 'string' ? nested.code : undefined),
      message: message ?? (typeof nested?.message === 'string' ? nested.message : undefined),
      detail: typeof parsed.detail === 'string' ? parsed.detail : undefined,
      hint,
      messageKey,
    };
    return Object.values(details).some((value) => Boolean(value?.trim())) ? details : null;
  } catch {
    return null;
  }
}

/**
 * 将错误转换为稳定的当前语言前缀，并保留可用的后端诊断信息。
 */
export const formatUserFacingError = (
  error: unknown,
  prefixKey: string,
  fallbackPrefix: string,
  options: UserFacingErrorOptions = {},
): string => {
  const { includeDetails = true, includeHint = true } = options;
  const prefix = i18n.t(prefixKey, { defaultValue: fallbackPrefix });
  if (!includeDetails) return prefix;

  const details = getErrorDetails(error);
  const rawMessage = getErrorMessage(error);
  const translatedMessage = details.messageKey
    ? i18n.t(details.messageKey, { defaultValue: '' })
    : '';
  const diagnosticParts = [
    details.code ? `[${details.code}]` : '',
    translatedMessage && translatedMessage !== details.message ? translatedMessage : '',
    rawMessage,
    includeHint && details.hint && details.hint !== rawMessage ? details.hint : '',
  ].filter(Boolean);
  const diagnostic = [...new Set(diagnosticParts)].join(' | ');

  return diagnostic ? `${prefix}: ${diagnostic}` : prefix;
};

/**
 * 格式化错误消息，添加前缀
 * @param prefix 错误前缀
 * @param error 错误对象
 * @returns 格式化的完整错误消息
 */
export const formatErrorMessage = (prefix: string, error: unknown): string => {
  const errorMessage = getErrorMessage(error);
  return `${prefix}: ${errorMessage}`;
};

/**
 * 安全的错误日志记录
 * @param context 上下文信息
 * @param error 错误对象
 */
export const logError = (context: string, error: unknown): void => {
  const errorMessage = getErrorMessage(error);
  console.error(`❌ ${context}:`, errorMessage, error);
};

/**
 * 包装 `formatUserFacingError`，在错误是 thinking_budget 超限时追加降档提示。
 * 用于 chat 发送失败路径（TauriAdapter.ts）等需要用户级错误提示的地方。
 */
export const formatUserFacingErrorWithThinkingBudgetHint = (
  error: unknown,
  prefixKey: string,
  fallbackPrefix: string,
  options: UserFacingErrorOptions = {},
): string => {
  const base = formatUserFacingError(error, prefixKey, fallbackPrefix, options);
  const budgetErr = detectThinkingBudgetError(error);
  if (!budgetErr) return base;
  // 已包含同样提示时不重复追加（防御重复包装）
  if (base.includes(budgetErr.hint)) return base;
  return `${base}\n\n💡 ${budgetErr.hint}`;
};

/**
 * Qwen 思考强度（thinking_budget）错误识别。
 *
 * 当 DashScope / SiliconFlow 拒绝过大的 thinking_budget 时，
 * 错误消息中通常包含 "thinking_budget" 关键字（不同网关措辞不同）：
 * - "thinking_budget must be no more than 16384"
 * - "InvalidParameter: thinking_budget out of range"
 * - "thinking budget exceeds maximum"
 *
 * 本函数识别此类错误并返回一个 i18n 化的降档提示，供 chat 错误处理层
 * 追加到用户可见的错误消息中。
 *
 * 返回 null 表示这不是 thinking_budget 相关错误，调用方无需追加提示。
 */
export function detectThinkingBudgetError(error: unknown): {
  /** 完整的用户可见降档提示（已 i18n） */
  hint: string;
} | null {
  const rawMessage = getErrorMessage(error);
  if (!rawMessage) return null;
  const lower = rawMessage.toLowerCase();
  // 必须同时提到 budget 和某种"超限"信号；避免误匹配普通 thinking 错误
  const mentionsBudget =
    lower.includes('thinking_budget') ||
    lower.includes('thinking budget') ||
    lower.includes('budget_tokens');
  if (!mentionsBudget) return null;
  const mentionsLimit =
    lower.includes('exceed') ||
    lower.includes('invalid') ||
    lower.includes('range') ||
    lower.includes('must be') ||
    lower.includes('maximum') ||
    lower.includes('max') ||
    lower.includes('no more than') ||
    lower.includes('greater than') ||
    lower.includes('400');
  if (!mentionsLimit) return null;
  return {
    hint: i18n.t('chatV2:error.qwen_budget_too_high', {
      defaultValue:
        '当前 Qwen 模型不支持所选的"超高"或"最高"思考强度，请在设置中将思考强度降到"高 (16384)"或更低后重试。',
    }),
  };
}

/**
 * 将错误信息进行路径脱敏，移除编译机/源码绝对路径等敏感信息
 */
function sanitizeErrorMessage(message: string): string {
  let out = message || '';
  if (/^\s*UNSUPPORTED_ON_PLATFORM\s*:/i.test(out)) {
    const detail = out.replace(/^\s*UNSUPPORTED_ON_PLATFORM\s*:\s*/i, '').trim();
    return i18n.t('common:utils.errors.unsupported_on_platform', {
      defaultValue: detail
        ? `当前设备暂不支持此功能（${detail}），请在桌面端使用。`
        : '当前设备暂不支持此功能，请在桌面端使用。',
      detail,
    });
  }
  if (/\bASR_NOT_CONFIGURED\b/i.test(out)) {
    return i18n.t('common:utils.errors.asr_not_configured', {
      defaultValue: '语音转写尚未配置，请在设置中完成语音服务配置后重试。',
    });
  }
  if (/^\s*(?:(?:模型[一二三\d]*\s*)?API\s*请求失败\s*[:：]\s*)?(?:TypeError:\s*)?(?:fetch failed|failed to fetch)\s*$/i.test(out)) {
    return i18n.t('common:utils.errors.network_fetch_failed', {
      defaultValue: '网络连接暂时中断，可点击重试。',
    });
  }
  // 隐藏面向用户的底层实体 ID 与沙箱实现术语（保留可读正文）
  out = out.replace(/\b(?:fld|file)_[A-Za-z0-9_-]{4,}\b/g, '本地资料');
  out = out.replace(/\b(?:macos_seatbelt|seatbelt)\b/gi, '安全沙箱');
  // 1) 脱敏常见的 Cargo/Crates 源码路径（index.crates.io/.../crate-x.y.z/src/...）
  out = out.replace(/\/?[A-Za-z]:?[^\s]*?index\.crates\.io[^\s]*/gi, '[crates-src]');
  // 2) 脱敏常见的用户主目录路径（/Users/<name>/..., C:\\Users\\<name>\\...）
  out = out.replace(/\/?Users\/[^\s/]+\//g, '/Users/[redacted]/');
  out = out.replace(/C:\\Users\\[^\\\s]+\\/gi, 'C:\\Users\\[redacted]\\');
  // 3) 脱敏工作区绝对路径（将很长的绝对路径压缩显示）
  out = out.replace(/\/?[A-Za-z]:?[^\s]*?\.(rs|ts|tsx|js)(?::\d+(?::\d+)?)?/gi, (m) => {
    // 保留文件名与行列号，截断前缀
    const parts = m.split(/\\|\//);
    const last = parts[parts.length - 1];
    return last.startsWith('[crates-src]') ? last : `[path]/${last}`;
  });
  return out;
}
