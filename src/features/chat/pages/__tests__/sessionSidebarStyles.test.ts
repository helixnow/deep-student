import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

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

  it('measures desktopContent width even when allowReadingLayout is false and switches narrow (<720px) secondary pane to an overlay drawer', () => {
    expect(pageSource).toContain('const narrowDesktopOverlay = !isSmallScreen');
    expect(pageSource).toContain('&& !readingLayoutActive');
    expect(pageSource).toContain('&& desktopContent.width > 0');
    expect(pageSource).toContain('&& desktopContent.width < 720;');
    expect(pageSource).toContain(
      "'absolute inset-y-0 right-0 z-20 w-full max-w-[min(380px,88%)] border-l border-[color:var(--shell-inspector-border)] shadow-[-12px_0_32px_hsl(var(--shadow-base)/0.14)]'",
    );
    expect(pageSource).toContain("!desktopSecondaryPanelOpen && 'pointer-events-none'");
    expect(pageSource).toContain("className={cn('isolate h-full min-h-0 min-w-0'");
    expect(pageSource).toContain('className={cn("relative flex flex-1 min-w-0 h-full overflow-hidden"');
  });
});
