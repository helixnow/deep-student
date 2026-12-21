import { describe, expect, it } from 'vitest';
import { buildSegments, charLength, detectSourceLang, trim, trimEnd } from '../src/policy.ts';

describe('dstu-tutor/translation/pipeline.rs', () => {
  it('detect_japanese_with_kanji_mix', () => { expect(detectSourceLang('東京の天気はとても良いです')).toBe('ja'); });
  it('detect_chinese', () => { expect(detectSourceLang('今天天气很好，我们去公园散步吧。')).toBe('zh-CN'); });
  it('detect_korean', () => { expect(detectSourceLang('오늘 날씨가 정말 좋아요')).toBe('ko'); });
  it('detect_english', () => { expect(detectSourceLang('The quick brown fox jumps over the lazy dog')).toBe('en'); });
  it('accented_latin_not_reported_as_english', () => { expect(detectSourceLang("Être à côté de la plaque, c'est embêtant")).toBeUndefined(); });
  it('empty_text_returns_none', () => { expect(detectSourceLang('   ')).toBeUndefined(); });
  it('segments_roundtrip_preserves_text', () => {
    const text = '第一段内容。\n\n第二段内容，稍微长一点。\n\n\n第三段。';
    expect(buildSegments(text, 8).map(s => s.content + s.separator).join('')).toBe(text);
  });
  it('small_text_stays_single_segment', () => {
    const text = '短文本。\n\n第二段。';
    const segments = buildSegments(text, 1000);
    expect(segments).toHaveLength(1);
    expect(segments[0]!.content).toBe(text);
  });
  it('oversized_paragraph_falls_back_to_sentence_chunks', () => {
    const text = '这是一句话。'.repeat(50);
    const segments = buildSegments(text, 60);
    expect(segments.length).toBeGreaterThan(1);
    expect(segments.map(s => s.content + s.separator).join('')).toBe(text);
  });
  it('latin_sentence_chunks_keep_word_spacing', () => {
    const text = 'This is a sentence. '.repeat(30).trimEnd();
    const segments = buildSegments(text, 60);
    expect(segments.length).toBeGreaterThan(1);
    expect(segments.map(s => s.content + s.separator).join('')).toBe(text);
  });
  it('no_punctuation_text_hard_splits_on_char_boundary', () => {
    const text = '中'.repeat(500);
    const segments = buildSegments(text, 60);
    expect(segments.length).toBeGreaterThan(1);
    expect(segments.map(s => s.content).join('')).toBe(text);
  });
  it('keeps a decimal and a domain name intact near a document boundary', () => {
    for (const token of ['3.14159', 'example.org']) {
      const text = 'a'.repeat(1998) + ' ' + token + ' meters. ' + 'z'.repeat(2010);
      const segments = buildSegments(text, 2000);
      expect(segments.length).toBeGreaterThan(1);
      expect(segments.some(segment => segment.content.includes(token))).toBe(true);
      expect(segments.map(s => s.content + s.separator).join('')).toBe(text);
    }
  });
  it('prefers nearby word breaks and never cuts a grapheme across two prompts', () => {
    const words = 'portable '.repeat(700).trim();
    const parts = buildSegments(words, 2000);
    expect(parts.map(p => p.content + p.separator).join('')).toBe(words);
    expect(parts.every(p => p.content.trim().startsWith('portable') && p.content.trim().endsWith('portable'))).toBe(true);
    for (const token of ['👨‍👩‍👦', 'e\u0301']) {
      const text = 'A'.repeat(1999) + token + 'B'.repeat(2200);
      const segments = buildSegments(text, 2000);
      expect(segments.map(s => s.content + s.separator).join('')).toBe(text);
      expect(segments.some(s => s.content.includes(token))).toBe(true);
    }
  });
  it.each(['👨‍👩‍👦', 'e\u0301'])('keeps the code-point budget for repeated %s graphemes', token => {
    const text = token.repeat(8000 / charLength(token));
    const segments = buildSegments(text, 2000);
    expect(segments.map(s => charLength(s.content))).toEqual([2000, 2000, 2000, 2000]);
    expect(segments.map(s => s.content).join('')).toBe(text);
  });
  it('trims boundary whitespace but preserves BOM and long interior runs', () => {
    const body = '\ufeffA' + ' '.repeat(32000) + 'B\ufeff';
    expect(trim('\u0085\r\n' + body + '　\t')).toBe(body);
    expect(trimEnd('\n' + body + '\u0085')).toBe('\n' + body);
  });
});
