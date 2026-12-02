import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WorkbenchSidebarRow, WorkbenchSidebarRowLabel } from '@/features/workbench/components/sidebar';
import { SessionGroupActions } from '../SessionGroupActions';
import type { SessionGroup } from '../../types/group';

const group: SessionGroup = {
  id: 'group-1',
  name: 'Chemistry',
  description: 'Science group',
  icon: 'flask',
  color: undefined,
  systemPrompt: undefined,
  defaultSkillIds: [],
  pinnedResourceIds: [],
  workspaceId: undefined,
  defaultRuntimeRootId: undefined,
  preferredProjectRootPath: undefined,
  sortOrder: 0,
  persistStatus: 'active',
  createdAt: '2026-04-06T00:00:00.000Z',
  updatedAt: '2026-04-06T00:00:00.000Z',
};

const labels = {
  groupActions: 'Group actions',
  newSession: 'New session',
  newSessionInGroup: 'New session in {{groupName}}',
  pinGroup: 'Pin group',
  unpinGroup: 'Unpin group',
  renameGroup: 'Rename group',
  editGroup: 'Edit group',
  archiveGroup: 'Archive group',
};

function renderHarness(pin?: { isPinned: boolean; onTogglePinGroup: (group: SessionGroup, pinned: boolean) => void }) {
  const onCreateSession = vi.fn();
  const onRenameGroup = vi.fn();
  const onEditGroup = vi.fn();
  const onArchiveGroup = vi.fn();

  render(
    <SessionGroupActions
      group={group}
      labels={labels}
      isPinned={pin?.isPinned}
      onTogglePinGroup={pin?.onTogglePinGroup}
      onCreateSession={onCreateSession}
      onRenameGroup={onRenameGroup}
      onEditGroup={onEditGroup}
      onArchiveGroup={onArchiveGroup}
    >
      {({ quickAction, onContextMenu }) => (
        <div data-testid="group-header" onContextMenu={onContextMenu}>
          <span>{group.name}</span>
          {quickAction}
        </div>
      )}
    </SessionGroupActions>
  );

  return { onCreateSession, onRenameGroup, onEditGroup, onArchiveGroup };
}

describe('SessionGroupActions', () => {
  it('keeps group quick actions hidden until the group row is hovered/focused', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/features/chat/pages/SessionGroupActions.tsx'), 'utf-8');
    const quickAction = source.match(/const quickAction = \([\s\S]*?\n\s*\);/m)?.[0] ?? '';

    expect(quickAction).toContain('className="flex items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover/sidebar-section:opacity-100 group-focus-within/sidebar-section:opacity-100 [@media(pointer:coarse)]:opacity-100 data-[menu-open=true]:opacity-100"');
  });

  it('uses the study compose icon for grouped new session quick actions', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/features/chat/pages/SessionGroupActions.tsx'), 'utf-8');
    const newSessionButton = source.match(
      /aria-label=\{newSessionInGroupLabel\}[\s\S]*?<\/DsButton>/
    )?.[0] ?? '';

    expect(source).toContain("import { CommonTooltip } from '@/components/shared/CommonTooltip';");
    expect(source).toContain('const newSessionInGroupLabel = labels.newSessionInGroup.replace(/\\{\\{\\s*groupName\\s*\\}\\}/g, group.name);');
    expect(source).toContain('StudyComposeIcon');
    expect(source).toContain('<CommonTooltip content={newSessionInGroupLabel} position="right">');
    expect(newSessionButton).toContain('<StudyComposeIcon className="w-3.5 h-3.5" />');
    expect(newSessionButton).not.toContain('<Plus className="w-3.5 h-3.5" />');
    expect(newSessionButton).not.toContain('title={labels.newSession}');
  });

  it('keeps quick-action hover states transparent and color-only', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/features/chat/pages/SessionGroupActions.tsx'), 'utf-8');

    expect(source).toContain('hover:bg-transparent hover:text-[color:var(--shell-navigation-foreground)]');
    expect(source).toContain('active:bg-transparent active:text-[color:var(--shell-navigation-foreground)]');
    expect(source).toContain('!rounded-none');
  });

  it('uses the group-aware new session label for accessibility without native title', () => {
    renderHarness();

    const button = screen.getByRole('button', { name: 'New session in Chemistry' });

    expect(button).toBeInTheDocument();
    expect(button).not.toHaveAttribute('title');
  });

  it('shows the menu items from the ellipsis trigger', async () => {
    renderHarness();

    fireEvent.click(screen.getByRole('button', { name: labels.groupActions }));

    expect(await screen.findByRole('menuitem', { name: labels.renameGroup })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: labels.editGroup })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: labels.archiveGroup })).toBeInTheDocument();
  });

  it('labels the pin item from the caller and toggles to the opposite state', async () => {
    const onTogglePinGroup = vi.fn();
    renderHarness({ isPinned: false, onTogglePinGroup });
    fireEvent.click(screen.getByRole('button', { name: labels.groupActions }));
    fireEvent.click(await screen.findByRole('menuitem', { name: labels.pinGroup }));
    expect(onTogglePinGroup).toHaveBeenCalledWith(group, true);
    cleanup();

    renderHarness({ isPinned: true, onTogglePinGroup });
    fireEvent.click(screen.getByRole('button', { name: labels.groupActions }));
    fireEvent.click(await screen.findByRole('menuitem', { name: labels.unpinGroup }));
    expect(onTogglePinGroup).toHaveBeenLastCalledWith(group, false);
  });

  it('has no pin item when the caller cannot pin', async () => {
    renderHarness();
    fireEvent.click(screen.getByRole('button', { name: labels.groupActions }));
    await screen.findByRole('menuitem', { name: labels.renameGroup });
    expect(screen.queryByRole('menuitem', { name: labels.pinGroup })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: labels.unpinGroup })).not.toBeInTheDocument();
  });

  it('opens the same menu on right click', async () => {
    renderHarness();

    fireEvent.contextMenu(screen.getByTestId('group-header'));

    expect(await screen.findByRole('menuitem', { name: labels.renameGroup })).toBeInTheDocument();
  });

  it('calls the expected callbacks', async () => {
    const { onCreateSession, onRenameGroup, onEditGroup, onArchiveGroup } = renderHarness();

    fireEvent.click(screen.getByRole('button', { name: 'New session in Chemistry' }));
    expect(onCreateSession).toHaveBeenCalledWith(group.id);

    fireEvent.click(screen.getByRole('button', { name: labels.groupActions }));
    fireEvent.click(await screen.findByRole('menuitem', { name: labels.renameGroup }));
    expect(onRenameGroup).toHaveBeenCalledWith(group);

    fireEvent.click(screen.getByRole('button', { name: labels.groupActions }));
    fireEvent.click(await screen.findByRole('menuitem', { name: labels.editGroup }));
    expect(onEditGroup).toHaveBeenCalledWith(group);

    fireEvent.click(screen.getByRole('button', { name: labels.groupActions }));
    fireEvent.click(await screen.findByRole('menuitem', { name: labels.archiveGroup }));
    expect(onArchiveGroup).toHaveBeenCalledWith(group);
  });

  it('mounts group quick actions as a sibling of SidebarRow with zero nested buttons and no click-bubbling to row toggle', async () => {
    const modernSidebarSource = readFileSync(
      resolve(process.cwd(), 'src/components/ModernSidebar.tsx'),
      'utf-8',
    );
    expect(modernSidebarSource).toContain('space-countdown-${group.id}');
    expect(modernSidebarSource).not.toMatch(/rightSlot=\{\s*<span data-sidebar-row-actions/);

    const onRowClick = vi.fn();
    const onEditGroup = vi.fn();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { container } = render(
        <SessionGroupActions
          group={group}
          labels={labels}
          onCreateSession={vi.fn()}
          onRenameGroup={vi.fn()}
          onEditGroup={onEditGroup}
          onArchiveGroup={vi.fn()}
        >
          {({ quickAction, onContextMenu, menuOpen }) => (
            <div className="group/sidebar-section relative" data-menu-open={menuOpen ? 'true' : 'false'}>
              <WorkbenchSidebarRow
                rowType="nav"
                onClick={onRowClick}
                onContextMenu={onContextMenu}
                aria-label={group.name}
                rightSlot={<span data-testid={`space-countdown-${group.id}`}>D-18</span>}
              >
                <WorkbenchSidebarRowLabel>{group.name}</WorkbenchSidebarRowLabel>
              </WorkbenchSidebarRow>
              <div data-sidebar-row-actions>{quickAction}</div>
            </div>
          )}
        </SessionGroupActions>,
      );

      expect(container.querySelectorAll('button button')).toHaveLength(0);
      expect(screen.getByTestId(`space-countdown-${group.id}`)).toHaveTextContent('D-18');

      fireEvent.click(screen.getByRole('button', { name: labels.groupActions }));
      fireEvent.click(await screen.findByRole('menuitem', { name: labels.editGroup }));

      expect(onEditGroup).toHaveBeenCalledWith(group);
      expect(onRowClick).not.toHaveBeenCalled();
      const domNestingWarnings = consoleErrorSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === 'string' && arg.includes('validateDOMNesting')),
      );
      expect(domNestingWarnings).toHaveLength(0);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
