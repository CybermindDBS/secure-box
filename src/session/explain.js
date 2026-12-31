/**
 * What went wrong, in the words each part of the screen shows it: what happened, whose side it's
 * on, whether anything was lost, and what to do (the storage's own words for it come from
 * core/failure.js and the places' clients). One set of words, so the same failure always reads
 * the same.
 */
import { CLOUDS, cloud, folderOf } from '../core/clouds.js';
import { adviceOf, shortWhy, whyOf } from '../core/failure.js';
import { toast } from './bridge.js';
import { providerName } from './places.js';
import { state } from './store.js';

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** Kinds where waiting is the way on ("It’s kept here: try again in a minute."). */
const WAITING = new Set(['network', 'timeout', 'busy', 'throttled', 'in-use', 'read-only', 'app-limit']);

/**
 * Whether trying again later can work for `err`: a kind above, or an HTTP status that says so
 * (the streaming worker answers 503 or 504 for those).
 */
export const waitsOut = (err) => WAITING.has(err?.code) || [408, 429, 502, 503, 504].includes(Number(err?.status));

/** Where each cloud's storage is seen and freed up. */
export const STORAGE_PAGES = Object.fromEntries(Object.entries(CLOUDS).map(([id, { storagePage }]) => [id, storagePage]));

/** The cloud's storage page, when it's the way on for `err` (the storage is full); else ''. */
export const storagePageFor = (err, provider = state.provider) => (err?.code === 'quota' ? STORAGE_PAGES[provider] || '' : '');

/** Opens a page of another site in a new tab. */
export function openPage(url) {
  if (url) window.open(url, '_blank', 'noopener,noreferrer');
}

// ---------------------------------------------------------------------------
// The access to a cloud, when it's over
// ---------------------------------------------------------------------------
/** Why a cloud's sign-in runs out while a vault is open. */
const ACCESS_LASTS = {
  google: 'For your security, Google’s access lasts one hour.',
  microsoft: 'Microsoft asks you to sign in again once a day.',
  dropbox: 'For your security, Dropbox’s access lasts a few hours.',
};
const STAYS_UNLOCKED = 'Reconnect to keep working — your vault stays unlocked.';

/**
 * What the Reconnect dialog says: { title, text, first }. The access to `provider` ran out, or the
 * cloud ended it before its time (`early`). `first`: what may have to be done before
 * reconnecting, and the page to do it on: { text, label, href }. `open`: it's for the open vault;
 * otherwise it's asked before signing in there again (vaults.js, restoredFirst).
 */
export function reconnectWords(provider, early = false, { open = true } = {}) {
  const { name, company, ownFolder } = cloud(provider);
  const title = `Reconnect ${name}`;
  if (!early) return { title, text: `${ACCESS_LASTS[provider] || ACCESS_LASTS.google} ${STAYS_UNLOCKED}` };
  if (provider !== 'dropbox') {
    return { title, text: `${company} ended Secure Box’s access early. That happens, for example, when you remove Secure Box in your ${company} account. ${STAYS_UNLOCKED}` };
  }
  return {
    title: 'Dropbox ended Secure Box’s access',
    text: `That happens when Secure Box’s folder in your Dropbox (Apps › ${ownFolder}) is deleted, or when you disconnect Secure Box in your Dropbox settings.${open ? ' Your vault stays unlocked here.' : ''}`,
    // Why first: dropbox.js, onRefused. “Deleted files” calls the folder empty, and restores all of it.
    first: {
      text: `If the folder was deleted, restore it first: once you ${open ? 'reconnect' : 'sign in'}, Dropbox makes a new, empty one and “Deleted files” no longer lists the old one. The folder may look empty there, but restoring it brings everything back.`,
      label: 'Open “Deleted files”',
      href: 'https://www.dropbox.com/deleted_files',
    },
  };
}

/** Whether `text`, what a cloud's client or the streaming worker said, is that its access is over. */
export const saysAccessEnded = (text) => /\baccess has ended\b/.test(text);
/** … or that a file's encrypted copy is missing. */
export const saysMissing = (text) => /\bencrypted copy\b.*\bmissing\b/.test(text);

// ---------------------------------------------------------------------------
// A vault that isn't in its cloud any more, though this browser knows it there
// ---------------------------------------------------------------------------
export const VAULT_IN_BIN = 'Your vault is in the bin';

/** `savedLast`: when there's more than one in the bin, the date of the one that would come out. */
export function vaultInBinText(savedLast, orNew) {
  const at = new Date(savedLast || NaN);
  const which = Number.isNaN(at.getTime()) ? '' : ` There’s more than one in there: this takes out the one changed last, on ${at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}.`;
  return `Your vault was moved to the bin in your Google Drive. Take it out to open it: everything in it comes back as it was.${which} ${orNew} The old one then stays in the bin, where Google Drive keeps it for 30 days.`;
}

/**
 * What happened to it, and the way back if there's one. `listed`: the cloud's bin still has it
 * (cloud.js, stillInBin); `then`: what to do once it's restored.
 */
export function missingVaultText(provider, listed, then) {
  const { name, ownFolder, theBin, itsBin } = cloud(provider);
  if (!ownFolder) return 'Secure Box can’t find it there, not even in the bin, so it was deleted for good.';
  const its = `Secure Box’s folder there (Apps › ${folderOf(provider)}) has no vault in it`;
  return listed
    ? `${its}. If your vault was deleted by mistake, restore it from ${theBin}, then ${then}.`
    : `${its}, and ${itsBin} doesn’t list one. That happens when the whole folder was deleted: ${name}’s support may still be able to bring it back.`;
}

/** Whether a change that failed this way saves by itself once the browser is back online. */
export const savesWhenOnline = (err) => err?.code === 'network' && Boolean(err.offline);

/**
 * What follows "Not saved." for a change that failed with `err`: what happened, what to do, and
 * that it's kept. `edit`: changes to something saved before (otherwise a new thing).
 */
export function notSavedText(err, { edit = false } = {}) {
  const kept = edit ? 'Your changes are kept here' : 'It’s kept here';
  if (err?.code === 'expired') return `${providerName()} access has ended. ${kept} until you try again.`; // it ran out, or the cloud ended it: Reconnect says which
  if (err?.code === 'cancelled') return `${providerName()} is disconnected. ${kept} until you try again.`; // Reconnect was turned down (ensureDrive)
  if (savesWhenOnline(err)) return `You’re offline. ${kept} and ${edit ? 'save by themselves' : 'saves by itself'} when you’re back online.`;
  const why = whyOf(err);
  const advice = adviceOf(err);
  if (WAITING.has(err?.code) && advice) return `${why}. ${kept}: ${advice}.`;
  if (err?.unchanged) return `${why}. ${advice ? `${capital(advice)}. ` : ''}${kept}, and your vault on the disk wasn’t changed.`;
  if (advice) return `${why}. ${capital(advice)}. ${kept}.`;
  return `${why}. ${kept} until you try again.`;
}

/**
 * The words for something that failed with `err`, after what was being done: "Couldn’t
 * `action`", then why, what follows (`still`: "it’s still in your vault"), and what to do.
 * { title, detail, page }: `page` is the cloud's storage page when that's the way on.
 */
export function failedWords(action, err, still = '') {
  if (err?.code === 'cancelled') return { title: `Couldn’t ${action}`, detail: `${providerName()} is disconnected. Reconnect, then try again.`, page: '' };
  if (err?.code === 'expired') return { title: `Couldn’t ${action}`, detail: `${providerName()} access has ended${still ? `, so ${still}` : ''}. Reconnect, then try again.`, page: '' };
  const advice = adviceOf(err);
  if (err?.code === 'wrong-key') still = ''; // another vault is there now (cloud.js placeTaken)
  const detail = `${shortWhy(err)}${still ? `, so ${still}` : ''}.${advice ? ` ${capital(advice)}.` : ''}`;
  return { title: `Couldn’t ${action}`, detail, page: storagePageFor(err) };
}

/** A message for something that failed with `err` (see failedWords), with Manage storage when the storage is full. */
export function tellFailed(action, err, still = '') {
  const { title, detail, page } = failedWords(action, err, still);
  return toast(title, 'error', page ? { detail, button: 'Manage storage', href: page } : { detail });
}

/** One sentence for a dialog or a form: what happened and what to do (nothing was saved). */
export function failedSentence(err) {
  if (err?.code === 'cancelled') return `${providerName()} is disconnected. Reconnect, then try again.`;
  if (err?.code === 'expired') return `${providerName()} access has ended, so nothing was saved. Reconnect, then try again.`;
  const advice = adviceOf(err);
  return `Not saved. ${whyOf(err)}. ${advice ? capital(advice) : 'Try again'}.`;
}
