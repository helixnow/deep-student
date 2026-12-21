import { runInNewContext } from 'node:vm';
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AnkiCard, AnkiCardTemplate } from '@/types';
import { Card3DPreview } from '@/components/Card3DPreview';
import { CARD_FACE_HELPER_SCRIPT } from '../utils/cardMedia';

const template: AnkiCardTemplate = {
  id: 'cloze', name: 'Cloze', note_type: 'Cloze', fields: ['Text', 'Extra'],
  front_template: '{{cloze:Text}}',
  back_template: '{{cloze:Text}}<hr>{{Extra}}',
  description: '', preview_front: '', preview_back: '', css_style: '', generation_prompt: '',
};

const Text = 'O 代表{{c1::氧}}，C 代表{{c3::碳}}。';
const cards: AnkiCard[] = ['O 代表{{c1::氧}}，C 代表碳。', 'O 代表氧，C 代表{{c3::碳}}。']
  .map((front, index) => ({
    id: String(index), template_id: template.id, front, text: front, back: '元素符号',
    extra_fields: { Text, AnkiCardOrd: index === 0 ? '0' : '2', Extra: '元素符号' },
    tags: [], images: [],
  }));

function readFace(row: Element) {
  const html = row.querySelector('iframe')!.srcdoc;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('style, script').forEach((node) => node.remove());
  return document.importNode(doc.body, true);
}

describe('Card3DPreview sibling clozes', () => {
  it.each([true, false])('masks and reveals only the current ordinal (template loaded: %s)', (loaded) => {
    const { container } = render(<Card3DPreview cards={cards} template={loaded ? template : undefined} />);
    const rows = container.querySelectorAll('.card-3d-flat-item');
    expect(rows).toHaveLength(2);
    rows.forEach((row, index) => {
      const question = readFace(row);
      expect(question).toHaveTextContent(index ? 'O 代表氧，C 代表[...]。' : 'O 代表[...]，C 代表碳。');
      expect(question.querySelectorAll('.cloze')).toHaveLength(1);
      fireEvent.keyDown(row, { key: 'Enter' });
      const answer = readFace(row);
      expect(answer.querySelectorAll('.cloze-revealed')).toHaveLength(1);
      expect(answer.querySelector('.cloze-revealed')).toHaveTextContent(index ? '碳' : '氧');
      expect(answer).toHaveTextContent('元素符号');
    });
  });

  it('keeps combined questions intact when the note has no ordinal', () => {
    const note = { ...cards[0], text: Text, front: Text, extra_fields: { Text } };
    const { container } = render(<Card3DPreview cards={[note]} template={template} />);
    expect(readFace(container)).toHaveTextContent('O 代表[...]，C 代表[...]。');
  });
});

describe('Card3DPreview navigation', () => {
  it('never uses a different card’s loaded template when this card names a missing one', () => {
    const loaded = {
      ...template, id: 'other-model', note_type: 'Basic', fields: ['Front', 'Back'],
      front_template: '<div>Other model: {{Back}}</div>', back_template: '<div>{{Front}}</div>',
      version: '1', created_at: '', updated_at: '', field_extraction_rules: {},
      is_active: true, is_built_in: false,
    };
    const first = { ...cards[0], template_id: loaded.id, front: 'A', back: 'B' };
    const second = { ...cards[1], template_id: 'removed-model', front: 'Question', back: 'Secret answer' };
    const view = render(<Card3DPreview
      cards={[first, second]}
      templateMap={new Map([[loaded.id, loaded]])}
      template={loaded}
    />);
    const [one, two] = view.getAllByRole('button');
    expect(readFace(one)).toHaveTextContent('Other model: B');
    expect(readFace(two)).toHaveTextContent('Question');
    expect(readFace(two)).not.toHaveTextContent('Secret answer');
    fireEvent.click(two);
    expect(readFace(two)).toHaveTextContent('Secret answer');
  });

  it('keeps a sandbox selection available to copy and still flips on the next ordinary click', () => {
    const view = render(<Card3DPreview cards={[cards[0]]} template={template} />);
    const row = view.getByRole('button');
    const frame = row.querySelector('iframe')!;
    const doc = frame.contentDocument!;
    // jsdom does not load srcdoc. Execute only the app's own click bridge.
    const helper = CARD_FACE_HELPER_SCRIPT.slice('<script>'.length, -'</script>'.length);
    expect(frame.srcdoc).toContain(helper);
    doc.body.innerHTML = readFace(row).innerHTML;
    runInNewContext(helper, {
      window: frame.contentWindow, document: doc,
      parent: { postMessage: (data: unknown) => {
        fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, data }));
      } },
    });
    const selection = doc.getSelection()!;
    selection.selectAllChildren(doc.body);
    expect(selection.toString()).toContain('O 代表');
    fireEvent.click(doc.body);
    expect(row).toHaveAttribute('aria-pressed', 'false');
    expect(row.querySelector('iframe')).toBe(frame);
    selection.removeAllRanges();
    fireEvent.click(doc.body);
    expect(row).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps a flip with the original card on reordering and starts a replacement on its front', () => {
    const view = render(<Card3DPreview cards={cards} template={template} />);
    const row = (index: number) => view.container.querySelectorAll('.card-3d-flat-item')[index];
    fireEvent.click(row(0));
    expect(readFace(row(0)).querySelector('.cloze-revealed')).toHaveTextContent('氧');
    view.rerender(<Card3DPreview cards={[cards[1], cards[0]]} template={template} />);
    expect(readFace(row(0))).not.toHaveTextContent('碳');
    expect(readFace(row(1)).querySelector('.cloze-revealed')).toHaveTextContent('氧');
    view.rerender(<Card3DPreview cards={[cards[1], { ...cards[0], id: 'fresh' }]} template={template} />);
    expect(readFace(row(1))).not.toHaveTextContent('氧');
  });

  it('does not reuse an anonymous card flip when the question changes', () => {
    const anon = cards.map(({ id: _id, ...card }) => card);
    const view = render(<Card3DPreview cards={[anon[0]]} template={template} />);
    fireEvent.click(view.getByRole('button'));
    view.rerender(<Card3DPreview cards={[anon[1]]} template={template} />);
    expect(readFace(view.container)).not.toHaveTextContent('碳');
  });

  it('ignores IME, held and modified keys and exposes the current flip to assistive technology', () => {
    const view = render(<Card3DPreview cards={[cards[0]]} template={template} />);
    const row = view.getByRole('button');
    row.focus();
    for (const key of [{ keyCode: 229 }, { isComposing: true }, { repeat: true }, { ctrlKey: true }]) {
      fireEvent.keyDown(row, { key: 'Enter', ...key });
      expect(readFace(row)).not.toHaveTextContent('氧');
    }
    expect(row).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(row, { key: ' ' });
    expect(row).toHaveAttribute('aria-pressed', 'true');
    expect(row).toHaveFocus();
    expect(readFace(row)).toHaveTextContent('氧');
  });

  it('treats user text that looks like an Anki placeholder as literal field data', () => {
    const literal = { ...cards[0], extra_fields: { ...cards[0].extra_fields, Extra: 'Use {{FrontSide}} &amp; $&' } };
    const view = render(<Card3DPreview cards={[literal]} template={template} />);
    fireEvent.click(view.getByRole('button'));
    expect(readFace(view.container)).toHaveTextContent('Use {{FrontSide}} & $&');
  });

  it('starts a fresh preview after removing and re-adding a card or switching chat blocks', () => {
    const preview = (blockId: string, items: AnkiCard[]) => (
      <Card3DPreview cards={items} template={template} debugContext={{ blockId }} />
    );
    const view = render(preview('a', [cards[0]]));
    fireEvent.click(view.getByRole('button'));
    view.rerender(preview('a', []));
    view.rerender(preview('a', [cards[0]]));
    expect(readFace(view.container)).not.toHaveTextContent('氧');
    fireEvent.click(view.getByRole('button'));
    view.rerender(preview('b', [cards[0]]));
    expect(readFace(view.container)).not.toHaveTextContent('氧');
  });

  it('restores focus to the row when a sandbox click replaces the focused frame', () => {
    const view = render(<Card3DPreview cards={[cards[0]]} template={template} />);
    const row = view.getByRole('button');
    const frame = row.querySelector('iframe')!;
    frame.focus();
    fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, data: { type: 'sdp-click' } }));
    expect(row).toHaveFocus();
    expect(readFace(row)).toHaveTextContent('氧');
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(readFace(row)).not.toHaveTextContent('氧');
  });

  it('routes one activation to the supplied action without advertising an unrelated flip', () => {
    const open = vi.fn();
    const view = render(<Card3DPreview cards={cards} template={template} onCardClick={open} />);
    const row = view.getAllByRole('button')[1];
    fireEvent.keyDown(row, { key: 'Enter' });
    fireEvent.keyDown(row, { key: 'Enter', repeat: true });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(cards[1], 1);
    expect(row).not.toHaveAttribute('aria-pressed');
    expect(readFace(row)).not.toHaveTextContent('碳');
  });
});
