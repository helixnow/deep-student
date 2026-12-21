import React from 'react';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getSkillsAgentSurface } from '@/features/workbench/apps/system/agentSurfaceRegistry';
import { skillRegistry } from '@/features/chat/skills/registry';
import { reloadSkills } from '@/features/chat/skills/loader';
import { SkillsManagementPage } from '../SkillsManagementPage';

const ipc = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isSmallScreen: false }) }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/features/chat/skills/builtin', () => ({
  getBuiltinSkills: () => [{
    id: 'tutor', sourcePath: 'builtin://tutor', isBuiltin: true, location: 'builtin',
    name: 'Tutor', description: 'Tutor description', author: 'Author', content: 'Default',
  }],
}));
vi.mock('@/features/chat/skills/builtin-tools', () => ({
  getBuiltinToolSkills: () => [{
    id: 'fixed-tools', sourcePath: 'builtin://fixed-tools', isBuiltin: true, location: 'builtin',
    name: 'Packaged tools', description: 'Host-provided', content: 'Fixed',
  }],
}));
vi.mock('@/features/chat/skills', async () => ({
  ...await import('@/features/chat/skills/api'),
  ...await import('@/features/chat/skills/parser'),
  ...await import('@/features/chat/skills/registry'),
  ...await import('@/features/chat/skills/loader'),
  ...await import('@/features/chat/skills/builtinStorage'),
  ...await import('@/features/chat/skills/builtin'),
  useSkillDefaults: () => ({ defaultIds: [], toggleDefault: vi.fn() }),
}));

const original = `---
name: Twin
description: Example
license: MIT
tags: [review]
homepage: https://example.invalid
user-invocable: false
argument-hint: input
requires: { bins: [example], extra: keep }
manifest-version: "2"
x-custom: { list: [a, b] }
embedded-tools:
  - name: example
    description: Original
    x-tool: keep
    inputSchema:
      type: object
      x-schema: keep
      properties:
        query: {type: string, minLength: 2}
      required: [query]
---
Original body`;
const pathOf = (id: string) => `/sandbox/${id}/SKILL.md`;
const files = new Map<string, string>();
const settings = new Map<string, string>();
let afterWrite: ((path: string) => void | Promise<void>) | undefined;
let beforeRead: ((path: string) => void | Promise<void>) | undefined;

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function open(id: string, windowId = 'skills') {
  const page = render(<SkillsManagementPage workbenchWindowId={windowId} />);
  const surface = getSkillsAgentSurface(windowId)!;
  await waitFor(() => expect(surface.snapshot().loading).toBe(false));
  act(() => { expect(surface.openSkill(id)).toBe(true); });
  const ui = within(page.container);
  const body = ui.getByTestId('skill-content-textarea');
  return {
    ...page, ui, surface, body,
    edit: (value: string) => fireEvent.change(body, { target: { value } }),
    save: () => fireEvent.submit(body.closest('form')!),
  };
}

// Exercise the page, controller, loader, registry, serializer and storage APIs together.
// Only IPC and the inventory of built-in skills are isolated from the application.
describe('skill editor persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    files.clear();
    settings.clear();
    afterWrite = undefined;
    beforeRead = undefined;
    files.set(pathOf('alpha'), original);
    files.set(pathOf('beta'), original);
    ipc.mockImplementation(async (cmd: string, args: Record<string, string>) => {
      switch (cmd) {
        case 'skill_list_directories':
          return args.path === '~/.deep-student/skills'
            ? [...files.keys()].map((file) => ({ name: file.split('/')[2], path: file.slice(0, -9) })) : [];
        case 'skill_read_file':
          await beforeRead?.(args.path);
          if (!files.has(args.path)) throw new Error('File not found');
          return { path: args.path, content: files.get(args.path) };
        case 'skill_update':
          if (args.expectedContent !== files.get(args.path)) {
            throw JSON.stringify({ code: 'SKILL_FILE_CHANGED', message: 'Skill file changed during save.' });
          }
          files.set(args.path, args.content);
          await afterWrite?.(args.path);
          return { path: args.path, content: args.content };
        case 'skill_probe_requires': return { bins: [], env: [], python_packages: [], invalid: [], missing_count: 0 };
        case 'get_setting': return settings.get(args.key) ?? null;
        case 'save_setting': settings.set(args.key, args.value); return;
        default: return [];
      }
    });
  });
  afterEach(() => {
    skillRegistry.clear();
    vi.unstubAllGlobals();
  });

  it('keeps unedited package metadata and nested extensions across a cold open by ID', async () => {
    const page = await open('beta');
    page.edit('# Updated');
    page.save();
    await waitFor(() => expect(page.surface.snapshot().editorOpen).toBe(false));
    page.unmount();
    skillRegistry.clear();
    const reopened = await open('beta');
    expect(reopened.body).toHaveValue('# Updated');
    expect(ipc).toHaveBeenCalledWith('skill_update', {
      path: pathOf('beta'), content: files.get(pathOf('beta')), expectedContent: original,
    });
    expect(files.get(pathOf('alpha'))).toBe(original);
    expect(skillRegistry.get('beta')).toMatchObject({
      license: 'MIT', tags: ['review'], userInvocable: false, argumentHint: 'input',
      requires: { bins: ['example'] }, manifestVersion: '2', preservedFrontmatter: { 'x-custom': { list: ['a', 'b'] } },
    });
    for (const key of ['extra', 'x-tool', 'x-schema']) expect(files.get(pathOf('beta'))).toContain(`${key}: keep`);
  });

  it.each(['changed', 'deleted'])('keeps the draft when the file was %s outside the registry', async (action) => {
    const page = await open('alpha');
    page.edit('Mine');
    if (action === 'deleted') files.delete(pathOf('alpha'));
    else files.set(pathOf('alpha'), original.replace('Original body', 'Theirs'));
    page.save();
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalled());
    expect(ipc.mock.calls.map(([cmd]) => cmd)).not.toContain('skill_update');
    expect(page.body).toHaveValue('Mine');
    expect(page.surface.snapshot().editorOpen).toBe(true);
  });

  it('does not trust a different body reloaded from the same path', async () => {
    const page = await open('alpha');
    page.edit('Mine');
    afterWrite = () => { files.set(pathOf('alpha'), original.replace('Original body', 'Theirs')); };
    page.save();
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalled());
    expect(ipc.mock.calls.map(([cmd]) => cmd)).not.toContain('chat_v2_set_skill_trust');
    expect(page.surface.snapshot().editorOpen).toBe(true);
    expect(page.body).toHaveValue('Mine');
  });

  it('protects newer edits in a second window after a registry refresh', async () => {
    const first = await open('alpha', 'first');
    const second = await open('alpha', 'second');
    first.edit('One');
    second.edit('Two');
    first.save();
    await waitFor(() => expect(first.surface.snapshot().editorOpen).toBe(false));
    await act(async () => { await reloadSkills(); });
    expect(second.body).toHaveValue('Two');
    second.save();
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledTimes(2));
    expect(skillRegistry.get('alpha')?.content).toBe('One');
    expect(second.surface.snapshot().editorOpen).toBe(true);
  });

  it('round-trips an explicitly cleared built-in author and preserves unrelated JSON keys', async () => {
    const key = 'skill.builtin.tutor.customization';
    settings.set(key, JSON.stringify({ content: 'Custom', future: { keep: true } }));
    const page = await open('tutor');
    expect(page.body).toHaveValue('Custom');
    fireEvent.change(page.ui.getByPlaceholderText('skills:editor.author_placeholder'), { target: { value: '' } });
    page.edit('Changed');
    page.save();
    await waitFor(() => expect(page.surface.snapshot().editorOpen).toBe(false));
    page.unmount();
    skillRegistry.clear();
    const cold = await open('tutor');
    expect(cold.body).toHaveValue('Changed');
    expect(cold.ui.getByPlaceholderText('skills:editor.author_placeholder')).toHaveValue('');
    expect(JSON.parse(settings.get(key)!)).toMatchObject({ future: { keep: true } });
  });
  it('edits a tool and its schema in place without stripping raw extensions', async () => {
    const page = await open('alpha');
    fireEvent.click(page.ui.getByRole('button', { name: 'example' }));
    fireEvent.change(page.ui.getByDisplayValue('query'), { target: { value: 'renamed' } });
    fireEvent.change(page.ui.getByDisplayValue('example'), { target: { value: 'local-lookup' } });
    fireEvent.change(page.ui.getByLabelText('skills:editor.related_skills'), { target: { value: 'beta' } });
    page.save();
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalled());
    expect(page.surface.snapshot().editorOpen).toBe(false);
    expect(skillRegistry.get('alpha')).toMatchObject({
      relatedSkills: ['beta'],
      embeddedTools: [{ name: 'local-lookup', inputSchema: {
        properties: { renamed: { minLength: 2 } }, required: ['renamed'],
      } }],
    });
    expect(files.get(pathOf('alpha'))).toContain('x-tool: keep');
    expect(files.get(pathOf('alpha'))).toContain('x-schema: keep');
  });

  it('preserves the file and draft if a tool edit exceeds the parser limit', async () => {
    const page = await open('alpha');
    fireEvent.click(page.ui.getByRole('button', { name: 'example' }));
    const description = page.ui.getByDisplayValue('Original');
    const large = 'x'.repeat(64 * 1024);
    fireEvent.change(description, { target: { value: large } });
    page.save();
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith(
      'error', 'skills:management.save_failed', `Error: ${i18n.t('skills:parser.frontmatterTooLong')}`,
    ));
    expect(ipc.mock.calls.map(([cmd]) => cmd)).not.toContain('skill_update');
    expect(files.get(pathOf('alpha'))).toBe(original);
    expect(description).toHaveValue(large);
    fireEvent.change(description, { target: { value: 'Revised' } });
    page.save();
    await waitFor(() => expect(page.surface.snapshot().editorOpen).toBe(false));
    expect(skillRegistry.get('alpha')?.embeddedTools?.[0].description).toBe('Revised');
  });

  it('keeps typing during a delayed refresh and isolates simultaneous submissions for one ID', async () => {
    const first = await open('alpha', 'first');
    const second = await open('alpha', 'second');
    const read = deferred();
    beforeRead = (path) => path === pathOf('alpha') ? read.promise : undefined;
    const refresh = reloadSkills();
    first.edit('Mine');
    second.edit('Other draft');
    await act(async () => { read.release(); await refresh; });
    expect(first.body).toHaveValue('Mine');
    expect(second.body).toHaveValue('Other draft');
    const gate = deferred();
    beforeRead = () => gate.promise;
    first.save();
    second.save();
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith(
      'error', 'skills:management.save_failed', expect.stringContaining('skills:management.save_verify_conflict'),
    ));
    expect(second.body).toHaveValue('Other draft');
    await act(async () => { gate.release(); });
    await waitFor(() => expect(first.surface.snapshot().editorOpen).toBe(false));
    expect(second.surface.snapshot().editorOpen).toBe(true);
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'skill_update')).toHaveLength(1);
  });

  it('allows reverse order acknowledgments for two same-named skills with distinct IDs', async () => {
    const first = await open('alpha', 'first');
    const second = await open('beta', 'second');
    const gate = deferred();
    afterWrite = (path) => path === pathOf('alpha') ? gate.promise : undefined;
    first.edit('Alpha changed');
    second.edit('Beta changed');
    first.save();
    second.save();
    await waitFor(() => expect(second.surface.snapshot().editorOpen).toBe(false));
    expect(first.surface.snapshot().editorOpen).toBe(true);
    expect(first.body).toHaveValue('Alpha changed');
    await act(async () => { gate.release(); });
    await waitFor(() => expect(first.surface.snapshot().editorOpen).toBe(false));
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'chat_v2_set_skill_trust').map(([, args]) => args.skillId))
      .toEqual(['beta', 'alpha']);
  });

  it('only retries its own write after a failed reread and accepts subsequent corrections', async () => {
    const page = await open('alpha');
    page.edit('First draft');
    afterWrite = () => {
      beforeRead = (path) => { if (path === pathOf('alpha')) throw new Error('offline'); };
    };
    page.save();
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalled());
    expect(page.surface.snapshot().editorOpen).toBe(true);
    expect(page.body).toHaveValue('First draft');
    const firstWrite = files.get(pathOf('alpha'));
    beforeRead = afterWrite = undefined;
    page.edit('Corrected draft');
    page.save();
    await waitFor(() => expect(page.surface.snapshot().editorOpen).toBe(false));
    expect(skillRegistry.get('alpha')?.content).toBe('Corrected draft');
    expect(ipc).toHaveBeenCalledWith('skill_update', {
      path: pathOf('alpha'), content: files.get(pathOf('alpha')), expectedContent: firstWrite,
    });
  });

  it('does not overwrite or delete a replacement from an old editor confirmation', async () => {
    const page = await open('beta');
    page.edit('Still local');
    fireEvent.click(page.ui.getByTestId('skill-editor-delete'));
    files.set(pathOf('beta'), original.replace('Original body', 'External edit'));
    const confirm = page.ui.getByRole('group', { name: 'skills:management.delete' });
    const button = confirm.querySelectorAll('button')[1];
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalled());
    expect(ipc.mock.calls.map(([cmd]) => cmd)).not.toContain('skill_delete');
    fireEvent.keyDown(confirm, { key: 'Escape' });
    expect(page.body).toHaveValue('Still local');
    expect(page.surface.snapshot().editorOpen).toBe(true);
  });

  it('detects changed built-in settings even without a registry notification', async () => {
    const key = 'skill.builtin.tutor.customization';
    const page = await open('tutor');
    page.edit('Local');
    settings.set(key, JSON.stringify({ content: 'External' }));
    page.save();
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalled());
    expect(JSON.parse(settings.get(key)!)).toEqual({ content: 'External' });
    expect(page.body).toHaveValue('Local');
    expect(page.surface.snapshot().editorOpen).toBe(true);
  });
  it('does not open a writable editor for built-in tool groups whose JSON is ignored on reload', async () => {
    settings.set('skill.builtin.fixed-tools.customization', JSON.stringify({ content: 'Ignored' }));
    render(<SkillsManagementPage workbenchWindowId="tools" />);
    const surface = getSkillsAgentSurface('tools')!;
    await waitFor(() => expect(surface.snapshot().loading).toBe(false));
    expect(skillRegistry.get('fixed-tools')?.content).toBe('Fixed');
    act(() => { expect(surface.openSkill('fixed-tools')).toBe(false); });
    expect(surface.snapshot().editorOpen).toBe(false);
    expect(showGlobalNotification).toHaveBeenCalledWith('info', 'skills:management.builtin_readonly');
  });

  it('rechecks the ID if a newer registry entry takes over during the last verification read', async () => {
    const page = await open('beta');
    page.edit('Mine');
    let reads = 0;
    afterWrite = () => {
      beforeRead = (path) => {
        if (path !== pathOf('beta') || ++reads !== 2) return;
        skillRegistry.register({ ...skillRegistry.get('beta')!, sourcePath: '/project/beta/SKILL.md', location: 'project' });
      };
    };
    page.save();
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalled());
    expect(ipc.mock.calls.map(([cmd]) => cmd)).not.toContain('chat_v2_set_skill_trust');
    expect(page.surface.snapshot().editorOpen).toBe(true);
    expect(page.body).toHaveValue('Mine');
  });
});
