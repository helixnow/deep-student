import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

import { TemplateManager } from '../ankiTemplates';

describe('TemplateManager lazy loading, recovery guard, and error formatting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('does not invoke Tauri commands eagerly during construction', () => {
    new TemplateManager();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('uses the cached version for legacy updates and ignores a version typed into a form', async () => {
    invokeMock.mockImplementation(async (cmd: string) => (
      cmd === 'get_all_custom_templates' ? [{ id: 'a', version: '1.1.0' }] : null
    ));
    const manager = new TemplateManager();
    await manager.loadTemplates();
    await manager.updateTemplate('a', { name: 'Updated', version: '9.9.9' });
    expect(invokeMock).toHaveBeenCalledWith('update_custom_template', {
      templateId: 'a',
      request: { name: 'Updated', expected_version: '1.1.0' },
    });
  });

  it('guards template loading while a data recovery shell is mounted', async () => {
    const shell = document.createElement('div');
    shell.setAttribute('data-recovery-shell', 'true');
    document.body.appendChild(shell);

    const manager = new TemplateManager();
    manager.getAllTemplates();
    manager.subscribe(() => undefined);
    await manager.loadTemplates();
    await manager.loadUserDefaultTemplate();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('formats structured object errors cleanly instead of logging raw objects or [object Object]', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'import_builtin_templates') {
        throw { code: 'MAINTENANCE', message: 'database is in maintenance mode' };
      }
      if (cmd === 'get_all_custom_templates') {
        throw { code: 'E_DB', message: 'templates table unavailable' };
      }
      return null;
    });

    const manager = new TemplateManager();
    await manager.loadTemplates();

    expect(warnSpy).toHaveBeenCalledWith(
      'Failed to sync builtin templates by version:',
      'database is in maintenance mode',
    );
    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to load templates from database:',
      'templates table unavailable',
    );
    for (const call of [...warnSpy.mock.calls, ...errorSpy.mock.calls]) {
      for (const arg of call) {
        expect(typeof arg).toBe('string');
        expect(String(arg)).not.toContain('[object Object]');
      }
    }
  });

  it('lazy-loads templates on first consumer access in normal mode', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'import_builtin_templates') return null;
      if (cmd === 'get_all_custom_templates') {
        return [{ id: 'tpl-1', name: 'Basic', is_active: true, is_built_in: true }];
      }
      if (cmd === 'get_default_template_id') return 'tpl-1';
      return null;
    });

    const manager = new TemplateManager();
    const received: unknown[] = [];
    manager.subscribe((templates) => received.push(templates));

    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('get_all_custom_templates');
      expect(received).toHaveLength(1);
    });
    expect(manager.getTemplateById('tpl-1')?.name).toBe('Basic');
  });
});
