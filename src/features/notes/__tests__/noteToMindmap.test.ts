import { describe, expect, it, vi } from 'vitest';
import { createMindMap } from '@/features/mindmap/api/mindmapApi';
import type { MindMapDocument, MindMapNode } from '@/features/mindmap/types';
import { collectMindMapAnchorEdgeInputs } from '@/features/mindmap/utils/excerptIngest';
import { getNodeExcerptMetaMap } from '@/features/mindmap/utils/nodeAnchors';
import * as pasteMarkdown from '@/features/mindmap/utils/pasteMarkdown';
import { buildMindmapFromNoteMarkdown, generateMindmapFromNote } from '../noteToMindmap';

vi.mock('@/dstu/api/folderApi', () => ({
  getFolderTree: async () => ({
    ok: true,
    value: [{ folder: { id: 'folder-1' }, items: [{ itemId: 'note-1' }], children: [] }],
  }),
}));
vi.mock('@/features/mindmap/api/mindmapApi', () => ({
  createMindMap: vi.fn(async () => ({ id: 'map-1' })),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/events/app', () => ({
  APP_EVENTS: { NAVIGATE_TO_VIEW: 'navigate' },
  dispatchAppEvent: vi.fn(),
}));

const source = { kind: 'note', resourceId: 'note-1', label: '线代' } as const;
const markdown = '# 行列式\n- 性质\n- 例题';

const outline = (chapters: number, concepts: number, points: number) => Array.from({ length: chapters }, (_, c) => [
  `- 第 ${c + 1} 章`,
  ...Array.from({ length: concepts }, (_, k) => [
    `  - 概念 ${c + 1}.${k + 1}`,
    ...Array.from({ length: points }, (_, p) => `    - 结论 ${c + 1}.${k + 1}.${p + 1}`),
  ]).flat(),
]).flat().join('\n');

describe('buildMindmapFromNoteMarkdown', () => {
  it('多个顶级条目以笔记标题为根；单个顶级条目自身作根', () => {
    expect(buildMindmapFromNoteMarkdown('- 行列式\n  - 性质\n- 矩阵', '线代')?.root).toMatchObject({
      id: 'root', text: '线代', children: [{ text: '行列式' }, { text: '矩阵' }],
    });
    expect(buildMindmapFromNoteMarkdown('## 进程调度\n- FCFS\n- RR', '笔记')?.root).toMatchObject({
      id: 'root', text: '进程调度', children: [{ text: 'FCFS' }, { text: 'RR' }],
    });
  });

  it('单根保留公式与代码备注，仅根节点记录笔记出处', () => {
    const code = '```py\n# 示例\nprint(1)\n```';
    const { root } = buildMindmapFromNoteMarkdown(
      `# 行列式 $|A|$\n${code}\n- 性质\n- 例题`, '线代', { noteId: '  note-1  ' },
    )!;
    expect(root.text).toBe('行列式 $|A|$');
    expect(root.note).toBe(code);
    expect(root.anchors).toStrictEqual([source]);
    expect(root.children.map((child) => child.text)).toEqual(['性质', '例题']);
    for (const child of root.children) expect(child).not.toHaveProperty('anchors');
  });

  it('多个同名标题共用笔记标题作根，重开后只有根节点有文档级出处', () => {
    const doc = buildMindmapFromNoteMarkdown('# 例题\n- 证明\n# 例题\n- 证明', '线代', { noteId: 'note-1' })!;
    const { root }: MindMapDocument = JSON.parse(JSON.stringify(doc));
    expect(root.text).toBe('线代');
    expect(root.children.map((child) => child.text)).toEqual(['例题', '例题']);
    expect(root.anchors).toStrictEqual([source]);
    expect([...getNodeExcerptMetaMap(root).keys()]).toEqual(['root']);
  });

  it('合并根节点已有出处时保留同一笔记的块锚点，去掉重复文档锚点', () => {
    const block = { ...source, blockId: 'block-1' };
    const existing = { ...source, label: '已有标题' };
    const [root] = pasteMarkdown.markdownListToNodes(markdown);
    const parser = vi.spyOn(pasteMarkdown, 'markdownListToNodes')
      .mockReturnValueOnce([{ ...root, anchors: [block] }])
      .mockReturnValueOnce([{ ...root, anchors: [block, existing] }]);
    try {
      const build = () => buildMindmapFromNoteMarkdown(markdown, '线代', { noteId: 'note-1' });
      expect(build()?.root.anchors).toStrictEqual([block, source]);
      expect(build()?.root.anchors).toStrictEqual([block, existing]);
    } finally {
      parser.mockRestore();
    }
  });

  it('两参调用和无效笔记 ID 均不写入锚点', () => {
    expect(buildMindmapFromNoteMarkdown(markdown, '线代')!.root).not.toHaveProperty('anchors');
    for (const noteId of [undefined, null, '', '  \t', '../invalid']) {
      const doc = buildMindmapFromNoteMarkdown(markdown, '线代', { noteId })!;
      expect(doc.root).not.toHaveProperty('anchors');
    }
  });

  it('没有大纲（纯一两行）返回 null', () => {
    expect(buildMindmapFromNoteMarkdown('', '空')).toBeNull();
    expect(buildMindmapFromNoteMarkdown('- 只有一条', '短')).toBeNull();
  });

  it('小图全部展开；超过 40 个节点时第 2 层起折叠', () => {
    const fortyNodes = outline(3, 3, 3); // 1 + 3 + 9 + 27
    const small = buildMindmapFromNoteMarkdown(fortyNodes, '线代', { noteId: 'note-1' })!;
    expect(JSON.stringify(small)).not.toContain('collapsed');

    const big = buildMindmapFromNoteMarkdown(`${fortyNodes}\n- 附录`, '线代', { noteId: 'note-1' })!;
    expect(big.root.anchors).toStrictEqual([source]);
    expect([...getNodeExcerptMetaMap(big.root).keys()]).toEqual(['root']);
    const chapter = big.root.children[0];
    expect(big.root.collapsed).toBeUndefined();
    expect(chapter.collapsed).toBeUndefined();
    expect(chapter.children[0].collapsed).toBe(true);
    const leaf: MindMapNode = chapter.children[0].children[0];
    expect(leaf.collapsed).toBeUndefined();
  });
});

describe('generateMindmapFromNote', () => {
  it('沿用笔记所在文件夹和导图根标题，保存的内容能生成指回笔记的出处边', async () => {
    await generateMindmapFromNote({
      markdown,
      noteTitle: ' 线代 ',
      noteId: 'note-1',
      translate: (_, fallback) => fallback,
    });
    expect(createMindMap).toHaveBeenCalledTimes(1);
    const [params] = vi.mocked(createMindMap).mock.calls[0];
    expect(params).toMatchObject({ title: '行列式', folderId: 'folder-1', defaultView: 'mindmap' });
    const { root }: MindMapDocument = JSON.parse(params.content!);
    expect(root.anchors).toStrictEqual([source]);
    expect(collectMindMapAnchorEdgeInputs('map-1', root)).toMatchObject([
      { sourceResourceId: 'map-1', sourceSubId: 'root', targetAnchor: source },
    ]);
  });
});
