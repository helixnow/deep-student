// Shared by the Web and mobile shells and the renderer. Keep this DOM-only:
// importing the Tauri wrapper here would re-enter the same clipboard plugin.
function saveFocusAndSelection(active: Element) {
  const focus = () => {
    if (active instanceof HTMLElement && active !== document.body) active.focus({ preventScroll: true });
  };
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    const { selectionStart, selectionEnd, selectionDirection, scrollLeft, scrollTop } = active;
    return () => {
      focus();
      if (document.activeElement !== active) return;
      if (selectionStart !== null && selectionEnd !== null && (
        active.selectionStart !== selectionStart || active.selectionEnd !== selectionEnd ||
        active.selectionDirection !== selectionDirection
      )) {
        active.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? undefined);
      }
      active.scrollLeft = scrollLeft;
      active.scrollTop = scrollTop;
    };
  }

  // A Range alone loses the direction of a backwards selection in a rich editor.
  const selection = document.getSelection();
  if (!selection?.anchorNode || !selection.focusNode) return focus;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  return () => {
    // Focusing an editor can collapse its own range. Do this before restoring it.
    if (active !== document.body && active.contains(anchorNode)) {
      focus();
      if (document.activeElement !== active) return;
    }
    try {
      if (anchorNode.isConnected && focusNode.isConnected) {
        selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
      }
    } finally {
      // Chromium can focus the editor as a side effect of restoring a range,
      // even when the user had already tabbed from the editor to a button.
      const current = document.activeElement;
      if (current !== active && (current === document.body || current?.contains(anchorNode))) {
        if (active === document.body && current instanceof HTMLElement) {
          current.blur();
        } else {
          focus();
        }
      }
    }
  };
}

function copyWithExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') {
    return false;
  }

  // Capture focus only now. The user may have moved on while permissions were pending.
  const active = document.activeElement;
  const restore = active && saveFocusAndSelection(active);
  const textArea = document.createElement('textarea');
  textArea.readOnly = true;
  textArea.tabIndex = -1;
  textArea.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
  textArea.value = text;
  try {
    document.body.appendChild(textArea);
    textArea.focus({ preventScroll: true });
    // A modal or a focus handler may have kept focus on a different selection.
    if (document.activeElement !== textArea) return false;
    textArea.select();
    if (
      document.activeElement !== textArea ||
      textArea.selectionStart !== 0 ||
      textArea.selectionEnd !== textArea.value.length
    ) {
      return false;
    }
    return document.execCommand('copy');
  } finally {
    textArea.value = '';
    textArea.remove();
    if (active?.isConnected && document.activeElement === document.body) {
      try {
        restore?.();
      } catch {
        // A copy listener can edit the DOM, invalidating the old caret offsets.
        console.warn('[clipboard] Restoring the selection failed');
      }
    }
  }
}

export async function writeBrowserClipboardText(text: string): Promise<boolean> {
  try {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (typeof clipboard?.writeText === 'function') {
      // Standard writes resolve void. Only an explicit false is a negative acknowledgement.
      const result: unknown = await clipboard.writeText(text);
      if (result !== false) return true;
    }
  } catch (error) {
    if (copyWithExecCommand(text)) return true;
    throw error;
  }
  return copyWithExecCommand(text);
}

export async function readBrowserClipboardText(): Promise<string | null> {
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (typeof clipboard?.readText !== 'function') return null;
  const text = await clipboard.readText();
  return typeof text === 'string' ? text : null;
}
