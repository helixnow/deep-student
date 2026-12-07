import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { createStore } from 'zustand/vanilla';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import type { ChatStore } from '../../../core/types';
import type { AttachmentMeta } from '../../../core/types/common';
import {
  __resetBrowserChatHandoffForTests,
  enqueueBrowserChatHandoff,
  peekPendingBrowserChatHandoffs,
} from '@/shared/browserChatHandoff';
import {
  BROWSER_CONTEXT_MENU_ASK_AI_EVENT,
  BROWSER_POINT_PROMPT_SELECTED_EVENT,
  useBrowserInputBridge,
} from '../useBrowserInputBridge';

afterEach(() => {
  cleanup();
  __resetBrowserChatHandoffForTests();
});

function Harness({
  sessionId,
  initialInput = '',
  onAttachment,
  onInputChange,
}: {
  sessionId: string;
  initialInput?: string;
  onAttachment: (att: AttachmentMeta) => void;
  onInputChange: (val: string) => void;
}) {
  const store = React.useMemo(
    () =>
      createStore<ChatStore>(() => ({
        sessionId,
        inputValue: initialInput,
      } as unknown as ChatStore)),
    [initialInput, sessionId],
  );

  useBrowserInputBridge({
    sessionId,
    store,
    addAttachment: onAttachment,
    setInputValue: (val) => {
      store.setState({ inputValue: val } as Partial<ChatStore>);
      onInputChange(val);
    },
  });

  return null;
}

describe('useBrowserInputBridge', () => {
  it('converts browser:point-prompt-selected into an image attachment, consumes rich region fields, focuses input, and acknowledges', () => {
    const attachments: AttachmentMeta[] = [];
    const inputs: string[] = [];
    const acknowledge = vi.fn();
    const focusListener = vi.fn();
    const disposeFocus = registerEventEntries([
      { target: 'window', type: 'CHAT_V2_FOCUS_INPUT', listener: focusListener },
    ]);

    render(
      <Harness
        sessionId="sess-1"
        initialInput="请解释这个公式"
        onAttachment={(att) => attachments.push(att)}
        onInputChange={(val) => inputs.push(val)}
      />
    );

    act(() => {
      window.dispatchEvent(
        new CustomEvent(BROWSER_POINT_PROMPT_SELECTED_EVENT, {
          detail: {
            kind: 'region',
            sessionId: 'bs_browser_99',
            pageTitle: 'Attention Is All You Need',
            pageUrl: 'https://arxiv.org/abs/1706.03762',
            imageDataUrl: 'data:image/png;base64,QUFBQQ==',
            semanticMarkdown: 'Scaled Dot-Product Attention computes weighted values.',
            rawTexList: ['\\text{Attention}(Q,K,V)=\\text{softmax}(QK^T/\\sqrt{d_k})V'],
            codeBlocks: ['def attention(q, k, v):\n    return q @ k.T'],
            nodeSummary: 'Equation (1) in Section 3.2',
            acknowledge,
          },
        }),
      );
    });

    disposeFocus();

    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      type: 'image',
      resourceType: 'image',
      mimeType: 'image/png',
      status: 'ready',
      previewUrl: 'data:image/png;base64,QUFBQQ==',
      injectModes: { image: ['image'] },
    });
    expect(attachments[0].name).toBe('Attention-Is-All-You-Need.png');
    const latestDraft = inputs[inputs.length - 1];
    expect(latestDraft).toContain('请解释这个公式');
    expect(latestDraft).toContain('> Scaled Dot-Product Attention computes weighted values.');
    expect(latestDraft).toContain('> Equation (1) in Section 3.2');
    expect(latestDraft).toContain('$$\\text{Attention}(Q,K,V)=\\text{softmax}(QK^T/\\sqrt{d_k})V$$');
    expect(latestDraft).toContain('```\ndef attention(q, k, v):\n    return q @ k.T\n```');
    expect(latestDraft).toContain('[Attention Is All You Need](https://arxiv.org/abs/1706.03762)');
    expect(acknowledge).toHaveBeenCalledWith(true);
    expect(focusListener).toHaveBeenCalledTimes(1);
  });

  it('fills quoted selection and source URL on browser:context-menu-ask-ai even when browser sessionId differs from chat sessionId (P0-6)', () => {
    const attachments: AttachmentMeta[] = [];
    const inputs: string[] = [];
    const acknowledge = vi.fn();
    const focusListener = vi.fn();
    const disposeFocus = registerEventEntries([
      { target: 'window', type: 'CHAT_V2_FOCUS_INPUT', listener: focusListener },
    ]);

    render(
      <Harness
        sessionId="chat-sess-2"
        onAttachment={(att) => attachments.push(att)}
        onInputChange={(val) => inputs.push(val)}
      />
    );

    act(() => {
      window.dispatchEvent(
        new CustomEvent(BROWSER_CONTEXT_MENU_ASK_AI_EVENT, {
          detail: {
            sessionId: 'bs_browser_session_1',
            selectionMarkdown: 'Self-attention relates different positions of a single sequence.',
            title: 'Transformer Paper',
            url: 'https://example.edu/paper',
            acknowledge,
          },
        }),
      );
    });

    disposeFocus();

    expect(attachments).toHaveLength(0);
    expect(inputs[0]).toBe(
      '> Self-attention relates different positions of a single sequence.\n\n[Transformer Paper](https://example.edu/paper)',
    );
    expect(acknowledge).toHaveBeenCalledWith(true);
    expect(focusListener).toHaveBeenCalledTimes(1);
  });

  it('ignores events targeting a different chatSessionId or already acknowledged', () => {
    const attachments: AttachmentMeta[] = [];
    const inputs: string[] = [];
    const acknowledge = vi.fn();

    render(
      <Harness
        sessionId="sess-a"
        onAttachment={(att) => attachments.push(att)}
        onInputChange={(val) => inputs.push(val)}
      />
    );

    act(() => {
      window.dispatchEvent(
        new CustomEvent(BROWSER_POINT_PROMPT_SELECTED_EVENT, {
          detail: {
            chatSessionId: 'sess-other',
            imageDataUrl: 'data:image/png;base64,QUFBQQ==',
            acknowledge,
          },
        }),
      );
      window.dispatchEvent(
        new CustomEvent(BROWSER_POINT_PROMPT_SELECTED_EVENT, {
          detail: {
            acknowledged: true,
            imageDataUrl: 'data:image/png;base64,QUFBQQ==',
            acknowledge,
          },
        }),
      );
    });

    expect(attachments).toHaveLength(0);
    expect(inputs).toHaveLength(0);
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('drains cold-start queued point_prompt and context_menu handoffs idempotently on mount without duplicate replay', () => {
    __resetBrowserChatHandoffForTests();
    const consumedCallback = vi.fn();

    enqueueBrowserChatHandoff({
      kind: 'point_prompt',
      selectionKind: 'region',
      pageUrl: 'https://arxiv.org/abs/1706.03762',
      pageTitle: 'Attention Paper',
      rect: { x: 10, y: 20, width: 120, height: 60 },
      imageDataUrl: 'data:image/webp;base64,UklGRg==',
      viewportWidth: 1280,
      viewportHeight: 720,
      capturedAt: '2026-12-06T00:00:00.000Z',
      semanticMarkdown: '$$Q K^T / \\sqrt{d_k}$$',
      onConsumed: consumedCallback,
    });
    enqueueBrowserChatHandoff({
      kind: 'context_menu',
      action: 'translate',
      selectionText: 'Multi-Head Attention runs several attention layers in parallel.',
      pageUrl: 'https://arxiv.org/abs/1706.03762',
      pageTitle: 'Attention Paper',
    });

    expect(peekPendingBrowserChatHandoffs()).toHaveLength(2);

    const attachments: AttachmentMeta[] = [];
    const inputs: string[] = [];
    const { unmount } = render(
      <Harness
        sessionId="cold-start-sess"
        onAttachment={(att) => attachments.push(att)}
        onInputChange={(val) => inputs.push(val)}
      />,
    );

    expect(consumedCallback).toHaveBeenCalledTimes(1);
    expect(attachments).toHaveLength(1);
    expect(attachments[0].previewUrl).toBe('data:image/webp;base64,UklGRg==');
    const latestDraft = inputs[inputs.length - 1];
    expect(latestDraft).toContain('$$Q K^T / \\sqrt{d_k}$$');
    expect(latestDraft).toContain('> Multi-Head Attention runs several attention layers in parallel.');
    expect(peekPendingBrowserChatHandoffs()).toHaveLength(0);

    // Remounting MUST NOT re-consume already drained handoffs
    unmount();
    render(
      <Harness
        sessionId="cold-start-sess"
        onAttachment={(att) => attachments.push(att)}
        onInputChange={(val) => inputs.push(val)}
      />,
    );
    expect(attachments).toHaveLength(1);
  });
});
