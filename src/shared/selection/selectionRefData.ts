/** 写入和读取同一份选区快照时，共用来源种类。 */
const selectionSourceKinds = ['pdf', 'epub', 'document', 'translation', 'message', 'mindmap', 'note'] as const;

export type SelectionSourceKind = typeof selectionSourceKinds[number];

export interface SelectedPdfPagesContextSnapshot {
  sourceId: string;
  sourceName: string;
  locator: string;
  pages?: number[];
  text: string;
}

export function isSelectionSourceKind(value: unknown): value is SelectionSourceKind {
  return selectionSourceKinds.some(kind => kind === value);
}

/**
 * 选区快照数据（存进 Resource.data 的 JSON）。
 */
export interface SelectionRefData {
  /** 选区文本（导图面为节点 + 子树大纲文本） */
  text: string;
  source: {
    kind: SelectionSourceKind;
    /** A page bundle includes headings and citation hints and must not be saved as a verbatim quote. */
    pagesContext?: boolean;
    /** Selected pages in reading order. Intervening pages are never implicitly included. */
    pages?: number[];
    /** 源资源 id（pdf/note/mindmap），用于回链跳转与 agent 工具回读 */
    sourceId?: string;
    /** 定位符：'page:N' / 导图节点 id / 笔记 section 等 */
    locator?: string;
    /** Exact PDF region, note block, or source-table range. Part of the immutable selection identity. */
    anchorUri?: string;
    /** 来源显示名（文档名 / 导图标题 / 会话标题） */
    title?: string;
    /** kind=message 时的消息 id */
    messageId?: string;
  };
}

/** Compact a sorted selection without inventing pages between non-adjacent ranges. */
export function formatPageList(pages: readonly number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    const start = pages[i];
    while (i + 1 < pages.length && pages[i + 1] === pages[i] + 1) i++;
    parts.push(start === pages[i] ? String(start) : `${start}-${pages[i]}`);
  }
  return parts.join(',');
}
