/**
 * Crepe 语义锚点点击拦截 + 跨工作区摘录拖放（DS_EXCERPT_MIME）Hook
 *
 * - 拦截编辑器内 `ds-anchor://v1/...` 链接点击并路由到 AnchorRegistry（只读态同样生效）；
 * - 可编辑态注册 `DS_EXCERPT_MIME` 拖放目标，上传内联摘录图片到 VFS，插入带引文标注的引用块，
 *   PDF 和音视频摘录由笔记正文提交事务维护反链。
 */

import { useEffect } from 'react';
import type React from 'react';
import type { Crepe } from '@milkdown/crepe';
import { parserCtx } from '@milkdown/kit/core';
import { Slice } from '@milkdown/prose/model';
import i18next from 'i18next';
import { vfsFileApi } from '@/api/vfsFileApi';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { buildMarkdownExcerptCitation, excerptMarkdownDestination } from '@/ui-kernel/services/excerpt-dnd';
import { showMountedReviewSource as showMountedAnchorSource } from '@/platform/navigation/reviewAnchorNavigation';
import {
  formatAnchorShortLocator,
  parseSemanticAnchor,
  type ExcerptDragPayload,
  type NoteSemanticAnchor,
  type SemanticAnchor,
} from '@/ui-kernel/contracts/interop';
import type { useOptionalUiKernel } from '@/ui-kernel/react';
import { debugLog } from '../../../debug-panel/debugMasterSwitch';
import { canEditCrepeView } from '../commandRegistry';
import { readCrepeLinkHref, withCrepeEditorView, type EditorViewRef } from '../crepeViewAccess';

type OptionalUiKernel = ReturnType<typeof useOptionalUiKernel>;

export interface UseCrepeExcerptDropOptions {
  isReady: boolean;
  readonly: boolean;
  containerRef: React.RefObject<HTMLDivElement | null>;
  crepeRef: React.RefObject<Crepe | null>;
  viewRef: EditorViewRef;
  noteIdRef: React.RefObject<string | undefined>;
  readonlyRef: React.RefObject<boolean>;
  reviewLeasesRef: React.RefObject<Set<symbol>>;
  uiKernel: OptionalUiKernel;
  uiKernelRef: React.RefObject<OptionalUiKernel>;
}

const escapeMarkdownBrackets = (text: string): string =>
  text.replace(/\[/g, '\\[').replace(/\]/g, '\\]');

async function resolveExcerptImageUrl(imageDataUrl: string): Promise<string> {
  const trimmed = imageDataUrl.trim();
  if (!trimmed.startsWith('data:image/')) return trimmed;
  const match = /^data:(image\/[A-Za-z0-9.+-]+);base64,([\s\S]+)$/.exec(trimmed);
  if (!match) return trimmed;
  try {
    const uploaded = await vfsFileApi.upload({
      name: `excerpt_${Date.now()}.png`,
      mimeType: match[1],
      base64Content: match[2],
      fileType: 'image',
    });
    if (uploaded?.sourceId) {
      return `vfs://${uploaded.sourceId}`;
    }
  } catch {
    // Fallback to inline data URL when VFS IPC is unavailable in isolated tests.
  }
  return trimmed;
}

export function useCrepeExcerptDrop({
  isReady,
  readonly,
  containerRef,
  crepeRef,
  viewRef,
  noteIdRef,
  readonlyRef,
  reviewLeasesRef,
  uiKernel,
  uiKernelRef,
}: UseCrepeExcerptDropOptions): void {
  // Intercept clicks on `ds-anchor://v1/...` links and route to AnchorRegistry (<50ms reveal).
  useEffect(() => {
    if (!isReady) return;
    const container = containerRef.current;
    if (!container) return;

    // Milkdown renders the original URI in a sibling preview, outside the
    // document. Change just that caption, leaving its copy and edit actions intact.
    const preview = container.querySelector('.milkdown-link-preview');
    let shown: { link: Element; caption: string; anchor: SemanticAnchor } | undefined;
    const refreshPreview = () => {
      const link = preview?.querySelector('a.link-display[href=""]');
      if (shown && link === shown.link && link.textContent === shown.caption) return;
      shown = undefined;
      if (!link) return;
      const anchor = parseSemanticAnchor(link.textContent ?? '');
      if (!anchor) return;
      const locator = formatAnchorShortLocator(anchor);
      const caption = [anchor.label, locator !== anchor.label && locator].filter(Boolean).join(' · ');
      if (!caption || caption.startsWith('vfs://') || caption.startsWith('ds-anchor://')) return;
      shown = { link, caption, anchor };
      link.textContent = caption;
    };
    const observer = preview && new MutationObserver(refreshPreview);
    if (preview && observer) {
      observer.observe(preview, { childList: true, characterData: true, subtree: true, attributeFilter: ['href'] });
      refreshPreview();
    }

    const onAnchorClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (!(event.target instanceof Element)) return;
      const link = event.target.closest('a[href]');
      if (!link) return;
      const anchor = shown && link === shown.link && link.getAttribute('href') === '' && link.textContent === shown.caption
        ? shown.anchor : parseSemanticAnchor(readCrepeLinkHref(link, viewRef.current)?.trim() ?? '');
      if (!anchor) return;
      event.preventDefault();
      event.stopPropagation();
      const kernel = uiKernelRef.current ?? getAppKernel();
      const noteId = noteIdRef.current;
      void kernel.anchors.reveal(anchor, { splitIfClosed: true, pulse: true }).then(result => {
        if (!noteId || noteIdRef.current !== noteId || !container.isConnected) return;
        if (result.outcome === 'revealed-in-open-pane' && anchor.resourceId !== noteId) {
          showMountedAnchorSource(anchor, 'notes-editor');
        }
      });
    };

    container.addEventListener('click', onAnchorClick, true);
    return () => {
      observer?.disconnect();
      container.removeEventListener('click', onAnchorClick, true);
    };
  }, [isReady, containerRef, uiKernelRef, noteIdRef, viewRef]);

  // Register `DS_EXCERPT_MIME` drop target when editable to insert cited Markdown + record anchor edge.
  useEffect(() => {
    if (!isReady || readonly) return;
    const container = containerRef.current;
    if (!container) return;

    const kernel = uiKernel ?? getAppKernel();
    let active = true;
    // Notes reserves space below the editor to click and continue at the
    // end. Accept a drop in that same padding, but not in the title or controls.
    const surface = container.closest<HTMLElement>('.notes-editor-content') ?? container;
    const belowEditor = (event: DragEvent) =>
      event.clientY > (viewRef.current?.dom ?? container).getBoundingClientRect().bottom;

    const handleExcerptDrop = async (payload: ExcerptDragPayload, event: DragEvent) => {
      if (readonlyRef.current || reviewLeasesRef.current.size > 0) return;
      const crepe = crepeRef.current;
      if (!crepe) return;
      const noteId = noteIdRef.current;
      const ownsDrop = () => active && container.isConnected && !container.closest('[hidden], [inert]') &&
        crepeRef.current === crepe &&
        noteIdRef.current === noteId && !readonlyRef.current && reviewLeasesRef.current.size === 0;

      const append = belowEditor(event);
      const dropCoords = { left: event.clientX, top: event.clientY };
      const title = payload.sourceTitle || payload.anchor.label || '';
      const locator = formatAnchorShortLocator(payload.anchor);
      const rawLabel =
        title && locator && title !== locator
          ? `${title} \u00b7 ${locator}`
          : title || locator || payload.anchor.resourceId;

      let markdown: string;
      if (payload.imageDataUrl) {
        const imageUrl = await resolveExcerptImageUrl(payload.imageDataUrl);
        if (!ownsDrop()) return;
        const escapedLabel = escapeMarkdownBrackets(rawLabel);
        const destination = excerptMarkdownDestination(payload.anchorUri);
        const prefix = i18next.t('notes:inlineCards.excerpt_source_prefix') ?? '';
        const bodyText = payload.text?.trim();
        const quoteLines = bodyText && bodyText !== rawLabel
          ? `${bodyText.split(/\r?\n/).map((line) => (line ? `> ${line}` : '>')).join('\n')}\n> \u2014 ${prefix} [${escapedLabel}](${destination})`
          : `> \u2014 ${prefix} [${escapedLabel}](${destination})`;
        markdown = `![](${excerptMarkdownDestination(imageUrl)})\n\n${quoteLines}\n`;
      } else {
        markdown = `${buildMarkdownExcerptCitation(payload)}\n`;
      }

      let inserted: { blockId?: string } | undefined;
      try {
        inserted = withCrepeEditorView(crepe, viewRef, (view, ctx) => {
          if (!ctx || !canEditCrepeView(view)) return;
          const parsed = ctx.get(parserCtx)(markdown);
          if (!parsed || parsed.content.size === 0) return;

          const { doc, selection } = view.state;
          const end = doc.content.size - (doc.lastChild?.type.name === 'paragraph' && !doc.lastChild.content.size ? 1 : 0);
          const rawPos = append ? end : view.posAtCoords(dropCoords)?.pos ?? selection.from;
          const $pos = view.state.doc.resolve(rawPos);
          let replaceFrom = rawPos;
          let replaceTo = rawPos;
          if ($pos.depth >= 1) {
            if ($pos.depth === 1 && $pos.parent.isTextblock && $pos.parent.content.size === 0) {
              replaceFrom = $pos.before(1);
              replaceTo = $pos.after(1);
            } else {
              replaceFrom = $pos.after(1);
              replaceTo = replaceFrom;
            }
          }

          const tr = view.state.tr.replace(
            replaceFrom,
            replaceTo,
            new Slice(parsed.content, 0, 0),
          );
          if (!tr.docChanged) return;
          const before = view.state.doc;
          const mappedStart = tr.mapping.map(replaceFrom, 1);
          view.dispatch(tr.scrollIntoView());
          if (view.state.doc === before || view.isDestroyed || !ownsDrop()) return;
          view.focus();

          const $inserted = view.state.doc.resolve(
            Math.min(mappedStart, view.state.doc.content.size),
          );
          const rootNode = $inserted.depth >= 1 ? $inserted.node(1) : view.state.doc.nodeAt(replaceFrom);
          const rawBlockId = (rootNode?.attrs as Record<string, unknown> | undefined)?.dsBlockId;
          return typeof rawBlockId === 'string' && rawBlockId ? { blockId: rawBlockId } : {};
        });
      } catch (err) {
        debugLog.error('[CrepeEditor] Excerpt drop insertion failed:', err);
        return;
      }

      const currentNoteId = noteId?.trim();
      // PDF and media citations belong to the saved Markdown, not the unsaved editor state.
      if (payload.anchor.kind === 'pdf' || payload.anchor.kind === 'media') return;
      if (currentNoteId && inserted && ownsDrop()) {
        const insertedBlockId = inserted.blockId;
        const sourceAnchor: NoteSemanticAnchor = {
          kind: 'note',
          resourceId: currentNoteId,
          ...(insertedBlockId ? { blockId: insertedBlockId } : {}),
        };
        const activeKernel = uiKernelRef.current ?? getAppKernel();
        void activeKernel.anchors.upsertAnchorEdges([
          {
            sourceKind: 'note',
            sourceResourceId: currentNoteId,
            sourceSubId: insertedBlockId ?? '',
            sourceAnchor,
            sourceLabel: (payload.text || rawLabel).slice(0, 120),
            targetAnchor: payload.anchor,
          },
        ]);
      }
    };

    const unregister = kernel.dnd.registerExcerptDropTarget(
      surface,
      (payload, event) => {
        void handleExcerptDrop(payload, event);
      },
      {
        // ProseMirror handles plain text on its own child DOM node during bubbling.
        capture: true,
        canAccept: (_, event) => {
          if (readonlyRef.current || reviewLeasesRef.current.size || container.closest('[hidden], [inert]')) return false;
          const target = event.target;
          return target instanceof Element && (container.contains(target) ||
            (target.contains(container) && belowEditor(event)));
        },
      },
    );
    return () => {
      active = false;
      unregister();
    };
  }, [isReady, readonly, uiKernel, containerRef, crepeRef, viewRef, noteIdRef, readonlyRef, reviewLeasesRef, uiKernelRef]);
}
