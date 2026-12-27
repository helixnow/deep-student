import React, { useLayoutEffect, useRef, useState } from 'react';
import { HighlightStyle, LanguageDescription, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { EditorState, StateEffect, StateField, type Range } from '@codemirror/state';
import { Decoration, EditorView, lineNumbers } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { ArrowDown, ArrowUp } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { languages } from '@/components/crepe/codeMirrorLanguages';
import { PreviewSearchContext } from '@/components/shared/PreviewSearchContext';
import { DsButton } from '@/components/ui/DsButton';
import { publishPreviewSelection } from '@/events/filePreviewSelection';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import type { CodeSearchResult } from './codePreviewSearch.worker';
import { bindCodeSelection, codeSelection } from './TextFilePreviewSelection';
import styles from './CodeFilePreview.module.css';

const aliases: Record<string, string> = { jsonc: 'json', jsonl: 'json', hh: 'hpp', vue: 'html', svelte: 'html' };

type Tokenizer = (text: string) => (string | { type: string; length: number })[];
interface CodeFilePreviewProps {
  content: string;
  ext: string;
  loadFallbackTokenizer: (ext: string) => Promise<Tokenizer | undefined>;
}

async function loadSyntax(ext: string, loadFallback: CodeFilePreviewProps['loadFallbackTokenizer']) {
  const description = LanguageDescription.matchFilename(languages, 'code.' + (aliases[ext] ?? ext));
  // LanguageSupport also contains editing commands and keymaps. Only mount its parser.
  if (description) return (await description.load()).language;
  if (ext === 'php') return (await import('@codemirror/lang-php')).php().language;
  if (ext === 'lua') return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/lua')).lua);
  if (ext === 'ps1') return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/powershell')).powerShell);
  if (['ini', 'env', 'conf', 'cfg', 'properties'].includes(ext)) {
    return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/properties')).properties);
  }

  // Batch and GraphQL have no bundled language mode. Only tokenize bounded
  // visible ranges, never the whole file or a single enormous minified line.
  const tokenize = await loadFallback(ext);
  if (!tokenize) return;
  return EditorView.decorations.of(view => {
    const marks: Range<Decoration>[] = [];
    for (const { from, to } of view.visibleRanges) {
      if (to - from > 16_384) continue;
      let offset = from;
      for (const token of tokenize(view.state.sliceDoc(from, to))) {
        if (typeof token !== 'string' && token.length) {
          marks.push(Decoration.mark({ class: 'token ' + token.type }).range(offset, offset + token.length));
        }
        offset += token.length;
      }
    }
    return Decoration.set(marks);
  });
}

const colors = HighlightStyle.define([
  { tag: tags.comment, color: 'var(--tfp-hl-comment)', fontStyle: 'italic' },
  { tag: tags.keyword, color: 'var(--tfp-hl-keyword)' },
  { tag: [tags.string, tags.character, tags.quote], color: 'var(--tfp-hl-string)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.propertyName, tags.definition(tags.variableName)], color: 'var(--tfp-hl-constant)' },
  { tag: tags.function(tags.variableName), color: 'var(--tfp-hl-function)' },
  { tag: [tags.typeName, tags.tagName, tags.className, tags.heading], color: 'var(--tfp-hl-entity)' },
  { tag: tags.regexp, color: 'var(--tfp-hl-regex)' },
]);

const reveal = StateEffect.define<{ from: number; to?: number } | null>();
const highlight = StateField.define({
  create: () => Decoration.none,
  update(previous, transaction) {
    for (const effect of transaction.effects) {
      if (!effect.is(reveal)) continue;
      if (!effect.value) return Decoration.none;
      const { from, to } = effect.value;
      return Decoration.set(to === undefined
        ? Decoration.line({ class: styles.pulse }).range(from)
        : Decoration.mark({ class: styles.hit }).range(from, to));
    }
    return previous;
  },
  provide: field => EditorView.decorations.from(field),
});

const inputClass = 'h-11 min-w-0 rounded-md border border-border bg-background px-2 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:h-8 lg:text-ui [@media(pointer:coarse)]:min-h-11';

export default function CodeFilePreview({ content, ext, loadFallbackTokenizer }: CodeFilePreviewProps) {
  const { t } = useTranslation('learningHub');
  const label = t('codePreview.label');
  const shellQuery = React.useContext(PreviewSearchContext)?.query;
  const receivedQuery = useRef(false);
  const target = useRef<HTMLDivElement>(null);
  const query = useRef<HTMLInputElement>(null);
  const line = useRef<HTMLInputElement>(null);
  const editor = useRef<EditorView | null>(null);
  const pending = useRef<Worker | null>(null);
  const searchTimer = useRef<number>(undefined);
  const pulseTimer = useRef<number>(undefined);
  const matches = useRef<{ hits: Uint32Array; index: number } | null>(null);
  const [regexp, setRegexp] = useState(false);
  const [status, setStatus] = useState('');

  function cancelSearch() {
    window.clearTimeout(searchTimer.current);
    pending.current?.terminate();
    pending.current = null;
  }

  function clearSearch() {
    cancelSearch();
    matches.current = null;
    setStatus('');
    editor.current?.dispatch({ effects: reveal.of(null) });
  }

  useLayoutEffect(() => {
    const parent = target.current!;
    const view = new EditorView({
      parent, doc: content,
      extensions: [
        EditorState.readOnly.of(true), EditorView.editable.of(false), EditorState.changeFilter.of(() => false),
        EditorView.contentAttributes.of({ 'aria-label': label, 'aria-readonly': 'true', tabindex: '0' }),
        lineNumbers(), highlight, syntaxHighlighting(colors),
        EditorView.updateListener.of(({ state, selectionSet }) => {
          if (!selectionSet) return;
          const { text, locator } = codeSelection(state, 4_000);
          const selectedText = text.trim();
          publishPreviewSelection(parent, selectedText ? { selectedText, locator } : {});
        }),
      ],
    });
    const unbind = bindCodeSelection(view);
    editor.current = view;
    setStatus('');
    void loadSyntax(ext, loadFallbackTokenizer).then(syntax => {
      if (syntax && editor.current === view) view.dispatch({ effects: StateEffect.appendConfig.of(syntax) });
    }).catch(() => { /* Keep the plain-text view if the optional grammar is unavailable. */ });
    return () => {
      cancelSearch();
      window.clearTimeout(pulseTimer.current);
      matches.current = null;
      receivedQuery.current = false;
      unbind();
      editor.current = null;
      publishPreviewSelection(parent);
      view.destroy();
    };
  }, [content, ext, label, loadFallbackTokenizer]);

  function navigate(from: number, to?: number) {
    const view = editor.current!;
    window.clearTimeout(pulseTimer.current);
    // A search hit is a decoration, never an implicit selection for chat.
    view.dispatch({
      selection: { anchor: from },
      effects: [reveal.of({ from, to }), EditorView.scrollIntoView(from, { y: 'center' })],
    });
    if (to === undefined) {
      pulseTimer.current = window.setTimeout(() => view.dispatch({ effects: reveal.of(null) }), 900);
    }
  }

  function jump() {
    cancelSearch();
    const number = Number(line.current?.value);
    const doc = editor.current!.state.doc;
    if (!Number.isInteger(number) || number < 1 || number > doc.lines) {
      setStatus(t('codePreview.invalidLine', { max: doc.lines }));
      return;
    }
    setStatus('');
    navigate(doc.line(number).from);
  }

  function move(delta: number) {
    const results = matches.current!;
    const count = results.hits.length / 2;
    if (!count) return setStatus(t('epubPreview.searchNoResults'));
    results.index = (results.index + delta + count) % count;
    navigate(results.hits[results.index * 2], results.hits[results.index * 2 + 1]);
    setStatus((results.index + 1) + ' / ' + count);
  }

  function search(delta: number) {
    const pattern = query.current?.value;
    if (!pattern) return query.current?.focus();
    if (matches.current) return move(delta);
    if (pending.current) return;
    setStatus(t('epubPreview.searching'));
    const fail = () => {
      cancelSearch();
      setStatus(t('codePreview.failed'));
    };
    try {
      const worker = new Worker(new URL('./codePreviewSearch.worker.ts', import.meta.url), { type: 'module' });
      pending.current = worker;
      searchTimer.current = window.setTimeout(fail, 2_000);
      worker.onerror = () => { if (pending.current === worker) fail(); };
      worker.onmessage = ({ data }: MessageEvent<CodeSearchResult>) => {
        if (pending.current !== worker) return;
        cancelSearch();
        if ('error' in data) return setStatus(t('codePreview.' + data.error));
        matches.current = { hits: data.hits, index: delta < 0 ? 0 : -1 };
        move(delta);
      };
      worker.postMessage({ content, pattern, regexp });
    } catch {
      fail();
    }
  }

  // A search started while the file was loading belongs to the full document.
  useLayoutEffect(() => {
    if (!shellQuery || receivedQuery.current || !query.current) return;
    receivedQuery.current = true;
    query.current.value = shellQuery;
    search(1);
  });

  function onKeyDown(event: React.KeyboardEvent) {
    if (isComposingKeyEvent(event) || event.altKey) return;
    const { key, target: element } = event;
    const view = editor.current;
    if (key === 'Escape' && view && !view.state.selection.main.empty) {
      view.dispatch({ selection: { anchor: view.state.selection.main.head } });
      return;
    }
    if (key === 'Enter' && (element === query.current || element === line.current)) {
      event.preventDefault();
      if (element === line.current) jump();
      else search(event.shiftKey ? -1 : 1);
      return;
    }
    if (!(event.metaKey || event.ctrlKey) || event.shiftKey) return;
    const shortcut = key.toLowerCase();
    const field = shortcut === 'f' ? query.current : shortcut === 'g' ? line.current : null;
    if (field) {
      event.preventDefault();
      event.stopPropagation();
      field.focus();
      field.select();
    } else if (shortcut === 'a' && element === editor.current?.contentDOM) {
      event.preventDefault();
      editor.current.dispatch({ selection: { anchor: 0, head: editor.current.state.doc.length } });
    }
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" onKeyDownCapture={onKeyDown}>
      <div role="search" aria-label={t('codePreview.find')} className="flex flex-wrap items-center gap-1 border-b border-border px-2 py-1 print:hidden">
        <div className="flex min-w-0 flex-[1_1_17rem] items-center gap-1">
          <input ref={query} type="search" data-code-preview-search="" className={inputClass + ' flex-1'}
            aria-label={t('codePreview.find')} placeholder={t('codePreview.find')} onChange={clearSearch} />
          <DsButton variant="ghost" size="sm" iconOnly className="shrink-0 font-mono aria-pressed:bg-primary aria-pressed:text-primary-foreground"
            aria-label={t('codePreview.regexp')} title={t('codePreview.regexp')} aria-pressed={regexp}
            onClick={() => { clearSearch(); setRegexp(!regexp); }}>.*</DsButton>
          <DsButton variant="ghost" size="sm" iconOnly className="shrink-0" aria-label={t('epubPreview.previousMatch')}
            title={t('epubPreview.previousMatch')} onClick={() => search(-1)}><ArrowUp size={16} /></DsButton>
          <DsButton variant="ghost" size="sm" iconOnly className="shrink-0" aria-label={t('epubPreview.nextMatch')}
            title={t('epubPreview.nextMatch')} onClick={() => search(1)}><ArrowDown size={16} /></DsButton>
        </div>
        <div className="flex min-w-0 flex-[1_1_17rem] items-center justify-end gap-1">
          <output aria-live="polite" className="mr-auto min-w-0 px-1 text-xs tabular-nums text-muted-foreground">{status}</output>
          <input ref={line} inputMode="numeric" className={inputClass + ' w-20 shrink-0'}
            aria-label={t('codePreview.line')} placeholder={t('codePreview.line')} />
          <DsButton variant="ghost" size="sm" className="min-w-11 shrink-0" onClick={jump}>{t('codePreview.go')}</DsButton>
        </div>
      </div>
      <div ref={target} className={styles.reader + ' tfp-syntax min-h-0 min-w-0 flex-1 overflow-hidden text-foreground'} />
    </div>
  );
}
