import path from 'node:path';
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import zhChat from '@/locales/zh-CN/chatV2.json';
import enChat from '@/locales/en-US/chatV2.json';
import zhCommon from '@/locales/zh-CN/common.json';
import enCommon from '@/locales/en-US/common.json';
import { ProjectKnowledgeDagDrawer, ProjectKnowledgeDagStore } from '../ProjectKnowledgeDagDrawer';
import FlowTokenDefaultCodeStub from '../renderers/FlowTokenDefaultCodeStub';

vi.mock('react-i18next', () => vi.importActual(
  path.resolve(process.cwd(), 'node_modules/react-i18next/dist/es/index.js'),
));

const language = createInstance();
await language.init({
  lng: 'en-US',
  fallbackLng: false,
  resources: {
    'zh-CN': { chatV2: zhChat, common: zhCommon },
    'en-US': { chatV2: enChat, common: enCommon },
  },
  interpolation: { escapeValue: false },
});

function renderChat(children: React.ReactNode) {
  return render(<I18nextProvider i18n={language}>{children}</I18nextProvider>);
}

describe('Chat action labels', () => {
  beforeEach(async () => { await language.changeLanguage('en-US'); });
  afterEach(() => cleanup());

  it('formats dependencies and keeps task completion when the language changes', async () => {
    const store = new ProjectKnowledgeDagStore();
    const plan = store.savePlan({ body: '# Revision' });
    const a = store.saveTodo({ body: 'A & B', planId: plan.id });
    const b = store.saveTodo({ body: 'C', planId: plan.id });
    store.saveTodo({ body: 'D', planId: plan.id, dependsOn: [a.id, b.id] });
    renderChat(<ProjectKnowledgeDagDrawer store={store} />);

    expect(screen.getByText('3 steps')).toBeVisible();
    expect(screen.getByText('Add a task checklist under ## Steps in the plan.')).toBeVisible();
    expect(screen.getByText('Waiting for: A & B, C')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Toggle task: D' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Toggle task: A & B' }));
    await act(async () => { await language.changeLanguage('zh-CN'); });
    expect(screen.getByRole('button', { name: '勾选任务：A & B', pressed: true })).toBeVisible();
    expect(screen.getByText('等待前置：C')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '勾选任务：C' }));
    expect(screen.getByRole('button', { name: '勾选任务：D' })).toBeEnabled();
  });

  it('distinguishes validation from stale notes and re-translates feedback without losing edits', async () => {
    const store = new ProjectKnowledgeDagStore();
    const note = store.saveNote({ body: 'Original' });
    renderChat(<ProjectKnowledgeDagDrawer store={store} />);
    expect(screen.getByText('1 note')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Edit note' }));
    const editor = screen.getByRole('textbox', { name: `Edit note ${note.id}` });
    const save = screen.getByRole('button', { name: 'Save changes' });
    fireEvent.change(editor, { target: { value: ' ' } });
    fireEvent.click(save);
    expect(screen.getByRole('alert')).toHaveTextContent('Enter some text before saving.');
    expect(screen.queryByRole('button', { name: 'Reload latest version' })).toBeNull();
    fireEvent.change(editor, { target: { value: 'x'.repeat(3001) } });
    fireEvent.click(save);
    expect(screen.getByRole('alert')).toHaveTextContent('3000 characters');

    fireEvent.change(editor, { target: { value: 'Local draft' } });
    act(() => { store.saveNote({ id: note.id, body: 'Updated' }); });
    fireEvent.click(save);
    expect(screen.getByRole('alert')).toHaveTextContent('This note has changed.');
    await act(async () => { await language.changeLanguage('zh-CN'); });
    expect(editor).toHaveValue('Local draft');
    expect(screen.getByRole('alert')).toHaveTextContent('正文已变更，请重新读取后再保存');
    fireEvent.click(screen.getByRole('button', { name: '重新读取最新内容' }));
    expect(editor).toHaveValue('Updated');
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    expect(screen.getByRole('status')).toHaveTextContent('笔记已保存');
    await act(async () => { await language.changeLanguage('en-US'); });
    expect(screen.getByRole('status')).toHaveTextContent('Note saved');
  });

  describe('fenced code clipboard feedback', () => {
    const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    function renderCode(writeText?: (text: string) => Promise<void>) {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: writeText ? { writeText } : undefined,
      });
      return renderChat(<FlowTokenDefaultCodeStub className="language-text">hello</FlowTokenDefaultCodeStub>);
    }

    afterEach(() => {
      if (previous) Object.defineProperty(navigator, 'clipboard', previous);
      else Reflect.deleteProperty(navigator, 'clipboard');
      vi.useRealTimers();
    });

    it('reports success only after writing and keeps feedback localized', async () => {
      let finish!: () => void;
      const writeText = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
      renderCode(writeText);
      fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
      expect(writeText).toHaveBeenCalledWith('hello');
      expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull();
      await act(async () => { finish(); });
      expect(screen.getByRole('button', { name: 'Copied' })).toBeVisible();
      await act(async () => { await language.changeLanguage('zh-CN'); });
      expect(screen.getByRole('button', { name: '已复制' })).toBeVisible();
    });

    it.each(['unavailable', 'denied'])('offers a retry when the clipboard is %s', async (reason) => {
      const denied = vi.fn().mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
      renderCode(reason === 'denied' ? denied : undefined);
      const button = screen.getByRole('button', { name: 'Copy code' });
      await act(async () => { fireEvent.click(button); });
      expect(button).toHaveAccessibleName('Copy code');
      expect(screen.getByRole('status')).toHaveTextContent('Copy failed, please try again');
      await act(async () => { await language.changeLanguage('zh-CN'); });
      expect(screen.getByRole('status')).toHaveTextContent('复制失败，请重试');
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
      await act(async () => { fireEvent.click(button); });
      expect(button).toHaveAccessibleName('已复制');
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('does not schedule feedback for a write that settles after unmount', async () => {
      vi.useFakeTimers();
      let finish!: () => void;
      const { unmount } = renderCode(() => new Promise<void>((resolve) => { finish = resolve; }));
      fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
      unmount();
      const before = vi.getTimerCount();
      await act(async () => { finish(); });
      expect(vi.getTimerCount()).toBe(before);
    });
  });
});
