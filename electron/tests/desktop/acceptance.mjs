// Manual desktop acceptance, isolated from user data. Requires dev Vite + built preload.
// node electron/tests/desktop/acceptance.mjs <scenario> [chat|responses] [astra]
// See README.md for the chat, handoff, card draft and native action scenarios.
import { _electron } from 'playwright';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { testModel, sample, keyboardValue, title, verified, firstRequest, instruction } from './test-model.mjs';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../../../',import.meta.url));
const fixtureDir = join(root,'electron/tests/desktop');
const profile = mkdtempSync(join(tmpdir(), 'deepstudent-desktop-test-'));
const scenario = process.argv[2] || 'edit';
const protocol = process.argv[3] === 'chat' ? 'openai_chat_completions' : 'openai_responses';
const model = process.argv[4] === 'astra' ? 'gpt-6.3-astra' : 'deepseek-flash';
const windows = process.platform === 'win32';
const command = join(profile, windows ? 'sample-window.exe' : 'sample-window');
const devUrl = process.env.DS_ELECTRON_DEV_URL || 'http://127.0.0.1:1422';
assert.ok(['127.0.0.1','localhost'].includes(new URL(devUrl).hostname));
const fromChat = ['draft','decline-first','handoff','handoff-http'].includes(scenario);
assert.ok(fromChat || ['edit','pointer','keyboard','gestures','activate','stop','hotkey','inflight','cross','decline','reject','followup','readonly','multi'].includes(scenario));
assert.ok(!windows || scenario !== 'draft', 'Lecture fixture requires macOS');
assert.ok(process.platform === 'darwin' || windows);
assert.ok(!windows || !['pointer','keyboard','gestures','activate','hotkey'].includes(scenario), 'These inputs use macOS fixtures');
console.log('Testing', scenario, model, protocol, 'in', profile);

if (windows) {
  const compiler = join(process.env.SystemRoot,'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  execFileSync(compiler, ['/nologo','/reference:System.Drawing.dll','/reference:System.Windows.Forms.dll',
    '/out:' + command, join(fixtureDir,'Fixture.cs')]);
} else execFileSync('xcrun', ['swiftc',join(fixtureDir,'fixture.swift'),'-o',command]);

const trace = [];
const pending = Promise.withResolvers();
const siteOrigin = 'https://example.com';
const server = testModel(scenario, trace, pending.resolve, siteOrigin);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = 'http://127.0.0.1:' + server.address().port + '/v1';
let electron, fixture, second, page;
const stopKey = 'CommandOrControl+Shift+F12';
const output = [];
const runtime = [];
async function capture(name) {
  const dest = join(profile, name + '.png');
  await page.screenshot({ path: dest, scale:'css', timeout:6000 });
  return dest;
}
async function ready(child) {
  child.stdout.on('data', d => output.push(String(d).trim()));
  if (!windows) {
    const lines = createInterface({input:child.stderr});
    const active = new Promise(resolve => {
      lines.on('line', line => { if (line === 'READY') resolve(true); });
      lines.on('close', () => resolve(false));
    });
    assert.ok(await Promise.race([active,delay(12000,false,{ref:false})]), 'sample window did not become active');
  }
  await page.waitForFunction(async ({pid,title}) => {
    const result = await window.__TAURI_INTERNALS__.invoke('desktop_control',{sessionId:'fixture',request:{op:'windows'}});
    return result.windows.some(w => w.id.startsWith(pid + '-') && w.title === title);
  }, {pid:child.pid,title:title+' '+child.pid}, {polling:400});
}

async function test() {
  electron = await _electron.launch({ executablePath: require('electron'), args: [join(fixtureDir,'app.mjs')],
    cwd: root, env: { ...process.env, DS_ELECTRON_DEV_URL: devUrl,
      DS_APP_DATA_DIR: join(profile,'data'), DS_ELECTRON_USER_DATA: join(profile,'chrome') } });
  electron.process().stderr.on('data', chunk => {
    const text = String(chunk);
    if (text.includes('Fixture navigation')) console.log(text.trim().slice(-135));
    if (/approval|fatal|fail|desktop|cancel/i.test(text)) runtime.push(text.slice(-440));
  });
  page = await electron.firstWindow();
  page.setDefaultTimeout(12000);
  await page.waitForFunction(() => !!window.__TAURI_INTERNALS__?.invoke);
  const invoke = (cmd, args = {}) => page.evaluate(async ([cmd,args]) =>
    window.__TAURI_INTERNALS__.invoke(cmd,args), [cmd,args]);
  const permissions = await invoke('desktop_control', { sessionId: 'fixture', request:{ op:'permissions' } });
  assert.ok(!permissions.locked && permissions.screenRecording && permissions.accessibility,
    'The app needs screen recording and accessibility access to run this test');
  if (scenario === 'cross') {
    await electron.evaluate(({app}, origin) => {
      app.on('web-contents-created', (_event, web) => {
        web.on('did-fail-load', (_e, code, message, url) => {
          if (url === origin + '/') console.error('Fixture navigation failed', code, message);
        });
        web.on('did-finish-load', () => {
          if (web.getURL() === origin + '/') {
            console.error('Fixture navigation loaded', web.getTitle());
          }
        });
      });
    }, siteOrigin);
    for (const key of ['desktop.workbenchMode','desktop.workbenchBrowserEnabled','desktop.workbenchBrowserAgentControl']) {
      await invoke('save_setting', { key, value:'true' });
    }
  }
  const vendors = await invoke('get_vendor_configs');
  const profiles = await invoke('get_model_profiles');
  const template = vendors.find(v => v.id === (model === 'deepseek-flash' ? 'builtin-deepseek' : 'builtin-openai'));
  assert.ok(template);
  const vendor = { ...template, id: 'local-test-vendor', name:'Local test', isBuiltin:false,
    apiKey:'fixture-no-real-key', apiKeys:[], baseUrl:api, apiProtocol:protocol };
  const original = profiles.find(m => m.model === model && m.vendorId === template.id);
  assert.ok(original);
  const config = { ...original, id:'local-test-model', vendorId:vendor.id, apiProtocol:protocol, label:'Test ' + model };
  await invoke('save_vendor_configs', { configs:[...vendors, vendor] });
  await invoke('save_model_profiles', { profiles:[...profiles, config] });
  await invoke('save_model_assignments', { assignments:{ ...await invoke('get_model_assignments'), model2_config_id:config.id } });
  const actual = (await invoke('get_api_configurations')).find(c => c.id === config.id);
  assert.equal(actual.baseUrl,api);
  assert.equal(actual.apiProtocol,protocol);
  assert.equal(actual.model,model);

  // Stub onboarding in this fresh test renderer. No agreement is signed or stored.
  await page.route('**/src/components/legal/UserAgreementDialog.tsx*', async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace('function useUserAgreement() {',
      'function useUserAgreement() {return {needsAgreement:false,checkAgreement:()=>{},acceptAgreement:()=>{}};');
    await route.fulfill({ response, body });
  });
  await page.addInitScript(dark => {
    localStorage.setItem('onboarding_completed_flows','["welcome-v1"]');
    if (dark) localStorage.setItem('dstu-theme-mode','dark');
  }, !!process.env.DS_TEST_DARK);
  await page.reload({ waitUntil: 'domcontentloaded' });
  if (process.env.DS_TEST_NARROW) await page.setViewportSize({ width:480,height:690 });
  const by = id => page.getByTestId(id).first();
  const button = name => page.getByRole('button',{ name, exact:true }).last();
  const expectReply = async value => page.getByText(value,{exact:true}).first().waitFor({timeout:20000});
  await by('wb-dock-item-chat').click({ timeout:45000 });
  await by('btn-toggle-attachments').waitFor();
  fixture = spawn(command,scenario === 'gestures' ? ['--gestures'] : scenario === 'draft' ? ['--study'] : [],{ stdio:['ignore','pipe','pipe'] });
  await ready(fixture);
  const caption = title + ' ' + fixture.pid;
  if (fromChat) {
    await by('input-bar-v2-textarea').fill(scenario.startsWith('handoff')
      ? '请把外部测试窗口里的文本框改成 DeepStudent 1214。' : '把讲义窗口这一页做成三张复习卡，保留出处，先让我核对。');
    await by('btn-send').click();
    await by('desktop-invite').getByText(firstRequest(scenario)).waitFor({timeout:20000});
    assert.equal(await page.getByRole('dialog',{ name:'电脑操作' }).count(),0);
    console.log('Question',await capture('invite'));
    if (scenario === 'decline-first') {
      await by('desktop-decline').click();
      await expectReply('Window request declined');
      await by('desktop-sharing').waitFor({state:'detached'});
      assert.deepEqual(output,[]);
      assert.equal(trace.length,1);
      assert.ok(trace[0].prompt);
      console.log('PASS',scenario,model,protocol);
      return;
    }
    await by('desktop-choose').click();
  } else {
    await by('btn-toggle-attachments').click();
    await by('plus-menu-desktop').click();
  }
  // Never approve an arbitrary window with a matching caption. Verify the selected PID as well.
  await page.getByRole('dialog',{ name:'电脑操作' }).waitFor();
  await page.getByText(caption,{ exact:true }).waitFor();
  const available = await invoke('desktop_control',{ sessionId:'fixture',request:{op:'windows'} });
  const matching = available.windows.filter(w => w.title === caption);
  assert.ok(matching.length === 1 && matching[0].id.startsWith(fixture.pid + '-'));
  await page.getByText(caption,{ exact:true }).click();
  if (!['readonly','multi','draft'].includes(scenario)) await page.getByRole('switch',{name:'允许编辑此窗口'}).click();
  await by('desktop-share').click();
  if (fromChat) {
    await page.getByRole('dialog',{name:'电脑操作'}).waitFor({state:'detached'});
    if (scenario === 'draft') {
      await by('desktop-card-draft').waitFor({timeout:22000});
      await expectReply('已生成复习卡草稿，请核对后保存。');
      await by('desktop-sharing').waitFor({state:'detached'});
      const draft = by('desktop-card-draft');
      const documents = () => invoke('list_document_sessions',{limit:50});
      const before = await documents();
      assert.equal(before.length,0);
      await by('desktop-source').click();
      assert.match(await by('desktop-card-source').innerText(),/与窗口文字一致/);
      assert.match(await by('desktop-card-source').innerText(),/合上书/);
      await button('下一张').click();
      await draft.getByRole('checkbox').uncheck();
      await button('下一张').click();
      await by('desktop-format-cloze').click();
      await by('desktop-edit-card').click();
      await draft.getByRole('textbox',{name:'问题'}).fill('交错练习可以用来区分___。');
      await by('desktop-edit-card').click();
      assert.match(await by('desktop-card-source').innerText(),/轮换练习/);
      assert.match(await by('desktop-save-cards').innerText(),/保存 2 张/);
      assert.equal((await documents()).length,0);
      console.log('Draft', await capture('draft'));
      await by('desktop-save-cards').click();
      await by('desktop-cards-saved').waitFor();
      const rows = await documents();
      assert.equal(rows.length,1);
      const documentId = rows[0].document_id ?? rows[0].documentId;
      assert.ok(documentId?.startsWith('desktop-cards-'));
      const saved = await invoke('get_document_cards',{ documentId });
      assert.equal(saved.length,2);
      assert.ok(saved.some(c => c.front === '交错练习可以用来区分{{c1::容易混淆的题型}}。'));
      assert.ok(saved.every(c => c.extra_fields?.Source.includes(caption) && c.extra_fields.Quote));
      assert.ok(!saved.some(c => c.extra_fields.Quote.includes('不同的日子')));
      await button('查看已存卡片').click();
      await by('desktop-cards-saved').getByText('容易混淆的题型',{exact:true}).waitFor();
      console.log('Saved',await capture('saved'));
      assert.equal(await by('desktop-save-cards').count(),0);
      assert.equal(trace.filter(t => t.bytes > 0).length,1);
    } else {
      let disconnected;
      if (scenario === 'handoff-http') {
        const response = await Promise.race([pending.promise, delay(20000, null,{ref:false})]);
        assert.ok(response, 'missing request with screenshot');
        disconnected = once(response, 'close');
      } else {
        await button('本次允许').waitFor({timeout:20000});
        console.log('Review',await capture('approval'));
      }
      await by('desktop-pause').click();
      if (disconnected) assert.ok(await Promise.race([disconnected, delay(8000,null,{ref:false})]));
      await by('desktop-paused').waitFor();
      await button('本次允许').waitFor({state:'detached'});
      const n = trace.length;
      await by('desktop-instruction').fill(instruction);
      assert.doesNotMatch(await page.locator('body').innerText(), /审批失败|工具审批中止/);
      console.log('Paused', await capture('paused'));
      assert.equal(trace.length,n,'model progressed during takeover');
      await by('desktop-resume').click();
      await expectReply('Handed back and observed again');
      assert.equal(trace.filter(t => t.observed).length,2);
      assert.equal(trace.filter(t => t.returned).length,1);
    }
    await by('desktop-sharing').waitFor({state:'detached'});
    assert.equal(await electron.evaluate(({globalShortcut}, key) => globalShortcut.isRegistered(key), stopKey), false);
    assert.deepEqual(output,[]);
    console.log('PASS',scenario,model,protocol);
    return;
  }
  const preview = page.locator('[role=dialog] img[alt="' + caption + '"]');
  await preview.waitFor();
  assert.ok(await preview.evaluate(e => e.naturalWidth > 0 && e.naturalWidth <= 760));
  if (!process.env.DS_TEST_NARROW && await electron.evaluate(({globalShortcut}, key) => globalShortcut.isRegistered(key), stopKey)) {
    await by('desktop-stop').locator('kbd').waitFor();
  }
  if (['pointer','keyboard','gestures','activate'].includes(scenario)) await page.getByRole('switch',{name:'允许使用系统键鼠'}).click();
  assert.ok(await page.getByRole('dialog',{ name:'电脑操作' }).evaluate(e => e.scrollWidth <= e.clientWidth));
  console.log('Preview', await capture('preview'));
  await button('完成').click();
  if (scenario === 'multi') {
    second = spawn(command,[],{ stdio:['ignore','pipe','pipe'] });
    await ready(second);
  }
  async function focusApproval() {
    // Playwright's synthetic click alone need not move the actual desktop foreground.
    await electron.evaluate(({app,BrowserWindow}) => {
      app.focus({steal:true});
      BrowserWindow.getAllWindows().find(w => w.isVisible())?.focus();
    });
    await page.waitForFunction(() => document.hasFocus());
  }
  if (scenario === 'activate') await focusApproval();
  const value = scenario === 'cross' ? 'Example Domain' : scenario === 'keyboard' ? keyboardValue : sample;
  await by('input-bar-v2-textarea').fill(scenario === 'cross'
    ? 'Inspect the focused chat, open ' + siteOrigin + '/ in the built-in browser, then enter its title in the selected fixture. Press Apply sample and verify.'
    : scenario === 'activate' ? 'Activate just the selected sample window and verify it came to the foreground.'
    : scenario === 'gestures' ? 'In the test pad only, scroll down, drag right, double click and right click. Verify each step.'
    : 'Test only the selected fixture. Enter ' + value + ', press Apply sample and verify.');
  await by('btn-send').click();
  const bar = by('input-bar-v2-root');
  if (scenario === 'inflight') {
    const response = await Promise.race([pending.promise, delay(20000, null, {ref:false})]);
    assert.ok(response, 'missing request with screenshot');
    const disconnected = once(response, 'close');
    await by('desktop-stop').click();
    assert.ok(await Promise.race([disconnected, delay(8000, null, {ref:false})]), 'still connected after revoke');
    assert.equal(response.writableEnded, false);
    assert.equal(trace.filter(t => t.bytes > 0).length, 1);
    console.log('HTTP disconnected without any tool instructions');
  } else if (scenario === 'activate') {
    await bar.getByText(/将共享窗口 DeepStudent Desktop Test .*切换到前台/).first().waitFor();
    await button('本次允许').click();
    await expectReply(verified);
    assert.equal(trace.filter(e => e.bytes > 0).length,2);
    assert.deepEqual(output,[]);
  } else if (scenario === 'gestures') {
    for (const action of [/在窗口 DeepStudent Desktop Test .*滚动/, /在窗口 DeepStudent Desktop Test .*拖动/,
      /双击窗口 DeepStudent Desktop Test/, /右键单击窗口 DeepStudent Desktop Test/]) {
      await bar.getByText(action).first().waitFor();
      await button('本次允许').click();
    }
    await expectReply(verified);
    assert.equal(trace.filter(e => e.bytes > 0).length,5);
    assert.deepEqual(output.flatMap(chunk => chunk.split('\n')),['Scrolled down','Dragged right','Double clicked','Right clicked']);
  } else if (scenario === 'decline') {
    await expectReply('Choose an additional test window');
    await button('拒绝').click();
    await expectReply('Window request declined');
  } else if (scenario === 'readonly') await expectReply('Read-only access enforced');
  else {
    if (scenario === 'multi') {
      await expectReply('Choose an additional test window');
      await by('desktop-choose').click();
      const name = title+' '+second.pid;
      await page.getByText(name,{exact:true}).waitFor();
      const list = await invoke('desktop_control',{ sessionId:'fixture',request:{op:'windows'} });
      const targets = list.windows.filter(w => w.title === name);
      assert.ok(targets.length === 1 && targets[0].id.startsWith(second.pid + '-'));
      await page.getByText(name,{exact:true}).click();
      await page.getByRole('switch',{name:'允许编辑此窗口'}).click();
      await by('desktop-share').click();
      await by('desktop-manage').click();
      const current = page.getByRole('dialog',{name:'电脑操作'});
      await current.getByText('已共享 2 个窗口',{exact:true}).waitFor();
      await current.getByText(caption,{exact:true}).click();
      await current.locator('img[alt="' + caption + '"]').waitFor();
      await current.getByText(name,{exact:true}).click();
      await current.locator('img[alt="' + name + '"]').waitFor();
      await button('完成').click();
    }
    if (scenario === 'cross') {
      await button('本次允许').waitFor({timeout:20000});
      const openRequest = await bar.innerText();
      assert.match(openRequest, /打开浏览器/);
      assert.ok(openRequest.includes(siteOrigin + '/'));
      await button('本次允许').click();
      await bar.getByText(/将在内置浏览器中打开/).waitFor({state:'detached'});
    }
    await button('本次允许').waitFor({ timeout:30000 });
    if (scenario === 'keyboard') {
      await bar.getByText(/向窗口 DeepStudent Desktop Test .*发送按键 right/).first().waitFor();
      await button('本次允许').click();
      await bar.getByText(/向窗口 DeepStudent Desktop Test .*写入.*1214 中文/).first().waitFor();
    } else {
      await bar.getByText(new RegExp(value)).first().waitFor({timeout:5000});
      await bar.getByText(/将窗口 DeepStudent Desktop Test/).first().waitFor();
    }
    if (scenario === 'cross') {
      const workbench = page.getByTestId('workbench-ops-header');
      assert.equal(await workbench.count(),2);
      assert.match(await workbench.first().innerText(), /1 个工作台窗口/);
      assert.match(await workbench.last().innerText(), /新对话/);
    }
    console.log('Approval', await capture('approval'));
    if (scenario === 'reject') {
      await button('本次拒绝').click();
      await button('直接拒绝').click();
      await expectReply('Write rejected');
    } else if (scenario === 'stop' || scenario === 'hotkey') {
      if (scenario === 'hotkey') {
        assert.equal(await electron.evaluate(({globalShortcut}, key) => globalShortcut.isRegistered(key), stopKey), true);
        execFileSync(command, ['--stop-sharing',String(fixture.pid)]);
      } else await by('desktop-stop').click();
      await button('本次允许').waitFor({state:'detached'});
      await expectReply('No active desktop grant');
    } else {
      await button('本次允许').click();
      const expected = scenario === 'pointer' ? '单击窗口' : '按下窗口';
      await bar.getByText(new RegExp(expected)).first().waitFor();
      if (scenario === 'pointer') await focusApproval();
      else {
        await bar.getByText(/按下窗口 .*Apply sample/).first().waitFor();
        await capture('press');
      }
      await button('本次允许').click();
      await expectReply(verified);
      assert.equal(trace.filter(entry => entry.readback).length,1);
      assert.ok(trace.filter(entry => entry.bytes > 0).length >= 3);
      assert.deepEqual(output, [value + ' => 1']);
    }
  }
  if (scenario === 'cross') assert.deepEqual(trace.map(i=>i.surface).filter(Boolean),['workbench','browser']);
  if (['stop','hotkey','inflight','decline','reject','readonly'].includes(scenario)) assert.deepEqual(output, []);
  await by('desktop-sharing').waitFor({state:'detached'});
  assert.equal(await electron.evaluate(({globalShortcut}, key) => globalShortcut.isRegistered(key), stopKey), false);
  if (scenario === 'followup') {
    await by('input-bar-v2-textarea').fill('Confirm sharing stopped. Do not use the desktop.');
    await by('btn-send').click();
    await expectReply('No active desktop grant');
    assert.deepEqual(output, [value + ' => 1']);
  }
  assert.ok(trace.length && trace.every(entry => entry.model === model));
  console.log('PASS', scenario, model, protocol, 'target events', output);
}

try { await test(); }
catch (error) {
  console.error(error.stack, runtime.slice(-6));
  if (page && !page.isClosed()) {
    if (!await page.getByRole('dialog',{ name:'电脑操作' }).isVisible().catch(() => true)) {
      await capture('failed').catch(() => undefined);
    }
    if (fixture) {
      const visible = await page.evaluate(async ({pid, title}) => {
        const list = await window.__TAURI_INTERNALS__.invoke('desktop_control',{sessionId:'fixture',request:{op:'windows'}});
        return { listed:list.windows.some(w => w.id.startsWith(pid+'-') && w.title === title),
          dialog:!!document.querySelector('[role="dialog"]'), rendered:document.body.innerText.includes(title) };
      }, {pid:fixture.pid, title:title+' '+fixture.pid}).catch(()=>null);
      console.error('Sample window status', visible, fixture.exitCode, fixture.signalCode);
    }
    const text = await page.getByTestId('chat-conversation-pane').first().innerText({timeout:2000}).catch(()=>'');
    console.error(text.slice(-430));
  }
  process.exitCode = 1;
} finally {
  for (const child of [fixture,second]) {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'exit');
      child.kill('SIGTERM');
      await closed;
    }
  }
  if (electron) {
    const child = electron.process();
    // app.exit closes the inspector connection before evaluate resolves.
    await Promise.race([electron.evaluate(({app}) => app.exit(0)).catch(() => child.exitCode),delay(2400)]);
    if (child.exitCode === null && child.signalCode === null) {
      await Promise.race([once(child,'exit'), delay(1500)]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }
  server.closeAllConnections();
  server.close();
}
