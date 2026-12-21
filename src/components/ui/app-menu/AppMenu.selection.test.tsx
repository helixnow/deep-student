import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  AppMenu, AppMenuContent, AppMenuGroup, AppMenuItem, AppMenuSub,
  AppMenuSubContent, AppMenuSubTrigger, AppMenuTrigger,
} from './AppMenu';
import { AppSelect } from './AppSelect';

describe('AppMenu checked rows', () => {
  it('names the groups in AppSelect and keeps a decorative check after the current label', async () => {
    render(
      <AppSelect
        ariaLabel="字体"
        value="mono"
        groups={[
          { label: '系统字体', options: [{ value: 'default', label: '系统默认' }] },
          { label: '代码字体', options: [{ value: 'mono', label: '等宽' }] },
        ]}
      />,
    );
    fireEvent.keyDown(screen.getByRole('button', { name: '字体' }), { key: 'Enter' });
    const current = screen.getByRole('menuitem', { name: '等宽', current: true });
    await waitFor(() => expect(current).toHaveFocus());
    const label = current.querySelector('.app-menu-item-content')!;
    const slot = label.nextElementSibling!;
    expect(slot).toHaveClass('app-menu-item-check');
    const check = slot.querySelector('svg')!;
    expect(check).toHaveAttribute('width', '16');
    expect(check).toHaveAttribute('fill', 'currentColor');
    expect(check.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(screen.getByRole('group', { name: '代码字体' })).toContainElement(current);
    const other = within(screen.getByRole('group', { name: '系统字体' })).getByRole('menuitem');
    expect(other.querySelector('.app-menu-item-check')).toBeEmptyDOMElement();
    expect(other).not.toHaveAttribute('aria-current');
  });

  it('keeps caller labels and only adds a title to clipped plain text, including rows with a button', () => {
    const enter = vi.fn();
    render(
      <AppMenu open>
        <AppMenuContent>
          <AppMenuGroup label="Export" aria-label="File formats">
            <AppMenuItem onMouseEnter={enter} suffix={<button>Details</button>}>Spreadsheet</AppMenuItem>
            <AppMenuItem title="Portable document">PDF</AppMenuItem>
          </AppMenuGroup>
        </AppMenuContent>
      </AppMenu>,
    );
    const group = screen.getByRole('group', { name: 'File formats' });
    const label = within(group).getByText('Spreadsheet');
    let available = 56;
    Object.defineProperties(label, {
      scrollWidth: { value: 90 },
      clientWidth: { get: () => available },
    });
    fireEvent.mouseEnter(label);
    expect(enter).toHaveBeenCalledOnce();
    expect(label).toHaveAttribute('title', 'Spreadsheet');
    fireEvent.mouseLeave(label);
    available = 150;
    fireEvent.mouseEnter(label);
    expect(label.title).toBe('');
    const pdf = within(group).getByText('PDF');
    fireEvent.mouseEnter(pdf);
    expect(pdf).not.toHaveAttribute('title');
    expect(pdf.closest('button')).toHaveAttribute('title', 'Portable document');
  });

  it('uses checked radio semantics inside a submenu and restores the opener after selection', async () => {
    const choose = vi.fn();
    const user = userEvent.setup();
    render(
      <AppMenu>
        <AppMenuTrigger>Window</AppMenuTrigger>
        <AppMenuContent>
          <AppMenuSub>
            <AppMenuSubTrigger>Switch</AppMenuSubTrigger>
            <AppMenuSubContent>
              <AppMenuItem role="menuitemradio" checked={false} aria-checked={false}>Notes</AppMenuItem>
              <AppMenuItem role="menuitemradio" checked aria-checked onClick={choose}>Review</AppMenuItem>
            </AppMenuSubContent>
          </AppMenuSub>
        </AppMenuContent>
      </AppMenu>,
    );
    const trigger = screen.getByRole('button', { name: 'Window' });
    trigger.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('menuitem')).toHaveFocus());
    await user.keyboard('{ArrowRight}');
    const radio = screen.getByRole('menuitemradio', { checked: true, name: 'Review' });
    await waitFor(() => expect(radio).toHaveFocus());
    expect(radio).not.toHaveAttribute('aria-current');
    await user.keyboard('{Enter}');
    expect(choose).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();
  });
});
