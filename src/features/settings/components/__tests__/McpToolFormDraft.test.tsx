import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { McpEnvironmentEditor, environmentValues } from '../mcp-editor/McpEnvironmentEditor';
import type { McpEnvRow, McpToolModalState } from '../mcp-editor/types';
import { switchToolMode } from '../mcp-editor/mcpToolDraft';

const t = ((key: string) => key) as never;

it('preserves environment rows through intermediate edits and refuses a duplicate name', () => {
  const initial = [{ id: 1, name: 'ENV_1', value: 'alpha' }, { id: 2, name: 'ENV_2', value: 'beta' }];
  let latest: McpEnvRow[] = initial;
  function Form() {
    const [rows, setRows] = React.useState(initial);
    return <McpEnvironmentEditor rows={rows} onChange={value => { latest = value; setRows(value); }} />;
  }
  render(<Form />);
  const first = screen.getAllByRole('textbox')[0];
  first.focus();
  for (const value of ['P', 'PL', 'PLA', 'PLAN', 'ENV_2']) {
    fireEvent.change(first, { target: { value } });
    expect(first).toHaveFocus();
  }
  expect(first).toHaveAttribute('aria-invalid', 'true');
  expect(environmentValues(latest)).toBeNull();
  expect(latest.map(row => row.value)).toEqual(['alpha', 'beta']);
  fireEvent.change(first, { target: { value: 'PLAN' } });
  expect(environmentValues(latest)).toEqual({ PLAN: 'alpha', ENV_2: 'beta' });
});

it('reads the edited JSON before switching to the form and keeps unsupported JSON intact', () => {
  const server = { type: 'streamable_http', url: 'https://example.invalid/new', namespace: 'new', env: { PLAN: 'AAA', ALT: 'BBB' } };
  const json = { mcpServers: { New: server } };
  const state: McpToolModalState = { open: true, index: null, mode: 'json', jsonInput: JSON.stringify(json),
    draft: { name: 'Original', id: 'demo', transportType: 'sse', endpoint: 'https://example.invalid' } };
  const form = switchToolMode(state, 'form', t);
  expect(form.draft).toMatchObject({ name: 'New', id: 'demo', endpoint: server.url, namespace: 'new', env: server.env });
  expect(JSON.parse(switchToolMode(form, 'json', t).jsonInput)).toEqual(json);
  for (const jsonInput of ['{', '{"mcpServers":{"a":{},"b":{}}}', '{"mcpServers":{"a":{"unknown":42}}}']) {
    const next = switchToolMode({ ...state, jsonInput }, 'form', t);
    expect(next.mode).toBe('json');
    expect(next.jsonInput).toBe(jsonInput);
    expect(next.error).toBeTruthy();
  }
});
