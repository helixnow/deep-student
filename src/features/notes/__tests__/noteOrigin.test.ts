import { describe, expect, it, vi } from 'vitest';
import { addTypedEventListener } from '@/events';
import { serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { shouldChatHandleOpenNote, shouldWorkbenchHandleOpenNote } from '../openNoteEvent';

const { get, setMetadata, reveal } = vi.hoisted(() => ({ get: vi.fn(), setMetadata: vi.fn(), reveal: vi.fn() }));
vi.mock('@/ui-kernel/bootstrap', () => ({ getAppKernel: () => ({ anchors: { reveal } }) }));
vi.mock('@/dstu', () => ({
  dstu: { get, setMetadata },
  updatedAtToVersionToken: (ms: number) => `v${ms}`,
}));

import {
  attachNoteOrigin, chatCitationsToNoteMarkdown, navigateToNoteOrigin, noteOriginFromNode, parseNoteOrigin, serializeNoteOrigin,
} from '../noteOrigin';

describe('note origin', () => {
  it('brings an already mounted source note to the front, preserving the block that was revealed', async () => {
    const anchor = { kind: 'note' as const, resourceId: 'note_origin', blockId: 'blk_existing', heading: 'Study' };
    reveal.mockResolvedValueOnce({ ok: true, outcome: 'revealed-in-open-pane' });
    const onOpen = vi.fn();
    const unsubscribe = addTypedEventListener('DSTU_OPEN_NOTE', onOpen);
    try {
      await navigateToNoteOrigin({
        kind: 'resource', resourceId: anchor.resourceId, locator: 'block:blk_existing',
        anchorUri: serializeSemanticAnchor(anchor),
      });
      const detail = onOpen.mock.calls[0]?.[0];
      expect(detail).toMatchObject({ noteId: 'note_origin', blockId: 'blk_existing', source: 'notes-editor' });
      expect(shouldWorkbenchHandleOpenNote(detail)).toBe(true);
      expect(shouldChatHandleOpenNote(detail)).toBe(false);
    } finally { unsubscribe(); }
  });

  it('keeps non-contiguous source cells and revision when opening the saved note source', async () => {
    const cells = Array.from({ length: 32 }, (_, index) => 'C' + (index * 2 + 1)).join(',');
    const anchor = {
      kind: 'custom' as const, namespace: 'table', resourceId: 'file_csv', locator: cells,
      params: { revision: '123' },
    };
    const origin = { kind: 'resource' as const, resourceId: 'file_csv', locator: 'cells:' + cells, anchorUri: serializeSemanticAnchor(anchor) };
    const saved = parseNoteOrigin(serializeNoteOrigin(origin));
    expect(saved).toMatchObject(origin);
    reveal.mockResolvedValue({ ok: true });
    await navigateToNoteOrigin(saved!);
    expect(reveal).toHaveBeenCalledWith(anchor, { splitIfClosed: true, pulse: true });
    expect(parseNoteOrigin(JSON.stringify({ ...origin, resourceId: 'other' }))).not.toHaveProperty('anchorUri');
    expect(parseNoteOrigin(JSON.stringify({ ...origin, locator: 'cells:B4' }))).not.toHaveProperty('anchorUri');
  });
  it('round-trips chat and resource origins and rejects malformed values', () => {
    const chat = { kind: 'chat' as const, sessionId: 's1', messageId: 'm1', title: '复习讨论' };
    expect(parseNoteOrigin(serializeNoteOrigin(chat))).toEqual(chat);
    const res = { kind: 'resource' as const, resourceId: 'file_1', page: 12, title: '讲义' };
    expect(parseNoteOrigin(serializeNoteOrigin(res))).toEqual(res);
    expect(parseNoteOrigin('{"kind":"chat"}')).toBeNull();
    expect(parseNoteOrigin('not json')).toBeNull();
    expect(parseNoteOrigin(undefined)).toBeNull();
    expect(serializeNoteOrigin({ kind: 'chat', sessionId: 's', title: 'x'.repeat(200) }).length).toBeLessThan(512);
    expect(noteOriginFromNode({ metadata: { props: { _origin: serializeNoteOrigin(res) } } } as never)).toEqual(res);
  });

  it('merges the origin into existing props with the version baseline', async () => {
    get.mockResolvedValue({ ok: true, value: { id: 'note_a', updatedAt: 42, metadata: { props: { study_course: '高数' } } } });
    setMetadata.mockResolvedValue({ ok: true });
    expect(await attachNoteOrigin('note_a', { kind: 'chat', sessionId: 's1', messageId: 'm1' })).toBe(true);
    const [path, metadata, version] = setMetadata.mock.calls[0];
    expect(path).toBe('/note_a');
    expect(version).toBe('v42');
    expect(metadata.props.study_course).toBe('高数');
    expect(parseNoteOrigin(metadata.props._origin)).toMatchObject({ sessionId: 's1', messageId: 'm1' });
  });

  it('turns PDF citations into pdfref links and preserves numbered citation references', () => {
    const out = chatCitationsToNoteMarkdown(
      '定理见 [PDF@file_a:12] 与 [PDF@file_a:3-4]，参考 [知识库-2]。',
      (page) => `第 ${page} 页`,
      { buildPdfRefHref: (id, page) => `pdfref://${id}?page=${page}`, createCitationPattern: () => /\[(知识库)-(\d+)\]/g },
    );
    expect(out).toBe(
      '定理见 [第 12 页](pdfref://file_a?page=12) 与 [第 3 页](pdfref://file_a?page=3)，参考 [2]。\n\n---\n\n### 参考来源\n\n- [2] 知识库-2',
    );
  });
});
