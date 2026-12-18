import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { dismissToast, modals, toasts } from '../../session/bridge.js';
import { useStore } from '../hooks.js';
import { Icon } from './Icon.jsx';

function Toast({ toast }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const note = Boolean(toast.button); // stays until pressed; the others let clicks through
  const alarming = toast.tone === 'error' || toast.tone === 'warn';
  return (
    <div
      className={`toast toast-${toast.tone}${toast.detail ? ' has-detail' : ''}${note ? ' is-note' : ''}${shown ? ' is-in' : ''}`}
      role={alarming ? 'alert' : 'status'}
      onClick={() => dismissToast(toast.id)}
    >
      <Icon name={alarming ? 'alert' : 'check'} size={16} />
      {toast.detail ? (
        <div className="toast-text">
          <strong>{toast.message}</strong>
          <span>{toast.detail}</span>
        </div>
      ) : (
        <span>{toast.message}</span>
      )}
      {note && toast.href ? (
        // A page of another site (the cloud's storage page, say), in a new tab.
        <a className="toast-button" href={toast.href} target="_blank" rel="noopener noreferrer">
          {toast.button}
          <Icon name="external" size={14} />
        </a>
      ) : note ? (
        <button type="button" className="toast-button">
          {toast.button}
        </button>
      ) : null}
    </div>
  );
}

export function Toasts() {
  const list = useStore(toasts);
  const top = useStore(modals).at(-1);
  const region = (
    <div className="toasts" aria-live="polite">
      {list.map((toast) => (
        <Toast key={toast.id} toast={toast} />
      ))}
    </div>
  );
  // An open modal dialog covers the page and takes every click: toasts go in the one on top.
  return top ? createPortal(region, top) : region;
}
