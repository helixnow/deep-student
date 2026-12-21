import i18next from 'i18next';
import { CellSelection, selectedRect, setCellAttr } from '@milkdown/prose/tables';
import type { EditorView } from '@milkdown/prose/view';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { deleteGfmColumns, deleteGfmRows } from './commands';

const blockSelector = '.milkdown-table-block';
const cellButtonSelector = '.cell-handle .button-group button';
const directions = ['left', 'center', 'right'] as const;
const labelled = new WeakMap<Element, string>();

// Milkdown renders icon-only buttons. Use the same names as the mobile
// commands and keep the drag preview out of the accessibility tree.
export function labelTableControls(table: HTMLTableElement) {
  const block = table.closest(blockSelector);
  if (!block) return;
  const language = i18next.language ?? '';
  if (labelled.get(block) === language) return;
  labelled.set(block, language);
  block.querySelector('.drag-preview')?.setAttribute('aria-hidden', 'true');
  const label = (selector: string, key: string, fallback: string) => {
    const button = block.querySelector(selector);
    button?.setAttribute('aria-label', i18next.t(key, { defaultValue: fallback }) || fallback);
  };
  label('[data-role="x-line-drag-handle"] button', 'notes:mobileToolbar.tableAddRow', '添加行');
  label('[data-role="y-line-drag-handle"] button', 'notes:mobileToolbar.tableAddColumn', '添加列');
  label('[data-role="row-drag-handle"] button', 'notes:mobileToolbar.tableDeleteRow', '删除行');
  label('[data-role="col-drag-handle"] button:last-child', 'notes:mobileToolbar.tableDeleteColumn', '删除列');
  const columns = block.querySelectorAll('[data-role="col-drag-handle"] button');
  directions.forEach((direction, i) => {
    const name = i18next.t(`notes:editor.image.align_${direction}`) || ['左对齐', '居中', '右对齐'][i];
    const label = language.startsWith('en') ? `${i18next.t('notes:editor.image.align')} ${name}` : name;
    columns[i]?.setAttribute('aria-label', label);
  });
}

// Crepe's group buttons normally run on pointerdown against the global
// selection, then their click bubbles to the parent row/column selector.
// Verify the owner first and service native keyboard clicks exactly once.
export function bindTableControls(view: EditorView, safeDelete: () => boolean) {
  const owns = (button: Element, selection: CellSelection) =>
    view.nodeDOM(selection.$anchorCell.before(-1)) === button.closest(blockSelector);

  const activate = (event: MouseEvent) => {
    if (!(event.target instanceof Element)) return;
    // The add command remounts its table node view, detaching the focused
    // button. Return focus before the click reaches Crepe's own command.
    if (event.type === 'click' && view.editable && event.target.closest('.milkdown-table-block .add-button')) {
      view.focus();
      return;
    }
    const button = event.target.closest(cellButtonSelector);
    if (!button || !button.closest(blockSelector)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.button !== 0 || (event.type === 'click' && event.detail !== 0)) return;
    const { state, dispatch } = view;
    const { selection } = state;
    if (!view.editable || !(selection instanceof CellSelection) || !owns(button, selection)) return;
    if (button.closest('[data-role="row-drag-handle"]')) {
      if (!selection.isRowSelection() || selectedRect(state).top === 0) return;
      if (!safeDelete()) deleteGfmRows(state, dispatch);
    } else if (button.closest('[data-role="col-drag-handle"]')) {
      if (!selection.isColSelection()) return;
      const index = Array.from(button.parentElement!.children).indexOf(button);
      if (index === 3) {
        if (!safeDelete()) deleteGfmColumns(state, dispatch);
      } else if (directions[index]) {
        setCellAttr('alignment', directions[index])(state, dispatch);
      }
    }
    view.focus();
  };

  const keydown = (event: KeyboardEvent) => {
    const button = event.target instanceof Element && event.target.closest('.handle button');
    if (!button || !button.closest(blockSelector)) return;
    event.stopPropagation();
    if (event.key === 'Escape' && !isComposingKeyEvent(event)) {
      event.preventDefault();
      button.closest('.button-group')?.setAttribute('data-show', 'false');
      view.focus();
    }
  };

  view.dom.addEventListener('pointerdown', activate, true);
  view.dom.addEventListener('click', activate, true);
  view.dom.addEventListener('keydown', keydown, true);
  return () => {
    view.dom.removeEventListener('pointerdown', activate, true);
    view.dom.removeEventListener('click', activate, true);
    view.dom.removeEventListener('keydown', keydown, true);
  };
}
