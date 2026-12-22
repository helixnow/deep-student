/**
 * PDF 全文搜索 — 单页匹配纯函数。
 *
 * 文本拼接保留 item 边界：items 直接连接（hasEOL 处补换行折算为空格），
 * pdf.js 常把一个词拆进多个 item，join(' ') 会让 "im"+"portant" 永远搜不到
 * "important"。同时记录每个 item 的偏移，把命中区间映射回 item 内子区间，
 * 供 customTextRenderer 做页内 <mark> 高亮。
 *
 * 从 EnhancedPdfViewer 内联逻辑抽出（2026-08 搜索增量展示改造）：
 * 每扫完一个分块即可发布部分结果，无需等全书扫完。
 *
 * 另含 `createSearchProgressThrottle`（r4）：进度数字的发布节流，
 * 见其注释；viewer 侧接线为后续项。
 */

/**
 * 私有区连字还原：macOS 字体（Georgia / Helvetica Neue 等）生成的 PDF 里，fi / fl 连字
 * 常被 pdf.js 映射到 Apple 旧版私有区码位 U+F001 / U+F002（poppler 能还原、pdf.js 不能），
 * 文本层就会把 "flat" 读成 "\uF002at"——划词翻译 / 引用 / 搜索全跟着错。
 * 一换二会改变长度：搜索与文本层渲染必须对同一份还原后的字符串计算偏移。
 */
const PDF_LIGATURES: Record<string, string> = {
  '\uF001': 'fi',
  '\uF002': 'fl',
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
};
const PDF_LIGATURE_RE = /[\uF001\uF002\uFB00-\uFB06]/g;

export function normalizePdfLigatures(text: string): string {
  return text.replace(PDF_LIGATURE_RE, (ch) => PDF_LIGATURES[ch] ?? ch);
}

/** pdf.js getTextContent() 的最小 item 形状 */
export interface PdfTextItemLike {
  str?: string;
  hasEOL?: boolean;
}

/** 搜索命中落在某个文本 item 内的子区间 */
export interface SearchItemRange {
  /** item.str 内的起始偏移 */
  start: number;
  /** item.str 内的结束偏移（不含） */
  end: number;
  /** 该命中在本页内的序号 */
  matchOrdinal: number;
}

export interface PageSearchMatches {
  /** 文本层顺序的原文及每次匹配的偏移，供可见搜索结果复用。 */
  text: string;
  offsets: number[];
  /** 本页命中次数 */
  matchCount: number;
  /** itemIndex -> 高亮区间列表（无命中时为空 Map） */
  itemRanges: Map<number, SearchItemRange[]>;
}

/**
 * 在一页的文本 items 中查找 query（调用方需先 toLowerCase + trim）。
 */
export function collectPageSearchMatches(
  items: PdfTextItemLike[],
  query: string,
): PageSearchMatches {
  const itemRanges = new Map<number, SearchItemRange[]>();
  const offsets: number[] = [];
  if (!query) return { matchCount: 0, itemRanges, text: '', offsets };

  // 拼接页面文本并记录每个 item 的偏移
  const itemOffsets: { itemIndex: number; start: number; length: number }[] = [];
  let pageText = '';
  items.forEach((item, itemIdx) => {
    const str = typeof item.str === 'string' ? normalizePdfLigatures(item.str) : '';
    itemOffsets.push({ itemIndex: itemIdx, start: pageText.length, length: str.length });
    pageText += str;
    if (item.hasEOL) pageText += '\n';
  });
  // 换行折算为空格（等长替换，偏移不变）：让含空格的短语
  // 也能命中跨行文本（"foo bar" vs "foo\nbar"）
  const lowerText = pageText.toLowerCase().replace(/\n/g, ' ');

  let matchOrdinal = 0;
  let pos = lowerText.indexOf(query);
  while (pos !== -1) {
    // 命中区间 [pos, pos+len) 映射到覆盖的各 item
    const matchEnd = pos + query.length;
    for (const info of itemOffsets) {
      if (info.start >= matchEnd) break;
      const overlapStart = Math.max(pos, info.start);
      const overlapEnd = Math.min(matchEnd, info.start + info.length);
      if (overlapEnd <= overlapStart) continue;
      let ranges = itemRanges.get(info.itemIndex);
      if (!ranges) {
        ranges = [];
        itemRanges.set(info.itemIndex, ranges);
      }
      ranges.push({
        start: overlapStart - info.start,
        end: overlapEnd - info.start,
        matchOrdinal,
      });
    }

    offsets.push(pos);
    matchOrdinal++;
    pos = lowerText.indexOf(query, pos + 1);
  }

  return { matchCount: matchOrdinal, itemRanges, text: pageText, offsets };
}

/** 摘要保留原文大小写，以当前行优先。跨行短语按匹配长度取全。 */
export function pdfSearchExcerpt(text: string, offset: number, length: number) {
  const end = offset + length;
  const before = text.slice(Math.max(0, offset - 14), offset).split('\n').pop() ?? '';
  const after = text.slice(end, end + 48).split('\n')[0];
  return {
    before: before.trimStart(),
    match: text.slice(offset, end).replace(/\n/g, ' '),
    after: after.trimEnd(),
  };
}

// ─── 搜索进度节流（2026-08 r4，viewer 待接线）────────────────────────

export interface SearchProgress {
  /** 已扫描页数 */
  scanned: number;
  /** 总页数 */
  total: number;
}

export interface SearchProgressThrottle {
  /**
   * 每扫完一个分块调用一次。首个分块与末个分块（scanned >= total）
   * 立即发布，其余每 everyNChunks 个分块发布一次。
   */
  report: (progress: SearchProgress) => void;
  /** 强制发布最近一次被抑制的进度（一次性；无待发进度则 no-op）。 */
  flush: () => void;
}

/**
 * 进度发布节流：EnhancedPdfViewer 的搜索按 2 页一个分块扫描，
 * `publishPartial` 目前每个分块都 `setSearchProgress`（约 1087-1088 行），
 * 大文档一次搜索触发数百次仅为进度数字的重渲染。本 helper 把发布频率
 * 降为每 N 个分块一次（默认 5，即约每 10 页刷新一次进度），同时保证：
 *
 * - 首个分块立即发布——进度条不空窗；
 * - 末个分块（scanned >= total）立即发布——终值不丢；
 * - 提前退出路径（出错/取消后仍想展示已扫进度）可调 flush() 补发。
 *
 * 注意本 helper 只管进度数字：命中结果的增量发布（setSearchResults 等）
 * 不受影响，首个命中仍应即时跳转。本卡不改 viewer；接线时在
 * handleSearch 建立 task 处创建实例，将 publishPartial 内的
 * setSearchProgress 换成 throttle.report，错误分支前调 flush。
 */
export function createSearchProgressThrottle(
  publish: (progress: SearchProgress) => void,
  everyNChunks = 5,
): SearchProgressThrottle {
  const interval = Math.max(1, Math.floor(everyNChunks));
  let chunkCount = 0;
  let pending: SearchProgress | null = null;

  return {
    report(progress: SearchProgress) {
      chunkCount++;
      const isFinal = progress.total > 0 && progress.scanned >= progress.total;
      if (chunkCount === 1 || isFinal || chunkCount % interval === 0) {
        pending = null;
        publish(progress);
        return;
      }
      pending = progress;
    },
    flush() {
      if (!pending) return;
      const progress = pending;
      pending = null;
      publish(progress);
    },
  };
}

/**
 * 单步循环步进搜索命中序号（delta = +1 下一个 / -1 上一个）。
 * 总数为 0 时返回 0，避免越界或一次点击跳步。
 */
export function stepSearchMatchIndex(
  currentIndex: number,
  totalMatches: number,
  delta: 1 | -1,
): number {
  if (totalMatches <= 0) return 0;
  const safeCurrent =
    Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < totalMatches
      ? currentIndex
      : 0;
  return (safeCurrent + delta + totalMatches) % totalMatches;
}

/**
 * 渲染单条文本项内的搜索高亮 `<mark>`：
 * 不把「当前命中」状态烤进 HTML（仅输出 `data-match-page` 与 `data-match-ordinal`），
 * 使 `customTextRenderer` 脱离 `currentSearchMatch` 依赖——点击「上一个 / 下一个」
 * 零 TextLayer 重建，仅通过 DOM classList 切换 `.ds-search-mark--current`。
 */
export function renderSearchHighlightedText(
  rawStr: string,
  pageNumber: number,
  ranges: readonly SearchItemRange[] | undefined,
  escapeHtml: (text: string) => string,
): string {
  const str = normalizePdfLigatures(rawStr);
  if (!ranges || ranges.length === 0) return escapeHtml(str);
  let html = '';
  let cursor = 0;
  for (const range of ranges) {
    // 重叠命中（如 "aa" 在 "aaa" 中）只渲染未覆盖部分
    const start = Math.max(range.start, cursor);
    if (range.end <= cursor) continue;
    if (start > cursor) html += escapeHtml(str.slice(cursor, start));
    html += `<mark class="ds-search-mark" data-match-page="${pageNumber}" data-match-ordinal="${range.matchOrdinal}">${escapeHtml(str.slice(start, range.end))}</mark>`;
    cursor = range.end;
  }
  html += escapeHtml(str.slice(cursor));
  return html;
}

/**
 * 在视口内命令式切换当前命中高亮样式 `.ds-search-mark--current`（支持跨多个 text item 的同一命中）。
 * 返回命中的首个 `<mark>` 元素，供平滑居中定位使用；未挂载则返回 null。
 */
export function applyActiveSearchMarkInViewport(
  viewport: ParentNode,
  match: { pageIndex: number; matchIndex: number } | undefined,
): Element | null {
  viewport.querySelectorAll('mark.ds-search-mark--current').forEach((el) => {
    el.classList.remove('ds-search-mark--current');
  });
  if (!match) return null;
  const selector = `mark.ds-search-mark[data-match-page="${match.pageIndex}"][data-match-ordinal="${match.matchIndex}"]`;
  const matchedNodes = viewport.querySelectorAll(selector);
  matchedNodes.forEach((el) => {
    el.classList.add('ds-search-mark--current');
  });
  return matchedNodes[0] ?? null;
}

/** Verify both the page and its short context. Page numbers alone can become stale. */
export function findLibraryPdfHit(
  hits: ReadonlyArray<{ pageIndex: number; text: string; offset: number }>,
  target: { page: number; query: string; snippet: string },
): number {
  const query = target.query.trim().toLowerCase();
  if (!query) return -1;
  const excerpt = normalizePdfLigatures(target.snippet).toLowerCase();
  const at = excerpt.indexOf(query);
  if (at < 0) return -1;
  const fold = (text: string) => text.toLowerCase().replace(/\s/g, '');
  const left = fold(excerpt.slice(0, at).replace(/^…/, ''));
  const right = fold(excerpt.slice(at + query.length).replace(/…$/, ''));
  const needle = fold(query);
  // Nearby words can be identical in separate exercises. Verify the full
  // indexed excerpt and leave an ambiguous location to the document search.
  let found = -1;
  for (const [index, { pageIndex, text, offset }] of hits.entries()) {
    const end = offset + query.length;
    if (pageIndex !== target.page || fold(text.slice(offset, end)) !== needle ||
        !fold(text.slice(Math.max(0, offset - 512), offset)).endsWith(left) ||
        !fold(text.slice(end, end + 512)).startsWith(right)) continue;
    if (found !== -1) return -1;
    found = index;
  }
  return found;
}
