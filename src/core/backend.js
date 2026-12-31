/**
 * Storage backends: everything lives in the signed-in person's own cloud, laid out the same in
 * each. In Google Drive:
 *
 *   My Drive / Secure Box /
 *     Secure Box Key Ring.json     master key, encrypted with the master password + Emergency Kit
 *     Secure Box Vault.json        passwords, notes and the file index, encrypted
 *     Encrypted files /            one encrypted copy per file, named by a random id
 *
 * Items are found by app-private properties (google.js, TAG), so renaming or moving them in
 * Drive is harmless. OneDrive and Dropbox give Secure Box a folder of its own instead.
 */
import { Dropbox, DropboxError, createRoom } from './dropbox.js';
import { isTaken, takenWords } from './failure.js';
import { Drive, GoogleError, TAG } from './google.js';
import { KEYRING_FILE_NAME, parseKeyring } from './keyring.js';
import { MicrosoftError, OneDrive } from './microsoft.js';
import { readAll } from './retry.js';
import { FILES_FOLDER, VAULT_FILE_NAME, isBlobName, movedNote } from './vault.js';

export { VAULT_FILE_NAME };

/** Whether `text` is the key ring of the vault `kid`. */
function isKeyringOf(text, kid) {
  try {
    return parseKeyring(text).kid === kid;
  } catch {
    return false;
  }
}

/** A vault's own file that couldn't be made in `place` ("OneDrive") as there's one by now: the failure says so. */
const unlessTaken = (place) => (err) => {
  throw isTaken(err) ? takenWords(err, `in your ${place}`) : err;
};

/**
 * What a cloud's client tells when the access `token` was refused: the sign-in `auth` is over,
 * whatever its time said, so Reconnect is offered, and no other vault is opened with it.
 * `endedEarly`: the cloud ended it before its time was up (you took it back in your account there,
 * say). Dropbox says so itself (`takenBack`), and `onTakenBack` hears of it; the others don't
 * say, so the time that was left tells.
 */
const accessOver = (auth, onTakenBack = () => {}) => (token, takenBack) => {
  if (auth.accessToken !== token || auth.expiresAt === 0) return; // there's a newer one, or it's known
  auth.endedEarly = takenBack ?? auth.expiresAt - Date.now() > 60_000;
  auth.expiresAt = 0;
  if (takenBack) onTakenBack();
};
/** When the access of `auth` runs out (0: it's over), and whether the cloud ended it early. */
const accessOf = (auth) => ({ tokenExpiresAt: () => auth.expiresAt, endedEarly: () => auth.expiresAt === 0 && Boolean(auth.endedEarly) });

/** Runs `run` while holding the browser-wide lock `name`: this site's windows take turns. */
const withLock = (name, run) => (globalThis.navigator?.locks ? navigator.locks.request(name, run) : run());

/**
 * Where each encrypted copy is. The clouds address files by ids of their own, which the vault
 * never records: it names each copy, so a vault is the same in every place. Each name is looked
 * up here once and remembered for the session: all of them in one listing when the vault loads
 * (a request per 1,000 copies on Google Drive, per 200 on OneDrive, per 2,000 on Dropbox), and a
 * copy stored since (by another device), or not in the listing's first page, on its own.
 *   listAll(onPage) -> Map name -> { id, size }; onPage([[name, { id, size }]]) has them as they come
 *   findOne(name)  -> { id, size }, or null if there's none
 *   missing()      -> the error for a copy that isn't there
 *   returning()    -> Map name -> { id, size } of the ones on their way out of the bin, where the
 *                     cloud lists those only later (Google Drive)
 */
export function createCopies({ listAll, findOne, missing, returning = null }) {
  const FEW = 24; // copies looked up one by one; more than that are listed again instead
  let known = new Map();
  let listing = null; // the last one: { all: a promise of every copy, first: of its first page (or its end) }

  const checked = (name) => {
    if (!isBlobName(name)) throw new Error('Not an encrypted copy of this vault.');
    return name;
  };

  /**
   * Whether the cloud lists a copy `name`. While they're being listed, the first page may well have
   * it; after that, asking for the one is quicker than waiting for the rest.
   */
  async function listed(name) {
    checked(name);
    if (!known.has(name) && listing) await listing.first;
    if (!known.has(name)) {
      const found = await findOne(name);
      if (found) known.set(name, found);
    }
    return known.has(name);
  }

  /** A copy's id, or null if there's none. */
  async function find(name) {
    if (!(await listed(name)) && returning) {
      await arriving();
      await listed(name); // (it may have arrived just before that was asked)
    }
    return known.get(name)?.id || null;
  }

  /** The copies on their way out of the bin: they're known from here on. */
  async function arriving() {
    const back = await returning();
    for (const [name, at] of back) if (!known.has(name)) known.set(name, at);
    return back;
  }

  /** Of `names`, the ones neither in the listing nor found on their own (`fresh`: as `absent` has it). */
  async function notFound(names, fresh) {
    let latest = null; // a listing made just now
    const listAgain = async () => {
      reload();
      latest = await listing.all;
    };
    if (fresh && names.length <= 8) for (const name of names) known.delete(name);
    else if (fresh || !listing || !(await listing.all.then(() => true, () => false))) await listAgain();
    // Many that aren't in it (their folder was deleted, say): a listing made now tells about all of them.
    if (names.filter((name) => !known.has(name)).length > FEW) {
      if (!latest) await listAgain();
      return names.filter((name) => !latest.has(name) && !known.has(name));
    }
    // Each one not in the listing is looked up on its own, a few at a time.
    const gone = new Array(names.length).fill(false);
    let next = 0;
    const worker = async () => {
      while (next < names.length) {
        const i = next++;
        if (!(await listed(names[i]))) gone[i] = true;
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, names.length) }, worker));
    return names.filter((_, i) => gone[i]);
  }

  /** Forgets what was found (the vault was loaded again) and lists the copies anew, meanwhile. */
  function reload() {
    known = new Map();
    const run = {};
    const note = (found) => {
      if (listing === run) for (const [name, at] of found) if (!known.has(name)) known.set(name, at);
    };
    run.first = new Promise((resolve) => {
      const onPage = (page) => {
        note(page);
        resolve();
      };
      run.all = listAll(onPage)
        .then((found) => {
          note(found);
          return found;
        })
        .finally(resolve);
    });
    listing = run;
    run.all.catch(() => {}); // then each copy is looked up on its own
  }

  return {
    checked,
    find,
    /** A copy's id; one that isn't there is the place's "missing" error. */
    async locate(name) {
      const id = await find(name);
      if (!id) throw missing();
      return id;
    },
    /** Forgets every copy found so far (the vault was deleted, or is made anew). */
    reset() {
      known = new Map();
      listing = null;
    },
    reload,
    /**
     * Of `names`, the ones with no copy here (deleted outside Secure Box, say): checked against
     * the listing made when the vault loaded (listed again if that failed), and each one not in
     * it looked up on its own, as it may have been stored since. `fresh`: they're looked up anew,
     * as they may have been deleted, or put back, since (many of them in a new listing).
     */
    async absent(names, { fresh = false } = {}) {
      const gone = await notFound(names, fresh);
      if (!gone.length || !returning) return gone;
      const back = await arriving();
      const rest = gone.filter((name) => !back.has(name)); // (they may have arrived just before that was asked)
      const still = rest.length ? await notFound(rest, true) : rest;
      for (const [name, at] of back) if (!known.has(name)) known.set(name, at); // (and that can have listed them all anew)
      return still;
    },
    /** Every copy stored here, listed afresh: name -> { size }. (Or of `all`, listed just now, the ones that count.) */
    async list(all = null, counts = () => true) {
      const found = [...(all || (await listAll()))].filter(([, at]) => counts(at));
      for (const [name, at] of found) known.set(name, at);
      return new Map(found.map(([name, { size }]) => [name, { size }]));
    },
    /** The upload's `send`, remembering where the new copy went once it's complete. */
    track(name, send) {
      const tracked = async (piece, offset, total) => {
        const id = await send(piece, offset, total);
        if (id) known.set(name, { id, size: total });
        return id;
      };
      return Object.assign(tracked, { pieceSize: send.pieceSize, pieceUnit: send.pieceUnit, abort: send.abort });
    },
    forget(name) {
      known.delete(name);
    },
  };
}

/** `run`, but never twice at once: asked for again while it's under way, all get what the first one brings. */
const shared = (run) => {
  let going = null;
  return () => (going ??= run().finally(() => (going = null)));
};

/**
 * Deletes the encrypted copies `names` at `backend` the way it does many best: all together where
 * it can (Dropbox), else `parallel` at a time. `onTrashed(name)` hears of each one that went (one
 * gone already counts). Resolves with the ones that stayed: [{ name, err }].
 */
export async function trashCopies(backend, names, { parallel = 3, onTrashed = () => {} } = {}) {
  if (backend.trashMany) return backend.trashMany(names, onTrashed);
  const stayed = [];
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const name = names[next++];
      try {
        await backend.trash(name);
        onTrashed(name);
      } catch (err) {
        if (err?.code === 'not-found' || err?.status === 404) onTrashed(name);
        else stayed.push({ name, err });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, names.length) }, worker));
  return stayed;
}

/**
 * OneDrive: everything lives in Secure Box's own folder, which OneDrive shows as
 * "Apps/Secure Box" (Secure Box can't see anything else):
 *   Secure Box Key Ring.json, Secure Box Vault.json, Encrypted files/<random id>
 * The vault is only ever replaced if it's still the version this device last read (If-Match).
 */
export function createOneDriveBackend(auth) {
  const od = new OneDrive(
    () => auth.accessToken,
    () => auth.driveGranted !== false,
    accessOver(auth),
  );
  const ids = { files: null, keyring: null, vault: null, note: false }; // note: the vault moved away from here (vault.js, movedNote)
  const copies = createCopies({
    listAll: async (onPage = () => {}) => {
      const named = (files) => files.map((f) => [f.name, { id: f.id, size: f.size }]);
      return new Map(ids.files ? named(await od.listFolder(ids.files, (files) => onPage(named(files)))) : []);
    },
    findOne: (name) => od.fileAt(`${FILES_FOLDER}/${name}`),
    missing: () => new MicrosoftError('not-found', 'This file’s encrypted copy is missing from your OneDrive.', 404),
  });
  // Made with the first file: several begin at once, and one request does for all.
  const filesFolder = shared(async () => (ids.files ??= await od.folder(FILES_FOLDER)));
  // The vault deleted outside Secure Box (to OneDrive's recycle bin, or for good) is "gone".
  const orGone = (promise) =>
    promise.catch((err) => {
      throw err?.code === 'not-found' ? new MicrosoftError('gone', 'Your vault was deleted from OneDrive.', 404) : err;
    });
  return {
    kind: 'cloud',
    provider: 'microsoft',
    get identity() {
      return auth.identity;
    },
    ...accessOf(auth),
    // The streaming worker fetches files itself, in one request each (as with Google Drive), from
    // these addresses. Where it can't, it asks this page for the bytes.
    describe: async (entry, { fresh = false } = {}) => {
      const id = await copies.find(entry.blob).catch(() => null);
      const links = id ? await od.streamSources(id, { fresh }).catch(() => []) : [];
      return links.length ? { source: 'link', links } : { source: 'page' };
    },

    async load() {
      const items = await od.listRoot();
      const file = (name) => items.find((i) => i.name === name && i.file);
      const keyring = file(KEYRING_FILE_NAME);
      const vault = file(VAULT_FILE_NAME);
      ids.keyring = keyring?.id || null;
      ids.vault = vault?.id || null;
      ids.files = items.find((i) => i.name === FILES_FOLDER && i.folder)?.id || null;
      if (vault) copies.reload();
      const [keyringText, vaultText] = await Promise.all([keyring && od.readText(keyring.id), vault && od.readText(vault.id)]);
      ids.note = Boolean(vaultText && movedNote(vaultText));
      return { keyring: keyringText || null, vault: vault ? { text: vaultText, rev: vault.eTag } : null };
    },

    /** Only the key ring (its text, or null), found as load() does: the vault and its files aren't read. */
    async readKeyring() {
      const keyring = (await od.listRoot()).find((i) => i.name === KEYRING_FILE_NAME && i.file);
      ids.keyring = keyring?.id || null;
      return keyring ? od.readText(keyring.id) : null;
    },

    async create({ keyringText, vaultText, kid }) {
      if (ids.note) {
        // A note that a vault moved away from here: a new vault takes its place, and that of a key
        // ring that was left with it.
        for (const id of [ids.vault, ids.keyring]) if (id) await od.remove(id);
        Object.assign(ids, { keyring: null, vault: null, note: false });
      }
      ids.keyring = (await od.createText(KEYRING_FILE_NAME, keyringText).catch(unlessTaken('OneDrive'))).id;
      return this.createVault(vaultText, kid);
    },

    async createVault(vaultText) {
      const item = await od.createText(VAULT_FILE_NAME, vaultText).catch(unlessTaken('OneDrive'));
      ids.vault = item.id;
      return item.eTag;
    },

    // The key ring is the same however often it's written: tried again freely.
    saveKeyring: (text) => od.updateText(ids.keyring, text, '', { retry: 'safe' }),
    /** Saves the key ring, making its file if this place has none yet (a vault found without one). */
    async putKeyring(text) {
      if (ids.keyring) return od.updateText(ids.keyring, text, '', { retry: 'safe' });
      ids.keyring = (await od.createText(KEYRING_FILE_NAME, text)).id;
    },
    freeSpace: () => od.freeSpace(),
    storage: () => od.storage(),
    vaultRevision: () => orGone(od.revision(ids.vault)),
    writeVault: (text, rev) => orGone(od.updateText(ids.vault, text, rev)),

    /**
     * Earlier versions of the vault's file ('vault') or the key ring's ('keyring'), newest first,
     * without the current one: [{ id, at }]. OneDrive keeps a file's versions (damaged.js).
     */
    versions: async (which) => (ids[which] ? od.versions(ids[which]) : []),
    readVersion: (which, id) => od.readVersion(ids[which], id),

    /**
     * The vault as it is now: { text, rev }. `seen`: its revision, when just asked for. If another
     * device saved right then, the text is newer than `rev`: the next save is refused for that, and
     * takes the newer one in (commit).
     */
    async readVault(seen = '') {
      const rev = seen || (await orGone(od.revision(ids.vault)));
      return { text: await orGone(od.readText(ids.vault)), rev };
    },

    /** Whether the recycle bin still has a deleted vault: OneDrive doesn't tell. (What's said about it names the folder: its name is asked for.) */
    async restorable() {
      await od.rootId();
      return true;
    },

    /** Looks for the vault again (it may have been restored from the recycle bin). */
    async findAgain() {
      const { vault } = await this.load();
      if (!vault) throw new MicrosoftError('gone', 'Secure Box still can’t find your vault in your OneDrive.');
    },

    /**
     * Saves an open vault again after it was deleted: its key ring and vault, from what's open. Its
     * own key ring, if only the vault's file went, is written over; with another vault's there, or
     * a vault (saved again by another device), nothing is: a MicrosoftError 'exists'.
     */
    async recreate({ keyringText, vaultText, kid }) {
      const { keyring } = await this.load();
      copies.reset();
      if (!isKeyringOf(keyring, kid)) ids.keyring = null;
      await this.putKeyring(keyringText);
      return this.createVault(vaultText);
    },

    /** The encrypted copies stored here: name -> { size }. */
    listBlobs: () => copies.list(),
    absent: (names, options) => copies.absent(names, options),

    /** Deletes the whole vault (its key ring, vault and encrypted files) to OneDrive's recycle bin. */
    async removeAll() {
      for (const item of await od.listRoot()) {
        if ([KEYRING_FILE_NAME, VAULT_FILE_NAME, FILES_FOLDER].includes(item.name)) await od.remove(item.id);
      }
      Object.assign(ids, { files: null, keyring: null, vault: null, note: false });
      copies.reset();
    },

    /**
     * After the vault moved away (migrate.js): it becomes `noteText`, a note of where it went, and
     * its key ring and encrypted files go to OneDrive's recycle bin. `rev`: only if it's still the
     * version last read, as with a save ('conflict').
     */
    async retire(noteText, names = [], rev = '') {
      await orGone(od.updateText(ids.vault, noteText, rev));
      if (ids.keyring) await od.remove(ids.keyring);
      if (ids.files) await od.remove(ids.files);
      Object.assign(ids, { files: null, keyring: null, note: true });
      copies.reset();
    },

    /** Stores a new encrypted copy under `name`: returns send(piece, offset, total) for the piece writer. */
    async openUpload({ name, size, signal, onWait, keep }) {
      copies.checked(name);
      if (!ids.files) {
        try {
          await filesFolder();
        } catch (err) {
          // Some OneDrives refuse to make a folder outright (an error of their own): uploading
          // into it by name makes it.
          if (!['drive', 'busy', 'not-found'].includes(err.code)) throw err;
          return copies.track(name, await od.startUpload({ folderName: FILES_FOLDER, name, size, signal, onWait, keep }));
        }
      }
      return copies.track(name, await od.startUpload({ parentId: ids.files, name, size, signal, onWait, keep }));
    },

    /** Deletes an encrypted copy to the recycle bin (one that's gone already counts as deleted). */
    async trash(name) {
      const id = await copies.find(name);
      if (!id) return;
      await od.remove(id);
      copies.forget(name);
    },
    readRange: async (name, start, end) => (await od.readRange(await copies.locate(name), start, end)).body,
    readBytes: async (name, start, end) => (await readAll((await od.readRange(await copies.locate(name), start, end)).body)).buffer,
  };
}

const DROPBOX_KEYRING = `/${KEYRING_FILE_NAME}`;
const DROPBOX_VAULT = `/${VAULT_FILE_NAME}`;
const DROPBOX_FILES = `/${FILES_FOLDER}`;

/**
 * Dropbox: everything lives in Secure Box's own folder, which Dropbox shows in "Apps"
 * (Secure Box can't see anything else), each file by its path there:
 *   Secure Box Key Ring.json, Secure Box Vault.json, Encrypted files/<random id>
 * The vault is only ever replaced if it's still the version this device last read. What's deleted
 * goes to Dropbox's "Deleted files", which doesn't count toward the storage. `onTakenBack()`:
 * Dropbox ended the access before its time (dropbox.js).
 */
export function createDropboxBackend(auth, { onTakenBack } = {}) {
  const dropbox = new Dropbox(() => auth.accessToken, accessOver(auth, onTakenBack));
  const room = createRoom(() => dropbox.storage());
  let note = ''; // the version of a note that the vault moved away from here (vault.js, movedNote), if that's what's there
  let left = ''; // and of a key ring that was left with it
  const missing = () => new DropboxError('not-found', 'This file’s encrypted copy is missing from your Dropbox.', 404);
  const gone = (message = 'Your vault was deleted from Dropbox.') => new DropboxError('gone', message, 404);
  const copies = createCopies({
    listAll: async () => new Map([...(await dropbox.listFolder(DROPBOX_FILES))].map(([name, size]) => [name, { id: `${DROPBOX_FILES}/${name}`, size }])),
    findOne: (name) => dropbox.fileAt(`${DROPBOX_FILES}/${name}`),
    missing,
  });
  // A copy's place is its name, so reading or deleting one needs no lookup first.
  const pathOf = (name) => `${DROPBOX_FILES}/${copies.checked(name)}`;
  const readCopy = (name, start, end) =>
    dropbox.readRange(pathOf(name), start, end).catch((err) => {
      throw err?.code === 'not-found' ? missing() : err;
    });

  return {
    kind: 'cloud',
    provider: 'dropbox',
    get identity() {
      return auth.identity;
    },
    ...accessOf(auth),
    // The streaming worker fetches files itself, in one request each (as with Google Drive).
    describe: async (entry) => ({ source: 'link', links: dropbox.streamSources(pathOf(entry.blob)) }),
    quicker: (entry) => dropbox.temporaryLink(pathOf(entry.blob)),

    async load() {
      const [keyring, vault] = await Promise.all([dropbox.readText(DROPBOX_KEYRING), dropbox.readText(DROPBOX_VAULT)]);
      if (vault) copies.reload();
      note = vault && movedNote(vault.text) ? vault.rev : '';
      left = (note && keyring?.rev) || '';
      return { keyring: keyring?.text || null, vault };
    },

    /** Only the key ring (its text, or null): the vault isn't read. */
    readKeyring: async () => (await dropbox.readText(DROPBOX_KEYRING))?.text ?? null,

    async create({ keyringText, vaultText }) {
      left = await dropbox.writeText(DROPBOX_KEYRING, keyringText, { over: left }).catch(unlessTaken('Dropbox'));
      const rev = await this.createVault(vaultText);
      left = '';
      return rev;
    },

    async createVault(vaultText) {
      // A note that a vault moved away from here: a new vault takes its place.
      const rev = await dropbox.writeText(DROPBOX_VAULT, vaultText, { over: note }).catch(unlessTaken('Dropbox'));
      note = '';
      return rev;
    },

    saveKeyring: async (text) => void (await dropbox.writeText(DROPBOX_KEYRING, text, { over: 'any' })),
    /** Saves the key ring, making its file if this place has none yet (a vault found without one). */
    putKeyring: async (text) => void (await dropbox.writeText(DROPBOX_KEYRING, text, { over: 'any' })),
    freeSpace: async () => (await room.look()).free,
    storage: () => room.look(),

    async vaultRevision() {
      const found = await dropbox.fileAt(DROPBOX_VAULT);
      if (!found) throw gone();
      return found.rev;
    },
    writeVault: (text, rev) => dropbox.writeText(DROPBOX_VAULT, text, { over: rev || 'any' }),
    /** Dropbox makes one change at a time: a save can wait here for the ones before it, and take in what they brought. */
    changesMade: () => dropbox.changesMade(),

    /**
     * Earlier versions of the vault's file ('vault') or the key ring's ('keyring'), newest first,
     * without the current one: [{ id, at }]. Dropbox keeps a file's versions for 30 days, or
     * longer on some plans (damaged.js).
     */
    versions: (which) => dropbox.versions(which === 'vault' ? DROPBOX_VAULT : DROPBOX_KEYRING),
    readVersion: (which, id) => dropbox.readVersion(id),

    async readVault() {
      const vault = await dropbox.readText(DROPBOX_VAULT); // Dropbox says which version it sent
      if (!vault) throw gone();
      return vault;
    },

    /**
     * Whether a vault that's gone is in "Deleted files", to be restored there. One deleted with its
     * whole folder isn't listed any more: Dropbox made a new folder at the sign-in after that.
     */
    restorable: () => dropbox.wasDeletedAt(DROPBOX_VAULT),

    /** Looks for the vault again (it may have been restored from "Deleted files"). */
    async findAgain() {
      const { vault } = await this.load();
      if (!vault) throw gone('Secure Box still can’t find your vault in your Dropbox.');
    },

    /** Saves an open vault again after it was deleted, as in OneDrive: over its own key ring only. */
    async recreate({ keyringText, vaultText, kid }) {
      const { keyring } = await this.load();
      copies.reset();
      note = '';
      await dropbox.writeText(DROPBOX_KEYRING, keyringText, { over: isKeyringOf(keyring, kid) ? 'any' : '' });
      return this.createVault(vaultText);
    },

    /** The encrypted copies stored here: name -> { size }. */
    listBlobs: () => copies.list(),
    absent: (names, options) => copies.absent(names, options),

    /** Deletes the whole vault (its key ring, vault and encrypted files) to Dropbox's "Deleted files". */
    async removeAll() {
      await dropbox.remove(DROPBOX_VAULT);
      await dropbox.remove(DROPBOX_KEYRING);
      await dropbox.removeFolder(DROPBOX_FILES);
      note = left = '';
      copies.reset();
    },

    /**
     * After the vault moved away (migrate.js): it becomes `noteText`, a note of where it went, and
     * its key ring and encrypted files go to Dropbox's "Deleted files". `rev`: only if it's still
     * the version last read, as with a save ('conflict').
     */
    async retire(noteText, names = [], rev = '') {
      note = await dropbox.writeText(DROPBOX_VAULT, noteText, { over: rev || 'any' });
      await dropbox.remove(DROPBOX_KEYRING);
      await dropbox.removeFolder(DROPBOX_FILES);
      copies.reset();
    },

    /**
     * Stores a new encrypted copy under `name`: returns send(piece, offset, total) for the piece
     * writer. One that doesn't fit isn't sent: Dropbox would only say so at the very end.
     * `onSent()`: all of it was sent, and the next one can go. (Dropbox puts what was sent in its
     * place one request at a time, for all that wait then. The other clouds do that as part of
     * the last piece, so with them there's nothing to tell.) `coming()`: whether others are about
     * to be sent, as small ones go together.
     */
    async openUpload({ name, size, signal, onWait, onSent, coming, keep }) {
      const path = pathOf(name);
      const done = await room.take(size);
      const upload = dropbox.startUpload({ path, size, signal, onWait, onSent, coming, keep });
      const send = async (piece, offset, total) => {
        try {
          const id = await upload(piece, offset, total);
          if (id) done(true);
          return id;
        } catch (err) {
          done(false);
          throw err;
        }
      };
      const abort = async () => {
        done(false);
        await upload.abort();
      };
      return copies.track(name, Object.assign(send, { pieceSize: upload.pieceSize, pieceUnit: upload.pieceUnit, abort }));
    },

    /** Deletes an encrypted copy to "Deleted files" (one that's gone already counts as deleted). */
    async trash(name) {
      await dropbox.remove(pathOf(name));
      copies.forget(name);
    },

    /**
     * Deletes many encrypted copies in as few requests as Dropbox needs. `onTrashed(name)` hears of
     * each one that went. Resolves with the ones that stayed: [{ name, err }].
     */
    async trashMany(names, onTrashed = () => {}) {
      const nameOf = new Map(names.map((name) => [pathOf(name), name]));
      const stayed = await dropbox.removeMany([...nameOf.keys()], (path) => {
        copies.forget(nameOf.get(path));
        onTrashed(nameOf.get(path));
      });
      return stayed.map(({ path, err }) => ({ name: nameOf.get(path), err }));
    },
    readRange: async (name, start, end) => (await readCopy(name, start, end)).body,
    readBytes: async (name, start, end) => (await readAll((await readCopy(name, start, end)).body)).buffer,
  };
}

/**
 * The vault among `parts` (what Secure Box keeps in a Google Drive, or has in its bin: findParts):
 * its folder (root), key ring, vault file and encrypted files' folder; null where there's none.
 * Usually there's one vault, but an older one's folder can be taken out of the bin by hand, say.
 * `kid` names the one meant (its key). Without it, it's the one saved last, on every device.
 */
function vaultAmong(parts, kid = '') {
  const of = (kind) => parts.filter((f) => f.kind === kind);
  const savedLast = (a, b) => (b.modifiedTime || '').localeCompare(a.modifiedTime || '');
  const meant = (f) => !kid || f.kid === kid;
  const rings = of('keyring').filter(meant).sort(savedLast);
  const vaults = of('vault').filter(meant).sort(savedLast);
  // A key ring belongs to the vault beside it; one that was moved elsewhere, to any with its key.
  const fits = (ring, v) => ring.kid === v?.kid;
  const beside = (ring, v) => fits(ring, v) && ring.parents?.some((id) => v.parents?.includes(id));
  const ringsOf = (v) => rings.filter((ring) => beside(ring, v) || (fits(ring, v) && !vaults.some((other) => beside(ring, other))));
  const vault = vaults.find((v) => ringsOf(v).length) || vaults[0] || null;
  const keyring = ringsOf(vault).find((ring) => beside(ring, vault)) || ringsOf(vault)[0] || rings[0] || null;
  // Its folder. (One it was moved out of still takes its new files, unless it could be another vault's.)
  const roots = of('root');
  const root = roots.find((folder) => [vault, keyring].some((f) => f?.parents?.includes(folder.id))) || (roots.length === 1 && roots[0]) || null;
  const files = of('files').find((f) => f.parents?.includes(root?.id)) || (roots.length < 2 && of('files')[0]) || null;
  return { root, keyring, vault, files };
}

export function createCloudBackend(auth) {
  const drive = new Drive(() => auth.accessToken, accessOver(auth));
  const ids = { root: null, files: null, keyring: null, vault: null, note: false }; // note: the vault moved away from here

  // Google Drive takes a folder to its bin, or out of it, at once. What's in the folder follows only
  // some seconds later (15 for 300 files): until then it's listed, and says itself, as it was before.
  // So of what's in a folder, only the folder tells.
  const swept = new Set(); // the folders put in the bin from here
  const sweep = async (id, holds = []) => {
    await drive.trash(id);
    for (const folder of [id, ...holds]) swept.add(folder);
  };

  /**
   * The vault's parts that Drive lists: `here`, and `going`, the ones whose folder is in the bin (it
   * isn't listed itself). Usually nothing more is asked: only the Secure Box folder is in one that
   * isn't listed, My Drive itself most often.
   */
  async function listedParts() {
    const parts = await drive.findParts();
    const away = new Map(parts.map((f) => [f.id, false])); // a folder -> whether it's in the bin
    for (const { kind, parents: [folder] = [] } of parts) if (kind !== 'root' && folder && !away.has(folder)) away.set(folder, await inBin(folder));
    const goes = (f) => Boolean(away.get(f.parents?.[0]));
    return { here: parts.filter((f) => !goes(f)), going: parts.filter(goes) };
  }
  const findParts = async () => (await listedParts()).here;
  /** The vault's parts in the bin: what it lists, and what's `going` there. */
  async function binnedParts(going) {
    const binned = await drive.findParts({ trashed: true });
    return [...binned, ...going.filter((f) => !binned.some((b) => b.id === f.id))];
  }

  /** Whether a folder is in the bin: by itself, or with the one it's in. */
  async function inBin(id) {
    if (!id || swept.has(id)) return Boolean(id);
    const own = id === ids.files;
    const [folder, root] = await Promise.all([drive.folderState(id), own && ids.root ? drive.folderState(ids.root) : null]);
    if (!folder) return own; // deleted for good. (Any other can be one of yours, which Secure Box doesn't see.)
    if (folder.explicitlyTrashed) return true;
    const parent = folder.parents?.[0];
    const above = parent && parent === ids.root && own ? root : parent ? await drive.folderState(parent) : null;
    return (above || folder).trashed;
  }

  const copies = createCopies({
    listAll: (onPage) => drive.findCopies(onPage),
    findOne: (name) => drive.findCopy(name),
    missing: () => new GoogleError('not-found', 'This file’s encrypted copy is missing from your Google Drive.', 404),
    returning: shared(async () => {
      if (!ids.files) return new Map();
      const [stays, found] = await Promise.all([inBin(ids.files), drive.findCopies(undefined, { binnedWith: ids.files })]);
      return stays ? new Map() : found;
    }),
  });

  // Google Drive takes several files of one name, so a vault another device made since this place was
  // looked at has to be looked for (the others refuse a second one by themselves).
  let known = new Set(); // the key rings and vaults here then
  const taken = () => takenWords(new GoogleError('exists', '', 409), 'in your Google Drive');
  const madeSince = async () => (await findParts()).filter((f) => (f.kind === 'keyring' || f.kind === 'vault') && !known.has(f.id));

  async function makeVault(vaultText, kid) {
    const file = await drive.createText({
      name: VAULT_FILE_NAME,
      parentId: await rootFolder(),
      text: vaultText,
      appProperties: { [TAG]: 'vault', kid },
      description: 'Secure Box vault: your passwords, notes and file index, encrypted. Do not delete.',
    });
    ids.vault = file.id;
    return file.headRevisionId;
  }

  async function rootFolder() {
    ids.root ??= await drive.createFolder('Secure Box', null, 'root');
    return ids.root;
  }
  // Made with the first file. Several begin at once, and Google Drive would make a folder for each.
  const filesFolder = shared(async () => (ids.files ??= await drive.createFolder(FILES_FOLDER, await rootFolder(), 'files')));

  /** Puts the copies `names` in the bin that didn't go there with their folder: ones moved out of it. */
  async function trashStrays(names) {
    const named = new Set(names);
    for (const [name, { id, folder }] of await drive.findCopies()) if (named.has(name) && !swept.has(folder)) await drive.trash(id);
  }

  /**
   * The vault's revision. A vault put in the bin can still be read and written, so saving would
   * quietly go on into the bin: it's a GoogleError 'trashed' instead (and 'gone' once deleted for good).
   */
  async function head() {
    const { headRevisionId, trashed } = await drive.revisionState(ids.vault);
    if (trashed) throw new GoogleError('trashed', 'Your vault was moved to the bin in Google Drive.');
    return headRevisionId;
  }

  return {
    kind: 'cloud',
    provider: 'google',
    get identity() {
      return auth.identity;
    },
    ...accessOf(auth),
    // The streaming worker fetches the file from Drive itself, by Drive's id for it.
    describe: async (entry) => ({ source: 'drive', token: auth.accessToken, id: await copies.locate(entry.blob) }),

    async load() {
      const { here: parts, going } = await listedParts();
      known = new Set(parts.filter((f) => f.kind === 'keyring' || f.kind === 'vault').map((f) => f.id));
      const { root, files, keyring, vault } = vaultAmong(parts);
      ids.root = root?.id || null;
      ids.files = files?.id || null;
      if (!keyring && !vault) {
        // Nothing here: the Secure Box folder (or its files) may have been put in the bin by hand.
        // With more than one vault in there, `savedLast` says when the one saved last was: that one
        // comes out (restoreFromBin).
        const binned = await binnedParts(going);
        const its = vaultAmong(binned);
        if (its.keyring || its.vault) {
          Object.assign(ids, { keyring: its.keyring?.id || null, vault: its.vault?.id || null });
          const several = binned.filter((f) => f.kind === 'vault').length > 1;
          return { keyring: null, vault: null, inBin: true, savedLast: (several && its.vault.modifiedTime) || '' };
        }
        // Or it's a vault an earlier version of Secure Box made, tagged differently: say so, rather
        // than "deleted". `otherVersion`: 'here', or 'bin' once it was put in the bin to start over.
        if (await drive.hasEarlier()) return { keyring: null, vault: null, otherVersion: 'here' };
        if (await drive.hasEarlier({ trashed: true })) return { keyring: null, vault: null, otherVersion: 'bin' };
      }
      ids.keyring = keyring?.id || null;
      ids.vault = vault?.id || null;
      if (vault) copies.reload();
      const [keyringText, vaultText] = await Promise.all([keyring && drive.readText(keyring.id), vault && drive.readText(vault.id)]);
      ids.note = Boolean(vaultText && movedNote(vaultText));
      return { keyring: keyringText || null, vault: vault ? { text: vaultText, rev: vault.headRevisionId } : null };
    },

    /** Only the key ring (its text, or null): the one of the vault with this key, or without `kid` as load() finds it. The vault and its files aren't read. */
    async readKeyring(kid) {
      const { keyring } = vaultAmong(await findParts(), kid);
      ids.keyring = keyring?.id || null;
      return keyring ? drive.readText(keyring.id) : null;
    },

    async create({ keyringText, vaultText, kid }) {
      if ((await madeSince()).length) throw taken();
      const madeRoot = !ids.root;
      if (ids.note) {
        // A note that a vault moved away from here: a new vault takes its place, and that of a key
        // ring that was left with it (they go to the bin).
        for (const id of [ids.vault, ids.keyring]) if (id) await drive.trash(id);
        Object.assign(ids, { keyring: null, vault: null, note: false });
      }
      const parentId = await rootFolder();
      ids.keyring = (
        await drive.createText({
          name: KEYRING_FILE_NAME,
          parentId,
          text: keyringText,
          appProperties: { [TAG]: 'keyring', kid },
          description: 'Secure Box key ring: your master key, encrypted with your master password. Do not delete.',
        })
      ).id;
      const rev = await makeVault(vaultText, kid);
      // Two devices at the very same moment: each finds both now, and the one whose key ring was made
      // later takes its own files (just made, by nobody used) away again.
      const [first] = (await madeSince()).filter((f) => f.kind === 'keyring').sort((a, b) => (a.createdTime || '').localeCompare(b.createdTime || '') || a.id.localeCompare(b.id));
      if (first && first.id !== ids.keyring) {
        for (const id of [ids.vault, ids.keyring, madeRoot && ids.root]) if (id) await drive.remove(id);
        Object.assign(ids, { root: madeRoot ? null : ids.root, keyring: null, vault: null });
        throw taken();
      }
      return rev;
    },

    async createVault(vaultText, kid) {
      if ((await madeSince()).some((f) => f.kind === 'vault')) throw taken();
      return makeVault(vaultText, kid);
    },

    // The key ring is the same however often it's written: tried again freely.
    saveKeyring: (text) => drive.updateText(ids.keyring, text, { retry: 'safe' }),
    /** Saves the key ring, making its file if this place has none yet (a vault found without one). */
    async putKeyring(text, kid) {
      if (ids.keyring) return drive.updateText(ids.keyring, text, { retry: 'safe' });
      ids.keyring = (
        await drive.createText({
          name: KEYRING_FILE_NAME,
          parentId: await rootFolder(),
          text,
          appProperties: { [TAG]: 'keyring', kid },
          description: 'Secure Box key ring: your master key, encrypted with your master password. Do not delete.',
        })
      ).id;
    },
    freeSpace: () => drive.freeSpace(),
    storage: () => drive.storage(),
    vaultRevision: head,

    /**
     * Replaces the vault, but only over the version this window last read (`rev`). Drive can't
     * refuse a write that comes second, so: this browser's windows take turns (a lock), the
     * revision is checked right before writing, and afterwards Drive's history must show this
     * save straight after `rev`. If another device saved in between, this save replaced it:
     * GoogleError 'overwrote' names that save (`overwrote`) and this one (`rev`), and commit()
     * puts its change on top of the other device's and saves again.
     */
    writeVault(text, rev) {
      return withLock(`secure-box-save:${ids.vault}`, async () => {
        if (rev && (await head()) !== rev) throw new GoogleError('conflict', 'The vault changed on another device.');
        const written = await drive.updateText(ids.vault, text).catch((err) => {
          throw err?.status === 404 ? new GoogleError('gone', 'Your vault was deleted from Google Drive.', 404) : err;
        });
        const before = rev ? await drive.revisionBefore(ids.vault, written).catch(() => null) : null;
        if (before && before !== rev) throw Object.assign(new GoogleError('overwrote', 'Another device saved the vault at the same moment.'), { overwrote: before, rev: written });
        return written;
      });
    },
    /** What the vault held at an earlier revision (another device's save that this one replaced). */
    readRevision: (revisionId) => drive.readRevision(ids.vault, revisionId),

    /**
     * Earlier versions of the vault's file ('vault') or the key ring's ('keyring'), newest first,
     * without the current one: [{ id, at }]. Google Drive keeps a file's versions for 30 days, or
     * 100 of them (damaged.js).
     */
    versions: async (which) => (ids[which] ? drive.revisions(ids[which]) : []),
    readVersion: (which, id) => drive.readRevision(ids[which], id),

    /**
     * The vault as it is now: { text, rev }. `seen`: its revision, when just asked for. If another
     * device saved right then, the text is newer than `rev`: the next save is refused for that, and
     * takes the newer one in (commit).
     */
    async readVault(seen = '') {
      const rev = seen || (await head());
      return { text: await drive.readText(ids.vault), rev };
    },

    /**
     * Takes the vault out of the bin, the open one or the one load() found there: its folder first,
     * then what of it was put there by itself. Other vaults in there stay where they are, and so
     * does everything when it's out by then, taken out by hand.
     */
    async restoreFromBin() {
      const binned = await binnedParts((await listedParts()).going);
      swept.clear(); // from here on, Drive says it
      const own = [ids.keyring, ids.vault];
      if (!binned.some((f) => own.includes(f.id))) return;
      const foldersOf = (its) => binned.filter((f) => (f.kind === 'keyring' || f.kind === 'vault') && own.includes(f.id) === its).flatMap((f) => f.parents || []);
      const mine = foldersOf(true);
      const others = foldersOf(false).filter((id) => !mine.includes(id));
      const comesBack = { root: (f) => !others.includes(f.id), files: (f) => !f.parents?.some((id) => others.includes(id)), keyring: (f) => own.includes(f.id), vault: (f) => own.includes(f.id) };
      const back = binned.filter((f) => comesBack[f.kind](f));
      for (const item of [...back.filter((f) => f.kind === 'root'), ...back.filter((f) => f.kind !== 'root')]) await drive.untrash(item.id);
    },

    /**
     * Renames the vault's folder (after load()). For a vault Secure Box moved over from its
     * previous connection: Google Drive would otherwise show two folders called “Secure Box”.
     */
    async renameFolder(name) {
      if (ids.root) await drive.rename(ids.root, name);
    },

    /**
     * Looks for the vault with this key again: it may have been taken out of the bin, or saved
     * again by another device, as a new file. Another vault in the same Drive isn't it.
     */
    async findAgain(kid) {
      const { root, files, keyring, vault } = vaultAmong(await findParts(), kid);
      if (!vault) throw new GoogleError('gone', 'Secure Box still can’t find your vault in your Google Drive.');
      Object.assign(ids, { root: root?.id || null, files: files?.id || null, keyring: keyring?.id || null, vault: vault.id, note: false });
      copies.reload();
    },

    /**
     * Saves an open vault again after it was deleted for good: beside its own key ring, if only the
     * vault's file went, else in a new Secure Box folder with its key ring. Nothing of another
     * vault in the same Drive is touched. One saved again by another device: a GoogleError 'exists'.
     */
    async recreate({ keyringText, vaultText, kid }) {
      const parts = await findParts();
      const own = (kind) => parts.find((f) => f.kind === kind && f.kid === kid);
      if (own('vault')) throw new GoogleError('exists', 'Your vault is in your Google Drive again.', 409);
      const inside = (part, kind) => parts.find((f) => f.kind === kind && part?.parents?.includes(f.id));
      const root = inside(own('keyring'), 'root');
      const files = root && parts.find((f) => f.kind === 'files' && f.parents?.includes(root.id));
      Object.assign(ids, { root: root?.id || null, files: files?.id || null, keyring: own('keyring')?.id || null, vault: null, note: false });
      copies.reset();
      await this.putKeyring(keyringText, kid);
      return makeVault(vaultText, kid);
    },

    /**
     * The encrypted copies stored here: name -> { size }. Ones in a folder that's in the bin aren't,
     * though Google Drive may list them still: a move would count them as copied, and check them so.
     */
    async listBlobs() {
      const away = new Map([[ids.files, false]]); // a folder of copies -> whether it's in the bin
      const [found] = await Promise.all([drive.findCopies(), inBin(ids.files).then((gone) => away.set(ids.files, gone))]);
      for (const { folder } of found.values()) if (folder && !away.has(folder)) away.set(folder, await inBin(folder));
      return copies.list(found, ({ folder }) => !away.get(folder));
    },
    absent: (names, options) => copies.absent(names, options),

    /**
     * Deletes this vault to the bin: its Secure Box folder with everything in it, its own key
     * ring, vault and files folder if they were moved out of it, and the encrypted copies it names
     * (`names`) if they were. Nothing of another vault in the same Drive is touched.
     */
    async removeAll(names = []) {
      const parts = await findParts();
      const own = new Set([ids.files, ids.keyring, ids.vault].filter(Boolean));
      const inside = (part) => Boolean(ids.root && part.parents?.includes(ids.root));
      if (ids.root) await sweep(ids.root, parts.filter((part) => part.kind === 'files' && inside(part)).map((part) => part.id));
      for (const part of parts) if (own.has(part.id) && !inside(part)) await (part.kind === 'files' ? sweep(part.id) : drive.trash(part.id));
      await trashStrays(names);
      Object.assign(ids, { root: null, files: null, keyring: null, vault: null, note: false });
      copies.reset();
    },

    /**
     * After the vault moved away (migrate.js): it becomes `noteText`, a note of where it went, and
     * its key ring and encrypted files (`names`, wherever they are) go to the Google Drive bin.
     * `rev`: only if it's still the version last read, as with a save ('conflict', 'overwrote').
     */
    async retire(noteText, names = [], rev = '') {
      await this.writeVault(noteText, rev);
      if (ids.keyring) await drive.trash(ids.keyring);
      if (ids.files) await sweep(ids.files); // with the copies in it
      // (An earlier version of Secure Box could make a few of that folder.)
      for (const part of await findParts()) if (part.kind === 'files' && part.id !== ids.files && part.parents?.includes(ids.root)) await sweep(part.id);
      await trashStrays(names);
      Object.assign(ids, { files: null, keyring: null, note: true });
      copies.reset();
    },

    /** Stores a new encrypted copy under `name`: returns send(piece, offset, total) for the piece writer. */
    async openUpload({ name, size, signal, onWait, keep }) {
      copies.checked(name);
      await filesFolder();
      return copies.track(name, await drive.startUpload({ name, parentId: ids.files, size, appProperties: { [TAG]: 'blob', blob: name }, signal, onWait, keep }));
    },

    /** Moves an encrypted copy to the bin (one that's gone already counts as deleted). */
    async trash(name) {
      const id = await copies.find(name);
      if (!id) return;
      await drive.trash(id);
      copies.forget(name);
    },

    /**
     * Deletes an encrypted copy for good, past the bin: only one the vault never had (its save
     * was refused because the storage is full: files.js), where the bin would keep using space.
     */
    async discard(name) {
      const id = await copies.find(name);
      if (!id) return;
      await drive.remove(id);
      copies.forget(name);
    },
    readRange: async (name, start, end) => drive.readRange(await copies.locate(name), start, end),
    readBytes: async (name, start, end) => (await readAll(await drive.readRange(await copies.locate(name), start, end))).buffer,
  };
}
