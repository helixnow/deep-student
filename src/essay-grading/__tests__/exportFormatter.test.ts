import { beforeAll, describe, expect, it } from 'vitest';
import i18next from 'i18next';
import zhEssayGrading from '@/locales/zh-CN/essay_grading.json';
import {
  formatGradingResultAsHtml,
  formatGradingResultAsPlainText,
  formatGradingResultForExport,
} from '../exportFormatter';

const SAMPLE_RAW = [
  '这是一段包含<err type="grammar" explanation="主谓不一致">错误的句子</err>，',
  '这里有<note text="过渡自然，可进一步举例">批注内容</note>，',
  '以及<good>非常出彩的表达</good>，',
  '还有<del reason="冗余">多余词</del>和<ins>补充句</ins>与<replace old="旧词" new="新词" reason="更准确"/>。',
].join('');

const EMOJI_RE = /[\p{Extended_Pictographic}\u{2705}\u{274C}\u{2728}]/u;

describe('essay-grading exportFormatter', () => {
  beforeAll(async () => {
    if (!i18next.isInitialized) {
      await i18next.init({
        lng: 'zh-CN',
        resources: { 'zh-CN': { essay_grading: zhEssayGrading } },
      });
    } else if (!i18next.hasResourceBundle('zh-CN', 'essay_grading')) {
      i18next.addResourceBundle('zh-CN', 'essay_grading', zhEssayGrading, true, true);
    }
  });

  it('exports Markdown, plain text, and HTML with zero Emoji characters', () => {
    const md = formatGradingResultForExport(SAMPLE_RAW, '原文');
    const plain = formatGradingResultAsPlainText(SAMPLE_RAW, '原文');
    const html = formatGradingResultAsHtml(SAMPLE_RAW, '原文');

    expect(md).not.toMatch(EMOJI_RE);
    expect(plain).not.toMatch(EMOJI_RE);
    expect(html).not.toMatch(EMOJI_RE);

    expect(md).toContain('错误的句子 (语法错误: 主谓不一致)');
    expect(md).toContain('批注内容 ([批注] 过渡自然，可进一步举例)');
    expect(md).toContain('**非常出彩的表达** ([亮点])');
  });
});
