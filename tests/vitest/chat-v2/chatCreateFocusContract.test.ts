import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('chat create focus contract', () => {
  const sessionLifecycleSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/pages/useSessionLifecycle.ts'),
    'utf-8'
  );
  const inputBarSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/components/input-bar/InputBarUI.tsx'),
    'utf-8'
  );

  it('requests chat input focus after creating or switching to the draft session', () => {
    expect(sessionLifecycleSource).toContain('dispatchChatEvent(CHAT_EVENTS.FOCUS_INPUT, { sessionId, windowId: shell?.dataset.wbWindowId, immediate: true })');
    expect(sessionLifecycleSource).toContain('focus.schedule(session.id);');
  });

  it('focuses the active session textarea when the focus event arrives', () => {
    expect(inputBarSource).toContain('addChatEventListener(CHAT_EVENTS.FOCUS_INPUT,');
    expect(inputBarSource).toContain("if (detail?.sessionId && detail.sessionId !== sessionId) {");
    expect(inputBarSource).toContain('textarea.focus({ preventScroll: true });');
  });
});
