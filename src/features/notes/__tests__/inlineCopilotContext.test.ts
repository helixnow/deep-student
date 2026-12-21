import { EditorView as CodeMirrorView } from '@codemirror/view';
import { Schema } from '@milkdown/prose/model';
import { EditorState, TextSelection } from '@milkdown/prose/state';
import { EditorView } from '@milkdown/prose/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CrepeEditorApi } from '@/components/crepe';
import { extractInlineCopilotContext } from '../inlineCopilotBridge';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    text: { group: 'inline' },
    paragraph: { group: 'block', content: 'inline*', toDOM: () => ['p', 0] },
    heading: { group: 'block', content: 'inline*', toDOM: () => ['h2', 0] },
  },
});

function richPane(body: string, offset = 0, length = 0) {
  const root = document.createElement('div');
  root.className = 'notes-editor-content';
  document.body.append(root);
  const heading = schema.node('heading', null, schema.text('第二章'));
  const doc = schema.node('doc', null, [
    heading,
    schema.node('paragraph', null, schema.text(body)),
    schema.node('heading', null, schema.text('另一章')),
    schema.node('paragraph', null, schema.text('另一段')),
  ]);
  const start = heading.nodeSize + 1 + offset;
  const view = new EditorView(root, {
    state: EditorState.create({ doc, selection: TextSelection.create(doc, start, start + length) }),
  });
  const editorApi = {
    getCrepe: () => ({ editor: { ctx: { get: () => view } } }),
    getMarkdown: vi.fn(() => '# 错误的尾部'),
  } as unknown as CrepeEditorApi;
  return { root, editorApi, view };
}

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

describe('inline copilot selection ownership', () => {
  it('does not borrow a DOM selection in the other pane or an already collapsed selection', () => {
    const left = richPane('不应泄漏到右侧');
    const right = richPane('右栏内容');
    try {
      const range = document.createRange();
      range.selectNodeContents(left.view.dom.querySelector('p')!);
      window.getSelection()!.addRange(range);
      expect(window.getSelection()!.toString()).toBe('不应泄漏到右侧');
      expect(extractInlineCopilotContext(right)).toMatchObject({
        selectedText: '', activeHeading: '第二章',
      });
      expect(extractInlineCopilotContext({ ...right, fallbackSelectedText: '已取消的选区' }).selectedText).toBe('');
      expect(extractInlineCopilotContext({ editorApi: null, sourceDraft: '独立正文' }).selectedText).toBe('');
    } finally {
      right.view.destroy();
      left.view.destroy();
    }
  });

  it('keeps the actual passage at a distant cursor and reads a live PM selection without serializing', () => {
    const prefix = '很长的段落'.repeat(4000);
    const text = '关键句：可逆过程';
    const left = richPane(prefix + text + '后文'.repeat(500), prefix.length);
    const right = richPane(prefix + text, prefix.length, text.length);
    try {
      const snapshot = extractInlineCopilotContext(left);
      expect(snapshot.surroundingExcerpt?.length).toBeLessThanOrEqual(600);
      expect(snapshot.surroundingExcerpt).toContain(text);
      expect(snapshot.activeHeading).toBe('第二章');
      expect(extractInlineCopilotContext(right).selectedText).toBe(text);
      expect(right.editorApi.getMarkdown).not.toHaveBeenCalled();
    } finally {
      right.view.destroy();
      left.view.destroy();
    }
  });

  it('uses the CodeMirror selection next to its own hidden PM view, including repeated lines and fenced headings', () => {
    const first = richPane('旧的内容');
    const second = richPane('旧的内容');
    const sourceDraft = ['# 第一节', '同一句', '## 正确章节', '````md', '```', '# 示例标题', '````', '同一句', '# 尾章', '别处'].join('\n');
    const source = (root: HTMLElement, anchor: number) => {
      const parent = root.appendChild(document.createElement('div'));
      parent.className = 'notes-source-editor';
      return new CodeMirrorView({ parent, doc: sourceDraft, selection: { anchor, head: anchor + 3 } });
    };
    const a = source(first.root, sourceDraft.indexOf('同一句'));
    const b = source(second.root, sourceDraft.lastIndexOf('同一句'));
    try {
      expect(extractInlineCopilotContext({ ...first, sourceDraft, sourceMode: true })).toMatchObject({
        activeHeading: '第一节', selectedText: '同一句',
      });
      expect(extractInlineCopilotContext({ ...second, sourceDraft, sourceMode: true })).toMatchObject({
        activeHeading: '正确章节', selectedText: '同一句',
      });
      b.dispatch({ selection: { anchor: sourceDraft.lastIndexOf('同一句') + 1 } });
      const collapsed = extractInlineCopilotContext({
        ...second, sourceDraft, sourceMode: true, fallbackSelectedText: '已取消的选区',
      });
      expect(collapsed.selectedText).toBe('');
      expect(collapsed.surroundingExcerpt).toContain('同一句');
      expect(collapsed.surroundingExcerpt).not.toContain('别处');
    } finally {
      a.destroy();
      b.destroy();
      first.view.destroy();
      second.view.destroy();
    }
  });

  it('only infers a source heading for an unambiguous fallback selection', () => {
    const sourceDraft = '# 甲\r\n共同句\r\n原文片段\r\n# 乙\r\n共同句';
    const extract = (text: string) => extractInlineCopilotContext({
      editorApi: null, sourceMode: true, sourceDraft, fallbackSelectedText: text,
    });
    expect(extract('原文片段')).toMatchObject({ selectedText: '原文片段', activeHeading: '甲' });
    expect(extract('共同句').activeHeading).toBeUndefined();
    expect(extract('').activeHeading).toBeUndefined();
  });
});
