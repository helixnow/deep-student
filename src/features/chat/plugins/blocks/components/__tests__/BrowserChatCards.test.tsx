import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserStepMicroCard } from '../BrowserStepMicroCard';
import { BrowserHandoffCard, extractBrowserHandoffData } from '../BrowserHandoffCard';
import { ToolOutputView } from '../ToolOutputView';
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
const mockLaunchWorkbenchApp = vi.fn();
const mockNotify = vi.fn();

vi.mock('@/features/browser', () => ({
  BROWSER_APP_TYPE_ID: 'browser',
  takeOverBrowserApi: (...args: unknown[]) => mockTakeOver(...args),
  resumeBrowserAgentControlApi: (...args: unknown[]) => mockResume(...args),
  showBrowserContentWindow: (...args: unknown[]) => mockShowWindow(...args),
  focusBrowserContentApi: (...args: unknown[]) => mockFocusContent(...args),
}));

vi.mock('@/shared/workbenchHost', () => ({
  launchWorkbenchApp: (...args: unknown[]) => mockLaunchWorkbenchApp(...args),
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

    render(<BrowserStepMicroCard entries={entries} />);
    expect(screen.queryByTestId('browser-micro-card-takeover-btn')).toBeNull();
    expect(screen.getByTestId('browser-step-micro-card').textContent).toContain('450ms');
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

  it('contains zero emoji and zero internal engineering jargon in new browser i18n strings', () => {
    const emojiPattern = /\p{Extended_Pictographic}/u;
    const jargonPattern = /远程\s*CDP|\b(?:VFS|SSOT|RAG)\b/i;

    const payloads = [
      zhChatV2.blocks.mcpTool.browserScreenshot,
      enChatV2.blocks.mcpTool.browserScreenshot,
      zhChatV2.blocks.mcpTool.browserMicroCard,
      enChatV2.blocks.mcpTool.browserMicroCard,
      zhChatV2.blocks.mcpTool.browserHandoff,
      enChatV2.blocks.mcpTool.browserHandoff,
      zhWorkbench.browser.contextMenu,
      enWorkbench.browser.contextMenu,
      zhWorkbench.browser.localAccessGrant,
      enWorkbench.browser.localAccessGrant,
      {
        saveToStudySpace: zhWorkbench.browser.saveToStudySpace,
        connectionLostBanner: zhWorkbench.browser.connectionLostBanner,
        externalBrowserHint: zhWorkbench.browser.externalBrowserHint,
        pointAndPrompt: zhWorkbench.browser.pointAndPrompt,
      },
      {
        saveToStudySpace: enWorkbench.browser.saveToStudySpace,
        connectionLostBanner: enWorkbench.browser.connectionLostBanner,
        externalBrowserHint: enWorkbench.browser.externalBrowserHint,
        pointAndPrompt: enWorkbench.browser.pointAndPrompt,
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

describe('ToolOutputView browser screenshot lightbox and handoff integration', () => {
  it('renders clickable screenshot thumbnail and opens DsDialog lightbox without raw JSON', () => {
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
        }}
      />
    );

    expect(container.querySelector('pre')).toBeNull();
    const thumbBtn = screen.getByTestId('browser-screenshot-thumbnail-btn');
    expect(thumbBtn.querySelector('img')?.getAttribute('src')).toBe('blob:mock-screenshot-preview');

    fireEvent.click(thumbBtn);
    const lightbox = screen.getByTestId('browser-screenshot-lightbox');
    expect(lightbox).toBeTruthy();
    expect(lightbox.querySelector('img')?.getAttribute('src')).toBe('blob:mock-screenshot-preview');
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
});
