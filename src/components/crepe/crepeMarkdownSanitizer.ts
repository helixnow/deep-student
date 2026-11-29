/**
 * Crepe Markdown 纯函数清洗工具
 *
 * 负责：
 * 1. IME 空段落零宽占位符（U+200B）的剔除，避免序列化或隐藏保存时污染笔记；
 * 2. 初始化前规范化历史遗留的 asset:// URL（双重编码、双斜杠、绝对 notes_assets 路径还原为相对路径）。
 */

/**
 * IME 空段落占位（见 CrepeEditor handleCompositionStart）：
 * 桌面 WebView 下空 textblock + IME 合成会走慢路径，合成开始时插入零宽空格占位、合成结束再清理。
 * Android 不启用：软键盘几乎每个词都会开合成，compositionstart 时改文档会与 ProseMirror 的
 * DOM 观察/输入法合成区打架（重复字、丢字、光标跳），且占位清理在选区移走时会漏删。
 */
export const IME_PLACEHOLDER_ZWS = '\u200b';

/**
 * 剔除 Markdown 中残留的 IME 零宽占位字符。
 */
export function stripImePlaceholder(markdown: string): string {
  if (!markdown || !markdown.includes(IME_PLACEHOLDER_ZWS)) return markdown;
  return markdown.split(IME_PLACEHOLDER_ZWS).join('');
}

/**
 * 预处理传给 Crepe 的 Markdown 中的 `asset://` URL：
 * - 保持 `notes_assets/...` 相对路径原样，交由 ImageBlock.proxyDomURL 在渲染期转换；
 * - 修复历史双重编码（`%2F` / `%5C`）；
 * - 修复 `asset://localhost//...` 多余斜杠；
 * - 将历史绝对 `asset://localhost/.../notes_assets/...` 还原为相对 `notes_assets/...` 路径，
 *   避免数据空间目录差异导致后端安全校验拒绝访问。
 */
export function sanitizeAssetUrlsForCrepe(markdown: string): string {
  if (!markdown || !markdown.includes('asset://')) {
    return markdown;
  }

  return markdown.replace(/(asset:\/\/[^)\s]+)/g, (match) => {
    let fixed = match;

    // 1. 修复双重编码问题
    if (/%2f|%5c/i.test(fixed)) {
      fixed = fixed
        .replace(/%2F/gi, '/')
        .replace(/%5C/gi, '/');
    }

    // 2. 修复双斜杠问题（asset://localhost//Users -> asset://localhost/Users）
    fixed = fixed.replace(/^(asset:\/\/localhost)\/+/, '$1/');

    // 3. 历史兼容：将绝对 asset://.../notes_assets/... 还原成相对路径
    const notesAssetsMatch = fixed.match(
      /^(?:asset|tauri):\/\/localhost\/.*?(notes_assets\/[^)\s"']+)$/i,
    );
    if (notesAssetsMatch?.[1]) {
      fixed = notesAssetsMatch[1];
    }

    return fixed;
  });
}

/**
 * 将独立成行的单行 `$$...$$` 公式规范化为多行块级 math 语法（`$$\n...\n$$`）：
 * remark-math 默认把单行 `$$expr$$` 识别为 inlineMath（左对齐行内公式），
 * 展开为标准多行块级形式后，Milkdown Crepe 内置的 LaTeX 块插件即可按
 * KaTeX `displayMode: true`（`.katex-display`）居中渲染。
 *
 * 跳过围栏代码块（``` / ~~~）、已有的多行 `$$` 块，以及含正文混排或多个 `$$` 片段的行。
 */
export function normalizeSingleLineDisplayMath(markdown: string): string {
  if (!markdown || !markdown.includes('$$')) return markdown;

  const lineEnding = markdown.includes('\r\n') ? '\r\n' : '\n';
  const lines = markdown.split(/\r?\n/);
  let changed = false;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let inMathFence = false;

  const out: string[] = [];

  for (const line of lines) {
    const strippedQuote = line.replace(/^[ \t]*(?:>[ \t]*)*/, '');
    const strippedTrimmed = strippedQuote.trim();

    if (fenceChar !== null) {
      out.push(line);
      const closeMatch = strippedTrimmed.match(/^(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const openFence = strippedTrimmed.match(/^(`{3,}|~{3,})(.*)$/);
    if (openFence && !inMathFence) {
      const char = openFence[1][0] as '`' | '~';
      const infoString = openFence[2] ?? '';
      // CommonMark §4.5: 反引号围栏的信息串不能包含反引号，避免行首内联代码（如 ```foo```）锁死围栏状态。
      if (char === '~' || !infoString.includes('`')) {
        fenceChar = char;
        fenceLen = openFence[1].length;
        out.push(line);
        continue;
      }
    }

    if (strippedTrimmed === '$$') {
      inMathFence = !inMathFence;
      out.push(line);
      continue;
    }

    if (!inMathFence) {
      const singleLineMatch = line.match(/^([ \t]*(?:>[ \t]*)*)\$\$(.+?)\$\$[ \t]*$/);
      if (singleLineMatch) {
        const prefix = singleLineMatch[1] ?? '';
        const expr = singleLineMatch[2].trim();
        if (expr.length > 0 && !expr.includes('$$')) {
          changed = true;
          out.push(`${prefix}$$`, `${prefix}${expr}`, `${prefix}$$`);
          continue;
        }
      }
    }

    out.push(line);
  }

  return changed ? out.join(lineEnding) : markdown;
}
