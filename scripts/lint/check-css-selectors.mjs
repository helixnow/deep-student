#!/usr/bin/env node
// Match selector branches independently. Locations are diagnostics only, so reformatting
// and moving declarations within a file do not spend the same baseline entry twice.
// --update only removes stale allowances. Use --base <revision> to compare
// the proposed baseline with a committed one when reviewing a branch.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import postcss from 'postcss';
import parser from 'postcss-selector-parser';
import valueParser from 'postcss-value-parser';
import { resolveNestedSelector } from '@csstools/selector-resolve-nested';
import { applyCountBaseline, countBaselineEntries } from '../arch/gate-checks/baseline.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const baselineFile = 'scripts/lint/css-selectors-baseline.json';

const identifier = String.raw`(?:\\(?:[a-f\d]{1,6}(?:\r\n|[\t\n\r\f ])?|[^\r\n\f])|[\w-]|[^\x00-\x7f])+`;
const atSuffix = new RegExp('^' + identifier, 'i');
// Skip comments, quoted values and escaped colons before matching pseudo names.
const pseudoTokens = new RegExp(String.raw`\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\.|:(${identifier})`, 'gis');

function parseSelectors(text) {
  // The selector parser splits hex escapes before tabs, newlines and spaces after
  // six digits. Hide only terminators in pseudo names, preserving source offsets.
  const masked = text.includes('\\') ? text.replace(pseudoTokens,
    (token, name) => name ? token.replace(/[\t\n\r\f ]/g, '_') : token) : text;
  const tree = parser().astSync(masked, { lossless: false });
  if (masked !== text) {
    tree.walkPseudos((node) => {
      if (node.value.includes('\\')) node.value = text.slice(node.sourceIndex, node.sourceIndex + node.value.length);
    });
    let offset = 0;
    let hidden = 0;
    for (const branch of tree.nodes) {
      for (; offset < branch.sourceIndex; offset++) {
        if (text[offset] === '\n' && masked[offset] !== '\n') hidden++;
      }
      branch.source.start.line += hidden;
    }
  }
  // The same escape can split the nth-child "of" keyword into several nodes.
  // Rejoin only the original identifier, keeping any following real separator.
  if (text.includes('\\')) tree.walkTags((tag) => {
    if (!/^of?$/i.test(tag.value) || !/^:nth-(?:last-)?child$/.test(cssName(tag.parent.parent.value ?? ''))) return;
    const raw = text.slice(tag.sourceIndex).match(atSuffix)?.[0];
    if (!raw?.includes('\\')) return;
    const end = tag.sourceIndex + raw.length;
    for (let next = tag.next(); next?.sourceIndex < end; next = tag.next()) {
      if (parser.isCombinator(next) && next.next()?.sourceIndex > end) break;
      next.remove();
    }
    tag.setPropertyAndEscape('value', cssName(raw), raw);
  });
  return tree;
}

function cssName(value) {
  return value.replace(/\\(?:([a-f\d]{1,6})(?:\r\n|[\t\n\r\f ])?|(.))/gi,
    (_, hex, char) => {
      if (!hex) return char;
      const code = parseInt(hex, 16);
      return !code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
        ? '\ufffd' : String.fromCodePoint(code);
    }).toLowerCase();
}

const alternatives = new Set([':where', ':is', ':-webkit-any', ':-moz-any', ':matches']);

// A key must positively constrain the element itself. :not(.a) and :has(.a) do
// not provide a key. A list is only constrained if every alternative has one.
function keyed(compound) {
  return compound.some((node) => {
    if (['tag', 'class', 'id', 'attribute'].includes(node.type)) return true;
    if (node.type !== 'pseudo') return false;
    const name = cssName(node.value);
    if (name === ':root' || name === ':scope') return true;
    return alternatives.has(name) && node.nodes.every((branch) =>
      keyed(branch.nodes.slice(branch.nodes.findLastIndex(parser.isCombinator) + 1)));
  });
}

function inspect(selector, rules, inSubject = true) {
  const nodes = selector.nodes;
  const last = nodes.findLastIndex(parser.isCombinator);
  const subject = nodes.slice(last + 1);
  if (selector.parent.type === 'root' && !keyed(subject)) {
    // A plain child wildcard is bounded to one level. A descendant wildcard
    // or a predicate without a positive key may need to visit the entire subtree.
    // A bare pseudo-element has an implicit universal originating element.
    const universal = subject.some((node) => parser.isUniversal(node) || parser.isPseudoElement(node));
    const predicate = subject.some(parser.isPseudoClass);
    if (last === -1 && universal) rules.add('global-universal');
    else if (predicate || (universal && nodes[last]?.value !== '>')) rules.add('unkeyed-costly-subject');
  }

  let start = 0;
  for (const [i, node] of nodes.entries()) {
    if (parser.isCombinator(node)) {
      if (node.value === '+' || node.value === '~') {
        const right = nodes.slice(i + 1);
        const end = right.findIndex(parser.isCombinator);
        // Relative selectors inside :has() may start at the implicit subject.
        if ((i > start && !keyed(nodes.slice(start, i))) || !keyed(end < 0 ? right : right.slice(0, end))) {
          rules.add('unkeyed-sibling');
        }
      }
      start = i + 1;
    } else if (parser.isPseudo(node)) {
      const name = cssName(node.value);
      const onSubject = inSubject && i > last;
      if (name === ':has' && !onSubject) rules.add('has-outside-subject');
      // An+B in :nth-child isn't a sibling. Only inspect its optional selector list.
      if (name === ':nth-child' || name === ':nth-last-child') {
        const [first, ...rest] = node.nodes;
        const of = first?.nodes.findIndex((part) => parser.isTag(part) && part.value.toLowerCase() === 'of');
        if (of >= 0) {
          // The of-list also tests siblings. A match can change another item's index.
          inspect({ nodes: first.nodes.slice(of + 1), parent: node }, rules, false);
          for (const branch of rest) inspect(branch, rules, false);
        }
      } else if (alternatives.has(name) || [':not', ':has', ':host', ':host-context', '::slotted'].includes(name)) {
        for (const branch of node.nodes) inspect(branch, rules, onSubject);
      }
    }
  }
}

export function scanCss(css, file) {
  const findings = [];
  const selectors = new Map();
  // Resolving a selector list clones the parent tree for every explicit or
  // implicit &. Bound the cumulative copies before expanding nested lists.
  let copiedNodes = 0;
  function expand(rule, parsed, parent) {
    let copies = 0;
    for (const branch of parsed.nodes) {
      let references = parser.isCombinator(branch.first) ? 1 : 0;
      branch.walkNesting(() => { references++; });
      copies += Math.max(1, references);
    }
    parent.walk(() => {
      copiedNodes += copies;
      if (copiedNodes > 50_000) throw rule.error('Nested selector expansion exceeds 50,000 copied nodes');
    });
    return resolveNestedSelector(parsed, parent);
  }

  const sheet = postcss.parse(css, { from: file });
  function record(tree, startLine, scoped = false) {
    for (const selector of tree.nodes) {
      const rules = new Set();
      inspect(selector, rules, !scoped);
      for (const kind of rules) {
        const line = startLine + (selector.source?.start.line ?? 1) - 1;
        const text = scoped ? '@scope (' + selector + ')' : selector.toString();
        findings.push({ file, line, rule: kind, selector: text });
      }
    }
  }

  // Both the scope root and the optional limit affect other elements. Inspect
  // each boundary once, keeping parentheses and quotes in its selector intact.
  sheet.walkAtRules((rule) => {
    // PostCSS splits escaped at-rule names at the first backslash. Consume
    // only the identifier suffix, leaving the selectors and strings intact.
    const tail = !rule.raws.afterName && rule.params.startsWith('\\')
      ? rule.params.match(atSuffix)?.[0] ?? ''
      : '';
    if (cssName(rule.name + tail) !== 'scope') return;
    const bounds = rule.params.slice(tail.length);
    for (const group of valueParser(bounds).nodes) {
      if (group.type !== 'function') continue;
      if (group.unclosed) throw rule.error('Unclosed scope selector');
      const params = valueParser.stringify(group.nodes);
      const prefix = (rule.raws.afterName ?? '') + tail + bounds.slice(0, group.sourceIndex) + group.before;
      const line = rule.source.start.line + prefix.split('\n').length - 1;
      record(parseSelectors(params), line, true);
    }
  });
  sheet.walkRules((rule) => {
    let parent = rule.parent;
    while (parent.type === 'atrule') {
      if (/^(?:-\w+-)?keyframes$/i.test(parent.name)) return;
      parent = parent.parent;
    }
    const parsed = parseSelectors(rule.selector);
    const tree = parent.type === 'rule' ? expand(rule, parsed, selectors.get(parent)) : parsed;
    selectors.set(rule, tree);
    record(tree, rule.source.start.line);
  });
  return findings;
}

export function scanTree(dir) {
  const files = ['src', 'public'].flatMap((folder) =>
    fs.readdirSync(path.join(dir, folder), { recursive: true })
      .filter((file) => file.endsWith('.css'))
      .map((file) => folder + '/' + file.replaceAll('\\', '/'))).sort();
  if (!files.length) throw new Error('No stylesheets found');
  return {
    files: files.length,
    findings: files.flatMap((file) => scanCss(fs.readFileSync(path.join(dir, file), 'utf8'), file)),
  };
}

const key = ({ file, rule, selector }) => JSON.stringify([file, rule, selector]);

export function baselineFor(findings) {
  return { entries: countBaselineEntries(findings, null, key,
    ({ file, rule, selector }) => ({ file, rule, selector }),
    [(f) => f.file, (f) => f.rule, (f) => f.selector]) };
}

function committedBaseline(revision) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  if (!revision && !git('ls-tree', '--name-only', 'HEAD', '--', baselineFile).trim()) return;
  return JSON.parse(git('show', (revision ?? 'HEAD') + ':' + baselineFile));
}

export function check(dir, update = false, previous) {
  const { files, findings } = scanTree(dir);
  const file = path.join(dir, baselineFile);
  const baseline = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(baseline.entries)
    || baseline.entries.some((entry) => !Number.isSafeInteger(entry.count) || entry.count < 1)
    || new Set(baseline.entries.map(key)).size !== baseline.entries.length) {
    throw new Error('Invalid selector baseline');
  }
  const { fresh, stale } = applyCountBaseline(findings, baseline, key);
  if (previous) {
    const limits = new Map(previous.entries.map((entry) => [key(entry), entry.count]));
    const growth = baseline.entries.find((entry) => entry.count > (limits.get(key(entry)) ?? 0));
    if (growth) throw new Error('Selector baseline cannot grow: ' + key(growth));
  }
  // Never bless a new selector, a duplicate, or a replacement with equal total cost.
  if (update && !fresh.length && stale.length) {
    fs.writeFileSync(file, JSON.stringify(baselineFor(findings), null, 2) + '\n');
  }
  return { files, total: findings.length, fresh, stale };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { update: { type: 'boolean' }, base: { type: 'string' } } });
  const { files, total, fresh, stale } = check(root, values.update, committedBaseline(values.base));
  console.log('CSS selectors: %d files, %d findings, %d new, %d stale entries', files, total, fresh.length, stale.length);
  for (const f of fresh) console.error('%s:%d [%s] %s', f.file, f.line, f.rule, f.selector);
  if (stale.length && !values.update) console.error('Tighten the baseline with npm run check:css-selectors -- --update');
  if (fresh.length || (stale.length && !values.update)) process.exitCode = 1;
}
