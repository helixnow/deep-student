import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSkillFile, serializeSkillToMarkdown } from '@/features/chat/skills/parser';
import type { SkillDefinition } from '@/features/chat/skills/types';

const mockSkills = vi.hoisted(() => ({
  small: false,
  items: [] as SkillDefinition[],
  createSkill: vi.fn(),
  readSkillFile: vi.fn(),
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

vi.mock('@/features/chat/skills', async () => ({
  ...await import('@/features/chat/skills/parser'),
  skillRegistry: {
    get: (id: string) => mockSkills.items.find((s) => s.id === id),
    getAll: () => mockSkills.items,
  },
  subscribeToSkillRegistry: () => () => undefined,
  reloadSkills: (...args: unknown[]) => mockSkills.reloadSkills(...args),
  createSkill: (...args: unknown[]) => mockSkills.createSkill(...args),
  readSkillFile: (...args: unknown[]) => mockSkills.readSkillFile(...args),
  updateSkill: async ({ path, content }: { path: string; content: string }) => {
    await mockSkills.updateSkill({ path, content });
    mockSkills.items = mockSkills.items.map((item) => item.sourcePath === path
      ? parseSkillFile(content, path, item.id, item.location).skill! : item);
    return { path, content };
  },
  deleteSkill: (...args: unknown[]) => mockSkills.deleteSkill(...args),
  saveBuiltinSkillCustomization: vi.fn(async () => undefined),
  resetBuiltinSkillCustomization: vi.fn(async () => undefined),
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

const draftSkill: SkillDefinition = {
  id: 'draft', name: 'Draft', description: 'Test skill', content: 'Stored instructions',
  location: 'global', sourcePath: '/skills/draft/SKILL.md',
};

async function startCreate() {
  fireEvent.click(await screen.findByText('skills:management.create'));
  for (const field of ['id', 'name', 'description'] as const) {
    fireEvent.change(screen.getByPlaceholderText(`skills:editor.${field}_placeholder`), {
      target: { value: draftSkill[field] },
    });
  }
  fireEvent.change(screen.getByTestId('skill-content-textarea'), { target: { value: draftSkill.content } });
  return screen.getByRole('button', { name: 'common:actions.save' });
}

describe('S4-06 SkillsManagementPage save-to-take-effect & editor delete confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSkills.small = false;
    mockSkills.items = [];
    mockSkills.readSkillFile.mockImplementation(async (path: string) => {
      const item = mockSkills.items.find((skill) => skill.sourcePath.replaceAll('\\', '/') === path.replaceAll('\\', '/'));
      if (!item) throw new Error('File not found');
      return { path, content: serializeSkillToMarkdown(item, item.content) };
    });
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
    // A resize can replace the field before React receives the select event.
    restored.setSelectionRange(2, 7, 'backward');
    mockSkills.small = true;
    rerender(page());
    const rotated = screen.getByTestId('skill-content-textarea') as HTMLTextAreaElement;
    expect(rotated).toHaveFocus();
    expect([rotated.selectionStart, rotated.selectionEnd, rotated.selectionDirection]).toEqual([2, 7, 'backward']);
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

  it.each([false, true])('retains the draft after cancelling deletion or a failed delete (compact: %s)', async (small) => {
    mockSkills.small = small;
    mockSkills.items = [draftSkill];
    const dirty = vi.fn();
    render(<SkillsManagementPage onDirtyChange={dirty} />);
    fireEvent.click(await screen.findByLabelText('common:actions.edit'));
    const name = () => screen.getByPlaceholderText('skills:editor.name_placeholder');
    fireEvent.change(name(), { target: { value: 'Edited draft' } });
    const askDelete = () => {
      fireEvent.click(screen.getByTestId('skill-editor-delete'));
      return within(screen.getByRole('group', { name: 'skills:management.delete' }));
    };
    fireEvent.click(askDelete().getByText('common:actions.cancel'));
    expect(name()).toHaveValue('Edited draft');
    expect(dirty).toHaveBeenLastCalledWith(true);
    expect(mockSkills.deleteSkill).not.toHaveBeenCalled();
    mockSkills.deleteSkill.mockRejectedValueOnce(new Error('Busy'));
    fireEvent.click(askDelete().getByText('common:actions.delete'));
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith(
      'error', 'skills:management.delete_failed', expect.stringContaining('Busy'),
    ));
    fireEvent.keyDown(screen.getByRole('group', { name: 'skills:management.delete' }), { key: 'Escape' });
    expect(name()).toHaveValue('Edited draft');
    expect(dirty).toHaveBeenLastCalledWith(true);
  });

  it('keeps one pending save across layout changes, then unlocks the original draft on failure', async () => {
    mockSkills.items = [draftSkill];
    let rejectSave!: (error: Error) => void;
    mockSkills.updateSkill.mockReturnValueOnce(new Promise((_, reject) => { rejectSave = reject; }));
    const page = () => <SkillsManagementPage />;
    const { rerender } = render(page());
    fireEvent.click(await screen.findByLabelText('common:actions.edit'));
    const name = () => screen.getByPlaceholderText('skills:editor.name_placeholder');
    fireEvent.change(name(), { target: { value: 'Edited draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));
    mockSkills.small = true;
    rerender(page());
    expect(screen.getByText('common:actions.saving').closest('button')).toBeDisabled();
    expect(name().closest('[inert]')).toBeTruthy();
    fireEvent.submit(name().closest('form')!);
    await waitFor(() => expect(mockSkills.updateSkill).toHaveBeenCalledTimes(1));
    await act(async () => rejectSave(new Error('Offline')));
    expect(name()).toHaveValue('Edited draft');
    expect(name().closest('[inert]')).toBeNull();
    mockSkills.updateSkill.mockResolvedValueOnce({ path: draftSkill.sourcePath });
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));
    await waitFor(() => expect(mockSkills.setSkillTrustOverride).toHaveBeenCalledTimes(1));
    expect(mockSkills.updateSkill).toHaveBeenCalledTimes(2);
    expect(screen.queryByPlaceholderText('skills:editor.name_placeholder')).toBeNull();
  });

  it('rejects selecting a different skill while an unchanged editor is saving', async () => {
    mockSkills.items = [draftSkill, { ...draftSkill, id: 'other', name: 'Other', sourcePath: '/skills/other/SKILL.md' }];
    let finishSave!: () => void;
    mockSkills.updateSkill.mockReturnValueOnce(new Promise<void>((resolve) => { finishSave = resolve; }));
    render(<SkillsManagementPage workbenchWindowId="saving-window" />);
    await screen.findByText('Draft');
    const surface = getSkillsAgentSurface('saving-window')!;
    act(() => { surface.openSkill('draft'); });
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));
    act(() => {
      expect(surface.focusSkill('other')).toBe(false);
      expect(surface.openSkill('other')).toBe(false);
    });
    expect(surface.snapshot().selectedSkillId).toBe('draft');
    await act(async () => finishSave());
    expect(surface.snapshot().editorOpen).toBe(false);
  });

  it('retries a failed reload after creation without creating the same directory twice', async () => {
    const written = { path: draftSkill.sourcePath, content: serializeSkillToMarkdown(draftSkill, draftSkill.content) };
    mockSkills.createSkill.mockResolvedValueOnce(written);
    render(<SkillsManagementPage />);
    const save = await startCreate();
    mockSkills.reloadSkills.mockRejectedValueOnce(new Error('Reload failed'));
    fireEvent.click(save);
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith(
      'error', 'skills:management.save_failed', expect.stringContaining('Reload failed'),
    ));
    expect(mockSkills.setSkillTrustOverride).not.toHaveBeenCalled();
    mockSkills.items = [draftSkill];
    mockSkills.readSkillFile.mockResolvedValueOnce(written);
    fireEvent.click(save);
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith('success', 'skills:management.create_success'));
    expect(mockSkills.createSkill).toHaveBeenCalledTimes(1);
    expect(mockSkills.updateSkill).not.toHaveBeenCalled();
    expect(mockSkills.setSkillTrustOverride).toHaveBeenCalledTimes(1);
  });

  it('applies corrected instructions on retry only while the newly written file is unchanged', async () => {
    const written = { path: draftSkill.sourcePath, content: serializeSkillToMarkdown(draftSkill, draftSkill.content) };
    mockSkills.createSkill.mockResolvedValueOnce(written);
    render(<SkillsManagementPage />);
    const save = await startCreate();
    fireEvent.click(save);
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith(
      'error', 'skills:management.save_failed', expect.stringContaining('skills:management.save_verify_missing'),
    ));
    fireEvent.change(screen.getByTestId('skill-content-textarea'), { target: { value: 'Corrected' } });
    mockSkills.readSkillFile.mockResolvedValueOnce({ ...written, content: 'Modified elsewhere' });
    fireEvent.click(save);
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith(
      'error', 'skills:management.save_failed', expect.stringContaining('skills:management.save_verify_conflict'),
    ));
    expect(mockSkills.updateSkill).not.toHaveBeenCalled();
    expect(mockSkills.setSkillTrustOverride).not.toHaveBeenCalled();
    mockSkills.readSkillFile.mockResolvedValueOnce(written);
    mockSkills.items = [{ ...draftSkill, content: 'Corrected' }];
    fireEvent.click(save);
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith('success', 'skills:management.create_success'));
    expect(mockSkills.updateSkill).toHaveBeenCalledExactlyOnceWith({
      path: written.path, content: expect.stringContaining('Corrected'),
    });
    expect(mockSkills.createSkill).toHaveBeenCalledTimes(1);
  });

  it('blocks a known ID collision before creating a shadowed file', async () => {
    mockSkills.items = [{ ...draftSkill, location: 'builtin', isBuiltin: true, sourcePath: 'builtin://draft' }];
    render(<SkillsManagementPage />);
    fireEvent.click(await startCreate());
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalled());
    expect(mockSkills.createSkill).not.toHaveBeenCalled();
    expect(mockSkills.setSkillTrustOverride).not.toHaveBeenCalled();
    expect(screen.getByTestId('skill-content-textarea')).toHaveValue(draftSkill.content);
  });

  it('never enables or trusts a same-ID skill reloaded from another package', async () => {
    mockSkills.createSkill.mockImplementationOnce(async () => {
      mockSkills.items = [{ ...draftSkill, location: 'project', sourcePath: '/project/.skills/draft/SKILL.md' }];
      return { path: draftSkill.sourcePath, content: draftSkill.content };
    });
    render(<SkillsManagementPage />);
    fireEvent.click(await startCreate());
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalled());
    expect(mockSkills.setSkillDisabled).not.toHaveBeenCalled();
    expect(mockSkills.setSkillTrustOverride).not.toHaveBeenCalled();
    expect(showGlobalNotification).toHaveBeenCalledWith(
      'error', 'skills:management.save_failed', expect.stringContaining('skills:management.save_verify_conflict'),
    );
    expect(screen.getByTestId('skill-content-textarea')).toHaveValue(draftSkill.content);
  });

  it('accepts mixed Windows separators and reports trust failure separately from a successful write', async () => {
    mockSkills.createSkill.mockImplementationOnce(async () => {
      mockSkills.items = [{ ...draftSkill, sourcePath: 'C:\\skills\\draft/SKILL.md' }];
      return { path: 'C:\\skills\\draft\\SKILL.md', content: draftSkill.content };
    });
    mockSkills.setSkillTrustOverride.mockRejectedValueOnce(new Error('Permission denied'));
    render(<SkillsManagementPage />);
    fireEvent.click(await startCreate());
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalled());
    expect(mockSkills.setSkillTrustOverride).toHaveBeenCalledTimes(1);
    expect(showGlobalNotification).toHaveBeenCalledExactlyOnceWith('warning', 'skills:management.saved_trust_failed');
    await waitFor(() => expect(screen.queryByTestId('skill-content-textarea')).toBeNull());
  });

  it('auto-enables and auto-trusts a newly created custom skill on save with a single success toast', async () => {
    mockSkills.createSkill.mockImplementationOnce(async () => {
      const createdSkill: SkillDefinition = {
        id: 'my-study-skill',
        name: 'My Study Skill',
        description: 'Helps summarize lecture handouts clearly',
        content: '# Study workflow',
        location: 'global',
        sourcePath: '/Users/demo/.deep-student/skills/my-study-skill/SKILL.md',
        packageRoot: '/Users/demo/.deep-student/skills/my-study-skill',
        isBuiltin: false,
      };
      mockSkills.items = [createdSkill];
      return { content: serializeSkillToMarkdown(createdSkill, createdSkill.content), path: createdSkill.sourcePath };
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

  it('does not invite a second deletion when only the post-delete refresh failed', async () => {
    mockSkills.items = [draftSkill];
    render(<SkillsManagementPage workbenchWindowId="delete-window" />);
    fireEvent.click(await screen.findByLabelText('common:actions.edit'));
    fireEvent.click(screen.getByTestId('skill-editor-delete'));
    mockSkills.reloadSkills.mockRejectedValueOnce(new Error('Refresh failed'));
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.delete' }));
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledTimes(2));
    expect(showGlobalNotification).toHaveBeenLastCalledWith('warning', 'skills:management.refresh_failed');
    expect(mockSkills.deleteSkill).toHaveBeenCalledTimes(1);
    expect(getSkillsAgentSurface('delete-window')?.snapshot().editorOpen).toBe(false);
    await waitFor(() => expect(screen.queryByText('skills:management.delete_confirm:Draft')).toBeNull());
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

  it('returns focus to CodeMirror when Save finds empty instructions', async () => {
    render(<SkillsManagementPage />);
    const save = await startCreate();
    fireEvent.change(screen.getByTestId('skill-content-textarea'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('skill-content-mode-toggle'));
    const editor = await screen.findByRole('textbox', { name: 'skills:editor.content' });
    save.focus();
    fireEvent.click(save);
    expect(editor).toHaveFocus();
    expect(editor).toHaveAttribute('aria-describedby', screen.getByTestId('skill-content-error').id);
    expect(mockSkills.createSkill).not.toHaveBeenCalled();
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

describe('skill editor keyboard and draft boundaries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSkills.small = false;
    mockSkills.items = [draftSkill];
    mockSkills.reloadSkills.mockResolvedValue({ total: 1 });
  });

  it('keeps uncommitted dependency text across layout changes and includes the final token on submit', async () => {
    const onSave = vi.fn(async () => undefined);
    const dirty = vi.fn();
    const page = () => <SkillsManagementPage onDirtyChange={dirty} />;
    const { rerender, unmount } = render(page());
    fireEvent.click(await screen.findByLabelText('common:actions.edit'));
    const input = () => screen.getByLabelText('skills:editor.dependencies');
    input().focus();
    fireEvent.input(input(), { target: { value: 'search' } });
    expect(dirty).toHaveBeenLastCalledWith(true);
    mockSkills.small = true;
    rerender(page());
    expect(input()).toHaveValue('search');
    expect(input()).toHaveFocus();
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    unmount();

    render(<SkillEditorModal open embeddedMode skill={draftSkill} location="global" onSave={onSave} onOpenChange={vi.fn()} />);
    fireEvent.input(input(), { target: { value: 'search，docs,Search,notes' } });
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      dependencies: ['search', 'docs', 'notes'],
    })));
  });

  it('keeps a single discard prompt through rotation and returns to the draft on cancellation', async () => {
    const page = () => <SkillsManagementPage />;
    const { rerender } = render(page());
    fireEvent.click(await screen.findByLabelText('common:actions.edit'));
    const body = screen.getByTestId('skill-content-textarea');
    fireEvent.change(body, { target: { value: 'Keep this body' } });
    body.focus();
    fireEvent.keyDown(body, { key: 'Escape' });
    await screen.findByRole('alertdialog');
    mockSkills.small = true;
    rerender(page());
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const compact = screen.getByTestId('skill-content-textarea');
    expect(compact).toHaveValue('Keep this body');
    expect(compact).toHaveFocus();
  });

  it('does not unmount an IME field mid-composition or treat WebKit 229 as a close shortcut', async () => {
    const page = () => <SkillsManagementPage />;
    const { rerender } = render(page());
    fireEvent.click(await screen.findByLabelText('common:actions.edit'));
    const name = () => screen.getByPlaceholderText('skills:editor.name_placeholder');
    const originalInput = name();
    originalInput.focus();
    fireEvent.compositionStart(originalInput);
    fireEvent.input(originalInput, { target: { value: '组字' }, isComposing: true });
    fireEvent.keyDown(originalInput, { key: 'Escape', keyCode: 229 });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    mockSkills.small = true;
    rerender(page());
    expect(name()).toBe(originalInput);
    fireEvent.compositionEnd(originalInput, { data: '组字' });
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(name()).toHaveValue('组字');
    expect(name()).toHaveFocus();
  });

  it('routes save shortcuts to the focused editor, ignoring IME and repeated key events', async () => {
    const save = vi.fn(async () => undefined);
    const close = vi.fn();
    render(<SkillEditorModal open embeddedMode skill={draftSkill} location="global" onSave={save} onOpenChange={close} />);
    const input = screen.getByPlaceholderText('skills:editor.name_placeholder');
    for (const extra of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
      fireEvent.keyDown(input, { key: 's', ctrlKey: true, ...extra });
    }
    expect(save).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 's', metaKey: true });
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('allows an existing imported priority to round-trip and validates a cleared value across tabs', async () => {
    const save = vi.fn(async () => undefined);
    const skill = { ...draftSkill, priority: 25 };
    render(<SkillEditorModal open embeddedMode skill={skill} location="global" onSave={save} onOpenChange={vi.fn()} />);
    const priority = () => screen.getByLabelText('skills:editor.priority');
    const submit = screen.getByRole('button', { name: 'common:actions.save' });
    expect(priority()).toBeValid();
    fireEvent.change(priority(), { target: { value: '' } });
    expect(priority()).toHaveValue(null);
    fireEvent.click(screen.getByRole('tab', { name: 'skills:editor.tab_content' }));
    fireEvent.click(submit);
    expect(save).not.toHaveBeenCalled();
    expect(priority()).toHaveFocus();
    expect(priority()).toBeInvalid();
    fireEvent.change(priority(), { target: { value: '25' } });
    fireEvent.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ priority: 25 })));
  });

  it('focuses and describes the first invalid field, including missing tool details', async () => {
    const save = vi.fn(async () => undefined);
    render(<SkillEditorModal open embeddedMode skill={draftSkill} location="global" onSave={save} onOpenChange={vi.fn()} />);
    const name = screen.getByPlaceholderText('skills:editor.name_placeholder');
    const submit = screen.getByRole('button', { name: 'common:actions.save' });
    fireEvent.change(name, { target: { value: '' } });
    fireEvent.click(submit);
    expect(name).toHaveFocus();
    expect(name).toHaveAccessibleDescription('skills:validation.name_required');
    fireEvent.change(name, { target: { value: 'Name' } });
    fireEvent.click(screen.getByRole('tab', { name: 'skills:editor.tab_tools' }));
    fireEvent.click(screen.getByText('skills:editor.add_tool'));
    fireEvent.click(screen.getByRole('tab', { name: 'skills:editor.tab_basic' }));
    fireEvent.click(submit);
    expect(save).not.toHaveBeenCalled();
    expect(await screen.findByLabelText(/skills:editor.tool_name/)).toHaveFocus();
  });

  it('keeps parameter rows stable while typing and blocks duplicate names without overwriting a schema', async () => {
    const save = vi.fn(async () => undefined);
    const skill: SkillDefinition = { ...draftSkill, embeddedTools: [{
      name: 'lookup', description: 'Find', inputSchema: {
        type: 'object', properties: { first: { type: 'string', minLength: 3 }, second: { type: 'number' } },
        required: ['first'], additionalProperties: false,
      },
    }] };
    render(<SkillEditorModal open embeddedMode skill={skill} location="global" onSave={save} onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('tab', { name: /skills:editor.tab_tools/ }));
    fireEvent.click(screen.getByText('lookup'));
    const input = screen.getByDisplayValue('first');
    input.focus();
    fireEvent.change(input, { target: { value: 'firstx' } });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'second' } });
    const submit = screen.getByRole('button', { name: 'common:actions.save' });
    fireEvent.click(submit);
    expect(save).not.toHaveBeenCalled();
    expect(screen.getAllByDisplayValue('second')).toHaveLength(2);
    fireEvent.change(input, { target: { value: 'renamed' } });
    fireEvent.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      embeddedTools: [expect.objectContaining({ inputSchema: {
        type: 'object', properties: { renamed: { type: 'string', minLength: 3 }, second: { type: 'number' } },
        required: ['renamed'], additionalProperties: false,
      } })],
    })));
  });
});
