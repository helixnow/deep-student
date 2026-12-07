import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { createStore } from 'zustand/vanilla';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import type { ChatStore } from '../../../core/types';
import type { AttachmentMeta } from '../../../core/types/common';
import {
  BROWSER_CONTEXT_MENU_ASK_AI_EVENT,
  BROWSER_POINT_PROMPT_SELECTED_EVENT,
  useBrowserInputBridge,
} from '../useBrowserInputBridge';

afterEach(() => cleanup());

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
  it('converts browser:point-prompt-selected into an image attachment, appends source, focuses input, and acknowledges', () => {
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
            pageTitle: 'Attention Is All You Need',
            pageUrl: 'https://arxiv.org/abs/1706.03762',
            imageDataUrl: 'data:image/png;base64,QUFBQQ==',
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
    expect(inputs[inputs.length - 1]).toContain('请解释这个公式');
    expect(inputs[inputs.length - 1]).toContain('[Attention Is All You Need](https://arxiv.org/abs/1706.03762)');
    expect(acknowledge).toHaveBeenCalledWith(true);
    expect(focusListener).toHaveBeenCalledTimes(1);
  });

  it('fills quoted selection and source URL on browser:context-menu-ask-ai and focuses input', () => {
    const attachments: AttachmentMeta[] = [];
    const inputs: string[] = [];
    const acknowledge = vi.fn();
    const focusListener = vi.fn();
    const disposeFocus = registerEventEntries([
      { target: 'window', type: 'CHAT_V2_FOCUS_INPUT', listener: focusListener },
    ]);

    render(
      <Harness
        sessionId="sess-2"
        onAttachment={(att) => attachments.push(att)}
        onInputChange={(val) => inputs.push(val)}
      />
    );

    act(() => {
      window.dispatchEvent(
        new CustomEvent(BROWSER_CONTEXT_MENU_ASK_AI_EVENT, {
          detail: {
            selectionText: 'Self-attention relates different positions of a single sequence.',
            pageTitle: 'Transformer Paper',
            pageUrl: 'https://example.edu/paper',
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

  it('ignores events targeting a different sessionId or already acknowledged', () => {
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
            sessionId: 'sess-other',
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
});
