// The bar owns a DOM surface, not a Crepe instance. Keep the opt-in local to
// that surface, including when two panes have opened the very same note.
const recallViews = new WeakMap<HTMLElement, (active: boolean) => void>();

export function registerInlineCardRecall(dom: HTMLElement, toggle: (active: boolean) => void) {
  recallViews.set(dom, toggle);
  return () => recallViews.delete(dom);
}

export function setInlineCardRecall(dom: HTMLElement, active: boolean) {
  recallViews.get(dom)?.(active);
}
