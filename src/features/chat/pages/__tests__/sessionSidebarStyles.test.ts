import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { getChatSecondaryWidth, MIN_CHAT_SPLIT_WIDTH } from '../ChatReadingResizeHandle';
import { getSidebarStudyRowClassName } from '../sessionSidebarStyles';

describe('getSidebarStudyRowClassName', () => {
  it('returns shared group header styling for section rows', () => {
    const className = getSidebarStudyRowClassName({
      variant: 'section',
      clickable: true,
    });

    expect(className).toContain('group/sidebar-section');
    expect(className).toContain('w-full');
    expect(className).toContain('min-h-[2.75rem]');
    expect(className).toContain('px-2.5');
    expect(className).toContain('py-1.5');
    expect(className).toContain('rounded-2xl');
    expect(className).toContain('hover:bg-[var(--sidebar-study-hover)]');
  });

  it('returns selected styling for the current session row', () => {
    const className = getSidebarStudyRowClassName({
      variant: 'session',
      selected: true,
    });

    expect(className).toContain('w-full');
    expect(className).toContain('min-h-[2.75rem]');
    expect(className).toContain('px-2.5');
    expect(className).toContain('py-1.5');
    expect(className).not.toContain('mx-1');
    expect(className).toContain('rounded-2xl');
    expect(className).toContain('bg-[var(--sidebar-study-selected)]');
    expect(className).toContain('text-foreground');
    expect(className).toContain('hover:bg-[var(--sidebar-study-selected)]');
  });
});

describe('ChatV2Page narrow desktop split-tile secondary pane overlay contract', () => {
  const pageSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/pages/ChatV2Page.tsx'),
    'utf-8',
  );

  it('measures the available pane even with reading layout disabled and splits only when both sides fit', () => {
    expect(MIN_CHAT_SPLIT_WIDTH).toBe(720);
    expect(getChatSecondaryWidth(MIN_CHAT_SPLIT_WIDTH)).toBe(360);
    expect(pageSource).toContain('if (isSmallScreen || !element) return;');
    expect(pageSource).toContain('const width = element.getBoundingClientRect().width;');
    expect(pageSource).toContain('observer.observe(element)');
    expect(pageSource).toMatch(
      /const narrowDesktopOverlay = !isSmallScreen\s*&& !readingLayoutActive\s*&& desktopContent.width > 0\s*&& desktopContent.width < MIN_CHAT_SPLIT_WIDTH;/,
    );
  });

  it('overlays a narrow document drawer while keeping the conversation at full width', () => {
    expect(pageSource).toContain('const secondaryOverlay = narrowDesktopOverlay || sandboxFullView');
    expect(pageSource).toContain('data-overlay-drawer={secondaryOverlay');
    expect(pageSource).toContain('narrowDesktopOverlay ? Math.min(380, desktopContent.width * 0.88)');
    expect(pageSource).toContain('absolute inset-y-0 right-0 z-20 border-l border-[color:var(--shell-inspector-border)]');
    expect(pageSource).toContain("!desktopSecondaryPanelOpen && 'pointer-events-none'");
    expect(pageSource).toContain("className={cn('isolate h-full min-h-0 min-w-0'");
    expect(pageSource).toContain('className={cn("relative flex flex-1 min-w-0 h-full overflow-hidden"');
  });
});
