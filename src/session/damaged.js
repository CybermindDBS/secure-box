/**
 * A vault file, or a key ring file, that can't be read even after reading it again: damaged
 * (cut off, or changed by something other than Secure Box). Instead of a dead end:
 *   a cloud        Google Drive, OneDrive and Dropbox keep earlier versions of each file: the newest
 *                  one that opens is offered, with when it was saved, and put back after asking
 *   this device    a backup of the vault takes the damaged file's place
 *   the key ring   a copy kept by this device's vault, an earlier version, or a key ring backup file;
 *                  likewise when that file is missing, or is another vault's
 * While a vault is open, gone.js deals with it (what's open is saved again).
 */
import { textIn } from '../core/failure.js';
import { parseKeyring, whyNotBackup } from '../core/keyring.js';
import { createLocalBackend, findLocalVaults } from '../core/localstore.js';
import { VaultError, parseEnvelope } from '../core/vault.js';
import { confirmDialog, toast } from './bridge.js';
import { pickFile } from './io.js';
import { folderPath, providerName, startOverWords } from './places.js';
import { DEMO, state } from './store.js';
import { handleError, openAccount, showError, showPanel, showWorking } from './vaults.js';

const MOST = 40; // earlier versions read at most, newest first

/** When a version was saved, as “12 Dec at 10:41” (with the year when it isn't this year). */
export function savedOn(at) {
  const date = new Date(at);
  const year = date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {};
  return `${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...year })} at ${date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
}

/**
 * The newest earlier version of the open place's vault that opens with `cipher`:
 * { id, at, vault }, or null when none does (or the place keeps none). A version that can't be
 * read is passed over; anything else (no connection, say) is thrown, so “none opens” is true.
 */
export async function newestVaultThatOpens(backend, cipher) {
  for (const version of ((await backend.versions?.('vault')) || []).slice(0, MOST)) {
    try {
      const envelope = parseEnvelope(await backend.readVersion('vault', version.id));
      if (envelope.kid === cipher.kid) return { ...version, vault: await cipher.open(envelope) };
    } catch (err) {
      if (!(err instanceof VaultError)) throw err;
    }
  }
  return null;
}

const DAMAGED = 'Your vault file is damaged';

/**
 * At unlock: the vault file is damaged (read three times). Offers the newest earlier version that
 * opens, and puts it back when that's chosen. Resolves { vault, rev } to open, or null once the
 * card says what's what and the way on.
 */
export async function restoreVault({ cipher, rev }) {
  const backend = state.backend;
  if (backend.kind === 'local') {
    const where = backend.where === 'folder' ? `in ${folderPath(backend.name)}` : 'in this browser';
    showError({
      title: DAMAGED,
      message: `Your vault file ${where} can’t be read, even after reading it again. If you have a backup of this vault, restore it: it takes the damaged file’s place, and files missing here come back from it too.`,
      action: 'device-restore-damaged',
      actionLabel: 'Restore a backup…',
      again: true, // an earlier version may have been put back in the folder by hand
      deletable: true,
    });
    return null;
  }
  const place = providerName();
  showWorking('Looking for an earlier version of your vault…');
  const found = await newestVaultThatOpens(backend, cipher);
  if (!found) {
    showError({ title: DAMAGED, message: `It can’t be read, even after reading it again, and none of the earlier versions ${place} keeps opens either. ${startOverWords(state.provider, 'try again')}` });
    return null;
  }
  const ok = await confirmDialog({
    title: DAMAGED,
    message: `It can’t be read, even after reading it again. ${place} keeps earlier versions of it: Secure Box found one that opens, saved on ${savedOn(found.at)}. Changes made after that would be lost.`,
    confirmLabel: 'Restore it',
    cancelLabel: 'Not now',
  });
  if (!ok) {
    showError({ title: DAMAGED, message: `It can’t be read, even after reading it again. ${place} keeps an earlier version of it that opens, saved on ${savedOn(found.at)}. Choose Try again when you want it back.` });
    return null;
  }
  showWorking('Restoring the earlier version…');
  // Sealed again (a new key for each save, as always), in place of the damaged one.
  const restored = await backend.writeVault(await cipher.seal(found.vault), rev);
  toast(`Your vault is back as it was on ${savedOn(found.at)}`);
  return { vault: found.vault, rev: restored };
}

// ---------------------------------------------------------------------------
// The key ring
// ---------------------------------------------------------------------------
/**
 * What's wrong with it: it's missing, it's there but can't be read, or it's another vault's (which
 * an earlier version of Secure Box could put there). { title, what }, and how a copy that can take
 * its place is spoken of: `copy` on this device, `version` in a cloud, `none` when there isn't one.
 */
function keyringTrouble() {
  const vaultIs = `Your vault is ${state.provider === 'local' ? 'on this device' : `in your ${providerName()}`}`;
  const its = { copy: 'a copy of it', version: 'one that can be read', none: 'copy of it that can be read' };
  if (!state.loaded?.keyring) return { ...its, title: 'Key ring not found', what: `${vaultIs}, but its key ring (the file your master password opens) is missing.` };
  try {
    parseKeyring(state.loaded.keyring);
  } catch {
    return { ...its, title: 'Your key ring file is damaged', what: 'Secure Box can’t read your vault’s key ring (the file your master password opens), even after reading it again.' };
  }
  return {
    copy: 'a copy of the right one',
    version: 'the right one',
    none: 'copy of the right one',
    title: 'Your vault has another vault’s key ring',
    what: `${vaultIs}, but the key ring beside it (the file your master password opens) is another vault’s, so it can’t open this one.`,
  };
}

/** The key id of the vault beside the key ring (its envelope says it), or '' when that can't be read either. */
function vaultKid() {
  try {
    return parseEnvelope(state.loaded?.vault?.text || '').kid;
  } catch {
    return '';
  }
}

/**
 * A key ring that can be read, kept by this device's vault (when the vault being opened isn't that
 * one): { here: true, at, text }, `at` when it last changed; or null.
 */
async function copyOnThisDevice(kid) {
  if (!kid) return null;
  const here = (await findLocalVaults({ demo: DEMO }).catch(() => [])).find((v) => v.kid === kid && v.ready);
  if (!here || (state.backend.kind === 'local' && state.backend.where === here.where)) return null;
  try {
    const text = await createLocalBackend({ where: here.where, handle: here.handle || null, kid, demo: DEMO, existing: true }).readKeyring();
    const doc = parseKeyring(text);
    return doc.kid === kid ? { here: true, at: Date.parse(doc.updated || doc.created), text } : null;
  } catch {
    return null;
  }
}

/**
 * The later of two copies of one key ring ({ text } each, or null), as they say themselves: before
 * the vault is open, nothing can check that. The other may still have an older master password.
 */
export function laterCopy(a, b) {
  if (!a || !b) return a || b;
  const [one, other] = [a, b].map(({ text }) => parseKeyring(text));
  const by = (one.revision || 0) - (other.revision || 0) || String(one.updated).localeCompare(String(other.updated));
  return by < 0 ? b : a;
}

/** The newest earlier version of the key ring that can be read (of the vault's key, when known): { at, text } or null. */
async function newestKeyringThatReads(backend, kid) {
  for (const version of ((await backend.versions?.('keyring')) || []).slice(0, MOST)) {
    const text = await backend.readVersion('keyring', version.id);
    try {
      const doc = parseKeyring(text);
      if (!kid || doc.kid === kid) return { at: version.at, text };
    } catch {
      // that one's damaged too: the next older one
    }
  }
  return null;
}

/**
 * At opening: the key ring file is damaged (read three times), missing or another vault's. Offers the
 * newest copy that can be read and puts it back when that's chosen (the unlock card follows);
 * otherwise the card offers a key ring backup file.
 */
export async function restoreKeyring() {
  const backend = state.backend;
  const kid = vaultKid();
  const { title, what, copy, version } = keyringTrouble();
  state.keyringDoc = null; // (another vault's opens nothing here)
  showWorking('Looking for a copy of your key ring…');
  const [here, earlier] = await Promise.all([copyOnThisDevice(kid), backend.kind === 'local' ? null : newestKeyringThatReads(backend, kid)]); // this device keeps no earlier versions
  const found = laterCopy(here, earlier);
  if (!found) return keyringDeadEnd();
  const when = savedOn(found.at);
  const ok = await confirmDialog({
    title,
    message: `${what} ${
      found.here
        ? `Your vault on this device has ${copy}, last changed on ${when}: Secure Box can put that copy in its place.`
        : `${providerName()} keeps earlier versions of it: Secure Box found ${version}, saved on ${when}.`
    } If you changed your master password or made a new Emergency Kit after that, the earlier ones open your vault again: change them again once you’re in.`,
    confirmLabel: 'Restore it',
    cancelLabel: 'Not now',
  });
  if (!ok) return keyringDeadEnd({ declined: true });
  await putKeyringBack(found.text, `Your key ring is back as it was on ${when}. Unlock with the master password it had then.`);
}

/** `text` takes the place of the damaged or missing key ring, and the unlock card follows; a card says why when it can't be saved. */
async function putKeyringBack(text, said) {
  showWorking('Restoring your key ring…');
  try {
    await state.backend.putKeyring(text, parseKeyring(text).kid);
  } catch (err) {
    return handleError(err, { title: 'Couldn’t restore your key ring' });
  }
  toast(said);
  await openAccount();
}

/** The card when no copy was put back: a key ring backup file is the way on. */
function keyringDeadEnd({ declined = false } = {}) {
  if (!state.loaded?.keyring) return showPanel('missing-keyring', { declined });
  const { title, what, none } = keyringTrouble();
  return showError({
    title,
    message: `${what} ${declined ? 'Choose Try again to be offered a copy again, or restore a key ring backup.' : `Secure Box found no ${none}.`} A key ring backup (the .json file saved with ⋯ → Key ring backup) can take its place: it opens with the master password and Emergency Kit it had when it was saved.`,
    action: 'keyring-restore',
    actionLabel: 'Restore a key ring backup…',
    again: true,
  });
}

/** The card → Restore a key ring backup: the chosen file takes the damaged or missing key ring's place. */
export async function restoreKeyringBackup() {
  const file = await pickFile('.json,application/json');
  if (!file) return;
  const refused = (why) => showError({ title: keyringTrouble().title, message: why, action: 'keyring-restore', actionLabel: 'Restore a key ring backup…', again: true });
  let text;
  let doc;
  try {
    text = await textIn(file);
    doc = parseKeyring(text);
  } catch (err) {
    return refused(err?.code === 'file-gone' ? err.message : whyNotBackup(file.name, text, err));
  }
  const kid = vaultKid();
  if (kid && doc.kid !== kid) {
    return refused(`“${file.name}” is the key ring of another vault, which has its own master key, so it can’t open this one.`);
  }
  await putKeyringBack(text, `Your key ring is back from “${file.name}”. Unlock with the master password it had.`);
}

