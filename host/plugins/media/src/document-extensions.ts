import { rustTrim } from '../../../platform/util/portable.ts';

export const PLAIN_TEXT_CODE_EXTENSIONS: readonly string[] = [
  'py', 'pyw', 'ipynb', 'rs', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'java', 'c', 'cpp',
  'cc', 'cxx', 'h', 'hpp', 'hh', 'cs', 'go', 'rb', 'php', 'swift', 'kt', 'kts', 'scala',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
  'sql', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'env', 'log',
  'tex', 'bib', 'rst', 'adoc',
  'vue', 'svelte', 'astro',
  'lua', 'pl', 'pm', 'r', 'jl', 'dart',
  'gradle', 'cmake', 'makefile', 'mk', 'dockerfile', 'gitignore', 'editorconfig',
  'proto', 'graphql', 'gql', 'prisma', 'sol',
  'asm', 's', 'vb', 'fs', 'fsx', 'ex', 'exs', 'erl', 'hrl', 'clj', 'cljs', 'hs', 'elm',
  'nim', 'zig',
];

/** ★ 代码/纯文本扩展名（与前端 `ATTACHMENT_CODE_TEXT_EXTENSIONS` 同一清单） */
export function isPlainTextCodeExtension(ext: string): boolean {
  return PLAIN_TEXT_CODE_EXTENSIONS.includes(ext.trim().toLowerCase());
}

const ZIP_LIKE_EXTENSIONS: readonly string[] = [
  'zip', 'docx', 'xlsx', 'pptx', 'xlsb',
  'odt', 'odp', 'odg', 'ods', 'epub',
  'jar', 'war', 'ear', 'apk',
  'cbz', 'kmz', 'xpi', 'crx', 'aar', 'appx', 'msix', 'nupkg',
];

/** ★ 嵌套 ZIP 检测：扩展名是否属于 ZIP 容器格式。 */
export function isZipLikeExtension(entryName: string): boolean {
  const lower = entryName.toLowerCase();
  return ZIP_LIKE_EXTENSIONS.some(extension => lower.endsWith(`.${extension}`));
}

/** Rust `Path::extension()` on a file name (leading dot alone is not an extension). */
export function pathExtension(fileName: string): string | null {
  const base = fileName.slice(fileName.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  return base.slice(dot + 1);
}

/** Select the byte parser before fetching a document's contents. */
export function documentTextFormat(fileName: string) {
  const extension = pathExtension(fileName)?.toLowerCase();
  switch (extension) {
    case 'docx': case 'pdf': case 'rtf': case 'xlsx': case 'xls': case 'xlsb': case 'ods':
    case 'pptx': case 'epub': case 'doc': case 'ppt': case 'url': case 'csv': case 'json': case 'xml':
      return extension;
    case 'html': case 'htm': return 'html';
    case 'srt': case 'vtt': return 'subtitle';
    case 'txt': case 'md': case 'mdx': case 'markdown': return 'text';
    default:
      // Code files also include dotfiles and bare names such as Makefile.
      return isPlainTextCodeExtension(extension ?? rustTrim(fileName).replace(/^\.+/, '')) ? 'text' : null;
  }
}
