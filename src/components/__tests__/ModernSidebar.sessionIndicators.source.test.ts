import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readAppShellSource } from '@/app/__tests__/appShellSources';

const modernSidebarSource = readFileSync(
  resolve(process.cwd(), 'src/components/ModernSidebar.tsx'),
  'utf-8'
) + readFileSync(resolve(process.cwd(), 'src/components/sidebar/SessionRow.tsx'), 'utf-8');
const appSource = readAppShellSource();

describe('ModernSidebar session indicators', () => {
  it('prioritizes streaming and unread indicators over hover archive controls', () => {
    // 57bf33a41 重构：三态指示器收敛进单个 hover 让位包装 span，
    // 外层守卫为 || 三选一，内层按 streaming > blocking > unread 链式分派。
    const rightSlotBranch = modernSidebarSource.match(
      /rightSlot=\{isSessionStreaming \|\| hasBlockingInteraction \|\| hasUnreadAssistantReply \? \([\s\S]*?\) : \(\s*<span className="ml-1 shrink-0 text-2xs/
    )?.[0] ?? '';
    const archiveActionBranch = modernSidebarSource.match(
      /\{!collapsed && !isSessionStreaming && !hasBlockingInteraction && !hasUnreadAssistantReply && \([\s\S]*?<TooltipContent side="right">\s*\{isConfirmingArchive/
    )?.[0] ?? '';

    expect(modernSidebarSource).toContain('useSessionSidebarIndicators');
    expect(modernSidebarSource).toContain('blockingSessionIds');
    expect(rightSlotBranch).toContain('isSessionStreaming ? (');
    expect(rightSlotBranch).toContain('<SidebarStreamingIndicator />');
    expect(rightSlotBranch).toContain('hasBlockingInteraction ? (');
    expect(rightSlotBranch).toContain('<SidebarBlockingContinueBadge');
    // 未读分支是内层链的 else 归宿（守卫条件已上提外层 ||），不再单独出现 hasUnreadAssistantReply ? (
    expect(rightSlotBranch).toContain('<SidebarUnreadReplyDot />');
    expect(rightSlotBranch.indexOf('isSessionStreaming ?')).toBeLessThan(
      rightSlotBranch.indexOf('hasBlockingInteraction ?')
    );
    expect(rightSlotBranch.indexOf('hasBlockingInteraction ?')).toBeLessThan(
      rightSlotBranch.indexOf('<SidebarUnreadReplyDot />')
    );
    expect(archiveActionBranch).toContain(
      '!isSessionStreaming && !hasBlockingInteraction && !hasUnreadAssistantReply'
    );
    expect(modernSidebarSource).toContain('group-hover/thread-row:opacity-0');
    expect(modernSidebarSource).toContain('group-hover/thread-row:opacity-100');
  });

  it('renders the blocking indicator as a compact continue badge', () => {
    const indicatorSource = modernSidebarSource.match(
      /function SidebarBlockingContinueBadge\(\{ label \}: \{ label: string \}\) \{[\s\S]*?function SidebarUnreadReplyDot/
    )?.[0] ?? '';

    expect(indicatorSource).toContain('data-testid="sidebar-blocking-indicator"');
    expect(indicatorSource).toContain('rounded-full');
    expect(indicatorSource).toContain('label');
  });

  it('renders the streaming indicator as a rotating rounded ring and clears unread state on open', () => {
    const indicatorSource = modernSidebarSource.match(
      /function SidebarStreamingIndicator\(\) \{[\s\S]*?function SidebarUnreadReplyDot/
    )?.[0] ?? '';

    expect(indicatorSource).toContain('animate-[spin_1.1s_linear_infinite]');
    expect(indicatorSource).toContain('strokeLinecap="round"');
    expect(indicatorSource).toContain('transform="rotate(-90 8 8)"');
    expect(modernSidebarSource).toContain("const SIDEBAR_STREAMING_RING_TRACK = 'color-mix(in oklab, var(--shell-navigation-foreground) 14%, transparent)'");
    expect(modernSidebarSource).toContain("const SIDEBAR_STREAMING_RING_FOREGROUND = 'var(--shell-navigation-foreground)'");
    expect(indicatorSource).toContain('className="inline-flex h-3.5 w-3.5 items-center justify-center"');
    expect(indicatorSource).toContain('stroke={SIDEBAR_STREAMING_RING_TRACK}');
    expect(indicatorSource).toContain('stroke={SIDEBAR_STREAMING_RING_FOREGROUND}');
    expect(modernSidebarSource).toContain('markSessionSidebarIndicatorSeen(sessionId);');
  });

  it('syncs the current view and visibility into the session indicator context from App', () => {
    expect(appSource).toContain('setSessionSidebarViewContext');
    expect(appSource).toContain('const syncSessionSidebarContext = useCallback(() => {');
    expect(appSource).toContain('currentView');
    expect(appSource).toContain('activeSessionId: sessionManager.getCurrentSessionId()');
    expect(appSource).toContain("document.visibilityState === 'visible' && document.hasFocus()");
    expect(appSource).toContain('useEventRegistry([');
    expect(appSource).toContain("target: 'window'");
    expect(appSource).toContain("type: 'focus'");
    expect(appSource).toContain("type: 'blur'");
    expect(appSource).toContain("target: 'document'");
    expect(appSource).toContain("type: 'visibilitychange'");
  });
});
