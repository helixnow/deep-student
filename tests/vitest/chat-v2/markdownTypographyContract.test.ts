import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('chat v2 markdown typography contract', () => {
  const chatCssSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/styles/chat.css'),
    'utf-8',
  );
  const markdownCssSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/styles/markdown.css'),
    'utf-8',
  );
  const beautifyCssSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/styles/chat-beautify.css'),
    'utf-8',
  );
  const blockedMarkdownRendererSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/components/renderers/BlockedMarkdownRenderer.tsx'),
    'utf-8',
  );
  const contentBlockSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/plugins/blocks/content.tsx'),
    'utf-8',
  );
  const messageItemSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/components/MessageItem.tsx'),
    'utf-8',
  );
  const streamingBlocksCssSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/components/renderers/streamingBlocks.css'),
    'utf-8',
  );

  it('defines shared session typography tokens with a 16px/400 body baseline', () => {
    expect(chatCssSource).toContain('--chat-body-font-size: var(--font-size-lg);');
    expect(chatCssSource).toContain('--chat-body-font-weight: var(--font-weight-normal);');
    expect(chatCssSource).toContain('--chat-user-font-size: var(--chat-body-font-size);');
    expect(chatCssSource).toContain('--chat-user-font-weight: var(--chat-body-font-weight);');
    expect(chatCssSource).toContain('--chat-user-line-height: 1.65;');
    expect(chatCssSource).toContain('--chat-status-line-height: var(--line-height-relaxed);');
    expect(chatCssSource).toContain('--chat-failure-line-height: var(--line-height-relaxed);');
    expect(chatCssSource).toContain('--chat-emphasis-font-size: var(--chat-body-font-size);');
    expect(chatCssSource).toContain('--chat-emphasis-font-weight: var(--font-weight-semibold);');
    expect(chatCssSource).toContain('--chat-heading-font-size: var(--chat-body-font-size);');
    expect(chatCssSource).toContain('--chat-heading-font-weight: var(--font-weight-semibold);');
    expect(chatCssSource).toContain('--chat-md-font-size: var(--chat-body-font-size);');
    expect(chatCssSource).toContain('--chat-md-line-height: var(--chat-body-line-height);');
    expect(chatCssSource).toContain('--chat-md-letter-spacing: var(--chat-body-letter-spacing);');
    expect(chatCssSource).toContain('--chat-md-paragraph-gap:');
    expect(chatCssSource).toContain('--chat-md-heading-top-gap:');
    expect(chatCssSource).toContain('--chat-md-heading-bottom-gap:');
    expect(chatCssSource).toContain('--chat-md-list-item-gap:');
    expect(chatCssSource).toContain('--chat-md-compact-gap:');
    expect(chatCssSource).toContain('--chat-md-table-gap:');
    expect(chatCssSource).toContain('--chat-content-max-width:');
    expect(chatCssSource).toContain('--chat-md-compact-font-size:');
    expect(chatCssSource).toContain('--chat-md-compact-line-height:');
  });

  it('uses the shared rhythm tokens in markdown base styles and assistant overrides', () => {
    expect(markdownCssSource).toContain('font-size: var(--chat-body-font-size);');
    expect(markdownCssSource).toContain('font-weight: var(--chat-body-font-weight);');
    expect(markdownCssSource).toContain('line-height: var(--chat-md-line-height);');
    expect(markdownCssSource).toContain('letter-spacing: var(--chat-body-letter-spacing);');
    expect(markdownCssSource).toContain('font-size: var(--chat-emphasis-font-size);');
    expect(markdownCssSource).toContain('font-weight: var(--chat-emphasis-font-weight);');
    expect(markdownCssSource).toContain('font-size: var(--chat-heading-h2-font-size);');
    expect(markdownCssSource).toContain('font-weight: var(--chat-heading-font-weight);');
    expect(markdownCssSource).toContain('margin: calc(var(--chat-md-heading-top-gap) * 0.5) 0 calc(var(--chat-md-heading-bottom-gap) * 0.5);');
    expect(markdownCssSource).toContain('margin: calc(var(--chat-md-paragraph-gap) * 0.5) 0;');
    expect(markdownCssSource).toContain('margin: calc(var(--chat-md-block-gap) * 0.5) 0;');
    expect(markdownCssSource).toContain('margin: calc(var(--chat-md-table-gap) * 0.5) 0;');
    expect(markdownCssSource).toContain('margin: calc(var(--chat-md-list-item-gap) * 0.5) 0;');

    expect(beautifyCssSource).toContain('font-size: var(--chat-body-font-size);');
    expect(beautifyCssSource).toContain('font-weight: var(--chat-body-font-weight);');
    expect(beautifyCssSource).toContain('line-height: var(--chat-body-line-height);');
    expect(beautifyCssSource).toContain('letter-spacing: var(--chat-body-letter-spacing);');
    expect(beautifyCssSource).toContain('.chat-v2 .user-message-bubble .chat-message-body');
    expect(beautifyCssSource).toContain('font-size: var(--chat-user-font-size);');
    expect(beautifyCssSource).toContain('font-weight: var(--chat-user-font-weight);');
    expect(beautifyCssSource).not.toContain('.user-message-bubble .prose');
  });

  it('routes Markdown and non-Markdown message states through semantic session classes', () => {
    expect(contentBlockSource).toContain('chat-message-body chat-message-body--markdown');
    expect(contentBlockSource).not.toContain('prose-p:text-md');
    expect(contentBlockSource).not.toContain('prose-li:text-md');
    expect(messageItemSource).toContain("isUser && 'chat-message-user'");
    expect(messageItemSource).toContain('className="chat-message-status mt-2"');
    expect(messageItemSource).toContain('className="chat-message-failure"');
    expect(messageItemSource).not.toContain('prose-p:text-md');
    expect(messageItemSource).not.toContain('text-md leading-relaxed');
  });

  it('keeps native macOS font smoothing available to Markdown content', () => {
    expect(markdownCssSource).not.toContain('-webkit-font-smoothing: antialiased;');
    expect(markdownCssSource).not.toContain('-moz-osx-font-smoothing: grayscale;');
  });

  it('keeps secondary reading surfaces comfortably readable instead of cramped', () => {
    expect(markdownCssSource).toContain('font-size: var(--chat-md-compact-font-size);');
    expect(markdownCssSource).toContain('line-height: var(--chat-md-compact-line-height);');
    expect(markdownCssSource).toContain('padding: var(--chat-md-compact-gap);');
    expect(markdownCssSource).toContain('.chat-v2 .thinking-content {');
  });

  it('keeps empty-line handling lightweight instead of relying on many forceful overrides', () => {
    const emptyParagraphMatches = markdownCssSource.match(/p:empty/g) ?? [];
    const emptyLineImportantMatches = markdownCssSource.match(/p:empty[\s\S]{0,120}!important/g) ?? [];

    expect(emptyParagraphMatches.length).toBeLessThanOrEqual(2);
    expect(emptyLineImportantMatches.length).toBe(0);
  });

  it('owns assistant reading measure in chat.css instead of duplicating width control in beautify overrides', () => {
    expect(chatCssSource).toContain('.chat-v2 .chat-container .message.assistant .message-content {');
    expect(chatCssSource).toContain('max-width: var(--chat-content-max-width);');
    expect(chatCssSource).toContain('width: 100%;');

    expect(beautifyCssSource).not.toContain('max-width: var(--chat-content-max-width);');
  });

  it('limits fit-content selection behavior to prose blocks instead of structural containers', () => {
    const fitContentRuleStart = chatCssSource.indexOf('.chat-v2 .message-selectable-area .markdown-content > p,');
    const fitContentRuleEnd = chatCssSource.indexOf('}', fitContentRuleStart);
    const fitContentRule = chatCssSource.slice(fitContentRuleStart, fitContentRuleEnd);

    expect(fitContentRuleStart).toBeGreaterThan(-1);
    expect(fitContentRule).toContain('.chat-v2 .message-selectable-area .markdown-content > p,');
    expect(fitContentRule).toContain('.chat-v2 .message-selectable-area .markdown-content > h6');
    expect(fitContentRule).not.toContain('.streaming-blocks > .stream-block');
    expect(fitContentRule).not.toContain('.markdown-content li');
    expect(fitContentRule).not.toContain('.markdown-content blockquote');
    expect(fitContentRule).not.toContain('.markdown-content dt');
    expect(fitContentRule).not.toContain('.markdown-content dd');
  });

  it('restores tight selection to nested prose inside structural containers', () => {
    expect(chatCssSource).toContain('.chat-v2 .message-selectable-area .markdown-content li > p,');
    expect(chatCssSource).toContain('.chat-v2 .message-selectable-area .markdown-content blockquote > p,');
    expect(chatCssSource).toContain('.chat-v2 .message-selectable-area .markdown-content dd > p');
    expect(chatCssSource).toContain('width: fit-content;');
  });

  it('uses pure external spacing rules around tables instead of table-internal padding', () => {
    expect(markdownCssSource).toContain('.chat-v2 .markdown-content > :is(h1, h2, h3, h4, h5, h6):has(+ .table-wrapper) {');
    expect(markdownCssSource).toContain('.chat-v2 .markdown-content > .table-wrapper + :is(p, ul, ol, blockquote, h1, h2, h3, h4, h5, h6) {');
    expect(markdownCssSource).not.toContain('padding-block:');
  });

  it('applies table breathing room on the blocked streaming shell, not only inside the table subtree', () => {
    expect(blockedMarkdownRendererSource).toContain('block-type-${block.type}');
    expect(markdownCssSource).toContain('.chat-v2 .blocked-markdown > .markdown-content.block-type-table {');
    expect(markdownCssSource).toContain('.chat-v2 .blocked-markdown > .markdown-content.block-type-table + .markdown-content {');
  });

  it('restores native markdown rhythm at the streamed block boundary', () => {
    expect(streamingBlocksCssSource).toContain('display: flow-root;');
    expect(streamingBlocksCssSource).toMatch(
      /\.chat-v2 \.streaming-blocks > \.stream-block\[data-block-type=["']paragraph["']\],/,
    );
    expect(streamingBlocksCssSource).toContain(
      'margin: calc(var(--chat-md-paragraph-gap) * 0.5) 0;',
    );
    expect(streamingBlocksCssSource).toMatch(
      /\.chat-v2 \.streaming-blocks > \.stream-block\[data-block-type=["']heading["']\] \{/,
    );
    expect(streamingBlocksCssSource).toContain(
      'margin: calc(var(--chat-md-heading-top-gap) * 0.5) 0 calc(var(--chat-md-heading-bottom-gap) * 0.5);',
    );
    expect(streamingBlocksCssSource).toMatch(
      /\.chat-v2 \.streaming-blocks > \.stream-block\[data-block-type=["']hr["']\] \{/,
    );
    expect(streamingBlocksCssSource).toContain(
      'margin: calc(var(--chat-md-block-gap) * 0.675) 0;',
    );
    expect(streamingBlocksCssSource).toContain(
      '.chat-v2 .streaming-blocks > .stream-block:first-child {',
    );
    expect(streamingBlocksCssSource).toContain(
      '.chat-v2 .streaming-blocks > .stream-block:last-child {',
    );
  });
});
