/**
 * Small browser helpers the session uses: choosing files, saving a download, the clipboard
 * (sensitive values are wiped after 30 seconds, and when Secure Box locks), and dates in words.
 */
import { noteSecretOnClipboard, secretOnClipboard } from './memory.js';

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

let clipboardGeneration = 0;
let secretCopied = false; // the last thing this window copied is sensitive, and not wiped yet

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
 * Copies text. A sensitive value is wiped from the clipboard after 30 seconds, and at once when
 * Secure Box locks (wipeClipboard).
 */
export async function copyText(value, { sensitive = true } = {}) {
  await writeClipboard(value);
  const generation = ++clipboardGeneration;
  secretCopied = sensitive;
  noteSecretOnClipboard(sensitive ? Date.now() + 30_000 : null);
  if (!sensitive) return;
  setTimeout(() => whenFocused(() => generation === clipboardGeneration && emptyClipboard()), 30_000);
}

/** Runs `fn` now if this window is in front, or else once it is: only then may it write to the clipboard. */
function whenFocused(fn) {
  if (document.hasFocus()) fn();
  else window.addEventListener('focus', fn, { once: true });
}

/** Empties the clipboard. Resolves false when the browser doesn't let this window write to it. */
async function emptyClipboard() {
  try {
    await navigator.clipboard.writeText('');
  } catch {
    return false;
  }
  secretCopied = false;
  noteSecretOnClipboard(null);
  return true;
}

/**
 * Locking: a password copied from the vault, in this window or another, leaves the clipboard at
 * once. Only the window in front may write to the clipboard: when this one isn't, the next Secure
 * Box page that is wipes it (below).
 */
export async function wipeClipboard() {
  if (!secretCopied && secretOnClipboard() === null) return;
  if (document.hasFocus() && (await emptyClipboard())) return;
  noteSecretOnClipboard(0);
}

// A password copied before this page loaded (before a lock or a reload, or in a window closed
// since) is wiped all the same: once it's due, when this page is in front.
const due = secretOnClipboard();
if (due !== null) {
  setTimeout(() => whenFocused(() => secretOnClipboard() === due && emptyClipboard()), Math.max(0, due - Date.now()));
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
