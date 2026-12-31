/**
 * What this browser remembers between visits so it can open the right vault quickly: which vault
 * you used last, the account you signed in with (an email), where this device's vault is, when it
 * was backed up, why the last window locked, that a copied password is still on the clipboard,
 * that you were told how Secure Box uses the clipboard and that a vault in a folder is for one
 * device only, that Dropbox needs you to sign in, and deletes waiting for room in a full storage
 * (sealed with the vault's own key, and naming files only by their random ids). Nothing secret.
 * The demo keeps its own copy, so trying it never changes what the real app opens.
 */
import { CLOUD_IDS } from '../core/clouds.js';
import { BROWSER_VAULT } from '../experiments.js';
import { DEMO } from './store.js';

const ns = DEMO ? 'secure-box.demo.' : 'secure-box.';
const KEYS = {
  provider: `${ns}provider`, // 'google' | 'microsoft' | 'dropbox' | 'local'
  device: `${ns}deviceVault`, // { kid, where } of this device's vault
  backups: `${ns}deviceBackupAt`, // { kid: time } of the last backup of this device's vault
  lockedAt: `${ns}lockedAt`, // last lock in any window
  keyrings: `${ns}keyrings`, // { kid: { revision, changedAt } }: when a master password last changed (#19)
  cloudVaults: `${ns}cloudVaults`, // { 'google:you@example.com': { kid, app } }: cloud accounts that had a vault
  clipboard: `${ns}clipboardSecret`, // when a password copied to the clipboard is wiped (0: at once), not the password
  clipboardExplained: `${ns}clipboardExplained`, // you were told how Secure Box uses the clipboard (the first copy of a secret)
  syncNote: `${ns}oneDeviceExplained`, // you were told what to mind when the folder of a vault on this device syncs
  waiting: `${ns}waitingDeletes`, // { 'google:sub:kid': sealed note }: deletes waiting for room in the storage (session/waiting.js)
  askedDropbox: `${ns}askedDropbox`, // when Secure Box last went to Dropbox by itself to sign you in, or 'ended' (below), until a sign-in there works
  hint: (provider) => `secure-box.loginHint.${CLOUD_IDS.includes(provider) ? provider : 'google'}`,
  // Per tab (sessionStorage):
  lockReason: 'secure-box.lockReason',
  silent: 'secure-box.silentSignIn',
};

const PROVIDERS = [...CLOUD_IDS, 'local'];

function readJson(storage, key, fallback) {
  try {
    return JSON.parse(storage.getItem(key) || 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

function write(storage, key, value) {
  try {
    if (value === null || value === undefined) storage.removeItem(key);
    else storage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
  } catch {
    /* storage blocked: fine for this visit */
  }
}

function readText(storage, key) {
  try {
    return storage.getItem(key) || '';
  } catch {
    return '';
  }
}

// Where the vault used last is: the one this window had open, or (in a new window) this browser. So
// with two windows on two vaults, each comes back to its own after a reload or a lock.
const placeIn = (saved) => (PROVIDERS.includes(saved) ? saved : null);
export const windowProvider = () => placeIn(readText(sessionStorage, KEYS.provider));
export const lastProvider = () => windowProvider() || placeIn(readText(localStorage, KEYS.provider));
export function rememberProvider(provider) {
  write(localStorage, KEYS.provider, provider);
  write(sessionStorage, KEYS.provider, provider);
}
/** The vault this window had open was moved: it comes back to it where the other window has it now. */
export const forgetWindowProvider = () => write(sessionStorage, KEYS.provider, null);
/** No place counts as the one used last any more: Secure Box was told to forget it. */
export function forgetProvider() {
  write(localStorage, KEYS.provider, null);
  forgetWindowProvider();
}

// This device's vault: its key id and where it lives.
/** This device's vault used last: { kid, where }. One in the browser's storage only counts where that experiment is on. */
export function deviceChoice() {
  const choice = readJson(localStorage, KEYS.device, null);
  return choice?.where === 'browser' && !BROWSER_VAULT ? null : choice;
}
export const rememberDeviceChoice = (choice) => write(localStorage, KEYS.device, choice);
export function forgetDeviceChoice(kid) {
  if (deviceChoice()?.kid === kid) write(localStorage, KEYS.device, null);
}

// Cloud accounts that had a vault opened here: finding nothing there later means it was deleted,
// or that Secure Box now connects to that cloud as another app (`app`, places.js cloudApp),
// which sees nothing the one before it made. `id`: the account's own, where its name can change
// (at Dropbox: a new address, or a new name for the team).
const cloudKey = (provider, email) => `${provider}:${String(email || '').toLowerCase()}`;
export function rememberCloudVault(provider, identity, kid, app = '') {
  if (!identity?.email || provider === 'local') return;
  const account = { kid, app, ...(provider === 'dropbox' ? { id: identity.sub } : {}) };
  write(localStorage, KEYS.cloudVaults, { ...readJson(localStorage, KEYS.cloudVaults, {}), [cloudKey(provider, identity.email)]: account });
}
/** Whether a vault in any cloud was opened here before. */
export const hadAnyCloudVault = () => Object.keys(readJson(localStorage, KEYS.cloudVaults, {})).length > 0;
export const hadCloudVault = (provider, email) => Boolean(email && readJson(localStorage, KEYS.cloudVaults, {})[cloudKey(provider, email)]);
/** The key id of the vault this browser last opened there ('' if unknown). */
export const cloudVaultKid = (provider, email) => String((email && readJson(localStorage, KEYS.cloudVaults, {})[cloudKey(provider, email)]?.kid) || '');
/** Whether this browser knows a vault with another master key than `kid`, so with a master password and Emergency Kit of its own. */
export const knowsOtherKeys = (kid) => [deviceChoice()?.kid, ...Object.values(readJson(localStorage, KEYS.cloudVaults, {})).map((v) => v?.kid)].some((k) => k && k !== kid);
/** The app Secure Box connected to that cloud as when this browser last opened the vault there ('' if unknown). */
export const cloudVaultApp = (provider, email) => String((email && readJson(localStorage, KEYS.cloudVaults, {})[cloudKey(provider, email)]?.app) || '');
/** The id of the account that was called `email` when this browser last opened its vault ('' if unknown). */
export const cloudAccountId = (provider, email) => String((email && readJson(localStorage, KEYS.cloudVaults, {})[cloudKey(provider, email)]?.id) || '');
export function forgetCloudVault(provider, email) {
  const all = readJson(localStorage, KEYS.cloudVaults, {});
  delete all[cloudKey(provider, email)];
  write(localStorage, KEYS.cloudVaults, all);
}

// Backups of this device's vault.
export const backupAt = (kid) => Number(readJson(localStorage, KEYS.backups, {})[kid]) || 0;
export function rememberBackup(kid, at) {
  const all = readJson(localStorage, KEYS.backups, {});
  all[kid] = at;
  write(localStorage, KEYS.backups, all);
}
export function forgetBackup(kid) {
  const all = readJson(localStorage, KEYS.backups, {});
  delete all[kid];
  write(localStorage, KEYS.backups, all);
}

// The account used last with each cloud (its email).
export const readHint = (provider) => readText(localStorage, KEYS.hint(provider));
export function saveHint(email, provider) {
  if (email) write(localStorage, KEYS.hint(provider), email);
}

// Locks: when the last one happened (any window), and why this tab locked.
export function lockedAt() {
  const at = Number(readText(localStorage, KEYS.lockedAt)) || 0;
  if (at <= Date.now()) return at;
  // A time still to come was written before the clock went back (set by hand, or corrected):
  // kept, it would lock every window unlocked from now until the clock caught up with it.
  write(localStorage, KEYS.lockedAt, null);
  return 0;
}
export const rememberLock = (at = Date.now()) => write(localStorage, KEYS.lockedAt, String(at));
export const lockedAtKey = KEYS.lockedAt;
export function takeLockReason() {
  const reason = readText(sessionStorage, KEYS.lockReason);
  write(sessionStorage, KEYS.lockReason, null);
  return reason || null;
}
export const setLockReason = (reason) => write(sessionStorage, KEYS.lockReason, reason);

// A password copied to the clipboard and not wiped yet: when it's due to be (0: at once, after a
// lock), so that any Secure Box window can wipe it. The password itself is never written here.
export function secretOnClipboard() {
  const at = readText(localStorage, KEYS.clipboard);
  return at === '' ? null : Number(at) || 0;
}
export const noteSecretOnClipboard = (until) => write(localStorage, KEYS.clipboard, until === null ? null : String(until));
/** Calls `fn(due)` when another Secure Box window notes a secret it copied (or one due at once, on locking). */
export function watchSecretOnClipboard(fn) {
  window.addEventListener('storage', (event) => {
    if (event.key === KEYS.clipboard && event.newValue) fn(Number(event.newValue) || 0);
  });
}

// The first secret copied in this browser says how Secure Box uses the clipboard; later ones don't.
export const clipboardExplained = () => readText(localStorage, KEYS.clipboardExplained) === '1';
export const noteClipboardExplained = () => write(localStorage, KEYS.clipboardExplained, '1');

// A vault in a folder says what to mind when that folder syncs, until OK (device.js, syncNote).
export const syncNoteSeen = () => readText(localStorage, KEYS.syncNote) === '1';
export const noteSyncNoteSeen = () => write(localStorage, KEYS.syncNote, '1');

// Background sign-ins: at most one every 20 seconds per tab, so a problem can never loop.
export const lastSilentSignIn = () => Number(readText(sessionStorage, KEYS.silent)) || 0;
export const noteSilentSignIn = () => write(sessionStorage, KEYS.silent, String(Date.now()));

// Dropbox never answers that it needs you: it shows a page of its own instead (dropbox.js,
// beginDropboxSignIn). So once Secure Box went there by itself and that led to no sign-in, it waits
// to be asked, or every visit would open on that page, whoever's account it's for.
export const noteAskedDropbox = () => write(localStorage, KEYS.askedDropbox, String(Date.now()));
export const dropboxSignedIn = () => write(localStorage, KEYS.askedDropbox, null);
// It waits too once Dropbox ended the access before its time, as it does when Secure Box's folder
// there is deleted: a sign-in would keep you from restoring it (dropbox.js, onRefused).
export const noteDropboxEnded = () => write(localStorage, KEYS.askedDropbox, 'ended');
export const dropboxEnded = () => readText(localStorage, KEYS.askedDropbox) === 'ended';
/** Whether either happened. (Not within 20 seconds of going there: another tab can be on its way right now.) */
export function dropboxNeedsYou() {
  const at = Number(readText(localStorage, KEYS.askedDropbox)) || 0;
  return dropboxEnded() || (at > 0 && Math.abs(Date.now() - at) > 20_000);
}

// Master password changes this browser saw, per key ring (no secrets): a copy of the key ring
// that missed one can then say so instead of "not correct" (#19).
export const keyringMemory = (kid) => readJson(localStorage, KEYS.keyrings, {})[kid] || null;

/**
 * Notes the newest revision seen of key ring `kid`; `passwordChanged` when this revision is a
 * new master password (a copy older than it still has the previous password).
 */
export function rememberKeyring(kid, revision, { passwordChanged = false } = {}) {
  if (!kid || !Number.isSafeInteger(revision) || revision <= 0) return;
  const all = readJson(localStorage, KEYS.keyrings, {});
  const known = all[kid] || {};
  if (revision < (known.revision || 0)) return;
  all[kid] = {
    revision,
    passwordRevision: passwordChanged ? revision : known.passwordRevision || 0,
    passwordChangedAt: passwordChanged ? Date.now() : known.passwordChangedAt || 0,
  };
  write(localStorage, KEYS.keyrings, all);
}
export function forgetKeyring(kid) {
  const all = readJson(localStorage, KEYS.keyrings, {});
  delete all[kid];
  write(localStorage, KEYS.keyrings, all);
}

// Deletes waiting for room in a full storage (session/waiting.js), one sealed note per place a
// vault is in. Only that vault's key opens one: what's here is { place: sealed text }.
export const waitingKey = KEYS.waiting;
export const waitingNote = (place) => {
  const sealed = readJson(localStorage, KEYS.waiting, {})[place];
  return typeof sealed === 'string' ? sealed : null;
};
export const forgetWaitingNotes = () => write(localStorage, KEYS.waiting, null);
/** Keeps (or with null, forgets) the note for `place`. Resolves false when this browser wouldn't keep it. */
export function rememberWaitingNote(place, sealed) {
  const all = readJson(localStorage, KEYS.waiting, {});
  if (sealed) all[place] = sealed;
  else delete all[place];
  try {
    if (Object.keys(all).length) localStorage.setItem(KEYS.waiting, JSON.stringify(all));
    else localStorage.removeItem(KEYS.waiting);
    return true;
  } catch {
    return false; // storage blocked, or full
  }
}
