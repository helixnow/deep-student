import * as React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import * as AppMenuModule from './AppMenu';
import * as AppMenuBarrel from './index';
import { containsButtonLikeElement, isButtonLikeElement } from './appMenuFocus';
import { buildRootMenuContentStyle } from './AppMenuContentParts';
import { isSameRootMenuPosition, isSameSubMenuPosition } from './useAppMenuPositioning';
import { isPointerMovingTowardFlyout } from './useAppMenuSubmenu';

describe('isPointerMovingTowardFlyout (hover-triangle geometry)', () => {
  const rightFlyout = { left: 200, right: 360, top: 100, bottom: 260 };

  it('detects pointer travelling inside the triangle toward a right-side flyout', () => {
    expect(
      isPointerMovingTowardFlyout(
        { clientX: 100, clientY: 140 },
        { clientX: 150, clientY: 180 },
        rightFlyout,
      ),
    ).toBe(true);
  });

  it('rejects pointer moving away from the flyout or outside the vertical corridor', () => {
    expect(
      isPointerMovingTowardFlyout(
        { clientX: 150, clientY: 140 },
        { clientX: 120, clientY: 150 },
        rightFlyout,
      ),
    ).toBe(false);
    expect(
      isPointerMovingTowardFlyout(
        { clientX: 100, clientY: 140 },
        { clientX: 150, clientY: 250 },
        rightFlyout,
      ),
    ).toBe(false);
  });

  it('handles left-flipped flyouts symmetrically', () => {
    const leftFlyout = { left: 20, right: 180, top: 100, bottom: 260 };
    expect(
      isPointerMovingTowardFlyout(
        { clientX: 260, clientY: 150 },
        { clientX: 220, clientY: 190 },
        leftFlyout,
      ),
    ).toBe(true);
    expect(
      isPointerMovingTowardFlyout(
        { clientX: 260, clientY: 150 },
        { clientX: 280, clientY: 150 },
        leftFlyout,
      ),
    ).toBe(false);
  });

  it('returns false without NaN when the previous point lies on the target edge', () => {
    expect(
      isPointerMovingTowardFlyout(
        { clientX: 360, clientY: 150 },
        { clientX: 360, clientY: 160 },
        rightFlyout,
      ),
    ).toBe(false);
  });
});

describe('appMenuFocus button-like element detection', () => {
  const CustomActionButton = React.forwardRef<HTMLButtonElement>((_, ref) => (
    <button ref={ref} type="button">Action</button>
  ));
  CustomActionButton.displayName = 'CustomActionButton';

  it('recognizes native buttons, named button components, and nested buttons', () => {
    expect(isButtonLikeElement(<button type="button">Save</button>)).toBe(true);
    expect(isButtonLikeElement(<CustomActionButton />)).toBe(true);
    expect(isButtonLikeElement(<span>Plain text</span>)).toBe(false);
    expect(isButtonLikeElement('text')).toBe(false);

    expect(
      containsButtonLikeElement(
        <div>
          <span>
            <CustomActionButton />
          </span>
        </div>,
      ),
    ).toBe(true);
    expect(containsButtonLikeElement(<div><span>No buttons</span></div>)).toBe(false);
  });
});

describe('useAppMenuPositioning equality & buildRootMenuContentStyle', () => {
  it('compares root and submenu position snapshots by all geometric fields', () => {
    const rootBase = {
      top: 100,
      left: 40,
      origin: 'top' as const,
      originX: 12,
      availableWidth: 320,
      availableHeight: 400,
      constrained: false,
      ownerZ: 1000,
    };
    expect(isSameRootMenuPosition(rootBase, { ...rootBase })).toBe(true);
    expect(isSameRootMenuPosition(rootBase, { ...rootBase, constrained: true })).toBe(false);
    expect(isSameRootMenuPosition(rootBase, { ...rootBase, ownerZ: 1001 })).toBe(false);

    const subBase = {
      left: 220,
      top: 96,
      availableHeight: 500,
      availableWidth: 300,
      overlapsTrigger: false,
      ownerZ: 1002,
    };
    expect(isSameSubMenuPosition(null, subBase)).toBe(false);
    expect(isSameSubMenuPosition(subBase, { ...subBase })).toBe(true);
    expect(isSameSubMenuPosition(subBase, { ...subBase, overlapsTrigger: true })).toBe(false);
  });

  it('caps width, emits viewport CSS variables, and honors explicit zIndex overrides', () => {
    const style = buildRootMenuContentStyle({
      position: {
        top: 88,
        left: 24,
        origin: 'bottom',
        originX: 60,
        availableWidth: 200,
        inlineLimit: 200,
        availableHeight: 240,
        constrained: true,
      },
      width: 320,
      maxHeight: 360,
      zIndex: 1200,
      style: { zIndex: 1500, maxWidth: 'none' },
    }) as Record<string, unknown>;

    expect(style.width).toBe(200);
    expect(style.maxWidth).toBe(200);
    expect(style.zIndex).toBe(1500);
    expect(style.transformOrigin).toBe('60px bottom');
    expect(style.maxHeight).toBe('min(360px, 240px)');
    expect(style['--app-menu-available-width']).toBe('200px');
    expect(style['--app-menu-available-height']).toBe('240px');
    expect(style['--radix-dropdown-menu-content-available-height']).toBe('240px');
  });
});

describe('AppMenu toggle items and public API export parity', () => {
  it('unifies click, Enter/Space, defaultPrevented, and IME handling across SwitchItem and CheckboxItem', () => {
    const onSwitch = vi.fn();
    const onCheck = vi.fn();
    render(
      <AppMenuModule.AppMenu open>
        <AppMenuModule.AppMenuContent>
          <AppMenuModule.AppMenuSwitchItem checked={false} onCheckedChange={onSwitch}>
            Auto sync
          </AppMenuModule.AppMenuSwitchItem>
          <AppMenuModule.AppMenuCheckboxItem
            checked={true}
            onCheckedChange={onCheck}
            onClick={(event) => event.preventDefault()}
          >
            Pinned
          </AppMenuModule.AppMenuCheckboxItem>
        </AppMenuModule.AppMenuContent>
      </AppMenuModule.AppMenu>,
    );

    const switchItem = screen.getByRole('menuitemcheckbox', { name: 'Auto sync' });
    fireEvent.keyDown(switchItem, { key: 'Enter', isComposing: true });
    expect(onSwitch).not.toHaveBeenCalled();
    fireEvent.keyDown(switchItem, { key: ' ' });
    expect(onSwitch).toHaveBeenCalledWith(true);

    const checkboxItem = screen.getByRole('menuitemcheckbox', { name: 'Pinned' });
    fireEvent.click(checkboxItem);
    expect(onCheck).not.toHaveBeenCalled();
    fireEvent.keyDown(checkboxItem, { key: 'Enter' });
    expect(onCheck).toHaveBeenCalledWith(false);
  });

  it('preserves displayNames and public named/namespace exports across AppMenu and index', () => {
    expect(AppMenuModule.AppMenuTrigger.displayName).toBe('AppMenuTrigger');
    expect(AppMenuModule.AppMenuItem.displayName).toBe('AppMenuItem');
    expect(AppMenuModule.AppMenuLabel.displayName).toBe('AppMenuLabel');

    expect(AppMenuModule.Root).toBe(AppMenuModule.AppMenu);
    expect(AppMenuModule.OverlayOwnerProvider).toBe(AppMenuModule.AppMenuOverlayOwnerProvider);
    expect(AppMenuModule.Trigger).toBe(AppMenuModule.AppMenuTrigger);
    expect(AppMenuModule.Content).toBe(AppMenuModule.AppMenuContent);
    expect(AppMenuModule.Item).toBe(AppMenuModule.AppMenuItem);
    expect(AppMenuModule.Sub).toBe(AppMenuModule.AppMenuSub);
    expect(AppMenuModule.SubTrigger).toBe(AppMenuModule.AppMenuSubTrigger);
    expect(AppMenuModule.SubContent).toBe(AppMenuModule.AppMenuSubContent);

    expect(AppMenuBarrel.AppMenu).toBe(AppMenuModule.AppMenu);
    expect(AppMenuBarrel.Root).toBe(AppMenuModule.AppMenu);
    expect(AppMenuBarrel.CheckboxItem).toBe(AppMenuModule.AppMenuCheckboxItem);
    expect(AppMenuBarrel.SubContent).toBe(AppMenuModule.AppMenuSubContent);
  });
});
