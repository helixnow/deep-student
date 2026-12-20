import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash } from '@phosphor-icons/react';
import { Input } from '@/components/ui/shad/Input';
import { DsButton } from '@/components/ui/DsButton';
import type { McpEnvRow } from './types';

export function environmentRows(env: Record<string, string> = {}): McpEnvRow[] {
  return Object.entries(env).map(([name, value], id) => ({ id, name, value }));
}

function invalidName(rows: McpEnvRow[], row: McpEnvRow) {
  if (!row.name.trim()) return 'settings:mcp_server_edit.env_name_required';
  if (rows.some(other => other.id !== row.id && other.name === row.name)) {
    return 'settings:mcp_server_edit.env_name_duplicate';
  }
}

// Keep row identity and order independent of names until the edit is valid.
// In particular, typing a duplicate must not replace the other row's value.
export function environmentValues(rows: McpEnvRow[]) {
  return rows.some(row => invalidName(rows, row))
    ? null
    : Object.fromEntries(rows.map(row => [row.name, row.value]));
}

export function McpEnvironmentEditor({ rows, onChange, desktop = false }: {
  rows: McpEnvRow[];
  onChange: (rows: McpEnvRow[]) => void;
  desktop?: boolean;
}) {
  const { t } = useTranslation(['settings', 'common']);
  const prefix = useId();
  const add = () => {
    let n = 1;
    while (rows.some(row => row.name === `ENV_${n}`)) n++;
    const id = (rows.at(-1)?.id ?? -1) + 1;
    onChange([...rows, { id, name: `ENV_${n}`, value: '' }]);
  };
  const update = (row: McpEnvRow) => onChange(rows.map(item => item.id === row.id ? row : item));
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-sm font-medium">{t('settings:mcp_server_edit.env_vars')}</legend>
      {rows.map((row, index) => {
        const error = invalidName(rows, row);
        const errorId = `${prefix}-error-${row.id}`;
        const label = { index: index + 1, name: row.name };
        return (
          <div key={row.id} className="space-y-1">
            <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
              <Input className="min-w-0 flex-1" value={row.name}
                aria-label={t('settings:mcp_server_edit.env_name', label)}
                aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined}
                placeholder={t('settings:placeholders.env_key')}
                onChange={e => update({ ...row, name: e.target.value })} />
              <Input className="min-w-0 flex-1" value={row.value}
                aria-label={t('settings:mcp_server_edit.env_value', label)}
                placeholder={t('settings:placeholders.env_value')}
                onChange={e => update({ ...row, value: e.target.value })} />
              <DsButton type="button" variant="ghost" iconOnly size="sm"
                aria-label={t('settings:mcp_server_edit.env_remove', label)}
                className="self-end max-sm:!h-11 max-sm:!w-11 sm:self-auto [@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!min-w-11"
                onClick={() => onChange(rows.filter(item => item.id !== row.id))}>
                <Trash className="h-4 w-4" />
              </DsButton>
            </div>
            {error && <p id={errorId} role="alert" className="text-xs text-destructive">{t(error)}</p>}
          </div>
        );
      })}
      <DsButton type="button" variant="outline" size="sm" onClick={add}
        className="min-h-11 sm:min-h-0 [@media(pointer:coarse)]:!min-h-11">
        <Plus className="mr-1 h-4 w-4" />
        {desktop ? t('settings:mcp_server_edit.add') : t('settings:mcp_descriptions.add_env')}
      </DsButton>
    </fieldset>
  );
}
