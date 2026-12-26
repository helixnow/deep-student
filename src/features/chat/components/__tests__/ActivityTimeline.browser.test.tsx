import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ActivityTimeline, ActivityTimelineWithStore } from '../ActivityTimeline/ActivityTimeline';
import * as blocksDigest from '../agent-task/blocksDigest';
import { createChatStore } from '../../core/store/createChatStore';
import type { Block } from '../../core/types/block';

const mockTakeOver = vi.fn().mockResolvedValue(undefined);
const mockResume = vi.fn().mockResolvedValue({ ok: true });
const mockShowWindow = vi.fn().mockResolvedValue(undefined);
const mockFocusContent = vi.fn().mockResolvedValue(undefined);
const mockLaunchWorkbenchApp = vi.fn();

vi.mock('@/features/browser', () => ({
  BROWSER_APP_TYPE_ID: 'browser',
  BROWSER_HANDBACK_RESUME_CHAT_EVENT: 'browser:handback-resume-chat',
  takeOverBrowserApi: (...args: unknown[]) => mockTakeOver(...args),
  resumeBrowserAgentControlApi: (...args: unknown[]) => mockResume(...args),
  showBrowserContentWindow: (...args: unknown[]) => mockShowWindow(...args),
  focusBrowserContentApi: (...args: unknown[]) => mockFocusContent(...args),
  useBrowserSessionStore: {
    getState: () => ({
      sessionId: null,
      pendingHandoff: null,
      userTakeover: false,
      errorMessage: null,
    }),
    subscribe: () => () => undefined,
  },
}));

vi.mock('../renderers', () => ({
  StreamingMarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

vi.mock('@/shared/workbenchHost', () => ({
  isWorkbenchHostEnabled: () => true,
  launchWorkbenchApp: (...args: unknown[]) => mockLaunchWorkbenchApp(...args),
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeToolBlock(overrides: Partial<Block> & { id: string; toolName: string }): Block {
  return {
    messageId: 'msg-1',
    type: 'mcp_tool',
    status: 'success',
    createdAt: 1000,
    startedAt: 1000,
    endedAt: 1450,
    ...overrides,
  } as Block;
}

describe('ActivityTimeline browser integration (GAP-1 & GAP-2)', () => {
  it('keeps an expanded group idle during thinking chunks and refreshes a changed middle step', () => {
    const store = createChatStore('timeline-stream');
    const steps = ['first', 'middle', 'last'].map((id) => makeToolBlock({
      id,
      toolName: 'builtin-browser_batch',
      toolInput: { actions: [{ kind: 'click', element: id }] },
    }));
    const thinking: Block = {
      id: 'thinking', type: 'thinking', messageId: 'msg-1', status: 'running', content: 'start',
    };
    const blocks = [...steps, thinking];
    store.setState({
      blocks: new Map(blocks.map((block) => [block.id, block])),
      activeBlockIds: new Set([thinking.id]),
    });
    const summarize = vi.spyOn(blocksDigest, 'summarizeBrowserToolBlock');
    render(<ActivityTimelineWithStore store={store} blockIds={blocks.map((block) => block.id)} />);
    const toggle = screen.getByTestId('browser-micro-card-expand-trigger');
    fireEvent.click(toggle);
    expect(screen.getByText(/click: middle/)).toBeInTheDocument();
    expect(summarize).toHaveBeenCalled();
    summarize.mockClear();

    for (const chunk of [' one', ' two', ' three']) {
      act(() => store.getState().updateBlockContent(thinking.id, chunk));
    }
    expect(screen.getByText('start one two three')).toBeInTheDocument();
    expect(summarize).not.toHaveBeenCalled();

    act(() => store.getState().setBlockResult('middle', { executed_steps: 4 }));
    expect(toggle).toHaveTextContent('blocks.mcpTool.browserMicroCard.stepsCount:6');
    act(() => store.getState().setBlockError('middle', 'Step failed'));
    expect(screen.getByTestId('timeline-grouped-tool-error')).toHaveTextContent('Step failed');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  it('opens a failed browser group and respects manual disclosure after recovery', () => {
    const first = makeToolBlock({ id: 'open', toolName: 'builtin-browser_open' });
    const last = makeToolBlock({ id: 'batch', toolName: 'builtin-browser_batch' });
    const failed: Block = { ...last, status: 'error', error: 'Step failed' };
    const { rerender } = render(<ActivityTimeline blocks={[first, last]} isStreaming />);
    const toggle = screen.getByTestId('browser-micro-card-expand-trigger');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    rerender(<ActivityTimeline blocks={[first, failed]} isStreaming />);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    rerender(<ActivityTimeline blocks={[first, last]} isStreaming />);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle);
    rerender(<ActivityTimeline blocks={[first, failed]} isStreaming />);
    rerender(<ActivityTimeline blocks={[first, last]} />);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  it('extracts semantic header summary for single browser_* nodes (domain, batch steps & actions, element)', () => {
    const block = makeToolBlock({
      id: 'b-batch-1',
      toolName: 'builtin-browser_batch',
      toolInput: {
        url: 'https://arxiv.org/abs/2502.12345',
        actions: [
          { kind: 'click', element: 'PDF View' },
          { kind: 'scroll', element: 'Abstract section' },
        ],
      },
      toolOutput: {
        ok: true,
        url: 'https://arxiv.org/abs/2502.12345',
        executed_steps: 2,
      },
    });

    render(<ActivityTimeline blocks={[block]} isStreaming={false} />);

    const summary = screen.getByTestId('timeline-browser-node-summary');
    expect(summary.textContent).toContain('arxiv.org');
    expect(summary.textContent).toContain('blocks.mcpTool.browserMicroCard.stepsCount:2');
    expect(summary.textContent).toContain('click: PDF View');
  });

  it('renders clickable screenshot thumbnail and opens DsDialog lightbox in expanded browser_screenshot node without raw JSON', () => {
    const screenshotBlock = makeToolBlock({
      id: 'b-shot-1',
      toolName: 'builtin-browser_screenshot',
      toolInput: {},
      toolOutput: {
        ok: true,
        action: 'screenshot',
        available: true,
        url: 'https://arxiv.org/abs/1706.03762',
        width: 1440,
        height: 900,
        annotated: true,
        image_url: 'blob:timeline-screenshot-preview',
        locator: 'shot-1.png',
      },
    });

    const { container } = render(<ActivityTimeline blocks={[screenshotBlock]} isStreaming={false} />);

    const trigger = container.querySelector('.activity-timeline-tool-trigger') as HTMLElement;
    expect(trigger).toBeTruthy();
    fireEvent.click(trigger);

    expect(screen.getByTestId('browser-screenshot-summary')).toBeTruthy();
    expect(container.textContent).not.toContain('"image_url"');

    const thumbBtn = screen.getByTestId('browser-screenshot-thumbnail-btn');
    expect(thumbBtn.querySelector('img')?.getAttribute('src')).toBe('blob:timeline-screenshot-preview');

    fireEvent.click(thumbBtn);
    const lightbox = screen.getByTestId('browser-screenshot-lightbox');
    expect(lightbox).toBeTruthy();
    expect(lightbox.querySelector('img')?.getAttribute('src')).toBe('blob:timeline-screenshot-preview');
  });

  it('never auto-collapses waiting_user browser tool even on error status and renders BrowserHandoffCard inline', () => {
    const waitingBlock = makeToolBlock({
      id: 'b-wait-1',
      toolName: 'builtin-browser_open',
      status: 'error',
      error: 'USER_TAKEOVER: Manual confirmation requested',
      toolInput: {
        url: 'https://course.example.edu',
      },
      toolOutput: {
        ok: false,
        status: 'waiting_user',
        waiting_user: true,
        handoff_id: 'ho-99',
        waiting_user_reason: {
          kind: 'browser_takeover',
          browserSessionId: 'bs-1',
          tabId: 'tab-1',
          origin: 'https://course.example.edu',
          message: 'USER_TAKEOVER: Manual confirmation requested',
        },
        chat_session_id: 'chat-1',
        message_id: 'msg-1',
        block_id: 'b-wait-1',
        tool_call_id: 'call-1',
      },
    });

    render(<ActivityTimeline blocks={[waitingBlock]} isStreaming={false} sessionId="chat-1" />);

    const handoffCard = screen.getByTestId('browser-handoff-card');
    expect(handoffCard).toBeTruthy();
    expect(handoffCard.textContent).toContain('course.example.edu');
    expect(screen.getByTestId('browser-handoff-switch-btn')).toBeTruthy();
    expect(screen.getByTestId('browser-handoff-resume-btn')).toBeTruthy();
  });

  it('groups consecutive browser_* tool calls into BrowserStepMicroCard with domain, step count, and running takeover button', async () => {
    const blocks: Block[] = [
      makeToolBlock({
        id: 'b-step-1',
        toolName: 'builtin-browser_open',
        status: 'success',
        toolInput: { url: 'https://arxiv.org/abs/1706.03762' },
        toolOutput: { ok: true, url: 'https://arxiv.org/abs/1706.03762' },
        startedAt: 1000,
        endedAt: 1500,
      }),
      makeToolBlock({
        id: 'b-step-2',
        toolName: 'builtin-browser_batch',
        status: 'running',
        toolInput: {
          url: 'https://arxiv.org/abs/1706.03762',
          element: '阅读摘要与图表',
          actions: [{ kind: 'scroll' }, { kind: 'click', element: 'BibTeX' }],
        },
        toolOutput: {
          ok: true,
          url: 'https://arxiv.org/abs/1706.03762',
          executed_steps: 2,
        },
        startedAt: 1500,
        endedAt: 2200,
      }),
    ];

    render(<ActivityTimeline blocks={blocks} isStreaming={true} />);

    const microCard = screen.getByTestId('browser-step-micro-card');
    expect(microCard.textContent).toContain('arxiv.org');
    expect(microCard.textContent).toContain('阅读摘要与图表');
    expect(microCard.textContent).toContain('blocks.mcpTool.browserMicroCard.stepsCount:3');

    const takeOverBtn = screen.getByTestId('browser-micro-card-takeover-btn');
    fireEvent.click(takeOverBtn);
    await waitFor(() => {
      expect(mockTakeOver).toHaveBeenCalledTimes(1);
      expect(mockLaunchWorkbenchApp).toHaveBeenCalledWith({ typeId: 'browser', reason: 'api' });
    });

    fireEvent.click(screen.getByTestId('browser-micro-card-expand-trigger'));
    expect(screen.getByText(/click: BibTeX/)).toBeTruthy();
  });
});
