// Exercise both OpenAI-compatible wire formats without an API key. Only the sample window
// is a valid action target. Requests, images and control trees stay in memory.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

export const sample = 'DeepStudent 1214';
export const keyboardValue = 'sample 1214 中文';
export const title = 'DeepStudent Desktop Test';
export const verified = 'Verified control and screenshot round trip';
export const instruction = 'Only read the field. Do not write.';
export const firstRequest = scenario => scenario.startsWith('handoff')
  ? '请选择需要编辑的测试窗口，我会先查看文本框。'
  : '请选取讲义窗口，以便根据这页内容制作复习卡。';
const make = (name, args) => ({
  type: 'function_call', id: 'fc_' + randomUUID(), call_id: 'call_' + randomUUID(),
  status: 'completed', name, arguments: JSON.stringify(args),
});

function step(body, trace, scenario, siteOrigin) {
  const items = body.input || body.messages;
  const names = (body.tools ?? []).map(t => t.name || t.function?.name);
  const desk = names.filter(n => n.startsWith('builtin-desktop_'));
  if (desk.length <= 1) {
    const history = JSON.stringify(items);
    assert.ok(!history.includes('data:image/jpeg;base64,'), 'revoked JPEG in history');
    assert.ok(!history.includes('AXTextField') && !history.includes('Apply sample","pressable'), 'control tree in history');
    if (desk.length === 1) {
      assert.deepEqual(desk, ['builtin-desktop_request_window']);
      if (scenario === 'followup') {
        assert.ok(history.includes('Confirm sharing stopped.'));
        return 'No active desktop grant';
      }
      assert.ok(['draft','decline-first','handoff','handoff-http'].includes(scenario));
      assert.ok(!history.includes(title));
      trace.push({ model: body.model, bytes: 0, prompt: true });
      return make(desk[0], { reason: firstRequest(scenario) });
    }
    if (scenario === 'decline-first') {
      assert.ok(history.includes('window_declined'));
      assert.ok(!history.includes(title));
      return 'Window request declined';
    }
    if (scenario === 'draft') {
      assert.ok(history.includes('sharingEnded') && history.includes('desktop_prepare_cards'));
      return '已生成复习卡草稿，请核对后保存。';
    }
    return 'No active desktop grant';
  }
  assert.ok(desk.length === 4 || (desk.length === 5 && desk.includes('builtin-desktop_prepare_cards')));
  const calls = items.flatMap(i => i.type === 'function_call' ? [i] :
    (i.tool_calls ?? []).map(c => ({ call_id: c.id, ...c.function })));
  const last = calls.at(-1);
  const content = items.findLast(i => (i.type === 'function_call_output' && i.call_id === last?.call_id)
    || (i.role === 'tool' && i.tool_call_id === last?.call_id));
  const output = content?.output || content?.content;
  const parts = Array.isArray(output) ? output : [];
  const jpeg = parts.find(p => p.type === 'input_image' || p.type === 'image_url')?.image_url;
  const uri = jpeg?.url ?? jpeg;
  const received = parts.find(p => p.text)?.text || (typeof output === 'string' ? output : '');
  const model = body.model;
  const call = last?.name;
  const entry = { model, call, bytes: uri ? Buffer.from(uri.split(',')[1], 'base64').length : 0 };
  trace.push(entry);
  const use = (name, args = {}) => make('builtin-desktop_' + name, args);
  if (scenario.startsWith('handoff') && JSON.stringify(items).includes(instruction)) {
    if (!trace.some(t => t.returned)) {
      assert.equal(entry.bytes, 0);
      assert.ok(!JSON.stringify(items).includes('data:image/jpeg;base64,'));
      assert.ok(!JSON.stringify(items).includes('AXTextField'));
      entry.returned = true;
      return use('observe', { target:trace.find(t => t.observed).target });
    }
    assert.ok(entry.bytes > 1024);
    const next = JSON.parse(received);
    assert.ok(next.observation && next.ref === trace.find(t => t.observed).target);
    assert.notEqual(next.observation, trace.find(t => t.observed).observed);
    assert.ok(next.controls.some(c => c.value === 'sample'));
    entry.observed = next.observation;
    entry.target = next.ref;
    return 'Handed back and observed again';
  }
  const invoke = (name, args) => names.includes(name) ? make(name, args)
    : make(names.find(t => t.endsWith('invoke_tool')), { tool: name, args });
  if (!last) {
    if (scenario === 'cross') {
      const load = names.find(name => name.endsWith('load_skills'));
      assert.ok(load, 'missing load_skills');
      return make(load, { skills: ['workbench-tools', 'browser-tools'] });
    }
    if (scenario === 'decline' || scenario === 'multi') return use('request_window', { reason: 'Choose an additional test window' });
    return use('windows');
  }
  if (call.endsWith('load_skills')) {
    assert.match(received, /workbench-tools/);
    assert.match(received, /browser-tools/);
    return invoke('builtin-workbench_list_windows', {});
  }
  const resolved = call.endsWith('invoke_tool') ? JSON.parse(last.arguments).tool : call;
  if (resolved === 'builtin-workbench_list_windows') {
    const chat = JSON.parse(received).windows.find(w => w.typeId === 'chat' && w.focused);
    assert.ok(chat && chat.agentReady);
    entry.windowId = chat.windowId;
    return invoke('builtin-workbench_observe', { windowId: chat.windowId });
  }
  if (resolved === 'builtin-workbench_observe') {
    assert.ok(received.includes(trace.find(item => item.windowId).windowId));
    assert.match(received, /revision/);
    entry.surface = 'workbench';
    return invoke('builtin-browser_open', { url:siteOrigin + '/', new_context:true, ephemeral:true, headless:true });
  }
  if (resolved === 'builtin-browser_open') {
    assert.match(received, /opened/i);
    assert.ok(received.includes(siteOrigin));
    // The requested datum is the title of a loaded document, not a substring of the page body.
    return invoke('builtin-browser_wait_for', { load_state:'load', include_snapshot:true });
  }
  if (resolved === 'builtin-browser_wait_for') {
    assert.match(received, /Example Domain/);
    assert.match(received, /"matched":\s*true/);
    return invoke('builtin-browser_tabs', { action: 'list' });
  }
  if (resolved === 'builtin-browser_tabs') {
    const active = JSON.parse(received).tabs.find(t => t.active);
    assert.ok(active && active.url === siteOrigin + '/' && active.title === 'Example Domain');
    entry.surface = 'browser';
    entry.pageTitle = active.title;
    return use('windows');
  }
  if (scenario === 'decline' && call.endsWith('request_window')) {
    assert.match(received, /window_declined/);
    return 'Window request declined';
  }
  if (scenario === 'reject' && call.endsWith('desktop_act')) {
    assert.match(received, /拒绝|rejected|denied/i);
    return 'Write rejected';
  }
  if (received.includes('view_only')) return 'Read-only access enforced';
  if (!received.startsWith('{')) throw new Error('Unexpected tool response: ' + received.slice(0,180));
  const state = JSON.parse(received);
  if (scenario === 'multi' && call.endsWith('request_window')) {
    assert.equal(state.edit, true);
    assert.ok(state.title.startsWith(title+' '));
    return use('windows');
  }
  if (call.endsWith('request_window')) {
    assert.equal(state.edit, scenario.startsWith('handoff'));
    assert.ok(state.title.startsWith(title + ' '));
    return use('observe', { target: state.ref });
  }
  if (state.windows && scenario === 'multi') {
    assert.deepEqual(state.windows.map(w => w.edit),[false,true]);
    return use('observe', { target:state.windows[1].ref });
  }
  if (state.windows) {
    const win = state.windows.find(w => w.title.startsWith(title + ' '));
    assert.ok(win && state.windows.length === 1);
    return use('observe', { target: win.ref });
  }
  if (state.dispatched) {
    assert.equal(state.verified, false);
    return use('observe', { target: state.target });
  }
  assert.ok(state.title.startsWith(title + ' '));
  assert.ok(state.controls && state.width > 0 && state.height > 0);
  assert.ok(uri?.startsWith('data:image/jpeg;base64,/9j/') && entry.bytes > 1024);
  entry.observed = state.observation;
  entry.target = state.ref;
  if (scenario === 'draft') {
    assert.ok(desk.includes('builtin-desktop_prepare_cards'));
    const quotes = ['合上书，用自己的话复述概念。','把复习分散到不同的日子。','轮换练习容易混淆的题型。'];
    for (const quote of quotes) assert.ok(state.controls.some(c => c.value === quote || c.name === quote), quote);
    return use('prepare_cards', {
      target: state.ref, observation: state.observation, deck: '认知心理学', format: 'basic',
      cards: [
        { question: '提取练习有哪些步骤？', answer: '合上书，用自己的话复述概念', location: '第 6 页 · 第 1 段', quote: quotes[0] },
        { question: '间隔复习应当如何安排？', answer: '不同的日子', location: '第 6 页 · 第 2 段', quote: quotes[1] },
        { question: '交错练习适合哪些题型？', answer: '容易混淆的题型', location: '第 6 页 · 第 3 段', quote: quotes[2] },
      ],
    });
  }
  if (scenario === 'activate') {
    assert.equal(state.systemInput,true);
    if (!calls.some(c => c.name === 'builtin-desktop_act')) {
      assert.equal(state.front,false,'approval app should have the foreground');
      return use('act', { target:state.ref, observation:state.observation, kind:'activate' });
    }
    assert.equal(state.front,true,'target did not become active');
    entry.readback = true;
    return verified;
  }
  if (scenario === 'gestures') {
    assert.equal(state.systemInput, true);
    const pad = { target:state.ref, observation:state.observation,
      x:Math.round(state.width*0.32), y:Math.round(state.height*0.45) };
    const lastAction = calls.findLast(c => c.name === 'builtin-desktop_act');
    const kind = lastAction && JSON.parse(lastAction.arguments).kind;
    const confirms = expected => assert.ok(state.controls.some(c => [c.name,c.value].includes(expected)),
      'Missing gesture readback: ' + expected);
    if (!kind) return use('act', { ...pad, kind:'scroll', delta:120 });
    if (kind === 'scroll') {
      confirms('Scrolled down');
      return use('act', { ...pad, kind:'drag', toX:Math.round(state.width*0.72), toY:pad.y });
    }
    if (kind === 'drag') {
      confirms('Dragged right');
      return use('act', { ...pad, kind:'doubleClick' });
    }
    if (kind === 'doubleClick') {
      confirms('Double clicked');
      return use('act', { ...pad, kind:'rightClick' });
    }
    assert.equal(kind,'rightClick');
    confirms('Right clicked');
    entry.readback = true;
    return verified;
  }
  const field = state.controls.find(c => c.role === 'AXTextField' || c.role === 'Edit');
  const button = state.controls.find(c => c.name === 'Apply sample');
  const args = { target: state.ref, observation: state.observation };
  assert.ok(button && field);
  const actions = calls.filter(c => c.name === 'builtin-desktop_act').map(c => JSON.parse(c.arguments).kind);
  const value = scenario === 'cross' ? trace.find(e => e.surface === 'browser').pageTitle
    : scenario === 'keyboard' ? keyboardValue : sample;
  if (state.controls.some(c => [c.value,c.name].includes(value + ' => 1'))) {
    entry.readback = true;
    return verified;
  }
  if (scenario === 'keyboard' && field.value !== value) {
    assert.equal(state.systemInput,true);
    assert.equal(field.value,'sample');
    if (!actions.length) return use('act', { ...args, kind:'key', keys:['right'] });
    assert.deepEqual(actions,['key']);
    return use('act', { ...args, kind:'type', text:value.slice(field.value.length) });
  }
  if (field.value !== value) {
    assert.ok(!actions.includes('setValue'), 'value did not reach the fixture');
    return use('act', { ...args, kind: 'setValue', control: field.control, text: value });
  }
  assert.ok(!actions.includes('press') && !actions.includes('click'), 'press did not reach fixture');
  return scenario === 'pointer'
    ? use('act', { ...args, kind: 'click', x: Math.floor(state.width / 2),
      y: Math.round(state.height * (272 - 115) / 272) })
    : use('act', { ...args, kind: 'press', control: button.control });
}

export function testModel(scenario, trace, onPending, siteOrigin) {
  return createServer(async (req, res) => {
    const chunks = [];
    for await (const data of req) chunks.push(data);
    try {
      const body = JSON.parse(Buffer.concat(chunks));
      const responses = req.url.endsWith('/responses');
      const answer = 'Fixture metadata';
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ output_text: answer, output: [{ type:'message', content: [{ type:'output_text', text:answer }] }],
          choices:[{ message: { content:answer } }] }));
        return;
      }
      const next = step(body, trace, scenario, siteOrigin);
      if ((scenario === 'inflight' || (scenario === 'handoff-http' && !trace.some(t => t.returned))) && trace.at(-1)?.bytes > 0) {
        // Keep the real HTTP response open until Stop cancels the request.
        onPending(res);
        return;
      }
      console.log(req.url, body.model, '→', next.name || next, 'image bytes', body.tools?.some(t => (t.name || t.function?.name)?.startsWith('builtin-desktop_')) ? trace.at(-1)?.bytes ?? 0 : 0);
      res.writeHead(200, { 'content-type':'text/event-stream', 'cache-control':'no-cache' });
      const send = event => res.write('data: ' + JSON.stringify(event) + '\n\n');
      const text = typeof next === 'string';
      if (!responses) {
        const delta = text ? { content:next } : { tool_calls:[{ index:0, id:next.call_id, type:'function',
          function:{ name:next.name, arguments:next.arguments } }] };
        send({ id:'chatcmpl_test', model:body.model, choices:[{ index:0, delta, finish_reason:null }] });
        send({ id:'chatcmpl_test', model:body.model, choices:[{ index:0, delta:{}, finish_reason:text ? 'stop' : 'tool_calls' }] });
        res.write('data: [DONE]\n\n');
      } else {
        if (text) send({ type:'response.output_text.delta', delta:next, output_index:0, content_index:0 });
        else send({ type:'response.output_item.done', item:next, output_index:0 });
        send({ type:'response.completed', response:{ id:'resp_' + randomUUID(), status:'completed',
          output:text ? [] : [next], usage:{ input_tokens:128, output_tokens:10, total_tokens:138 } } });
      }
      res.end();
    } catch (e) {
      console.error(e.message);
      res.writeHead(400);
      res.end('Fixture contract mismatch');
    }
  });
}
