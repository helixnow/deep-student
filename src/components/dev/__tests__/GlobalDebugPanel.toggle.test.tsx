import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DevMobileRecoveryFab } from '@/dev/DevMobileRecoveryFab';
import GlobalDebugPanel from '../GlobalDebugPanel';

vi.mock('../../../utils/emitDebug', () => ({ getDebugEnabled: () => true }));
vi.mock('../../../debug-panel/DebugPanelHost', () => ({
  default: ({ visible }: { visible: boolean }) => visible ? <div data-testid="debug-panel-host" /> : null,
}));

const preference = 'dstu-debug-floating-toggle';
afterEach(() => {
  cleanup();
  localStorage.removeItem(preference);
  localStorage.removeItem('dstu-dev-mobile-recovery');
});

it('keeps the floating launcher out of the app by default and opens with the shortcut', () => {
  render(<GlobalDebugPanel />);
  expect(document.querySelector('.dstu-dbg-toggle')).toBeNull();
  fireEvent.keyDown(window, { key: 'D', ctrlKey: true, shiftKey: true });
  expect(screen.getByTestId('debug-panel-host')).toBeInTheDocument();
});

it('renders the launcher after an explicit local preference', () => {
  localStorage.setItem(preference, 'true');
  render(<GlobalDebugPanel />);
  expect(document.querySelector('.dstu-dbg-toggle')).toBeInTheDocument();
});

it('keeps mobile recovery controls hidden until explicitly enabled', () => {
  const { rerender } = render(<DevMobileRecoveryFab />);
  expect(document.querySelector('[data-dev-mobile-recovery]')).toBeNull();
  localStorage.setItem('dstu-dev-mobile-recovery', 'true');
  rerender(<DevMobileRecoveryFab />);
  expect(document.querySelector('[data-dev-mobile-recovery]')).toBeInTheDocument();
});
