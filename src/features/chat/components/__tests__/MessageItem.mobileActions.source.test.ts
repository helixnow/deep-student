import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { MessageActions } from '../message/MessageActions';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const messageItemSource = readFileSync(
  resolve(process.cwd(), 'src/features/chat/components/MessageItem.tsx'),
  'utf-8'
);

const messageActionsSource = readFileSync(
  resolve(process.cwd(), 'src/features/chat/components/message/MessageActions.tsx'),
  'utf-8'
);

describe('MessageItem mobile actions source', () => {
  it('uses compact mobile message actions instead of the full inline action row', () => {
    expect(messageItemSource).toContain('compactMobile');
  });

  it('keeps mobile assistant metadata on a single lightweight row', () => {
    expect(messageItemSource).toContain('第一行：移动端 = 时间(左) + 精简操作(右)');
    expect(messageItemSource).not.toContain('AiContentLabel');
  });

  it('does not render compact token usage in the mobile-specific branch', () => {
    const mobileBranch = messageItemSource.slice(
      messageItemSource.indexOf('{isSmallScreen && !isUser && ('),
      messageItemSource.indexOf('{!isSmallScreen && (')
    );

    expect(mobileBranch).toContain('formatMessageTime(message.timestamp)');
    expect(mobileBranch).not.toContain('TokenUsageDisplay');
  });

  it('routes secondary mobile actions through the more menu', () => {
    expect(messageActionsSource).toContain('if (compactMobile)');
    expect(messageActionsSource).toContain('<DotsThree');
  });

  it('does not duplicate the touch bar controls or remount the overflow trigger mid-tap', async () => {
    const props = {
      messageId: 'm1', isUser: false, isLocked: false, canEdit: false, canDelete: true,
      compactMobile: true, onCopy: async () => {}, onDelete: async () => {}, onRetry: async () => {},
    };
    const { rerender } = render(createElement(MessageActions, { ...props, primaryInTouchBar: true }));
    const trigger = screen.getByRole('button', { name: 'common:more' });
    expect(screen.getAllByRole('button')).toEqual([trigger]);
    rerender(createElement(MessageActions, props));
    expect(screen.getByRole('button', { name: 'common:more' })).toBe(trigger);
    expect(screen.getAllByRole('button')).toHaveLength(3);
    await userEvent.setup().click(trigger);
    expect(await screen.findByRole('menu')).toBeInTheDocument();
  });

  it.each([
    { compactMobile: true, minWidth: 168 },
    { compactMobile: false, minWidth: 188 },
  ])('opens a viewport-bounded more menu and runs secondary actions (compactMobile=$compactMobile)', async ({ compactMobile, minWidth }) => {
    const user = userEvent.setup();
    const onSaveAsNote = vi.fn(async () => {});
    render(createElement(MessageActions, {
      messageId: 'm1', isUser: false, isLocked: false, canEdit: false, canDelete: true,
      compactMobile, alwaysExpanded: true, onSaveAsNote,
      onCopy: async () => {}, onDelete: async () => {}, onRetry: async () => {},
      tokenUsage: { promptTokens: 60, completionTokens: 20, totalTokens: 80, source: 'api' },
    }));
    const more = screen.getByRole('button', { name: 'common:more' });
    if (compactMobile) {
      expect(screen.getAllByRole('button')).toHaveLength(3);
      // The physical coarse-pointer target must fit without overlapping a neighbour.
      for (const button of screen.getAllByRole('button')) {
        expect(button).toHaveClass('!h-9', '!w-9',
          '[@media(pointer:coarse)]:min-h-[var(--touch-target-size)]',
          '[@media(pointer:coarse)]:min-w-[var(--touch-target-size)]');
        expect(button).not.toHaveClass('after:-inset-1');
      }
      expect(screen.queryByText('messageItem.actions.saveAsNote')).toBeNull();
      expect(screen.queryByLabelText('tokenUsage.title')).toBeNull();
    }
    await user.click(more);
    const menu = await screen.findByRole('menu');
    expect(menu.style.width).toBe('max-content');
    expect(menu.style.minWidth).toBe(`min(${minWidth}px, calc(100vw - 16px))`);
    expect(menu.style.maxWidth).toBe('min(280px, calc(100vw - 16px))');
    if (compactMobile) {
      expect(within(menu).getByLabelText('tokenUsage.title')).toHaveTextContent('80');
      expect(menu).toHaveClass('[&_.app-menu-item]:!min-h-[var(--touch-target-size)]');
    }
    await user.click(within(menu).getByText('messageItem.actions.saveAsNote'));
    expect(onSaveAsNote).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keeps the compact mobile affordances visually tighter', () => {
    expect(messageActionsSource).toContain('!h-9 !w-9 rounded-full');
    // 移动端时间戳用 caption（12px）档位：2xs（10px）低于移动端最小可读字号契约
    expect(messageItemSource).toContain('text-caption leading-none text-muted-foreground/45');
  });
});
