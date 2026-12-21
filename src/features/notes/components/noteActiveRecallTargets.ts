import { setInlineCardRecall } from '@/components/crepe/plugins/inlineCards/recall';

const BASE_RECALL_SELECTORS = [
  'mark',
  '.crepe-highlight-mark',
  '.crepe-preview-mark',
  '[data-inline-card]',
  '[data-cloze]',
  '.crepe-cloze-span',
  '.ds-inline-cloze',
  '.ds-inline-qa-answer',
  '[data-recall-group]',
];

const MATH_RECALL_SELECTORS = [
  '.milkdown-latex-inline',
  '.milkdown-latex-block',
  '[data-type="math_inline"]',
  '[data-type="math_display"]',
  '.katex-display',
];

export interface RecallTarget {
  parts: HTMLElement[];
  group?: string;
  answer: string;
  revealed: boolean;
}

/** A single Decoration.inline can render many spans under different marks.
 * Preserve document order and use one tab stop per exercise, never per fragment. */
export function collectRecallTargets(root: HTMLElement, maskMath: boolean): RecallTarget[] {
  const selector = [
    ...BASE_RECALL_SELECTORS,
    ...(maskMath ? MATH_RECALL_SELECTORS : []),
    '.crepe-highlight-delim',
  ].join(', ');
  const raw = Array.from(root.querySelectorAll<HTMLElement>(selector));
  const candidates = new Set(raw);
  const groups = new Map<string | HTMLElement, HTMLElement[]>();
  const overlapping = new Set<HTMLElement>();
  let highlight: HTMLElement | undefined;

  for (const el of raw) {
    // Hidden content inside the editor can expand while practicing. A hidden
    // parent pane is outside our observer and must be ready when it reappears.
    const hidden = el.closest('[data-note-active-recall-bar], [hidden], [inert]');
    if (hidden && root.contains(hidden)) continue;
    if (el.classList.contains('crepe-highlight-delim')) {
      highlight = el;
      continue;
    }
    const group = el.dataset.recallGroup;
    const isHighlight = el.classList.contains('crepe-highlight-mark');
    // A surrounding ==...== can split into "{{c1::", the answer and "::hint}}".
    // The answer wins, leaving the syntax and hint visible.
    if (isHighlight && highlight && (el.closest('[data-recall-group]') || el.querySelector('[data-recall-group]'))) {
      overlapping.add(highlight);
    }
    if (el.closest('.crepe-highlight-delim') || el.querySelector('.crepe-highlight-delim')) continue;
    if (!group && el.querySelector('[data-recall-group]')) continue;
    if (!(el.textContent ?? '').trim() && !el.children.length && !el.dataset.value) continue;
    let parent = el.parentElement;
    while (parent && parent !== root && !candidates.has(parent)) parent = parent.parentElement;
    if (parent && parent !== root && !group) continue;

    // PM may invert equal-range wrappers when splitting an overlapping
    // decoration. Always put the control on the outside of the text.
    const part = group && el.parentElement?.hasAttribute('data-recall-content') ? el.parentElement : el;
    const key = group ?? (isHighlight && highlight ? highlight : el);
    const parts = groups.get(key);
    if (parts) parts.push(part);
    else groups.set(key, [part]);
  }

  const targets: RecallTarget[] = [];
  for (const [key, parts] of groups) {
    if (typeof key !== 'string' && overlapping.has(key)) continue;
    const answer = parts.map(el => el.dataset.value
      ?? el.querySelector<HTMLElement>('[data-type="math_inline"]')?.dataset.value
      ?? el.textContent).join('');
    targets.push({ parts, group: typeof key === 'string' ? key : undefined, answer, revealed: false });
  }
  return targets;
}

const ATTRIBUTES = [
  'tabindex', 'role', 'aria-pressed', 'aria-label', 'aria-labelledby', 'aria-hidden',
  'aria-describedby', 'aria-description', 'title',
] as const;
type RecallAttribute = typeof ATTRIBUTES[number];
type Snapshot = Map<RecallAttribute, string | null>;

function setAttribute(el: HTMLElement, name: RecallAttribute, value: string | null) {
  if (el.getAttribute(name) === value) return;
  if (value === null) el.removeAttribute(name);
  else el.setAttribute(name, value);
}

/** Only temporary attributes and classes are ours. Never change a PM text node or mark. */
export class RecallMasks {
  private originals = new Map<HTMLElement, Snapshot>();
  private editors = new Map<HTMLElement, boolean>();
  private links = new Map<HTMLElement, Snapshot>();

  private releaseEditor(editor: HTMLElement) {
    if (this.editors.get(editor)) editor.setAttribute('role', 'textbox');
    this.editors.delete(editor);
    setInlineCardRecall(editor, false);
  }

  syncEditors(root: HTMLElement) {
    for (const editor of this.editors.keys()) {
      if (!root.contains(editor)) this.releaseEditor(editor);
    }
    // A readonly textbox exposes its entire value, including every covered
    // answer, independently of the accessible names of the child buttons.
    const editors = Array.from(root.querySelectorAll<HTMLElement>('.ProseMirror'));
    if (root.matches('.ProseMirror')) editors.push(root);
    for (const editor of editors) {
      setInlineCardRecall(editor, true);
      const textbox = editor.getAttribute('role') === 'textbox';
      this.editors.set(editor, textbox || this.editors.get(editor) === true);
      if (textbox) editor.setAttribute('role', 'document');
    }
  }

  private syncLinks(parts?: ReadonlyMap<HTMLElement, RecallTarget>) {
    const links = new Set<HTMLElement>();
    for (const el of parts?.keys() ?? []) {
      const link = el.closest<HTMLElement>('a[href]');
      if (!link) continue;
      links.add(link);
      if (this.links.has(link)) continue;
      this.links.set(link, new Map([['tabindex', link.getAttribute('tabindex')], ['title', link.getAttribute('title')]]));
      link.setAttribute('tabindex', '-1');
      link.removeAttribute('title');
    }
    for (const [link, original] of this.links) {
      if (links.has(link)) continue;
      for (const [name, value] of original) setAttribute(link, name, value);
      this.links.delete(link);
    }
  }

  apply(target: RecallTarget, revealed: boolean, maskLabel: string) {
    target.revealed = revealed;
    target.parts.forEach((el, index) => {
      let original = this.originals.get(el);
      if (!original) {
        original = new Map(ATTRIBUTES.map(name => [name, el.getAttribute(name)]));
        this.originals.set(el, original);
      }
      const primary = index === 0;
      if (!el.classList.contains('ds-recall-masked')) el.classList.add('ds-recall-masked');
      el.classList.toggle('ds-recall-revealed', revealed);
      setAttribute(el, 'tabindex', primary ? '0' : null);
      setAttribute(el, 'role', primary ? 'button' : null);
      setAttribute(el, 'aria-pressed', primary ? String(revealed) : null);
      setAttribute(el, 'aria-hidden', primary ? null : 'true');
      for (const name of ['aria-labelledby', 'aria-describedby', 'aria-description', 'title'] as const) {
        setAttribute(el, name, primary && revealed ? original.get(name) ?? null : null);
      }
      const answer = original.get('aria-label') ?? (target.parts.length > 1 || el.dataset.value || target.group ? target.answer : null);
      setAttribute(el, 'aria-label', primary ? (revealed ? answer : maskLabel) : null);
    });
  }

  restoreExcept(keep?: ReadonlyMap<HTMLElement, RecallTarget>) {
    this.syncLinks(keep);
    for (const [el, original] of this.originals) {
      if (keep?.has(el)) continue;
      el.classList.remove('ds-recall-masked', 'ds-recall-revealed');
      for (const [name, value] of original) setAttribute(el, name, value);
      this.originals.delete(el);
    }
    if (!keep) {
      for (const editor of this.editors.keys()) this.releaseEditor(editor);
    }
  }
}
