import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import katex from 'katex';
import remarkMath from 'remark-math';
import { Editor, defaultValueCtx, editorViewCtx, rootCtx } from '@milkdown/core';
import { commonmark } from '@milkdown/preset-commonmark';
import { gfm } from '@milkdown/preset-gfm';
import { NodeSelection } from '@milkdown/prose/state';
import { CellSelection, TableMap } from '@milkdown/prose/tables';
import { $nodeSchema, $remark, getMarkdown } from '@milkdown/utils';
import { setupMilkdownTimers } from '../../../__tests__/milkdownTimers';
import {
  attachTableEnhancementsHost,
  clearTableEnhancementsWidthCache,
  computeTableSignature,
  createTableEnhancementsPlugin,
  escapeTableMathLatex,
  escapeUnescapedPipesInTableMath,
} from '../index';

setupMilkdownTimers();

const TEST_STORAGE_KEY = 'ds:test:table-col-widths:v1';
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  clearTableEnhancementsWidthCache(TEST_STORAGE_KEY);
});

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  clearTableEnhancementsWidthCache(TEST_STORAGE_KEY);
});

const testMathInlineSchema = $nodeSchema('math_inline', () => ({
  group: 'inline',
  inline: true,
  atom: true,
  attrs: {
    value: { default: '' },
  },
  parseDOM: [{ tag: 'span[data-type="math_inline"]' }],
  toDOM: (node) => ['span', { 'data-type': 'math_inline', 'data-value': node.attrs.value }],
  parseMarkdown: {
    match: (node) => node.type === 'inlineMath',
    runner: (state, node, type) => {
      state.addNode(type, { value: node.value });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'math_inline',
    runner: (state, node) => {
      state.addNode('inlineMath', undefined, node.attrs.value);
    },
  },
}));

const testRemarkMath = $remark('remarkMath', () => remarkMath);

async function createGfmTableEditor(markdown: string) {
  const root = document.createElement('div');
  document.body.appendChild(root);

  const editor = Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, root);
      ctx.set(defaultValueCtx, markdown);
    })
    .use(commonmark)
    .use(gfm)
    .use(testRemarkMath)
    .use(testMathInlineSchema)
    .use(
      createTableEnhancementsPlugin({
        storageKey: TEST_STORAGE_KEY,
        scopeId: 'note-test',
        defaultColWidthPx: 140,
      }),
    );

  await editor.create();
  cleanups.push(async () => {
    await editor.destroy();
    root.remove();
  });

  const view = editor.ctx.get(editorViewCtx);
  return {
    editor,
    root,
    view,
    getMd: () => editor.action(getMarkdown()),
  };
}

describe('tableEnhancements plugin', () => {
  it('escapes raw pipes and double-bar norms inside table LaTeX without breaking KaTeX or code blocks', () => {
    const condProb = escapeTableMathLatex('P(A | B) = \\frac{P(A \\cap B)}{P(B)}');
    expect(condProb).toBe('P(A \\vert B) = \\frac{P(A \\cap B)}{P(B)}');
    expect(() => katex.renderToString(condProb, { throwOnError: true })).not.toThrow();

    const absAndNorm = escapeTableMathLatex('|x| + \\|v\\|_2 + \\left|y\\right|');
    expect(absAndNorm).toBe('\\vert x\\vert + \\Vert v\\Vert_2 + \\left\\vert y\\right\\vert');
    expect(() => katex.renderToString(absAndNorm, { throwOnError: true })).not.toThrow();

    // Idempotent when already escaped
    expect(escapeTableMathLatex(absAndNorm)).toBe(absAndNorm);

    const rawMd = [
      '| 概念 | 表达式 | 代码 |',
      '| --- | --- | --- |',
      '| 条件概率 | $P(A | B)$ | `a | b` |',
      '',
      '```markdown',
      '| 代码块内不改 | $X | Y$ |',
      '```',
    ].join('\n');

    const sanitized = escapeUnescapedPipesInTableMath(rawMd);
    expect(sanitized).toContain('| 条件概率 | $P(A \\vert B)$ | `a | b` |');
    expect(sanitized).toContain('| 代码块内不改 | $X | Y$ |');
  });

  it('resizes columns via drag/keyboard/dblclick, persists widths, and skips ghost drag-preview tables', () => {
    const host = document.createElement('div');
    host.innerHTML = `
      <div class="milkdown-table-block">
        <div>
          <div class="table-wrapper">
            <div class="drag-preview" data-show="false"><table><tbody><tr><td>Ghost</td></tr></tbody></table></div>
            <table class="children">
              <tbody class="content-dom" data-content-dom="true">
                <tr data-is-header="true"><th>定理名称</th><th>核心结论</th></tr>
                <tr><td>拉格朗日中值</td><td>存在驻点</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(host);
    cleanups.push(() => host.remove());

    const committed: Array<Array<number | null>> = [];
    const controller = attachTableEnhancementsHost(host, {
      storageKey: TEST_STORAGE_KEY,
      scopeId: 'calc-note',
      minColWidthPx: 80,
      maxColWidthPx: 480,
      defaultColWidthPx: 140,
      onCommitColWidths: (_idx, widths) => committed.push(widths),
    });

    const contentTable = host.querySelector<HTMLTableElement>('table.children')!;
    const ghostTable = host.querySelector<HTMLTableElement>('.drag-preview table')!;
    const tbody = contentTable.querySelector('tbody.content-dom')!;

    // Ghost table must remain completely untouched; tbody.content-dom must have zero injected handles
    expect(ghostTable.querySelector('colgroup')).toBeNull();
    expect(tbody.querySelector('.ds-table-col-resizer')).toBeNull();

    const grips = host.querySelectorAll<HTMLElement>('.ds-table-col-resizer');
    expect(grips.length).toBe(2);

    // Drag column 0 right by +90px (140 -> 230)
    grips[0]!.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 140, bubbles: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 230, bubbles: true }));
    window.dispatchEvent(new MouseEvent('mouseup', { clientX: 230, bubbles: true }));

    expect(contentTable.dataset.dsHasColWidths).toBe('true');
    expect(contentTable.style.getPropertyValue('--ds-table-col-0-width')).toBe('230px');
    const col0 = contentTable.querySelector<HTMLElement>('colgroup[data-ds-table-colgroup="true"] > col');
    expect(col0?.style.width).toBe('230px');
    expect(committed.at(-1)).toEqual([230, null]);

    // Keyboard resize (+16px -> 246px), while IME composing keydown is ignored
    grips[0]!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, isComposing: true }),
    );
    expect(contentTable.style.getPropertyValue('--ds-table-col-0-width')).toBe('230px');

    grips[0]!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
    expect(contentTable.style.getPropertyValue('--ds-table-col-0-width')).toBe('246px');

    // Re-attaching restores cached width from localStorage via deterministic signature
    expect(computeTableSignature(contentTable, 0, 'calc-note')).toBe('calc-note::2:定理名称|核心结论');
    controller.destroy();

    const restored = attachTableEnhancementsHost(host, {
      storageKey: TEST_STORAGE_KEY,
      scopeId: 'calc-note',
    });
    cleanups.push(() => restored.destroy());
    expect(contentTable.style.getPropertyValue('--ds-table-col-0-width')).toBe('246px');

    // Double-click grip resets column 0 back to auto
    const restoredGrip0 = host.querySelector<HTMLElement>('.ds-table-col-resizer[data-col-index="0"]')!;
    restoredGrip0.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(contentTable.dataset.dsHasColWidths).toBeUndefined();
  });

  it('preserves 100% lossless GFM Markdown export after column resize and auto-escapes pipes in table math_inline', async () => {
    const initialMd = [
      '| 学科 | 判据 |',
      '| :--- | :--- |',
      '| 概率论 | 独立事件 |',
      '',
    ].join('\n');

    const { view, root, getMd } = await createGfmTableEditor(initialMd);

    // Resize column 0 in live Milkdown editor
    const grip0 = root.querySelector<HTMLElement>('.ds-table-col-resizer[data-col-index="0"]');
    expect(grip0).not.toBeNull();
    grip0!.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 140, bubbles: true }));
    window.dispatchEvent(new MouseEvent('mouseup', { clientX: 220, bubbles: true }));

    // Insert math_inline containing raw pipe `P(A | B)` inside the first body cell
    let targetCellTextPos = -1;
    view.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === '独立事件') {
        targetCellTextPos = pos;
        return false;
      }
      return true;
    });
    expect(targetCellTextPos).toBeGreaterThan(0);

    const mathNode = view.state.schema.nodes.math_inline!.create({ value: 'P(A | B)' });
    view.dispatch(
      view.state.tr.replaceWith(targetCellTextPos, targetCellTextPos + '独立事件'.length, mathNode),
    );

    // appendTransaction automatically converts raw `|` inside table math_inline to `\vert`
    let updatedMathVal = '';
    view.state.doc.descendants((node) => {
      if (node.type.name === 'math_inline') {
        updatedMathVal = String(node.attrs.value);
        return false;
      }
      return true;
    });
    expect(updatedMathVal).toBe('P(A \\vert B)');

    const exported = getMd();
    expect(exported).toContain('| 学科');
    expect(exported).toContain('$P(A \\vert B)$');
    expect(exported).not.toContain('colwidth');
  });

  it('safely handles sole-body-row deletion and full-table Backspace deletion without ReplaceError or null pointers', async () => {
    const md = [
      '| 章节 | 要点 |',
      '| --- | --- |',
      '| 第一章 | 极限存在准则 |',
    ].join('\n');

    const { view, getMd } = await createGfmTableEditor(md);

    // Find the table and select its ONLY body row (row index 1)
    let tablePos = -1;
    let tableNode = view.state.doc.firstChild!;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'table') {
        tablePos = pos;
        tableNode = node;
        return false;
      }
      return true;
    });
    expect(tablePos).toBeGreaterThanOrEqual(0);

    const map = TableMap.get(tableNode);
    const tableStart = tablePos + 1;
    const row1First = view.state.doc.resolve(tableStart + map.positionAt(1, 0, tableNode));
    const row1Last = view.state.doc.resolve(tableStart + map.positionAt(1, map.width - 1, tableNode));
    view.dispatch(view.state.tr.setSelection(CellSelection.rowSelection(row1Last, row1First)));

    // Pressing Backspace on the sole body row clears it cleanly while keeping valid GFM table structure
    let handled = false;
    view.someProp('handleKeyDown', (f) => {
      if (f(view, new KeyboardEvent('keydown', { key: 'Backspace' }))) {
        handled = true;
        return true;
      }
      return false;
    });
    expect(handled).toBe(true);
    expect(getMd()).toContain('| 章节');
    expect(getMd()).not.toContain('极限存在准则');

    // Selecting the entire table NodeSelection and pressing Delete replaces it cleanly with an empty paragraph
    let currentTablePos = -1;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'table') {
        currentTablePos = pos;
        return false;
      }
      return true;
    });
    expect(currentTablePos).toBeGreaterThanOrEqual(0);

    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, currentTablePos)));
    let deletedTable = false;
    view.someProp('handleKeyDown', (f) => {
      if (f(view, new KeyboardEvent('keydown', { key: 'Delete' }))) {
        deletedTable = true;
        return true;
      }
      return false;
    });
    expect(deletedTable).toBe(true);
    expect(view.state.doc.firstChild?.type.name).toBe('paragraph');
  });

  it('uses single-channel PointerEvent with setPointerCapture, cleans up on window blur, and skips touch pointers ([P2-7])', () => {
    const host = document.createElement('div');
    host.innerHTML = `
      <div class="milkdown-table-block">
        <div class="table-wrapper">
          <table class="children">
            <tbody class="content-dom" data-content-dom="true">
              <tr data-is-header="true"><th>列A</th><th>列B</th></tr>
              <tr><td>1</td><td>2</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    `;
    document.body.appendChild(host);
    cleanups.push(() => host.remove());

    const committed: Array<Array<number | null>> = [];
    const controller = attachTableEnhancementsHost(host, {
      storageKey: TEST_STORAGE_KEY,
      scopeId: 'pointer-note',
      defaultColWidthPx: 140,
      onCommitColWidths: (_idx, widths) => committed.push(widths),
    });
    cleanups.push(() => controller.destroy());

    const contentTable = host.querySelector<HTMLTableElement>('table.children')!;
    const grip0 = host.querySelector<HTMLElement>('.ds-table-col-resizer[data-col-index="0"]')!;
    const setCaptureSpy = vi.fn();
    const releaseCaptureSpy = vi.fn();
    grip0.setPointerCapture = setCaptureSpy;
    grip0.releasePointerCapture = releaseCaptureSpy;
    grip0.hasPointerCapture = () => true;

    // 1. Touch pointer does NOT hijack horizontal table scrolling
    const touchDown = new Event('pointerdown', { bubbles: true, cancelable: true }) as PointerEvent;
    Object.assign(touchDown, { button: 0, clientX: 140, pointerId: 7, pointerType: 'touch' });
    grip0.dispatchEvent(touchDown);
    expect(touchDown.defaultPrevented).toBe(false);
    expect(setCaptureSpy).not.toHaveBeenCalled();

    // 2. Mouse/pen PointerEvent activates single-channel drag, captures pointer, and suppresses compat mousedown
    const pointerDown = new Event('pointerdown', { bubbles: true, cancelable: true }) as PointerEvent;
    Object.assign(pointerDown, { button: 0, clientX: 140, pointerId: 11, pointerType: 'mouse' });
    grip0.dispatchEvent(pointerDown);
    expect(setCaptureSpy).toHaveBeenCalledWith(11);

    // Compatibility mousedown fired by browser right after pointerdown must be ignored
    grip0.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 140, bubbles: true }));

    const pointerMove = new Event('pointermove', { bubbles: true }) as PointerEvent;
    Object.assign(pointerMove, { clientX: 210, pointerId: 11 });
    window.dispatchEvent(pointerMove);
    expect(contentTable.style.getPropertyValue('--ds-table-col-0-width')).toBe('210px');

    // Window blur mid-drag immediately releases global listeners and pointer capture
    window.dispatchEvent(new Event('blur'));
    expect(releaseCaptureSpy).toHaveBeenCalledWith(11);
    expect(committed).toHaveLength(1);
    expect(committed[0]).toEqual([210, null]);

    // Subsequent pointermove after blur must NOT mutate width
    const strayMove = new Event('pointermove', { bubbles: true }) as PointerEvent;
    Object.assign(strayMove, { clientX: 360, pointerId: 11 });
    window.dispatchEvent(strayMove);
    expect(contentTable.style.getPropertyValue('--ds-table-col-0-width')).toBe('210px');
  });
});
