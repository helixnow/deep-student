/**
 * MobileEditorToolbar — 按钮回调触发 + 选区 5 大学习动作 + 表格上下文 + 双链/收起键盘/块上下移 + visualViewport 防抖与安全区契约
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { handleAndroidBack, registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { EditorState, TextSelection, type Transaction } from '@milkdown/prose/state';
import { EditorView } from '@milkdown/prose/view';
import { afterEach, describe, expect, it, vi } from 'vitest';

const keyboardState = vi.hoisted(() => ({
  shown: false,
  inset: 0,
}));

vi.mock('@/hooks/useKeyboardHeight', () => ({
  useIsKeyboardShown: () => keyboardState.shown,
  useKeyboardInset: () => keyboardState.inset,
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: string | { defaultValue?: string }) =>
      typeof opts === 'string'
        ? opts
        : opts?.defaultValue ?? key.split('.').at(-1) ?? key,
  }),
}));

import { bullet, doc, item, p, schema, textPos } from '@/components/crepe/__tests__/blockCommandFixtures';
import type { CrepeEditorApi } from '@/components/crepe';
import {
  MobileEditorToolbar,
  computeViewportBottomOffset,
  type MobileEditorToolbarCommands,
} from '../MobileEditorToolbar';
import {
  buildMobileEditorCommands,
  insertWikilinkBracketPair,
  moveEditorBlock,
} from '../../mobileEditorCommands';
import { NotesConflictBanner } from '../NotesConflictBanner';

function mockCommands(): MobileEditorToolbarCommands {
  return {
    toggleBold: vi.fn(),
    toggleItalic: vi.fn(),
    toggleStrikethrough: vi.fn(),
    insertHeading: vi.fn(),
    toggleBulletList: vi.fn(),
    toggleTaskList: vi.fn(),
    indent: vi.fn(),
    outdent: vi.fn(),
    insertImage: vi.fn(),
    openSlash: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
  };
}

function byAction(id: string): HTMLButtonElement {
  return document.querySelector(`[data-action="${id}"]`) as HTMLButtonElement;
}

function toolbarWithLayout() {
  const toolbar = screen.getByTestId('mobile-editor-toolbar');
  // jsdom has no layout, but the back coordinator checks for a visible box.
  toolbar.getClientRects = () => [toolbar.getBoundingClientRect()] as unknown as DOMRectList;
  return toolbar;
}


function expandFormat() {
  fireEvent.click(screen.getByRole('button', { name: '展开全部工具' }));
}

function actionOrder(): string[] {
  return Array.from(document.querySelectorAll('.mobile-editor-toolbar__btn[data-action]')).map(
    (el) => (el as HTMLElement).dataset.action ?? '',
  );
}

function insertActionOrder(): string[] {
  return Array.from(
    document.querySelectorAll('[data-testid="mobile-editor-toolbar-insert-row"] .mobile-editor-toolbar__btn[data-action]'),
  ).map((el) => (el as HTMLElement).dataset.action ?? '');
}

const activeViews: EditorView[] = [];
function createProseEditor(initialDoc = doc(p('Alpha block'), p('Beta block'), p('Gamma block'))) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const view = new EditorView(host, {
    state: EditorState.create({
      doc: initialDoc,
      selection: TextSelection.create(initialDoc, 2),
    }),
    dispatchTransaction(tr: Transaction) {
      view.updateState(view.state.apply(tr));
    },
    handleScrollToSelection: () => true,
  });
  activeViews.push(view);
  const crepe = { editor: { action: (fn: (ctx: unknown) => void) => fn({ get: () => view }) } };
  const api = {
    getCrepe: () => crepe,
    isReadonly: () => false,
    focus: () => view.focus(),
    toggleBold: vi.fn(),
    toggleItalic: vi.fn(),
    toggleStrikethrough: vi.fn(),
    insertLink: vi.fn(),
    insertImage: vi.fn(),
    insertTable: vi.fn(),
  } as unknown as CrepeEditorApi;
  return { view, api };
}

afterEach(() => {
  keyboardState.shown = false;
  keyboardState.inset = 0;
  cleanup();
  activeViews.splice(0).forEach((v) => {
    if (!v.isDestroyed) v.destroy();
  });
});

describe('MobileEditorToolbar', () => {
  it('visible=false 时不渲染', () => {
    const commands = mockCommands();
    const { container } = render(
      <MobileEditorToolbar commands={commands} visible={false} />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTestId('mobile-editor-toolbar')).not.toBeInTheDocument();
  });

  it('visible=true 时渲染横向可滚动工具条', () => {
    const commands = mockCommands();
    render(<MobileEditorToolbar commands={commands} visible />);
    expect(screen.getByRole('toolbar', { name: '移动端编辑工具条' })).toBeInTheDocument();
    expect(screen.getByTestId('mobile-editor-toolbar-scroller')).toBeInTheDocument();
  });

  it('主行保留固定操作和行内格式，完整命令可从格式面板访问', () => {
    const commands = mockCommands();
    render(<MobileEditorToolbar commands={commands} visible />);
    expect(actionOrder()).toEqual(['insert-toggle', 'undo', 'redo', 'bold', 'italic', 'strikethrough']);
    expandFormat();
    expect(actionOrder()).toEqual([
      'insert-toggle',
      'undo',
      'redo',
      'bold',
      'italic',
      'strikethrough',
      'h1',
      'h2',
      'h3',
      'bullet',
      'task',
      'outdent',
      'indent',
    ]);
    expect(byAction('bold').closest('.mobile-editor-toolbar__pinned')).toBeTruthy();
  });

  it('各按钮点击触发对应 commands 回调', () => {
    const commands = mockCommands();
    render(<MobileEditorToolbar commands={commands} visible />);

    fireEvent.click(byAction('undo'));
    expect(commands.undo).toHaveBeenCalledTimes(1);

    fireEvent.click(byAction('redo'));
    expect(commands.redo).toHaveBeenCalledTimes(1);

    expandFormat();
    fireEvent.click(byAction('outdent'));
    expect(commands.outdent).toHaveBeenCalledTimes(1);

    fireEvent.click(byAction('indent'));
    expect(commands.indent).toHaveBeenCalledTimes(1);

    fireEvent.click(byAction('bold'));
    expect(commands.toggleBold).toHaveBeenCalledTimes(1);

    fireEvent.click(byAction('italic'));
    expect(commands.toggleItalic).toHaveBeenCalledTimes(1);

    fireEvent.click(byAction('strikethrough'));
    expect(commands.toggleStrikethrough).toHaveBeenCalledTimes(1);

    fireEvent.click(byAction('h1'));
    expect(commands.insertHeading).toHaveBeenCalledWith(1);

    fireEvent.click(byAction('h2'));
    expect(commands.insertHeading).toHaveBeenCalledWith(2);

    fireEvent.click(byAction('h3'));
    expect(commands.insertHeading).toHaveBeenCalledWith(3);

    fireEvent.click(byAction('bullet'));
    expect(commands.toggleBulletList).toHaveBeenCalledTimes(1);

    fireEvent.click(byAction('task'));
    expect(commands.toggleTaskList).toHaveBeenCalledTimes(1);
  });

  it('hasSelection=true 时固定操作之后显示选区动作并触发对应回调', () => {
    const selectionActions = {
      onHighlight: vi.fn(),
      onCloze: vi.fn(),
      onAskAi: vi.fn(),
      onQuoteToChat: vi.fn(),
      onExcerptToMindmap: vi.fn(),
    };
    render(
      <MobileEditorToolbar
        commands={mockCommands()}
        visible
        hasSelection
        selectionActions={selectionActions}
        activeStates={{ highlight: true }}
      />,
    );

    const order = actionOrder();
    expect(order.slice(0, 9)).toEqual([
      'insert-toggle', 'undo', 'redo', 'bold',
      'highlight',
      'cloze',
      'ask-ai',
      'quote-to-chat',
      'excerpt-to-mindmap',
    ]);
    expect(byAction('highlight')).toHaveAttribute('data-active', 'true');
    expect(byAction('highlight')).toHaveTextContent('荧光笔高亮');
    expect(byAction('cloze')).toHaveTextContent('挖空制卡');
    expect(byAction('ask-ai')).toHaveTextContent('问 AI');

    fireEvent.click(byAction('highlight'));
    fireEvent.click(byAction('cloze'));
    fireEvent.click(byAction('ask-ai'));
    fireEvent.click(byAction('quote-to-chat'));
    fireEvent.click(byAction('excerpt-to-mindmap'));

    expect(selectionActions.onHighlight).toHaveBeenCalledTimes(1);
    expect(selectionActions.onCloze).toHaveBeenCalledTimes(1);
    expect(selectionActions.onAskAi).toHaveBeenCalledTimes(1);
    expect(selectionActions.onQuoteToChat).toHaveBeenCalledTimes(1);
    expect(selectionActions.onExcerptToMindmap).toHaveBeenCalledTimes(1);
  });

  it('未传 selectionActions 时，buildMobileEditorCommands 自动检测选区并用编辑器高亮/挖空兜底', () => {
    const { view, api } = createProseEditor(doc(p('Key formula term')));
    const from = textPos(view.state.doc, 'Key formula term') + 4;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, from + 7)));

    const commands = buildMobileEditorCommands(api);
    const { rerender } = render(<MobileEditorToolbar commands={commands} visible />);

    expect(byAction('highlight')).not.toBeNull();
    expect(byAction('cloze')).not.toBeNull();

    fireEvent.click(byAction('highlight'));
    expect(view.state.doc.textContent).toBe('Key ==formula== term');

    rerender(<MobileEditorToolbar commands={commands} visible />);
    expect(byAction('highlight')).toHaveAttribute('data-active', 'true');

    // Toggle off highlight, then apply cloze
    fireEvent.click(byAction('highlight'));
    expect(view.state.doc.textContent).toBe('Key formula term');
    fireEvent.click(byAction('cloze'));
    expect(view.state.doc.textContent).toBe('Key {{formula}} term');
  });

  it('一键插入双链 [[]] 并将光标置于括号正中以唤醒双链补全', () => {
    const { view, api } = createProseEditor(doc(p('See ')));
    const endPos = textPos(view.state.doc, 'See ') + 4;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, endPos)));

    expect(insertWikilinkBracketPair(api)).toBe(true);
    expect(view.state.doc.textContent).toBe('See [[]]');
    // Cursor sits right between [[ and ]]
    expect(view.state.selection.from).toBe(endPos + 2);
    expect(view.state.selection.empty).toBe(true);
  });

  it('跨段、行内图片和 IME 组合中的选区禁止插入双链，不平铺原文', () => {
    const original = doc(p('first'), schema.node('paragraph', null, [
      schema.text('second'), schema.node('image', { src: 'cover.png' }),
    ]));
    const { view, api } = createProseEditor(original);
    const commands = buildMobileEditorCommands(api);
    const second = textPos(original, 'second');
    for (const [from, to] of [[1, second + 2], [second, second + 7]]) {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(original, from, to)));
      const before = view.state;
      expect(commands.canExecute?.('wikilink')).toBe(false);
      expect(insertWikilinkBracketPair(api)).toBe(false);
      expect(view.state).toBe(before);
    }
    view.dispatch(view.state.tr.setSelection(TextSelection.create(original, second)));
    vi.spyOn(view, 'composing', 'get').mockReturnValue(true);
    expect(insertWikilinkBracketPair(api)).toBe(false);
    expect(view.state.doc).toBe(original);
  });

  it('包裹双链时保留原有行内标记和光标位置', () => {
    const original = doc(schema.node('paragraph', null, [
      schema.text('aa'), schema.text('重点', [schema.mark('strong')]), schema.text('bb'),
    ]));
    const { view, api } = createProseEditor(original);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(original, 1, 7)));
    expect(insertWikilinkBracketPair(api)).toBe(true);
    expect(view.state.doc.textContent).toBe('[[aa重点bb]]');
    expect(view.state.doc.rangeHasMark(5, 7, schema.marks.strong)).toBe(true);
    expect(view.state.selection.from).toBe(9);
  });

  it('列表优先显示缩进和移动，边界禁用不换位，切换选区才重置滚动位置', () => {
    const original = doc(bullet(item(p('first')), item(p('second'), bullet(item(p('child'))))));
    const { view, api } = createProseEditor(original);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(original, textPos(original, 'second') + 2)));
    const commands = buildMobileEditorCommands(api);
    const toolbar = <MobileEditorToolbar commands={commands} visible activeStates={{ bullet: true }} />;
    const { rerender } = render(toolbar);
    const order = ['insert-toggle', 'undo', 'redo', 'bold', 'outdent', 'indent', 'move-block-up', 'move-block-down'];
    expect(actionOrder().slice(0, order.length)).toEqual(order);
    expect(byAction('move-block-down')).toBeDisabled();
    const rail = screen.getByTestId('mobile-editor-toolbar-scroller');
    rail.scrollLeft = 102;
    fireEvent.click(byAction('move-block-up'));
    rerender(React.cloneElement(toolbar));
    expect(view.state.doc.firstChild!.firstChild!.textContent).toBe('secondchild');
    expect(view.state.selection.from).toBe(textPos(view.state.doc, 'second') + 2);
    expect(byAction('move-block-up')).toBeDisabled();
    expect(actionOrder().slice(0, order.length)).toEqual(order);
    expect(rail.scrollLeft).toBe(102);
    rerender(React.cloneElement(toolbar, { collapsed: true, hasSelection: true }));
    expect(rail.scrollLeft).toBe(0);
    expect(screen.getByTestId('mobile-editor-toolbar')).not.toHaveAttribute('data-collapsed');
    expect(byAction('highlight')).toBeInTheDocument();
  });

  it('支持块上移/下移（moveBlockUp / moveBlockDown）与右端一键收起软键盘（dismiss-keyboard）', () => {
    const { view, api } = createProseEditor(doc(p('First'), p('Second'), p('Third')));
    const secondPos = textPos(view.state.doc, 'Second') + 2;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, secondPos)));

    const commands = buildMobileEditorCommands(api);
    const { rerender } = render(<MobileEditorToolbar commands={commands} visible />);

    expandFormat();
    fireEvent.click(byAction('move-block-up'));
    expect(view.state.doc.child(0).textContent).toBe('Second');
    expect(view.state.doc.child(1).textContent).toBe('First');

    rerender(<MobileEditorToolbar commands={commands} visible />);
    expect(byAction('move-block-up')).toBeDisabled();

    expect(moveEditorBlock(api, 1)).toBe(true);
    expect(view.state.doc.child(0).textContent).toBe('First');
    expect(view.state.doc.child(1).textContent).toBe('Second');

    const blurSpy = vi.spyOn(view.dom as HTMLElement, 'blur');
    fireEvent.click(byAction('dismiss-keyboard'));
    expect(blurSpy).toHaveBeenCalledTimes(1);
  });

  it('行列操作须显式打开，所有上下文保留固定操作', () => {
    const commands: MobileEditorToolbarCommands = {
      ...mockCommands(),
      addTableRow: vi.fn(),
      addTableColumn: vi.fn(),
      deleteTableRow: vi.fn(),
      deleteTableColumn: vi.fn(),
    };
    render(<MobileEditorToolbar commands={commands} visible inTable />);

    const stable = ['insert-toggle', 'undo', 'redo', 'bold'];
    expect(actionOrder()).toEqual([...stable, 'table-actions']);
    const pinned = stable.map(byAction);
    expect(byAction('table-del-row')).toBeNull();
    for (const command of ['table-add-row', 'table-add-col', 'table-del-row', 'table-del-col']) {
      fireEvent.click(byAction('table-actions'));
      expect(byAction('table-del-row')).toHaveTextContent('删除行');
      expect(byAction('table-del-col')).toHaveTextContent('删除列');
      stable.forEach((id, index) => expect(byAction(id)).toBe(pinned[index]));
      fireEvent.click(byAction(command));
      expect(byAction('table-del-row')).toBeNull();
    }

    expect(commands.addTableRow).toHaveBeenCalledTimes(1);
    expect(commands.addTableColumn).toHaveBeenCalledTimes(1);
    expect(commands.deleteTableRow).toHaveBeenCalledTimes(1);
    expect(commands.deleteTableColumn).toHaveBeenCalledTimes(1);
  });

  it('正文、列表、选区、表格间连续切换时保留同一组固定 DOM 节点', () => {
    const commands = { ...mockCommands(), toggleHighlight: vi.fn(), deleteTableRow: vi.fn() };
    const toolbar = <MobileEditorToolbar commands={commands} visible />;
    const { rerender } = render(toolbar);
    const stable = ['insert-toggle', 'undo', 'redo', 'bold'];
    const nodes = stable.map(byAction);
    for (const props of [{ activeStates: { bullet: true } }, { hasSelection: true }, { inTable: true }, {}]) {
      rerender(React.cloneElement(toolbar, props));
      expect(actionOrder().slice(0, 4)).toEqual(stable);
      stable.forEach((id, index) => expect(byAction(id)).toBe(nodes[index]));
      fireEvent.click(byAction('bold'));
    }
    expect(commands.toggleBold).toHaveBeenCalledTimes(4);
    expect(commands.deleteTableRow).not.toHaveBeenCalled();
  });

  it('Android 返回先关闭工具面板，之后才退到底层页面', () => {
    const commands = { ...mockCommands(), deleteTableRow: vi.fn(), dismissKeyboard: vi.fn() };
    render(<MobileEditorToolbar commands={commands} visible inTable />);
    const root = screen.getByTestId('mobile-editor-toolbar');
    vi.spyOn(root, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 390, 160)] as unknown as DOMRectList);
    const viewBack = vi.fn(() => true);
    const dispose = registerBackHandler(viewBack, BACK_PRIORITY.view);
    try {
      for (const open of [expandFormat, () => fireEvent.click(byAction('insert-toggle')), () => fireEvent.click(byAction('table-actions'))]) {
        open();
        expect(root).toHaveAttribute('data-expanded');
        act(() => { expect(handleAndroidBack()).toBe(true); });
        expect(root).not.toHaveAttribute('data-expanded');
        expect(viewBack).not.toHaveBeenCalled();
      }
      expect(handleAndroidBack()).toBe(true);
      expect(viewBack).toHaveBeenCalledOnce();
      expandFormat();
      fireEvent.click(byAction('dismiss-keyboard'));
      expect(root).not.toHaveAttribute('data-expanded');
      expect(commands.dismissKeyboard).toHaveBeenCalledOnce();
    } finally { dispose(); }
  });

  it('删除后提供即时撤销，后续编辑使该入口失效', () => {
    const undo = { isCurrent: vi.fn(() => true), undo: vi.fn() };
    const commands = { ...mockCommands(), deleteTableColumn: () => undo };
    const toolbar = <MobileEditorToolbar commands={commands} visible inTable />;
    const { rerender } = render(toolbar);
    const remove = () => {
      fireEvent.click(byAction('table-actions'));
      fireEvent.click(byAction('table-del-col'));
      expect(screen.getByRole('status')).toHaveTextContent('已删除列');
    };
    remove();
    fireEvent.click(byAction('undo-table-delete'));
    expect(undo.undo).toHaveBeenCalledOnce();
    expect(screen.queryByRole('status')).toBeNull();
    remove();
    undo.isCurrent.mockReturnValue(false);
    rerender(React.cloneElement(toolbar));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('「+」插入菜单将高频动作排在最前，6 项分栏/康奈尔移至队尾且使用互不相同的图标', () => {
    const commands: MobileEditorToolbarCommands = {
      ...mockCommands(),
      insertCameraImage: vi.fn(),
      insertTable: vi.fn(),
      insertInlineMath: vi.fn(),
      insertMath: vi.fn(),
      toggleBlockquote: vi.fn(),
      insertCodeBlock: vi.fn(),
      toggleOrderedList: vi.fn(),
      insertLink: vi.fn(),
      insertColumns: vi.fn(),
      insertCornell: vi.fn(),
      convertColumns: vi.fn(),
      convertCornell: vi.fn(),
      convertCornellTemplate: vi.fn(),
      unwrapColumns: vi.fn(),
    };
    render(<MobileEditorToolbar commands={commands} visible />);
    fireEvent.click(byAction('insert-toggle'));

    expect(insertActionOrder()).toEqual([
      'image',
      'camera',
      'insert-task',
      'table',
      'inline-math',
      'math',
      'quote',
      'codeblock',
      'ordered',
      'link',
      'slash',
      'columns',
      'cornell',
      'convertColumns',
      'convertCornell',
      'convertCornellTemplate',
      'unwrapColumns',
    ]);

    const layoutIds = [
      'columns',
      'cornell',
      'convertColumns',
      'convertCornell',
      'convertCornellTemplate',
      'unwrapColumns',
    ];
    const svgSignatures = layoutIds.map((id) => byAction(id).querySelector('svg')?.innerHTML ?? '');
    expect(new Set(svgSignatures).size).toBe(layoutIds.length);

    fireEvent.click(byAction('camera'));
    expect(commands.insertCameraImage).toHaveBeenCalledTimes(1);
  });

  it('展开后保留全部命令并显示文字，末尾命令可执行且可收起', () => {
    const commands = { ...mockCommands(), openFind: vi.fn(), generateCards: vi.fn() };
    render(<MobileEditorToolbar commands={commands} visible />);
    const originalActions = actionOrder();
    fireEvent.click(screen.getByRole('button', { name: '展开全部工具' }));
    expect(screen.getByTestId('mobile-editor-toolbar')).toHaveAttribute('data-expanded', 'true');
    expect(actionOrder()).toEqual(expect.arrayContaining(originalActions));
    expect(byAction('generateCards')).toHaveTextContent('生成卡片');
    fireEvent.click(byAction('generateCards'));
    expect(commands.generateCards).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '收起工具栏' }));
    expect(screen.getByTestId('mobile-editor-toolbar')).not.toHaveAttribute('data-expanded');
  });

  it('长布局命令折叠在独立分组，展开后可以转换并关闭面板', () => {
    const convertCornell = vi.fn();
    render(<MobileEditorToolbar commands={{ ...mockCommands(), convertCornell }} visible />);
    fireEvent.click(byAction('insert-toggle'));
    const group = screen.getByText('分栏与模板');
    expect(group.parentElement).not.toHaveAttribute('open');
    fireEvent.click(group);
    expect(group.parentElement).toHaveAttribute('open');
    fireEvent.click(byAction('convertCornell'));
    expect(convertCornell).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('mobile-editor-toolbar-insert-row')).toBeNull();
  });

  it('Android 返回依次收起分栏与模板、插入面板，不触发命令或收起键盘', () => {
    keyboardState.shown = true;
    const commands = { ...mockCommands(), convertCornell: vi.fn(), dismissKeyboard: vi.fn() };
    render(<MobileEditorToolbar commands={commands} visible />);
    const toolbar = toolbarWithLayout();
    fireEvent.click(byAction('insert-toggle'));
    const summary = screen.getByText('分栏与模板');
    fireEvent.click(summary);
    byAction('convertCornell').focus();
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(summary.parentElement).not.toHaveAttribute('open');
    expect(summary).toHaveFocus();
    expect(toolbar).toHaveAttribute('data-inserting', 'true');
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(byAction('insert-toggle')).toHaveFocus();
    expect(toolbar).not.toHaveAttribute('data-expanded');
    expect(commands.convertCornell).not.toHaveBeenCalled();
    expect(commands.dismissKeyboard).not.toHaveBeenCalled();
    expect(handleAndroidBack()).toBe(false);
  });

  it('插入面板有文字标签，收起时一并关闭', () => {
    render(<MobileEditorToolbar commands={mockCommands()} visible />);
    fireEvent.click(byAction('insert-toggle'));
    expect(byAction('image')).toHaveTextContent('图片');
    expect(screen.getByTestId('mobile-editor-toolbar')).toHaveAttribute('data-inserting', 'true');
    fireEvent.click(screen.getByRole('button', { name: '收起工具栏' }));
    expect(screen.queryByTestId('mobile-editor-toolbar-insert-row')).not.toBeInTheDocument();
  });

  it.each(['插入', '格式'])('Android 返回先收起%s面板，保留编辑位置，再交给笔记页', (panel) => {
    const viewBack = vi.fn(() => true);
    const unregister = registerBackHandler(viewBack, BACK_PRIORITY.view);
    try {
      const { view } = createProseEditor();
      const commands = { ...mockCommands(), dismissKeyboard: vi.fn() };
      render(<MobileEditorToolbar commands={commands} visible />);
      const toolbar = toolbarWithLayout();
      view.focus();
      const selection = view.state.selection;
      view.dom.scrollTop = 123;
      fireEvent.click(panel === '插入' ? byAction('insert-toggle') : screen.getByRole('button', { name: '展开全部工具' }));
      expect(toolbar).toHaveAttribute('data-expanded', 'true');

      act(() => { expect(handleAndroidBack()).toBe(true); });
      expect(viewBack).not.toHaveBeenCalled();
      expect(toolbar).not.toHaveAttribute('data-expanded');
      expect(screen.queryByTestId('mobile-editor-toolbar-insert-row')).toBeNull();
      expect(commands.dismissKeyboard).not.toHaveBeenCalled();
      expect(view.dom).toHaveFocus();
      expect(view.state.selection.eq(selection)).toBe(true);
      expect(view.dom.scrollTop).toBe(123);

      act(() => { expect(handleAndroidBack()).toBe(true); });
      expect(viewBack).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });

  it('Android 返回先交给上层菜单，插入按钮获得焦点时收起面板恢复到开关', () => {
    render(<MobileEditorToolbar commands={mockCommands()} visible />);
    const toolbar = toolbarWithLayout();
    fireEvent.click(byAction('insert-toggle'));
    byAction('image').focus();
    const menuBack = vi.fn(() => true);
    const unregister = registerBackHandler(menuBack, BACK_PRIORITY.overlay);
    try {
      act(() => { expect(handleAndroidBack()).toBe(true); });
      expect(menuBack).toHaveBeenCalledOnce();
      expect(toolbar).toHaveAttribute('data-inserting', 'true');
    } finally {
      unregister();
    }
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(byAction('insert-toggle')).toHaveFocus();
    expect(handleAndroidBack()).toBe(false);
  });

  it('隐藏、切换或卸载的工具栏不拦截 Android 返回', () => {
    const commands = mockCommands();
    const { rerender, unmount } = render(<MobileEditorToolbar commands={commands} visible />);
    const toolbar = toolbarWithLayout();
    fireEvent.click(byAction('insert-toggle'));
    toolbar.style.visibility = 'hidden';
    act(() => { expect(handleAndroidBack()).toBe(false); });
    expect(toolbar).toHaveAttribute('data-inserting', 'true');
    rerender(<MobileEditorToolbar commands={commands} visible={false} />);
    expect(handleAndroidBack()).toBe(false);
    rerender(<MobileEditorToolbar commands={commands} visible />);
    expect(toolbarWithLayout()).not.toHaveAttribute('data-expanded');
    fireEvent.click(byAction('insert-toggle'));
    unmount();
    expect(handleAndroidBack()).toBe(false);
  });

  it('上层 Radix 通过 Escape 关闭时不连带收起工具栏，输入法合成期间也忽略 Escape', () => {
    const onEscape = vi.fn();
    render(<>
      <MobileEditorToolbar commands={mockCommands()} visible />
      <div role="dialog" tabIndex={-1} data-state="closed" onKeyDown={onEscape} />
    </>);
    const toolbar = toolbarWithLayout();
    fireEvent.click(byAction('insert-toggle'));
    const dialog = screen.getByRole('dialog');
    dialog.dataset.state = 'open';
    dialog.focus();
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(onEscape).toHaveBeenCalledWith(expect.objectContaining({ key: 'Escape' }));
    expect(toolbar).toHaveAttribute('data-expanded', 'true');
    dialog.dataset.state = 'closed';
    fireEvent.keyDown(document, { key: 'Escape', isComposing: true });
    expect(toolbar).toHaveAttribute('data-expanded', 'true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(toolbar).not.toHaveAttribute('data-expanded');
    expect(handleAndroidBack()).toBe(false);
  });

  it('插入条：展开后含 image/slash，点击后触发回调并收起', () => {
    const commands = mockCommands();
    render(<MobileEditorToolbar commands={commands} visible />);

    expect(screen.queryByTestId('mobile-editor-toolbar-insert-row')).not.toBeInTheDocument();
    fireEvent.click(byAction('insert-toggle'));
    expect(screen.getByTestId('mobile-editor-toolbar-insert-row')).toBeInTheDocument();

    fireEvent.click(byAction('image'));
    expect(commands.insertImage).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('mobile-editor-toolbar-insert-row')).not.toBeInTheDocument();

    fireEvent.click(byAction('insert-toggle'));
    fireEvent.click(byAction('slash'));
    expect(commands.openSlash).toHaveBeenCalledTimes(1);
  });

  it('可选插入命令（link/table）注入后出现在插入条', () => {
    const commands: MobileEditorToolbarCommands = {
      ...mockCommands(),
      insertLink: vi.fn(),
      insertTable: vi.fn(),
    };
    render(<MobileEditorToolbar commands={commands} visible />);

    fireEvent.click(byAction('insert-toggle'));
    fireEvent.click(byAction('link'));
    expect(commands.insertLink).toHaveBeenCalledTimes(1);

    fireEvent.click(byAction('insert-toggle'));
    fireEvent.click(byAction('table'));
    expect(commands.insertTable).toHaveBeenCalledTimes(1);
  });

  it('未注入可选命令时不渲染对应按钮', () => {
    const commands = mockCommands();
    render(<MobileEditorToolbar commands={commands} visible />);
    fireEvent.click(byAction('insert-toggle'));
    expect(byAction('link')).toBeNull();
    expect(byAction('table')).toBeNull();
    expect(byAction('codeblock')).toBeNull();
    expect(byAction('find')).toBeNull();
    expect(byAction('generateCards')).toBeNull();
  });

  it('openFind 注入后展示查找入口并触发回调', () => {
    const commands: MobileEditorToolbarCommands = {
      ...mockCommands(),
      openFind: vi.fn(),
    };
    render(<MobileEditorToolbar commands={commands} visible />);

    expandFormat();
    const find = byAction('find');
    expect(find).toBeTruthy();
    expect(find.getAttribute('aria-label')).toBe('查找');
    fireEvent.click(find);
    expect(commands.openFind).toHaveBeenCalledTimes(1);
  });

  it('generateCards 注入后展示制卡入口并触发回调', () => {
    const commands: MobileEditorToolbarCommands = {
      ...mockCommands(),
      generateCards: vi.fn(),
    };
    render(<MobileEditorToolbar commands={commands} visible />);

    expandFormat();
    const generate = byAction('generateCards');
    expect(generate).toBeTruthy();
    expect(generate.getAttribute('aria-label')).toBe('生成卡片');
    fireEvent.click(generate);
    expect(commands.generateCards).toHaveBeenCalledTimes(1);
  });

  it('toggleStrikethrough 未注入时点击删除线不抛错', () => {
    const commands = mockCommands();
    delete commands.toggleStrikethrough;
    render(<MobileEditorToolbar commands={commands} visible />);
    expect(() => fireEvent.click(byAction('strikethrough'))).not.toThrow();
  });

  it('activeStates 透传 data-active 与 aria-pressed', () => {
    const commands = mockCommands();
    render(
      <MobileEditorToolbar
        commands={commands}
        visible
        activeStates={{ bold: true, italic: false, h2: true }}
      />,
    );
    expect(byAction('bold').getAttribute('data-active')).toBe('true');
    expect(byAction('bold').getAttribute('aria-pressed')).toBe('true');
    expect(byAction('italic').getAttribute('data-active')).toBeNull();
    expect(byAction('italic').getAttribute('aria-pressed')).toBe('false');
    expandFormat();
    expect(byAction('h2').getAttribute('data-active')).toBe('true');
    expect(byAction('undo').getAttribute('aria-pressed')).toBeNull();
  });

  it('未传 activeStates 时无 data-active', () => {
    const commands = mockCommands();
    render(<MobileEditorToolbar commands={commands} visible />);
    expect(byAction('bold').getAttribute('data-active')).toBeNull();
    expect(byAction('bold').getAttribute('aria-pressed')).toBe('false');
  });

  it('插入菜单显示有序列表、代码块和任务列表的当前状态', () => {
    const commands = { ...mockCommands(), toggleOrderedList: vi.fn(), insertCodeBlock: vi.fn() };
    const { rerender } = render(<MobileEditorToolbar commands={commands} visible activeStates={{ ordered: true }} />);
    fireEvent.click(byAction('insert-toggle'));
    expect(byAction('ordered')).toHaveAttribute('aria-pressed', 'true');
    rerender(<MobileEditorToolbar commands={commands} visible activeStates={{ codeBlock: true }} />);
    expect(byAction('codeblock')).toHaveAttribute('aria-pressed', 'true');
    expect(byAction('ordered')).toHaveAttribute('aria-pressed', 'false');
    rerender(<MobileEditorToolbar commands={commands} visible activeStates={{ task: true }} />);
    expect(byAction('insert-task')).toHaveAttribute('aria-pressed', 'true');
  });

  it('按钮带 44px 命中区 class 契约，且 CSS 遵守安全区、去 transform 缓动与 reduced-transparency 规范', () => {
    const commands: MobileEditorToolbarCommands = {
      ...mockCommands(),
      generateCards: vi.fn(),
    };
    render(<MobileEditorToolbar commands={commands} visible />);

    expandFormat();
    expect(byAction('generateCards').className).toContain('mobile-editor-toolbar__btn');

    const css = readFileSync(
      resolve(process.cwd(), 'src/features/notes/components/MobileEditorToolbar.css'),
      'utf-8',
    );
    const btnRule = css.split('.mobile-editor-toolbar__btn {')[1]?.split('}')[0] ?? '';
    expect(btnRule).toMatch(/min-width:\s*44px/);
    expect(btnRule).toMatch(/min-height:\s*44px/);

    const rootRule = css.split('.mobile-editor-toolbar {')[1]?.split('}')[0] ?? '';
    expect(rootRule).not.toMatch(/transition:\s*[^;]*transform/);
    expect(rootRule).toContain('--mobile-safe-area-bottom');
    expect(rootRule).toContain('--mobile-safe-area-left');
    expect(rootRule).toContain('--mobile-safe-area-right');
    expect(css).toContain('@media (prefers-reduced-transparency: reduce)');
  });

  it('mousedown 默认 preventDefault，避免抢走编辑器焦点', () => {
    const commands = mockCommands();
    render(<MobileEditorToolbar commands={commands} visible />);
    const btn = byAction('bold');
    const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    const prevented = !btn.dispatchEvent(ev);
    expect(prevented || ev.defaultPrevented).toBe(true);
  });

  it('collapsed 时透传 data-collapsed（滚动收起态）', () => {
    const commands = mockCommands();
    const { rerender } = render(
      <MobileEditorToolbar commands={commands} visible collapsed />,
    );
    expect(screen.getByTestId('mobile-editor-toolbar').getAttribute('data-collapsed')).toBe('true');

    rerender(<MobileEditorToolbar commands={commands} visible collapsed={false} />);
    expect(screen.getByTestId('mobile-editor-toolbar').getAttribute('data-collapsed')).toBeNull();
  });

  it('Android adjustResize 键盘弹出期间（keyboardInset=0, isKeyboardShown=true）既不误折叠也不双重抬升', () => {
    keyboardState.shown = true;
    keyboardState.inset = 0;
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        offsetTop: 0,
        height: 500,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });

    const commands = mockCommands();
    render(<MobileEditorToolbar commands={commands} visible collapsed />);

    const toolbar = screen.getByTestId('mobile-editor-toolbar');
    expect(toolbar.getAttribute('data-collapsed')).toBeNull();
    expect(toolbar.style.getPropertyValue('--mobile-toolbar-keyboard-offset')).toBe('0px');
    expect(document.documentElement.style.getPropertyValue('--mobile-toolbar-keyboard-offset')).toBe('0px');
  });

  it('iOS overlay 键盘弹出期间按 keyboardInset 抬升且忽略 collapsed', () => {
    keyboardState.shown = true;
    keyboardState.inset = 320;

    const commands = mockCommands();
    render(<MobileEditorToolbar commands={commands} visible collapsed />);

    const toolbar = screen.getByTestId('mobile-editor-toolbar');
    expect(toolbar.getAttribute('data-collapsed')).toBeNull();
    expect(toolbar.style.getPropertyValue('--mobile-toolbar-keyboard-offset')).toBe('320px');
  });
});

describe('computeViewportBottomOffset & rubber-band overscroll stability', () => {
  const originalInnerHeight = window.innerHeight;
  const originalVV = window.visualViewport;
  const originalClientHeightDescriptor = Object.getOwnPropertyDescriptor(
    document.documentElement,
    'clientHeight',
  );

  afterEach(() => {
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      value: originalInnerHeight,
    });
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: originalVV,
    });
    if (originalClientHeightDescriptor) {
      Object.defineProperty(document.documentElement, 'clientHeight', originalClientHeightDescriptor);
    } else {
      delete (document.documentElement as { clientHeight?: number }).clientHeight;
    }
  });

  it('Android adjustResize 下 clientHeight > 0 且已缩小时取 Math.min(innerHeight, clientHeight)', () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 500 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: { offsetTop: 0, height: 500 } });
    expect(computeViewportBottomOffset()).toBe(0);
  });

  it('无 visualViewport 时返回 0，负向 offsetTop 橡皮筋越界不伪造正数偏移', () => {
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: null });
    expect(computeViewportBottomOffset()).toBe(0);

    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: { offsetTop: -36, height: 800 },
    });
    expect(computeViewportBottomOffset()).toBe(0);
  });

  it('按 innerHeight - (offsetTop + height) 计算键盘占用，并忽略非键盘态下的 vv.scroll 橡皮筋抖动', () => {
    const listeners = new Map<string, Set<() => void>>();
    const vv = {
      offsetTop: 0,
      height: 800,
      addEventListener: (type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });

    render(<MobileEditorToolbar commands={mockCommands()} visible />);
    const toolbar = screen.getByTestId('mobile-editor-toolbar');
    expect(toolbar.style.getPropertyValue('--mobile-toolbar-keyboard-offset')).toBe('0px');

    // iOS 非键盘态橡皮筋越界滚动：height 未收缩（或微幅地址栏伸缩 < 80px）时保持 0px 不抖动
    vv.offsetTop = -42;
    vv.height = 770;
    act(() => {
      listeners.get('scroll')?.forEach((fn) => fn());
    });
    expect(toolbar.style.getPropertyValue('--mobile-toolbar-keyboard-offset')).toBe('0px');

    // 真实视口收缩（>= 80px）时正常更新 keyboard offset
    vv.offsetTop = 0;
    vv.height = 700;
    act(() => {
      listeners.get('resize')?.forEach((fn) => fn());
    });
    expect(toolbar.style.getPropertyValue('--mobile-toolbar-keyboard-offset')).toBe('100px');

    vv.height = 400;
    act(() => {
      listeners.get('resize')?.forEach((fn) => fn());
    });
    expect(toolbar.style.getPropertyValue('--mobile-toolbar-keyboard-offset')).toBe('400px');
    expect(toolbar).toHaveAttribute('data-keyboard-open', 'true');
  });

  it('点第二次「+」关闭插入条并同步收起 data-expanded，不强制保持展开', () => {
    render(<MobileEditorToolbar commands={mockCommands()} visible />);
    const toolbar = screen.getByTestId('mobile-editor-toolbar');

    fireEvent.click(byAction('insert-toggle'));
    expect(toolbar).toHaveAttribute('data-inserting', 'true');
    expect(toolbar).toHaveAttribute('data-expanded', 'true');

    fireEvent.click(byAction('insert-toggle'));
    expect(toolbar).not.toHaveAttribute('data-inserting');
    expect(toolbar).not.toHaveAttribute('data-expanded');
    expect(screen.queryByTestId('mobile-editor-toolbar-insert-row')).not.toBeInTheDocument();
  });

  it('支持 inline-code / inline-math / math 快捷按钮并触发回调', () => {
    const commands: MobileEditorToolbarCommands = {
      ...mockCommands(),
      toggleInlineCode: vi.fn(),
      insertInlineMath: vi.fn(),
      insertMath: vi.fn(),
    };
    render(<MobileEditorToolbar commands={commands} visible activeStates={{ code: true }} />);

    const codeBtn = byAction('code');
    expect(codeBtn).toHaveAttribute('data-active', 'true');
    fireEvent.click(codeBtn);
    expect(commands.toggleInlineCode).toHaveBeenCalledTimes(1);

    fireEvent.click(byAction('insert-toggle'));
    fireEvent.click(byAction('inline-math'));
    expect(commands.insertInlineMath).toHaveBeenCalledTimes(1);

    fireEvent.click(byAction('insert-toggle'));
    fireEvent.click(byAction('math'));
    expect(commands.insertMath).toHaveBeenCalledTimes(1);
  });

  it('键盘弹起时通过 data-keyboard-open 样式清零 padding-bottom 避免底部安全区空白缝', () => {
    keyboardState.shown = true;
    keyboardState.inset = 280;
    render(<MobileEditorToolbar commands={mockCommands()} visible />);
    expect(screen.getByTestId('mobile-editor-toolbar')).toHaveAttribute('data-keyboard-open', 'true');
  });
});

describe('NotesConflictBanner Keep Both', () => {
  it('exposes Keep Both action in both collapsed banner and expanded diff view without duplicate calls', async () => {
    const action = { restoreMine: vi.fn(), mineContent: 'Mine', serverContent: 'Remote' };
    const onKeepBoth = vi.fn(async () => {});
    const onResolve = vi.fn();

    const { rerender } = render(
      <NotesConflictBanner
        conflictAction={action}
        conflictDiffOpen={false}
        onToggleDiffOpen={vi.fn()}
        conflictDiffRegionId="diff-region"
        conflictDiffLines={[
          { type: 'removed', content: 'Remote', lineNumber: { old: 1 } },
          { type: 'added', content: 'Mine', lineNumber: { new: 1 } },
        ]}
        conflictDiffStats={{ added: 1, removed: 1 }}
        conflictRemoteStatus="idle"
        onRetryFetchRemote={vi.fn()}
        onResolve={onResolve}
        onKeepBoth={onKeepBoth}
      />,
    );

    const collapsedKeepBoth = screen.getAllByRole('button', { name: '另存为冲突副本' })[0];
    await act(async () => {
      fireEvent.click(collapsedKeepBoth);
    });
    expect(onKeepBoth).toHaveBeenCalledTimes(1);
    expect(onKeepBoth).toHaveBeenCalledWith(action);

    rerender(
      <NotesConflictBanner
        conflictAction={action}
        conflictDiffOpen
        onToggleDiffOpen={vi.fn()}
        conflictDiffRegionId="diff-region"
        conflictDiffLines={[
          { type: 'removed', content: 'Remote', lineNumber: { old: 1 } },
          { type: 'added', content: 'Mine', lineNumber: { new: 1 } },
        ]}
        conflictDiffStats={{ added: 1, removed: 1 }}
        conflictRemoteStatus="idle"
        onRetryFetchRemote={vi.fn()}
        onResolve={onResolve}
        onKeepBoth={onKeepBoth}
      />,
    );

    const expandedKeepBoth = screen.getByRole('button', { name: '另存为冲突副本' });
    await act(async () => {
      fireEvent.click(expandedKeepBoth);
    });
    expect(onKeepBoth).toHaveBeenCalledTimes(2);
  });
});
