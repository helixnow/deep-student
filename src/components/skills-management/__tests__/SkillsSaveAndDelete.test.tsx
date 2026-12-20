import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SkillDefinition } from '@/features/chat/skills/types';

const mockSkills = vi.hoisted(() => ({
  small: false,
  items: [] as SkillDefinition[],
  createSkill: vi.fn(),
  updateSkill: vi.fn(),
  deleteSkill: vi.fn(),
  reloadSkills: vi.fn(),
  setSkillDisabled: vi.fn(),
  setSkillTrustOverride: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
}));

vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: mockSkills.small }),
}));

vi.mock('@/app/shell/DesktopShellHeaderPortal', () => ({
  useDesktopShellHeaderPortal: () => null,
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        if (key.startsWith('skills:builtin') && opts && typeof opts.defaultValue === 'string') {
          return opts.defaultValue;
        }
        if (opts && typeof opts.name === 'string') return `${key}:${opts.name}`;
        if (opts && 'count' in opts) return `${key}:${String(opts.count)}`;
        return key;
      },
    }),
  };
});

vi.mock('@/features/chat/skills', () => ({
  skillRegistry: {
    get: (id: string) => mockSkills.items.find((s) => s.id === id),
    getAll: () => mockSkills.items,
  },
  subscribeToSkillRegistry: () => () => undefined,
  reloadSkills: (...args: unknown[]) => mockSkills.reloadSkills(...args),
  createSkill: (...args: unknown[]) => mockSkills.createSkill(...args),
  updateSkill: (...args: unknown[]) => mockSkills.updateSkill(...args),
  deleteSkill: (...args: unknown[]) => mockSkills.deleteSkill(...args),
  serializeSkillToMarkdown: (_meta: unknown, body: string) => `---\nname: demo\n---\n${body}`,
  saveBuiltinSkillCustomization: vi.fn(async () => undefined),
  resetBuiltinSkillCustomization: vi.fn(async () => undefined),
  parseSkillFile: vi.fn(),
  useSkillDefaults: () => ({ defaultIds: [], toggleDefault: vi.fn() }),
  extractCustomizationFromSkill: vi.fn(),
  getSkillPackageRoot: (sourcePath: string) => sourcePath.replace(/[\\/]SKILL\.md$/i, ''),
}));

vi.mock('@/features/chat/skills/skillEnableStorage', () => ({
  SKILL_ENABLED_CHANGED_EVENT: 'SKILL_ENABLED_CHANGED',
  isSkillDisabled: () => false,
  setSkillDisabled: (...args: unknown[]) => mockSkills.setSkillDisabled(...args),
}));

vi.mock('@/features/chat/skills/skillTrustStorage', () => ({
  SKILL_TRUST_CHANGED_EVENT: 'SKILL_TRUST_CHANGED',
  resolveEffectiveTrustStatus: () => 'trusted',
  setSkillTrustOverride: (...args: unknown[]) => mockSkills.setSkillTrustOverride(...args),
}));

import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getSkillsAgentSurface } from '@/features/workbench/apps/system/agentSurfaceRegistry';
import { SkillEditorModal } from '../SkillEditorModal';
import { SkillsManagementPage } from '../SkillsManagementPage';

describe('S4-06 SkillsManagementPage save-to-take-effect & editor delete confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSkills.small = false;
    mockSkills.items = [];
    mockSkills.reloadSkills.mockResolvedValue({ total: 1, builtin: 0, global: 1, project: 0, errors: 0 });
    mockSkills.setSkillTrustOverride.mockResolvedValue({ skill_id: 'my-study-skill', trusted: true, package_sha256: 'abc' });
  });

  it('keeps the instruction selection and keyboard focus across both editor layouts', async () => {
    const page = () => <SkillsManagementPage />;
    const { rerender } = render(page());
    fireEvent.click(await screen.findByText('skills:management.create'));
    const instructions = screen.getByTestId('skill-content-textarea') as HTMLTextAreaElement;
    fireEvent.change(instructions, { target: { value: 'An editable draft' } });
    instructions.focus();
    instructions.setSelectionRange(3, 11);
    fireEvent.select(instructions);
    mockSkills.small = true;
    rerender(page());
    const compact = screen.getByTestId('skill-content-textarea') as HTMLTextAreaElement;
    expect(compact).toHaveFocus();
    expect([compact.selectionStart, compact.selectionEnd]).toEqual([3, 11]);
    compact.setSelectionRange(5, 5);
    fireEvent.select(compact);
    mockSkills.small = false;
    rerender(page());
    const restored = screen.getByTestId('skill-content-textarea') as HTMLTextAreaElement;
    expect(restored).toHaveFocus();
    expect(restored.selectionStart).toBe(5);
  });

  it('makes the list inert, labels the editor fields and exposes the pane size to the keyboard', async () => {
    render(<SkillsManagementPage />);
    const create = await screen.findByRole('button', { name: 'skills:management.create' });
    create.focus();
    fireEvent.click(create);
    expect(create.closest('[inert]')).toBeTruthy();
    const divider = screen.getByRole('separator', { name: /resizable.dragToResizeWidth/ });
    expect(divider).toHaveAttribute('tabindex', '0');
    expect(divider).toHaveAttribute('aria-valuenow', '40');
    for (const [key, percent] of [['ArrowRight', '48'], ['End', '60'], ['Home', '30']]) {
      fireEvent.keyDown(divider, { key });
      expect(divider).toHaveAttribute('aria-valuenow', percent);
    }
    for (const field of ['id', 'name', 'description', 'author', 'version', 'priority', 'dependencies', 'related_skills']) {
      const input = screen.getByLabelText(new RegExp('^skills:editor.' + field + '( \\*)?$'));
      expect(input.id).toBeTruthy();
      if (['priority', 'dependencies', 'related_skills'].includes(field)) {
        expect(input).toHaveAccessibleDescription('skills:editor.' + field + '_hint');
      }
    }
    fireEvent.keyDown(divider, { key: 'Escape' });
    await waitFor(() => expect(create).toHaveFocus());
    expect(create.closest('[inert]')).toBeNull();
  });

  it('can recover from an empty skill search without showing first-install instructions', async () => {
    mockSkills.items = [{ id: 'demo', name: 'Demo', description: 'Example', location: 'global', content: 'Demo' }];
    render(<SkillsManagementPage />);
    await screen.findByText('Demo');
    const search = screen.getByPlaceholderText('skills:selector.searchPlaceholder');
    fireEvent.change(search, { target: { value: 'r6-not-present' } });
    expect(screen.getByRole('status')).toHaveTextContent('skills:selector.noResults');
    expect(screen.queryByText('skills:selector.emptyHint')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'skills:selector.clearFilters' }));
    expect(await screen.findByText('Demo')).toBeInTheDocument();
    expect(search).toHaveFocus();
  });

  it('retains edits and the dirty state across compact and full editor layouts', async () => {
    const dirty = vi.fn();
    const page = () => <SkillsManagementPage onDirtyChange={dirty} />;
    const { rerender } = render(page());
    fireEvent.click(await screen.findByText('skills:management.create'));
    fireEvent.change(screen.getByPlaceholderText('skills:editor.id_placeholder'), { target: { value: 'keep-me' } });
    fireEvent.change(screen.getByPlaceholderText('skills:editor.name_placeholder'), { target: { value: 'Review' } });
    fireEvent.change(screen.getByTestId('skill-content-textarea'), { target: { value: 'My draft' } });
    mockSkills.small = true;
    rerender(page());
    expect(screen.getByPlaceholderText('skills:editor.id_placeholder')).toHaveValue('keep-me');
    fireEvent.change(screen.getByPlaceholderText('skills:editor.description_placeholder'), {
      target: { value: 'Written in the compact editor' },
    });
    mockSkills.small = false;
    rerender(page());
    expect(screen.getByTestId('skill-content-textarea')).toHaveValue('My draft');
    expect(screen.getByPlaceholderText('skills:editor.name_placeholder')).toHaveValue('Review');
    expect(screen.getByPlaceholderText('skills:editor.description_placeholder')).toHaveValue('Written in the compact editor');
    expect(dirty).toHaveBeenLastCalledWith(true);
    expect(mockSkills.createSkill).not.toHaveBeenCalled();
  });

  it('ignores Escape outside the editor and requires an explicit discard for a dirty draft', async () => {
    render(<SkillsManagementPage />);
    fireEvent.click(await screen.findByText('skills:management.create'));
    const name = screen.getByPlaceholderText('skills:editor.name_placeholder');
    fireEvent.change(name, { target: { value: 'Pending changes' } });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(name).toHaveValue('Pending changes');
    fireEvent.keyDown(name, { key: 'Escape' });
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Pending changes');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(name).toHaveValue('Pending changes');
    fireEvent.keyDown(name, { key: 'Escape' });
    fireEvent.click(await screen.findByRole('button', { name: 'common:actions.discard' }));
    await waitFor(() => expect(name).not.toBeInTheDocument());
    fireEvent.click(screen.getByText('skills:management.create'));
    expect(screen.getByPlaceholderText('skills:editor.name_placeholder')).toHaveValue('');
  });

  it('cannot carry an unsaved draft to a different skill from a workbench command', async () => {
    mockSkills.items = [{
      id: 'existing',
      name: 'Existing skill',
      description: 'From storage',
      location: 'global',
      sourcePath: '/skills/existing/SKILL.md',
      content: 'Stored instructions',
      isBuiltin: false,
    }];
    render(<SkillsManagementPage workbenchWindowId="draft-window" />);
    await screen.findByText('Existing skill');
    fireEvent.click(screen.getByText('skills:management.create'));
    const name = screen.getByPlaceholderText('skills:editor.name_placeholder');
    fireEvent.change(name, { target: { value: 'New skill draft' } });
    const surface = getSkillsAgentSurface('draft-window');
    expect(surface?.openSkill('existing')).toBe(false);
    expect(name).toHaveValue('New skill draft');
    expect(surface?.snapshot().selectedSkillId).toBeNull();
    expect(mockSkills.updateSkill).not.toHaveBeenCalled();
  });

  it('auto-enables and auto-trusts a newly created custom skill on save with a single success toast', async () => {
    mockSkills.createSkill.mockImplementationOnce(async () => {
      const createdSkill: SkillDefinition = {
        id: 'my-study-skill',
        name: 'My Study Skill',
        description: 'Helps summarize lecture handouts clearly',
        content: '# Instructions',
        location: 'global',
        sourcePath: '/Users/demo/.deep-student/skills/my-study-skill/SKILL.md',
        packageRoot: '/Users/demo/.deep-student/skills/my-study-skill',
        isBuiltin: false,
      };
      mockSkills.items = [createdSkill];
      return { content: '# Instructions', path: createdSkill.sourcePath };
    });

    render(<SkillsManagementPage />);
    await waitFor(() => expect(mockSkills.reloadSkills).toHaveBeenCalled());

    fireEvent.click(screen.getByText('skills:management.create'));

    fireEvent.change(screen.getByPlaceholderText('skills:editor.id_placeholder'), {
      target: { value: 'my-study-skill' },
    });
    fireEvent.change(screen.getByPlaceholderText('skills:editor.name_placeholder'), {
      target: { value: 'My Study Skill' },
    });
    fireEvent.change(screen.getByPlaceholderText('skills:editor.description_placeholder'), {
      target: { value: 'Helps summarize lecture handouts clearly' },
    });
    fireEvent.change(screen.getByTestId('skill-content-textarea'), {
      target: { value: '# Study workflow' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

    await waitFor(() => {
      expect(mockSkills.createSkill).toHaveBeenCalledTimes(1);
      expect(mockSkills.setSkillDisabled).toHaveBeenCalledWith('my-study-skill', false);
      expect(mockSkills.setSkillTrustOverride).toHaveBeenCalledWith(
        'my-study-skill',
        'trusted',
        expect.objectContaining({ id: 'my-study-skill' }),
      );
      expect(showGlobalNotification).toHaveBeenCalledTimes(1);
      expect(showGlobalNotification).toHaveBeenCalledWith('success', 'skills:management.create_success');
    });
  });

  it('deletes an existing custom skill from the fullscreen editor after inline confirmation', async () => {
    const existing: SkillDefinition = {
      id: 'custom-to-remove',
      name: 'Custom To Remove',
      description: 'Temporary custom skill',
      content: '# Temp',
      location: 'global',
      sourcePath: '/Users/demo/.deep-student/skills/custom-to-remove/SKILL.md',
      packageRoot: '/Users/demo/.deep-student/skills/custom-to-remove',
      isBuiltin: false,
    };
    mockSkills.items = [existing];
    mockSkills.deleteSkill.mockResolvedValueOnce(undefined);

    render(<SkillsManagementPage />);
    await waitFor(() => expect(screen.getByText('Custom To Remove')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('common:actions.edit'));
    const editorDeleteBtn = await screen.findByTestId('skill-editor-delete');
    fireEvent.click(editorDeleteBtn);

    expect(mockSkills.deleteSkill).not.toHaveBeenCalled();
    expect(screen.getByText('skills:management.delete_confirm:Custom To Remove')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'common:actions.delete' }));

    await waitFor(() => {
      expect(mockSkills.deleteSkill).toHaveBeenCalledWith('/Users/demo/.deep-student/skills/custom-to-remove');
      expect(showGlobalNotification).toHaveBeenCalledWith('success', 'skills:management.delete_success');
    });
  });

  it('G05a: blocks saving a custom skill with empty or whitespace-only instructions in SkillFullscreenEditor', async () => {
    render(<SkillsManagementPage />);
    await waitFor(() => expect(mockSkills.reloadSkills).toHaveBeenCalled());

    fireEvent.click(screen.getByText('skills:management.create'));

    fireEvent.change(screen.getByPlaceholderText('skills:editor.id_placeholder'), {
      target: { value: 'empty-body-skill' },
    });
    fireEvent.change(screen.getByPlaceholderText('skills:editor.name_placeholder'), {
      target: { value: 'Empty Body Skill' },
    });
    fireEvent.change(screen.getByPlaceholderText('skills:editor.description_placeholder'), {
      target: { value: 'Valid metadata without instructions body' },
    });
    fireEvent.change(screen.getByTestId('skill-content-textarea'), {
      target: { value: '   \n\t  ' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

    const errorAlert = await screen.findByTestId('skill-content-error');
    expect(errorAlert).toHaveTextContent('skills:validation.content_required');
    expect(mockSkills.createSkill).not.toHaveBeenCalled();
    expect(showGlobalNotification).not.toHaveBeenCalled();

    // Typing real instructions clears the inline error
    fireEvent.change(screen.getByTestId('skill-content-textarea'), {
      target: { value: '# Real instructions' },
    });
    expect(screen.queryByTestId('skill-content-error')).toBeNull();
  });

  it('G05a: switches to content tab and shows inline error when SkillEditorModal submits empty instructions', async () => {
    const onSave = vi.fn(async () => undefined);
    const onOpenChange = vi.fn();

    render(
      <SkillEditorModal
        open={true}
        onOpenChange={onOpenChange}
        location="global"
        onSave={onSave}
        embeddedMode={true}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText('skills:editor.id_placeholder'), {
      target: { value: 'modal-empty-body' },
    });
    fireEvent.change(screen.getByPlaceholderText('skills:editor.name_placeholder'), {
      target: { value: 'Modal Empty Body' },
    });
    fireEvent.change(screen.getByPlaceholderText('skills:editor.description_placeholder'), {
      target: { value: 'Modal skill description' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

    const errorAlert = await screen.findByTestId('skill-content-error');
    expect(errorAlert).toHaveTextContent('skills:validation.content_required');
    expect(screen.getByTestId('skill-content-textarea')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('G05b: refuses to emit a fake success toast when a saved custom skill is missing after reloadSkills()', async () => {
    // Simulate backend createSkill succeeding, while reloadSkills() does NOT register the skill
    mockSkills.createSkill.mockResolvedValueOnce({
      content: '# Persisted?',
      path: '/Users/demo/.deep-student/skills/ghost-skill/SKILL.md',
    });

    render(<SkillsManagementPage />);
    await waitFor(() => expect(mockSkills.reloadSkills).toHaveBeenCalled());

    fireEvent.click(screen.getByText('skills:management.create'));

    fireEvent.change(screen.getByPlaceholderText('skills:editor.id_placeholder'), {
      target: { value: 'ghost-skill' },
    });
    fireEvent.change(screen.getByPlaceholderText('skills:editor.name_placeholder'), {
      target: { value: 'Ghost Skill' },
    });
    fireEvent.change(screen.getByPlaceholderText('skills:editor.description_placeholder'), {
      target: { value: 'Should fail loudly if missing after reload' },
    });
    fireEvent.change(screen.getByTestId('skill-content-textarea'), {
      target: { value: '# Actual instructions' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

    await waitFor(() => {
      expect(mockSkills.createSkill).toHaveBeenCalledTimes(1);
      expect(showGlobalNotification).toHaveBeenCalledWith(
        'error',
        'skills:management.save_failed',
        expect.stringContaining('skills:management.save_verify_missing'),
      );
    });
    expect(showGlobalNotification).not.toHaveBeenCalledWith('success', 'skills:management.create_success');
    expect(mockSkills.setSkillTrustOverride).not.toHaveBeenCalled();
    // Editor stays open so the user does not lose their draft
    expect(screen.getByTestId('skill-content-textarea')).toBeInTheDocument();
  });

  it('guards plugin:// declarative skills as read-only against edit attempts', async () => {
    const pluginSkill: SkillDefinition = {
      id: 'pack-study-helper',
      name: 'Pack Study Helper',
      description: 'Provided by a declarative .dspack plugin',
      content: '# Read-only instructions',
      location: 'global',
      sourcePath: 'plugin://com.example.pack/skills/study-helper/SKILL.md',
      packageRoot: 'plugin://com.example.pack/skills/study-helper',
      isBuiltin: false,
    };
    mockSkills.items = [pluginSkill];

    render(<SkillsManagementPage />);
    await waitFor(() => expect(screen.getByText('Pack Study Helper')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('common:actions.edit'));
    expect(screen.queryByTestId('skill-content-textarea')).toBeNull();
    expect(showGlobalNotification).toHaveBeenCalledWith('info', 'skills:management.plugin_readonly');
  });
});
