import i18next from 'i18next';
import { shift } from '@floating-ui/dom';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { BACK_PRIORITY, hasOpenRadixOverlayBesides, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { SlashProvider } from '@milkdown/kit/plugin/slash';
import type { EditorView } from '@milkdown/prose/view';
import type { EditorBlockMenuSurface, EditorBlockMenuRow } from '@/ui-sdk';
import { crepeBlockCommands } from './blockMenuCommands';
import { currentCrepeBlockKind, getNextCrepeBlockMenuIndex } from './blockMenuState';
import { isBlockTargetCurrent, resolveMenuBlockSelection, type BlockTarget } from './blockTarget';
import { canEditCrepeView, canExecuteCrepeCommand, executeCrepeCommand, LAYOUT_COMMANDS, isLayoutCommand } from './commandRegistry';
import { layoutCommandLabel } from './commandMenus';
import { officialBlockMenuEntries, blockMenuContributions, contractBlockMenuTarget } from './blockMenuContributions';
import { collectEditorBlockMenuRows, mergeEditorEntries } from '@/ui-plugins/official/editor/editorSlots';
import { getErrorMessage } from '@/utils/errorUtils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { showGlobalNotification } from '../UnifiedNotification';

const isCoarsePointer = (): boolean =>
  typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);

const openMenus = new WeakMap<EditorView, () => void>();
const labels: Record<keyof typeof crepeBlockCommands, [string, string]> = {
  paragraph: ['paragraph', '正文'],
  'heading-1': ['heading1', '一级标题'],
  'heading-2': ['heading2', '二级标题'],
  'heading-3': ['heading3', '三级标题'],
  'heading-4': ['heading4', '四级标题'],
  'heading-5': ['heading5', '五级标题'],
  'heading-6': ['heading6', '六级标题'],
  'bullet-list': ['bulletList', '无序列表'],
  'ordered-list': ['orderedList', '有序列表'],
  'task-list': ['taskList', '任务列表'],
  quote: ['quote', '引用'],
  'code-block': ['codeBlock', '代码块'],
  callout: ['callout', '提示块'],
  toggle: ['toggle', '折叠块'],
  duplicate: ['duplicate', '复制块'],
  delete: ['delete', '删除块'],
};

function menuButton(label: string) {
  const button = document.createElement('button');
  button.type = 'button';
  button.role = 'menuitem';
  button.textContent = label;
  button.addEventListener('pointerdown', event => event.preventDefault());
  return button;
}

// RUST-FIX(RF-W18-block-menu-contributions): mobile segments merge before render; old entries cannot run after unload.
/** Official segments and community rows share slot ordering; official commands retain their original focus timing. */
function blockMenuButtons(
  view: EditorView,
  target: BlockTarget,
  openGroup: (trigger: HTMLButtonElement, label: string, items: HTMLButtonElement[]) => void,
  close: () => void,
  surface: EditorBlockMenuSurface,
  officialRows: readonly EditorBlockMenuRow[],
): HTMLButtonElement[] {
  const host = blockMenuContributions(view);
  const segmentOf = (id: string) => isLayoutCommand(id) ? 'layout' : id === 'duplicate' || id === 'delete' ? 'actions'
    : id in crepeBlockCommands ? 'turn-into' : 'insert';
  const entries = mergeEditorEntries(officialBlockMenuEntries(segment => officialRows.filter(row => segmentOf(row.id) === segment)), host?.entries);
  const onError = host?.onError ?? ((_entry, error) => showGlobalNotification('error', getErrorMessage(error)));
  const rows = collectEditorBlockMenuRows(entries, contractBlockMenuTarget(view, target, surface), host?.editor ?? { options: {} }, onError);
  const currentKind = currentCrepeBlockKind(target);
  const buttons: HTMLButtonElement[] = [];
  const groups = new Map<string, HTMLButtonElement[]>();
  for (const { entry, row } of rows) {
    // Only built-in sections collapse. Plugin rows keep their position between sections.
    const segment = entry.origin === 'builtin' ? segmentOf(row.id) : 'actions';
    if (segment !== 'actions' && !groups.has(segment)) {
      const items: HTMLButtonElement[] = [];
      const label = segment === 'turn-into' ? i18next.t('notes:blockMenu.turnInto', 'Turn into')
        : segment === 'layout' ? i18next.t('notes:layout.label', 'Page layout')
          : i18next.t('notes:mobileToolbar.insert', 'Insert');
      const trigger = menuButton(label);
      trigger.dataset.group = segment;
      trigger.setAttribute('aria-haspopup', 'menu');
      trigger.setAttribute('aria-expanded', 'false');
      const arrow = document.createElement('span');
      arrow.setAttribute('aria-hidden', 'true');
      arrow.className = 'ml-auto text-lg text-muted-foreground';
      arrow.textContent = '›';
      trigger.appendChild(arrow);
      trigger.addEventListener('click', () => openGroup(trigger, label, items));
      buttons.push(trigger);
      groups.set(segment, items);
    }
    const button = menuButton(row.label);
    button.dataset.command = row.id;
    if (entry.origin === 'builtin' && row.id === currentKind) button.setAttribute('aria-current', 'true');
    if (row.destructive) button.dataset.destructive = 'true';
    button.disabled = row.disabled === true;
    button.addEventListener('click', () => {
      if (!button.isConnected || row.disabled || !canEditCrepeView(view)) return;
      if (entry.origin !== 'builtin' && !blockMenuContributions(view)?.entries.includes(entry)) return;
      if (entry.origin === 'builtin') { row.run(view); return; }
      close();
      if (!isBlockTargetCurrent(view, target)) return;
      if (!view.isDestroyed) view.focus();
      try {
        const result = row.run(view);
        if (result && typeof (result as Promise<void>).catch === 'function') {
          (result as Promise<void>).catch(error => onError(entry, error));
        }
      } catch (error) {
        onError(entry, error);
      }
    });
    (groups.get(segment) ?? buttons).push(button);
  }
  return buttons;
}

/** Programmatic menu using the pinned SlashProvider, without a slash/query in the
 * document. Crepe's built-in items clearTextInCurrentBlock and are unsafe here. */
export function openCrepeBlockCommandMenu(view: EditorView, actions = false): boolean {
  if (!canEditCrepeView(view) || view.composing) return false;
  const target = resolveMenuBlockSelection(view);
  if (!target) return false;
  openMenus.get(view)?.();
  const menu = document.createElement('div');
  menu.className = 'crepe-block-menu';
  menu.role = 'menu';
  const menuLabel = i18next.t('notes:blockMenu.label', { defaultValue: '块操作' });
  menu.setAttribute('aria-label', menuLabel);
  menu.tabIndex = -1;
  menu.hidden = true;
  const provider = new SlashProvider({
    content: menu, root: document.body, debounce: 0,
    shouldShow: () => isBlockTargetCurrent(view, target) && view.editable,
    floatingUIOptions: { strategy: 'fixed' }, offset: 8,
    // 光标两侧都放不下菜单时，单靠翻转会把行首或底部操作移出可视区域。
    middleware: [shift(() => {
      const toolbar = document.querySelector('.mobile-editor-toolbar:not([aria-hidden="true"])');
      const bottom = window.visualViewport ? window.visualViewport.offsetTop + window.visualViewport.height : window.innerHeight;
      const inset = toolbar ? Math.max(0, bottom - toolbar.getBoundingClientRect().top) : 0;
      return { padding: { top: 8, left: 8, right: 8, bottom: inset + 8 }, crossAxis: true };
    })],
  });
  let closed = false;
  const close = (refocus = false) => {
    if (closed) return;
    closed = true;
    unregisterBack();
    provider.destroy();
    observer.disconnect();
    disposeListeners();
    menu.remove();
    openMenus.delete(view);
    if (refocus && !view.isDestroyed) view.focus();
  };
  const dismiss = () => close();
  const outside = (event: Event) => {
    if (!menu.contains(event.target as Node)) close();
  };
  const officialRows: EditorBlockMenuRow[] = [];
  const showLevel = (label: string, items: HTMLButtonElement[], focus: HTMLButtonElement) => {
    const moveFocus = menu.contains(document.activeElement) || !isCoarsePointer();
    menu.setAttribute('aria-label', label);
    menu.replaceChildren(...items);
    menu.style.scrollPaddingTop = items[0]?.hasAttribute('data-back') ? `${items[0].offsetHeight}px` : '';
    menu.scrollTop = 0;
    if (moveFocus) {
      focus.focus({ preventScroll: true });
      focus.scrollIntoView?.({ block: 'nearest' });
    }
    provider.update(view);
  };
  const openGroup = (trigger: HTMLButtonElement, label: string, items: HTMLButtonElement[]) => {
    if (!menu.contains(trigger)) return;
    const back = menuButton(`‹  ${label}`);
    back.dataset.back = '';
    back.setAttribute('aria-label', `${i18next.t('common:back', 'Back')} · ${label}`);
    // Cover the menu's 5px inset as well, so scrolled commands cannot peek above Back.
    back.className = 'sticky -top-[5px] z-10 !rounded-none !bg-popover !font-medium';
    back.addEventListener('click', () => {
      trigger.setAttribute('aria-expanded', 'false');
      showLevel(menuLabel, rootButtons, trigger);
    });
    trigger.setAttribute('aria-expanded', 'true');
    showLevel(label, [back, ...items], items.find(item => !item.disabled) ?? back);
  };
  const keydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isComposingKeyEvent(event)) return;
    if (event.key === 'Escape' && hasOpenRadixOverlayBesides(null)) return;
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault();
      event.stopPropagation();
      close(event.key === 'Escape');
      return;
    }
    if (!menu.contains(document.activeElement)) return;
    const buttons = Array.from(menu.querySelectorAll('button'));
    const active = document.activeElement as HTMLButtonElement;
    if ((event.key === 'ArrowRight' && active.hasAttribute('data-group'))
      || (event.key === 'ArrowLeft' && buttons[0]?.hasAttribute('data-back'))) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'ArrowRight') active.click();
      else buttons[0].click();
      return;
    }
    const index = buttons.indexOf(active);
    const next = getNextCrepeBlockMenuIndex({
      key: event.key, activeIndex: index, itemCount: buttons.length,
      isDisabled: (position) => buttons[position].disabled,
    });
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    buttons[next].focus({ preventScroll: true });
    buttons[next].scrollIntoView?.({ block: 'nearest' });
  };
  // 移动端「块菜单」兼作斜杠菜单：除转换外补齐桌面斜杠菜单的插入项，两端能力一致
  const insertIds = actions ? [] : (['hr', 'math', 'table', 'insert-callout', 'insert-toggle'] as const);
  const insertLabels: Record<(typeof insertIds)[number], [string, string]> = {
    hr: ['notes:slashMenu.textGroup.divider', 'Divider'],
    math: ['notes:slashMenu.advancedGroup.math', 'Math'],
    table: ['notes:slashMenu.advancedGroup.table', 'Table'],
    'insert-callout': ['notes:slashMenu.advancedGroup.callout', 'Callout'],
    'insert-toggle': ['notes:toggle.slashLabel', 'Toggle list'],
  };
  for (const id of insertIds) {
    officialRows.push({ id, label: i18next.t(insertLabels[id][0], { defaultValue: insertLabels[id][1] }),
      disabled: !canExecuteCrepeCommand(view, id), run: () => {
      close();
      void executeCrepeCommand(view, id).catch(error => showGlobalNotification('error', getErrorMessage(error)));
      if (!view.isDestroyed) view.focus();
    } });
  }
  for (const id of [...Object.keys(crepeBlockCommands) as (keyof typeof crepeBlockCommands)[], ...LAYOUT_COMMANDS]) {
    if (!actions && (id === 'duplicate' || id === 'delete')) continue;
    officialRows.push({ id, destructive: id === 'delete', label: isLayoutCommand(id) ? layoutCommandLabel(id)
      : i18next.t(`notes:blockMenu.${labels[id][0]}`, { defaultValue: labels[id][1] }),
      disabled: !canExecuteCrepeCommand(view, id, { target }), run: () => {
      close();
      // The captured target stays bound to its instance/document even after focus changes.
      void executeCrepeCommand(view, id, { target }).catch(error => showGlobalNotification('error', getErrorMessage(error)));
      if (!view.isDestroyed) view.focus();
    } });
  }
  const rootButtons = blockMenuButtons(view, target, openGroup, () => close(), actions ? 'mobile-block' : 'mobile-insert', officialRows);
  menu.append(...rootButtons);
  // The menu lives on body. A kept-alive editor can move off screen without disconnecting.
  const hostInactive = () => !isBlockTargetCurrent(view, target) || !view.dom.isConnected
    || !!view.dom.closest('[inert], [hidden], .hidden');
  const observer = new MutationObserver(() => {
    if (hostInactive()) close();
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  for (let host = view.dom.parentElement; host && host !== document.body; host = host.parentElement) {
    observer.observe(host, { attributeFilter: ['inert', 'hidden', 'class'] });
  }
  const unregisterBack = registerBackHandler(() => {
    if (hostInactive()) {
      close();
      return false;
    }
    if (hasOpenRadixOverlayBesides(null)) return false;
    const back = menu.querySelector<HTMLButtonElement>('button[data-back]');
    if (back) back.click();
    else close(menu.contains(document.activeElement));
    return true;
  }, BACK_PRIORITY.overlay);
  provider.onShow = () => {
    if (!menu.hidden) return; // 软键盘/窗口变化时仅重排，不重置当前焦点。
    menu.hidden = false;
    if (!isCoarsePointer()) {
      (rootButtons.find(button => !button.disabled) ?? menu).focus({ preventScroll: true });
    }
  };
  provider.onHide = dismiss;
  openMenus.set(view, dismiss);
  const reposition = () => provider.update(view);
  const disposeListeners = registerEventEntries([
    { target: 'document', type: 'pointerdown', listener: outside, options: true },
    { target: 'document', type: 'keydown', listener: keydown as EventListener, options: true },
    { target: 'window', type: 'blur', listener: dismiss },
    { target: 'window', type: 'resize', listener: reposition },
    ...(window.visualViewport ? [{ target: window.visualViewport, type: 'resize', listener: reposition }] : []),
    { target: view.dom, type: 'compositionstart', listener: dismiss },
  ]);
  reposition();
  return true;
}
