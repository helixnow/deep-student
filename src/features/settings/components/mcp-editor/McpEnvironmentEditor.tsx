import { useId, useLayoutEffect, useRef, type CompositionEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowCounterClockwise, Plus, Trash } from '@phosphor-icons/react';
import { Input } from '@/components/ui/shad/Input';
import { DsButton } from '@/components/ui/DsButton';
import type { McpEnvRemoval, McpEnvRow } from './types';

export function environmentRows(env: Record<string, string> = {}): McpEnvRow[] {
  return Object.entries(env).map(([name, value], id) => ({ id, name, value }));
}

function invalidNames(rows: McpEnvRow[]) {
  const seen = new Set<string>();
  const errors = new Map<string, string>();
  for (const { name } of rows) {
    if (!name.trim()) errors.set(name, 'settings:mcp_server_edit.env_name_required');
    else if (seen.has(name)) errors.set(name, 'settings:mcp_server_edit.env_name_duplicate');
    seen.add(name);
  }
  return errors;
}

// Keep row identity and order independent of names until the edit is valid.
// In particular, typing a duplicate must not replace the other row's value.
export function environmentValues(rows: McpEnvRow[]) {
  return invalidNames(rows).size ? null : Object.fromEntries(rows.map(row => [row.name, row.value]));
}

export function McpEnvironmentEditor({ rows, onChange, desktop = false, removed }: {
  rows: McpEnvRow[];
  onChange: (rows: McpEnvRow[], removed?: McpEnvRemoval) => void;
  desktop?: boolean;
  removed?: McpEnvRemoval;
}) {
  const { t } = useTranslation(['settings', 'common']);
  const prefix = useId();
  const errors = invalidNames(rows);
  const group = useRef<HTMLFieldSetElement>(null);
  const nextFocus = useRef<{ id?: number; select?: boolean }>();
  useLayoutEffect(() => {
    const target = nextFocus.current;
    if (!target) return;
    nextFocus.current = undefined;
    const control = group.current?.querySelector<HTMLInputElement | HTMLButtonElement>(
      target.id == null ? '[data-env-add]' : `[data-env-field="name-${target.id}"]`,
    );
    control?.focus();
    if (target.select && control instanceof HTMLInputElement) control.select();
  }, [rows]);

  const add = () => {
    const names = new Set(rows.map(row => row.name));
    let n = 1;
    while (names.has(`ENV_${n}`)) n++;
    const id = Math.max(rows.at(-1)?.id ?? -1, removed?.row.id ?? -1) + 1;
    nextFocus.current = { id, select: true };
    onChange([...rows, { id, name: `ENV_${n}`, value: '' }], removed);
  };
  const remove = (row: McpEnvRow, index: number) => {
    nextFocus.current = { id: (rows[index + 1] ?? rows[index - 1])?.id };
    onChange(rows.filter(item => item.id !== row.id), { row, index });
  };
  const undo = () => {
    if (!removed) return;
    const next = [...rows];
    next.splice(removed.index, 0, removed.row);
    nextFocus.current = { id: removed.row.id };
    onChange(next);
  };
  // A layout switch can detach the input without compositionend or blur.
  // Leave the shared Input in charge of the IME until that last moment.
  const composing = useRef<() => void>();
  useLayoutEffect(() => () => { composing.current?.(); }, []);
  const update = (row: McpEnvRow) => {
    composing.current = undefined;
    onChange(rows.map(item => item.id === row.id ? row : item), removed);
  };
  const composition = (row: McpEnvRow, key: 'name' | 'value') => desktop ? {} : ({
    onCompositionStart: (event: CompositionEvent<HTMLInputElement>) => {
      const input = event.currentTarget;
      composing.current = () => update({ ...row, [key]: input.value });
    },
    onCompositionEnd: () => { composing.current = undefined; },
    onBlur: () => { composing.current = undefined; },
  });
  return (
    <fieldset ref={group} className="min-w-0 space-y-2">
      <legend className="text-sm font-medium">{t('settings:mcp_server_edit.env_vars')}</legend>
      {rows.map((row, index) => {
        const error = errors.get(row.name);
        const errorId = `${prefix}-error-${row.id}`;
        const label = { index: index + 1, name: row.name };
        return (
          <div key={row.id} className="space-y-1">
            <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
              <Input className="min-w-0 sm:flex-1" value={row.name} data-env-field={`name-${row.id}`} {...composition(row, 'name')}
                aria-label={t('settings:mcp_server_edit.env_name', label)}
                aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined}
                placeholder={t('settings:placeholders.env_key')}
                onChange={e => update({ ...row, name: e.target.value })} />
              <Input className="min-w-0 sm:flex-1" value={row.value} data-env-field={`value-${row.id}`} {...composition(row, 'value')}
                aria-label={t('settings:mcp_server_edit.env_value', label)}
                placeholder={t('settings:placeholders.env_value')}
                onChange={e => update({ ...row, value: e.target.value })} />
              <DsButton type="button" variant="ghost" iconOnly size="sm"
                aria-label={t('settings:mcp_server_edit.env_remove', label)}
                className="self-end max-sm:min-h-[var(--touch-target-size)] max-sm:min-w-[var(--touch-target-size)] sm:self-auto"
                onClick={() => remove(row, index)}>
                <Trash className="h-4 w-4" />
              </DsButton>
            </div>
            {error && <p id={errorId} role="alert" className="text-xs text-destructive">{t(error)}</p>}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-2">
        <DsButton type="button" variant="outline" size="sm" data-env-add onClick={add}>
          <Plus className="mr-1 h-4 w-4" />
          {desktop ? t('settings:mcp_server_edit.add') : t('settings:mcp_descriptions.add_env')}
        </DsButton>
        {removed && (
          <DsButton type="button" variant="ghost" size="sm" onClick={undo}
            aria-label={t('settings:mcp_server_edit.env_undo_label', { index: removed.index + 1, name: removed.row.name })}>
            <ArrowCounterClockwise className="mr-1 h-4 w-4" />
            {t('settings:mcp_server_edit.env_undo')}
          </DsButton>
        )}
      </div>
    </fieldset>
  );
}
