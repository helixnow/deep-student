import { describe, expect, it } from 'vitest';
import { parseSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { buildBrowserWebpageAnchor, buildTextFragmentHighlightUrl, sourcePage } from '../browserSource';

describe('browser excerpt destinations', () => {
  const pageUrl = 'https://example.edu/lesson?part=2#sec';
  const selectionText = '记录前先核对系统边界';
  const context = { prefix: '乙组先称杯重。', suffix: '。计入杯壁。', selectionText };
  const highlightUrl = buildTextFragmentHighlightUrl(pageUrl, selectionText, context);

  it('retains the native context, query and hash and round trips through ds-anchor', () => {
    const result = buildBrowserWebpageAnchor({ pageUrl, highlightUrl, selectionText, quoteText: selectionText });
    expect(decodeURIComponent(result.highlightUrl)).toBe(pageUrl + ':~:text=乙组先称杯重。-,记录前先核对系统边界,-。计入杯壁。');
    expect(parseSemanticAnchor(result.anchorUri)).toMatchObject({ locator: highlightUrl });
  });
  it.each(['https://other.edu/', 'https://example.edu/unrelated#sec', 'https://example.edu/lesson?part=1#sec', 'https://example.edu/lesson?part=2#wrong'])('does not accept a different source %s', other => {
    expect(buildTextFragmentHighlightUrl(pageUrl, selectionText, {
      selectionText, highlightUrl: highlightUrl.replace(pageUrl, other),
    })).toBe(pageUrl);
  });
  it.each(['javascript:alert(1)', 'data:text/html,abc', 'https://name:secret@example.org', 'file:///no', 'https://'])('rejects unsafe %s', url => {
    expect(sourcePage(url)).toBe('');
    expect(buildBrowserWebpageAnchor({ pageUrl:url, quoteText: 'term' }).anchorUri).toBe('');
  });
  it.each(['%zz','wrong','x&text=wrong','a,b,c,d'])('ignores malformed or unrelated fragments %s', spec => {
    expect(buildTextFragmentHighlightUrl(pageUrl, selectionText, { selectionText, highlightUrl: pageUrl + ':~:text=' + spec })).toBe(pageUrl);
  });
  it('preserves literal formula, short term, and avoids inventing rendered math matches', () => {
    expect(buildTextFragmentHighlightUrl(pageUrl, '熵增')).toContain(':~:text=');
    const formula = '$Q = mc(T_2-T_1)$';
    const link = buildTextFragmentHighlightUrl(pageUrl, formula, { selectionText: formula });
    expect(link).not.toContain('(');
    expect(decodeURIComponent(link)).toBe(pageUrl + ':~:text=' + formula);
    expect(buildTextFragmentHighlightUrl(pageUrl, '$Q=mcΔT$', { selectionText: '𝑄 = 𝑚 𝑐 𝛥 𝑇' })).toBe(pageUrl);
  });
  it('keeps the full page URL when text or locator is too long and never slices a URL', () => {
    const result = buildBrowserWebpageAnchor({ pageUrl, quoteText: '热'.repeat(54) });
    expect(result.highlightUrl).toBe(pageUrl);
    expect(parseSemanticAnchor(result.anchorUri)).toMatchObject({ locator: pageUrl });
    const longPage = 'https://example.edu/' + 'z'.repeat(530);
    expect(buildBrowserWebpageAnchor({ pageUrl: longPage, quoteText: 'hello' })).toEqual({
      anchor: null, anchorUri: '', highlightUrl: longPage,
    });
  });
});
