import { describe, expect, it } from 'vitest';
import { HEADLESS_ALLOWED_TOOLS } from '../../agent-workspace/api.ts';
import { LEGACY_HEADLESS_ALLOWED_TOOLS } from '../../agent-orchestration/api.ts';
import {
  BROWSER_PASSWORD_BLOCKED, BROWSER_TOOLS, annotateControlClaim, browserToolConcurrency, browserToolSensitivity,
  browserToolSensitivityForCall, browserUserTakeoverError, formatBrowserBatchApprovalSummary,
  isBrowserTool, isMutatingBrowserTool, isPasswordBlockedBridgeError,
  isUploadRootKind, mapBrowserToolBridgeError, mimeTypeForName,
} from '../src/tool-executor.ts';
import { BROWSER_WORKER_TOOL_NAMES, browserWorkerToolSchemas } from '../src/browser-tool-schemas.ts';
import type { BridgeError, JsonValue } from '../src/command-result.ts';

describe('src/chat_v2/tools/browser_executor.rs::tests', () => {
  it('can_handle_browser_tools', () => {
    expect(isBrowserTool('builtin-browser_open')).toBe(true);
    expect(isBrowserTool('browser_navigate')).toBe(true);
    expect(isBrowserTool('builtin-browser_snapshot')).toBe(true);
    expect(isBrowserTool('builtin-browser_screenshot')).toBe(true);
    expect(isBrowserTool('browser_click')).toBe(true);
    expect(isBrowserTool('builtin-browser_type')).toBe(true);
    expect(isBrowserTool('builtin-browser_file_upload')).toBe(true);
    expect(isBrowserTool('builtin-browser_downloads')).toBe(true);
    expect(isBrowserTool('browser_scroll')).toBe(true);
    expect(isBrowserTool('builtin-browser_back')).toBe(true);
    expect(isBrowserTool('browser_close')).toBe(true);
    expect(isBrowserTool('builtin-web_fetch')).toBe(false);
    expect(isBrowserTool('chatanki_run')).toBe(false);
  });

  it('sensitivity_matrix', () => {
    expect(browserToolSensitivity('builtin-browser_open')).toBe('high');
    expect(browserToolSensitivity('browser_navigate')).toBe('medium');
    expect(browserToolSensitivity('browser_click')).toBe('medium');
    expect(browserToolSensitivity('browser_type')).toBe('medium');
    expect(browserToolSensitivity('browser_file_upload')).toBe('high');
    expect(browserToolSensitivity('browser_downloads')).toBe('low');
    expect(browserToolSensitivity('browser_snapshot')).toBe('low');
    expect(browserToolSensitivity('browser_screenshot')).toBe('low');
    expect(browserToolSensitivity('browser_scroll')).toBe('low');
    expect(browserToolSensitivity('browser_back')).toBe('low');
    expect(browserToolSensitivity('browser_close')).toBe('medium');
  });

  it('concurrency_is_serial', () => {
    expect(browserToolConcurrency('browser_snapshot')).toBe('serial');
  });

  it('upload_root_allowlist_excludes_temp_and_skill_packages', () => {
    expect(isUploadRootKind('workspace')).toBe(true);
    expect(isUploadRootKind('authorized')).toBe(true);
    expect(isUploadRootKind('artifact')).toBe(true);
    expect(isUploadRootKind('temp')).toBe(false);
    expect(isUploadRootKind('skill_package')).toBe(false);
  });

  it('upload_mime_type_is_derived_from_safe_filename_only', () => {
    expect(mimeTypeForName('report.xlsx'))
      .toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(mimeTypeForName('unknown.bin')).toBe('application/octet-stream');
  });

  it('password_bridge_error_maps', () => {
    const error: BridgeError = {
      kind: 'Bridge',
      code: 'BLOCKED',
      message: 'password fields cannot be typed by agent bridge',
      details: { reason: 'password_field', ref: 'e1' },
    };
    expect(mapBrowserToolBridgeError(error)).toContain(BROWSER_PASSWORD_BLOCKED);
  });

  it('is_password_blocked_detects_reason', () => {
    expect(isPasswordBlockedBridgeError({
      kind: 'Bridge', code: 'BLOCKED', message: 'blocked',
      details: { reason: 'password_field' },
    })).toBe(true);
    expect(isPasswordBlockedBridgeError({
      kind: 'Bridge', code: 'BLOCKED', message: 'other',
      details: { reason: 'policy' },
    })).toBe(false);
  });

  it('mutating_tool_matrix', () => {
    expect(isMutatingBrowserTool('browser_open')).toBe(true);
    expect(isMutatingBrowserTool('browser_navigate')).toBe(true);
    expect(isMutatingBrowserTool('browser_click')).toBe(true);
    expect(isMutatingBrowserTool('browser_type')).toBe(true);
    expect(isMutatingBrowserTool('browser_scroll')).toBe(true);
    expect(isMutatingBrowserTool('browser_back')).toBe(true);
    expect(isMutatingBrowserTool('browser_close')).toBe(true);
    expect(isMutatingBrowserTool('browser_snapshot')).toBe(false);
    expect(isMutatingBrowserTool('browser_screenshot')).toBe(false);
    expect(isMutatingBrowserTool('browser_downloads')).toBe(false);
  });

  it('control_claim_annotation', () => {
    const plain: Record<string, JsonValue> = { ok: true };
    annotateControlClaim(plain, { claimedFromUser: false, reclaimedAfterUserTakeover: false });
    expect(plain).toEqual({ ok: true });

    const claimed: Record<string, JsonValue> = { ok: true };
    annotateControlClaim(claimed, { claimedFromUser: true, reclaimedAfterUserTakeover: false });
    expect(claimed.control_claimed_from_user).toBe(true);
    expect(claimed.control_notice).toBe('已从用户手中接管浏览器控制');
    expect(claimed.user_takeover_notice).toBeUndefined();

    const resumed: Record<string, JsonValue> = { ok: true };
    annotateControlClaim(resumed, { claimedFromUser: true, reclaimedAfterUserTakeover: true });
    expect(resumed.resumed_after_user_takeover).toBe(true);
    expect(String(resumed.user_takeover_notice)).toContain('接管冷却结束后');
  });

  it('not_in_headless_whitelist_names', () => {
    const names = [
      'builtin-browser_open',
      'builtin-browser_navigate',
      'builtin-browser_snapshot',
      'builtin-browser_click',
      'builtin-browser_type',
      'builtin-browser_scroll',
      'builtin-browser_back',
      'builtin-browser_close',
    ];
    for (const name of names) {
      expect(HEADLESS_ALLOWED_TOOLS).not.toContain(name);
      expect(LEGACY_HEADLESS_ALLOWED_TOOLS).not.toContain(name);
    }
  });

  it('user_takeover_err_is_structured_json', () => {
    const parsed = JSON.parse(browserUserTakeoverError()) as Record<string, JsonValue>;
    expect(parsed.code).toBe('USER_TAKEOVER');
    expect(parsed.hint).toBe('用户已接管浏览器，请询问用户或稍后再试');
    expect(parsed.retryable).toBe(true);
  });

  it('publishes all 21 slim worker tool schemas (<= 2,500 tokens, builtin-browser_back removed from static schema) with <= 5 batch steps', () => {
    const schemas = browserWorkerToolSchemas();
    expect(schemas).toHaveLength(21);
    expect(BROWSER_WORKER_TOOL_NAMES).toHaveLength(21);
    expect(BROWSER_WORKER_TOOL_NAMES).not.toContain('builtin-browser_back');
    expect(BROWSER_TOOLS).toHaveLength(21);
    expect(isBrowserTool('builtin-browser_back')).toBe(true);
    const compactJson = JSON.stringify(schemas);
    expect(compactJson.length).toBeLessThanOrEqual(9_000);
    expect(Math.ceil(compactJson.length / 4)).toBeLessThanOrEqual(2_500);
    expect(BROWSER_WORKER_TOOL_NAMES).toContain('builtin-webpage_save');
    expect(BROWSER_WORKER_TOOL_NAMES).toContain('builtin-browser_batch');
    expect(BROWSER_WORKER_TOOL_NAMES).toContain('builtin-browser_save_page');
    expect(BROWSER_WORKER_TOOL_NAMES).toContain('builtin-browser_import_download');
    for (const schema of schemas) {
      if (schema.name === 'builtin-webpage_save') continue;
      expect(schema.name.startsWith('builtin-browser_')).toBe(true);
      expect(isBrowserTool(schema.name)).toBe(true);
    }
    const snapSchema = schemas.find(s => s.name === 'builtin-browser_snapshot');
    const maxCharsProp = ((snapSchema?.inputSchema as Record<string, unknown>)?.properties as Record<string, Record<string, unknown>>)?.max_chars;
    expect(maxCharsProp?.maximum).toBe(24_000);

    const openProps = ((schemas.find(s => s.name === 'builtin-browser_open')?.inputSchema as Record<string, unknown>)?.properties as Record<string, unknown>);
    expect(openProps).toHaveProperty('ephemeral');

    const navProps = ((schemas.find(s => s.name === 'builtin-browser_navigate')?.inputSchema as Record<string, unknown>)?.properties as Record<string, Record<string, unknown>>);
    expect(navProps.action?.enum).toEqual(['goto', 'back', 'forward', 'reload']);

    const scrollProps = ((schemas.find(s => s.name === 'builtin-browser_scroll')?.inputSchema as Record<string, unknown>)?.properties as Record<string, Record<string, unknown>>);
    expect(scrollProps.direction?.enum).toEqual(['up', 'down', 'left', 'right', 'top', 'bottom']);

    const extractProps = ((schemas.find(s => s.name === 'builtin-browser_extract_content')?.inputSchema as Record<string, unknown>)?.properties as Record<string, Record<string, unknown>>);
    expect(extractProps.mode?.enum).toEqual(['article', 'table', 'list', 'formula', 'metadata']);

    const shotProps = ((schemas.find(s => s.name === 'builtin-browser_screenshot')?.inputSchema as Record<string, unknown>)?.properties as Record<string, Record<string, unknown>>);
    expect(shotProps.region?.minItems).toBe(4);
    expect(shotProps.region?.maxItems).toBe(4);

    const batchProps = ((schemas.find(s => s.name === 'builtin-browser_batch')?.inputSchema as Record<string, unknown>)?.properties as Record<string, Record<string, unknown>>);
    expect(batchProps.actions?.maxItems).toBe(5);
  });

  it('computes dynamic sensitivityLevelForCall and line-by-line batch approval summaries', () => {
    expect(browserToolSensitivityForCall('browser_tabs', { action: 'list' })).toBe('low');
    expect(browserToolSensitivityForCall('browser_tabs', { action: 'new', url: 'https://example.com' })).toBe('medium');
    expect(browserToolSensitivityForCall('browser_navigate', { action: 'back' })).toBe('low');
    expect(browserToolSensitivityForCall('browser_navigate', { action: 'reload' })).toBe('low');
    expect(browserToolSensitivityForCall('browser_navigate', { action: 'goto', url: 'https://example.com' })).toBe('medium');
    expect(browserToolSensitivityForCall('browser_batch', {
      actions: [{ action: 'hover', ref: 'e1' }, { action: 'scroll', direction: 'down' }],
    })).toBe('low');
    expect(browserToolSensitivityForCall('browser_batch', {
      actions: [{ action: 'type', ref: 'e2', text: 'hello' }],
    })).toBe('medium');
    expect(browserToolSensitivityForCall('browser_batch', {
      actions: [{ action: 'type', ref: 'e2', text: 'ans' }, { action: 'click', ref: 'e9', element: '交卷' }],
    })).toBe('high');
    expect(browserToolSensitivityForCall('browser_batch', {
      actions: [{ action: 'click', ref: 'e9', element: '確認送出' }],
    })).toBe('high');
    expect(browserToolSensitivityForCall('browser_batch', {
      actions: [{ action: 'click', ref: 'e9', element: 'Publish Post' }],
    })).toBe('high');
    expect(browserToolSensitivityForCall('browser_batch', {
      actions: [{ action: 'type', ref: 'e2', text: 'q', submit: true }],
    })).toBe('high');
    expect(browserToolSensitivityForCall('browser_batch', {
      actions: [{ action: 'press_key', key: 'Enter' }],
    })).toBe('high');
    expect(browserToolSensitivityForCall('browser_batch', {
      actions: [{ action: 'click', ref: 'e9' }],
    })).toBe('high');

    const summary = formatBrowserBatchApprovalSummary({
      actions: [
        { action: 'type', ref: 'e2', element: 'Search', text: 'CS101' },
        { action: 'click', ref: 'e5', element: '提交' },
      ],
    });
    expect(summary).toContain('1. type [e2] "Search"');
    expect(summary).toContain('2. click [e5] "提交"');
  });
});
