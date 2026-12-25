/**
 * Pure browser policy, URL classification, User-Agent, permission, and download-sanitization helpers.
 *
 * Zero `electron` imports so all security guards can be unit-tested directly under Node/Vitest.
 */
import type { WindowOpenClassifyInput, WindowOpenMode } from './protocol-types.ts';

const DEFAULT_CHROME_FALLBACK_VERSION = '136.0.0.0';
const DIRECT_DOWNLOAD_HASH_FLAG = '__ds_download=1';

const OAUTH_HOST_RE =
  /(?:^|\.)(accounts\.google\.com|login\.microsoftonline\.com|login\.live\.com|appleid\.apple\.com|id\.apple\.com|auth0\.com|okta\.com|onelogin\.com)$/i;
const OAUTH_PATH_RE =
  /(?:^|\/)(oauth2?|authorize|sso|saml|openid|cas\/login|auth\/login|login\/oauth|signin)(?:\/|$|\?)/i;
const OAUTH_QUERY_KEYS = ['redirect_uri', 'client_id', 'response_type', 'code_challenge', 'samlrequest', 'state'];
const STANDARD_FRAME_TARGETS = new Set(['', '_blank', '_self', '_top', '_parent']);

const AGENT_HARD_DENIED_PERMISSIONS: ReadonlySet<string> = new Set([
  'media',
  'display-capture',
  'local-fonts',
]);
const BROWSER_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  'fullscreen',
  'clipboard-sanitized-write',
]);

const WINDOWS_RESERVED_FILENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export const BLOCKED_EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.exe',
  '.dmg',
  '.pkg',
  '.msi',
  '.msp',
  '.msix',
  '.appx',
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.psd1',
  '.sh',
  '.bash',
  '.zsh',
  '.csh',
  '.ksh',
  '.fish',
  '.dll',
  '.sys',
  '.drv',
  '.ocx',
  '.cpl',
  '.so',
  '.dylib',
  '.app',
  '.com',
  '.scr',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.mjs',
  '.cjs',
  '.wsf',
  '.wsh',
  '.jar',
  '.jnlp',
  '.py',
  '.pyc',
  '.pyo',
  '.pyw',
  '.rb',
  '.pl',
  '.php',
  '.crx',
  '.xpi',
  '.wasm',
  '.apk',
  '.ipa',
  '.deb',
  '.rpm',
  '.appimage',
  '.run',
  '.command',
  '.workflow',
  '.action',
  '.applescript',
  '.scpt',
  '.html',
  '.htm',
  '.xhtml',
  '.shtml',
  '.mhtml',
  '.svg',
  '.hta',
  '.chm',
  '.hlp',
  '.lnk',
  '.url',
  '.desktop',
  '.webloc',
  '.reg',
  '.inf',
  '.pif',
  '.scf',
  '.gadget',
  '.iso',
  '.img',
  '.vhd',
  '.vhdx',
]);

/**
 * 构造所有平台与模式统一的原生 Chrome UA（自动同步当前 Electron 内置 Chromium 版本号），
 * 剔除 `Electron/` 与应用名标记，避免伪装 Safari 导致的 UA 与 Sec-CH-UA / TLS 指纹撕裂。
 */
export function buildNativeChromeUserAgent(
  platform: string,
  chromeVersion?: string,
  fallbackUserAgent?: string,
): string {
  let resolvedVersion = typeof chromeVersion === 'string' && chromeVersion.trim() !== '' ? chromeVersion.trim() : '';
  if (resolvedVersion === '' && typeof fallbackUserAgent === 'string') {
    const match = /\bChrome\/([0-9]+(?:\.[0-9]+)*)/.exec(fallbackUserAgent);
    if (match?.[1]) resolvedVersion = match[1];
  }
  if (
    resolvedVersion === '' &&
    typeof process !== 'undefined' &&
    typeof process.versions?.chrome === 'string' &&
    process.versions.chrome !== ''
  ) {
    resolvedVersion = process.versions.chrome;
  }
  if (resolvedVersion === '') {
    resolvedVersion = DEFAULT_CHROME_FALLBACK_VERSION;
  }

  const platformToken =
    platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : platform === 'win32'
        ? 'Windows NT 10.0; Win64; x64'
        : 'X11; Linux x86_64';

  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${resolvedVersion} Safari/537.36`;
}

/**
 * 双模式 `window.open` / `target="_blank"` 分类：
 * - `preserve_opener`：OAuth/SSO 登录弹窗、POST 表单新窗、带窗口特性或具名目标、`about:blank` 空白脚本弹窗，
 *   需保留 `window.opener` 回调能力；
 * - `managed_tab`：普通 `_blank` 链接，先做域名/私网预检再在同会话新开受管 Tab。
 */
export function classifyWindowOpenMode(input: WindowOpenClassifyInput): WindowOpenMode {
  if (input.postBody !== undefined && input.postBody !== null) {
    return 'preserve_opener';
  }
  const trimmedUrl = (input.url ?? '').trim();
  if (trimmedUrl === '' || trimmedUrl.toLowerCase() === 'about:blank') {
    return 'preserve_opener';
  }
  if (typeof input.features === 'string' && input.features.trim() !== '') {
    return 'preserve_opener';
  }
  const frameName = (input.frameName ?? '').trim().toLowerCase();
  if (!STANDARD_FRAME_TARGETS.has(frameName)) {
    return 'preserve_opener';
  }
  try {
    const parsed = new URL(trimmedUrl);
    if (OAUTH_HOST_RE.test(parsed.hostname) || OAUTH_PATH_RE.test(parsed.pathname)) {
      return 'preserve_opener';
    }
    let matchedQuerySignals = 0;
    for (const key of OAUTH_QUERY_KEYS) {
      if (parsed.searchParams.has(key)) matchedQuerySignals += 1;
    }
    if (matchedQuerySignals >= 2 || parsed.searchParams.has('redirect_uri')) {
      return 'preserve_opener';
    }
  } catch {
    return 'managed_tab';
  }
  return 'managed_tab';
}

/**
 * 内置浏览器权限判定：Agent 操控态硬拒 `media`/`display-capture`/`local-fonts`，
 * 仅放行 `fullscreen` 与 `clipboard-sanitized-write`。
 */
export function isBrowserPermissionAllowed(permission: string, agentControlled: boolean): boolean {
  if (agentControlled && AGENT_HARD_DENIED_PERMISSIONS.has(permission)) {
    return false;
  }
  return BROWSER_ALLOWED_PERMISSIONS.has(permission);
}

/** 判断 URL 是否为具有非空主机名的 `http:` / `https:` 地址。 */
export function isHttpOrHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname !== '';
  } catch {
    return false;
  }
}

/** 判断 origin 或 host 字符串是否指向回环主机（localhost / 127.x / ::1）。 */
export function isLoopbackOriginHost(origin: string): boolean {
  try {
    const parsed = new URL(origin.includes('://') ? origin : `http://${origin}`);
    const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || host === '127.0.0.1' || host.startsWith('127.');
  } catch {
    return false;
  }
}

/** 解析带 `#__ds_download=1` 标记的直链下载 URL，剥离内部标记并保留其他 hash 参数。 */
export function extractDirectDownloadUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx < 0) return null;
  const base = trimmed.slice(0, hashIdx);
  const fragment = trimmed.slice(hashIdx + 1);
  if (fragment === DIRECT_DOWNLOAD_HASH_FLAG) {
    return base;
  }
  const parts = fragment.split('&').filter((part) => part !== '');
  if (!parts.includes(DIRECT_DOWNLOAD_HASH_FLAG)) {
    return null;
  }
  const remaining = parts.filter((part) => part !== DIRECT_DOWNLOAD_HASH_FLAG);
  return remaining.length > 0 ? `${base}#${remaining.join('&')}` : base;
}

/** 判断下载文件名是否为高危可执行/脚本扩展名（用于 will-download 落盘前硬拦截）。 */
export function isBlockedExecutableFilename(rawFilename: string): boolean {
  const base = rawFilename.split(/[/\\]/).pop() ?? '';
  const cleaned = base.replace(/[\s.]+$/, '').toLowerCase();
  const dotIdx = cleaned.lastIndexOf('.');
  if (dotIdx <= 0) return false;
  const ext = cleaned.slice(dotIdx);
  return BLOCKED_EXECUTABLE_EXTENSIONS.has(ext);
}

/** 清洗下载文件名：去掉路径分隔符、控制字符、前导点与非法字符，避免路径穿越或平台非法名。 */
export function sanitizeDownloadFilename(rawFilename: string): string {
  const segment = rawFilename.split(/[/\\]/).pop() ?? '';
  let cleaned = '';
  for (let i = 0; i < segment.length; i += 1) {
    const code = segment.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      cleaned += '_';
      continue;
    }
    const ch = segment[i]!;
    if ('<>:"/\\|?*'.includes(ch)) {
      cleaned += '_';
    } else {
      cleaned += ch;
    }
  }
  cleaned = cleaned.replace(/^\.+/, '').replace(/[\s.]+$/, '').replace(/\s+/g, '_');
  if (cleaned === '' || cleaned === '.' || cleaned === '..') {
    return 'download';
  }
  if (WINDOWS_RESERVED_FILENAME_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  if (cleaned.length > 120) {
    const dotIdx = cleaned.lastIndexOf('.');
    const ext = dotIdx > 0 && cleaned.length - dotIdx <= 16 ? cleaned.slice(dotIdx) : '';
    const stem = cleaned.slice(0, 120 - ext.length).replace(/[\s.]+$/, '');
    cleaned = (stem || 'download') + ext;
  }
  return cleaned;
}
