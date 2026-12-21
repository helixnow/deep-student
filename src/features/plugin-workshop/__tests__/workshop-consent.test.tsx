import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { WorkshopConfirmationCard } from '../WorkshopConfirmationCard';
import { WorkshopProposalCard } from '../components/WorkshopProposalCard';
import { WorkshopCreations } from '../WorkshopCreations';
import { WorkshopComposer } from '../WorkshopComposer';
import type { WorkshopItem } from '../types';

vi.mock('react-i18next', async () => (await import('../../plugin-manager/__tests__/i18nMock')).i18nMock());

const work: WorkshopItem = {
  id: 'workshop.a', proposalId: 'p1', revision: 8, version: '1.0', name: '日历',
  phase: 'ready', capabilities: [], changes: [], trust: 'full',
};

describe('consent follows the displayed work and version', () => {
  it.each(['install', 'decline'])('does not finish a held %s click on a new revision', kind => {
    const onAction = vi.fn();
    const card = (item: WorkshopItem) => <WorkshopConfirmationCard item={item} onAction={onAction} />;
    const view = render(card(work));
    const previous = screen.getByTestId('workshop-action-' + kind);
    fireEvent.pointerDown(previous);
    view.rerender(card({ ...work, revision: 9, changes: ['新的功能'] }));
    fireEvent.pointerUp(previous);
    fireEvent.click(previous);
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('workshop-action-' + kind));
    expect(onAction).toHaveBeenCalledExactlyOnceWith(kind === 'install' ? 'confirm' : 'cancel');
  });

  it('drops an open uninstall menu if the installed version is replaced', async () => {
    const onAction = vi.fn();
    const card = (version: string, revision: number) => <WorkshopProposalCard item={{
      ...work, phase: 'installed', version, revision, installed: { phase: 'installed', version },
    }} onAction={onAction} onRepair={vi.fn()} />;
    const view = render(card('1.0', 8));
    fireEvent.click(screen.getByTestId('workshop-more'));
    const previous = await screen.findByTestId('workshop-menu-uninstall');
    view.rerender(card('1.0', 9));
    expect(previous).toBeInTheDocument();
    view.rerender(card('2.0', 10));
    expect(previous).not.toBeInTheDocument();
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('workshop-more'));
    fireEvent.click(await screen.findByTestId('workshop-menu-uninstall'));
    expect(onAction).toHaveBeenCalledExactlyOnceWith('undo');
  });

  it('does not restore a replacement version with a press on the previous history row', () => {
    const onAction = vi.fn();
    const row = (version: string) => <WorkshopCreations items={[{ ...work, phase: 'undone', version }]}
      onAction={onAction} onModify={vi.fn()} />;
    const view = render(row('1.0'));
    const previous = screen.getByRole('button', { name: '恢复' });
    fireEvent.pointerDown(previous);
    view.rerender(row('2.0'));
    fireEvent.click(previous);
    expect(onAction).not.toHaveBeenCalled();
  });

  it('returns to the decision after an error without allowing held Enter to retry', () => {
    const onAction = vi.fn();
    const card = (busy: boolean, error?: string) =>
      <WorkshopConfirmationCard item={work} busy={busy} error={error} onAction={onAction} />;
    const view = render(card(false));
    const button = screen.getByTestId('workshop-action-install');
    button.focus();
    fireEvent.click(button);
    view.rerender(card(true));
    // JSDOM ignores blur() on disabled buttons. Chromium moves focus to the document.
    const fallback = screen.getByTestId('workshop-card');
    fallback.tabIndex = -1;
    fallback.focus();
    fallback.blur();
    expect(document.body).toHaveFocus();
    view.rerender(card(false, 'WORKSHOP_CONFLICT: check again'));
    expect(button).toHaveFocus();
    expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(false);
  });

  it.each([false, true])('recovers the keyboard after failed submission unless focus moved (%s)', async moved => {
    let reject!: (error: Error) => void;
    const onSubmit = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
    render(<><WorkshopComposer workshop={{ onSubmit, onCreate: vi.fn(), onModify: vi.fn(), creations: null }} />
      <button>Elsewhere</button></>);
    const field = screen.getByTestId('workshop-request');
    const button = screen.getByTestId('workshop-submit');
    const elsewhere = screen.getByText('Elsewhere');
    fireEvent.change(field, { target: { value: '我的新功能' } });
    button.focus();
    fireEvent.click(button);
    elsewhere.focus();
    if (!moved) elsewhere.blur();
    expect(moved ? elsewhere : document.body).toHaveFocus();
    await act(async () => { reject(new Error('offline')); });
    expect(moved ? elsewhere : field).toHaveFocus();
    expect(field).toHaveValue('我的新功能');
  });
});
