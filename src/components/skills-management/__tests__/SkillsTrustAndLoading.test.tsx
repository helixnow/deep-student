import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const setSkillTrustOverrideMock = vi.fn();
const resolveEffectiveTrustStatusMock = vi.fn();
const isSkillDisabledMock = vi.fn();
const setSkillDisabledMock = vi.fn();

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        if (opts && typeof opts.defaultValue === 'string' && key === '__missing__') {
          return opts.defaultValue;
        }
        if (opts && typeof opts.error === 'string') {
          return `${key}:${opts.error}`;
        }
        return key;
      },
    }),
  };
});

vi.mock('@/features/chat/skills/skillTrustStorage', () => ({
  SKILL_TRUST_CHANGED_EVENT: 'SKILL_TRUST_CHANGED',
  resolveEffectiveTrustStatus: (...args: unknown[]) => resolveEffectiveTrustStatusMock(...args),
  setSkillTrustOverride: (...args: unknown[]) => setSkillTrustOverrideMock(...args),
}));

vi.mock('@/features/chat/skills/skillEnableStorage', () => ({
  SKILL_ENABLED_CHANGED_EVENT: 'skill-enabled-changed',
  isSkillDisabled: (...args: unknown[]) => isSkillDisabledMock(...args),
  setSkillDisabled: (...args: unknown[]) => setSkillDisabledMock(...args),
  isSkillUserEnabled: vi.fn(() => false),
  getSkillEnableState: vi.fn(() => 'default'),
}));

vi.mock('@/features/chat/skills/packageMetadata', () => ({
  getSkillEmbeddedToolLabels: vi.fn(() => []),
  getSkillPermissionSummary: vi.fn(() => ({ labelKey: null, detail: null })),
}));

import { showGlobalNotification } from '@/components/UnifiedNotification';
import { SkillPackageSummary } from '../SkillPackageSummary';
import { SkillsList } from '../SkillsList';
import { SkillFullscreenEditor } from '../SkillFullscreenEditor';
import { SkillEditorModal } from '../SkillEditorModal';
import type { SkillDefinition } from '@/features/chat/skills/types';

function makeCustomSkill(overrides: Partial<SkillDefinition> = {}): SkillDefinition {
  return {
    id: 'custom-demo-skill',
    name: 'Custom Demo Skill',
    description: 'Custom test skill',
    content: '# Demo',
    source: 'user',
    sourcePath: '/Users/demo/.deepstudent/skills/custom-demo-skill/SKILL.md',
    packageRoot: '/Users/demo/.deepstudent/skills/custom-demo-skill',
    trust: 'untrusted',
    ...overrides,
  } as SkillDefinition;
}

describe('S4-06 skills trust status, notifications, and loading state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveEffectiveTrustStatusMock.mockReturnValue('untrusted');
    isSkillDisabledMock.mockReturnValue(false);
  });

  it('shows trust_pending_injection when a skill is enabled but still untrusted', () => {
    render(<SkillPackageSummary skill={makeCustomSkill()} variant="card" />);
    expect(screen.getByText('skills:package.trust_pending_injection')).toBeTruthy();
  });

  it('notifies the user with error toast when trusting a skill fails', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    setSkillTrustOverrideMock.mockRejectedValueOnce(new Error('Path traversal detected'));

    render(<SkillPackageSummary skill={makeCustomSkill()} variant="editor" />);
    fireEvent.click(screen.getByRole('button', { name: 'skills:package.trust_enable' }));

    await waitFor(() => {
      expect(showGlobalNotification).toHaveBeenCalledWith(
        'error',
        'skills:package.trust_failed:Path traversal detected',
      );
    });
    consoleErrorSpy.mockRestore();
  });

  it('notifies the user with success toast when trusting a skill succeeds', async () => {
    const onTrustChanged = vi.fn();
    setSkillTrustOverrideMock.mockResolvedValueOnce(undefined);

    const skill = makeCustomSkill();
    render(<SkillPackageSummary skill={skill} variant="editor" onTrustChanged={onTrustChanged} />);
    fireEvent.click(screen.getByRole('button', { name: 'skills:package.trust_enable' }));

    await waitFor(() => {
      expect(setSkillTrustOverrideMock).toHaveBeenCalledWith('custom-demo-skill', 'trusted', skill);
      expect(onTrustChanged).toHaveBeenCalledTimes(1);
      expect(showGlobalNotification).toHaveBeenCalledWith('success', 'skills:package.trust_success');
    });
  });

  it('renders loading indicator in SkillsList when isLoading is true instead of empty state', () => {
    render(
      <SkillsList
        skills={[]}
        isLoading={true}
        selectedSkillId={null}
        onSelectSkill={vi.fn()}
        defaultSkillIds={[]}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onToggleDefault={vi.fn()}
      />,
    );

    expect(screen.getByTestId('skills-list-loading')).toBeTruthy();
    expect(screen.queryByText('skills:management.empty')).toBeNull();
  });

  it('opens permissions before trust and does not allow a pending skill as a new default', () => {
    const skill = makeCustomSkill({ location: 'project' });
    const preview = vi.fn();
    render(
      <SkillsList skills={[skill]} defaultSkillIds={[]} onSelectSkill={preview}
        onEdit={vi.fn()} onDelete={vi.fn()} onToggleDefault={vi.fn()} />
    );
    fireEvent.click(screen.getByTestId(`skill-card-trust-${skill.id}`));
    expect(preview).toHaveBeenCalledWith(skill);
    expect(setSkillTrustOverrideMock).not.toHaveBeenCalled();
    expect(screen.queryByText('skills:management.set_default')).toBeNull();
  });

  it('ignores repeated and modified E, and offers undo for a plain toggle', () => {
    const skill = makeCustomSkill({ location: 'builtin', isBuiltin: true });
    resolveEffectiveTrustStatusMock.mockReturnValue('builtin');
    const { container } = render(
      <SkillsList skills={[skill]} defaultSkillIds={[]}
        onEdit={vi.fn()} onDelete={vi.fn()} onToggleDefault={vi.fn()} />
    );
    const row = container.querySelector('[data-agent-entity]')!;
    fireEvent.keyDown(row, { key: 'e', ctrlKey: true });
    fireEvent.keyDown(row, { key: 'e', repeat: true });
    expect(setSkillDisabledMock).not.toHaveBeenCalled();
    fireEvent.keyDown(row, { key: 'e' });
    expect(setSkillDisabledMock).toHaveBeenCalledWith(skill.id, true);
    isSkillDisabledMock.mockReturnValue(true);
    vi.mocked(showGlobalNotification).mock.calls.at(-1)?.[3]?.action?.onClick();
    expect(setSkillDisabledMock).toHaveBeenLastCalledWith(skill.id, false);
  });

  it('uses set_default label on top-right default toggle without changing aria-label', () => {
    render(
      <SkillsList
        skills={[makeCustomSkill({ isBuiltin: true, source: 'builtin' })]}
        isLoading={false}
        selectedSkillId={null}
        onSelectSkill={vi.fn()}
        defaultSkillIds={[]}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onToggleDefault={vi.fn()}
      />,
    );

    expect(screen.getByText('skills:management.set_default')).toBeTruthy();
  });

  it('defines non-empty selector.loading keys in both zh-CN and en-US skills locales', async () => {
    const zhSkills = await import('@/locales/zh-CN/skills.json');
    const enSkills = await import('@/locales/en-US/skills.json');
    expect(typeof zhSkills.selector?.loading).toBe('string');
    expect(zhSkills.selector?.loading?.trim().length).toBeGreaterThan(0);
    expect(typeof enSkills.selector?.loading).toBe('string');
    expect(enSkills.selector?.loading?.trim().length).toBeGreaterThan(0);
    expect(zhSkills.selector?.loading).not.toBe('selector.loading');
    expect(enSkills.selector?.loading).not.toBe('selector.loading');
  });

  it('S4-06: hides contradictory disable toggle while untrusted, and shows enable/disable once trusted', () => {
    const skill = makeCustomSkill({ isBuiltin: false, location: 'global' });
    resolveEffectiveTrustStatusMock.mockReturnValue('untrusted');
    const { rerender } = render(
      <SkillsList
        skills={[skill]}
        isLoading={false}
        selectedSkillId={null}
        onSelectSkill={vi.fn()}
        defaultSkillIds={[]}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onToggleDefault={vi.fn()}
      />,
    );

    expect(screen.getByTestId(`skill-card-trust-${skill.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`skill-card-toggle-${skill.id}`)).toBeNull();

    resolveEffectiveTrustStatusMock.mockReturnValue('trusted');
    rerender(
      <SkillsList
        skills={[{ ...skill }]}
        isLoading={false}
        selectedSkillId={null}
        onSelectSkill={vi.fn()}
        defaultSkillIds={[]}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onToggleDefault={vi.fn()}
      />,
    );

    expect(screen.getByTestId(`skill-card-toggle-${skill.id}`)).toHaveTextContent('skills:package.disable');
  });

  it('S4-06: guards rapid double-click on trust button against firing two simultaneous toasts and auto-enables disabled skill', async () => {
    let resolveTrust!: () => void;
    setSkillTrustOverrideMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveTrust = resolve; }),
    );
    isSkillDisabledMock.mockReturnValue(true);

    const skill = makeCustomSkill({ isBuiltin: false, location: 'global' });
    render(<SkillPackageSummary skill={skill} variant="card" />);
    const trustBtn = screen.getByTestId(`skill-card-trust-${skill.id}`);

    fireEvent.click(trustBtn);
    fireEvent.click(trustBtn);

    expect(setSkillTrustOverrideMock).toHaveBeenCalledTimes(1);
    resolveTrust();

    await waitFor(() => {
      expect(setSkillDisabledMock).toHaveBeenCalledWith(skill.id, false);
      expect(showGlobalNotification).toHaveBeenCalledTimes(1);
      expect(showGlobalNotification).toHaveBeenCalledWith('success', 'skills:package.trust_success');
    });
  });

  it('uses labelled touch icons and switches the power action without opening the skill', () => {
    const match = vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
      matches: query === '(pointer: coarse)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList));
    try {
      const skill = makeCustomSkill({ id: 'sample', location: 'builtin', isBuiltin: true });
      resolveEffectiveTrustStatusMock.mockReturnValue('builtin');
      const onSelectSkill = vi.fn();
      const onToggleDefault = vi.fn();
      const props = {
        skills: [skill], defaultSkillIds: [], onSelectSkill, onToggleDefault,
        onEdit: vi.fn(), onDelete: vi.fn(),
      };
      const { rerender } = render(<SkillsList {...props} />);
      const pin = screen.getByRole('button', { name: 'skills:management.set_default' });
      expect(pin.textContent).toBe('');
      fireEvent.click(pin);
      expect(onToggleDefault).toHaveBeenCalledWith(skill);
      const power = screen.getByRole('button', { name: 'skills:package.disable' });
      expect(power.textContent).toBe('');
      expect(power.querySelector('svg')).not.toBeNull();
      fireEvent.click(power);
      expect(setSkillDisabledMock).toHaveBeenCalledWith(skill.id, true);
      isSkillDisabledMock.mockReturnValue(true);
      rerender(<SkillsList {...props} />);
      expect(screen.getByText('skills:package.disabled_badge')).toBeVisible();
      const enable = screen.getByRole('button', { name: 'skills:package.enable' });
      expect(enable.textContent).toBe('');
      fireEvent.click(enable);
      expect(setSkillDisabledMock).toHaveBeenLastCalledWith(skill.id, false);
      expect(onSelectSkill).not.toHaveBeenCalled();
    } finally {
      match.mockRestore();
    }
  });

  it('uses the pressed skill for touch actions and keeps ordinary activation separate', async () => {
    const match = vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
      matches: query === '(pointer: coarse)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList));
    try {
      const skills = [makeCustomSkill({ id: 'first' }), makeCustomSkill({ id: 'second' })];
      const onSelect = vi.fn();
      const onExport = vi.fn();
      render(
        <SkillsList skills={skills} defaultSkillIds={[]} onSelectSkill={onSelect} onExport={onExport}
          onEdit={vi.fn()} onDelete={vi.fn()} onToggleDefault={vi.fn()} />,
      );
      expect(screen.queryByTestId('skill-card-more-second')).toBeNull();
      const row = screen.getByRole('button', { name: 'skills:builtinNames.second' });
      fireEvent.touchStart(row, { touches: [{ clientX: 12, clientY: 32 }] });
      await screen.findByRole('menu');
      fireEvent.touchEnd(row);
      expect(onSelect).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('menuitem', { name: 'skills:management.export' }));
      expect(onExport).toHaveBeenCalledWith(skills[1]);
      fireEvent.click(row);
      expect(onSelect).toHaveBeenCalledWith(skills[1]);
    } finally {
      match.mockRestore();
    }
  });

  it('S4-06: exposes visible Delete action in Custom Skill card More menu and in SkillFullscreenEditor / SkillEditorModal', async () => {
    const onDelete = vi.fn();
    const customSkill = makeCustomSkill({ isBuiltin: false, location: 'global' });
    resolveEffectiveTrustStatusMock.mockReturnValue('trusted');

    const { unmount } = render(
      <SkillsList
        skills={[customSkill]}
        isLoading={false}
        selectedSkillId={null}
        onSelectSkill={vi.fn()}
        defaultSkillIds={[]}
        onEdit={vi.fn()}
        onDelete={onDelete}
        onToggleDefault={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId(`skill-card-more-${customSkill.id}`));
    const deleteMenuItem = await screen.findByTestId(`skill-card-delete-${customSkill.id}`);
    expect(deleteMenuItem).toHaveTextContent('common:actions.delete');
    fireEvent.click(deleteMenuItem);
    expect(onDelete).toHaveBeenCalledWith(customSkill);
    unmount();

    const onEditorDelete = vi.fn();
    const { unmount: unmountFullscreen } = render(
      <SkillFullscreenEditor
        open={true}
        onClose={vi.fn()}
        skill={customSkill}
        location="global"
        onSave={vi.fn(async () => undefined)}
        onDelete={onEditorDelete}
      />,
    );
    const editorDeleteBtn = screen.getByTestId('skill-editor-delete');
    expect(editorDeleteBtn).toHaveTextContent('skills:management.delete');
    fireEvent.click(editorDeleteBtn);
    expect(onEditorDelete).toHaveBeenCalledWith(customSkill);
    unmountFullscreen();

    const onModalDelete = vi.fn();
    render(
      <SkillEditorModal
        open={true}
        onOpenChange={vi.fn()}
        skill={customSkill}
        location="global"
        onSave={vi.fn(async () => undefined)}
        onDelete={onModalDelete}
        embeddedMode={true}
      />,
    );
    const modalDeleteBtn = screen.getByTestId('skill-editor-delete');
    fireEvent.click(modalDeleteBtn);
    expect(onModalDelete).toHaveBeenCalledWith(customSkill);
  });
});
