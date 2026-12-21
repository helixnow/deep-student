import { describe, expect, it } from 'vitest';
import {
  hasValidCloze,
  focusClozeForIndex,
  parseClozeDeletions,
  renderClozeText,
} from '@/features/flashcards/cloze';

describe('flashcard Cloze rendering', () => {
  it('masks and reveals every valid deletion across indices', () => {
    const text = 'Use {{c1::alpha}} with {{c2::beta}} and {{c1::gamma}}.';
    expect(renderClozeText(text, false)).toBe('Use [...] with [...] and [...].');
    expect(renderClozeText(text, true)).toBe('Use alpha with beta and gamma.');
    expect(parseClozeDeletions(text)).toEqual([
      { index: 1, answer: 'alpha', hint: null },
      { index: 2, answer: 'beta', hint: null },
      { index: 1, answer: 'gamma', hint: null },
    ]);
  });

  it('uses the optional hint on the front and the answer on the back', () => {
    const text = 'The capital is {{c1::Paris::city}}.';
    expect(renderClozeText(text, false)).toBe('The capital is [city].');
    expect(renderClozeText(text, true)).toBe('The capital is Paris.');
  });

  it('leaves malformed or empty deletions untouched', () => {
    const text = '{{c0::zero}} {{c1::}} {{cX::bad}} {{c2::open';
    expect(renderClozeText(text, false)).toBe(text);
    expect(parseClozeDeletions(text)).toEqual([]);
    expect(hasValidCloze(text)).toBe(false);
  });
});

it('keeps an inner deletion independent from the outer hint and reveals plain answers', () => {
  const text = '根 {{c1::甲 {{c2::乙::内}}}} / {{c3::丙}}';
  expect(renderClozeText(text, false, 1)).toBe('根 [...] / 丙');
  expect(renderClozeText(text, false, 2)).toBe('根 甲 [内] / 丙');
  expect(renderClozeText(text, true)).toBe('根 甲 乙 / 丙');
  expect(focusClozeForIndex(text, 2)).toBe('根 甲 {{c2::乙::内}} / 丙');
  expect(renderClozeText(text, false, 8)).toBe('根 [...] / [...]');
});

it('reads historical C01 and repeated zero-padded markers like the save command', () => {
  const source = '{{C01::A::first}} {{c02::B}} {{c1::A again}}';
  expect(renderClozeText(source, false, 1)).toBe('[first] B [...]');
  expect(renderClozeText(source, true, 1)).toBe('A B A again');
  expect(parseClozeDeletions(source).map(({ index }) => index)).toEqual([1, 2, 1]);
});

it('keeps TeX braces inside the deletion, including a nested group next to the closing marker', () => {
  const source = String.raw`甲 {{c3::\(\sqrt{\frac{1}{2}}\)::根式}}，乙 {{c7::x^{2}}}。`;
  expect(renderClozeText(source, false, 3)).toBe('甲 [根式]，乙 x^{2}。');
  expect(renderClozeText(source, true)).toBe(String.raw`甲 \(\sqrt{\frac{1}{2}}\)，乙 x^{2}。`);
  expect(parseClozeDeletions(source)[1].answer).toBe('x^{2}');
});
