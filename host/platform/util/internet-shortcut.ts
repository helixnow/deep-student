import { posix } from './path.ts';

export interface InternetShortcut {
  title: string;
  url: string;
}

/** Read the URL from the InternetShortcut section of a Windows web bookmark. */
export function parseInternetShortcut(fileName: string, bytes: Uint8Array): InternetShortcut | null {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  const lines = new TextDecoder(encoding).decode(bytes).split(/\r?\n/);
  let inShortcut = false;
  let url: string | undefined;
  let title: string | undefined;
  for (const line of lines) {
    const section = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (section) inShortcut = section[1]?.toLowerCase() === 'internetshortcut';
    if (!inShortcut) continue;
    const entry = /^\s*(URL|Title)\s*=\s*(.*?)\s*$/i.exec(line);
    if (!entry?.[2]) continue;
    const value = entry[2].replace(/^(["'])(.*)\1$/, '$2');
    if (entry[1]?.toLowerCase() === 'url') url ??= value;
    else title ??= value;
  }
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    return { title: title || posix.basename(fileName, posix.extname(fileName)), url: parsed.href };
  } catch {
    return null;
  }
}

export function extractInternetShortcutText(fileName: string, bytes: Uint8Array): string {
  const shortcut = parseInternetShortcut(fileName, bytes);
  if (!shortcut) throw new Error('快捷方式缺少有效的网页链接');
  return [shortcut.title, shortcut.url].filter(Boolean).join('\n');
}
