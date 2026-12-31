/**
 * The vault kept only on this device: making and opening it (in a folder you choose; in the
 * experimental build also in this browser's own storage, experiments.js), backups, moving it,
 * deleting it, and what happens when its folder goes missing.
 */
import { isNewer, parseKeyring, verifyRevision } from '../core/keyring.js';
import { BROWSER_VAULT } from '../experiments.js';
import { allowFolder, BROWSER_GONE, createLocalBackend, findLocalVaults, folderWindowFailed, forgetFolder, holdsVault, isFilesFolder, LocalError, localSupport, readBackup, vaultIn } from '../core/localstore.js';
import { whyOf } from '../core/failure.js';
import { formatBytes } from '../core/filetypes.js';
import { parseEnvelope } from '../core/vault.js';
import { runTask } from '../workers/pool.js';
import { ask, confirmDialog, toast } from './bridge.js';
import { commit, counted, lock, saveChain, vaultGone } from './cloud.js';
import { tellFailed } from './explain.js';
import { files, noteCopy } from './files.js';
import { downloadFile, pickFiles } from './io.js';
import * as memory from './memory.js';
import { deviceUnavailable, folderPath, isDevice } from './places.js';
import { DEMO, publish, state } from './store.js';
import { copiesBack } from './thumbs.js';
import { channel } from './windows.js';
import { keepKeyring, openAccount, setGateError, showError, showPanel, showWelcome, showWorking, spreadKeyring, streamingReady } from './vaults.js';

export const notifyVaultChanged = () => channel?.postMessage({ type: 'vault-changed', provider: 'local', kid: state.master?.kid });

/**
 * A backend for a vault on this device, wired to the session: other windows hear of each save,
 * and the open vault found deleted outside Secure Box is reported once (gone.js). One that isn't
 * open (being switched to, or moved to) says so where it was being opened instead: the open
 * vault, a cloud say, is fine, and the dialog for it would say otherwise.
 */
export const deviceBackend = (options) => {
  const backend = createLocalBackend({ demo: DEMO, notify: notifyVaultChanged, onGone: (err) => (state.backend === backend ? vaultGone(err) : undefined), ...options });
  return backend;
};

/** Chrome won't let a site use Documents, Desktop or Downloads themselves, only folders inside them (#9). */
export const FOLDER_HINT = 'Choose a folder inside Documents, or make one in the picker (for example “Vaults”). Browsers don’t allow Documents, Desktop or Downloads themselves.';

/** The one thing to mind with a folder another app syncs, for where a vault's folder is chosen. */
export const SYNC_HINT = 'A folder that syncs is fine too. Just don’t change your vault on two devices at once, or a change can go missing.';

/**
 * Whether the open vault still has to say what to mind when its folder syncs: once in this browser,
 * until OK. Any folder is fine, one another app syncs too, but when two devices save before it has,
 * that app keeps only one of the two files, or puts the other one aside under another name or out
 * of sight.
 */
export const syncNote = () => isDevice() && state.backend.where === 'folder' && !state.device.syncNoteOk && !memory.syncNoteSeen();

/** The note's OK. It stays away for this visit even where the browser keeps nothing. */
export function closeSyncNote() {
  memory.noteSyncNoteSeen();
  setDevice({ syncNoteOk: true });
}

/**
 * The folder picker, opening in Documents. Resolves null when cancelled; throws why, in words, when it
 * didn't open, or that folder can't be used. `another`: a folder that has a vault already won't do.
 */
export async function pickVaultFolder({ another = false } = {}) {
  let handle;
  try {
    handle = await window.showDirectoryPicker({ id: 'secure-box-local', mode: 'readwrite', startIn: 'documents' });
  } catch (err) {
    if (err.name === 'AbortError') return null;
    console.error(err);
    throw folderWindowFailed(err);
  }
  if (await isFilesFolder(handle)) throw Object.assign(new Error(`“${handle.name}” is where a vault keeps its files. ${another ? 'Choose another folder.' : 'Choose the folder it’s in, or another one.'}`), { code: 'same-folder' });
  return handle;
}

/** The same from a card, which says itself why it didn't open (null then too). */
async function pickFolderAtGate() {
  setGateError('');
  return pickVaultFolder().catch((err) => void setGateError(err.message));
}

/**
 * Asks for a folder to keep a vault on this device in: says what it's for first, so the picker
 * opens on a click of its own (browsers open one only right after a click). Null when cancelled.
 * `another`: as pickVaultFolder has it.
 */
export async function chooseVaultFolder({ title = 'Choose a folder for your vault', text = 'Your vault on this device is kept there as ordinary encrypted files you can see, copy and back up.', another = false } = {}) {
  const ok = await confirmDialog({ title, message: `${text} ${FOLDER_HINT}`, confirmLabel: 'Choose folder…' });
  return ok ? pickVaultFolder({ another }) : null;
}

const placeOf = (backend) => (backend.where === 'folder' ? folderPath(backend.name) : 'this browser');

const setDevice = (patch) => {
  state.device = { ...state.device, ...patch };
  publish();
};

// ===========================================================================
// From the Vault tab
// ===========================================================================
/**
 * Opens this device's vault (the one used last), or offers to make one. With `quiet`, it only
 * opens one that exists, and says whether it did.
 */
export async function openDeviceVault({ quiet = false } = {}) {
  const support = localSupport();
  if (BROWSER_VAULT && support.browser && support.ios && !support.standalone) {
    if (!quiet) {
      state.provider = 'local';
      showPanel('device-ios');
    }
    return false;
  }
  const unavailable = deviceUnavailable();
  if (unavailable) {
    if (!quiet) showError({ title: DEMO ? 'Not in the demo' : 'Not in this browser', message: unavailable, action: 'show-welcome', actionLabel: 'Back' });
    return false;
  }
  const vaults = await findLocalVaults({ demo: DEMO });
  const last = memory.deviceChoice();
  // The vault this device used isn't here any more: say so, rather than offer a new one.
  if (last && !vaults.some((v) => v.kid === last.kid && v.where === last.where)) {
    showMissingDevice(BROWSER_VAULT && last.where === 'browser' ? BROWSER_GONE : 'Secure Box lost track of the folder that holds your vault on this device.', last.where);
    return true;
  }
  const pick = vaults.find((v) => v.kid === last?.kid && v.where === last?.where) || vaults.find((v) => v.where === 'browser') || vaults[0];
  if (!pick) {
    if (quiet) return false;
    showDeviceNew();
    return true;
  }
  state.provider = 'local';
  if (pick.where === 'folder' && !pick.ready) {
    state.devicePick = pick;
    showPanel('device-allow', { name: pick.name });
    return true;
  }
  await useDeviceVault(pick);
  return true;
}

export function showDeviceNew(error = '') {
  state.provider = 'local';
  state.backend = null;
  showPanel('device-new', { folderOk: localSupport().folder && !DEMO, browserOk: localSupport().browser, error });
}

/**
 * A vault this device had is gone, deleted or moved outside Secure Box: what happened, and the
 * ways on (the vault-missing card): try again once it's put back, find its folder, restore a
 * backup, or start over without it.
 */
export function showMissingDevice(message, where = state.backend?.where || memory.deviceChoice()?.where || 'folder') {
  state.provider = 'local';
  const kid = state.backend?.kid || memory.deviceChoice()?.kid || '';
  showPanel('vault-missing', { kind: BROWSER_VAULT && where === 'browser' ? 'browser' : 'folder', message, kid, backupAt: kid ? memory.backupAt(kid) : 0 });
}

/** Vault-missing card → Start over: Secure Box forgets the missing vault, then opens another here or offers a new one. */
export async function startOverDevice() {
  const kid = state.gate.kid;
  if (kid) await forgetDeletedDevice(kid);
  state.backend = null;
  await openDeviceVault();
}

/** Opens (or prepares to create) this device's vault, ready for its unlock or create card. */
export async function useDeviceVault({ where, handle = null, kid = null }) {
  state.auth = null;
  state.provider = 'local';
  state.backend = deviceBackend({ where, handle, kid, existing: Boolean(kid) });
  state.identity = state.backend.identity;
  memory.rememberProvider('local');
  publish();
  await streamingReady();
  await openAccount();
}

export async function createDeviceVault(where) {
  const support = localSupport();
  // Without the browser's own storage (the production app), a folder is the only place.
  const inBrowser = BROWSER_VAULT && support.browser;
  const inFolder = (where === 'folder' || !inBrowser) && support.folder && !DEMO;
  if (!inFolder && !inBrowser) return showDeviceNew(deviceUnavailable());
  let handle = null;
  if (inFolder) {
    handle = await pickFolderAtGate();
    if (!handle) return;
    // The card says what to mind when the folder syncs, so a new vault needn't say it again. One
    // that's in the folder already does: another device may be using it.
    if (!(await vaultIn(handle))) memory.noteSyncNoteSeen();
  } else if (BROWSER_VAULT) {
    navigator.storage?.persist?.().catch(() => {}); // ask the browser to keep it (Firefox asks the person)
  }
  await useDeviceVault({ where: inFolder ? 'folder' : 'browser', handle });
}

export async function allowDeviceFolder() {
  const pick = state.devicePick;
  if (!pick) return showWelcome();
  // A folder that's gone can't be allowed: opening it then says what happened.
  setGateError('');
  let refused = 'Secure Box wasn’t allowed to open the folder.';
  const allowed = await allowFolder(pick.handle).catch((err) => {
    if (err.name === 'NotFoundError') return 'gone';
    if (err.why) refused = err.message;
    else console.error(err);
    return false;
  });
  if (!allowed) return setGateError(refused);
  await useDeviceVault(pick);
}

export async function forgetDeviceFolderAtGate() {
  const pick = state.devicePick;
  if (pick) {
    await forgetFolder(pick.kid, { demo: DEMO });
    memory.forgetDeviceChoice(pick.kid);
  }
  state.devicePick = null;
  showWelcome({ message: `Secure Box forgot ${pick ? folderPath(pick.name) : 'the folder'}. Its encrypted files are still there.` });
}

/** What a vault can be restored from: a backup, or its folder as a cloud's website downloads it (maybe several ZIP files). */
const pickRestore = () => pickFiles({ accept: '.zip,application/zip', multiple: true });

/**
 * Whether this device has the vault `kid`. One whose folder is gone, or holds it no more, doesn't
 * count: a backup is how it comes back.
 */
async function hasVault(kid) {
  const known = (await findLocalVaults({ demo: DEMO })).find((v) => v.kid === kid);
  if (!known || known.where !== 'folder' || !known.ready) return Boolean(known); // (not ready: the browser asks first, and opening it says what's there)
  const there = await vaultIn(known.handle);
  return there ? there === kid : holdsVault(known.handle);
}

/**
 * Where a vault restored from a backup goes on this device: the browser's own storage where that
 * experiment is on, else a folder you choose. Resolves { where, handle, backend }, or null when
 * no folder was chosen.
 */
async function restorePlace(kid) {
  if (BROWSER_VAULT && localSupport().browser) return { where: 'browser', handle: null, backend: createLocalBackend({ where: 'browser', kid, demo: DEMO }) };
  const unavailable = deviceUnavailable();
  if (unavailable) throw new Error(unavailable);
  const handle = await chooseVaultFolder({ title: 'Where should the restored vault go?', text: 'Choose a folder for it on this device: it’s kept there as ordinary encrypted files you can see, copy and back up.', another: true });
  if (!handle) return null;
  if (await holdsVault(handle)) throw new Error(`“${handle.name}” holds a vault already. Choose another folder.`);
  return { where: 'folder', handle, backend: createLocalBackend({ where: 'folder', handle, demo: DEMO }) };
}

/**
 * Copies every encrypted copy `backup` has into `backend`, except those there already, saying how
 * far it got with `say(percent)`; `added(name)` hears of each one that's there now. Resolves with
 * how many are damaged in the backup, and so are left out.
 */
async function restoreCopies(backend, backup, say, added = () => {}) {
  const there = await backend.listBlobs();
  const names = backup.names().filter((name) => there.get(name)?.size !== backup.blob(name).size);
  const total = names.reduce((n, name) => n + backup.blob(name).size, 0) || 1;
  let done = 0;
  let shown = -1;
  let damaged = 0;
  for (const name of names) {
    const how = await backend.restoreBlob(backup, name, (n) => {
      done += n;
      const percent = Math.min(100, Math.floor((done / total) * 100));
      if (percent !== shown) say((shown = percent));
    });
    if (how === 'restored') added(name);
    else if (how === 'damaged') damaged++;
  }
  return damaged;
}

/**
 * Makes `backend`'s vault, where there's none, from `backup`: its encrypted copies first and the
 * vault itself last, so one that stopped halfway never passes for a whole one. What was copied by
 * then goes again. Resolves with how many copies are damaged in the backup.
 */
async function restoreInto(backend, backup, say) {
  const added = [];
  try {
    await backend.root(true);
    const damaged = await restoreCopies(backend, backup, say, (name) => added.push(name));
    await backend.create({ keyringText: backup.keyring, vaultText: backup.vault, kid: backup.manifest.kid });
    return damaged;
  } catch (err) {
    for (const name of added) await backend.trash(name).catch(() => {});
    await backend.dropIfEmpty().catch(() => {});
    throw err;
  }
}

/** What was chosen to restore from, in words. */
const sourceOf = (backup, picked) => (backup.from !== 'download' ? 'that backup' : picked.length > 1 ? 'those ZIP files' : 'that ZIP file');
/** …and that it's of another vault, so it can't do what was asked (`cant`). */
const anothersNote = (backup, picked, cant) => {
  const source = sourceOf(backup, picked);
  return `${source.charAt(0).toUpperCase()}${source.slice(1)} ${backup.from === 'download' && picked.length > 1 ? 'are' : 'is'} of another vault, which has its own master key, so it can’t ${cant}.`;
};
const damagedNote = (n, source) => (!n ? '' : n === 1 ? `One file won’t open: its encrypted copy in ${source} is damaged.` : `${n} files won’t open: their encrypted copies in ${source} are damaged.`);

/**
 * Vault tab → This device → Restore a backup: makes this device's vault from a backup, or from a
 * vault's folder downloaded from Google Drive, OneDrive or Dropbox (the way back when Secure Box
 * can't see it there any more).
 */
export async function restoreDeviceFromGate() {
  const { panel, ...card } = state.gate || {}; // where it was chosen, to go back to when it can't be done
  const picked = await pickRestore();
  if (!picked.length) return;
  try {
    const backup = await readBackup(picked);
    const { kid } = backup.manifest;
    if (await hasVault(kid)) {
      // A download can be of another vault with the same master key (one in a cloud): it's added to that one here.
      throw new Error(
        backup.from === 'download'
          ? `This device already has a vault with the same master key. Open it, then use ⋯ → Restore a backup… there to add what’s in ${sourceOf(backup, picked)}.`
          : 'This device already has that vault. Open it, then use ⋯ → Restore a backup… to add what’s missing.',
      );
    }
    const place = await restorePlace(kid);
    if (!place) return;
    showWorking('Restoring your vault…');
    const damaged = await restoreInto(place.backend, backup, (percent) => showWorking(`Restoring your vault… ${percent}%`));
    await useDeviceVault({ where: place.where, handle: place.handle, kid });
    const said = backup.from === 'download' ? 'Restored on this device. Unlock it with your master password. If it’s from your cloud, ⋯ → Move or copy this vault… can put it back there.' : 'Restored. Unlock it with your master password.';
    if (damaged) toast(`${said} ${damagedNote(damaged, sourceOf(backup, picked))}`, 'error');
    else toast(said);
  } catch (err) {
    if (panel === 'vault-missing') showPanel(panel, { ...card, error: err.message });
    else showDeviceNew(err.message);
  }
}

/**
 * Problem card for a damaged vault file on this device → Restore a backup: the backup's vault
 * file (the same vault, so the same master key) takes the damaged one's place, with its key ring
 * when that's damaged too, and encrypted files the backup has that are missing here come back.
 */
export async function restoreDamagedDevice() {
  if (!isDevice()) return;
  const backend = state.backend;
  const picked = await pickRestore();
  if (!picked.length) return;
  const again = (message) =>
    showError({ title: 'Your vault file is damaged', message, action: 'device-restore-damaged', actionLabel: 'Restore a backup…', again: true, deletable: true });
  let back = false; // the vault file is: what's still missing then is some of its encrypted copies
  try {
    const backup = await readBackup(picked);
    if (backend.kid && backup.manifest.kid !== backend.kid) return again(`${anothersNote(backup, picked, 'take this one’s place')} Choose a backup of this vault.`);
    showWorking('Restoring your vault…');
    const { keyring } = await backend.load().catch(() => ({ keyring: null }));
    let keyringOk = false;
    try {
      keyringOk = Boolean(keyring && parseKeyring(keyring));
    } catch {
      /* damaged too: the backup's goes in its place */
    }
    if (!keyringOk && backup.keyring) await backend.saveKeyring(backup.keyring);
    await backend.writeVault(backup.vault, await backend.vaultRevision());
    back = true;
    const damaged = await restoreCopies(backend, backup, (percent) => showWorking(`Restoring your vault… ${percent}%`));
    const said = `Restored from ${sourceOf(backup, picked)}. Unlock it with your master password.`;
    if (damaged) toast(`${said} ${damagedNote(damaged, sourceOf(backup, picked))}`, 'error');
    else toast(said);
  } catch (err) {
    if (!back) return again(`Couldn’t restore it: ${err.message}`);
    toast(`Your vault is back, but not all of its encrypted copies. ${whyOf(err)}. For the rest, unlock it, then choose ⋯ → Restore a backup… again.`, 'error');
  }
  await openAccount();
}

/** Problem card → Allow it again: the browser took back the permission to use the vault's folder. */
export async function allowDeviceAgain() {
  const backend = state.backend;
  if (!isDevice() || !backend?.allowAgain) return openDeviceVault();
  let refused = `The browser didn’t allow Secure Box to use “${backend.name}”. Choose Allow it again to be asked again.`;
  const allowed = await backend.allowAgain().catch((err) => {
    if (err.why) refused = err.message;
    return false;
  });
  if (!allowed) return showError({ title: 'Can’t open your vault right now', message: refused, action: 'device-allow-again', actionLabel: 'Allow it again' });
  await openAccount();
}

const OTHERS_STAY = 'Your vaults in the cloud aren’t affected.';

/** Recovery or problem card → Delete this vault: for a vault on this device that can't be opened any more. */
export async function deleteDeviceAtGate() {
  if (!isDevice()) return;
  const { backend } = state;
  const { kid } = backend;
  const ok = await confirmDialog({
    title: 'Delete the vault on this device?',
    message: `This deletes its passwords and files from ${placeOf(backend)} for good, without opening it.${backend.where === 'folder' ? ' Anything else in that folder stays.' : ''} ${OTHERS_STAY}`,
    confirmLabel: 'Delete vault',
    danger: true,
  });
  if (!ok) return;
  try {
    await backend.removeAll();
  } catch (err) {
    showError({ title: 'Couldn’t delete it', message: err.message, deletable: true });
    return;
  }
  await forgetDeletedDevice(kid);
  channel?.postMessage({ type: 'lock', reason: 'deleted' }); // a window that still had it open
  showWelcome({ message: 'Your vault on this device was deleted.' });
}

/**
 * Switching to this device's vault (or moving one there) found it gone, deleted or moved outside
 * Secure Box: what happened, and the ways on. `err` carries `kid` and `where` (browser or
 * folder). With `moving`, the vault being moved can take its place. Resolves true once this
 * device has a vault to open (or room for one) again, false if it's left as it is.
 */
export async function deviceVaultGone(err, { moving = false } = {}) {
  const { kid = '', where = 'browser' } = err;
  const findable = where === 'folder' && localSupport().folder && !DEMO;
  const choice = await ask('choose', {
    title: 'Your vault on this device is gone',
    message: moving
      ? `${err.message} Your vault can go there instead${findable ? ', or find the folder if it was moved' : ''}.`
      : `${err.message} You can set up a new, empty vault on this device${findable ? ', restore one from a backup, or find its folder if it was moved' : ' or restore one from a backup'}.`,
    choices: [
      ...(findable ? [{ id: 'find', label: 'Find the folder…' }] : []),
      ...(moving ? [] : [{ id: 'restore', label: 'Restore a backup…' }]),
      { id: 'new', label: moving ? 'Put it there instead' : 'Set up a new vault', primary: true },
    ],
  });
  if (!choice) return false;
  if (choice === 'find') return findDeviceFolder(kid);
  if (choice === 'restore') return restoreDeviceHere(kid);
  if (kid) await forgetDeletedDevice(kid);
  return true;
}

/** Choose the folder a vault on this device was moved to. Resolves true once it's found there. */
async function findDeviceFolder(missingKid) {
  const handle = await pickVaultFolder();
  if (!handle) return false;
  const kid = await vaultIn(handle);
  if (!kid) throw new Error(`“${handle.name}” doesn’t hold a Secure Box vault. Choose the folder that does.`);
  if (missingKid && kid !== missingKid) await forgetDeletedDevice(missingKid); // another vault: the missing one is let go
  await deviceBackend({ where: 'folder', handle, kid, existing: true }).load(); // remembers the folder where it is now
  memory.rememberDeviceChoice({ kid, where: 'folder' });
  return true;
}

/** A backup (or a cloud's folder download) restored as this device's vault (restorePlace). Resolves true once it's there. */
async function restoreDeviceHere(missingKid) {
  const picked = await pickRestore();
  if (!picked.length) return false;
  const backup = await readBackup(picked);
  const { kid } = backup.manifest;
  if (await hasVault(kid)) throw new Error(`This device already has the vault in ${sourceOf(backup, picked)}.`);
  const place = await restorePlace(kid);
  if (!place) return false;
  toast('Restoring your vault on this device…');
  const damaged = await restoreInto(place.backend, backup, () => {});
  if (damaged) toast(damagedNote(damaged, sourceOf(backup, picked)), 'error');
  if (missingKid && missingKid !== kid) await forgetDeletedDevice(missingKid);
  memory.rememberDeviceChoice({ kid, where: place.where });
  return true;
}

/** Missing-vault card → Find the folder: the vault's folder was moved or renamed outside Secure Box. */
export async function relocateDevice() {
  const handle = await pickFolderAtGate();
  if (!handle) return;
  const kid = await vaultIn(handle);
  if (!kid) {
    return showError({
      title: 'No vault in that folder',
      message: `“${handle.name}” doesn’t hold a Secure Box vault. Choose the folder that does, or let Secure Box forget the missing one.`,
      action: 'device-relocate',
      actionLabel: 'Find the folder…',
      forgettable: true,
    });
  }
  await useDeviceVault({ where: 'folder', handle, kid }); // remembers the folder where it is now
}

/** Missing-vault card → Forget it: the vault on this device is gone for good. */
export async function forgetGoneDevice() {
  const kid = state.backend?.kid;
  if (kid) await forgetDeletedDevice(kid);
  showWelcome({ message: 'Secure Box forgot the missing vault on this device.' });
}

/** What this browser remembers about a deleted vault on this device: its folder, the choice of it, its last backup. */
export async function forgetDeletedDevice(kid) {
  await forgetFolder(kid, { demo: DEMO });
  memory.forgetDeviceChoice(kid);
  memory.forgetBackup(kid);
}

// ===========================================================================
// While unlocked: switching to it, its status bar, backups, moving, deleting
// ===========================================================================
/**
 * This device's vault for the open session: the one with the open key ring, else one with a key
 * ring open this session, else the one used last (if it has its own key ring, switching asks for
 * its password). Only when there's none at all is a new one made, after asking where.
 */
export async function deviceBackendForSession() {
  const support = localSupport();
  if (BROWSER_VAULT && support.browser && support.ios && !support.standalone) {
    await confirmDialog({
      title: 'Use the Home Screen app',
      message: 'On iPhone and iPad, keep a vault on this device only in the Secure Box app on your Home Screen: Safari deletes the data of websites you haven’t opened for 7 days. Tap Share → Add to Home Screen, then open Secure Box from there.',
      confirmLabel: 'OK',
    });
    return null;
  }
  const unavailable = deviceUnavailable();
  if (unavailable) throw new Error(unavailable);
  const vaults = await findLocalVaults({ demo: DEMO });
  const remembered = memory.deviceChoice();
  let pick =
    vaults.find((v) => v.kid === state.master.kid) ||
    vaults.find((v) => state.masters.has(v.kid)) ||
    vaults.find((v) => v.kid === remembered?.kid) ||
    vaults[0];
  // The vault this device had is gone (this site's data cleared, or its folder forgotten): say so,
  // rather than quietly make a new, empty one in its place.
  if (!pick && remembered) {
    throw Object.assign(new LocalError('gone', BROWSER_VAULT && remembered.where === 'browser' ? BROWSER_GONE : 'Secure Box lost track of the folder that held your vault on this device.'), remembered);
  }
  const found = Boolean(pick);
  if (!pick) {
    const choice = await chooseDeviceWhere();
    if (!choice) return null;
    // A folder chosen now: the vault that may be in it says its own key id, and a new one gets the open vault's.
    pick = { kid: choice.where === 'folder' ? null : state.master.kid, ...choice, ready: true };
  }
  if (pick.where === 'folder' && !pick.ready && !(await allowFolder(pick.handle))) throw new Error('Secure Box wasn’t allowed to open the folder.');
  return deviceBackend({ where: pick.where, handle: pick.handle || null, kid: pick.kid, existing: found });
}

/**
 * Where a vault on this device goes: a folder (Chrome and Edge on computers, Chrome on Android),
 * or, where that experiment is on, the browser's storage. With `moving` (where it is now),
 * where it moves to.
 */
export async function chooseDeviceWhere({ moving = null } = {}) {
  const support = localSupport();
  const folderOk = support.folder && !DEMO;
  if (!BROWSER_VAULT || !support.browser) {
    // The production app: a folder you choose is the only place on this device.
    if (!folderOk) throw new Error(deviceUnavailable());
    const handle = await chooseVaultFolder(
      moving ? { title: 'Choose another folder', text: 'Your vault goes there exactly as it is, still encrypted.', another: true } : undefined, // (whether it moves or is copied comes next)
    );
    return handle ? { where: 'folder', handle } : null;
  }
  if (!moving && !folderOk) return { where: 'browser' };
  const where = await ask('deviceWhere', { moving, folderOk, folderName: moving === 'folder' ? state.backend?.name : '' });
  if (!where) return null;
  if (where === 'folder') {
    const handle = await pickVaultFolder({ another: Boolean(moving) });
    return handle ? { where: 'folder', handle } : null;
  }
  navigator.storage?.persist?.().catch(() => {}); // ask the browser to keep it (Firefox asks the person)
  return { where: 'browser' };
}

/** The bar under the tabs: re-checks whether the browser protects this vault, quietly. */
export function refreshDeviceStatus() {
  if (!state.unlocked || !isDevice()) return;
  const backend = state.backend;
  backend
    .protection()
    .then((protection) => {
      if (protection !== state.device.protection && state.backend === backend) setDevice({ protection });
    })
    .catch(() => {});
}

/** When this device's vault was last backed up, and whether that's long ago. */
export function backupState() {
  if (!BROWSER_VAULT || !isDevice() || state.backend.where !== 'browser') return null;
  const at = memory.backupAt(state.master.kid);
  const changed = Number(String(state.rev || '').split(':')[0]) || 0; // when the vault was last saved
  const stale = !at || (changed > at + 5000 && Date.now() - at > 7 * 86_400_000);
  return { at, stale, empty: !(state.vault.items.length || state.vault.files.length) };
}

export async function protectDevice() {
  const granted = await state.backend.protect();
  setDevice({ protection: await state.backend.protection() });
  if (granted) toast('Protected: the browser won’t clear this vault by itself');
  else toast('The browser said no. Installing Secure Box as an app (Install app, or Add to Home Screen) usually changes that.', 'error');
}

const busyText = (label) => (p) => setDevice({ busy: `${label}… ${Math.floor(p * 100)}%` });

const UNDER_WAY = { backup: 'Your vault is being backed up', restore: 'A backup is being restored', delete: 'Your vault is being deleted' };
/** Whether this device's vault is being backed up, restored into or deleted: the next thing waits for that, and this says so. */
function deviceBusy() {
  if (!state.device.doing) return false;
  toast(`${UNDER_WAY[state.device.doing]}: try again once that’s done.`, 'error');
  return true;
}

export async function backupDevice() {
  if (!isDevice() || deviceBusy()) return;
  const { kid } = state.master;
  let backup;
  try {
    setDevice({ busy: 'Backing up…', doing: 'backup' });
    // Packing checksums every byte of the vault: a worker does it, so the page stays responsive.
    const pack = (items, { onProgress }) => runTask('zipFolder', { items }, { onProgress });
    backup = await state.backend.backup(state.vault.files, { onProgress: busyText('Backing up'), pack });
    memory.rememberBackup(kid, Date.now());
  } catch (err) {
    tellFailed('back up your vault', err);
    return;
  } finally {
    setDevice({ busy: '', doing: '' });
  }
  const { blob, name, missing } = backup;
  // A file whose encrypted copy is missing here (deleted outside Secure Box) can't be in it: say so.
  for (const entry of missing) noteCopy(entry, false);
  const left = !missing.length
    ? ''
    : missing.length === 1
      ? ` “${missing[0].name}” isn’t in it: its encrypted copy is missing.`
      : ` ${missing.length} files aren’t in it: their encrypted copies are missing.`;
  const file = new File([blob], name, { type: 'application/zip' });
  if (localSupport().ios && navigator.canShare?.({ files: [file] })) {
    // Sharing needs a fresh tap: building the backup took a while.
    const ok = await confirmDialog({ title: 'Backup ready', message: `${formatBytes(blob.size)}.${left} Save it somewhere off this device, for example in Files or iCloud Drive.`, confirmLabel: 'Save backup' });
    if (ok) await navigator.share({ files: [file], title: name }).catch((err) => err.name === 'AbortError' || toast('Couldn’t save the backup', 'error', { detail: 'Choose ⋯ → Back up this vault to try again.' }));
    return;
  }
  downloadFile(name, blob, 'application/zip');
  toast(`Backup saved to your downloads (${formatBytes(blob.size)}).${left}`, left ? 'error' : undefined);
}

/**
 * ⋯ → Restore a backup: adds whatever the backup has and this device's vault doesn't, and puts
 * back encrypted copies that went missing here (deleted outside Secure Box). Nothing here is
 * replaced or deleted. Only a backup of this vault (its master key) can be restored into it.
 */
export async function restoreDevice() {
  if (!isDevice() || deviceBusy()) return;
  const picked = await pickRestore();
  if (!picked.length) return;
  try {
    setDevice({ busy: 'Restoring…', doing: 'restore' });
    const backup = await readBackup(picked);
    if (backup.manifest.kid !== state.master.kid) throw new Error(anothersNote(backup, picked, 'be restored into this one'));
    const { backend } = state;
    const saved = await state.cipher.open(parseEnvelope(backup.vault));
    const have = { items: new Set(state.vault.items.map((i) => i.id)), folders: new Set(state.vault.folders.map((f) => f.id)), files: new Set(state.vault.files.map((f) => f.id)) };
    const changes = [
      ...saved.items.filter((i) => !have.items.has(i.id)).map((item) => ({ op: 'put', item })),
      ...saved.folders.filter((f) => !have.folders.has(f.id)).map((folder) => ({ op: 'folder-put', folder })),
    ];
    const todo = saved.files.filter((f) => !have.files.has(f.id));
    // Files here whose encrypted copy is missing get it back, if the backup has that very copy.
    const gone = new Set(await backend.absent(state.vault.files.map((f) => f.blob)));
    const lost = state.vault.files.filter((f) => gone.has(f.blob));
    const repair = lost.filter((f) => backup.blob(f.blob));
    const total = [...todo, ...repair].reduce((n, f) => n + f.size, 0) || 1;
    let copied = 0;
    const progress = (n) => {
      copied += n;
      busyText('Restoring')(Math.min(1, copied / total));
    };
    const back = new Set(); // the encrypted copies that are here now
    let damaged = 0;
    let stopped = null; // why it ended early (a full disk, say): what's back by then stays
    for (const entry of [...repair, ...todo]) {
      try {
        const how = await backend.restoreBlob(backup, entry.blob, progress);
        if (how === 'restored') back.add(entry.blob);
        else if (how === 'damaged') damaged++;
      } catch (err) {
        stopped = err;
        break;
      }
    }
    copiesBack(back);
    const repaired = repair.filter((f) => back.has(f.blob)).length;
    const added = todo.filter((f) => back.has(f.blob));
    changes.push(...added.map((file) => ({ op: 'file-put', file })));
    try {
      if (changes.length) await commit({ op: 'batch', changes });
    } catch (err) {
      for (const { blob } of added) await backend.trash(blob).catch(() => {}); // not in the vault, so nothing would ever use them
      throw err;
    }
    if (backup.keyring) {
      const copy = parseKeyring(backup.keyring);
      await verifyRevision(copy, state.master);
      if (isNewer(copy, state.keyringDoc)) {
        keepKeyring(copy, state.master);
        await spreadKeyring();
      }
    }
    const restored = [changes.length && counted(changes.length, 'item', 'items'), repaired && counted(repaired, 'missing file', 'missing files')].filter(Boolean);
    const still = lost.length - repair.length; // still missing, as the backup doesn't have them either
    const several = backup.from === 'download' && picked.length > 1;
    const source = sourceOf(backup, picked);
    const lacks = several ? 'don’t have' : 'doesn’t have';
    const stillNote = !still ? '' : still === 1 ? `One file’s encrypted copy is still missing: ${source} ${lacks} it either.` : `${still} files’ encrypted copies are still missing: ${source} ${lacks} them either.`;
    const left = todo.filter((f) => !backup.blob(f.blob)).length; // it lists them, but doesn't have their encrypted copies
    const leftNote = !left ? '' : `${left === 1 ? 'One file wasn’t restored' : `${left} files weren’t restored`}: ${source} ${lacks} ${left === 1 ? 'its encrypted copy' : 'their encrypted copies'}.${backup.from === 'download' && !several ? ' If it came as several ZIP files, choose all of them.' : ''}`;
    const badNote = !damaged ? '' : damaged === 1 ? `One file wasn’t restored: its encrypted copy in ${source} is damaged.` : `${damaged} files weren’t restored: their encrypted copies in ${source} are damaged.`;
    const notes = [stillNote, leftNote, badNote].filter(Boolean).join(' ');
    if (stopped) toast(restored.length ? `Restored ${restored.join(' and ')}, but not everything. ${stopped.message}` : stopped.message, 'error');
    else if (restored.length) toast(`Restored ${restored.join(' and ')}.${notes ? ` ${notes}` : ''}`, notes ? 'error' : undefined);
    else toast(notes ? `Nothing to add from ${source}. ${notes}` : `Nothing to add: everything in ${source} is already here`, notes ? 'error' : undefined);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    setDevice({ busy: '', doing: '' });
    files.vaultChanged();
    files.checkCopies();
  }
}

/** ⋯ → Delete this vault: deletes the vault on this device for good, then locks. */
export async function deleteDevice() {
  if (!isDevice() || deviceBusy()) return;
  const { backend } = state;
  const { kid } = state.master;
  const what = [counted(state.vault.items.length, 'password or note', 'passwords and notes'), counted(state.vault.files.length, 'file', 'files')].filter(Boolean).join(' and ');
  const ok = await confirmDialog({
    title: 'Delete your vault on this device?',
    message: [
      what ? `This deletes its ${what} from ${placeOf(backend)} for good, then locks Secure Box.` : `It’s empty. This deletes it from ${placeOf(backend)}, then locks Secure Box.`,
      backend.where === 'folder' ? 'Anything else in that folder stays.' : what && !memory.backupAt(kid) ? 'It has never been backed up.' : '',
      OTHERS_STAY,
    ].filter(Boolean).join(' '),
    confirmLabel: 'Delete vault',
    danger: true,
  });
  if (!ok) return;
  setDevice({ busy: 'Deleting…', doing: 'delete' });
  try {
    await files.stopAll();
    await saveChain; // a save still on its way would bring the vault back
    await backend.removeAll();
  } catch (err) {
    setDevice({ busy: '', doing: '' });
    toast(`Couldn’t delete it: ${err.message}`, 'error');
    return;
  }
  await forgetDeletedDevice(kid);
  lock('deleted'); // every window locks: none of them should show the deleted vault
}

export async function forgetDeviceFolder() {
  if (!isDevice() || deviceBusy()) return;
  const { kid } = state.master;
  const name = state.backend.name;
  const ok = await confirmDialog({
    title: 'Stop using this folder?',
    message: `Secure Box forgets ${folderPath(name)} and locks. The encrypted files stay in the folder: choose it again any time to open them.`,
    confirmLabel: 'Forget folder',
  });
  if (!ok) return;
  await forgetFolder(kid, { demo: DEMO });
  memory.forgetDeviceChoice(kid);
  memory.forgetProvider();
  lock('manual');
}

/** Plain files put into a folder vault by hand: offer to encrypt them. */
export async function checkStrays() {
  if (!isDevice() || state.backend.where !== 'folder') {
    if (state.device.strays.length) setDevice({ strays: [] });
    return;
  }
  let strays = [];
  try {
    strays = await state.backend.strays();
  } catch {
    strays = [];
  }
  setDevice({ strays });
}

export async function encryptStrays() {
  const strays = state.device.strays;
  if (!strays.length || !isDevice()) return;
  const backend = state.backend;
  const count = strays.length === 1 ? `“${strays[0].name}”` : `${strays.length} files`;
  const ok = await confirmDialog({
    title: `Encrypt ${count}?`,
    message: 'They were put into this vault’s folder by hand, so they aren’t encrypted. Secure Box encrypts each one into the vault, then deletes the unencrypted original.',
    confirmLabel: 'Encrypt',
  });
  if (!ok) return;
  setDevice({ strays: [] });
  await files.enqueue(strays.map((s) => ({ file: s.file, path: s.path, after: () => backend.removeStray(s) })), null);
  await backend.pruneEmptyFolders().catch(() => {});
  await checkStrays();
  files.vaultChanged();
}

