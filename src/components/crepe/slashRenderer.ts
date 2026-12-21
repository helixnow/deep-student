import type {
  SlashMenuRenderContext,
  SlashMenuState,
} from '@milkdown/crepe/feature/block-edit';
import DOMPurify from 'dompurify';
import { fitMobileSlash } from './mobileSlashViewport';

type Item = SlashMenuState['groups'][number]['items'][number];
let nextId = 0;

/** Navigate the same ordered groups before and after the provider's first paint. */
export function stepSlashIndex(
  groups: readonly { items: readonly unknown[] }[], index: number, key: string,
) {
  const size = groups.reduce((n, group) => n + group.items.length, 0);
  if (!size) return -1;
  if (key === 'ArrowUp') return (index + size - 1) % size;
  if (key === 'ArrowDown') return (index + 1) % size;
  let start = 0;
  for (const group of groups) {
    const end = start + group.items.length;
    if (index < end) {
      if (key === 'ArrowLeft' && start > 0) return start - 1;
      if (key === 'ArrowRight' && end < size) return end;
      return index;
    }
    start = end;
  }
  return 0;
}

/** Crepe owns positioning, filtering and command execution. Its renderer
 * contract also supplies the unfiltered catalog before the first slash. */
export function createSlashRenderer(host: SlashMenuRenderContext, editor: () => HTMLElement | undefined) {
  const root = host.container;
  const list = document.createElement('div');
  list.id = 'ds-slash-' + ++nextId;
  list.className = 'menu-groups';
  list.setAttribute('role', 'listbox');
  root.dataset.dsMenu = 'true';
  root.append(list);
  let rows: HTMLElement[] = [];
  let items: Item[] = [];
  let state: SlashMenuState | undefined;
  let index = -1;
  let lastX = -1;
  let lastY = -1;

  // Reopening the menu and narrowing a filter should not reparse the same SVG.
  const icons = new Map<string, DocumentFragment>();
  function iconFor(markup: string) {
    const old = icons.get(markup);
    if (old) return old.cloneNode(true);
    // Contributions may supply markup. Only allow inert icon primitives.
    const safe = DOMPurify.sanitize(markup, {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: ['svg', 'path', 'circle', 'g', 'rect', 'ellipse', 'line', 'polyline', 'polygon', 'kbd'],
      ALLOWED_ATTR: ['class', 'width', 'height', 'viewBox', 'fill', 'stroke', 'stroke-width', 'stroke-linecap',
        'stroke-linejoin', 'd', 'cx', 'cy', 'x', 'y', 'r', 'rx', 'ry', 'x1', 'y1', 'x2', 'y2', 'points',
        'fill-rule', 'clip-rule', 'transform', 'opacity'],
    });
    if (icons.size < 128) icons.set(markup, safe);
    return safe.cloneNode(true);
  }

  function clearActive() {
    const dom = editor();
    if (dom?.getAttribute('aria-controls') === list.id) {
      dom.removeAttribute('aria-controls');
      dom.removeAttribute('aria-activedescendant');
    }
  }

  function select(next: number, reveal: boolean) {
    const row = rows[next];
    if (!row) return;
    if (index !== next) {
      rows[index]?.classList.remove('hover');
      rows[index]?.setAttribute('aria-selected', 'false');
      index = next;
      row.classList.add('hover');
      row.setAttribute('aria-selected', 'true');
      const dom = editor();
      dom?.setAttribute('aria-controls', list.id);
      dom?.setAttribute('aria-activedescendant', row.id);
    }
    if (!reveal) return;
    const box = list.getBoundingClientRect();
    const tile = row.getBoundingClientRect();
    if (tile.top < box.top + 4) list.scrollTop -= box.top + 4 - tile.top;
    else if (tile.bottom > box.bottom - 4) list.scrollTop += tile.bottom - box.bottom + 4;
  }

  let releaseFit: (() => void) | undefined;
  function update(value: SlashMenuState) {
    releaseFit?.();
    releaseFit = undefined;
    state = value;
    index = -1;
    items = [];
    rows = [];
    if (!value.show) {
      clearActive();
      list.replaceChildren();
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const group of value.groups) {
      const section = document.createElement('div');
      section.className = 'menu-group';
      section.setAttribute('role', 'group');
      section.setAttribute('aria-label', group.label);
      if (!value.filter && group.label) {
        const title = document.createElement('h6');
        title.textContent = group.label;
        section.append(title);
      }
      const ul = document.createElement('ul');
      ul.setAttribute('role', 'presentation');
      for (const item of group.items) {
        const row = document.createElement('li');
        row.id = list.id + '-' + rows.length;
        row.dataset.index = String(rows.length);
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');
        const icon = document.createElement('span');
        icon.className = 'milkdown-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.append(iconFor(item.icon || ''));
        const label = document.createElement('span');
        label.textContent = item.label;
        row.append(icon, label);
        rows.push(row);
        items.push(item);
        ul.append(row);
      }
      section.append(ul);
      fragment.append(section);
    }
    list.replaceChildren(fragment);
    releaseFit = fitMobileSlash(root, list, editor);
    list.scrollTop = 0;
    if (rows.length) select(0, false);
    else clearActive();
  }

  function hit(event: Event) {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-index]') : null;
    return row && list.contains(row) ? rows.indexOf(row) : -1;
  }
  // No pointerup action. A touch that scrolls or gets cancelled must not run a command.
  list.onmousedown = e => e.preventDefault();
  list.onpointermove = e => {
    if (e.pointerType === 'touch' || e.buttons || (lastX === e.clientX && lastY === e.clientY)) return;
    lastX = e.clientX;
    lastY = e.clientY;
    select(hit(e), false);
  };
  list.onclick = e => {
    const item = items[hit(e)];
    if (item && state?.show) host.run(item);
  };

  function key(event: KeyboardEvent) {
    if (!state?.show || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || !items.length) return false;
    const code = event.key;
    if (code === 'Escape') host.hide();
    else if (code === 'Enter') host.run(items[index]);
    else if (code.startsWith('Arrow')) {
      select(stepSlashIndex(state.groups, index, code), true);
    } else return false;
    event.preventDefault();
    // The scroll controller also listens on window capture to cancel wheel momentum.
    if (code.startsWith('Arrow')) event.stopPropagation();
    else event.stopImmediatePropagation();
    return true;
  }

  return {
    update, key, select, hide: host.hide,
    destroy() {
      releaseFit?.();
      clearActive();
      state = undefined;
      icons.clear();
      items = [];
      rows = [];
      list.onpointermove = list.onclick = list.onmousedown = null;
      list.remove();
    },
  };
}
