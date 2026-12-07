import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { addTypedEventListener } from '@/events';
import { BrowserStepMicroCard } from '../BrowserStepMicroCard';
import { BrowserHandoffCard, extractBrowserHandoffData } from '../BrowserHandoffCard';
import { ToolOutputView } from '../ToolOutputView';
import { stripArchivedWebpageFrontmatter } from '@/features/learning-hub/apps/views/TextFilePreview';
import { browserToolsSkill } from '@/features/chat/skills/builtin-tools/browser-tools';
import type { BrowserToolDigestEntry } from '@/features/chat/components/agent-task/blocksDigest';
import zhChatV2 from '@/locales/zh-CN/chatV2.json';
import enChatV2 from '@/locales/en-US/chatV2.json';
import zhWorkbench from '@/locales/zh-CN/workbench.json';
import enWorkbench from '@/locales/en-US/workbench.json';

const mockTakeOver = vi.fn().mockResolvedValue(undefined);
const mockResume = vi.fn().mockResolvedValue({ ok: true });
const mockShowWindow = vi.fn().mockResolvedValue(undefined);
const mockFocusContent = vi.fn().mockResolvedValue(undefined);
const mockStoreResumeAgentControl = vi.fn();
const mockLaunchWorkbenchApp = vi.fn();
const mockNotify = vi.fn();
const mockOpenUrl = vi.fn().mockResolvedValue(undefined);
let mockWorkbenchHostEnabled = true;
let mockIsMobilePlatform = false;

const mockBrowserStoreState: {
  sessionId: string | null;
  controlMode: 'user' | 'agent';
  pendingHandoff: { handoffId?: string | null; chatSessionId?: string | null } | null;
  userTakeover: boolean;
  endedHandoffNotice: boolean;
  errorMessage: string | null;
  resumeAgentControl: (...args: unknown[]) => Promise<unknown>;
} = {
  sessionId: null,
  controlMode: 'user',
  pendingHandoff: null,
  userTakeover: false,
  endedHandoffNotice: false,
  errorMessage: null,
  resumeAgentControl: (...args: unknown[]) => mockStoreResumeAgentControl(...args),
};

const storeSubscribers = new Set<(state: typeof mockBrowserStoreState) => void>();

vi.mock('@/features/browser', () => ({
  BROWSER_APP_TYPE_ID: 'browser',
  BROWSER_HANDBACK_RESUME_CHAT_EVENT: 'browser:handback-resume-chat',
  takeOverBrowserApi: (...args: unknown[]) => mockTakeOver(...args),
  resumeBrowserAgentControlApi: (...args: unknown[]) => mockResume(...args),
  showBrowserContentWindow: (...args: unknown[]) => mockShowWindow(...args),
  focusBrowserContentApi: (...args: unknown[]) => mockFocusContent(...args),
  useBrowserSessionStore: {
    getState: () => mockBrowserStoreState,
    subscribe: (listener: (state: typeof mockBrowserStoreState) => void) => {
      storeSubscribers.add(listener);
      return () => {
        storeSubscribers.delete(listener);
      };
    },
  },
}));

vi.mock('@/shared/workbenchHost', () => ({
  isWorkbenchHostEnabled: () => mockWorkbenchHostEnabled,
  launchWorkbenchApp: (...args: unknown[]) => mockLaunchWorkbenchApp(...args),
}));

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/platform')>()),
  isMobilePlatform: () => mockIsMobilePlatform,
}));

vi.mock('@/utils/urlOpener', () => ({
  openUrl: (...args: unknown[]) => mockOpenUrl(...args),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => mockNotify(...args),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts && typeof opts.count === 'number') return `${key}:${opts.count}`;
      return key;
    },
    i18n: { language: 'zh-CN' },
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mockWorkbenchHostEnabled = true;
  mockIsMobilePlatform = false;
  mockBrowserStoreState.sessionId = null;
  mockBrowserStoreState.controlMode = 'user';
  mockBrowserStoreState.pendingHandoff = null;
  mockBrowserStoreState.userTakeover = false;
  mockBrowserStoreState.endedHandoffNotice = false;
  mockBrowserStoreState.errorMessage = null;
});

afterEach(() => cleanup());

describe('BrowserStepMicroCard', () => {
  it('renders single-line bar with intent, aggregated step count, duration, and takeover button while running', async () => {
    const entries: BrowserToolDigestEntry[] = [
      {
        kind: 'browser_action',
        blockId: 'b1',
        toolName: 'browser_open',
        status: 'success',
        url: 'https://arxiv.org/abs/2501.00001',
        stepCount: 1,
        startedAt: 1000,
        endedAt: 1800,
      },
      {
        kind: 'browser_action',
        blockId: 'b2',
        toolName: 'browser_batch',
        status: 'running',
        url: 'https://arxiv.org/abs/2501.00001',
        intent: '展开参考文献并提取公式',
        stepCount: 3,
        startedAt: 1800,
        endedAt: 2600,
      },
    ];

    render(<BrowserStepMicroCard entries={entries} />);

    const card = screen.getByTestId('browser-step-micro-card');
    expect(card.textContent).toContain('展开参考文献并提取公式');
    expect(card.textContent).toContain('blocks.mcpTool.browserMicroCard.stepsCount:4');
    expect(card.textContent).toContain('1.6s');

    const takeOverBtn = screen.getByTestId('browser-micro-card-takeover-btn');
    fireEvent.click(takeOverBtn);
    await waitFor(() => {
      expect(mockTakeOver).toHaveBeenCalledTimes(1);
      expect(mockLaunchWorkbenchApp).toHaveBeenCalledWith({ typeId: 'browser', reason: 'api' });
    });
  });

  it('hides takeover button when all browser steps have completed', () => {
    const entries: BrowserToolDigestEntry[] = [
      {
        kind: 'browser_action',
        blockId: 'b3',
        toolName: 'browser_save_page',
        status: 'success',
        intent: '存入学习空间',
        stepCount: 1,
        startedAt: 100,
        endedAt: 550,
      },
    ];

    render(<BrowserStepMicroCard entries={entries} onToggleExpand={vi.fn()} />);
    expect(screen.queryByTestId('browser-micro-card-takeover-btn')).toBeNull();
    expect(screen.getByTestId('browser-step-micro-card').textContent).toContain('450ms');
    const expandTrigger = screen.getByTestId('browser-micro-card-expand-trigger');
    expect(expandTrigger.className).toContain('[@media(pointer:coarse)]:min-h-[var(--touch-target-size)]');
    expect(expandTrigger.className).not.toContain('[@media(pointer:coarse)]:!min-h-[var(--touch-target-size)]');
    expect(expandTrigger.className).toContain('[@media(pointer:coarse)]:after:-inset-2.5');
  });
});

describe('BrowserHandoffCard', () => {
  it('extracts waiting_user / password / takeover payloads accurately', () => {
    const extracted = extractBrowserHandoffData({
      result: {
        status: 'waiting_user',
        reason_code: 'BROWSER_PASSWORD_BLOCKED',
        url: 'https://portal.school.edu/login',
      },
    });
    expect(extracted).toEqual({
      reasonKind: 'password',
      message: undefined,
      url: 'https://portal.school.edu/login',
      urlHost: 'portal.school.edu',
      sessionId: undefined,
    });

    expect(extractBrowserHandoffData({ ok: true, status: 'ok' })).toBeNull();
  });

  it('triggers browser focus and resume actions and transitions to resumed state on real success', async () => {
    render(
      <BrowserHandoffCard
        data={{
          reasonKind: 'captcha',
          url: 'https://auth.example.edu/verify',
          urlHost: 'auth.example.edu',
        }}
      />
    );

    fireEvent.click(screen.getByTestId('browser-handoff-switch-btn'));
    await waitFor(() => {
      expect(mockLaunchWorkbenchApp).toHaveBeenCalledWith({ typeId: 'browser', reason: 'api' });
      expect(mockShowWindow).toHaveBeenCalledTimes(1);
      expect(mockFocusContent).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId('browser-handoff-resume-btn'));
    await waitFor(() => {
      expect(mockResume).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('browser-handoff-resume-btn')).toBeNull();
    });
  });

  it('keeps actions visible and reports error when resume fails', async () => {
    mockResume.mockRejectedValueOnce(new Error('network down'));
    render(
      <BrowserHandoffCard
        data={{
          reasonKind: 'login',
        }}
      />
    );

    fireEvent.click(screen.getByTestId('browser-handoff-resume-btn'));
    await waitFor(() => {
      expect(mockNotify).toHaveBeenCalledWith('error', 'blocks.mcpTool.browserHandoff.resumeFailed');
      expect(screen.getByTestId('browser-handoff-resume-btn')).toBeTruthy();
    });
  });

  it('extracts full continuation identifiers and triggers sessionStore.resumeAgentControl + continuation event (GAP-3)', async () => {
    const extracted = extractBrowserHandoffData({
      ok: false,
      status: 'waiting_user',
      waiting_user: true,
      handoff_id: 'ho-77',
      waiting_user_reason: {
        kind: 'browser_takeover',
        browserSessionId: 'bs-9',
        tabId: 'tab-3',
        origin: 'https://library.example.edu',
        message: 'USER_TAKEOVER: Manual step needed',
      },
      chat_session_id: 'chat-77',
      message_id: 'msg-77',
      variant_id: 'var-1',
      block_id: 'blk-77',
      tool_call_id: 'tc-77',
    });

    expect(extracted).toMatchObject({
      sessionId: 'bs-9',
      handoffId: 'ho-77',
      chatSessionId: 'chat-77',
      messageId: 'msg-77',
      variantId: 'var-1',
      blockId: 'blk-77',
      toolCallId: 'tc-77',
      tabId: 'tab-3',
      origin: 'https://library.example.edu',
      urlHost: 'library.example.edu',
    });

    mockBrowserStoreState.sessionId = 'bs-9';
    mockStoreResumeAgentControl.mockResolvedValueOnce({
      resumed: true,
      sessionId: 'bs-9',
      handoffId: 'ho-77',
      chatSessionId: null,
      messageId: null,
      snapshot: '- heading "Course Library"',
    });

    const receivedEvents: unknown[] = [];
    const unsubscribe = addTypedEventListener('browser:handback-resume-chat', (detail) => {
      receivedEvents.push(detail);
    });

    try {
      render(<BrowserHandoffCard data={extracted!} />);
      fireEvent.click(screen.getByTestId('browser-handoff-resume-btn'));

      await waitFor(() => {
        expect(mockStoreResumeAgentControl).toHaveBeenCalledWith('chat-77');
        expect(receivedEvents).toHaveLength(1);
        expect(receivedEvents[0]).toMatchObject({
          handoffId: 'ho-77',
          browserSessionId: 'bs-9',
          chatSessionId: 'chat-77',
          messageId: 'msg-77',
          blockId: 'blk-77',
          toolCallId: 'tc-77',
          tabId: 'tab-3',
          snapshot: '- heading "Course Library"',
        });
      });
    } finally {
      unsubscribe();
    }
  });

  it('does not falsely transition to resumed when browser window closes to empty initial state', () => {
    mockBrowserStoreState.sessionId = 'bs-close-1';
    mockBrowserStoreState.controlMode = 'user';
    mockBrowserStoreState.userTakeover = true;
    mockBrowserStoreState.pendingHandoff = {
      handoffId: 'ho-close-1',
      chatSessionId: 'chat-close-1',
    };

    render(
      <BrowserHandoffCard
        data={{
          reasonKind: 'login',
          sessionId: 'bs-close-1',
          handoffId: 'ho-close-1',
          chatSessionId: 'chat-close-1',
        }}
      />
    );

    // Browser closed -> sessionStore resets to INITIAL_BROWSER_SESSION_STATE (sessionId: null, userTakeover: false, pendingHandoff: null)
    act(() => {
      mockBrowserStoreState.sessionId = null;
      mockBrowserStoreState.controlMode = 'user';
      mockBrowserStoreState.userTakeover = false;
      mockBrowserStoreState.pendingHandoff = null;
      mockBrowserStoreState.endedHandoffNotice = true;
      for (const listener of storeSubscribers) listener(mockBrowserStoreState);
    });

    expect(screen.getByTestId('browser-handoff-resume-btn')).toBeTruthy();

    // Real handback -> active session in 'agent' controlMode without takeover/pendingHandoff
    act(() => {
      mockBrowserStoreState.sessionId = 'bs-close-1';
      mockBrowserStoreState.pendingHandoff = { handoffId: 'ho-close-1', chatSessionId: 'chat-close-1' };
      mockBrowserStoreState.endedHandoffNotice = false;
      for (const listener of storeSubscribers) listener(mockBrowserStoreState);
    });

    act(() => {
      mockBrowserStoreState.controlMode = 'agent';
      mockBrowserStoreState.userTakeover = false;
      mockBrowserStoreState.pendingHandoff = null;
      for (const listener of storeSubscribers) listener(mockBrowserStoreState);
    });

    expect(screen.queryByTestId('browser-handoff-resume-btn')).toBeNull();
  });
});

describe('browser-tools schema & bilingual i18n guardrails', () => {
  it('exposes controlled batch (<=5 steps), save_page, and import_download tools', () => {
    const tools = browserToolsSkill.embeddedTools ?? [];
    const batch = tools.find((tool) => tool.name === 'builtin-browser_batch');
    const savePage = tools.find((tool) => tool.name === 'builtin-browser_save_page');
    const importDownload = tools.find((tool) => tool.name === 'builtin-browser_import_download');

    expect(batch).toBeTruthy();
    expect((batch?.inputSchema.properties?.actions as { maxItems?: number } | undefined)?.maxItems).toBe(5);
    expect(savePage).toBeTruthy();
    expect(importDownload).toBeTruthy();
  });

  it('contains zero emoji and zero internal engineering jargon in browser i18n strings (P1-5)', () => {
    const emojiPattern = /\p{Extended_Pictographic}/u;
    const jargonPattern = /远程\s*CDP|\b(?:VFS|SSOT|RAG|FSRS)\b/i;

    const payloads = [
      zhChatV2.blocks.mcpTool.browserScreenshot,
      enChatV2.blocks.mcpTool.browserScreenshot,
      zhChatV2.blocks.mcpTool.browserMicroCard,
      enChatV2.blocks.mcpTool.browserMicroCard,
      zhChatV2.blocks.mcpTool.browserHandoff,
      enChatV2.blocks.mcpTool.browserHandoff,
      {
        browserTabs: zhChatV2.inputBar.plusMenu.browserTabs,
        browserTabsAttachAll: zhChatV2.inputBar.plusMenu.browserTabsAttachAll,
        browserTabAttached: zhChatV2.inputBar.plusMenu.browserTabAttached,
        browserTabsAllAttached: zhChatV2.inputBar.plusMenu.browserTabsAllAttached,
        browserTabAttachFailed: zhChatV2.inputBar.plusMenu.browserTabAttachFailed,
        browserTabsSection: zhChatV2.modelMention.browserTabsSection,
        activeTabBadge: zhChatV2.modelMention.activeTabBadge,
        waitingUser: zhChatV2.timeline.tool.waitingUser,
      },
      {
        browserTabs: enChatV2.inputBar.plusMenu.browserTabs,
        browserTabsAttachAll: enChatV2.inputBar.plusMenu.browserTabsAttachAll,
        browserTabAttached: enChatV2.inputBar.plusMenu.browserTabAttached,
        browserTabsAllAttached: enChatV2.inputBar.plusMenu.browserTabsAllAttached,
        browserTabAttachFailed: enChatV2.inputBar.plusMenu.browserTabAttachFailed,
        browserTabsSection: enChatV2.modelMention.browserTabsSection,
        activeTabBadge: enChatV2.modelMention.activeTabBadge,
        waitingUser: enChatV2.timeline.tool.waitingUser,
      },
      zhWorkbench.browser.localAccess,
      enWorkbench.browser.localAccess,
      zhWorkbench.browser.regionPicker,
      enWorkbench.browser.regionPicker,
      zhWorkbench.browser.videoCompanion,
      enWorkbench.browser.videoCompanion,
      {
        saveToLearningSpace: zhWorkbench.browser.saveToLearningSpace,
        remoteDisconnected: zhWorkbench.browser.remoteDisconnected,
        remoteViewportHint: zhWorkbench.browser.remoteViewportHint,
        flashcardSavedAndEnqueued: zhWorkbench.browser.flashcardSavedAndEnqueued,
        downloadCompletedNotice: zhWorkbench.browser.downloadCompletedNotice,
        importDownloadSuccessWithPath: zhWorkbench.browser.importDownloadSuccessWithPath,
        importDownloadFailedGeneric: zhWorkbench.browser.importDownloadFailedGeneric,
      },
      {
        saveToLearningSpace: enWorkbench.browser.saveToLearningSpace,
        remoteDisconnected: enWorkbench.browser.remoteDisconnected,
        remoteViewportHint: enWorkbench.browser.remoteViewportHint,
        flashcardSavedAndEnqueued: enWorkbench.browser.flashcardSavedAndEnqueued,
        downloadCompletedNotice: enWorkbench.browser.downloadCompletedNotice,
        importDownloadSuccessWithPath: enWorkbench.browser.importDownloadSuccessWithPath,
        importDownloadFailedGeneric: enWorkbench.browser.importDownloadFailedGeneric,
      },
    ];

    for (const block of payloads) {
      for (const value of Object.values(block)) {
        expect(value).not.toMatch(emojiPattern);
        expect(value).not.toMatch(jargonPattern);
      }
    }
  });
});

describe('ToolOutputView browser screenshot lightbox, path redaction, and frontmatter stripping', () => {
  it('renders clickable screenshot thumbnail, opens DsDialog lightbox, and hides host absolute paths', () => {
    const { container } = render(
      <ToolOutputView
        output={{
          ok: true,
          action: 'screenshot',
          available: true,
          url: 'https://example.com/theorem',
          width: 1280,
          height: 720,
          mime_type: 'image/png',
          image_url: 'blob:mock-screenshot-preview',
          artifact_path: '/Users/alice/Library/Application Support/sessions/s1/browser-screenshots/shot-01.png',
        }}
      />
    );

    expect(container.querySelector('pre')).toBeNull();
    expect(container.innerHTML).not.toContain('/Users/alice');
    expect(container.textContent).toContain('shot-01.png');

    const thumbBtn = screen.getByTestId('browser-screenshot-thumbnail-btn');
    expect(thumbBtn.querySelector('img')?.getAttribute('src')).toBe('blob:mock-screenshot-preview');

    fireEvent.click(thumbBtn);
    const lightbox = screen.getByTestId('browser-screenshot-lightbox');
    expect(lightbox).toBeTruthy();
    expect(lightbox.querySelector('img')?.getAttribute('src')).toBe('blob:mock-screenshot-preview');
  });

  it('strips archived webpage YAML trust_origin: web_untrusted frontmatter before preview rendering', () => {
    const archived = [
      '---',
      "title: 'Attention Is All You Need'",
      "source: 'https://arxiv.org/abs/1706.03762'",
      "saved_at: '2026-12-06T08:00:00.000Z'",
      "trust_origin: 'web_untrusted'",
      '---',
      '',
      '# Attention Is All You Need',
      '',
      'Scaled dot-product attention.',
    ].join('\n');

    const stripped = stripArchivedWebpageFrontmatter(archived);
    expect(stripped).not.toContain('trust_origin');
    expect(stripped.startsWith('# Attention Is All You Need')).toBe(true);

    const normalMd = '---\n\n# Regular Note\n\nBody text.';
    expect(stripArchivedWebpageFrontmatter(normalMd)).toBe(normalMd);
  });

  it('renders BrowserHandoffCard instead of raw JSON when output returns waiting_user', () => {
    const { container } = render(
      <ToolOutputView
        output={{
          ok: false,
          status: 'waiting_user',
          reason_code: 'USER_TAKEOVER',
          url: 'https://example.com/course',
        }}
      />
    );

    expect(container.querySelector('pre')).toBeNull();
    expect(screen.getByTestId('browser-handoff-card')).toBeTruthy();
    expect(screen.getByTestId('browser-handoff-switch-btn')).toBeTruthy();
    expect(screen.getByTestId('browser-handoff-resume-btn')).toBeTruthy();
  });

  it('hides desktop-only takeover controls on mobile or non-Workbench shells and offers openUrl fallback for HTTP(S) URLs', () => {
    mockIsMobilePlatform = true;
    mockWorkbenchHostEnabled = false;

    const { rerender } = render(
      <>
        <BrowserStepMicroCard intent="访问课程主页" status="running" />
        <BrowserHandoffCard
          data={{
            reasonKind: 'login',
            url: 'https://courses.example.edu/login',
            urlHost: 'courses.example.edu',
          }}
        />
      </>,
    );

    expect(screen.queryByTestId('browser-micro-card-takeover-btn')).toBeNull();
    expect(screen.queryByTestId('browser-handoff-switch-btn')).toBeNull();
    expect(screen.queryByTestId('browser-handoff-resume-btn')).toBeNull();
    expect(screen.getByText('blocks.mcpTool.browserHandoff.unsupportedShellPrompt')).toBeTruthy();

    const externalBtn = screen.getByTestId('browser-handoff-open-external-btn');
    fireEvent.click(externalBtn);
    expect(mockOpenUrl).toHaveBeenCalledWith('https://courses.example.edu/login');

    // Non-HTTP(S) URL hides the external link button too
    rerender(
      <BrowserHandoffCard
        data={{
          reasonKind: 'login',
          url: 'about:blank',
        }}
      />,
    );
    expect(screen.queryByTestId('browser-handoff-open-external-btn')).toBeNull();
  });
});
