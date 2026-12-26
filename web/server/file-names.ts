import { posix } from 'node:path';
import { componentProblem } from '../../host/platform/files/path.ts';

const MAX_NAME_BYTES = 200;

function trimFileNameEnd(name: string): string {
  let end = name.length;
  while (end > 0 && '. '.includes(name[end - 1]!)) end -= 1;
  return name.slice(0, end);
}

// 浏览器与服务器可能运行在不同系统上，落盘名与下载备用名统一按更严格的组件规则判定。
function portableOr(name: string, fallback: string): string {
  return name && componentProblem(name, 'win32') === null ? name : fallback;
}

function boundedFileName(rawName: string): string {
  // 统一分隔符后按 POSIX 取末段，避免 Windows 把标题开头的单字母标签当作盘符。
  const leaf = posix.basename(rawName.trim().replaceAll('\\', '/'));
  const base = trimFileNameEnd(leaf.replace(/[\p{Cc}<>:"|?*]/gu, '_')) || 'file.bin';
  const portable = portableOr(base, `_${base}`);

  // 先给扩展名留出空间，Buffer.write 不会写入半个 UTF-8 码点。
  const suffix = posix.extname(portable);
  const extension = Buffer.byteLength(suffix) < MAX_NAME_BYTES ? suffix : '';
  const stem = portable.slice(0, portable.length - extension.length);
  const bytes = Buffer.alloc(MAX_NAME_BYTES);
  const written = bytes.write(stem, 0, MAX_NAME_BYTES - Buffer.byteLength(extension));
  const end = written + bytes.write(extension, written);
  const clipped = bytes.toString('utf8', 0, end);
  return portableOr(trimFileNameEnd(clipped), 'file.bin');
}

/** 上传与导出均从同一个最终文件名派生，下载时无需再次解析路径。 */
export function prepareWebFileName(rawName: string): { fileName: string; contentDisposition: string } {
  const fileName = boundedFileName(rawName);
  const { name, ext } = posix.parse(fileName.replace(/[^\x20-\x7e]|["\\]/g, '_'));
  const stem = name.replace(/_+/g, '_').replace(/^_|_$/g, '');
  const ascii = portableOr(/[a-z0-9]/i.test(stem) ? stem + ext : '', `deep-student-export${ext}`);
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return { fileName, contentDisposition: `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}` };
}
