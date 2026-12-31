import { useLayoutEffect, useRef } from 'react';
import { modalClosed, modalOpened } from '../../session/bridge.js';

/**
 * A modal <dialog>: opens on mount, focuses the field marked data-autofocus (or the first
 * button), and Escape asks `onDismiss` instead of closing by itself. Closed, the focus goes
 * back to where it was: that takes a dialog that's still on the page, so it's closed just
 * before React removes it (a layout effect).
 */
export function Modal({ onDismiss, className = 'dialog dialog-sm', labelledBy, children, busy = false }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog.open) dialog.showModal();
    modalOpened(dialog); // toasts show in it meanwhile
    const first = dialog.querySelector('[data-autofocus]') || dialog.querySelector('.dialog-foot .btn-primary, .dialog-foot .btn-danger') || dialog.querySelector('button');
    first?.focus({ preventScroll: true });
    return () => {
      modalClosed(dialog);
      if (dialog.open) dialog.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={className}
      aria-labelledby={labelledBy}
      aria-busy={busy || undefined}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onDismiss();
      }}
    >
      {children}
    </dialog>
  );
}
