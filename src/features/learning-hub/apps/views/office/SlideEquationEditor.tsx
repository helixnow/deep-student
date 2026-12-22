import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowCounterClockwise, CaretLeft, CaretRight } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import type { MathTextBinding } from '../officeMath';
import type { OfficePackageEdit } from './officePackageEdit';
import {
  readSlideEquationDocument, writeSlideEquationDocument,
  type SlideEquationDocument, type SlideEquationRun,
} from './slideEquationEdit';

interface Props {
  session: OfficePackageEdit;
  base64Content: string;
  canvas: React.RefObject<HTMLDivElement>;
  paragraphContent: (source: Element, rendered: Element, bind: MathTextBinding) => DocumentFragment;
  closeThumbnails: () => void;
}

interface Segment {
  run: SlideEquationRun;
  node: Element;
  paragraph: HTMLElement;
  slide: number;
}

// 只在页序、段落位置和原始内容都对应时接入编辑。用实际 XML 节点关联
// 文本位置，重复的字符、先写根次后显示被开方数等情况不能靠文本搜索定位。
function bindCanvas(root: HTMLElement, source: SlideEquationDocument, render: Props['paragraphContent']) {
  const slides = root.querySelectorAll('.pptx-preview-slide-wrapper');
  const segments = new Map<string, Segment>();
  const restore: (() => void)[] = [];
  for (const slide of source.slides) {
    const page = slides[slide.slideIndex];
    if (!page) continue;
    const fallback = page.classList.contains('pptx-fallback-slide');
    const paragraphs = page.querySelectorAll<HTMLElement>('.slide-wrapper p');
    if (!fallback && paragraphs.length !== slide.paragraphCount) continue;
    for (const item of slide.paragraphs) {
      const paragraph = fallback
        ? page.querySelector<HTMLElement>(`[data-pptx-paragraph="${item.paragraphIndex}"]`)
        : paragraphs[item.paragraphIndex];
      if (!paragraph || paragraph.querySelector('a, img, svg')) continue;
      const texts = item.element.getElementsByTagNameNS('*', 't');
      const runs = new Map(item.runs.filter(run => run.kind !== 'break').map(run => [texts[run.textIndex], run]));
      const bound: Segment[] = [];
      const content = render(item.element, paragraph.cloneNode(true) as Element, (xml, node) => {
        const run = runs.get(xml);
        if (!run) return;
        node.setAttribute('data-slide-run', run.id);
        bound.push({ run, node, paragraph, slide: slide.slideIndex });
      });
      if (!bound.length || content.textContent?.replace(/\u00a0/g, ' ') !== paragraph.textContent?.replace(/\u00a0/g, ' ')) continue;
      const original = Array.from(paragraph.childNodes);
      const role = paragraph.getAttribute('role');
      paragraph.replaceChildren(content);
      paragraph.dataset.slideEditable = '';
      paragraph.tabIndex = 0;
      paragraph.setAttribute('role', 'button');
      bound.forEach(segment => segments.set(segment.run.id, segment));
      restore.push(() => {
        paragraph.replaceChildren(...original);
        delete paragraph.dataset.slideEditable;
        paragraph.removeAttribute('tabindex');
        if (role) paragraph.setAttribute('role', role);
        else paragraph.removeAttribute('role');
      });
    }
  }
  return { segments, dispose: () => restore.forEach(reset => reset()) };
}

export function SlideEquationEditor({ session, base64Content, canvas, paragraphContent, closeThumbnails }: Props) {
  const { t } = useTranslation('learningHub');
  const segments = useRef(new Map<string, Segment>());
  const [unavailable, setUnavailable] = useState(false);
  const [selected, setSelected] = useState<Segment>();
  const [edits, setEdits] = useState(new Map<string, string>());
  const input = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const open = useCallback((segment: Segment) => {
    if (session.saving) return;
    closeThumbnails();
    setSelected(segment);
    input.current?.focus({ preventScroll: true });
  }, [session.saving, closeThumbnails]);

  useEffect(() => {
    const root = canvas.current;
    if (!root) return;
    let disposed = false;
    let bindings: ReturnType<typeof bindCanvas> | undefined;
    void readSlideEquationDocument(base64Content).then(source => {
      if (disposed) return;
      bindings = bindCanvas(root, source, paragraphContent);
      segments.current = bindings.segments;
      setUnavailable(!bindings.segments.size);
    }).catch(() => {
      if (!disposed) setUnavailable(true);
    });
    return () => {
      disposed = true;
      bindings?.dispose();
    };
  }, [base64Content, canvas, paragraphContent]);

  useLayoutEffect(() => {
    const root = canvas.current;
    if (!root) return;
    const activate = (event: MouseEvent | KeyboardEvent) => {
      if (!(event.target instanceof Element) || session.saving) return;
      const paragraph = event.target.closest('[data-slide-editable]');
      if (!paragraph) return;
      if (event instanceof KeyboardEvent) {
        if (event.key !== 'Enter' && event.key !== ' ') return;
      } else {
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed && paragraph.contains(selection.anchorNode)) return;
      }
      const target = event.target.closest('[data-slide-run]') ??
        (event.target === paragraph ? paragraph : event.target.closest('math'))?.querySelector('[data-slide-run]');
      const segment = segments.current.get(target?.getAttribute('data-slide-run') ?? '');
      if (!segment) return;
      event.preventDefault();
      event.stopPropagation();
      open(segment);
    };
    root.addEventListener('click', activate);
    root.addEventListener('keydown', activate);
    return () => {
      root.removeEventListener('click', activate);
      root.removeEventListener('keydown', activate);
    };
  }, [canvas, session.saving, open]);

  useLayoutEffect(() => {
    if (!selected) return;
    selected.paragraph.setAttribute('aria-pressed', 'true');
    selected.node.setAttribute('data-slide-selected', '');
    input.current?.focus({ preventScroll: true });
    input.current?.select();
    selected.paragraph.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    return () => {
      selected.paragraph.removeAttribute('aria-pressed');
      selected.node.removeAttribute('data-slide-selected');
    };
  }, [selected]);

  // 用同一份已清洗的段落构建可横滑的局部预览，只保留公式与文本。
  // 例如深色幻灯片中的白字不应带入浅色工具区。
  useLayoutEffect(() => {
    if (!preview.current || !selected) return;
    const children = Array.from(selected.paragraph.children, node => {
      const copy = node.cloneNode(true) as Element;
      copy.removeAttribute('style');
      copy.removeAttribute('class');
      copy.removeAttribute('id');
      return copy;
    });
    preview.current.replaceChildren(...children);
    preview.current.querySelector('[data-slide-selected]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [selected, edits]);

  if (!selected && !unavailable) return null;
  const run = selected?.run;
  const change = (value: string) => {
    if (!run || !selected || session.saving) return;
    const next = new Map(edits);
    if (value === run.text) next.delete(run.id);
    else next.set(run.id, value);
    selected.node.textContent = value;
    setEdits(next);
    if (next.size) session.onChange(() => writeSlideEquationDocument(base64Content, next));
    else session.onChange();
  };
  const group = selected
    ? Array.from(selected.paragraph.querySelectorAll('[data-slide-run]'),
      node => segments.current.get(node.getAttribute('data-slide-run')!)!)
    : [];
  const index = selected ? group.indexOf(selected) : -1;
  const label = t(run?.kind === 'math' ? 'officeEditor.slideEquation' : 'officeEditor.slideText');

  return (
    <section
      data-slide-edit-panel
      className="max-h-[45%] min-w-0 shrink-0 overflow-y-auto border-t border-border bg-background px-3 py-2"
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || !selected) return;
        event.preventDefault();
        event.stopPropagation();
        selected.paragraph.focus({ preventScroll: true });
        setSelected(undefined);
      }}
    >
      {!selected || !run ? (
        <p className="text-center text-xs text-muted-foreground" role="status">
          {t('officeEditor.slideUnavailable')}
        </p>
      ) : (
        <div className="mx-auto flex max-w-3xl flex-col gap-1">
          <div className="flex min-w-0 items-center gap-3">
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {t('officeEditor.slide', { n: selected.slide + 1 })} · {label}
              {group.length > 1 && ` ${index + 1}/${group.length}`}
            </span>
            {(group.length > 1 || run.kind === 'math') && (
              <div
                ref={preview}
                role="group"
                aria-label={t('officeEditor.slidePreview')}
                className="min-w-0 flex-1 overflow-x-auto whitespace-pre py-1 text-base text-foreground"
                onClick={event => {
                  const id = (event.target as Element).closest('[data-slide-run]')?.getAttribute('data-slide-run');
                  const segment = id && segments.current.get(id);
                  if (segment) open(segment);
                }}
              />
            )}
          </div>
          <div className="flex min-w-0 items-center gap-1">
            <Input
              key={run.id}
              ref={input}
              aria-label={label}
              className="min-w-0 flex-1"
              value={edits.get(run.id) ?? run.text}
              disabled={session.saving}
              onChange={event => change(event.target.value)}
            />
            {group.length > 1 && (
              <>
                <DsButton variant="ghost" size="sm" iconOnly aria-label={t('officeEditor.slidePrevRun')}
                  disabled={session.saving || index <= 0} onClick={() => open(group[index - 1])}>
                  <CaretLeft size={16} />
                </DsButton>
                <DsButton variant="ghost" size="sm" iconOnly aria-label={t('officeEditor.slideNextRun')}
                  disabled={session.saving || index >= group.length - 1} onClick={() => open(group[index + 1])}>
                  <CaretRight size={16} />
                </DsButton>
              </>
            )}
            <DsButton variant="ghost" size="sm" iconOnly aria-label={t('officeEditor.slideResetRun')}
              disabled={session.saving || !edits.has(run.id)} onClick={() => change(run.text)}>
              <ArrowCounterClockwise size={16} />
            </DsButton>
          </div>
        </div>
      )}
    </section>
  );
}
