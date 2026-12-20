import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { CustomAnkiTemplate } from '@/types';
import { TemplateBrowser } from './TemplateBrowser';

vi.mock('@/hooks/useMediaQuery', () => ({
  useMediaQuery: (query: string) => query === '(pointer: coarse)',
}));
vi.mock('@/components/SharedPreview', () => ({ IframePreview: () => null }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));

const template: CustomAnkiTemplate = {
  id: 'study', name: '复习问答', description: '复习要点', version: '1.0',
  preview_front: '', preview_back: '', note_type: 'Basic', fields: ['问题', '答案'],
  generation_prompt: '', front_template: '问题', back_template: '答案', css_style: '',
  field_extraction_rules: {}, created_at: '', updated_at: '', is_active: true, is_built_in: false,
};

describe('template touch actions', () => {
  it.each(['list', 'grid'] as const)('keeps edit visible and confirms deletion from the %s menu', (viewMode) => {
    const onDeleteTemplate = vi.fn();
    const onSelectTemplate = vi.fn();
    const onEditTemplate = vi.fn();
    render(
      <TemplateBrowser templates={[template]} totalCount={1} hasFilters={false} viewMode={viewMode}
        selectedTemplate={null} defaultTemplateId={null} isLoading={false} renderPreview={() => ''}
        onSelectTemplate={onSelectTemplate} onEditTemplate={onEditTemplate}
        onDeleteTemplate={onDeleteTemplate} onDuplicateTemplate={vi.fn()}
        onSetDefaultTemplate={vi.fn()} onExportTemplate={vi.fn()} />,
    );
    const item = screen.getByRole('listitem', { name: template.name });
    expect(within(item).queryByRole('button', { name: 'delete_tooltip' })).toBeNull();
    fireEvent.click(within(item).getByRole('button', { name: 'edit_tooltip' }));
    expect(onEditTemplate).toHaveBeenCalledWith(template);
    fireEvent.contextMenu(item, { clientX: 100, clientY: 100 });
    const menu = screen.getByRole('menu', { name: template.name });
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'delete_tooltip' }));
    expect(onSelectTemplate).not.toHaveBeenCalled();
    expect(onDeleteTemplate).not.toHaveBeenCalled();
    const alert = screen.getByRole('alert');
    fireEvent.click(within(alert).getByRole('button', { name: 'cancel_button' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onDeleteTemplate).not.toHaveBeenCalled();
  });
});
