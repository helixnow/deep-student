import { describe, expect, it } from 'vitest';
import {
  IME_PLACEHOLDER_ZWS,
  escapeCurrencyDollarsForMath,
  normalizeSingleLineDisplayMath,
  sanitizeAssetUrlsForCrepe,
  stripImePlaceholder,
} from '../crepeMarkdownSanitizer';

describe('crepeMarkdownSanitizer', () => {
  describe('stripImePlaceholder', () => {
    it('strips all U+200B zero-width placeholders without mutating normal text', () => {
      const input = `Hello${IME_PLACEHOLDER_ZWS} world\n\n${IME_PLACEHOLDER_ZWS}中文段落${IME_PLACEHOLDER_ZWS}`;
      expect(stripImePlaceholder(input)).toBe('Hello world\n\n中文段落');
    });

    it('returns empty and clean strings unchanged', () => {
      expect(stripImePlaceholder('')).toBe('');
      expect(stripImePlaceholder('# Heading\n\nParagraph')).toBe('# Heading\n\nParagraph');
    });
  });

  describe('sanitizeAssetUrlsForCrepe', () => {
    it('keeps plain markdown and relative notes_assets paths untouched', () => {
      const md = '![photo](notes_assets/2026/sample.png)\n\n[link](https://example.com)';
      expect(sanitizeAssetUrlsForCrepe(md)).toBe(md);
    });

    it('normalizes double-encoded %2F / %5C separators in asset:// URLs', () => {
      const md = '![pic](asset://localhost/Users%2Falice%5Cdocs%2fimage.png)';
      expect(sanitizeAssetUrlsForCrepe(md)).toBe(
        '![pic](asset://localhost/Users/alice/docs/image.png)',
      );
    });

    it('collapses duplicate slashes after asset://localhost/', () => {
      const md = '![pic](asset://localhost///Users/alice/image.png)';
      expect(sanitizeAssetUrlsForCrepe(md)).toBe(
        '![pic](asset://localhost/Users/alice/image.png)',
      );
    });

    it('rewrites legacy absolute asset://localhost/.../notes_assets/... URLs back to relative paths', () => {
      const md =
        '![a](asset://localhost//Users%2Falice%2Fapp%2Fnotes_assets%2Fimg-1.png)\n'
        + '![b](asset://localhost/C:%5Cdata%5Cnotes_assets%5Csub/img-2.webp)';
      expect(sanitizeAssetUrlsForCrepe(md)).toBe(
        '![a](notes_assets/img-1.png)\n'
        + '![b](notes_assets/sub/img-2.webp)',
      );
    });

    it('preserves non-notes_assets asset:// URLs after normalization', () => {
      const md = '![x](asset://localhost//tmp%2Fcache%2Fdiagram.svg) and text';
      expect(sanitizeAssetUrlsForCrepe(md)).toBe(
        '![x](asset://localhost/tmp/cache/diagram.svg) and text',
      );
    });

    it('rewrites asset:// and tauri:// notes_assets URLs even when an image title caption follows', () => {
      const md =
        '![系统架构图](asset://localhost//Users%2Falice%2Fnotes_assets%2Farch.png "核心拓扑")\n'
        + '![流程图](tauri://localhost/Users/alice/notes_assets/flow.webp "步骤一")';
      expect(sanitizeAssetUrlsForCrepe(md)).toBe(
        '![系统架构图](notes_assets/arch.png "核心拓扑")\n'
        + '![流程图](notes_assets/flow.webp "步骤一")',
      );
    });

    it('handles empty input gracefully', () => {
      expect(sanitizeAssetUrlsForCrepe('')).toBe('');
    });
  });

  describe('normalizeSingleLineDisplayMath', () => {
    it('expands standalone single-line $$...$$ into multi-line display math blocks', () => {
      const md = 'Intro\n\n$$\\int_a^b f(x)\\,dx = F(b) - F(a)$$\n\nOutro';
      expect(normalizeSingleLineDisplayMath(md)).toBe(
        'Intro\n\n$$\n\\int_a^b f(x)\\,dx = F(b) - F(a)\n$$\n\nOutro',
      );
    });

    it('preserves blockquote prefixes around standalone single-line $$...$$', () => {
      const md = '> [!important]\n> $$E = mc^2$$';
      expect(normalizeSingleLineDisplayMath(md)).toBe('> [!important]\n> $$\n> E = mc^2\n> $$');
    });

    it('leaves inline math, mixed prose lines, multiple $$ spans, and fenced code blocks untouched', () => {
      const md = [
        'Inline $a + b$ and mixed $$x^2$$ text',
        '$$a$$ + $$b$$',
        '```tex',
        '$$\\alpha + \\beta$$',
        '```',
        '$$',
        '\\sum_{i=1}^n i',
        '$$',
      ].join('\n');
      expect(normalizeSingleLineDisplayMath(md)).toBe(md);
    });
  });

  describe('escapeCurrencyDollarsForMath', () => {
    it('escapes multiple currency ranges and standalone currency amounts without touching code spans', () => {
      expect(escapeCurrencyDollarsForMath('区间 $5–$10 与 $10-$20 测试')).toBe(
        '区间 \\$5–\\$10 与 \\$10-\\$20 测试',
      );
      expect(escapeCurrencyDollarsForMath('区间 $5–$10与$10-$20')).toBe(
        '区间 \\$5–\\$10与\\$10-\\$20',
      );
      expect(escapeCurrencyDollarsForMath('Price $9.99~$19.99 and $29.99~$39.99')).toBe(
        'Price \\$9.99~\\$19.99 and \\$29.99~\\$39.99',
      );
      expect(escapeCurrencyDollarsForMath('花费 $5 与 $10，或 `$5–$10`')).toBe(
        '花费 \\$5 与 \\$10，或 `$5–$10`',
      );
      expect(escapeCurrencyDollarsForMath('价格 $5、$10、$20')).toBe(
        '价格 \\$5、\\$10、\\$20',
      );
    });

    it('preserves genuine inline math, mixed currency + math paragraphs, display math, and fenced code', () => {
      const mixed = '区间 $5–$10，公式 $x-y$ 与 $\\lambda_1$、$a=5$ 与 $b=10$、$5$ 以及 $$a+b$$';
      expect(escapeCurrencyDollarsForMath(mixed)).toBe(
        '区间 \\$5–\\$10，公式 $x-y$ 与 $\\lambda_1$、$a=5$ 与 $b=10$、$5$ 以及 $$a+b$$',
      );

      expect(escapeCurrencyDollarsForMath('花费 $5购买$x$个苹果')).toBe('花费 \\$5购买$x$个苹果');
      expect(escapeCurrencyDollarsForMath('($5,$10)($x$)')).toBe('(\\$5,\\$10)($x$)');
      expect(escapeCurrencyDollarsForMath('|$5|$x$|')).toBe('|\\$5|$x$|');

      const block = ['```tex', '$5-$10', '```', '$$', 'x = 5', '$$'].join('\n');
      expect(escapeCurrencyDollarsForMath(block)).toBe(block);
    });

    it('is idempotent when applied repeatedly', () => {
      const once = escapeCurrencyDollarsForMath('区间 $5–$10 与 $10-$20 测试，且 $a=5$');
      expect(escapeCurrencyDollarsForMath(once)).toBe(once);
    });

    it('preserves CommonMark 4-space indented code blocks and multiline inline math spans', () => {
      const indentedCode = '    echo $HOME\n    echo $USER';
      expect(escapeCurrencyDollarsForMath(indentedCode)).toBe(indentedCode);

      const afterHeading = '# Shell\n    echo $HOME';
      expect(escapeCurrencyDollarsForMath(afterHeading)).toBe(afterHeading);

      const multilineMath = 'Compute $x +\ny$ in one paragraph.';
      expect(escapeCurrencyDollarsForMath(multilineMath)).toBe(multilineMath);

      const listMultilineMath = '- Compute $x +\n  y$ here';
      expect(escapeCurrencyDollarsForMath(listMultilineMath)).toBe(listMultilineMath);
    });

    it('preserves indented code blocks and multiline inline math inside blockquotes', () => {
      const quotedIndentedCode = '>     echo $HOME\n>     echo $USER';
      expect(escapeCurrencyDollarsForMath(quotedIndentedCode)).toBe(quotedIndentedCode);

      const nestedQuotedIndentedCode = '> >     echo $HOME';
      expect(escapeCurrencyDollarsForMath(nestedQuotedIndentedCode)).toBe(nestedQuotedIndentedCode);

      const quotedCodeThenTopCode = '>     echo $HOME\n    echo $USER';
      expect(escapeCurrencyDollarsForMath(quotedCodeThenTopCode)).toBe(quotedCodeThenTopCode);

      const quotedMultilineMath = '> Compute $x +\n> y$ in quote.';
      expect(escapeCurrencyDollarsForMath(quotedMultilineMath)).toBe(quotedMultilineMath);

      const quotedMixedCurrencyAndMath = '> Cost $5 and $10\n> formula $x +\n> y$';
      expect(escapeCurrencyDollarsForMath(quotedMixedCurrencyAndMath)).toBe(
        '> Cost \\$5 and \\$10\n> formula $x +\n> y$',
      );

      const lazyQuotedMultilineMath = '> Compute $x +\ny$ in quote.';
      expect(escapeCurrencyDollarsForMath(lazyQuotedMultilineMath)).toBe(lazyQuotedMultilineMath);

      const lazyThenResumedQuoteMath = '> Compute $x\ny\n> z$ here';
      expect(escapeCurrencyDollarsForMath(lazyThenResumedQuoteMath)).toBe(lazyThenResumedQuoteMath);

      const listNestedQuoteFence = '- first\n    > ~~~\n    > echo $HOME\n    > ~~~';
      expect(escapeCurrencyDollarsForMath(listNestedQuoteFence)).toBe(listNestedQuoteFence);

      const listNestedQuoteIndented = '- item\n  >     echo $HOME\n  >     echo $V';
      expect(escapeCurrencyDollarsForMath(listNestedQuoteIndented)).toBe(listNestedQuoteIndented);

      const linkWithCurrencyInTextAndUrl = '[Cost $5-$10](https://example.com/$5-$10)';
      expect(escapeCurrencyDollarsForMath(linkWithCurrencyInTextAndUrl)).toBe(
        '[Cost \\$5-\\$10](https://example.com/$5-$10)',
      );

      const refImageAltWithCurrency = [
        '![Cost $5][image], see [chapter](/chapter), then $10.',
        '',
        '[image]: /figure',
      ].join('\n');
      expect(escapeCurrencyDollarsForMath(refImageAltWithCurrency)).toBe(
        [
          '![Cost \\$5][image], see [chapter](/chapter), then \\$10.',
          '',
          '[image]: /figure',
        ].join('\n'),
      );

      const refLinkAndImage = [
        'See [lesson][price$5], [Cost $5-$10][price$5], [price$5], and ![diagram][fig$1].',
        '',
        '[price$5]: /lesson',
        '[fig$1]: /diagram.png',
      ].join('\n');
      expect(escapeCurrencyDollarsForMath(refLinkAndImage)).toBe(
        [
          'See [lesson][price\\$5], [Cost \\$5-\\$10][price\\$5], [price\\$5], and ![diagram][fig\\$1].',
          '',
          '[price\\$5]: /lesson',
          '[fig\\$1]: /diagram.png',
        ].join('\n'),
      );
      expect(escapeCurrencyDollarsForMath(escapeCurrencyDollarsForMath(refLinkAndImage))).toBe(
        escapeCurrencyDollarsForMath(refLinkAndImage),
      );

      const dualDollarRefs = '[fig$1] / ![alt][fig$1]\n\n[fig$1]: /figure';
      expect(escapeCurrencyDollarsForMath(dualDollarRefs)).toBe(
        '[fig\\$1] / ![alt][fig\\$1]\n\n[fig\\$1]: /figure',
      );

      expect(normalizeSingleLineDisplayMath('    $$E = mc^2$$')).toBe('    $$E = mc^2$$');
      expect(normalizeSingleLineDisplayMath('- first\n    > ~~~\n    > $$E = mc^2$$\n    > ~~~')).toBe(
        '- first\n    > ~~~\n    > $$E = mc^2$$\n    > ~~~',
      );
    });

    it('handles very long paragraphs without overflowing the call stack', () => {
      const longParagraph = `${'a\n'.repeat(140_000)}cost $5`;
      const sanitized = escapeCurrencyDollarsForMath(longParagraph);
      expect(sanitized.endsWith('cost \\$5')).toBe(true);
    });
  });
});
