import type { MarkdownNode } from '@milkdown/transformer';
import { $remark } from '@milkdown/kit/utils';

import { parseCalloutMarker } from './types';

function getNodeText(node: MarkdownNode | undefined): string {
  if (!node) return '';
  if (typeof node.value === 'string') return node.value;
  if (!node.children?.length) return '';
  return node.children.map((child) => getNodeText(child)).join('');
}

function splitFirstParagraphHeader(first: MarkdownNode): {
  headerText: string;
  trailingParagraph: MarkdownNode | null;
} {
  // Serialized bare html node (or text leaf without children)
  if (!first.children?.length) {
    const raw = typeof first.value === 'string' ? first.value : '';
    const newlineMatch = /\r?\n/.exec(raw);
    if (!newlineMatch) {
      return { headerText: raw, trailingParagraph: null };
    }
    const headerText = raw.slice(0, newlineMatch.index);
    const remainder = raw.slice(newlineMatch.index + newlineMatch[0].length);
    return {
      headerText,
      trailingParagraph: remainder.length > 0
        ? { type: 'paragraph', children: [{ type: 'text', value: remainder }] }
        : null,
    };
  }

  let headerText = '';
  const trailingChildren: MarkdownNode[] = [];

  for (let i = 0; i < first.children.length; i += 1) {
    const child = first.children[i]!;
    if (child.type === 'break') {
      trailingChildren.push(...first.children.slice(i + 1));
      break;
    }
    if (child.type === 'text' && typeof child.value === 'string') {
      const newlineMatch = /\r?\n/.exec(child.value);
      if (newlineMatch) {
        headerText += child.value.slice(0, newlineMatch.index);
        const remainder = child.value.slice(newlineMatch.index + newlineMatch[0].length);
        if (remainder.length > 0) {
          trailingChildren.push({ ...child, value: remainder });
        }
        trailingChildren.push(...first.children.slice(i + 1));
        break;
      }
      headerText += child.value;
      continue;
    }
    headerText += getNodeText(child);
  }

  return {
    headerText,
    trailingParagraph: trailingChildren.length > 0
      ? { type: 'paragraph', children: trailingChildren }
      : null,
  };
}

/**
 * If a blockquote's first paragraph starts with a callout marker
 * (`[!note] optional title`), convert the AST node to `callout`.
 * When the body immediately follows on the next line without a blank line
 * (`> [!important] 重点提示\n> 核心结论内容`), keep only the first line as the
 * callout title and move the remaining lines into the first body paragraph.
 */
export function promoteBlockquoteToCallout(node: MarkdownNode): boolean {
  if (node.type !== 'blockquote' || !node.children?.length) return false;

  const [first, ...rest] = node.children;
  // Authors write a paragraph; our serializer emits a bare html line to avoid `\[` escapes.
  if (!first || (first.type !== 'paragraph' && first.type !== 'html')) return false;

  const { headerText, trailingParagraph } = splitFirstParagraphHeader(first);
  const marker = parseCalloutMarker(headerText);
  if (!marker) return false;

  const bodyChildren = trailingParagraph ? [trailingParagraph, ...rest] : rest;
  node.type = 'callout';
  node.calloutType = marker.type;
  node.calloutTitle = marker.title;
  node.calloutCollapsed = marker.collapsed;
  node.children = bodyChildren.length > 0 ? bodyChildren : [{ type: 'paragraph', children: [] }];
  return true;
}

function walk(node: MarkdownNode): void {
  if (!node.children?.length) return;
  for (const child of node.children) {
    if (child.type === 'blockquote') {
      promoteBlockquoteToCallout(child);
    }
    walk(child);
  }
}

function remarkCalloutTransform(tree: MarkdownNode) {
  walk(tree);
}

export const remarkCalloutPlugin = $remark(
  'remark-callout',
  () => () => remarkCalloutTransform as never,
);
