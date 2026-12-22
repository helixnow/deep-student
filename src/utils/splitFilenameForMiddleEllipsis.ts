// 只移动完整字素，中文、组合音标和 emoji 的末尾都能辨认。
const segmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

function lastCharacters(text: string, count: number): string {
  if (!segmenter) return Array.from(text).slice(-count).join('');
  const segments = segmenter.segment(text);
  let index = text.length;
  for (let i = 0; index > 0 && i < count; i++) {
    index = segments.containing(index - 1)?.index ?? 0;
  }
  return text.slice(index);
}

const MIDDLE_ELLIPSIS_EXT_RE = /^(.*?)(\.[a-zA-Z0-9]{1,8})$/;
const MIDDLE_ELLIPSIS_TAIL_NUM_RE = /([_-]?v?\d{1,4})$/i;

/**
 * 将长文件名拆分为可中间省略的「前缀 + 保留尾段（尾号/版本 + 扩展名）」，
 * 避免拍题 `_01.jpg`/`_02.jpg` 与论文 `v1.pdf`/`v3.pdf` 在窄列下被尾部截断后撞脸。
 */
export function splitFilenameForMiddleEllipsis(
  name: string,
): { head: string; tail: string } | null {
  const trimmed = name.trim();
  if (trimmed.length < 14) return null;

  const extMatch = MIDDLE_ELLIPSIS_EXT_RE.exec(trimmed);
  if (extMatch) {
    const stem = extMatch[1];
    const ext = extMatch[2];
    if (stem.length < 6) return null;
    const suffixMatch = MIDDLE_ELLIPSIS_TAIL_NUM_RE.exec(stem);
    const tailStem =
      suffixMatch && suffixMatch[1].length <= 6 && stem.length - suffixMatch[1].length >= 4
        ? suffixMatch[1]
        : lastCharacters(stem, Math.min(4, Math.max(2, Math.floor(stem.length / 3))));
    const tail = `${tailStem}${ext}`;
    const head = trimmed.slice(0, trimmed.length - tail.length);
    if (head.length < 4 || tail.length < 2) return null;
    return { head, tail };
  }

  const noExtSuffix = /([_-]v?\d{1,4}| v\d{1,4})$/i.exec(trimmed);
  if (noExtSuffix && trimmed.length - noExtSuffix[1].length >= 6) {
    const tail = noExtSuffix[1];
    const head = trimmed.slice(0, trimmed.length - tail.length);
    return { head, tail };
  }

  // Keep short, delimited version names intact (e.g. -终稿, _final).
  const tail = /[-_][\p{L}\p{M}]{1,5}$/u.exec(trimmed)?.[0] ?? lastCharacters(trimmed, 4);
  const head = trimmed.slice(0, -tail.length);
  return head ? { head, tail } : null;
}
