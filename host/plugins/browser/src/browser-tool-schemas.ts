/**
 * Single source of truth for the JSON schemas of all `builtin-browser_*` + `builtin-webpage_save`
 * worker tools (21 tools, <= 2,500 tokens static schema budget).
 * 100% Web-API portable (no Node builtins or globals).
 */

import type { JsonValue } from './command-result.ts';

export interface BrowserWorkerToolSchema {
  name: string;
  description: string;
  inputSchema: JsonValue;
}

export function webpageSaveWorkerToolSchema(): BrowserWorkerToolSchema {
  return {
    name: 'builtin-webpage_save',
    description: 'Save Markdown webpage into VFS.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        content_type: { type: 'string' },
        folder_id: { type: 'string' },
      },
      required: ['url', 'content'],
      additionalProperties: false,
    },
  };
}

const SCHEMAS: readonly BrowserWorkerToolSchema[] = [
  {
    name: 'builtin-browser_open',
    description: 'Open URL in browser session and return snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        new_context: { type: 'boolean' },
        headless: { type: 'boolean' },
        ephemeral: { type: 'boolean' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_navigate',
    description: 'Navigate session (goto/back/forward/reload) and return snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'] },
        url: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_snapshot',
    description: 'Capture accessibility/DOM snapshot with e-refs.',
    inputSchema: {
      type: 'object',
      properties: {
        interactive_only: { type: 'boolean' },
        max_chars: { type: 'integer', minimum: 500, maximum: 24000 },
        start_index: { type: 'integer', minimum: 0 },
        diff: { type: 'boolean' },
        selector: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_screenshot',
    description: 'Capture screenshot artifact (optional annotations or [x0,y0,x1,y1] region).',
    inputSchema: {
      type: 'object',
      properties: {
        full_page: { type: 'boolean' },
        annotate: { type: 'boolean' },
        max_width: { type: 'integer', minimum: 200, maximum: 4096 },
        quality: { type: 'integer', minimum: 10, maximum: 100 },
        region: {
          type: 'array',
          items: { type: 'number' },
          minItems: 4,
          maxItems: 4,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_click',
    description: 'Click element by ref or (x, y) coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        element: { type: 'string' },
        double_click: { type: 'boolean' },
        button: { type: 'string', enum: ['left', 'middle', 'right'] },
        include_snapshot: { type: 'boolean' },
        diff_snapshot: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_type',
    description: 'Type into input by ref (password/OTP triggers user handoff).',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        element: { type: 'string' },
        text: { type: 'string' },
        clear: { type: 'boolean' },
        submit: { type: 'boolean' },
        include_snapshot: { type: 'boolean' },
        diff_snapshot: { type: 'boolean' },
      },
      required: ['ref', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_hover',
    description: 'Hover pointer over ref or (x, y) coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        element: { type: 'string' },
        include_snapshot: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_press_key',
    description: 'Press keyboard key (e.g. Enter, Escape, Tab) with optional modifiers.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] },
        },
        include_snapshot: { type: 'boolean' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_select_option',
    description: 'Select option values/labels in a <select> element by ref.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        values: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
        },
        element: { type: 'string' },
        include_snapshot: { type: 'boolean' },
        diff_snapshot: { type: 'boolean' },
      },
      required: ['ref', 'values'],
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_wait_for',
    description: 'Wait for visible text, CSS selector, or load_state.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        selector: { type: 'string' },
        load_state: {
          type: 'string',
          enum: ['load', 'domcontentloaded', 'networkidle', 'stable'],
        },
        timeout_ms: { type: 'integer', minimum: 100, maximum: 30000 },
        include_snapshot: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_extract_content',
    description: 'Extract clean Markdown/LaTeX/metadata content from active page.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['article', 'table', 'list', 'formula', 'metadata'],
        },
        max_chars: { type: 'integer', minimum: 500, maximum: 24000 },
        start_index: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_file_upload',
    description: 'Attach authorized runtime-root files to file input by ref.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        files: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: {
            type: 'object',
            properties: {
              root_id: { type: 'string' },
              relative_path: { type: 'string' },
            },
            required: ['root_id', 'relative_path'],
          },
        },
        element: { type: 'string' },
        include_snapshot: { type: 'boolean' },
      },
      required: ['ref', 'files'],
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_downloads',
    description: 'List session downloads and optionally wait for completion.',
    inputSchema: {
      type: 'object',
      properties: {
        wait_for_terminal: { type: 'boolean' },
        timeout_ms: { type: 'integer', minimum: 0, maximum: 30000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_scroll',
    description: 'Scroll page or ref element.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: {
          type: 'string',
          enum: ['up', 'down', 'left', 'right', 'top', 'bottom'],
        },
        amount: { type: 'number' },
        ref: { type: 'string' },
        include_snapshot: { type: 'boolean' },
        diff_snapshot: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_close',
    description: 'Close active browser session.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_tabs',
    description: 'List, open, switch, or close browser tabs.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'new', 'switch', 'close'] },
        url: { type: 'string' },
        tab_id: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_observe',
    description: 'Read console and/or network logs.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['console', 'network', 'both'] },
        level: { type: 'string' },
        status_min: { type: 'integer', minimum: 100, maximum: 599 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_batch',
    description: 'Run <=5 sequential actions with semantic checks and auto-halt.',
    inputSchema: {
      type: 'object',
      properties: {
        actions: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['click', 'type', 'select_option', 'press_key', 'hover', 'scroll', 'wait_for'] },
              ref: { type: 'string' },
              x: { type: 'number' },
              y: { type: 'number' },
              element: { type: 'string' },
              expected_role: { type: 'string' },
              expected_name: { type: 'string' },
              text: { type: 'string' },
              clear: { type: 'boolean' },
              submit: { type: 'boolean' },
              double_click: { type: 'boolean' },
              button: { type: 'string', enum: ['left', 'middle', 'right'] },
              key: { type: 'string' },
              modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] } },
              values: { type: 'array', items: { type: 'string' }, minItems: 1 },
              direction: { type: 'string', enum: ['up', 'down', 'left', 'right', 'top', 'bottom'] },
              amount: { type: 'number' },
              selector: { type: 'string' },
              load_state: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle', 'stable'] },
              timeout_ms: { type: 'integer', minimum: 100, maximum: 30000 },
            },
            required: ['action'],
            additionalProperties: false,
          },
        },
        return_observation: { type: 'string', enum: ['diff', 'snapshot', 'none'] },
      },
      required: ['actions'],
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_save_page',
    description: 'Save active page directly to VFS knowledge base (zero copy).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        folder_id: { type: 'string' },
        mode: { type: 'string', enum: ['article', 'full'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'builtin-browser_import_download',
    description: 'Import verified browser download into VFS knowledge base.',
    inputSchema: {
      type: 'object',
      properties: {
        download_id: { type: 'string' },
        folder_id: { type: 'string' },
        title: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  webpageSaveWorkerToolSchema(),
];

export const BROWSER_WORKER_TOOL_NAMES: readonly string[] = SCHEMAS.map(schema => schema.name);

export function browserWorkerToolSchemas(): BrowserWorkerToolSchema[] {
  return SCHEMAS.map(schema => ({
    name: schema.name,
    description: schema.description,
    inputSchema: schema.inputSchema,
  }));
}
