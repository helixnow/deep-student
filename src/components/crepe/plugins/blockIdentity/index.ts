import { createTimer, type MilkdownPlugin } from '@milkdown/kit/ctx';
import { nodesCtx, schemaTimerCtx, remarkPluginsCtx, parserCtx, prosePluginsCtx, SchemaReady } from '@milkdown/kit/core';
import { Fragment, Slice, type Node as ProseNode } from '@milkdown/prose/model';
import { Plugin, PluginKey } from '@milkdown/prose/state';
import { BLOCK_ID_ATTR, BLOCK_ID_PATTERN, blockMarker, newBlockId, remarkBlockIdentity } from './markdown';
import { handleBlockLinkClick } from './links';
import { normalizeMarkdown } from '../../normalizeMarkdown';

export * from './markdown';
export * from './links';

export const blockIdentityKey = new PluginKey<boolean>('dsBlockIdentity');
const hasRootIdentity = (doc: ProseNode) => {
  for (let i = 0; i < doc.childCount; i += 1) {
    if (doc.child(i).attrs[BLOCK_ID_ATTR]) return true;
  }
  return false;
};

/** Copy creates new identities; nested nodes never advertise stable addresses. */
export function copyBlockWithFreshIdentity(node: ProseNode, root = true): ProseNode {
  if (node.isText) return node;
  const children: ProseNode[] = [];
  node.forEach(child => children.push(copyBlockWithFreshIdentity(child, false)));
  return node.type.create({ ...node.attrs,
    ...(BLOCK_ID_ATTR in node.attrs ? { [BLOCK_ID_ATTR]: root && node.attrs[BLOCK_ID_ATTR] ? newBlockId() : null } : {}),
  }, Fragment.fromArray(children), node.marks);
}

/** Extend the actual registered schema after its own dependencies have settled. */
function identitySchema(): MilkdownPlugin {
  const ready = createTimer('BlockIdentitySchemaReady');
  return ctx => {
    ctx.record(ready);
    ctx.update(schemaTimerCtx, timers => [...timers, ready]);
    return async () => {
      await Promise.all(ctx.get(schemaTimerCtx).filter(timer => timer !== ready).map(timer => ctx.wait(timer)));
      ctx.update(remarkPluginsCtx, plugins => [...plugins, { plugin: remarkBlockIdentity, options: undefined }]);
      ctx.update(nodesCtx, nodes => nodes.map(([name, spec]): (typeof nodes)[number] => {
        if (name === 'doc') return [name, { ...spec,
          parseMarkdown: { ...spec.parseMarkdown, runner(state, node, type) {
            state.openNode(type);
            for (const child of node.children ?? []) {
              const parent = state.top()!;
              const before = parent.content.length;
              state.next(child);
              const id = child[BLOCK_ID_ATTR];
              if (!id) continue;
              if (parent.content.length !== before + 1) throw new Error('Identity block did not parse as one node.');
              const parsed = parent.pop()!;
              if (!(BLOCK_ID_ATTR in parsed.attrs)) throw new Error('Unsupported identity block schema.');
              parent.push(parsed.type.create({ ...parsed.attrs, [BLOCK_ID_ATTR]: id }, parsed.content, parsed.marks));
            }
          } },
          toMarkdown: { ...spec.toMarkdown, runner(state, node) {
            state.openNode('root');
            const seen = new Set<string>();
            node.forEach(child => {
              const id = child.attrs[BLOCK_ID_ATTR];
              if (id) {
                if (seen.has(id)) throw new Error(`Duplicate block ID: ${id}`);
                seen.add(id);
                state.addNode('html', undefined, blockMarker(id));
              }
              if (id && child.type.name === 'paragraph' && !child.content.size) state.addNode('html', undefined, '<br />');
              else state.next(child);
            });
          } },
        }];
        if (!spec.group?.split(' ').includes('block')) return [name, spec];
        return [name, { ...spec, attrs: { ...spec.attrs, [BLOCK_ID_ATTR]: { default: null } },
          toDOM: spec.toDOM ? (node) => {
            const dom = spec.toDOM!(node);
            if (!node.attrs[BLOCK_ID_ATTR] || !Array.isArray(dom)) return dom;
            const [tag, attrs, ...rest] = dom;
            const data = { 'data-ds-block-id': node.attrs[BLOCK_ID_ATTR] };
            return attrs && typeof attrs === 'object' && !Array.isArray(attrs) && !(attrs instanceof window.Node)
              ? [tag, { ...attrs, ...data }, ...rest] : [tag, data, ...dom.slice(1)];
          } : undefined,
          parseDOM: spec.parseDOM?.map(rule => 'tag' in rule ? { ...rule, getAttrs(dom) {
            const attrs = rule.getAttrs ? rule.getAttrs(dom) : rule.attrs ?? {};
            if (attrs === false) return false;
            const id = typeof dom === 'string' ? null : dom.getAttribute('data-ds-block-id');
            return { ...attrs, [BLOCK_ID_ATTR]: id && BLOCK_ID_PATTERN.test(id) ? id : null };
          } } : rule),
        }];
      }));
      ctx.done(ready);
      return () => {
        if (ctx.isInjected(schemaTimerCtx)) {
          ctx.update(schemaTimerCtx, timers => timers.filter(timer => timer !== ready));
        }
        ctx.clearTimer(ready);
      };
    };
  };
}

export function blockIdentityPlugin() {
  const cleanContainerSubtrees = new WeakSet<ProseNode>();
  const behavior: MilkdownPlugin = ctx => async () => {
    await ctx.wait(SchemaReady);
    const plugin = new Plugin({
    key: blockIdentityKey,
    state: {
      init: (_config, state) => hasRootIdentity(state.doc),
      apply: (tr, enabled) => tr.getMeta(blockIdentityKey) ?? (enabled || hasRootIdentity(tr.doc)),
    },
    props: {
      handleDOMEvents: { click: handleBlockLinkClick },
      handlePaste(view, event, slice) {
        const data = event.clipboardData;
        const { $from, $to } = view.state.selection;
        if (!view.editable || !data || $from.parent.type.spec.code) return false;
        const html = data.getData('text/html');
        const text = data.getData('text/plain');
        const inParagraph = $from.depth === 1 && $from.parent.type.name === 'paragraph' && $from.sameParent($to);
        const startsWithList = (content: Fragment) =>
          ['ordered_list', 'bullet_list'].includes(content.firstChild?.type.name ?? '');
        // An open first list item would merge into the paragraph, promoting
        // its nested items. Preserve internal PM slices and in-list editing.
        if (html || !text.includes('<!-- ds:block-id=')) {
          if (!inParagraph || data.files?.length || data.getData('vscode-editor-data') || html.includes('data-pm-slice')) return false;
          if (!html && !/^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]/.test(text)) return false;
          const content = html ? slice.content : ctx.get(parserCtx)(text)?.content;
          if (!content || !startsWithList(content)) return false;
          view.dispatch(view.state.tr.replaceSelection(new Slice(content, 0, 0)).setMeta('uiEvent', 'paste').scrollIntoView());
          return true;
        }
        try {
          normalizeMarkdown(ctx, text);
          const parsed = ctx.get(parserCtx)(text);
          if (!parsed) return true;
          const nodes: ProseNode[] = [];
          parsed.forEach(node => nodes.push(copyBlockWithFreshIdentity(node, Boolean(blockIdentityKey.getState(view.state)))));
          const content = Fragment.fromArray(nodes);
          const inserted = inParagraph && startsWithList(content) ? new Slice(content, 0, 0) : Slice.maxOpen(content);
          view.dispatch(view.state.tr.replaceSelection(inserted).setMeta('uiEvent', 'paste'));
        } catch { /* Reject malformed/colliding imports without altering the document. */ }
        return true;
      },
      transformPasted(slice, view) {
        if (view.dragging?.move) return slice;
        const nodes: ProseNode[] = [];
        // A clipboard paste must not bypass the explicit whole-note format upgrade
        // (or generate metadata for an unknown/unloaded legacy suffix).
        slice.content.forEach(node => nodes.push(copyBlockWithFreshIdentity(node, Boolean(blockIdentityKey.getState(view.state)))));
        return new Slice(Fragment.fromArray(nodes), slice.openStart, slice.openEnd);
      },
    },
    appendTransaction(transactions, _old, state) {
      if (!transactions.some(tr => tr.docChanged)) return null;
      const seen = new Set<string>();
      const tr = state.tr;
      const identityEnabled = Boolean(blockIdentityKey.getState(state));
      state.doc.forEach((rootNode, rootPos) => {
        const id = rootNode.attrs[BLOCK_ID_ATTR];
        if (!id) {
          // After an explicit whole-note upgrade, user-created root blocks join the
          // existing envelope. The unpersisted empty trailing paragraph is not a block.
          if (identityEnabled && BLOCK_ID_ATTR in rootNode.attrs
            && !(rootNode === state.doc.lastChild && rootNode.type.name === 'paragraph' && !rootNode.content.size)) {
            tr.setNodeMarkup(rootPos, undefined, { ...rootNode.attrs, [BLOCK_ID_ATTR]: newBlockId() });
          }
        } else if (seen.has(id)) {
          tr.setNodeMarkup(rootPos, undefined, { ...rootNode.attrs, [BLOCK_ID_ATTR]: newBlockId() });
        } else {
          seen.add(id);
        }

        // Prune leaf/textblock roots immediately; for container roots, clear any
        // stray nested block IDs without ever recursing into inline/text/formula children.
        if (rootNode.isTextblock || rootNode.inlineContent || rootNode.isLeaf || cleanContainerSubtrees.has(rootNode)) {
          return;
        }
        let nestedDirty = false;
        rootNode.descendants((child, relPos) => {
          if (child.attrs[BLOCK_ID_ATTR]) {
            nestedDirty = true;
            tr.setNodeMarkup(rootPos + 1 + relPos, undefined, { ...child.attrs, [BLOCK_ID_ATTR]: null });
          }
          if (child.isTextblock || child.inlineContent || child.isLeaf) return false;
          return true;
        });
        if (!nestedDirty) {
          cleanContainerSubtrees.add(rootNode);
        }
      });
      return tr.docChanged ? tr : null;
    },
    });
    ctx.update(prosePluginsCtx, plugins => [plugin, ...plugins]);
    return () => { ctx.update(prosePluginsCtx, plugins => plugins.filter(entry => entry !== plugin)); };
  };
  return [identitySchema(), behavior];
}
