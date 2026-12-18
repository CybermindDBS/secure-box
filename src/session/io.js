/**
 * Small browser helpers the session uses: choosing files, saving a download, the clipboard
 * (sensitive values are cleared after 30 seconds, and when Secure Box locks), and dates in words.
 */
import { toast } from './bridge.js';
import { clipboardExplained, noteClipboardExplained, noteSecretOnClipboard, secretOnClipboard, watchSecretOnClipboard } from './memory.js';

/** Opens the browser's file picker for one file; resolves null when cancelled. */
export function pickFile(accept = '') {
  return pickFiles({ accept, multiple: false }).then((files) => files[0] || null);
}

/** Opens the browser's file picker; `folder` picks a whole folder (with relative paths). */
export function pickFiles({ accept = '', multiple = true, folder = false } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.hidden = true;
    if (accept) input.accept = accept;
    input.multiple = multiple;
    if (folder) input.webkitdirectory = true;
    const finish = () => {
      resolve([...(input.files || [])]);
      input.remove();
    };
    input.addEventListener('change', finish, { once: true });
    input.addEventListener('cancel', finish, { once: true });
    document.body.append(input);
    input.click();
  });
}

const downloadUrls = new Set(); // what was handed to the browser to download, kept a minute

/** Saves `contents` (a Blob, string or bytes) as a download named `filename`. */
export function downloadFile(filename, contents, type = 'application/octet-stream') {
  const blob = contents instanceof Blob ? contents : new Blob([contents], { type });
  const url = URL.createObjectURL(blob);
  downloadUrls.add(url);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    downloadUrls.delete(url);
  }, 60_000);
}

/** Locking: what was handed to the browser to download (exported passwords, say) is let go at once. */
export function revokeDownloads() {
  for (const url of downloadUrls) URL.revokeObjectURL(url);
  downloadUrls.clear();
}

// ---------------------------------------------------------------------------------------------
// The clipboard. Secure Box only ever writes to it: what you copy, and later nothing, to clear a
// password or secret it copied (30 seconds on, and when it locks). It never reads it.
//
// A browser lets a page write to the clipboard right after you click or tap in it. Without that,
// Chrome wants its clipboard permission, which it words as seeing what's on your clipboard, and
// asks for it: a prompt out of the blue, over whatever you're doing. So Secure Box never writes
// without your click unless the browser already allows it: a secret that's due to go is cleared
// at your next click or tap in Secure Box, or right away where the browser allows that.
// ---------------------------------------------------------------------------------------------
const CLEAR_AFTER = 30_000;
let secretCopied = false; // the last thing this window copied is sensitive, and not cleared yet
let waitingForClick = false;

async function writeClipboard(value) {
  try {
    await navigator.clipboard.writeText(value);
  } catch (err) {
    // Fallback where the async Clipboard API is unavailable or refuses.
    const previousFocus = document.activeElement;
    const proxy = document.createElement('textarea');
    proxy.className = 'clipboard-proxy';
    proxy.readOnly = true;
    proxy.setAttribute('aria-hidden', 'true');
    proxy.tabIndex = -1;
    proxy.value = value;
    document.body.append(proxy);
    proxy.select();
    const copied = document.execCommand('copy');
    proxy.remove();
    previousFocus?.focus?.({ preventScroll: true });
    if (!copied) throw err;
  }
}

/**
 * Copies text. A sensitive value leaves the clipboard once 30 seconds have passed, and when
 * Secure Box locks (wipeClipboard): at your next click or tap, or right away where the browser
 * allows that (clearsBy). copyAndTell also says so.
 */
export async function copyText(value, { sensitive = true } = {}) {
  await writeClipboard(value);
  secretCopied = sensitive;
  if (!sensitive) {
    noteSecretOnClipboard(null);
    return;
  }
  const due = Date.now() + CLEAR_AFTER;
  noteSecretOnClipboard(due); // shared, so that any Secure Box window can clear it
  setTimeout(() => clearWhenDue(due), CLEAR_AFTER);
}

/**
 * Whether this browser lets Secure Box write to the clipboard without a click: in Chrome, once its
 * clipboard permission was given. This only looks; it never makes the browser ask.
 */
async function mayWriteUnasked() {
  try {
    return (await navigator.permissions.query({ name: 'clipboard-read' })).state === 'granted';
  } catch {
    return false; // Firefox and Safari: never
  }
}

/** When a secret copied now leaves the clipboard: 'click' (your next click or tap once it's due) or 'due' (right then). */
const clearsBy = async () => ((await mayWriteUnasked()) ? 'due' : 'click');

const isDue = () => {
  const due = secretOnClipboard();
  return due !== null && due <= Date.now();
};

/** A secret is due to leave the clipboard: clears it now if this window may, or else at the next click. */
async function clearWhenDue(due) {
  if (secretOnClipboard() !== due) return; // something else was copied since, here or in another window, or it's gone
  if (!(await clearNow())) clearAtNextClick();
}

/** Clears the clipboard if this window may write to it without asking: it's in front, and you've just clicked or the browser allows it anyway. */
async function clearNow() {
  if (!document.hasFocus()) return false;
  if (!navigator.userActivation?.isActive && !(await mayWriteUnasked())) return false;
  return emptyClipboard();
}

function clearAtNextClick() {
  if (waitingForClick) return;
  waitingForClick = true;
  window.addEventListener('click', clearOnClick, true);
  window.addEventListener('focus', clearOnFocus);
}

function stopWaiting() {
  waitingForClick = false;
  window.removeEventListener('click', clearOnClick, true);
  window.removeEventListener('focus', clearOnFocus);
}

// A click or tap is all the browser needs to let the write through, without asking anything.
function clearOnClick() {
  if (secretOnClipboard() === null) stopWaiting();
  else if (isDue()) {
    stopWaiting();
    emptyClipboard();
  }
}

// Back in front: enough where the browser allows writing without a click.
async function clearOnFocus() {
  if (secretOnClipboard() === null) stopWaiting();
  else if (isDue() && (await clearNow())) stopWaiting();
}

/** Empties the clipboard. Resolves false when the browser doesn't let this window write to it. */
async function emptyClipboard() {
  const due = secretOnClipboard();
  try {
    await navigator.clipboard.writeText('');
  } catch {
    return false;
  }
  if (secretOnClipboard() === due) {
    // Not copied over meanwhile (a click on Copy clears the old secret, then copies the new one).
    secretCopied = false;
    noteSecretOnClipboard(null);
  }
  return true;
}

/**
 * Locking: a password copied from the vault, in this window or another, leaves the clipboard.
 * Clicking Lock lets it go at once; when this window may not write (Auto-lock, or locking from
 * another window), it's due at once, and the next click or tap in a Secure Box page clears it.
 */
export async function wipeClipboard() {
  if (!secretCopied && secretOnClipboard() === null) return;
  if (await clearNow()) return;
  noteSecretOnClipboard(0);
}

// A secret copied before this page loaded (before a lock or a reload, or in a window closed since),
// or copied in another window meanwhile, is cleared all the same once it's due.
const clearOnceDue = (due) => setTimeout(() => clearWhenDue(due), Math.max(0, due - Date.now()));
if (secretOnClipboard() !== null) clearOnceDue(secretOnClipboard());
watchSecretOnClipboard(clearOnceDue);

const clickWord = () => (matchMedia('(hover: none) and (pointer: coarse)').matches ? 'tap' : 'click');

/**
 * Copies `value` and says so: for a secret, when it leaves the clipboard; the first time in this
 * browser, also that Secure Box never reads the clipboard, so the browser won't ask about it.
 * Resolves false (and says why) when the browser didn't let it copy.
 */
export async function copyAndTell(value, { label = '', sensitive = true } = {}) {
  try {
    await copyText(value, { sensitive });
  } catch {
    toast('Couldn’t copy. Your browser didn’t let Secure Box write to the clipboard.', 'error');
    return false;
  }
  const title = label ? `${label} copied` : 'Copied';
  if (!sensitive) {
    toast(title);
    return true;
  }
  const when = (await clearsBy()) === 'due' ? 'after 30' : `at your next ${clickWord()} after 30`;
  if (clipboardExplained()) {
    toast(title, 'info', { detail: `Cleared from your clipboard ${when}\u00a0s` });
  } else {
    noteClipboardExplained();
    toast(title, 'info', {
      detail: `Secure Box clears it from your clipboard ${when}\u00a0seconds. It never reads your clipboard, so your browser won’t ask for access.`,
      button: 'Got it',
    });
  }
  return true;
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const UNITS = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];

export function relativeTime(timestamp) {
  const seconds = (timestamp - Date.now()) / 1000;
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return 'just now';
}

export const formatDate = (timestamp) => new Date(timestamp).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
