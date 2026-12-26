import { describe, expect, it } from 'vitest';
import { insertClozeDeletion, nextClozeIndex } from '../cloze';
import { getReviewCardSpeechText, hasReviewCardAudio } from '../review/cardSpeechText';
import type { ReviewCard } from '../store/fsrsReviewStore';

describe('cloze insertion helpers', () => {
  it('computes next sequential cloze index', () => {
    expect(nextClozeIndex('Plain text')).toBe(1);
    expect(nextClozeIndex('The {{c1::mitochondria}} is the powerhouse.')).toBe(2);
    expect(nextClozeIndex('{{c1::A}} and {{c3::B}}')).toBe(4);
  });

  it('wraps selected text or inserts placeholder with selection range', () => {
    const wrapped = insertClozeDeletion('Earth orbits the Sun', 6, 12);
    expect(wrapped.nextValue).toBe('Earth {{c1::orbits}} the Sun');
    expect(wrapped.nextSelectionStart).toBe(20);
    expect(wrapped.nextSelectionEnd).toBe(20);

    const inserted = insertClozeDeletion('Earth {{c1::orbits}} ', 21, 21, '词');
    expect(inserted.nextValue).toBe('Earth {{c1::orbits}} {{c2::词}}');
    expect(inserted.nextValue.slice(inserted.nextSelectionStart, inserted.nextSelectionEnd)).toBe('词');
  });
});

describe('cardSpeechText helpers', () => {
  it('extracts speakable text for Basic and Cloze cards while stripping sound tags', () => {
    const basic: ReviewCard = {
      id: 's1',
      front: '<b>Photosynthesis</b> [sound:photo.mp3]',
      back: 'Light &rarr; chemical energy',
    };
    expect(getReviewCardSpeechText(basic, false)).toBe('Photosynthesis');
    expect(getReviewCardSpeechText(basic, true)).toBe('Light &rarr; chemical energy');
    expect(hasReviewCardAudio(basic)).toBe(true);

    const cloze: ReviewCard = {
      id: 's2',
      front: '',
      back: 'Biology extra',
      text: 'The {{c1::mitochondria}} produces ATP.',
    };
    expect(getReviewCardSpeechText(cloze, false)).toContain('[...]');
    expect(getReviewCardSpeechText(cloze, true)).toContain('mitochondria');
    expect(getReviewCardSpeechText(cloze, true)).toContain('Biology extra');
    expect(hasReviewCardAudio(cloze)).toBe(false);
  });

  it('detects audio attachments in card.images', () => {
    const card: ReviewCard = {
      id: 's3',
      front: 'Bonjour',
      back: 'Hello',
      images: ['/tmp/anki_media/bonjour.mp3'],
    };
    expect(hasReviewCardAudio(card)).toBe(true);
  });

  it('decodes hex/decimal/apos HTML entities before speaking card text', () => {
    const card: ReviewCard = {
      id: 's4',
      front: 'earn one&#x27;s living',
      back: 'don&apos;t give up &#8212; keep going',
    };
    expect(getReviewCardSpeechText(card, false)).toBe("earn one's living");
    expect(getReviewCardSpeechText(card, true)).toBe("don't give up — keep going");
  });
});

describe('speech for imported and edited questions', () => {
  it('cleans the plain text fallback without overriding named sides or reading media cues', () => {
    const card = {
      id: 'text-only', front: '', back: '',
      text: 'Earth &amp; Moon [sound:moon.mp3] [media@lecture:01:30]',
    };
    expect(getReviewCardSpeechText(card, false)).toBe('Earth & Moon');
    expect(getReviewCardSpeechText(card, true)).toBe('Earth & Moon');
    const named = { ...card, extraFields: { Question: 'Prompt', Answer: 'Explanation' } };
    expect(getReviewCardSpeechText(named, false)).toBe('Prompt');
    expect(getReviewCardSpeechText(named, true)).toBe('Explanation');
    expect(getReviewCardSpeechText({ ...card, text: '[sound:moon.mp3]' }, false)).toBe('');
  });

  it('does not expose an answer stored in text behind an audio prompt or a custom template', () => {
    const card = { id: 'hidden', front: '', back: 'Answer', text: 'Answer' };
    expect(getReviewCardSpeechText({ ...card, front: '[sound:question.mp3]' }, false)).toBe('');
    expect(getReviewCardSpeechText({ ...card, templateId: 'custom' }, false)).toBe('');
  });

  const front = '{{C01::氧::气体}} / {{c3::碳::固体}} / {{c01::O::符号}}';
  it('reads the context of a sparse sibling while masking the active answer on a front-only legacy row', () => {
    const row = { id: 'legacy', front, back: '元素', extraFields: { AnkiCardOrd: '2' } };
    expect(getReviewCardSpeechText(row, false)).toBe('氧 / [固体] / O');
    expect(getReviewCardSpeechText(row, true)).toBe('氧 / 碳 / O。元素');
  });

  it('keeps note-level deletions masked even when the imported row has the first ordinal', () => {
    expect(getReviewCardSpeechText({
      id: 'note', text: front, front, back: '', extraFields: { AnkiCardOrd: '0', AnkiCardScope: 'note' },
    }, false)).toBe('[气体] / [固体] / [符号]');
  });

  it('does not speak hidden HTML or discard comparisons in plain text', () => {
    const card = {
      id: 'hint',
      front: '<b>比较</b> <details><summary>提示</summary>隐藏答案</details><span hidden>隐藏内容</span>',
      back: '取 x < 2 且 y > 0',
    };
    expect(getReviewCardSpeechText(card, false)).toBe('比较 提示');
    expect(getReviewCardSpeechText(card, true)).toBe(card.back);
  });
});
