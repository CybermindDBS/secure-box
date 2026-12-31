/**
 * The cloud's storage, before anything fails for want of it: a note once each time a vault opens
 * when it's almost full (or over its limit, which makes a OneDrive read-only, and may lose a
 * Dropbox files), and a question before uploading files that plainly won't fit (files.js).
 * Neither stops anything: when the storage is full, saving and uploading say so then.
 */
import { cloud } from '../core/clouds.js';
import { layout } from '../core/fileformat.js';
import { formatBytes } from '../core/filetypes.js';
import { binNote } from '../core/waiting.js';
import { confirmDialog, dismissToast, toast } from './bridge.js';
import { STORAGE_PAGES, openPage } from './explain.js';
import { state } from './store.js';
import { doing } from './work.js';

const GB = 1024 ** 3;
const PLENTY = GB / 4; // with so much more room than an upload takes, it plainly fits
let last = null; // the last answer: { backend, at, free: in bytes, without the uploads let through since }
const noted = new Set(); // the accounts noted about since this page opened
let fullNote = 0; // the note that the storage is full, which goes once a save goes through

/** “Google storage”, “OneDrive” or “Dropbox”: what fills up. */
const storageName = (provider = state.provider) => cloud(provider).storage;

/** The open cloud's storage, or null when it can't be told (a vault on this device, or no answer). */
async function storageNow() {
  const backend = state.backend;
  if (!backend?.storage || backend.kind === 'local') return null;
  try {
    const storage = await backend.storage();
    last = { backend, at: Date.now(), free: storage.free ?? 0 };
    return storage;
  } catch (err) {
    console.warn('Storage check:', err);
    return null;
  }
}

/**
 * Once each time a vault opens in a cloud: a note when it's full, when less than 1 GB (or a
 * tenth, if that's less) is free, or when it's over its limit.
 */
export async function noteStorage() {
  const key = `${state.provider}:${state.identity?.sub || ''}`;
  if (noted.has(key) || state.backend?.kind === 'local') return;
  noted.add(key);
  const backend = state.backend;
  const storage = await storageNow();
  if (!storage || !state.unlocked || state.backend !== backend) return;
  const page = STORAGE_PAGES[state.provider];
  if (storage.state === 'exceeded') {
    toast('Your OneDrive is over its storage limit, so it’s read-only', 'warn', {
      detail: 'Secure Box can open your vault but can’t save changes. Microsoft freezes a OneDrive that stays over its limit, and may then delete its files. Free up space soon.',
      button: 'Manage storage',
      href: page,
      unasked: true,
    });
    return;
  }
  if (storage.free == null || !storage.total) return;
  if (storage.free <= 0) {
    const over = state.provider === 'dropbox' && storage.over > 0;
    fullNote = toast(over ? 'Your Dropbox is over its storage limit' : `Your ${storageName()} is full`, 'warn', {
      detail: [
        `Secure Box can open your vault, but can’t save changes or upload files until you free up ${over ? `at least ${formatBytes(storage.over)}` : 'space'}.`,
        binNote(state.provider),
        // Dropbox's help: "Troubleshoot issues with your Dropbox storage space limit".
        over ? 'If it stays over the limit, Dropbox may delete files, those changed longest ago first, after telling you.' : '',
      ]
        .filter(Boolean)
        .join(' '),
      button: 'Manage storage',
      href: page,
      unasked: true,
    });
    return;
  }
  if (storage.free < Math.min(GB, storage.total / 10)) {
    toast(`Your ${storageName()} is almost full`, 'warn', { detail: `${formatBytes(storage.free)} left. Saving and uploading stop when it’s full.`, button: 'Manage storage', href: page, unasked: true });
  }
}

/**
 * Before uploading `files` to a cloud: when they plainly won't fit, says so and asks (when it's
 * full, nothing would upload: it says so, with the way to free up space). Resolves true to go
 * ahead (also when the free space can't be told).
 */
export async function roomFor(files) {
  if (!files.length || state.backend?.kind === 'local') return true;
  const need = files.reduce((n, file) => n + layout({ size: file.size, thumbBytes: 0 }).total, 0);
  // Asked not long ago, and there was plenty: the uploads needn't wait for another answer.
  if (last?.backend === state.backend && Date.now() - last.at < 10 * 60_000 && last.free - need > PLENTY) {
    last.free -= need;
    return true;
  }
  const storage = await doing('add', storageNow); // a lock asks first meanwhile, as they'd be lost (cloud.js)
  if (storage?.free == null) return true;
  if (need <= storage.free) {
    last.free -= need;
    return true;
  }
  const one = files.length === 1;
  if (storage.free <= 0) {
    const go = await confirmDialog({
      title: `Your ${storageName()} is full`,
      message: `So ${one ? 'this file' : `these ${files.length} files`} can’t be uploaded until you free up space. ${binNote(state.provider)}`,
      confirmLabel: 'Manage storage',
      cancelLabel: 'Cancel',
    });
    if (go) openPage(STORAGE_PAGES[state.provider]);
    return false;
  }
  return confirmDialog({
    title: `Not enough space in your ${storageName()}`,
    message: one
      ? `This file needs ${formatBytes(need)}, and ${formatBytes(storage.free)} is free, so it won’t fit until you free up space.`
      : `These ${files.length} files need ${formatBytes(need)}, and ${formatBytes(storage.free)} is free. With Upload anyway, files upload until it’s full, and the rest stop.`,
    confirmLabel: 'Upload anyway',
    cancelLabel: 'Cancel',
  });
}

if (typeof window !== 'undefined') {
  // A save went through, so the storage isn't full any more: its note would be wrong now.
  window.addEventListener('secure-box:saved', () => {
    if (fullNote) dismissToast(fullNote);
    fullNote = 0;
  });
}
