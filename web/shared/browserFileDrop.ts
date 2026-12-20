/** Web stages files asynchronously, then emits the Tauri drop event synchronously.
 * Capture eligible receivers before staging. Metadata observers do not accept files.
 * The Web bootstrap loads before the application, so communicate via DOM events.
 */
export function captureBrowserDrop() {
  const original = new Set<() => boolean>();
  window.dispatchEvent(new CustomEvent('ds:web-drop-targets', { detail: original }));
  return (dispatch: () => void) => {
    let accepted = false;
    const acknowledge = (event: Event) => {
      const target = (event as CustomEvent<(() => boolean) | undefined>).detail;
      if (target && (!original.has(target) || !target())) {
        event.preventDefault();
        return;
      }
      accepted = true;
    };
    window.addEventListener('ds:web-drop-accept', acknowledge);
    try {
      dispatch();
      return accepted;
    } finally {
      window.removeEventListener('ds:web-drop-accept', acknowledge);
    }
  };
}
