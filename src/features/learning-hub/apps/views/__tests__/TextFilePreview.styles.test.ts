// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { parse } from 'postcss';
import { preprocessCSS, resolveConfig } from 'vite';
import { expect, it } from 'vitest';

it('limits the compiled reader font rules to code, syntax spans and line numbers', async () => {
  const file = fileURLToPath(new URL('../CodeFilePreview.module.css', import.meta.url));
  const config = await resolveConfig({ configFile: false, envFile: false }, 'build');
  const { code, modules } = await preprocessCSS(readFileSync(file, 'utf8'), file, config);
  const selectors: string[] = [];
  parse(code).walkRules(rule => {
    rule.walkDecls('font-family', () => { selectors.push(...rule.selectors); });
  });

  const { document } = new JSDOM(`
    <main class="${modules!.reader}">
      <div class="cm-editor cm-focused"><div class="cm-scroller">
        <div class="cm-gutters"><div class="cm-gutter"><div class="cm-gutterElement">1</div></div></div>
        <div class="cm-content"><div class="cm-line"><span><span>const</span></span></div></div>
        <aside></aside>
      </div></div>
    </main>
  `).window;
  const fonts = selectors.join(', ');
  const targets = '.cm-scroller, .cm-content, .cm-line, .cm-line span, .cm-gutters, .cm-gutter, .cm-gutterElement';
  for (const node of document.querySelectorAll(targets)) {
    expect(node.matches(fonts), node.outerHTML).toBe(true);
  }
  expect(document.querySelector('aside')!.matches(fonts)).toBe(false);
  document.querySelector('main')!.removeAttribute('class');
  expect(document.querySelector(fonts)).toBeNull();
});
