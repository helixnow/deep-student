import type { SlashMenuRenderContext } from '@milkdown/crepe/feature/block-edit';
import { createSlashRenderer, stepSlashIndex } from './slashRenderer';
import type { Ctx } from '@milkdown/kit/ctx';
import type { EditorView } from '@milkdown/prose/view';
import i18next from 'i18next';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { isNotionEditing } from './editingProfile';
import { canEditCrepeView, executeCrepeCommand, type CrepeCommandId } from './commandRegistry';
import { anchorRectFromView, createSuggestOverlay } from './plugins/shared/suggestOverlay';
import { forgetAddedParagraph, markAddedParagraph, readSlashQuery, type SlashQuery } from './slashQuery';

interface MenuItem {
  key: string;
  label: string;
  icon: string;
  onRun?: (ctx: Ctx) => void;
}
interface MenuGroup { key: string; items: MenuItem[] }

// Only advertise line-start input rules supported by this editor. GFM's
// checkbox rule requires an existing list item, hence the leading "- ".
const SLASH_INPUT_HINTS: Readonly<Record<string, string>> = {
  h1: '#', h2: '##', h3: '###', h4: '####', h5: '#####', h6: '######',
  quote: '&gt;', 'bullet-list': '-', 'ordered-list': '1.', 'task-list': '- [ ]',
  callout: '[!note]',
};

const NOTION_HINTS: Readonly<Record<string, string>> = {
  quote: '&quot;', toggle: '&gt;', 'task-list': '[]',
};

export const SLASH_MENU_SEARCH_ALIASES: Readonly<Record<string, readonly string[]>> = {
  text: ['text', 'paragraph', 'plain', 'p'],
  h1: ['h1', '#', 'heading1', 'heading 1', 'title 1'],
  h2: ['h2', '##', 'heading2', 'heading 2', 'title 2'],
  h3: ['h3', '###', 'heading3', 'heading 3', 'title 3'],
  h4: ['h4', '####', 'heading4', 'heading 4', 'title 4'],
  h5: ['h5', '#####', 'heading5', 'heading 5', 'title 5'],
  h6: ['h6', '######', 'heading6', 'heading 6', 'title 6'],
  quote: ['quote', 'blockquote', 'citation'],
  divider: ['divider', 'hr', 'line', 'rule', 'horizontal'],
  'bullet-list': ['bullet', 'bullet-list', 'ul', 'unordered', 'list'],
  'ordered-list': ['ordered', 'ordered-list', 'ol', 'numbered', 'number'],
  'task-list': ['task', 'task-list', 'todo', 'check', 'checkbox'],
  image: ['image', 'img', 'picture', 'photo'],
  code: ['code', 'codeblock', 'code-block', 'fence', 'pre'],
  table: ['table', 'tab', 'grid'],
  math: ['math', 'latex', 'katex', 'formula', 'equation'],
  callout: ['callout', 'admonition', 'alert', 'note', 'tip', 'warning'],
  toggle: ['toggle', 'collapse', 'fold', 'details'],
  'insert-columns': ['columns', 'col', 'two-column', '2col', 'layout'],
  'insert-cornell': ['cornell', 'notes'],
  'convert-columns': ['columns', 'convert-columns'],
  'convert-cornell': ['cornell', 'convert-cornell'],
  'convert-cornell-template': ['cornell', 'template'],
  'unwrap-columns': ['unwrap', 'uncolumns', 'flatten'],
};

/**
 * Enhances Crepe's GroupBuilder so `/h1`, `/table`, `/code`, `/math`, etc. match in `zh-CN`
 * during Crepe's filter pass (`typeof item.index !== 'number'`), while rendering pure localized
 * UI labels once Crepe assigns `item.index` immediately after filtering.
 */
export function attachSlashMenuSearchAliases(builder: {
  build: () => MenuGroup[];
}, input?: ReturnType<typeof createSlashInput>): void {
  const rawBuild = builder.build.bind(builder);
  builder.build = () => {
    const groups = rawBuild();
    const isSyntheticFixture = groups.some((group) =>
      group.items.some((item) => typeof item.icon === 'string' && item.icon.startsWith('builtin:')),
    );
    if (isSyntheticFixture) return groups;

    const ranked = input?.rank(groups) ?? groups;
    for (const group of ranked) {
      for (const item of group.items) {
        const key = typeof item.key === 'string' ? item.key : '';
        const aliases = SLASH_MENU_SEARCH_ALIASES[key];
        if (!aliases || aliases.length === 0) continue;
        if (Object.getOwnPropertyDescriptor(item, 'label')?.get) continue;

        // Crepe renders a sanitized icon followed by a plain-text label.
        // Keep hints out of the label so they don't change filtering.
        const hint = isNotionEditing() ? NOTION_HINTS[key] ?? SLASH_INPUT_HINTS[key] : SLASH_INPUT_HINTS[key];
        if (hint && typeof item.icon === 'string') {
          item.icon += '<kbd class="notes-slash-hint" aria-hidden="true">' + hint + ' ␣</kbd>';
        }
        const displayLabel = String(item.label ?? '');
        const searchableLabel = `${displayLabel}\n${aliases.join(' ')}`;
        Object.defineProperty(item, 'label', {
          enumerable: true,
          configurable: true,
          get() {
            return typeof (item as { index?: unknown }).index === 'number'
              ? displayLabel
              : searchableLabel;
          },
        });
      }
    }
    return ranked;
  };
}

const turnCommands: Readonly<Record<string, CrepeCommandId>> = {
  text: 'paragraph', h1: 'heading-1', h2: 'heading-2', h3: 'heading-3',
  h4: 'heading-4', h5: 'heading-5', h6: 'heading-6',
  'bullet-list': 'bullet-list', 'ordered-list': 'ordered-list', 'task-list': 'task-list',
  quote: 'quote', code: 'code-block', callout: 'callout', toggle: 'toggle',
};

function rankOf(item: MenuItem, filter: string): number {
  if (!filter) return 0;
  const names = [item.label.toLowerCase(), ...(SLASH_MENU_SEARCH_ALIASES[item.key] ?? [])];
  if (names.includes(filter)) return 0;
  if (names.some(name => name.startsWith(filter))) return 1;
  return names.some(name => name.includes(filter)) ? 2 : 3;
}

function matches(items: MenuItem[], filter: string): MenuItem[] {
  const ranked = items.map(item => ({ item, rank: rankOf(item, filter) })).filter(hit => hit.rank < 3);
  ranked.sort((a, b) => a.rank - b.rank);
  // On an exact alias, do not let the old hover index select a substring hit.
  return ranked.filter(hit => !filter || ranked[0]?.rank !== 0 || hit.rank === 0).map(hit => hit.item);
}

function orderGroups(groups: MenuGroup[], filter: string) {
  if (!filter) return groups;
  const ordered = matches(groups.flatMap(group => group.items), filter);
  const order = new Map(ordered.map((item, index) => [item.key, index]));
  const byRank = (a: MenuItem, b: MenuItem) => order.get(a.key)! - order.get(b.key)!;
  return groups.map(group => ({
    ...group,
    items: group.items.filter(item => order.has(item.key)).sort(byRank),
  })).filter(group => group.items.length).sort((a, b) => byRank(a.items[0], b.items[0]));
}

function sameQuery(a: SlashQuery | null, b: SlashQuery | null) {
  return a?.from === b?.from && a?.to === b?.to && a?.filter === b?.filter &&
    a?.turn === b?.turn && a?.inList === b?.inList;
}

/** The menu renderer consumes Crepe's filtered groups. The live snapshot
 * covers the interval before its debounced first render and between queries. */
export function createSlashInput(container: HTMLElement, composing: () => boolean) {
  let view: EditorView | undefined;
  let ctx: Ctx | undefined;
  let menu: ReturnType<typeof createSlashRenderer> | undefined;
  function renderMenu(host: SlashMenuRenderContext) {
    menu?.destroy();
    const renderer = createSlashRenderer(host, () => view?.dom);
    menu = renderer;
    return {
      ...renderer,
      update(state: Parameters<typeof renderer.update>[0]) {
        renderer.update(state);
        if (state.show && pending && sameQuery(pending.query, rendered)) {
          const index = state.groups.flatMap(g => g.items).findIndex(item => item.key === pending?.key);
          if (index >= 0) renderer.select(index, true);
          pending = null;
        }
      },
    };
  }
  let catalog: MenuGroup[] = [];
  let pending: { query: SlashQuery; key: string } | null = null;
  let rendered: SlashQuery | null = null;
  let beforeAdd: EditorView['state']['doc'] | undefined;
  let contextual: SlashQuery | null = null;
  let dismissed: SlashQuery | null = null;
  const picker = createSuggestOverlay<MenuItem>({
    className: 'crepe-turn-suggest',
    decorateItem(row, item) { row.textContent = item.label; },
    renderPlaceholder: () => null,
  });

  function rank(groups: MenuGroup[]) {
    // Take copies before Crepe adds label getters, filtered indexes and icon hints.
    catalog = groups.map(group => ({ ...group, items: group.items.map(item => ({ ...item })) }));
    rendered = view && !view.isDestroyed ? readSlashQuery(view.state, view) : null;
    const filter = rendered?.filter ?? '';
    // Pointer-up may land just as the query changes. Never apply a stale row.
    for (const group of groups) for (const item of group.items) {
      const run = item.onRun;
      if (run) item.onRun = context => {
        if (!view || view.isDestroyed || composing() || view.composing) return;
        const live = readSlashQuery(view.state, view);
        if (live && !live.turn && !live.inList && live.filter === filter) run(context);
      };
    }
    if (!rendered || rendered.turn || rendered.inList || !rendered.filter) return groups;
    const ordered = orderGroups(groups, rendered.filter);
    if (rendered.filter === 'equation') {
      const math = groups.flatMap(group => group.items).find(item => item.key === 'math');
      if (math) math.label = i18next.t('notes:mobileToolbar.inlineMath', 'Inline equation');
    }
    return ordered;
  }

  function onHandle(event: Event) {
    if (!view || view.isDestroyed || !(event.target instanceof Element)) return;
    if (!event.target.closest('.milkdown-block-handle .operation-item:first-child')) return;
    beforeAdd = view.state.doc;
    // The Vue add handler dispatches synchronously in this same pointerup.
    queueMicrotask(() => { beforeAdd = undefined; });
  }
  const close = () => {
    contextual = null;
    if (picker.isOpen()) picker.close();
  };
  const onBlur = () => {
    pending = null;
    if (view) forgetAddedParagraph(view);
    close();
  };
  function pick(item: MenuItem) {
    if (!view || view.isDestroyed || composing() || view.composing || !contextual ||
        !picker.getItems().includes(item) || !sameQuery(readSlashQuery(view.state, view), contextual)) return;
    const id = turnCommands[item.key];
    if (!id) return;
    close();
    void executeCrepeCommand(view, id, { slash: true });
  }
  function update() {
    if (!view || view.isDestroyed || !view.hasFocus() || !canEditCrepeView(view) || view.composing || composing()) {
      close();
      return;
    }
    if (beforeAdd && beforeAdd !== view.state.doc) {
      markAddedParagraph(view);
      beforeAdd = undefined;
    }
    const query = readSlashQuery(view.state, view);
    if (!query) forgetAddedParagraph(view);
    if (!sameQuery(query, dismissed)) dismissed = null;
    if (pending && !sameQuery(query, pending.query)) pending = null;
    if (!query || dismissed || (!query.turn && !query.inList)) {
      close();
      return;
    }
    if (sameQuery(query, contextual)) return;
    // Crepe's built-in provider deliberately excludes lists and mid-block '/'.
    // Only offer conversions here. They reuse the block commands and preserve
    // surrounding text, list siblings and the editor's single undo transaction.
    const items = matches(catalog.flatMap(g => g.items).filter(item => Object.hasOwn(turnCommands, item.key)), query.filter);
    if (!items.length) { close(); return; }
    contextual = query;
    const rect = anchorRectFromView(view, query.to);
    if (picker.isOpen()) {
      picker.moveAnchor(rect);
      picker.update(items);
    } else {
      picker.open(rect, items, pick);
      picker.setHint(i18next.t('notes:blockMenu.turnInto', 'Turn into'));
    }
  }

  function onKey(event: KeyboardEvent) {
    if (!view || view.isDestroyed || !ctx || !view.hasFocus() || event.defaultPrevented ||
        composing() || view.composing || isComposingKeyEvent(event)) return;
    if (event.target instanceof Node && !view.dom.contains(event.target)) return;
    if (!['Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(event.key)) return;
    // Modified arrows and Enter belong to the editor, even in /turn and lists.
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    const live = readSlashQuery(view.state, view);
    if (!live || sameQuery(live, dismissed) || !canEditCrepeView(view)) return;
    if (picker.isOpen() && contextual && sameQuery(live, contextual)) {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === 'Escape') { dismissed = live; close(); }
      else if (event.key === 'Enter') pick(picker.getItems()[picker.getSelectedIndex()]);
      else picker.setSelected(picker.getSelectedIndex() + (event.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    if (live.turn || live.inList) return;
    if (sameQuery(live, rendered) && menu?.key(event)) {
      if (event.key === 'Escape') {
        dismissed = live;
        forgetAddedParagraph(view);
      }
      return;
    }

    // Crepe debounces menu updates by 20 ms. Until the rows arrive, consume
    // navigation for valid queries so it cannot move the caret into a sibling.
    const groups = orderGroups(catalog, live.filter);
    const items = groups.flatMap(group => group.items);
    if (!items.length) return;
    const index = pending && sameQuery(pending.query, live)
      ? Math.max(0, items.findIndex(item => item.key === pending?.key)) : 0;
    if (event.key.startsWith('Arrow')) {
      pending = { query: live, key: items[stepSlashIndex(groups, index, event.key)].key };
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === 'Escape') {
      dismissed = live;
      pending = null;
      forgetAddedParagraph(view);
      menu?.hide(); // Cancels the provider's outstanding show timer.
    } else {
      if (!live.filter && !pending && !container.querySelector('.milkdown-slash-menu[data-show="true"]')) return;
      const hit = items[index];
      if (!hit.onRun) return;
      pending = null;
      hit.onRun(ctx);
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  // Wait for ProseMirror and the host composition guard to settle first.
  const finishComposition = () => queueMicrotask(update);
  const unregister = registerEventEntries([
    { target: 'window', type: 'keydown', listener: onKey, options: true },
    { target: container, type: 'pointerup', listener: onHandle, options: true },
  ]);
  return {
    bind(current: EditorView, context: Ctx) {
      view = current;
      ctx = context;
      view.dom.addEventListener('blur', onBlur);
      view.dom.addEventListener('compositionend', finishComposition);
    },
    renderMenu,
    rank,
    update,
    destroy() {
      unregister();
      if (view) forgetAddedParagraph(view);
      view?.dom.removeEventListener('blur', onBlur);
      view?.dom.removeEventListener('compositionend', finishComposition);
      picker.destroy();
      menu?.destroy();
      menu = undefined;
      view = undefined;
      ctx = undefined;
    },
  };
}
