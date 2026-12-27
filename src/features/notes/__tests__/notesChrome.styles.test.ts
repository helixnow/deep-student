import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TOGGLE_STYLE } from '@/components/crepe/plugins/toggle/styles';

// Vitest disables CSS imports in this repository. Read the actual stylesheets
// so this test exercises selectors/cascade instead of mocked CSS modules.
const typography = readFileSync(resolve(process.cwd(), 'src/styles/notes-typography.css'), 'utf8');
const chrome = readFileSync(resolve(process.cwd(), 'src/features/notes/styles/notes-editor-chrome.css'), 'utf8');

afterEach(() => document.querySelectorAll('[data-chrome-test]').forEach((element) => element.remove()));

describe('notes preset CSS', () => {
  it.each([
    // [开关, --notes-content-max-w, --notes-block-gap, --notes-body-size]：版心对齐 Notion 默认 708px，段距舒展防粘连
    ['default', 'calc(var(--notes-text-w) + 2 * var(--notes-gutter))', '0.72em', 'calc(16px * var(--font-size-scale, 1))'],
    ['smallText', 'calc(var(--notes-text-w) + 2 * var(--notes-gutter))', '0.58em', 'calc(14px * var(--font-size-scale, 1))'],
    ['fullWidth', '100%', '0.72em', 'calc(16px * var(--font-size-scale, 1))'],
  ])('applies %s to the actual shell and keeps that column in focus mode', (toggle, maxW, gap, size) => {
    const style = document.createElement('style');
    style.dataset.chromeTest = '';
    style.textContent = typography + '\n' + chrome;
    document.head.appendChild(style);
    const shell = document.createElement('section');
    shell.dataset.chromeTest = '';
    shell.className = 'notes-crepe-shell';
    const content = document.createElement('div');
    content.className = 'notes-editor-content';
    const header = document.createElement('header');
    header.className = 'notes-document-header';
    if (toggle === 'smallText') header.dataset.notesSmallText = 'true';
    if (toggle === 'fullWidth') header.dataset.notesFullWidth = 'true';
    content.appendChild(header);
    shell.appendChild(content);
    document.body.appendChild(shell);

    const normal = getComputedStyle(content).maxWidth;
    // 小字号只缩字不改版心（Notion 同款）；列宽 = 正文宽 + 两侧 gutter（块手柄落在左 gutter）
    expect(getComputedStyle(shell).getPropertyValue('--notes-text-w').trim()).toBe('708px');
    expect(getComputedStyle(shell).getPropertyValue('--notes-content-max-w').trim()).toBe(maxW);
    expect(getComputedStyle(shell).getPropertyValue('--notes-block-gap').trim()).toBe(gap);
    expect(getComputedStyle(shell).getPropertyValue('--notes-body-size').trim()).toBe(size);
    if (toggle === 'fullWidth') {
      expect(getComputedStyle(shell).getPropertyValue('--notes-gutter').trim()).toBe('clamp(24px, 4cqi, 64px)');
    }
    shell.dataset.focusMode = 'true';
    expect(getComputedStyle(content).maxWidth).toBe(normal);
    expect(normal).toBe('var(--notes-content-max-w, 816px)');
    expect(getComputedStyle(shell).getPropertyValue('--notes-content-max-w').trim()).toBe(maxW);
    expect(header.isConnected).toBe(true);
  });

  it('keeps the first block in place as the empty caret widget becomes a cursor', () => {
    const style = document.createElement('style');
    style.dataset.chromeTest = '';
    style.textContent = TOGGLE_STYLE + '\n' + readFileSync(resolve(process.cwd(), 'src/components/crepe/styles/crepe-prose.css'), 'utf8');
    document.head.append(style);
    const wrapper = document.createElement('div');
    wrapper.dataset.chromeTest = '';
    wrapper.className = 'crepe-editor-wrapper';
    wrapper.innerHTML = '<div class="milkdown"><div class="ProseMirror virtual-cursor-enabled editor"></div></div>';
    document.body.append(wrapper);
    const editor = wrapper.querySelector('.ProseMirror')!;
    const widget = document.createElement('div');
    // jsdom ignores specificity when applying the later heading defaults.
    // Check the actual leading-heading selector against each DOM state.
    const headingRules = Array.from(style.sheet!.cssRules).filter((rule): rule is CSSStyleRule =>
      rule instanceof CSSStyleRule && rule.style.getPropertyValue('margin-top') === '0.4em');
    for (const tag of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'blockquote', 'pre', 'ul', 'ol', 'div']) {
      const first = document.createElement(tag);
      if (tag === 'div') first.className = 'milkdown-toggle';
      const next = first.cloneNode() as HTMLElement;
      editor.replaceChildren(first, next);
      const spacing = (block: HTMLElement) => tag.startsWith('h')
        ? headingRules.some(rule => block.matches(rule.selectorText))
        : getComputedStyle(block).marginTop || '0px';
      const initial = [spacing(first), spacing(next)];
      expect(initial[0], tag).not.toBe(initial[1]);
      widget.textContent = '';
      for (const name of ['ProseMirror-widget', 'prosemirror-virtual-cursor']) {
        widget.className = name;
        editor.prepend(widget);
        expect([spacing(first), spacing(next)], tag).toEqual(initial);
      }
      widget.className = 'ProseMirror-widget';
      widget.textContent = 'Visible block';
      expect(spacing(first), tag).toBe(initial[1]);
    }
  });

  it('keeps a single --notes-gutter source in typography and compact 24px block handle in 460–680px fine-pointer split', () => {
    expect(chrome).not.toMatch(/\.notes-crepe-shell\s*\{[^}]*--notes-gutter:/s);
    expect(chrome).toMatch(/@container notes-shell \(max-width:\s*680px\)[\s\S]*@media \(pointer:\s*fine\)[\s\S]*\.milkdown-block-handle\s*\{[^}]*width:\s*24px/s);
    expect(chrome).toContain(".notes-editor-header-section[data-chrome-portaled='true']:not(:has(> :not([hidden])))");
  });
});
