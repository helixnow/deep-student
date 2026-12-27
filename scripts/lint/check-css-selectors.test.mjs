import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { baselineFor, check, scanCss } from './check-css-selectors.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const rules = (selector) => scanCss(selector + ' {}', 'test.css').map((f) => f.rule);

test('checks every selector branch, skipping keyframes and inert text', () => {
  const css = [
    '@keyframes flash { from { opacity: 0 } 50%, to { opacity: 1 } }',
    '@media screen { .ok,',
    '  *::before,',
    '  .panel :not(.disabled) { content: ":has(x) * + *" } }',
    '/* :has(.test) .fake */ [data-label="a, :has(.b) + *"] {}',
  ].join('\n');
  assert.deepEqual(scanCss(css, 'example.css'), [
    { file: 'example.css', line: 3, rule: 'global-universal', selector: '*::before' },
    { file: 'example.css', line: 4, rule: 'unkeyed-costly-subject', selector: '.panel :not(.disabled)' },
  ]);
  assert.throws(() => scanCss('a {', 'broken.css'));
  assert.throws(() => rules('.broken:has('));
});

test('keys belong to the subject and must constrain every alternative', () => {
  for (const selector of ['*', '*:hover', '*::-webkit-scrollbar']) {
    assert.deepEqual(rules(selector), ['global-universal'], selector);
  }
  for (const selector of [
    '.panel *', ':has(.current)', '.panel > :nth-child(2n + 1)',
    '.scope :is(.key, :not(.disabled))', '.list :where(.key, .ancestor *)',
  ]) assert.ok(rules(selector).includes('unkeyed-costly-subject'), selector);
  for (const selector of [
    '.panel > *', 'button:hover', '#key:has(> input)', '[aria-busy]:not(.gone)',
    ':root', ':where(.panel, [data-kind]) > :is(h3, p)', '.icon:has(+ svg)::before',
    '.action:nth-child(2n + 1)', '.item:is(.on, :hover)', '.layer:has(~ .main > .selected)',
  ]) assert.deepEqual(rules(selector), [], selector);
});

test('pseudo-elements with an implicit universal are as broad as the explicit spelling', () => {
  for (const pseudo of ['::before', '::after', ':before', '::selection', '::-webkit-scrollbar', '::-webkit-scrollbar-thumb:hover']) {
    assert.deepEqual(rules(pseudo), ['global-universal'], pseudo);
    assert.deepEqual(rules(pseudo), rules('*' + pseudo), pseudo);
    assert.deepEqual(rules('.notes ' + pseudo), ['unkeyed-costly-subject'], pseudo);
    assert.deepEqual(rules('.notes ' + pseudo), rules('.notes *' + pseudo), pseudo);
    for (const key of ['.item', '[role=tab]', '#toolbar', 'button', ':is(.a, .b)']) {
      assert.deepEqual(rules(key + pseudo), [], key + pseudo);
    }
  }
});

test('scope roots and limits constrain other subjects, including inside grouping rules', () => {
  const scan = (css) => scanCss(css, 'scoped.css').map((finding) => finding.rule);
  assert.deepEqual(scan('@scope (body:has(.media)) { .notice { color: red } }'), ['has-outside-subject']);
  assert.deepEqual(scan(`
    @media screen {
      @SCOPE (.safe, .panel:not(:has(.media))) to ([data-name=") to ("], .end:where(:has(.stop))) {
        .notice, .badge { color: red }
      }
    }
  `), ['has-outside-subject', 'has-outside-subject']);
  assert.deepEqual(scan('@scope to (.limit:has(.active)) { .notice {} }'), ['has-outside-subject']);
  assert.deepEqual(scan(String.raw`@s\63 ope (body:has(.media)) { .notice {} }`), ['has-outside-subject']);
  assert.deepEqual(scan(String.raw`@sc\00006fpe to (.limit:has(.active)) { .notice {} }`), ['has-outside-subject']);
  assert.deepEqual(scan(String.raw`@s\63 ope-other (.root:has(.x)) { .notice {} }`), []);
  assert.deepEqual(scan('@scope (.safe) to (.end) { .card:has(> svg) {} }'), []);
  assert.deepEqual(scan('@scope ([data-name=":has(.x)"]) { .item::after {} }'), []);
  assert.deepEqual(scan('@supports selector(body:has(.media)) { .notice {} }'), []);
  assert.throws(() => scan('@scope (.safe) to (.end:has(.stop)'), /Unclosed scope selector/);
});

test('finds :has in non-subject compounds, even in a functional pseudo or nested rule', () => {
  for (const selector of [
    'body:has([data-state]) .notice', '.x:HAS(> .x) + .item', '.x:h\\61 s(.y) > div',
    '.item:not(:has([disabled])) ~ .action', '.outer > :where(div:has(> h3)) > * + *',
    '.x:where(.root:has(.item) > .child)', '.x:nth-child(2n + 1 of .panel:has(.on)) .child',
  ]) assert.ok(rules(selector).includes('has-outside-subject'), selector);
  const nested = scanCss('.card:has(.warning) { @media print { & > .label { color: red } } }', 'nested.css');
  assert.deepEqual(nested.map((f) => f.rule), ['has-outside-subject']);
});

test('hex escape terminators stay in pseudo names without changing spelling or line numbers', () => {
  for (const space of [' ', '\t', '\r', '\n', '\f', '\r\n']) {
    for (const hex of ['61', '000061']) {
      const panel = '.panel:h\\' + hex + space + 's(.hot)';
      assert.deepEqual(rules(panel), []);
      assert.deepEqual(rules('.item:nth-child(odd of ' + panel + ')'), ['has-outside-subject']);
      assert.deepEqual(scanCss(panel + ' .label {}', 'x.css'), [
        { file: 'x.css', line: 1, rule: 'has-outside-subject', selector: panel + ' .label' },
      ]);
    }
  }
  assert.deepEqual(rules('.panel:ha\\000073 (.hot)'), []);
  assert.deepEqual(rules('.panel:h\\\\61 s(.hot) .label'), []);
  const literal = '[title=":h\\61\ts(.x)"]';
  const css = '@s\\63\r\nope (\n.panel:h\\61\ns(.hot),\n' + literal + ':has(.x)) { .notice {} }';
  assert.deepEqual(scanCss(css, 'x.css').map((f) => [f.line, f.selector]), [
    [3, '@scope (.panel:h\\61\ns(.hot))'],
    [5, '@scope (' + literal + ':has(.x))'],
  ]);
});

test('nth-child and nth-last-child inspect every sibling filter without treating An+B as a sibling', () => {
  for (const nth of [':nth-child', ':nth-last-child']) {
    const item = '.item' + nth;
    for (const filter of ['odd of .card:has(.on)', '2 of .ok, .card:not(:has(.on))', '2n + 1 of :is(.ok, .card:has(.on))']) {
      assert.deepEqual(rules(item + '(' + filter + ')'), ['has-outside-subject']);
    }
    assert.deepEqual(rules(item + '(2n + 1)'), []);
    assert.deepEqual(rules(item + '(odd of .card)'), []);
    assert.deepEqual(rules(item + '(odd of .card):has(.on)'), []);
  }
});

test('escaped of stays a single nth filter keyword and preserves its source', () => {
  for (const nth of [':nth-child', ':nth-last-child']) {
    const start = '.row' + nth + '(2n+1 ';
    for (const word of ['\\00006f f', '\\6f\nf', '\\4f\r\n\\46\t']) {
      const head = start + word + ' ';
      const selector = head + '.card:has(.on))';
      assert.deepEqual(scanCss(selector + ' {}', 'x.css'), [
        { file: 'x.css', line: 1, rule: 'has-outside-subject', selector },
      ]);
      assert.deepEqual(rules(head + '.ok):has(.on)'), []);
      assert.deepEqual(rules(head + '* + .ok)'), ['unkeyed-sibling']);
    }
    for (const other of ['\\00006f  f', '\\6f\nf-extra', 'o\\000066 foo']) {
      assert.deepEqual(rules(start + other + ' .card:has(.on))'), []);
    }
  }
});

test('both sides of a sibling combinator need keys, including intermediate compounds', () => {
  for (const selector of ['* + .target', '.key ~ *', '.a + :hover .b', '.box:has(~ *)', '.x:is(.a + *, .b)']) {
    assert.ok(rules(selector).includes('unkeyed-sibling'), selector);
  }
  assert.deepEqual(rules('.a + :where(div, .b) ~ [data-active] .leaf'), []);
});

test('the ratchet refuses duplicates, substitutions and edited allowances even on update', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'selector-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const subdir of ['src/ui', 'scripts/lint', 'public']) fs.mkdirSync(path.join(dir, subdir), { recursive: true });
  const css = path.join(dir, 'src/ui/card.css');
  const baseline = path.join(dir, 'scripts/lint/css-selectors-baseline.json');
  const before = '.card:has(.item) .label {}';
  const original = baselineFor(scanCss(before, 'src/ui/card.css'));
  fs.writeFileSync(baseline, JSON.stringify(original));
  fs.writeFileSync(css, '\n\n' + before);
  assert.deepEqual(check(dir), { files: 1, total: 1, fresh: [], stale: [] });

  fs.writeFileSync(css, before + before);
  assert.equal(check(dir, true).fresh.length, 1);
  fs.writeFileSync(css, '.other:has(.item) .label {}');
  assert.equal(check(dir, true).fresh.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(baseline, 'utf8')), original);
  fs.writeFileSync(baseline, JSON.stringify(baselineFor(scanCss(before + before, 'src/ui/card.css'))));
  assert.throws(() => check(dir, true, original), /cannot grow/);
  fs.writeFileSync(baseline, JSON.stringify(original));

  fs.writeFileSync(css, '.card .label {}');
  fs.writeFileSync(path.join(dir, 'public/boot.css'), '* {}');
  assert.equal(check(dir).fresh[0].file, 'public/boot.css');
  fs.writeFileSync(path.join(dir, 'public/boot.css'), 'body {}');
  assert.equal(check(dir, true, original).stale.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(baseline, 'utf8')), { entries: [] });
  assert.equal(check(dir).stale.length, 0);
});

test('reports nested predicates through selector aliases and handles escaped code points', () => {
  for (const alias of [':-webkit-any', ':-moz-any', ':matches']) {
    assert.deepEqual(rules('.panel' + alias + '(:has(.hot), .ok) .item'), ['has-outside-subject']);
    assert.deepEqual(rules(alias + '(.one, .two)'), []);
  }
  assert.deepEqual(rules('.panel:\\ffffff(.hot) .item'), []);
});

test('skips long inert text and property descriptors without losing the next rule', () => {
  const text = ':has(.disabled) * + * '.repeat(50_000);
  const css = '@property --gap { syntax: "<length>"; inherits: false; initial-value: 0px }\n'
    + '.label { content: "' + text + '" }\n.panel:has(.active) .item {}';
  assert.deepEqual(scanCss(css, 'large.css'), [
    { file: 'large.css', line: 3, rule: 'has-outside-subject', selector: '.panel:has(.active) .item' },
  ]);
});

test('bounds repeated parent copies before expanding nested selector lists', () => {
  const nested = (rule, depth) => (rule + ' { ').repeat(depth) + '.card:has(.warning) .label {}' + ' }'.repeat(depth);
  assert.deepEqual(scanCss(nested('.outer', 32), 'deep.css').map((f) => f.rule), ['has-outside-subject']);
  for (const rule of ['.x, .y', '& + &']) {
    assert.throws(() => scanCss('.root { ' + nested(rule, 20) + ' }', 'deep.css'),
      /deep\.css:\d+:\d+: Nested selector expansion/);
  }
});

test('product stylesheets have no new or stale allowances', () => {
  const result = check(root);
  assert.ok(result.files > 0);
  assert.deepEqual(result.fresh, []);
  assert.deepEqual(result.stale, []);
});

test('table and display math keep standard scrollbars separate from WebKit styling', () => {
  const css = fs.readFileSync(path.join(root, 'src/features/chat/styles/markdown.css'), 'utf8');
  for (const area of ['table-scroll-area', 'math-scroll-area']) {
    const declarations = [];
    postcss.parse(css).walkDecls(/^scrollbar-(width|color)$/, (decl) => {
      if (decl.parent.selector.includes('.' + area)) {
        assert.equal(decl.parent.parent.name, 'supports');
        assert.equal(decl.parent.selector, '.markdown-content :is(.table-scroll-area, .math-scroll-area).scroll-area--native');
        declarations.push([decl.parent.parent.params, decl.prop, decl.value]);
      }
    });
    assert.deepEqual(declarations, [
      ['selector(::-webkit-scrollbar)', 'scrollbar-width', 'auto'],
      ['selector(::-webkit-scrollbar)', 'scrollbar-color', 'auto'],
      ['not selector(::-webkit-scrollbar)', 'scrollbar-width', 'thin'],
      ['not selector(::-webkit-scrollbar)', 'scrollbar-color', 'var(--scrollbar-thumb) transparent'],
    ]);
  }
});
