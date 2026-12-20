import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { AnkiCard, AnkiCardTemplate } from '@/types';
import { Card3DPreview } from '@/components/Card3DPreview';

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
