import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { normalizeMcpToolList } from '../../mcpUtils';
import { ServerListItem } from '../ServerListItem';
import { ServerPreviewPanel } from '../ServerPreviewPanel';
import type { McpServer } from '../types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const map: Record<string, string> = {
        'settings:mcp_server_preview.name': 'Name',
        'settings:mcp_server_preview.namespace': 'Namespace',
        'settings:mcp_server_preview.transport_type': 'Transport',
        'settings:mcp_server_preview.url': 'URL',
        'settings:mcp_server_preview.command': 'Command',
        'settings:mcp_server_preview.not_set': 'Not set',
        'settings:mcp_transport.http_label': 'HTTP',
        'settings:mcp_transport.stdio_label': 'Stdio',
        'settings:mcp_server_list.tools': 'tools',
        'settings:mcp_server_list.toggle_enabled': 'Toggle',
      };
      return map[key] ?? key;
    },
  }),
}));

describe('MCP server URL backfill and auto-ID hiding', () => {
  it('backfills url from endpoint or fetch.url in normalizeMcpToolList for non-stdio servers', () => {
    const normalized = normalizeMcpToolList([
      {
        id: 'mcp_1796123456789',
        name: 'HTTP Probe',
        transportType: 'streamable_http',
        endpoint: 'https://example.com/mcp',
      },
      {
        id: 'mcp_1796123456790',
        name: 'SSE Probe',
        transportType: 'sse',
        fetch: { type: 'sse', url: 'https://example.com/sse' },
      },
    ]);

    expect(normalized[0]?.url).toBe('https://example.com/mcp');
    expect(normalized[1]?.url).toBe('https://example.com/sse');
  });

  it('hides auto-generated mcp_<timestamp> IDs and shows endpoint URL in ServerListItem and ServerPreviewPanel', () => {
    const server: McpServer = {
      id: 'mcp_1796123456789',
      name: 'Invalid HTTP Server',
      transportType: 'streamable_http',
      endpoint: 'https://invalid.example.com/mcp',
      enabled: true,
    };

    render(
      <ServerListItem
        server={server}
        cachedToolCount={0}
        toolNames={[]}
        expandedPanel="preview"
        onSave={() => true}
        onDelete={() => true}
        onToggleExpand={() => undefined}
        onTest={() => undefined}
        isTesting={false}
        disableTest={false}
      />,
    );

    expect(screen.queryByText('mcp_1796123456789')).toBeNull();
    expect(screen.getAllByText('https://invalid.example.com/mcp').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Not set')).toBeTruthy();
  });

  it('resolves fetch.url when url and endpoint are omitted in ServerPreviewPanel', () => {
    const server: McpServer = {
      id: 'mcp_1796999999999',
      name: 'Legacy SSE',
      transportType: 'sse',
      fetch: { type: 'sse', url: 'https://legacy.example.com/sse' },
    };

    render(<ServerPreviewPanel server={server} toolNames={[]} cachedToolCount={0} />);

    expect(screen.getByText('https://legacy.example.com/sse')).toBeTruthy();
    expect(screen.queryByText('mcp_1796999999999')).toBeNull();
  });
});
