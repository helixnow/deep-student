import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { vi, it, expect, afterEach } from 'vitest';
import { globalSessionDraftLru } from '../composerDraftAndPaste';
import { InputBarV2 } from '@/features/chat/components/input-bar/InputBarV2';
import { createChatStore } from '@/features/chat/core/store/createChatStore';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/features/chat/readiness/readinessGate', () => ({
  keepsTurnsWithoutChatModel: () => false,
  resolveChatReadiness: async () => ({ ok: true }),
  triggerOpenSettingsModels: vi.fn(),
}));
vi.mock('@/hooks/usePdfProcessingProgress', () => ({ usePdfProcessingProgress: () => {} }));
vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({ isDragging: false, dropZoneProps: {} }),
}));
vi.mock('@/components/layout/MobileLayoutContext', () => ({
  useMobileLayoutSafe: () => ({ isMobile: false, isFullscreenContent: false }),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => [], convertFileSrc: (s: string) => s }));
vi.mock('@/contexts/DialogControlContext', () => ({
  useDialogControl: () => ({
    availableMcpServers: [],
    selectedMcpServers: [],
    setSelectedMcpServers: vi.fn(),
  }),
}));
vi.mock('@/features/chat/skills/hooks/useLoadedSkills', () => ({
  useLoadedSkills: () => ({ loadedSkillIds: new Set<string>() }),
}));

const models = [
  {
    id: 'local-test-model',
    model: 'local-test-model',
    name: 'Local test model',
    vendorId: 'local',
    vendorName: 'Local',
  },
];
const tick = async (ms = 1) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
const newStore = (sessionId: string) => {
  const s = createChatStore(sessionId);
  s.setState({
    isDataLoaded: true,
    sessionStatus: 'idle',
    chatParams: { ...s.getState().chatParams, modelId: models[0].id },
  });
  return s;
};
const ui = (store: ReturnType<typeof createChatStore>) =>
  render(<InputBarV2 store={store} availableModels={models} />);
const input = () => screen.getByTestId('input-bar-v2-textarea');
const setText = (value: string) => fireEvent.change(input(), { target: { value } });
const click = async (id: string) => {
  fireEvent.click(screen.getByTestId(id));
  await tick();
};
afterEach(() => {
  cleanup();
  globalSessionDraftLru.clear();
  sessionStorage.clear();
});

it('lets another session send during a pending submission and isolates late failures', async () => {
  const first = newStore('delivery-first');
  const second = newStore('delivery-second');
  let rejectFirst!: (error: Error) => void;
  const firstSend = vi.fn(() => new Promise<void>((_, reject) => { rejectFirst = reject; }));
  const secondSend = vi.fn(async () => {});
  first.getState().setSendCallback(firstSend);
  second.getState().setSendCallback(secondSend);
  const view = ui(first);
  setText('first question');
  await click('btn-send');
  expect(firstSend).toHaveBeenCalledOnce();
  view.rerender(<InputBarV2 store={second} availableModels={models} />);
  setText('second question');
  await click('btn-send');
  const sentBeforeFailure = secondSend.mock.calls.length;
  setText('my next draft');
  await act(async () => { rejectFirst(new Error('first session offline')); });
  expect(sentBeforeFailure).toBe(1);
  expect(second.getState().inputValue).toBe('my next draft');
  expect(first.getState().unsentDrafts).toMatchObject([{ content: 'first question' }]);
  expect(second.getState().unsentDrafts).toHaveLength(0);
});
