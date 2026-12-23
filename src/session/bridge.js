/**
 * What the session asks of the screen, without knowing it's React: toasts, dialogs that answer
 * (await ask('confirm', …)), and cross-fades. The UI renders these stores.
 */
import { createStore, state } from './store.js';

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------
export const toasts = createStore([]);

// Modal dialogs open now, the last on top. A modal <dialog> covers the rest of the page and takes
// all its clicks, so toasts show inside the one on top (Toasts.jsx).
export const modals = createStore([]);
export const modalOpened = (dialog) => modals.set((list) => [...list.filter((d) => d !== dialog), dialog]);
export const modalClosed = (dialog) => modals.set((list) => (list.includes(dialog) ? list.filter((d) => d !== dialog) : list));

/**
 * A part of Secure Box loaded only when first needed. If Secure Box was updated since this page
 * opened, that part's old file is gone from the site: say so plainly, rather than "failed to fetch".
 */
export function loadPart(importer) {
  return importer().catch((err) => {
    console.error(err);
    throw new Error('Secure Box was updated while this page was open. Reload the page, then try again.');
  });
}
let toastId = 0;

/**
 * Shows a short message. `detail` adds a second line; `button` makes it a note that stays until
 * you press it (or click it anywhere); with `href` too, the button opens that page (of another
 * site) in a new tab. `tone`: 'info', 'error', or 'warn' (something that will fail soon).
 * `unasked`: nothing you did led to it, so it isn't put over a dialog that's open.
 */
export function toast(message, tone = 'info', { detail = '', button = '', href = '', unasked = false } = {}) {
  if (state.locking) return 0; // the page reloads in a moment
  const id = ++toastId;
  const over = unasked ? null : modals.get().at(-1) || null; // the dialog it was said in
  toasts.set((list) => [...list.slice(-2), { id, message: String(message), tone, detail, button, href, over }]);
  // Long enough to read: what went wrong and what to do takes longer than a confirmation.
  const alarming = tone === 'error' || tone === 'warn';
  if (!button) setTimeout(() => dismissToast(id), alarming ? (detail ? 9000 : 6000) : detail ? 4500 : 2600);
  return id;
}

/**
 * Whether `shown` waits behind the dialog on `top`, to be there again when it closes: a note stays
 * until pressed, so one from before the dialog opened would keep covering its buttons.
 */
export const waitsBehind = (shown, top) => Boolean(top && shown.button && shown.over !== top);

export function dismissToast(id) {
  toasts.set((list) => list.filter((t) => t.id !== id));
}

// ---------------------------------------------------------------------------
// Dialogs that answer: the session awaits them, the DialogHost shows them.
// ---------------------------------------------------------------------------
export const dialogs = createStore([]);
let dialogId = 0;

/** Opens dialog `kind` with `props`; resolves with what it answers (null when dismissed). */
export function ask(kind, props = {}) {
  if (state.locking) return Promise.resolve(null); // the page reloads in a moment
  return new Promise((resolve) => {
    const id = ++dialogId;
    dialogs.set((list) => [...list, { id, kind, props, resolve }]);
  });
}

/** Called by the dialog when it closes. */
export function answer(id, value) {
  const entry = dialogs.get().find((d) => d.id === id);
  if (!entry) return;
  dialogs.set((list) => list.filter((d) => d.id !== id));
  entry.resolve(value);
}

/** Closes every dialog of `kind` (or all), as dismissed. */
export function dismissDialogs(kind = null) {
  answerAll(kind, null);
}

/** Answers every open dialog of `kind` (or all) with `value`. */
export function answerAll(kind, value) {
  for (const entry of dialogs.get()) if (!kind || entry.kind === kind) answer(entry.id, value);
}

export const confirmDialog = ({ title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false }) =>
  ask('confirm', { title, message, confirmLabel, cancelLabel, danger }).then((value) => value === true);

// ---------------------------------------------------------------------------
// Cross-fades: the UI decides how (View Transitions + a synchronous render).
// ---------------------------------------------------------------------------
let runTransition = (update) => update();

export function setTransitionRunner(runner) {
  runTransition = runner;
}

export const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Runs `update` as a cross-fade where the browser can, at once elsewhere. If the browser doesn't
 * get to the transition (a tab hidden mid-way, say), the change happens anyway, once: a switch
 * never waits on an animation.
 */
export async function crossFade(update) {
  if (!document.startViewTransition || reducedMotion() || document.hidden) return update();
  let ran = false;
  let result;
  const once = () => {
    if (ran) return result;
    ran = true;
    result = update();
    return result;
  };
  await Promise.race([Promise.resolve(runTransition(once)).catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1200))]);
  return once();
}
