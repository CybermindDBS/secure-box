/**
 * The open vault was deleted or moved outside Secure Box while it was open: its folder deleted in
 * Explorer or Finder, this site's data cleared, the Secure Box folder put in the Google Drive bin
 * or deleted from OneDrive or Dropbox. Instead of failing every save, or locking without a word,
 * one dialog says what happened and offers the ways back:
 *   Try again       it was put back (from the Recycle Bin, say): carry on with it
 *   Restore it      Google Drive: take it out of the bin
 *   Save it again   write what's open back: passwords, notes and folders, though not its files
 *   Open it there   it was moved away (from another device): open it in its new place
 *   Lock
 * Nothing is asked when it's there again by then: another device saved it again, as a new file.
 * The same dialog takes a vault file that's damaged (it can't be read, even after reading it
 * again): what's open is saved again over it, with anything newer from the last version the
 * cloud kept that opens. The save that noticed it goes ahead once the vault is back (cloud.js,
 * commit).
 */
import { cloud, folderOf } from '../core/clouds.js';
import { serializeKeyring } from '../core/keyring.js';
import { BROWSER_VAULT } from '../experiments.js';
import { forgetFolder, holdsVault, localSupport } from '../core/localstore.js';
import { compareVaults, mergeVaults } from '../core/vault.js';
import { ask, toast } from './bridge.js';
import { connected, isGone, isSaving, lock, pullLatest, saveChanged, showStatus, stillInBin, vaultPlace } from './cloud.js';
import { newestVaultThatOpens, savedOn } from './damaged.js';
import { deviceBackend, pickVaultFolder, refreshDeviceStatus } from './device.js';
import { files } from './files.js';
import * as memory from './memory.js';
import { companyName, movedWhere, providerName } from './places.js';
import { DEMO, publish, state } from './store.js';
import { freshenOpenKeyring, switchVault } from './vaults.js';

const NOT_ITS_FILES = 'your passwords, notes and folders come back, but not its files';

// Whether the encrypted copies of its files are all still there: only the vault's own files went
// then, and saving it again from what's open brings everything back (found when the dialog was made).
let filesStayed = false;

/** What saving it again from what's open brings back. Asks for the list of its encrypted copies, for a moment at most. */
async function whatComesBack(backend) {
  const { missing } = files.store.get();
  const names = state.vault.files.map((f) => f.blob).filter((name) => !missing.has(name));
  if (!state.vault.files.length) return 'your passwords, notes and folders come back';
  const left = backend.copiesLeft ? backend.copiesLeft() : backend.listBlobs().then((found) => [...found.keys()]);
  const there = new Set(await Promise.race([left.catch(() => []), new Promise((resolve) => setTimeout(resolve, 4000, []))]));
  filesStayed = names.length > 0 && names.every((name) => there.has(name));
  return filesStayed ? 'nothing is lost, as the encrypted copies of your files are still there' : NOT_ITS_FILES;
}

// What a damaged vault file is saved again from: what's open, with what the last version that
// opens has besides (found when the dialog was made).
let repair = null;

/** What the dialog says, and the ways back it offers, for how the open vault went missing. */
async function describe(err) {
  const backend = state.backend;
  filesStayed = false;
  if (err.code === 'damaged') {
    // What's open is the vault as this device last read it, with its own changes. A later version
    // the cloud kept may have changes from other devices too: they're added.
    const found = await newestVaultThatOpens(backend, state.cipher).catch(() => null);
    const adds = found && !compareVaults(found.vault, state.vault).earlierCopy;
    repair = { rev: err.rev, found: adds ? found : null };
    return {
      title: 'Your vault file is damaged',
      text: `Your vault’s file in ${vaultPlace()} can’t be read, even after reading it again. Secure Box still has your vault open, so it can save it again over the damaged file${adds ? `, with what the last version that opens (saved on ${savedOn(found.at)}) has besides` : ''}. What the damaged version itself changed can’t be read, so that’s lost.`,
      actions: [{ id: 'save-open', label: 'Save what’s open', primary: true }],
    };
  }
  if (err.code === 'moved') {
    // Moved away from another window or device: nothing more can be saved here.
    const note = err.note || { to: '' };
    const { where, when } = note.to ? movedWhere(note, state.provider) : { where: 'another place', when: '' };
    const there = note.to && note.to !== state.provider && note.to !== 'local';
    const next = there
      ? 'Open it there to carry on.'
      : note.to === 'local'
        ? 'Open it on that device, under This device.'
        : note.to === state.provider
          ? `Lock, then sign in with the ${companyName(state.provider)} account it went to.`
          : 'Lock, then open it in its new place.';
    const unsaved = isSaving() ? ' Your last change wasn’t saved: make it again there.' : ''; // a sync finds it moved, too
    return {
      title: 'Your vault was moved',
      text: `Another window or device moved it to ${where}${when ? ` ${when}` : ''}, so nothing more can be saved here. ${next}${unsaved}`,
      actions: there ? [{ id: `open:${note.to}`, label: `Open it in ${providerName(note.to)}`, primary: true, close: true }] : [],
    };
  }
  if (backend.kind === 'local') {
    if (BROWSER_VAULT && backend.where === 'browser') {
      return {
        title: 'Your vault in this browser was deleted',
        text: `${err.message} Secure Box still has it open, so it can save it again: ${NOT_ITS_FILES} (only a backup has those).`,
        actions: [{ id: 'again', label: 'Save it again', primary: true }],
      };
    }
    const there = await backend.placeIsThere();
    if (!there && backend.where === 'folder') {
      // Not necessarily deleted: a USB or network drive unplugged, or the folder renamed or moved.
      return {
        title: 'Your vault’s folder can’t be found',
        text: `The folder “${backend.name}” isn’t there any more. If it’s on a USB or network drive, connect it again. If it was renamed or moved, put it back. If it was deleted by mistake, restore it from the Recycle Bin (the Trash on a Mac). Then choose Try again. Or save what’s open again ${BROWSER_VAULT && localSupport().browser ? 'in this browser' : 'in a folder you choose'}: ${NOT_ITS_FILES}.`,
        actions: [
          { id: 'again', label: 'Save it again' },
          { id: 'retry', label: 'Try again', primary: true },
        ],
      };
    }
    return {
      title: 'Your vault on this device was deleted',
      text: `${err.message} If that was a mistake, restore it from the Recycle Bin (the Trash on a Mac), then choose Try again: everything comes back, files too. Or save what’s open again ${there ? `in “${backend.name}”` : BROWSER_VAULT && localSupport().browser ? 'in this browser, as its folder is gone too' : 'in a folder you choose, as its folder is gone too'}: ${there ? await whatComesBack(backend) : NOT_ITS_FILES}.`,
      actions: [
        { id: 'again', label: 'Save it again' },
        { id: 'retry', label: 'Try again', primary: true },
      ],
    };
  }
  const { name, ownFolder, theBin, itsBin } = cloud(state.provider);
  if (ownFolder && !(await stillInBin(backend))) {
    return {
      title: `Your vault was deleted from ${name}`,
      text: `It was deleted from your ${name} while Secure Box had it open, and ${itsBin} doesn’t list it any more. That happens when the whole folder (Apps › ${folderOf(state.provider)}) is deleted. ${name}’s support may still be able to bring it back. Or save what’s open again: ${NOT_ITS_FILES}.`,
      actions: [
        { id: 'retry', label: 'Try again' },
        { id: 'again', label: 'Save it again', primary: true },
      ],
    };
  }
  if (ownFolder) {
    return {
      title: `Your vault was deleted from ${name}`,
      text: `Its files were deleted from your ${name} while Secure Box had it open. If that was a mistake, restore them from ${theBin}, then choose Try again: everything comes back, files too. Or save what’s open again: ${await whatComesBack(backend)}.`,
      actions: [
        { id: 'again', label: 'Save it again' },
        { id: 'retry', label: 'Try again', primary: true },
      ],
    };
  }
  if (err.code === 'trashed') {
    return {
      title: 'Your vault was put in the bin',
      text: 'It was moved to the bin in your Google Drive while Secure Box had it open, and nothing can be saved to it there. Take it out of the bin to carry on: everything in it comes back as it was.',
      actions: [{ id: 'restore', label: 'Restore it', primary: true }],
    };
  }
  return {
    title: 'Your vault was deleted from Google Drive',
    text: `Its files were deleted from your Google Drive for good while Secure Box had it open. Secure Box still has it open, so it can save it again: ${await whatComesBack(backend)}.`,
    actions: [{ id: 'again', label: 'Save it again', primary: true }],
  };
}

// What was open here when the vault went, until it's sure the vault that's there now has all of it.
let wasOpen = null;

/**
 * Carries on with the vault, found again: as it was, or saved again on another device from what
 * was open there. That one may lack something this one has (a change saved here just before the
 * vault was deleted, say): it's put back.
 */
async function carryOn() {
  wasOpen ??= state.vault;
  await pullLatest();
  if (state.vault !== wasOpen && !compareVaults(wasOpen, state.vault).earlierCopy) await saveChanged((vault) => mergeVaults(vault, wasOpen));
  wasOpen = null;
}

/** Asks how to get the open vault back. Resolves true once it's back, so saving can go on. */
export async function recoverVault(err) {
  wasOpen = null;
  if (err.code === 'gone' && state.backend.kind !== 'local') {
    // It can be there again by now, as a new file: saved again on another device, or put back by
    // hand. (Google Drive and OneDrive know a file by an id of its own, and the new one has another.)
    try {
      await state.backend.findAgain(state.master.kid);
      await carryOn();
      back('Your vault is back.', `It was deleted from your ${cloud(state.provider).name}, and put back since.`);
      return true;
    } catch (now) {
      if (['trashed', 'moved', 'damaged'].includes(now?.code)) err = now; // what's become of it says more
    }
  }
  const choice = await ask('vaultGone', await describe(err));
  if (choice === 'back') return true;
  if (String(choice).startsWith('open:')) {
    switchVault(choice.slice(5)); // the change that noticed it wasn't saved: it says so, then the vault opens there
    return false;
  }
  if (choice === 'lock') lock(err.code === 'damaged' ? 'damaged' : 'gone');
  return false; // "Not now": the next save asks again
}

/** A button of the dialog: resolves once the vault is back, or throws what's still wrong. */
export function recoverWith(action) {
  // The access can be over by now: the dialog waits for you, and deleting the folder at Dropbox
  // ends it at once. Reconnect is asked for on top of the dialog.
  return connected(() => recover(action));
}

async function recover(action) {
  const backend = state.backend;
  if (action === 'retry') {
    try {
      await backend.findAgain(state.master.kid);
    } catch (err) {
      if (isGone(err)) throw new Error('It still isn’t there: restore it first, then try again.');
      throw err;
    }
    await carryOn();
    return back('Your vault is back.');
  }
  if (action === 'restore') {
    await backend.restoreFromBin();
    await carryOn();
    return back('Your vault is out of the bin, as it was.');
  }
  if (action === 'save-open') {
    // Over the damaged file (its revision: nothing newer is replaced), sealed afresh.
    const vault = repair?.found ? mergeVaults(state.vault, repair.found.vault) : state.vault;
    state.rev = await backend.writeVault(await state.cipher.seal(vault), repair?.rev ?? (await backend.vaultRevision()));
    state.vault = vault;
    repair = null;
    return back('Your vault is saved again.');
  }
  // Save it again, from what's open.
  const kid = state.master.kid;
  const placeGone = backend.kind === 'local' && !(await backend.placeIsThere());
  // Its folder is gone too: a folder chosen now (first, while the click that asked still counts),
  // or, where that experiment is on, this browser's own storage.
  let handle = null;
  if (placeGone && !(BROWSER_VAULT && localSupport().browser)) {
    handle = await pickVaultFolder({ another: true });
    if (!handle) throw new Error('Choose a folder to save your vault in.');
    if (await holdsVault(handle)) throw new Error(`“${handle.name}” holds a vault already. Choose another folder.`);
  }
  // Its key ring may still be there, changed on another device since (a new master password):
  // that change stays.
  if (!placeGone) await freshenOpenKeyring();
  const keyringText = serializeKeyring(state.keyringDoc);
  const vaultText = await state.cipher.seal(state.vault);
  if (placeGone) {
    const where = handle ? 'folder' : 'browser';
    await forgetFolder(kid, { demo: DEMO }); // the missing folder: a new one is remembered in its place
    const target = deviceBackend({ where, handle, kid: handle ? null : kid });
    state.rev = await target.create({ keyringText, vaultText, kid });
    state.backend = target;
    memory.rememberDeviceChoice({ kid, where });
    refreshDeviceStatus();
  } else {
    try {
      state.rev = await backend.recreate({ keyringText, vaultText, kid });
    } catch (err) {
      if (err?.code !== 'exists') throw err;
      // Another device saved it again a moment ago: that one is carried on with.
      await backend.findAgain(kid);
      await carryOn();
      return back('Your vault is back.');
    }
  }
  return back(state.vault.files.length && !filesStayed ? 'Your vault is saved again. Files deleted with it won’t open: restore them from a backup, or delete them here.' : 'Your vault is saved again.');
}

function back(message, detail = '') {
  state.lastSync = Date.now();
  state.syncProblem = '';
  showStatus();
  files.vaultChanged();
  files.checkCopies(); // files that went with it are marked, and ones that came back aren't any more
  publish();
  toast(message, 'info', { detail });
}
