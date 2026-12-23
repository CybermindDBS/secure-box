/**
 * A vault file, or a key ring file, that can't be read even after reading it again: damaged
 * (cut off, or changed by something other than Secure Box). Instead of a dead end:
 *   a cloud        Google Drive, OneDrive and Dropbox keep earlier versions of each file: the newest
 *                  one that opens is offered, with when it was saved, and put back after asking
 *   this device    a backup of the vault takes the damaged file's place
 *   the key ring   a copy kept by this device's vault, an earlier version, or a key ring backup file
 * While a vault is open, gone.js deals with it (what's open is saved again).
 */
import { parseKeyring } from '../core/keyring.js';
import { createLocalBackend, findLocalVaults } from '../core/localstore.js';
import { VaultError, parseEnvelope } from '../core/vault.js';
import { confirmDialog, toast } from './bridge.js';
import { pickFile } from './io.js';
import { folderPath, providerName, startOverWords } from './places.js';
import { DEMO, state } from './store.js';
import { handleError, openAccount, showError, showWorking } from './vaults.js';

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
      actionLabel: 'Restore a backup',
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
const KEYRING_DAMAGED = 'Your key ring file is damaged';
const KEYRING_WHAT = 'Secure Box can’t read your vault’s key ring (the file your master password opens), even after reading it again.';

/** The key id of the vault beside the key ring (its envelope says it), or '' when that can't be read either. */
function vaultKid() {
  try {
    return parseEnvelope(state.loaded?.vault?.text || '').kid;
  } catch {
    return '';
  }
}

/** A key ring that can be read, kept by this device's vault (when the vault being opened isn't that one); else ''. */
async function copyOnThisDevice(kid) {
  if (!kid) return '';
  const here = (await findLocalVaults({ demo: DEMO }).catch(() => [])).find((v) => v.kid === kid && v.ready);
  if (!here || (state.backend.kind === 'local' && state.backend.where === here.where)) return '';
  try {
    const { keyring } = await createLocalBackend({ where: here.where, handle: here.handle || null, kid, demo: DEMO, existing: true }).load();
    return keyring && parseKeyring(keyring).kid === kid ? keyring : '';
  } catch {
    return '';
  }
}

/** The newest earlier version of the key ring that can be read (of the vault's key, when known): { at, text } or null. */
async function newestKeyringThatReads(backend, kid) {
  for (const version of ((await backend.versions?.('keyring')) || []).slice(0, MOST)) {
    const text = await backend.readVersion('keyring', version.id);
    try {
      if (!kid || parseKeyring(text).kid === kid) return { at: version.at, text };
    } catch {
      // that one's damaged too: the next older one
    }
  }
  return null;
}

/**
 * At opening: the key ring file is damaged (read three times). Offers a copy that can be read and
 * puts it back when that's chosen (the unlock card follows); otherwise the card offers a key ring
 * backup file.
 */
export async function restoreKeyring() {
  const backend = state.backend;
  const kid = vaultKid();
  showWorking('Looking for a copy of your key ring…');
  const here = await copyOnThisDevice(kid);
  const earlier = here || backend.kind === 'local' ? null : await newestKeyringThatReads(backend, kid); // this device keeps no earlier versions
  if (!here && !earlier) return keyringDeadEnd();
  const ok = await confirmDialog({
    title: KEYRING_DAMAGED,
    message: here
      ? `${KEYRING_WHAT} Your vault on this device has a copy of it: Secure Box can put that copy in its place.`
      : `${KEYRING_WHAT} ${providerName()} keeps earlier versions of it: Secure Box found one that can be read, saved on ${savedOn(earlier.at)}. If you changed your master password or made a new Emergency Kit after that, the earlier ones open your vault again: change them again once you’re in.`,
    confirmLabel: 'Restore it',
    cancelLabel: 'Not now',
  });
  if (!ok) return keyringDeadEnd({ declined: true });
  await putKeyringBack(here || earlier.text, 'Your key ring is back. Unlock with your master password.');
}

/** `text` takes the damaged key ring's place, and the unlock card follows; a card says why when it can't be saved. */
async function putKeyringBack(text, said) {
  showWorking('Restoring your key ring…');
  try {
    await state.backend.saveKeyring(text);
  } catch (err) {
    return handleError(err, { title: 'Couldn’t restore your key ring' });
  }
  toast(said);
  await openAccount();
}

/** The card for a damaged key ring with no copy put back: a key ring backup file is the way on. */
function keyringDeadEnd({ declined = false } = {}) {
  showError({
    title: KEYRING_DAMAGED,
    message: `${KEYRING_WHAT} ${declined ? 'Choose Try again to be offered its copy again, or restore a key ring backup.' : 'Secure Box found no copy of it that can be read.'} A key ring backup (the .json file saved with ⋯ → Key ring backup) can take its place: it opens with the master password and Emergency Kit it had when it was saved.`,
    action: 'keyring-restore',
    actionLabel: 'Restore a key ring backup',
  });
}

/** Problem card → Restore a key ring backup: the chosen file takes the damaged key ring's place. */
export async function restoreKeyringBackup() {
  const file = await pickFile('.json,application/json');
  if (!file) return;
  let doc;
  try {
    doc = parseKeyring(await file.text());
  } catch {
    return showError({ title: KEYRING_DAMAGED, message: `“${file.name}” isn’t a Secure Box key ring backup. It’s the .json file saved with ⋯ → Key ring backup.`, action: 'keyring-restore', actionLabel: 'Restore a key ring backup' });
  }
  const kid = vaultKid();
  if (kid && doc.kid !== kid) {
    return showError({ title: KEYRING_DAMAGED, message: `“${file.name}” is the key ring of another vault, which has its own master key, so it can’t open this one.`, action: 'keyring-restore', actionLabel: 'Restore a key ring backup' });
  }
  await putKeyringBack(await file.text(), `Your key ring is back from “${file.name}”. Unlock with the master password it had.`);
}

