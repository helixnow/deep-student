import { Schema } from '@milkdown/prose/model';
import { EditorState, NodeSelection, TextSelection } from '@milkdown/prose/state';
import { EditorView } from '@milkdown/prose/view';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createVoiceInputController } from '../controller';
import {
  createProseMirrorVoiceInputTarget,
  createTextareaVoiceInputTarget,
  findEditableHost,
  insertTranscriptIntoEditable,
  resolveProseMirrorView,
  voiceInputTargetRegistry,
} from '../targets';
import type { VoiceInputRuntimeConfig } from '../types';

vi.mock('../history', () => ({
  appendVoiceInputHistoryEntry: vi.fn().mockResolvedValue(undefined),
}));

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: {
      group: 'block',
      content: 'text*',
      toDOM: () => ['p', 0],
      parseDOM: [{ tag: 'p' }],
    },
    image_block: {
      group: 'block',
      atom: true,
      selectable: true,
      attrs: { src: { default: '' } },
      toDOM: (node) => ['figure', { 'data-src': node.attrs.src }],
      parseDOM: [{ tag: 'figure[data-src]' }],
    },
    text: {},
  },
});

const readyConfig: VoiceInputRuntimeConfig = {
  maxDurationMs: 60_000,
  insertMode: 'replace-selection',
  hotkey: 'alt+space',
  hotkeyMode: 'toggle-to-record',
  assignedModel: {
    status: 'ready',
    configId: 'cfg-1',
    providerId: 'mock-asr',
    model: 'asr-v1',
  },
};

function mountProseMirror(initialText: string, editable = true) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const state = EditorState.create({
    schema,
    doc: schema.node('doc', null, [
      schema.node('paragraph', null, initialText ? [schema.text(initialText)] : []),
    ]),
  });
  const view = new EditorView(host, {
    state,
    editable: () => editable,
  });
  const pmDom = host.querySelector<HTMLElement>('.ProseMirror')!;
  return {
    host,
    view,
    pmDom,
    cleanup() {
      view.destroy();
      host.remove();
    },
  };
}

describe('voice input ProseMirror and contenteditable target integration', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function startDictation(onTranscribe: () => void) {
    const show = vi.fn();
    const controller = createVoiceInputController({
      config: readyConfig,
      getActiveTarget: () => voiceInputTargetRegistry.getActiveTarget(),
      notifications: { show },
      getProvider: () => ({
        id: 'mock-asr',
        transcribeOnce: async () => {
          onTranscribe();
          return { text: '原话', providerId: 'mock-asr', model: 'asr-v1' };
        },
      }),
      createRecorderSession: async () => ({
        cancel: vi.fn(),
        stop: async () => ({ blob: new Blob(['pcm']), mimeType: 'audio/wav', durationMs: 900 }),
      }),
    });
    return { controller, show };
  }

  it.each(['note', 'edit', 'composition'])(
    'keeps the transcript for copying when the same ProseMirror DOM changes during dictation (%s)',
    async change => {
      const editor = mountProseMirror('草稿');
      cleanups.push(editor.cleanup);
      // jsdom has no Range geometry for ProseMirror's composition scroll.
      editor.view.setProps({ handleScrollToSelection: () => true });
      editor.host.dataset.noteId = 'n1';
      editor.pmDom.focus();
      const { controller, show } = startDictation(() => {
        if (change === 'note') editor.host.dataset.noteId = 'n2';
        if (change === 'edit') editor.view.dispatch(editor.view.state.tr.insertText('已改', 1));
        if (change === 'composition') {
          editor.pmDom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        }
      });
      await controller.startHoldRecording();
      await controller.stopHoldRecording();
      expect(editor.view.state.doc.textContent).toBe(change === 'edit' ? '已改草稿' : '草稿');
      expect(show).toHaveBeenCalledWith('info', 'target-changed', { transcript: '原话' });
    }
  );

  it.each(['edit', 'readOnly', 'composition', 'hidden', 'caret'])(
    'rechecks a registered chat draft captured before microphone access (%s)',
    async change => {
      const textarea = document.createElement('textarea');
      document.body.appendChild(textarea);
      textarea.value = '初稿';
      const setValue = vi.fn((value: string) => { textarea.value = value; });
      const target = createTextareaVoiceInputTarget({
        id: 'chat-v2-input:a', getTextarea: () => textarea, getValue: () => textarea.value, setValue,
      });
      voiceInputTargetRegistry.registerTarget(target);
      cleanups.push(() => {
        voiceInputTargetRegistry.unregisterTarget(target.id);
        textarea.remove();
      });
      textarea.focus();
      const { controller, show } = startDictation(() => {});
      const starting = controller.startHoldRecording();
      if (change === 'edit') textarea.value = '新稿';
      if (change === 'readOnly') textarea.readOnly = true;
      if (change === 'hidden') textarea.hidden = true;
      if (change === 'composition') {
        textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      }
      textarea.setSelectionRange(1, 2);
      await starting;
      await controller.stopHoldRecording();
      if (change === 'caret') {
        expect(setValue).toHaveBeenCalledWith('初原话');
        expect(show).not.toHaveBeenCalled();
      } else {
        expect(setValue).not.toHaveBeenCalled();
        expect(show).toHaveBeenCalledWith('info', 'target-changed', { transcript: '原话' });
      }
    }
  );

  it('inserts dictated text at the ProseMirror caret via DOM discovery even without explicit view registration', async () => {
    const editor = mountProseMirror('课前预习：');
    cleanups.push(editor.cleanup);

    // Move ProseMirror selection to end of "课前预习：" (pos 6)
    editor.view.dispatch(
      editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, 6, 6)),
    );
    editor.pmDom.focus();
    editor.pmDom.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));

    // Simulate clicking a toolbar voice button (moving document.activeElement to a button)
    const micButton = document.createElement('button');
    document.body.appendChild(micButton);
    cleanups.push(() => micButton.remove());
    micButton.focus();

    const controller = createVoiceInputController({
      config: readyConfig,
      getActiveTarget: () => voiceInputTargetRegistry.getActiveTarget(),
      getProvider: () => ({
        id: 'mock-asr',
        transcribeOnce: vi.fn().mockResolvedValue({
          text: '拉格朗日中值定理的几何意义',
          providerId: 'mock-asr',
          model: 'asr-v1',
        }),
      }),
    });

    await controller.applyTranscript({
      blob: new Blob(['pcm']),
      mimeType: 'audio/webm',
      durationMs: 900,
    });

    expect(editor.view.state.doc.textContent).toBe('课前预习：拉格朗日中值定理的几何意义');
  });

  it('uses direct EditorView transaction when __pmEditorView or getView is provided and replaces active selection', async () => {
    const editor = mountProseMirror('替换这段旧文字保留后缀');
    cleanups.push(editor.cleanup);

    // Select "这段旧文字" (pos 3..8)
    editor.view.dispatch(
      editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, 3, 8)),
    );
    (editor.pmDom as unknown as Record<string, unknown>).__pmEditorView = editor.view;
    expect(resolveProseMirrorView(editor.pmDom)).toBe(editor.view);

    const afterInsert = vi.fn();
    const target = createProseMirrorVoiceInputTarget({
      id: 'notes-pm-target',
      getElement: () => editor.pmDom,
      afterInsert,
    });

    expect(target.ownsNode?.(editor.pmDom)).toBe(true);
    const ok = await target.insertTranscript('语音闪念新内容', 'replace-selection');
    expect(ok).toBe(true);
    expect(afterInsert).toHaveBeenCalledTimes(1);
    expect(editor.view.state.doc.textContent).toBe('替换语音闪念新内容保留后缀');
  });

  it('refuses to mutate a read-only ProseMirror editor (contenteditable="false")', () => {
    const editor = mountProseMirror('只读归档笔记', false);
    cleanups.push(editor.cleanup);

    expect(findEditableHost(editor.pmDom)).toBeNull();
    expect(insertTranscriptIntoEditable(editor.pmDom, '不应写入')).toBe(false);
    expect(editor.view.state.doc.textContent).toBe('只读归档笔记');
  });

  it('supports generic contenteditable hosts via DOM Range fallback and emits input event', () => {
    const div = document.createElement('div');
    div.setAttribute('contenteditable', 'true');
    div.textContent = 'Hello world';
    document.body.appendChild(div);
    cleanups.push(() => div.remove());

    const textNode = div.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 6);
    range.setEnd(textNode, 11);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    const onInput = vi.fn();
    div.addEventListener('input', onInput);

    expect(insertTranscriptIntoEditable(div, 'DeepStudent')).toBe(true);
    expect(div.textContent).toBe('Hello DeepStudent');
    expect(onInput).toHaveBeenCalledTimes(1);
  });

  it('guards active IME composition and safely inserts sibling paragraph on block-level NodeSelection without RangeError ([P2-9])', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const state = EditorState.create({
      schema,
      doc: schema.node('doc', null, [
        schema.node('image_block', { src: 'notes_assets/diagram.png' }),
      ]),
    });
    const view = new EditorView(host, { state });
    cleanups.push(() => {
      view.destroy();
      host.remove();
    });

    // Select the top-level `image_block` node (`$from.parent` is `doc`, `inlineContent === false`)
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 0)));

    // 1. Refuse insertion while ProseMirror view is in active IME composition
    Object.defineProperty(view, 'composing', { value: true, configurable: true });
    expect(insertTranscriptIntoEditable(view, '组词期间禁止打断')).toBe(false);
    expect(view.state.doc.childCount).toBe(1);
    Reflect.deleteProperty(view, 'composing');

    // 2. Block-level NodeSelection inserts a new sibling paragraph below the image without throwing RangeError
    expect(insertTranscriptIntoEditable(view, '图片下方的语音批注')).toBe(true);
    expect(view.state.doc.childCount).toBe(2);
    expect(view.state.doc.child(0).type.name).toBe('image_block');
    expect(view.state.doc.child(1).type.name).toBe('paragraph');
    expect(view.state.doc.child(1).textContent).toBe('图片下方的语音批注');
  });
});
