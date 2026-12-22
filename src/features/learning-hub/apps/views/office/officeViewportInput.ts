import { useCallback, useLayoutEffect, useRef, type KeyboardEvent, type RefObject, type TextareaHTMLAttributes } from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { stepZoom } from '../previewUtils';
import type { OfficeClient, OfficeInfo, OfficeInput, OfficeRect } from './officeClient';

// LibreOffice VCL key codes are independent of DOM keyCode values.
const keyCodes: Record<string, number> = {
  ArrowDown: 1024, ArrowUp: 1025, ArrowLeft: 1026, ArrowRight: 1027,
  Home: 1028, End: 1029, PageUp: 1030, PageDown: 1031,
  Enter: 1280, Escape: 1281, Tab: 1282, Backspace: 1283, Delete: 1286,
};

export function officeModifiers(e: { shiftKey: boolean }) {
  return e.shiftKey ? 0x1000 : 0;
}

function keyStroke(key: number, character = 0): OfficeInput[] {
  return [{ op: 'key', type: 0, character, key }, { op: 'key', type: 1, character, key }];
}

type InputOptions = {
  client: OfficeClient;
  viewport: RefObject<HTMLDivElement | null>;
  input: RefObject<HTMLTextAreaElement | null>;
  cell?: OfficeRect;
  info: OfficeInfo;
  part: number;
  zoom: number;
  editing: boolean;
  onError: (error: unknown) => void;
  onZoomChange: (zoom: number) => void;
  onPartChange: (part: number) => void;
};

export function useOfficeInput({
  client, viewport, input, cell, info, part, zoom, editing, onError, onZoomChange, onPartChange,
}: InputOptions): TextareaHTMLAttributes<HTMLTextAreaElement> {
  const composing = useRef(false);
  const committed = useRef('');
  const typing = useRef(false);
  const sheet = info.documentType === 'spreadsheet';
  useLayoutEffect(() => { typing.current = false; }, [cell, client, editing]);
  const errorHandler = useRef(onError);
  errorHandler.current = onError;
  const send = useCallback((events: OfficeInput[]) => {
    void client.input(events).catch(error => errorHandler.current(error));
  }, [client]);

  // Calc's Backspace opens a dialog when a cell is selected. Its Delete key clears
  // the cell directly. Inside a cell editor Backspace must still edit the text.
  const erase = useCallback((backwards: boolean) => {
    const clearCell = sheet && cell && !typing.current;
    send(keyStroke(backwards && !clearCell ? keyCodes.Backspace : keyCodes.Delete));
  }, [sheet, cell, send]);
  const cancelComposition = useCallback(() => {
    if (!composing.current) return;
    composing.current = false;
    send([{ op: 'composition', type: 0, text: '' }, { op: 'composition', type: 2, text: '' }]);
  }, [send]);
  useLayoutEffect(() => {
    committed.current = '';
    return cancelComposition;
  }, [cancelComposition, editing]);
  useLayoutEffect(() => {
    const field = input.current;
    if (!field || !editing) return;
    // Virtual keyboards can send a deletion intent without a keydown. The hidden
    // textarea is empty, so waiting for an input event would miss the deletion.
    return registerEventEntries([{
      target: field, type: 'beforeinput', listener: event => {
        const { inputType, isComposing } = event as InputEvent;
        if (!event.cancelable || isComposing || composing.current) return;
        if (inputType !== 'deleteContentBackward' && inputType !== 'deleteContentForward') return;
        event.preventDefault();
        erase(inputType === 'deleteContentBackward');
      },
    }]);
  }, [input, editing, erase]);

  const copySelection = async (cut: boolean) => {
    // Mouse-up can still be queued behind a tile when the keyboard shortcut arrives.
    const passage = await client.selectionAfterInput();
    if (!passage.selection || !await copyTextToClipboard(passage.selection) || !cut) return;
    const current = await client.selectionAfterInput();
    if (input.current && input.current === document.activeElement && !input.current.readOnly &&
        current.version === passage.version && current.selection === passage.selection) {
      send(keyStroke(keyCodes.Delete));
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    committed.current = '';
    const key = event.key.toLowerCase();
    const mod = event.metaKey || event.ctrlKey;
    const consume = () => {
      event.stopPropagation();
      event.preventDefault();
    };
    if (mod && !event.altKey) {
      if (key === 's') return; // The file owner handles Save.
      if (key === 'c' || key === 'x') {
        consume();
        if (key === 'c' || editing) void copySelection(key === 'x').catch(onError);
        return;
      }
      if (key === '=' || key === '+' || key === '-' || key === '0') {
        consume();
        onZoomChange(key === '0' ? 1 : stepZoom(zoom, key === '-' ? -1 : 1));
        return;
      }
      const commands: Record<string, Parameters<OfficeClient['command']>[0]> = {
        a: 'SelectAll', b: 'Bold', i: 'Italic', u: 'Underline',
        z: event.shiftKey ? 'Redo' : 'Undo', y: 'Redo',
      };
      const command = commands[key];
      if (command && (!event.shiftKey || key === 'z')) {
        consume();
        if (editing || command === 'SelectAll') void client.command(command).catch(onError);
        return;
      }
    }
    const code = keyCodes[event.key];
    if (!code) return; // Let the textarea resolve dead keys, IMEs and keyboard layouts via input.
    const slides = info.documentType === 'presentation';
    const paging = key === 'pageup' || key === 'pagedown';
    if (!event.altKey && !event.shiftKey && ((slides && !mod && (paging || (!editing && key.startsWith('arrow')))) ||
        (sheet && paging && mod))) {
      consume();
      const previous = key === 'pageup' || key === 'arrowup' || key === 'arrowleft';
      onPartChange(Math.min(info.parts.length - 1, Math.max(0, part + (previous ? -1 : 1))));
      return;
    }
    if (key === 'delete' || key === 'backspace') {
      consume();
      if (editing && !mod && !event.altKey && !(event.shiftKey && key === 'delete')) erase(key === 'backspace');
      return;
    }
    if (mod || event.altKey) return;
    if (!editing) {
      if (key === 'tab') return;
      if (code >= 1024 && code <= 1031 && !event.shiftKey && viewport.current) {
        consume();
        const node = viewport.current;
        const distance = paging ? node.clientHeight * 0.9 : 40;
        if (key === 'home' || key === 'end') node.scrollTop = key === 'home' ? 0 : node.scrollHeight;
        else if (key === 'arrowleft' || key === 'arrowright') node.scrollLeft += key === 'arrowleft' ? -distance : distance;
        else node.scrollTop += key === 'arrowup' || key === 'pageup' ? -distance : distance;
        return;
      }
      if (code < 1024 || (code > 1031 && code !== 1281)) return;
    }
    consume();
    send(keyStroke(code | officeModifiers(event)));
  };

  return {
    readOnly: !editing,
    spellCheck: false,
    autoCapitalize: 'off',
    autoComplete: 'off',
    autoCorrect: 'off',
    onKeyDown,
    onCompositionStart() {
      if (editing) {
        composing.current = true;
        typing.current = true;
      }
    },
    onCompositionUpdate(event) {
      if (editing && composing.current) send([{ op: 'composition', type: 0, text: event.data }]);
    },
    onCompositionEnd(event) {
      if (!composing.current) return;
      composing.current = false;
      if (!editing) return;
      committed.current = event.data ?? event.currentTarget.value;
      send([{ op: 'composition', type: 0, text: committed.current }, { op: 'composition', type: 2, text: '' }]);
      event.currentTarget.value = '';
    },
    onBlur(event) {
      cancelComposition();
      event.currentTarget.value = '';
      committed.current = '';
    },
    onInput(event) {
      const native = event.nativeEvent as InputEvent;
      if (!editing || composing.current || native.isComposing) return;
      const text = event.currentTarget.value;
      event.currentTarget.value = '';
      // Some WebKit versions deliver a final input after compositionend.
      const duplicateCommit = committed.current && text === committed.current;
      committed.current = '';
      if (!text || duplicateCommit) return;
      typing.current = true;
      if (text === '\n') send(keyStroke(keyCodes.Enter));
      else if (text.length <= 2 && [...text].length === 1) send(keyStroke(0, text.codePointAt(0)));
      else send([{ op: 'paste', text }]);
    },
    onPaste(event) {
      event.preventDefault();
      event.stopPropagation();
      const text = event.clipboardData.getData('text/plain');
      if (editing && text) send([{ op: 'paste', text }]);
    },
    onCopy(event) {
      event.preventDefault();
      event.stopPropagation();
      void copySelection(false).catch(onError);
    },
    onCut(event) {
      event.preventDefault();
      event.stopPropagation();
      if (editing) void copySelection(true).catch(onError);
    },
  };
}
