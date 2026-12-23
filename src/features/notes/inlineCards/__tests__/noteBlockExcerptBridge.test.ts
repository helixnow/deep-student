import { describe, expect, it, vi } from 'vitest';
import { WB_RESOURCE_MIME } from '@/features/workbench/hooks/useDesktopDrop';
import {
  DS_EXCERPT_MIME,
  parseSemanticAnchor,
  serializeSemanticAnchor,
} from '@/ui-kernel/contracts/interop';
import { AnchorRegistry } from '@/ui-kernel/services/anchors';
import { ExcerptDndHub } from '@/ui-kernel/services/excerpt-dnd';
import {
  buildNoteBlockExcerptPayload,
  buildNoteBlockSemanticAnchor,
  createNoteAnchorRevealHandler,
  emitNoteBlockAutoExcerpt,
  isNoteRevealHostVisible,
  registerNoteBlockRevealHandler,
  startNoteBlockExcerptDrag,
} from '../noteBlockExcerptBridge';

describe('noteBlockExcerptBridge (Note Block DS_EXCERPT_MIME & Reveal Bridge)', () => {
  it('packages a Milkdown block into a clean NoteSemanticAnchor and ExcerptDragPayload without block-id comments', () => {
    const anchor = buildNoteBlockSemanticAnchor({
      noteId: 'note_bio_101',
      blockId: 'blk_9f8a12',
      headingPath: ['# 第二章 细胞工程', '## 2.1 植物体细胞杂交'],
      noteTitle: '生物选修三笔记',
    });
    expect(anchor).toEqual({
      kind: 'note',
      resourceId: 'note_bio_101',
      blockId: 'blk_9f8a12',
      heading: '第二章 细胞工程 > 2.1 植物体细胞杂交',
      label: '生物选修三笔记 · 2.1 植物体细胞杂交',
    });

    const payload = buildNoteBlockExcerptPayload({
      noteId: 'note_bio_101',
      blockId: 'blk_9f8a12',
      headingPath: ['第二章 细胞工程', '2.1 植物体细胞杂交'],
      noteTitle: '生物选修三笔记',
      markdownText: '原生质体融合可用聚乙二醇（PEG）诱导 <!-- ds:block-id=blk_9f8a12 -->',
      createdAt: 1700000123000,
    });
    expect(payload).not.toBeNull();
    expect(payload!.text).toBe('原生质体融合可用聚乙二醇（PEG）诱导');
    expect(payload!.anchorUri).toContain('ds-anchor://v1/note/note_bio_101');
    expect(payload!.anchorUri).toContain('block=blk_9f8a12');
    expect(parseSemanticAnchor(payload!.anchorUri)).toEqual(anchor);
  });

  it('writes DS_EXCERPT_MIME without touching WB_RESOURCE_MIME and fans out over Auto-Excerpt bus', () => {
    const dnd = new ExcerptDndHub();
    const dataMap = new Map<string, string>();
    const fakeEvent = {
      dataTransfer: {
        setData: (mime: string, val: string) => {
          dataMap.set(mime, val);
        },
        effectAllowed: 'none',
      } as unknown as DataTransfer,
    };

    const dragged = startNoteBlockExcerptDrag(
      fakeEvent,
      {
        noteId: 'note_chem',
        blockId: 'blk_eq1',
        headingPath: ['化学平衡', '勒夏特列原理'],
        noteTitle: '化学原理精要',
        markdownText: '改变影响平衡的一个条件，平衡就向着能够减弱这种改变的方向移动。',
      },
      dnd,
    );

    expect(dragged).not.toBeNull();
    expect(dataMap.has(DS_EXCERPT_MIME)).toBe(true);
    expect(dataMap.has(WB_RESOURCE_MIME)).toBe(false);
    expect(dataMap.get('text/uri-list')).toBe(dragged!.anchorUri);
    expect(dataMap.get('text/plain')).toContain(dragged!.anchorUri);

    const autoReceived: string[] = [];
    const dispose = dnd.subscribeAutoExcerpt((p) => autoReceived.push(p.text));
    emitNoteBlockAutoExcerpt(
      {
        noteId: 'note_chem',
        blockId: 'blk_eq2',
        markdownText: '催化剂同等程度改变正逆反应速率。',
      },
      dnd,
    );
    expect(autoReceived).toEqual(['催化剂同等程度改变正逆反应速率。']);
    dispose();
  });

  it('reveals exact Note blockId with pulse in <50ms and falls back to leaf heading when blockId misses', async () => {
    const registry = new AnchorRegistry();
    const materializeFullDocument = vi.fn();
    const focusBlock = vi.fn((blockId: string) => blockId === 'blk_target');
    const pulseBlock = vi.fn();
    const scrollToHeading = vi.fn();

    const dispose = registerNoteBlockRevealHandler(
      {
        noteId: 'note_phys',
        isFocused: () => true,
        materializeFullDocument,
        focusBlock,
        pulseBlock,
        scrollToHeading,
      },
      registry,
    );

    const exactUri = serializeSemanticAnchor({
      kind: 'note',
      resourceId: 'note_phys',
      blockId: 'blk_target',
      heading: '动量守恒 > 完全非弹性碰撞',
    });
    const res1 = await registry.reveal(exactUri, { pulse: true });
    expect(res1.ok).toBe(true);
    expect(res1.outcome).toBe('revealed-in-open-pane');
    expect(res1.elapsedMs).toBeLessThan(50);
    expect(materializeFullDocument).toHaveBeenCalledTimes(1);
    expect(focusBlock).toHaveBeenCalledWith('blk_target');
    expect(pulseBlock).toHaveBeenCalledWith('blk_target');
    expect(scrollToHeading).not.toHaveBeenCalled();

    // Fallback to leaf heading when blockId is missing/renamed
    const fallbackUri = serializeSemanticAnchor({
      kind: 'note',
      resourceId: 'note_phys',
      blockId: 'blk_deleted',
      heading: '动量守恒 > 完全非弹性碰撞',
    });
    const res2 = await registry.reveal(fallbackUri, { pulse: true });
    expect(res2.ok).toBe(true);
    expect(scrollToHeading).toHaveBeenCalledWith('完全非弹性碰撞');

    dispose();
  });
});

describe('note reveal lifetime', () => {
  it('opens a retained hidden tab before revealing a mind map source, then reuses the visible tab', async () => {
    const anchor = buildNoteBlockSemanticAnchor({ noteId: 'source', noteTitle: '概念图' })!;
    const tab = document.createElement('div');
    const shell = document.createElement('div');
    tab.append(shell);
    tab.hidden = true;
    document.body.append(tab);
    const openAnchor = vi.fn(() => {
      tab.hidden = false;
      return true;
    });
    const registry = new AnchorRegistry({ openAnchor });
    const activateHost = vi.fn(async () => true);
    const scrollToTop = vi.fn();
    const dispose = registerNoteBlockRevealHandler({
      noteId: 'source', isVisible: () => isNoteRevealHostVisible(shell), activateHost, scrollToTop,
    }, registry);
    try {
      expect((await registry.reveal(anchor)).outcome).toBe('opened-and-revealed');
      expect(openAnchor).toHaveBeenCalledWith(anchor, { splitIfClosed: true, signal: expect.any(AbortSignal) });
      expect(openAnchor).toHaveBeenCalledBefore(activateHost);
      expect(activateHost).toHaveBeenCalledBefore(scrollToTop);
      expect(scrollToTop).toHaveBeenCalledTimes(1);

      expect((await registry.reveal(anchor)).outcome).toBe('revealed-in-open-pane');
      expect(openAnchor).toHaveBeenCalledTimes(1);
      expect(scrollToTop).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      tab.remove();
    }
  });

  it.each([
    ['inert', ''], ['class', 'hidden'], ['data-minimized', 'true'], ['data-occluded', 'true'],
    ['style', 'display: none'], ['style', 'visibility: hidden'],
  ])('rejects a shell under %s="%s"', (attribute, value) => {
    const tab = document.createElement('div');
    const shell = document.createElement('div');
    tab.append(shell);
    tab.setAttribute(attribute, value);
    document.body.append(tab);
    try {
      expect(isNoteRevealHostVisible(shell)).toBe(false);
    } finally {
      tab.remove();
    }
  });

  it.each(['hide', 'abort', 'fail'] as const)('stops before loading on %s during activation', async (action) => {
    const controller = new AbortController();
    let visible = true;
    const materializeFullDocument = vi.fn();
    const scrollToTop = vi.fn();
    const handler = createNoteAnchorRevealHandler({
      noteId: 'source', isVisible: () => visible, materializeFullDocument, scrollToTop,
      activateHost: async (signal) => {
        await Promise.resolve();
        expect(signal).toBe(controller.signal);
        if (action === 'hide') visible = false;
        if (action === 'abort') controller.abort();
        return action !== 'fail';
      },
    });
    expect(await handler.reveal({ kind: 'note', resourceId: 'source' },
      { pulse: true, signal: controller.signal })).toBe(false);
    expect(materializeFullDocument).not.toHaveBeenCalled();
    expect(scrollToTop).not.toHaveBeenCalled();
  });

  it.each(['hide', 'abort'] as const)('stops document, heading and block reveals on %s during materialization', async (action) => {
    for (const target of [{}, { heading: 'Section' }, { blockId: 'block' }]) {
      const controller = new AbortController();
      let visible = true;
      const focusBlock = vi.fn(() => true);
      const scrollToHeading = vi.fn();
      const scrollToTop = vi.fn();
      const handler = createNoteAnchorRevealHandler({
        noteId: 'source', isVisible: () => visible, focusBlock, scrollToHeading, scrollToTop,
        materializeFullDocument: async () => {
          await Promise.resolve();
          if (action === 'hide') visible = false;
          else controller.abort();
        },
      });
      const result = await handler.reveal({ kind: 'note', resourceId: 'source', ...target },
        { pulse: true, signal: controller.signal });
      expect(result).toBe(false);
      expect(focusBlock).not.toHaveBeenCalled();
      expect(scrollToHeading).not.toHaveBeenCalled();
      expect(scrollToTop).not.toHaveBeenCalled();
    }
  });

  it('locates the requested note in the requested window, even if the same note is focused elsewhere', async () => {
    const registry = new AnchorRegistry();
    const current = vi.fn(() => true);
    const other = vi.fn(() => true);
    const disposeA = registerNoteBlockRevealHandler({ noteId: 'same', scopeId: 'A', focusBlock: current }, registry);
    const disposeB = registerNoteBlockRevealHandler({ noteId: 'same', scopeId: 'B', isFocused: () => true, focusBlock: other }, registry);
    const result = await registry.reveal({ kind: 'note', resourceId: 'same', blockId: 'counts' }, { targetScopeId: 'A' });
    expect(result.ok).toBe(true);
    expect(current).toHaveBeenCalledWith('counts');
    expect(other).not.toHaveBeenCalled();
    disposeA();
    disposeB();
  });

  it.each(['abort', 'dispose'] as const)('stops before focusing a new note after %s', async (action) => {
    const registry = new AnchorRegistry();
    const controller = new AbortController();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const focusBlock = vi.fn(() => true);
    const pulseBlock = vi.fn();
    const dispose = registerNoteBlockRevealHandler({
      noteId: 'before', materializeFullDocument: () => pending, focusBlock, pulseBlock,
    }, registry);
    const result = registry.reveal({ kind: 'note', resourceId: 'before', blockId: 'shared' },
      { signal: controller.signal, splitIfClosed: false });
    if (action === 'abort') controller.abort();
    else dispose();
    finish();
    expect((await result).ok).toBe(false);
    expect(focusBlock).not.toHaveBeenCalled();
    expect(pulseBlock).not.toHaveBeenCalled();
    dispose();
  });

  it('does not jump to the top or report success for a missing block or heading', async () => {
    const registry = new AnchorRegistry();
    const scrollToTop = vi.fn();
    const dispose = registerNoteBlockRevealHandler({
      noteId: 'note', focusBlock: () => false, scrollToHeading: () => false, scrollToTop,
    }, registry);
    for (const target of [{ blockId: 'missing' }, { heading: 'removed' }]) {
      const result = await registry.reveal({ kind: 'note', resourceId: 'note', ...target }, { splitIfClosed: false });
      expect(result.ok).toBe(false);
      expect(scrollToTop).not.toHaveBeenCalled();
    }
    expect((await registry.reveal({ kind: 'note', resourceId: 'note' })).ok).toBe(true);
    expect(scrollToTop).toHaveBeenCalledTimes(1);
    dispose();
  });
});
