import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTemplateAgentSurface } from '@/features/workbench/apps/system/agentSurfaceRegistry';
import { templateManager } from '@/data/ankiTemplates';
import TemplateManagementApp from '../TemplateManagementApp';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/layout', () => ({ useMobileHeader: vi.fn() }));
vi.mock('@/components/layout/DesktopHeaderContext', () => ({
  useDesktopHeader: vi.fn(),
  useHasDesktopHeaderHost: () => false,
}));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isSmallScreen: false }) }));
vi.mock('@/debug-panel/hooks/usePageLifecycle', () => ({
  usePageMount: vi.fn(),
  pageLifecycleTracker: { log: vi.fn() },
}));

const first = {
  id: 'a', name: 'Original', description: 'Sample card', version: '1.0.0',
  fields: ['Front'], note_type: 'Basic', generation_prompt: 'Sample',
  front_template: '{{Front}}', back_template: '{{Front}}', css_style: '',
  field_extraction_rules: { Front: { field_type: 'Text', is_required: true, description: 'Question' } },
  is_active: true, is_built_in: false, updated_at: '2026-01-01', created_at: '2026-01-01',
};
const second = { ...first, id: 'b', name: 'Second' };

async function openLibrary() {
  render(<TemplateManagementApp workbenchWindowId="templates" />);
  await screen.findByText('Original');
  return getTemplateAgentSurface('templates')!;
}

describe('TemplateManagementApp editor sessions', () => {
  let latest = first;
  beforeEach(() => {
    latest = first;
    invoke.mockReset().mockImplementation(async (command, args) => {
      if (command === 'get_all_custom_templates') return [latest, second];
      if (command === 'update_custom_template' && args.request.expected_version !== latest.version) {
        throw new Error('optimistic_lock_failed');
      }
      return null;
    });
  });

  it('renders the same Anki body as the library in light and dark previews', async () => {
    await openLibrary();
    const frame = () => document.querySelector('iframe')?.getAttribute('srcdoc');
    expect(frame()).toContain('<body class="card">');
    fireEvent.click(screen.getAllByRole('button', { name: 'edit_tooltip' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'preview_data' }));
    expect(frame()).toContain('<body class="card">');
    fireEvent.click(screen.getByRole('button', { name: 'templateEditor.switchToDarkPreview' }));
    expect(frame()).toContain('<body class="card nightMode night_mode">');
    fireEvent.click(screen.getByRole('button', { name: 'templateEditor.switchToLightPreview' }));
    expect(frame()).toContain('<body class="card">');
  });

  it('creates a template with field edits intact, then reopens it from the refreshed library', async () => {
    const surface = await openLibrary();
    fireEvent.click(screen.getByRole('button', { name: 'tab_create' }));
    fireEvent.change(screen.getByLabelText('template_name_label'), { target: { value: 'New card' } });
    fireEvent.change(screen.getByLabelText('form_description'), { target: { value: 'New description' } });
    fireEvent.click(screen.getByRole('button', { name: 'preview_data' }));
    fireEvent.change(screen.getByDisplayValue('example_question'), { target: { value: 'New question' } });
    invoke.mockImplementationOnce(async (_cmd, { request }) => {
      latest = { ...latest, ...request, id: 'created' };
      return latest.id;
    });
    fireEvent.click(screen.getByText('submit_create'));
    await screen.findByText('New card');
    expect(invoke).toHaveBeenCalledWith('create_custom_template', {
      request: expect.objectContaining({ name: 'New card', description: 'New description' }),
    });
    act(() => { expect(surface.openTemplate('created')).toBe(true); });
    fireEvent.click(screen.getByRole('button', { name: 'preview_data' }));
    expect(screen.getByDisplayValue('New question')).toBeInTheDocument();
  });

  it('keeps the original edit version across focus refresh and reopening the same template', async () => {
    const surface = await openLibrary();
    act(() => { surface.openTemplate(first.id); });
    fireEvent.change(screen.getByDisplayValue('Original'), { target: { value: 'Local draft' } });
    latest = { ...first, version: '1.0.1', name: 'Concurrent edit' };
    fireEvent.focus(window);
    await waitFor(() => expect(templateManager.getTemplateById(first.id)?.version).toBe('1.0.1'));
    act(() => { expect(surface.openTemplate(first.id)).toBe(true); });
    fireEvent.click(screen.getByText('submit_save'));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('update_custom_template', {
      templateId: first.id,
      request: expect.objectContaining({ expected_version: first.version, name: 'Local draft' }),
    }));
    expect(await screen.findByDisplayValue('Local draft')).toBeInTheDocument();
    expect(surface.snapshot().error).toContain('optimistic_lock_failed');
  });

  it('protects unsaved new drafts from agent navigation and permits a switch after discard', async () => {
    const surface = await openLibrary();
    fireEvent.click(screen.getByRole('button', { name: 'tab_create' }));
    fireEvent.change(screen.getByLabelText('template_name_label'), { target: { value: 'New draft' } });
    act(() => { expect(surface.openTemplate(second.id)).toBe(false); });
    expect(screen.getByDisplayValue('New draft')).toBeInTheDocument();
    fireEvent.click(screen.getByText('anki:templateEditor.discardChanges'));
    act(() => { expect(surface.openTemplate(second.id)).toBe(true); });
    expect(screen.getByDisplayValue('Second')).toBeInTheDocument();
  });

  it('prevents leaving during a pending save and unlocks the same draft for retry after failure', async () => {
    const surface = await openLibrary();
    act(() => { surface.openTemplate(first.id); });
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => { fail = reject; });
    invoke.mockImplementationOnce(() => pending);
    fireEvent.click(screen.getByText('submit_save'));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('update_custom_template', expect.anything()));
    expect(screen.getByDisplayValue('Original').closest('[inert]')).not.toBeNull();
    fireEvent.click(screen.getByText('back_to_browse'));
    act(() => { expect(surface.openTemplate(second.id)).toBe(false); });
    await act(async () => { fail(new Error('write failed')); });
    expect(screen.getByDisplayValue('Original').closest('[inert]')).toBeNull();
    expect(surface.snapshot().error).toContain('write failed');
    fireEvent.click(screen.getByText('submit_save'));
    await waitFor(() => expect(surface.snapshot().activeTab).toBe('browse'));
    expect(surface.snapshot().error).toBeNull();
  });
});
