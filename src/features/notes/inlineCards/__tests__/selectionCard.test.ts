import { beforeAll, describe, expect, it } from 'vitest';
import { TextSelection } from '@milkdown/prose/state';
import type { CrepeEditorApi } from '@/components/crepe/types';
import { identityEditor } from '@/components/crepe/plugins/blockIdentity/__tests__/fixture';
import { captureSelectionCard, formatSelectionCard, insertSelectionCard } from '../selectionCard';
import { compileInlineCardsFromDoc, compileInlineCardsFromMarkdown } from '../inlineCardParser';

const pdf = 'ds-anchor://v1/pdf/paper?page=2&rect=0.1,0.1,0.2,0.2';
const media = 'ds-anchor://v1/media/lecture?t=24000';
const options = { noteId: 'note_ferry' };
beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

describe('note selection to inline review card', () => {
  it('keeps the excerpt intact, attaches only selected links and roundtrips the same card through disk Markdown', async () => {
    const env = await identityEditor([
      '<!-- ds:block-id=quote -->',
      '> FW05 has 48 passengers.\n> — [Report](' + pdf + ')',
      '<!-- ds:block-id=other -->',
      'Other session [Lecture](' + media + ')',
    ].join('\n\n'));
    const { view } = env;
    const api = { getCrepe: () => env.crepe } as CrepeEditorApi;
    try {
      const original = view.state.doc.firstChild;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, 6)));
      const draft = captureSelectionCard(view, options.noteId)!;
      expect(draft.answer).toBe('FW05');
      expect(draft.identity).toBe('stable');
      expect(draft.sources.map(s => s.selected)).toEqual([true, false]);
      const text = formatSelectionCard('Passengers on FW05?', '48')!;
      expect(await insertSelectionCard(api, draft, text, new Set([draft.sources[0].uri]), false)).toBe(true);
      expect(view.state.doc.firstChild!.eq(original!)).toBe(true);
      const [match] = compileInlineCardsFromDoc(view.state.doc, options);
      expect(match.card).toMatchObject({
        front: 'Passengers on FW05?', back: '48', blockId: expect.stringMatching(/^blk_/),
        referencedAnchors: [{ kind: 'pdf', resourceId: 'paper', page: 2 }],
      });
      const markdown = env.crepe.getMarkdown();
      expect(compileInlineCardsFromMarkdown(markdown, options), markdown).toEqual([match.card]);
      const reopened = await identityEditor(markdown);
      try {
        expect(compileInlineCardsFromDoc(reopened.view.state.doc, options).map(m => m.card)).toEqual([match.card]);
      } finally { await reopened.destroy(); }
      expect(await insertSelectionCard(api, draft, text, new Set(), false)).toBe(false);
    } finally { await env.destroy(); }
  });

  it('requires opt-in for a legacy migration and preserves legacy card identity when one already exists', async () => {
    const env = await identityEditor('answer');
    try {
      const { view } = env;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 7)));
      const draft = captureSelectionCard(view, options.noteId)!;
      expect(draft.identity).toBe('optional');
      const api = { getCrepe: () => env.crepe } as CrepeEditorApi;
      expect(await insertSelectionCard(api, draft, 'Question >> answer', new Set(), false)).toBe(true);
      expect(env.crepe.getMarkdown()).not.toContain('ds:block-id');
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 7)));
      expect(captureSelectionCard(view, options.noteId)!.identity).toBe('legacy');
    } finally { await env.destroy(); }
  });

  it('does not attach commented, escaped or inline code example links', () => {
    const [card] = compileInlineCardsFromMarkdown('A >> B `[ref](' + pdf + ')` \\[ref](' + media + ')', options);
    expect(card.referencedAnchors).toBeUndefined();
    expect(formatSelectionCard('a >> b', 'wrong split')).toBeNull();
  });
});
