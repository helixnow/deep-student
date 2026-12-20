import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('ChatV2 desktop secondary panel motion contract', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'src/features/chat/pages/ChatV2Page.tsx'),
    'utf-8'
  );

  it('animates the desktop secondary panel as a single translated shell', () => {
    expect(source).toContain('const desktopSecondaryPanelOpen = !isSmallScreen');
    expect(source).toContain('transition-[transform,opacity]');
    expect(source).toContain('motion-reduce:transition-none');
    // 2026-07 三轮：缓动改走 chat 动效 token（motion.css --chat-motion-ease），
    // 保留标准出口曲线作为变量缺失时的 fallback
    expect(source).toContain("const DESKTOP_SECONDARY_PANEL_EASING = 'var(--chat-motion-ease, cubic-bezier(0.22, 1, 0.36, 1))'");
    expect(source).toContain('const desktopSecondaryPanelShellClassName = cn(');
    expect(source).toContain("desktopSecondaryPanelOpen ? 'translate-x-0 opacity-100' : 'pointer-events-none translate-x-full opacity-0'");
    expect(source).not.toContain('absolute inset-y-0 right-0 z-10');
    expect(source).toContain('transitionTimingFunction: DESKTOP_SECONDARY_PANEL_EASING');
    expect(source).toContain('desktopSecondaryPanelMode ?? desktopSecondaryPanelSnapshot?.mode ?? null');
    expect(source).toContain('}, DESKTOP_SECONDARY_PANEL_TRANSITION_MS);');
  });

  it('keeps the translated shell measured while closing a drawer and collapses only a split pane', () => {
    expect(source).toContain('getChatSecondaryWidth(desktopContent.width, preferredCanvasWidth)');
    expect(source).toContain('getChatSecondaryWidth(desktopContent.width)');
    expect(source).toContain('width: desktopSecondaryPanelOpen || narrowDesktopOverlay ? desktopSecondaryPanelWidth : 0');
    expect(source).toContain('width: desktopSecondaryPanelWidth');
    expect(source).toContain("!desktopSecondaryPanelOpen && 'pointer-events-none'");
    expect(source).toContain('style={readingLayoutActive || sandboxFullView ? undefined : {');
  });
});
