/**
 * Saving and syncing the open vault, keeping the cloud sign-in fresh (Reconnect without
 * locking), the idle and session locks, and locking every Secure Box window together.
 */
import { wipe } from '../core/crypto.js';
import { reconnectDropboxWithPopup } from '../core/dropbox.js';
import { forgetStreams, lockStreams, streamsBusy } from '../core/stream.js';
import { GoogleError, reconnectWithPopup } from '../core/google.js';
import { reconnectMicrosoftWithPopup, refreshMicrosoft } from '../core/microsoft.js';
import { isOffline } from '../core/failure.js';
import { RETRY_FOR, backoff, transient } from '../core/retry.js';
import { VaultError, applyChange, parseEnvelope } from '../core/vault.js';
import { stopWorkers } from '../workers/pool.js';
import { answerAll, ask, confirmDialog, dismissDialogs, loadPart, toast, toasts } from './bridge.js';
import { files } from './files.js';
import { revokeDownloads, wipeClipboard } from './io.js';
import { dropboxSignedIn, lockedAt, rememberLock, setLockReason } from './memory.js';
import { clientIdOf, companyName, isDevice, providerName } from './places.js';
import { DEMO, pause, publish, state } from './store.js';
import { tools } from './tools.js';
import { closeViewer, editingDirty, editingName } from './viewer.js';
import { channel } from './windows.js';
import { workCount, workWhat } from './work.js';
import { failedSentence, reconnectWords, tellFailed } from './explain.js';

// ===========================================================================
// Saving & syncing
// ===========================================================================
export let saveChain = Promise.resolve();
let syncLabelTimer = 0;

/**
 * Saves `change` on top of the newest copy of the vault (another device may have saved since).
 * A passing failure (offline for a moment, the cloud busy or slowing Secure Box down, no answer,
 * the vault's file in use on this computer) is tried again for about a minute, a few seconds on
 * this device. Each try first looks at the vault's revision: when the answer to a save was lost,
 * it may have gone through, and the change then goes on top of it (a change applied twice
 * changes nothing).
 */
export function commit(change) {
  const run = async () => {
    setSyncStatus('saving');
    const started = Date.now();
    const budget = isDevice() ? 8_000 : RETRY_FOR;
    let replaced = null; // Google Drive: another device's save that this one replaced, to take back first
    try {
      for (let turn = 0, conflicts = 0, waits = 0; ; turn++) {
        let writing = false;
        try {
          if (replaced) {
            // Google Drive: another device saved at the same moment, and this save replaced it.
            // Take that save back, and put this change on top of it.
            state.vault = await openVaultText(await state.backend.readRevision(replaced.overwrote));
            state.rev = replaced.rev;
            replaced = null;
          }
          if ((await state.backend.vaultRevision()) !== state.rev) await pullLatest();
          const next = applyChange(state.vault, change);
          writing = true;
          // The vault is replaced only if it's still the version we read; if not, go round again.
          const rev = await state.backend.writeVault(await state.cipher.seal(next), state.rev);
          state.vault = next;
          state.rev = rev;
          state.lastSync = Date.now();
          state.syncProblem = '';
          setSyncStatus('saved');
          window.dispatchEvent(new Event('secure-box:saved')); // there's room: deletes waiting for it can finish (waiting.js)
          return next;
        } catch (err) {
          if (err?.code === 'conflict' || err?.code === 'overwrote') {
            if (++conflicts > 4) throw new Error('The vault keeps changing on another device. Try again in a moment.');
            if (err.code === 'overwrote') replaced = err;
            continue;
          }
          // Reads were tried again already (the clouds' own clients): only a save is tried again
          // here. Offline, it waits for the connection instead (passwords.js, 'secure-box:online').
          if (!writing || !transient(err) || isOffline(err)) throw err;
          const ms = backoff(waits++, err.retryAfter);
          if (Date.now() - started + ms > budget) throw err;
          await pause(ms);
        }
      }
    } catch (err) {
      // The vault was deleted outside Secure Box (or is damaged): once it's back, this change is saved after all.
      if (needsRecovery(err) && (await vaultGone(err))) return run();
      // The browser took back the permission to use the vault's folder: once it's allowed again, likewise.
      if (err?.code === 'permission' && (await allowFolderAgain(err))) return run();
      if (err?.code === 'network' && err.offline) state.syncProblem = 'offline';
      setSyncStatus('idle'); // a change that isn't saved says so where it's shown (passwords.js)
      throw err;
    }
  };
  const result = saveChain.then(run, run);
  saveChain = result.catch(() => {});
  return result;
}

/** VaultError codes for a vault file that can't be read as it is: damaged, or cut off on its way here. */
const DAMAGE = new Set(['bad-vault', 'decrypt-failed']);
export const isDamage = (err) => err instanceof VaultError && DAMAGE.has(err.code);

/** Where the open vault is, in words: “Vault” (a folder), or the cloud's name. */
export const vaultPlace = (backend = state.backend) => (backend?.kind === 'local' ? (backend.where === 'folder' ? `“${backend.name}”` : 'this browser') : providerName());

/** The open vault's text as a vault, with the open vault's key. */
async function openVaultText(text) {
  const envelope = parseEnvelope(text);
  if (envelope.kid !== state.cipher.kid) throw new VaultError('wrong-key', 'The vault was re-keyed on another device. Lock and unlock again.');
  return state.cipher.open(envelope);
}

/**
 * Reads the newest copy of the vault. Resolves true when it changed. One that can't be read is
 * read twice more (a download cut off part-way, say) before it counts as damaged: VaultError
 * 'damaged'.
 */
export async function pullLatest() {
  for (let attempt = 0; ; attempt++) {
    const { text, rev } = await state.backend.readVault();
    if (rev === state.rev) {
      state.lastSync = Date.now();
      return false;
    }
    try {
      state.vault = await openVaultText(text);
    } catch (err) {
      if (!isDamage(err)) throw err;
      if (attempt < 2) continue;
      throw Object.assign(new VaultError('damaged', `Your vault’s file in ${vaultPlace()} is damaged: it can’t be read, even after reading it again`), { rev });
    }
    state.rev = rev;
    state.lastSync = Date.now();
    state.syncProblem = '';
    publish();
    return true;
  }
}

export async function syncNow({ quiet = false } = {}) {
  if (!state.unlocked || state.switching) return;
  if (!quiet) await ensureDrive();
  else if (!driveFresh(60_000)) return;
  setSyncStatus('syncing');
  try {
    await saveChain;
    const changed = await (quiet ? pullLatest() : connected(pullLatest));
    // The open item stays open unless it's gone (one still being saved here, or not saved, isn't).
    if (changed && !state.vault.items.some((it) => it.id === state.selectedId) && !state.drafts.has(state.selectedId)) state.selectedId = null;
    state.syncProblem = '';
    setSyncStatus('saved');
    files.vaultChanged();
    if (!quiet) toast(changed ? 'Updated with changes from another device' : 'Already up to date');
  } catch (err) {
    if (needsRecovery(err)) {
      setSyncStatus('idle');
      if (await vaultGone(err)) setSyncStatus('saved');
      return;
    }
    if (err?.code === 'permission') {
      setSyncStatus('idle');
      if (await allowFolderAgain(err, { saving: false })) syncNow({ quiet });
      return;
    }
    // Nothing was being saved: the list says the vault may not be the newest, until a check works.
    state.syncProblem = err?.code === 'network' && err.offline ? 'offline' : 'stale';
    setSyncStatus('idle');
    if (quiet) return;
    if (state.syncProblem === 'offline') toast('Couldn’t check for changes', 'error', { detail: 'You’re offline. Secure Box checks again when you’re back online.' });
    else tellFailed('check for changes', err);
  }
}

/** The open vault was deleted (or put in the bin) outside Secure Box, or moved away (from another device). */
export const isGone = (err) => err?.code === 'gone' || err?.code === 'trashed' || err?.code === 'moved';
/** The open vault can't be saved to until it's back: gone (isGone), or its file damaged. */
const needsRecovery = (err) => isGone(err) || err?.code === 'damaged';

/**
 * Whether the cloud's bin still lists a vault that was deleted, so it can be restored there. Only
 * Dropbox tells (backend.js, restorable); it's taken to be there otherwise.
 */
export const stillInBin = async (backend) => (backend.restorable ? backend.restorable().catch(() => true) : true);

let allowing = null;

/**
 * The browser took back Secure Box's permission to use the vault's folder (in its site settings,
 * or it forgot it): asks to allow it again, and the browser's own question follows the click.
 * Resolves true once it's allowed. One dialog, however many things noticed it at once.
 */
export function allowFolderAgain(err, { saving = true } = {}) {
  const backend = state.backend;
  if (!state.unlocked || backend?.kind !== 'local' || backend.where !== 'folder' || !backend.allowAgain) return Promise.resolve(false);
  allowing ??= (async () => {
    const ok = await confirmDialog({
      title: `Allow Secure Box to use “${backend.name}” again`,
      message: `The browser took back Secure Box’s permission to use this folder, so nothing can be saved there.${saving ? ' Your change is kept here.' : ''}`,
      confirmLabel: 'Allow',
      cancelLabel: 'Not now',
    });
    if (!ok) return false;
    // Straight after the click: the browser asks only then.
    let off = false; // "File editing" is off, so it doesn't ask at all
    const allowed = await backend.allowAgain().catch((refusal) => {
      off = refusal?.code === 'editing-off';
      return false;
    });
    if (allowed) return true;
    // Only closing Secure Box helps then, and what isn't saved would go with it.
    const wayOn = `${saving ? 'Copy what isn’t saved, turn “File editing” on' : 'Turn it on'} in the browser’s site settings, then close Secure Box and open it again.`;
    toast(
      `Secure Box still can’t use “${backend.name}”`,
      'error',
      off ? { detail: `Your browser has “File editing” turned off for this site. ${wayOn}`, button: 'Got it' } : { detail: 'The browser didn’t allow it. Try again to be asked again.' },
    );
    return false;
  })().finally(() => {
    allowing = null;
  });
  return allowing;
}

// Back online: what failed because of it goes again by itself.
// Back online: what waited for the connection goes on (changes that failed offline, in
// passwords.js; uploads, in files.js), on 'secure-box:online'. An event rather than a call: those
// modules listen as they load, which can be before this one has finished loading.
window.addEventListener('online', () => {
  if (!state.unlocked) return;
  if (state.syncProblem === 'offline') state.syncProblem = '';
  window.dispatchEvent(new Event('secure-box:online'));
  if (!document.querySelector('dialog[open]')) syncNow({ quiet: true });
});

let goneAsking = null;

/**
 * The open vault was deleted or moved outside Secure Box (or put in the bin), so nothing can be
 * saved to it. One dialog, however many things noticed it at once, offers the ways back: find it
 * again, take it out of the bin, save what's open again, or lock. Resolves true once it's back.
 */
export function vaultGone(err) {
  if (!state.unlocked) return Promise.resolve(false);
  goneAsking ??= loadPart(() => import('./gone.js'))
    .then(({ recoverVault }) => recoverVault(err))
    .finally(() => {
      goneAsking = null;
    });
  return goneAsking;
}

export function setSyncStatus(status) {
  clearTimeout(syncLabelTimer);
  state.sync = status;
  publish();
  if (status === 'saved') syncLabelTimer = setTimeout(() => setSyncStatus('idle'), 2200);
}

/**
 * What the list's header says: what's under way, else 'Not saved' while an item isn't saved
 * (`unsaved`), else 'Waiting for space' while a delete waits for room in the storage (`waiting`,
 * in Files: waiting.js), else why the vault may not be the newest (state.syncProblem: 'offline'
 * when the browser is, 'stale' when a check for changes failed), else that it's encrypted and
 * where. Returns [text, state] for its colour.
 */
export function syncLabel(status, { unsaved = false, problem = '', waiting = false } = {}) {
  if (status === 'saving') return ['Saving…', 'saving'];
  if (status === 'syncing') return ['Syncing…', 'syncing'];
  if (unsaved) return ['Not saved', 'error'];
  if (waiting) return ['Waiting for space', 'waiting'];
  if (problem === 'offline') return ['Offline', 'stale'];
  if (problem === 'stale') return ['Couldn’t sync', 'stale'];
  if (status === 'saved') return ['Saved', 'saved'];
  return [isDevice() ? 'Encrypted · on this device' : 'Encrypted · synced', 'idle'];
}

/** A sentence for a dialog or a form that something failed to save (explain.js). */
export const describeSaveError = (err) => failedSentence(err);

// ===========================================================================
// Cloud access: tokens last an hour (Dropbox: a few); reconnect without locking
// ===========================================================================
export function driveFresh(margin = 5 * 60_000) {
  return DEMO || !state.backend || state.backend.tokenExpiresAt() - Date.now() > margin;
}

/** Takes a fresher token for the same account (from this or another window). */
export function useToken({ accessToken, expiresAt, refreshToken }) {
  if (!state.auth || !(expiresAt > state.auth.expiresAt)) return false;
  state.auth.accessToken = accessToken;
  state.auth.expiresAt = expiresAt;
  if (refreshToken) state.auth.refreshToken = refreshToken;
  forgetStreams();
  return true;
}

/** Another window shared a fresher token for this account: an open Reconnect dialog can go. */
export function tokenFromElsewhere(data) {
  if (data.sub !== state.identity?.sub || typeof data.accessToken !== 'string' || !useToken(data)) return;
  if (reconnecting) {
    toast(`Reconnected to ${providerName()}`);
    answerAll('reconnect', true);
  }
}

let refreshing = null;

/** Microsoft: renews the access token in the background with the refresh token, and shares it. */
export function refreshQuietly() {
  if (state.auth?.provider !== 'microsoft' || !state.auth.refreshToken) return Promise.resolve(false);
  refreshing ??= refreshMicrosoft(state.config.microsoftClientId, state.auth)
    .then((next) => {
      useToken(next);
      channel?.postMessage({ type: 'token', sub: state.identity.sub, accessToken: next.accessToken, expiresAt: next.expiresAt });
      return true;
    })
    .catch((err) => {
      console.warn('Microsoft token refresh:', err);
      return false;
    })
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

let reconnecting = null;

/**
 * The Reconnect dialog's button: signs in again in a pop-up, for the same account. `onAnswer`: you're
 * done in the pop-up, and the rest is up to Secure Box (a few seconds, with Dropbox).
 */
export async function reconnectNow(signal, onAnswer) {
  const provider = state.auth?.provider;
  const signIn = { clientId: clientIdOf(provider), loginHint: state.identity.email, signal, onAnswer };
  const result =
    provider === 'microsoft'
      ? await reconnectMicrosoftWithPopup({ ...signIn, previous: state.auth })
      : await (provider === 'dropbox' ? reconnectDropboxWithPopup : reconnectWithPopup)({ ...signIn, expectedSub: state.identity.sub });
  if (provider === 'dropbox') dropboxSignedIn();
  useToken(result);
  // Every other Secure Box window of this browser can use the new token too.
  channel?.postMessage({ type: 'token', sub: state.identity.sub, accessToken: result.accessToken, expiresAt: result.expiresAt });
  toast(`Reconnected to ${providerName()}`);
}

/** Whether the cloud ended the access before its time was up, and didn't just let it run out. */
export const accessEndedEarly = () => Boolean(state.backend?.endedEarly?.());

/** Resolves when the cloud can be used. Asks to Reconnect (one click) when the sign-in ran out, or the cloud ended it. */
export async function ensureDrive() {
  if (driveFresh()) return;
  if (await refreshQuietly()) return;
  reconnecting ??= ask('reconnect', {
    provider: state.provider,
    ...reconnectWords(state.provider, accessEndedEarly()),
    company: companyName(),
  }).finally(() => {
    reconnecting = null;
  });
  const ok = await reconnecting;
  if (!ok) throw new GoogleError('cancelled', `${providerName()} is disconnected. Reconnect to continue.`);
}

/**
 * Runs `work` once the cloud can be used (ensureDrive). Its access can also turn out to be over only
 * then, when the cloud ended it before its time: that too asks to Reconnect, and `work` runs again
 * (what the cloud refused wasn't done). For what you've just asked for: an upload waits in its
 * panel instead, and a check in the background says nothing.
 */
export async function connected(work) {
  await ensureDrive();
  try {
    return await work();
  } catch (err) {
    if (err?.code !== 'expired') throw err;
    await reconnectAfterRefusal();
    return work();
  }
}

/**
 * ensureDrive, after the streaming worker was refused: it reads from the cloud by itself, so this
 * page may not know yet that the sign-in isn't taken any more. A small request of its own tells.
 */
export async function reconnectAfterRefusal() {
  if (driveFresh()) await state.backend.vaultRevision().catch(() => {});
  return ensureDrive();
}

// ===========================================================================
// Auto-lock
// ===========================================================================
let autoLockStarted = false;
let activityShared = 0;
let lastActivity = Date.now();

export const idleLimit = () => Math.max(1, Number(state.config?.autoLockMinutes) || 10) * 60_000;
export const sessionLimit = () => Math.min(12, Math.max(1, Number(state.config?.sessionHours) || 8)) * 3_600_000;
export const lastActive = () => lastActivity;

/** Activity in any Secure Box window keeps every window unlocked (shared at most every 15 s). */
export function noteActivity(at = Date.now()) {
  lastActivity = Math.max(lastActivity, Math.min(Date.now(), at));
  if (channel && state.unlocked && at - activityShared > 15_000) {
    activityShared = at;
    channel.postMessage({ type: 'activity', at });
  }
}

const mediaPlaying = () => [...document.querySelectorAll('video, audio')].some((m) => !m.paused);

export function startAutoLock() {
  if (autoLockStarted) return;
  autoLockStarted = true;
  lastActivity = Date.now();
  const touch = () => noteActivity();
  for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'input']) {
    document.addEventListener(type, touch, { capture: true, passive: true });
  }
  setInterval(checkAutoLock, 5000);
  // Microsoft: renew the hour-long access token in the background, before anything needs it.
  setInterval(() => {
    if (state.unlocked && state.auth?.provider === 'microsoft' && !driveFresh(10 * 60_000)) refreshQuietly();
  }, 60_000);
  window.addEventListener('pageshow', checkAutoLock);
  window.addEventListener('pagehide', leaveForCache);
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && leftForCache) location.replace(appAddress());
  });
  document.addEventListener('visibilitychange', () => {
    checkAutoLock();
    if (document.visibilityState === 'visible' && state.unlocked && Date.now() - state.lastSync > 60_000 && !document.querySelector('dialog[open]')) syncNow({ quiet: true });
  });
}

let leftForCache = false;

/**
 * The browser keeps this page in its back/forward cache (another page opened in this tab), where
 * nothing runs: neither Auto-lock nor a lock in another window would reach it. So it lets go of
 * the vault at once, as a closed window would (the other windows stay unlocked). Shown again, it
 * reloads, and opens as a new window does.
 */
function leaveForCache(event) {
  if (!event.persisted || !state.unlocked) return;
  leftForCache = true;
  state.unlocked = false;
  letGoOfDecrypted();
  letGoOfKeys();
  window.dispatchEvent(new Event('secure-box:left')); // main.jsx: the screen lets go too
}

/** This page's address, as a fresh start. */
const appAddress = () => `${location.pathname}${DEMO ? '?demo' : ''}`;

let checkingLock = false;
let lockWaits = false; // the session limit passed while work was under way (said once)

export async function checkAutoLock() {
  if (!state.unlocked || checkingLock) return;
  // The clock went back: times noted before count from now, or the vault would stay open until
  // the clock caught up with them.
  const now = Date.now();
  if (lastActivity > now) lastActivity = now;
  if (state.unlockedAt > now) state.unlockedAt = now;
  // Another window locked while this one was asleep or in the back/forward cache.
  if (lockedAt() > state.unlockedAt) return lock('other', { fromOtherWindow: true });
  // Work under way here, and playing media, count as activity (which keeps the other windows
  // unlocked too).
  if (holding(workHere()) || mediaPlaying()) noteActivity();
  const reason = Date.now() - lastActivity >= idleLimit() ? 'idle' : Date.now() - state.unlockedAt >= sessionLimit() ? 'expired' : null;
  if (!reason) return;
  checkingLock = true;
  try {
    // What's under way in any window finishes first: locking would stop it. Paused uploads and
    // unsaved changes don't hold the lock: they wait for you, and a vault must never stay open
    // for something that won't finish by itself.
    const work = await workUnderWay();
    if (!state.unlocked) return;
    if (holding(work)) {
      if (reason === 'expired' && !lockWaits) {
        lockWaits = true;
        const { list, one } = underWayText(work);
        toast(`Your session is over. Secure Box locks once ${list} ${one ? 'has' : 'have'} finished.`);
      }
      return;
    }
    lock(reason);
  } finally {
    checkingLock = false;
  }
}

const DEVICE_WORK = { backup: 'backing up your vault on this device', restore: 'restoring a backup on this device', delete: 'deleting your vault on this device' };
const nothingUnderWay = () => ({ uploads: 0, paused: 0, downloads: 0, tasks: [], unsaved: [], unsavedNew: [] });

/**
 * What this window has under way that a lock would cut short: { uploads, paused, downloads,
 * tasks, unsaved, unsavedNew }. `tasks` says in words what else is under way ("moving your
 * vault", "encrypting 3 files", "saving “GitHub”"). Paused uploads (they wait for Reconnect) and
 * what isn't saved wait for you: Lock asks about them, but Auto-lock doesn't wait for them.
 * `unsaved` names what has changes that aren't saved (a text file, an item); `unsavedNew`, new
 * items that aren't saved, including ones about to be (waiting for Reconnect, say). The other
 * windows hear it too (windows.js), since a lock locks them all.
 */
export function workHere() {
  if (!state.unlocked) return nothingUnderWay();
  const tasks = [];
  if (state.moving) tasks.push(state.moving === 'copy' ? 'copying your vault' : 'moving your vault');
  if (DEVICE_WORK[state.device.doing]) tasks.push(DEVICE_WORK[state.device.doing]);
  const tool = tools.underWay();
  if (tool) tasks.push(tool);
  if (workCount('export')) tasks.push('exporting your passwords');
  if (workCount('import')) tasks.push('importing passwords');
  // Items (passwords.js): the ones being written to the vault are under way; the rest of the ones
  // saved here that the vault doesn't have yet aren't saved.
  const writing = new Set(workWhat('save')); // their ids
  const drafts = [...state.drafts.values()];
  const saving = drafts.filter((draft) => writing.has(draft.item.id)).map((draft) => `“${draft.item.title}”`);
  if (saving.length) tasks.push(`saving ${listOf(saving)}`);
  const deleting = workWhat('delete');
  if (deleting.length) tasks.push(`deleting ${listOf(deleting)}`);
  const waiting = drafts.filter((draft) => !writing.has(draft.item.id));
  return {
    uploads: files.runningCount(),
    paused: files.pausedCount(),
    downloads: workCount('download'),
    tasks,
    unsaved: [...(editingDirty() ? [editingName()] : []), ...waiting.filter((draft) => draft.saved).map((draft) => draft.item.title)],
    unsavedNew: waiting.filter((draft) => !draft.saved).map((draft) => draft.item.title),
  };
}

/** How much under way keeps Secure Box unlocked: everything but paused uploads and unsaved changes. */
const holding = (work) => work.uploads + work.downloads + work.tasks.length;

/**
 * What's under way in every Secure Box window of this browser (they lock together), with the
 * downloads the streaming worker is serving.
 */
export async function workUnderWay() {
  const { downloads, windows } = await streamsBusy();
  const all = [workHere(), ...(await busyElsewhere(windows))];
  const sum = (key) => all.reduce((n, work) => n + work[key], 0);
  return {
    uploads: sum('uploads'),
    paused: sum('paused'),
    downloads: downloads + sum('downloads'),
    tasks: [...new Set(all.flatMap((work) => work.tasks))],
    unsaved: [...new Set(all.flatMap((work) => work.unsaved))],
    unsavedNew: [...new Set(all.flatMap((work) => work.unsavedNew))],
  };
}

const strings = (list) => (Array.isArray(list) ? list.filter((s) => typeof s === 'string') : []);

/**
 * What the other Secure Box windows of this browser have under way (workHere, from each). Each
 * answers at once: this is done when all `expected` have (the streaming worker counts them), or
 * after `wait` ms when it can't tell how many there are or one is asleep.
 */
function busyElsewhere(expected = null, wait = 300) {
  const found = [];
  if (!channel || expected === 0) return Promise.resolve(found);
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      channel.removeEventListener('message', onMessage);
      resolve(found);
    };
    const onMessage = ({ data }) => {
      if (data?.type !== 'busy' || data.id !== id) return;
      found.push({ uploads: Number(data.uploads) || 0, paused: Number(data.paused) || 0, downloads: Number(data.downloads) || 0, tasks: strings(data.tasks), unsaved: strings(data.unsaved), unsavedNew: strings(data.unsavedNew) });
      if (found.length === expected) done();
    };
    const timer = setTimeout(done, wait);
    channel.addEventListener('message', onMessage);
    channel.postMessage({ type: 'busy?', id });
  });
}

export const counted = (n, one, many) => (n ? `${n} ${n === 1 ? one : many}` : '');
/** "a", "a and b", "a, b and c" (or with another `word` before the last). */
export const listOf = (parts, word = 'and') => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} ${word} ${parts[parts.length - 1]}`);

/**
 * What's under way, in words ("2 uploads and moving your vault"), and whether it's one thing.
 * `paused`: paused uploads are named too (Lock stops them; Auto-lock doesn't wait for them).
 */
function underWayText(work, { paused = false } = {}) {
  const uploads = work.uploads + (paused ? work.paused : 0);
  const parts = [counted(uploads, 'upload', 'uploads'), counted(work.downloads, 'download', 'downloads'), ...work.tasks].filter(Boolean);
  return { list: listOf(parts), one: parts.length === 1 && uploads + work.downloads <= 1 };
}

/**
 * What isn't saved, in words ("“Dropbox” and your changes to “notes.txt”"): `added` names new
 * things, `changed` the ones with changes. `one`: it's a single new thing (it "isn't" saved).
 */
export function notSavedWords(added, changed) {
  const quoted = (names) => names.map((name) => `“${name}”`);
  const text = listOf([...quoted(added), ...(changed.length ? [`your changes to ${listOf(quoted(changed))}`] : [])]);
  return { text: text && `${text[0].toUpperCase()}${text.slice(1)}`, one: added.length === 1 && !changed.length };
}

/** Lock (button, menu): asks first when locking would stop something, in any window, since nothing asks after. */
export async function lockWhenAsked() {
  const work = await workUnderWay();
  const { list, one } = underWayText(work, { paused: true });
  const notSaved = notSavedWords(work.unsavedNew, work.unsaved);
  if (list || notSaved.text) {
    const ok = await confirmDialog({
      title: 'Lock now?',
      message: [
        notSaved.text && `${notSaved.text} ${notSaved.one ? 'isn’t' : 'aren’t'} saved, and locking discards ${notSaved.one ? 'it' : 'them'}.`,
        list && `${list[0].toUpperCase()}${list.slice(1)} ${one ? 'hasn’t' : 'haven’t'} finished. Locking now stops ${one ? 'it' : 'them'}.`,
      ]
        .filter(Boolean)
        .join(' '),
      confirmLabel: 'Lock anyway',
      danger: true,
    });
    if (!ok) return;
  }
  lock('manual');
}

/**
 * Locks this window, and every other Secure Box window of this browser with it (they share one
 * session). `fromOtherWindow` marks a lock that another window started.
 *
 * It takes effect at once: before anything is waited for, the vault leaves the screen and this
 * page's memory, the streaming worker drops its keys and stops decrypting, and a copied password
 * leaves the clipboard (at the click on Lock, or else at the next click: wipeClipboard). Only a
 * save still on its way keeps the vault and its key, for up to 4
 * seconds, so a change isn't lost. Then the page reloads, which drops whatever is left.
 */
export async function lock(reason = 'manual', { fromOtherWindow = false } = {}) {
  if (reason !== 'manual' && !state.unlocked) return;
  const wasUnlocked = state.unlocked;
  state.unlocked = false;
  if (wasUnlocked && !fromOtherWindow) {
    rememberLock();
    channel?.postMessage({ type: 'lock', reason });
  }
  const told = Promise.all([lockStreams(), wipeClipboard()]);
  letGoOfDecrypted();
  // Uploads whose encrypted copies are stored go into the vault first, so none is left behind.
  const waiting = files.saveWaiting().catch(() => {});
  if (reason === 'manual' || fromOtherWindow) await Promise.race([Promise.all([saveChain, waiting]), pause(4000)]);
  await Promise.race([told, pause(1000)]);
  // Uploads that hadn't finished stop with the page: the unlock card says so ("idle:2").
  const kind = reason === 'manual' && fromOtherWindow ? 'other' : reason;
  const stopped = files.unfinishedCount();
  setLockReason(stopped ? `${kind}:${stopped}` : kind);
  letGoOfKeys();
  location.replace(appAddress());
}

/**
 * A lock's first step, before anything is waited for: the vault leaves the screen (which shows
 * "Loading…", as the page does when it reloads), and the page lets go of everything decrypted
 * but what a save on its way needs: open files and thumbnails, downloads handed to the browser,
 * what Encrypt & decrypt holds, dialogs and messages, and the workers reading documents.
 */
function letGoOfDecrypted() {
  state.locking = true;
  dismissDialogs();
  toasts.set([]);
  closeViewer({ fromHistory: true });
  files.reset();
  tools.clear();
  stopWorkers();
  revokeDownloads();
  window.dispatchEvent(new Event('secure-box:locking'));
  Object.assign(state, { section: 'vault', gate: { panel: 'loading' }, selectedId: null, query: '', chosen: new Set(), chosenAnchor: null, revealed: new Set(), pending: new Map(), drafts: new Map(), pendingKit: null });
  publish();
}

/** A lock's last step: the master keys' bytes are wiped, and the vault, its key and the cloud's sign-in let go. */
function letGoOfKeys() {
  for (const { master } of state.masters.values()) wipe(master?.key);
  wipe(state.master?.key);
  Object.assign(state, { master: null, masters: new Map(), cipher: null, vault: null, loaded: null, backend: null, auth: null, auths: {} });
}
