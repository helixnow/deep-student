import { afterEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { keymap } from '@milkdown/prose/keymap';
import { Schema } from '@milkdown/prose/model';
import { EditorState, NodeSelection } from '@milkdown/prose/state';
import { EditorView } from '@milkdown/prose/view';
import { setWorkbenchHostBridge, type WorkbenchHostBridge } from '@/shared/workbenchHost';
import type { DependencyResolver } from '@/command-palette/registry/types';
import {
  NOTES_WORKSPACE_COMMAND_EVENT,
  notesCommands,
  type NotesWorkspaceCommandAction,
  type NotesWorkspaceCommandDetail,
} from '@/command-palette/modules/notes.commands';
import {
  attachMathLivePreviewHost,
  createMathLivePreviewPlugin,
  createMathLivePreviewProsePlugin,
  renderMathPreviewHtml,
  renderMathPreviewHtmlAsync,
} from '../index';

const mathTestSchema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: {
      content: 'inline*',
      group: 'block',
      parseDOM: [{ tag: 'p' }],
      toDOM() {
        return ['p', 0];
      },
    },
    math_inline: {
      group: 'inline',
      inline: true,
      atom: true,
      attrs: { value: { default: '' } },
      parseDOM: [{ tag: 'span[data-type="math_inline"]' }],
      toDOM(node) {
        return ['span', { 'data-type': 'math_inline', 'data-value': node.attrs.value }];
      },
    },
    text: { group: 'inline' },
  },
});

const innerPopupSchema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: {
      content: 'inline*',
      group: 'block',
      parseDOM: [{ tag: 'p' }],
      toDOM() {
        return ['p', 0];
      },
    },
    text: { group: 'inline' },
  },
});

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  setWorkbenchHostBridge(null);
});

function createMockCrepeMathPopup(
  hostRoot: HTMLElement,
  initialLatex: string,
  onCommitAndClose: () => void,
): {
  popupEl: HTMLDivElement;
  innerView: EditorView;
  setLatexText: (next: string) => void;
} {
  const popupEl = document.createElement('div');
  popupEl.className = 'milkdown-latex-inline-edit';
  popupEl.dataset.show = 'true';

  const containerEl = document.createElement('div');
  containerEl.className = 'container';
  const editorMount = document.createElement('div');
  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  containerEl.append(editorMount, confirmBtn);
  popupEl.appendChild(containerEl);
  hostRoot.appendChild(popupEl);

  const paragraph = innerPopupSchema.nodes.paragraph!.create(
    null,
    initialLatex ? innerPopupSchema.text(initialLatex) : undefined,
  );
  const innerView = new EditorView(editorMount, {
    state: EditorState.create({
      doc: paragraph,
      schema: innerPopupSchema,
      plugins: [
        keymap({
          Enter: () => {
            onCommitAndClose();
            return true;
          },
        }),
      ],
    }),
  });

  const setLatexText = (next: string): void => {
    const tr = innerView.state.tr.replaceWith(
      0,
      innerView.state.doc.content.size,
      next ? innerPopupSchema.text(next) : [],
    );
    innerView.dispatch(tr);
    innerView.dom.dispatchEvent(new Event('input', { bubbles: true }));
  };

  cleanups.push(() => {
    innerView.destroy();
    popupEl.remove();
  });

  return { popupEl, innerView, setLatexText };
}

describe('mathLivePreview plugin', () => {
  it('renders KaTeX HTML on demand without throwing on partial or Chinese-annotated formulas', async () => {
    const fraction = await renderMathPreviewHtmlAsync('\\frac{a}{b} + \\text{速度}');
    expect(fraction.isEmpty).toBe(false);
    expect(fraction.hasError).toBe(false);
    expect(fraction.html).toContain('katex');
    expect(fraction.html).toContain('速度');

    const empty = renderMathPreviewHtml('  \u200b  ');
    expect(empty.isEmpty).toBe(true);
    expect(empty.html).toBe('');

    const unclosed = await renderMathPreviewHtmlAsync('\\frac{1}{');
    expect(unclosed.isEmpty).toBe(false);
    expect(unclosed.hasError).toBe(true);
    expect(unclosed.html).toContain('katex-error');

    // Enforces `trust: false` even if caller passes `trust: true` in katexOptions
    const untrustedHref = await renderMathPreviewHtmlAsync('\\href{javascript:alert(1)}{click}', {
      trust: true,
    });
    expect(untrustedHref.html.toLowerCase()).not.toContain('href="javascript:');
  });

  it('mounts live KaTeX preview inside .milkdown-latex-inline-edit and updates in real time', async () => {
    const hostRoot = document.createElement('div');
    hostRoot.className = 'milkdown';
    document.body.appendChild(hostRoot);
    cleanups.push(() => hostRoot.remove());

    const outerMount = document.createElement('div');
    hostRoot.appendChild(outerMount);

    const mathNode = mathTestSchema.nodes.math_inline!.create({ value: '\\alpha + \\beta' });
    const doc = mathTestSchema.nodes.doc!.create(null, [
      mathTestSchema.nodes.paragraph!.create(null, [mathNode]),
    ]);
    let state = EditorState.create({
      doc,
      schema: mathTestSchema,
      plugins: [createMathLivePreviewProsePlugin({ placement: 'bottom' })],
    });
    state = state.apply(state.tr.setSelection(NodeSelection.create(state.doc, 1)));

    const outerView = new EditorView(outerMount, { state });
    cleanups.push(() => outerView.destroy());

    const commitSpy = vi.fn();
    const { popupEl, setLatexText } = createMockCrepeMathPopup(
      hostRoot,
      '\\frac{1}{2}',
      commitSpy,
    );

    await vi.waitFor(() => {
      const el = popupEl.querySelector<HTMLElement>('.crepe-math-live-preview');
      expect(el?.dataset.active).toBe('true');
      expect(el?.innerHTML).toContain('katex');
    });

    const previewEl = popupEl.querySelector<HTMLElement>('.crepe-math-live-preview');
    expect(previewEl).not.toBeNull();
    expect(previewEl?.dataset.placement).toBe('bottom');

    setLatexText('\\text{加速度} = \\frac{\\Delta v}{\\Delta t}');
    expect(previewEl?.innerHTML).toContain('加速度');
    expect(previewEl?.dataset.hasError).toBe('false');

    popupEl.dataset.show = 'false';
    await Promise.resolve();
    expect(previewEl?.dataset.active).toBe('false');
  });

  it('blocks premature Enter popup closure during Chinese IME composition while allowing normal Enter commit', async () => {
    const hostRoot = document.createElement('div');
    document.body.appendChild(hostRoot);
    cleanups.push(() => hostRoot.remove());

    const onRequestClose = vi.fn();
    const controller = attachMathLivePreviewHost(hostRoot, {
      placement: 'top',
      onRequestClose,
    });
    cleanups.push(() => controller.destroy());

    const commitAndClose = vi.fn();
    const { popupEl, innerView } = createMockCrepeMathPopup(
      hostRoot,
      '\\text{su}',
      commitAndClose,
    );
    await Promise.resolve();
    expect(popupEl.firstElementChild?.classList.contains('crepe-math-live-preview')).toBe(true);

    // 1. Standard `isComposing: true` Enter during Pinyin input
    const composingEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    innerView.dom.dispatchEvent(composingEnter);
    expect(commitAndClose).not.toHaveBeenCalled();
    expect(composingEnter.defaultPrevented).toBe(false);

    // 2. WebKit IME keyCode 229 Enter
    const webkitImeEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    innerView.dom.dispatchEvent(webkitImeEnter);
    expect(commitAndClose).not.toHaveBeenCalled();

    // 3. Non-composing Enter commits normally
    innerView.dom.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(commitAndClose).toHaveBeenCalledTimes(1);

    // 4. Active compositionstart -> compositionend turn right before Enter is shielded
    const bubbleKeydownSpy = vi.fn();
    innerView.dom.addEventListener('keydown', bubbleKeydownSpy);
    innerView.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    innerView.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '速度' }));
    innerView.dom.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(bubbleKeydownSpy).not.toHaveBeenCalled();
    expect(commitAndClose).toHaveBeenCalledTimes(1);

    await Promise.resolve();

    // 5. Non-composing Escape invokes onRequestClose cleanly
    innerView.dom.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        keyCode: 27,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(onRequestClose).toHaveBeenCalledTimes(1);

    // Milkdown $prose wrapper factory produces a valid Milkdown plugin function
    expect(typeof createMathLivePreviewPlugin()).toBe('function');

    // 6. Tab, Backspace, Delete, Arrow keys, and Space during IME composition are shielded from ProseMirror keymaps
    bubbleKeydownSpy.mockClear();
    innerView.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    for (const key of ['Tab', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowDown', ' ']) {
      innerView.dom.dispatchEvent(
        new KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
          isComposing: true,
        }),
      );
    }
    innerView.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    expect(bubbleKeydownSpy).not.toHaveBeenCalled();
  });
});

describe('notesCommands SOTA extensions (W2-C)', () => {
  function makeDeps(view: 'workbench' | 'learning-hub', app: string | null): DependencyResolver {
    return {
      getCurrentView: () => view,
      getFocusedWorkbenchAppTypeId: () => app,
    } as DependencyResolver;
  }

  it('preserves all 17 legacy commands and registers all 6 new SOTA workspace commands with bilingual labels', async () => {
    const expectedNew: Array<{ id: string; action: NotesWorkspaceCommandAction; shortcut?: string }> = [
      { id: 'notes.open-daily', action: 'open-daily' },
      { id: 'notes.open-course-base', action: 'open-course-base' },
      { id: 'notes.open-global-graph', action: 'open-global-graph' },
      { id: 'notes.toggle-split-pane', action: 'toggle-split-pane' },
      { id: 'notes.toggle-active-recall', action: 'toggle-active-recall' },
      { id: 'notes.open-inline-copilot', action: 'open-inline-copilot', shortcut: 'mod+j' },
    ];

    expect(notesCommands.length).toBe(17 + 6);

    let activeResource: 'note' | 'mindmap' | null = 'note';
    setWorkbenchHostBridge({
      isEnabled: () => true,
      focusedAppTypeId: () => 'notes',
      workspaceActiveResourceType: () => activeResource,
      openAppsPanel: () => {},
      toggleAppsPanel: () => {},
      activate: async () => false,
      launch: () => null,
      hasApp: () => true,
      isPdfPageActivationType: () => false,
      openPdfPage: async () => ({ delivered: false }),
      consumeHandoff: () => null,
      installLegacyNavigationFallback: () => undefined,
      hasDirtyWindows: () => false,
      runDeactivationTransaction: async () => undefined,
      flushSnapshot: async () => undefined,
    } satisfies WorkbenchHostBridge);

    const receivedActions: NotesWorkspaceCommandAction[] = [];
    const dispatchSpy = vi.spyOn(window, 'dispatchEvent').mockImplementation((ev: Event) => {
      if (ev.type === NOTES_WORKSPACE_COMMAND_EVENT) {
        const detail = (ev as CustomEvent<NotesWorkspaceCommandDetail>).detail;
        if (detail?.action) receivedActions.push(detail.action);
      }
      return true;
    });
    cleanups.push(() => dispatchSpy.mockRestore());

    for (const spec of expectedNew) {
      const cmd = notesCommands.find((c) => c.id === spec.id);
      expect(cmd, `missing ${spec.id}`).toBeDefined();
      if (spec.shortcut) {
        expect(cmd!.shortcut).toBe(spec.shortcut);
      }
      if (spec.id === 'notes.open-daily') {
        expect(cmd!.isEnabled).toBeUndefined();
      } else {
        expect(cmd!.isEnabled?.(makeDeps('workbench', 'notes'))).toBe(true);
        expect(cmd!.isEnabled?.(makeDeps('workbench', 'chat'))).toBe(false);
      }
      cmd!.execute(makeDeps('workbench', 'notes'));
    }

    expect(receivedActions).toEqual(expectedNew.map((s) => s.action));

    // Editor-scoped commands disable on mindmap tabs while workspace-scoped commands stay enabled
    activeResource = 'mindmap';
    const copilotCmd = notesCommands.find((c) => c.id === 'notes.open-inline-copilot')!;
    const recallCmd = notesCommands.find((c) => c.id === 'notes.toggle-active-recall')!;
    const dailyCmd = notesCommands.find((c) => c.id === 'notes.open-daily')!;
    expect(copilotCmd.isEnabled?.(makeDeps('workbench', 'notes'))).toBe(false);
    expect(recallCmd.isEnabled?.(makeDeps('workbench', 'notes'))).toBe(false);
    expect(dailyCmd.isEnabled?.(makeDeps('workbench', 'notes')) ?? true).toBe(true);

    // Bilingual fallback check
    if (!i18next.isInitialized) {
      await i18next.init({ lng: 'zh-CN', resources: {} });
    }
    await i18next.changeLanguage('zh-CN');
    expect(dailyCmd.name).toContain('今日');
    await i18next.changeLanguage('en-US');
    expect(dailyCmd.name).toContain('Daily');
    await i18next.changeLanguage('zh-CN');
  });
});
