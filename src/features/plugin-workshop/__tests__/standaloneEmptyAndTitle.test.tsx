import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { createWorkshopIntegration } from '../integration';
import {
  getRememberedWorkshopSessionTitle,
  openWorkshopSession,
  WORKSHOP_SESSION_TITLE_READY_EVENT,
} from '../session';
import type { WorkshopAdapter } from '../types';

vi.mock('react-i18next', async () => (await import('../../plugin-manager/__tests__/i18nMock')).i18nMock());

describe('Standalone Plugin Workshop empty state and session title sync', () => {
  it('renders standalone empty state copy without referencing plugin manager openers', async () => {
    const adapter: WorkshopAdapter = {
      list: vi.fn().mockResolvedValue([]),
      get: vi.fn(),
      act: vi.fn(),
      subscribe: vi.fn(() => vi.fn()),
    };
    const sessions = {
      bindSession: vi.fn().mockResolvedValue(undefined),
      create: vi.fn().mockResolvedValue({ id: 'ws-1' }),
      activateSkill: vi.fn().mockResolvedValue(true),
      navigate: vi.fn(),
    };
    const integration = createWorkshopIntegration({ adapter, sessions, reportError: vi.fn() });

    render(integration.workshop.allCreations);

    expect(await screen.findByText(/在上方输入框描述你想增加或修改的功能/)).toBeInTheDocument();
    expect(screen.queryByText(/做一个新的/)).not.toBeInTheDocument();
  });

  it('remembers and broadcasts the resolved title when opening a workshop session', async () => {
    const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
    try {
      const port = {
        bindSession: vi.fn().mockResolvedValue(undefined),
        create: vi.fn().mockResolvedValue({ id: 'ws-title-sync-1' }),
        activateSkill: vi.fn().mockResolvedValue(true),
        navigate: vi.fn(),
      };
      const sessionId = await openWorkshopSession(port);
      expect(sessionId).toBe('ws-title-sync-1');
      expect(getRememberedWorkshopSessionTitle('ws-title-sync-1')).toBeTruthy();
      const dispatched = dispatchSpy.mock.calls
        .map(([event]) => event)
        .filter((event): event is CustomEvent<{ sessionId?: string; title?: string }> =>
          event.type === WORKSHOP_SESSION_TITLE_READY_EVENT,
        )
        .map((event) => event.detail);
      expect(dispatched).toEqual([
        expect.objectContaining({
          sessionId: 'ws-title-sync-1',
          title: getRememberedWorkshopSessionTitle('ws-title-sync-1'),
        }),
      ]);
    } finally {
      dispatchSpy.mockRestore();
    }
  });
});
