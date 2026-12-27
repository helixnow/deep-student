/** Keep the quote with the measured selection even if focus moves before the action runs. */
export const selectionMarkdown = Symbol('selectionMarkdown');

type QuoteReader = (range: Range) => string;
const readers = new WeakMap<Element, QuoteReader>();

export function registerMarkdownReader(element: Element, read: QuoteReader): void {
  readers.set(element, read);
}

export function readSelectionMarkdown(range: Range): string | undefined {
  const start = range.startContainer;
  const element = start instanceof Element ? start : start.parentElement;
  let root = element?.closest('.markdown-content');
  // A selection across streamed blocks can start on their outer container.
  if (!root && range.commonAncestorContainer instanceof Element) {
    root = Array.from(range.commonAncestorContainer.querySelectorAll('.markdown-content'))
      .find(node => readers.has(node) && range.intersectsNode(node));
  }
  const read = root && readers.get(root);
  return read ? read(range) : undefined;
}
