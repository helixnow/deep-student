import { focusChat } from '../support/renderer.ts';
import { expect, test } from '@playwright/test';
import type { LoadSessionResponse } from '../../../../../contracts/ipc/generated/L04-chat-session.ts';
import { launchApp } from '../support/app.ts';
import { REPLY_TEXT, startFakeLlm } from '../support/fake-llm.ts';
import { configureFakeModel } from '../support/llm-config.ts';
import { passFirstRun, waitForBridge } from '../support/onboarding.ts';

test('missing model keeps the question in the composer through Settings until it can be sent', async () => {
  const app = await launchApp({ label: 'missing-model-draft' });
  let llm: Awaited<ReturnType<typeof startFakeLlm>> | undefined;
  try {
    const { page } = app;
    await waitForBridge(page);
    await app.call('plugin:host|status', {}, 90_000);
    await passFirstRun(page);
    await focusChat(page);
    const focused = page.locator('[data-wb-window][data-focused="true"]');
    const input = focused.getByTestId('input-bar-v2-textarea');
    const setup = focused.getByTestId('chat-configure-api-key-btn');
    const question = '添加模型后继续发送这条草稿';
    await expect(setup).toBeVisible();
    await input.fill(question);
    await focused.getByTestId('btn-send').click();
    await expect(setup).toBeFocused();
    await expect(input).toHaveValue(question);

    await setup.click();
    await expect(focused.locator('[data-wb-settings-active-tab="apis"]')).toBeVisible();
    expect(app.wire().filter(row => row.kind === 'renderer-invoke' && row.message?.cmd === 'chat_v2_send_message')).toHaveLength(0);
    llm = await startFakeLlm();
    await configureFakeModel(app, llm.baseUrl);
    await focused.locator('.wb-traffic-close').click();
    await expect(input).toBeVisible();
    await expect(input).toHaveValue(question);
    await expect(setup).toBeHidden();
    await focused.getByTestId('btn-send').click();
    await expect(page.getByText(REPLY_TEXT)).toBeVisible();
    expect(llm.streamRequests()).toHaveLength(1);
    expect(JSON.stringify(llm.streamRequests()[0]?.body)).toContain(question);
  } finally {
    try { await app.close(); } finally { await llm?.close(); }
  }
});

test('a model lost after composer preflight preserves the failed turn across reload for in-place retry', async () => {
  const app = await launchApp({ label: 'missing-model-retry' });
  let llm: Awaited<ReturnType<typeof startFakeLlm>> | undefined;
  try {
    const { page } = app;
    await waitForBridge(page);
    await app.call('plugin:host|status', {}, 90_000);
    await passFirstRun(page);
    await focusChat(page);
    // Simulate another window removing the model before this composer receives
    // the change event. This exercises the Host error path behind the UI guard.
    llm = await startFakeLlm();
    await configureFakeModel(app, llm.baseUrl);
    await expect(page.getByTestId('chat-configure-api-key-btn')).toBeHidden();
    await app.call('save_model_profiles', { profiles: [] });
    const question = '没有配置模型时也要保留这条问题';
    await page.getByTestId('input-bar-v2-textarea').first().fill(question);
    await page.getByTestId('btn-send').first().click();
    const error = 'LLM error: 没有可用的文本或多模态生成模型';
    await expect(page.getByRole('button', { name: /^(重试|Retry)$/ })).toBeVisible();
    // The window still has a selected model, so only the Host knows it is missing.
    // The error explains how to recover; the refreshed composer below links to Settings.
    await expect(page.locator('.chat-message-failure')).toHaveText('尚未配置对话模型。可在设置中配置模型，再重试这条消息。');

    const send = app.wire().find(row => row.kind === 'renderer-invoke' && row.message?.cmd === 'chat_v2_send_message');
    const { request: { sessionId } } = JSON.parse((send?.message?.payload as { data: string }).data);
    const load = () => app.call<LoadSessionResponse>('chat_v2_load_session', { sessionId });
    const failed = await load();
    expect(failed.messages.map(message => message.role)).toEqual(['user', 'assistant']);
    const [user, reply] = failed.messages;
    if (!user || !reply) throw new Error('Expected user and assistant messages after a model error');
    expect(failed.blocks).toEqual(expect.arrayContaining([
      expect.objectContaining({ messageId: user.id, content: question }),
      expect.objectContaining({ messageId: reply.id, status: 'error', error }),
    ]));

    const title = '无模型重试验证';
    await app.call('chat_v2_update_session_settings', { sessionId, settings: { title } });
    await page.reload();
    await waitForBridge(page);
    // Workbench restores Chat on reload. Clicking its icon while the sidebar
    // mounts would minimise the window before the saved thread can be selected.
    const focused = page.locator('[data-wb-window][data-focused="true"]');
    await focused.getByLabel(title, { exact: true }).click();
    await expect(page.getByText(question, { exact: true })).toBeVisible();
    await expect(page.locator('.chat-message-failure')).toContainText('没有可用的文本或多模态生成模型');

    const setup = focused.getByTestId('chat-configure-api-key-btn');
    await expect(setup).toBeVisible();
    await setup.click();
    await expect(focused.locator('[data-wb-settings-active-tab="apis"]')).toBeVisible();
    await configureFakeModel(app, llm.baseUrl);
    await focused.locator('.wb-traffic-close').click();
    await expect(focused.getByTestId('input-bar-v2-textarea')).toBeVisible();
    await expect(setup).toBeHidden();
    await focused.getByRole('button', { name: /^(重试|Retry)$/ }).click();
    await expect(page.getByText(REPLY_TEXT)).toBeVisible();
    await expect.poll(() => app.call('chat_v2_has_active_stream', { sessionId })).toBe(false);
    const retried = await load();
    expect(retried.messages.map(message => message.id)).toEqual([user.id, reply.id]);
    expect(llm.streamRequests()).toHaveLength(1);
    expect(JSON.stringify(llm.streamRequests()[0]?.body)).toContain(question);
  } finally {
    try { await app.close(); } finally { await llm?.close(); }
  }
});
