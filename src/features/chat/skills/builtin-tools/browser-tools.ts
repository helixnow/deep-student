/**
 * 内置浏览器 Agent 工具组
 *
 * 操控 Workbench 共享浏览器会话（BrowserService + CDP / 原生桥）。
 * 静态只读页优先用 web_fetch；本技能用于交互 / JS 渲染 / 需登录内容 / 多标签页共视场景。
 */

import type { SkillDefinition } from '../types';

export const browserToolsSkill: SkillDefinition = {
  id: 'browser-tools',
  name: 'browser-tools',
  description:
    '内置浏览器操控：在共享网页会话中查看已共享标签页、打开、导航、AXTree 快照、正文提取、按需截图、受控批处理（≤5 步）、点击、输入、等待、滚动、一键存入学习空间、导入已下载学习文档、多标签管理与日志观测。静态只读页优先用 web-fetch；密码/验证码由用户手动接管并点击「我已完成，继续」交回。',
  version: '2.3.0',
  author: 'Deep Student',
  priority: 8,
  location: 'builtin',
  sourcePath: 'builtin://browser-tools',
  isBuiltin: true,
  disableAutoInvoke: false,
  skillType: 'standalone',
  content: `# 内置浏览器技能

在用户可见的共享浏览器会话中操作网页（桌面内嵌/独立窗口与远程画面流式交互）。受 \`tools.browser_agent\` 与 \`desktop.workbenchBrowserAgentControl\` 双闸约束。

## 何时用 web_fetch vs browser_*

优先 **builtin-web_fetch**：公开静态网页且无需登录、点击或前端 JS 渲染。

使用 **browser_*** 工具当：
- 学习者已在内置浏览器打开并共享标签页（先调 \`builtin-browser_tabs({ action: "list" })\` 或 \`builtin-browser_snapshot\`，严禁调 \`builtin-browser_open\` 覆盖用户页面）
- SPA / JS 渲染、点击/输入/下拉/滚动交互、多标签对比阅读
- 需登录内容（遇 \`BROWSER_PASSWORD_BLOCKED\` / \`USER_TAKEOVER\` 自动进入手动接管，等学习者点击「我已完成，继续」后基于新快照继续，严禁代填密码或重放受阻提交）
- 视觉核验图表、画布或复杂公式排版

## 推荐循环
1. 先读 \`builtin-browser_snapshot\`，连续交互优先 \`builtin-browser_batch\`（≤5 步，传 \`expected_role\`/\`expected_name\` 语义护栏）。
2. 阅读正文用 \`builtin-browser_extract_content\`（\`article\`/\`table\`/\`list\`/\`formula\`/\`metadata\`）；存学习空间用 \`builtin-browser_save_page\`；导入已校验下载文档用 \`builtin-browser_import_download\`。
3. 异步加载用 \`builtin-browser_wait_for\`（支持 \`stable\`）；任务结束调 \`builtin-browser_close\`。
`,
  embeddedTools: [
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
      description: 'Capture screenshot artifact (optional annotations or [x0,y0,x1,y1] region). Unavailable backends return available=false + reasonCode (绝不伪造).',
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
      description: 'Click element by snapshot ref or viewport (x, y).',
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
      description: 'Type text into input ref (password/OTP blocked for user takeover).',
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
      description: 'Hover pointer over ref or viewport (x, y).',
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
      description: 'Dispatch keyboard key press with optional modifiers.',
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
      description: 'Select option values/labels on <select> or ARIA combobox ref.',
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
      description: 'Wait for visible text, CSS selector, or load state.',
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
      description: 'Extract clean Markdown, tables, lists, formulas, or metadata from page.',
      inputSchema: {
        type: 'object',
        properties: {
          max_chars: { type: 'integer', minimum: 500, maximum: 24000 },
          start_index: { type: 'integer', minimum: 0 },
          mode: {
            type: 'string',
            enum: ['article', 'table', 'list', 'formula', 'metadata'],
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-browser_file_upload',
      description: 'Attach authorized runtime root files to file input ref (不会自动提交表单).',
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
      description: 'List or wait for managed browser downloads.',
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
      description: 'Scroll viewport or target element ref.',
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
      name: 'builtin-browser_back',
      description: 'Navigate back in browser history and return snapshot.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-browser_close',
      description: 'Close browser session.',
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
      description: 'Read console and network logs from browser session.',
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
      description: 'Execute up to 5 ordered UI steps with ref invariant checks.',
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
                action: {
                  type: 'string',
                  enum: ['click', 'type', 'select_option', 'press_key', 'hover', 'scroll', 'wait_for'],
                },
                ref: { type: 'string' },
                x: { type: 'number' },
                y: { type: 'number' },
                element: { type: 'string' },
                expected_role: { type: 'string' },
                expected_name: { type: 'string' },
                double_click: { type: 'boolean' },
                button: { type: 'string', enum: ['left', 'middle', 'right'] },
                text: { type: 'string' },
                clear: { type: 'boolean' },
                submit: { type: 'boolean' },
                values: { type: 'array', items: { type: 'string' } },
                key: { type: 'string' },
                modifiers: {
                  type: 'array',
                  items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] },
                },
                direction: {
                  type: 'string',
                  enum: ['up', 'down', 'left', 'right', 'top', 'bottom'],
                },
                amount: { type: 'number' },
                selector: { type: 'string' },
                load_state: {
                  type: 'string',
                  enum: ['load', 'domcontentloaded', 'networkidle', 'stable'],
                },
                timeout_ms: { type: 'integer', minimum: 100, maximum: 30000 },
              },
              required: ['action'],
              additionalProperties: false,
            },
          },
          return_observation: {
            type: 'string',
            enum: ['diff', 'snapshot', 'none'],
          },
        },
        required: ['actions'],
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-browser_save_page',
      description: 'Save active page as clean Markdown into study space.',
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
      description: 'Import verified browser download into study space.',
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
  ],
};
