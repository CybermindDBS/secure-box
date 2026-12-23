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
import { Drive, GoogleError, TAG } from './google.js';
import { KEYRING_FILE_NAME, parseKeyring } from './keyring.js';
import { MicrosoftError, OneDrive } from './microsoft.js';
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
 * copy stored since (by another device) on its own.
 *   listAll()      -> Map name -> { id, size }
 *   findOne(name)  -> { id, size }, or null if there's none
 *   missing()      -> the error for a copy that isn't there
 */
export function createCopies({ listAll, findOne, missing }) {
  let known = new Map();
  let listing = null;

  const checked = (name) => {
    if (!isBlobName(name)) throw new Error('Not an encrypted copy of this vault.');
    return name;
  };

  /** A copy's id, or null if there's none. */
  async function find(name) {
    checked(name);
    if (!known.has(name) && listing) await listing.catch(() => {});
    if (!known.has(name)) {
      const found = await findOne(name);
      if (found) known.set(name, found);
    }
    return known.get(name)?.id || null;
  }

  /** Forgets what was found (the vault was loaded again) and lists the copies anew, meanwhile. */
  function reload() {
    known = new Map();
    const run = listAll().then((found) => {
      if (listing === run) for (const [name, at] of found) if (!known.has(name)) known.set(name, at);
      return found;
    });
    listing = run;
    run.catch(() => {}); // then each copy is looked up on its own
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
     * it looked up on its own, as it may have been stored since. `fresh`: each one is looked up
     * anew, as it may have been deleted, or put back, since.
     */
    async absent(names, { fresh = false } = {}) {
      if (fresh) for (const name of names) known.delete(name);
      else if (!listing || !(await listing.then(() => true, () => false))) {
        reload();
        await listing;
      }
      // Each one not in the listing is looked up on its own, a few at a time.
      const gone = new Array(names.length).fill(false);
      let next = 0;
      const worker = async () => {
        while (next < names.length) {
          const i = next++;
          if (!(await find(names[i]))) gone[i] = true;
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, names.length) }, worker));
      return names.filter((_, i) => gone[i]);
    },
    /** Every copy stored here, listed afresh: name -> { size }. */
    async list() {
      const found = await listAll();
      for (const [name, at] of found) known.set(name, at);
      return new Map([...found].map(([name, { size }]) => [name, { size }]));
    },
    /** The upload's `send`, remembering where the new copy went once it's complete. */
    track(name, send) {
      const tracked = async (piece, offset, total) => {
        const id = await send(piece, offset, total);
        if (id) known.set(name, { id, size: total });
        return id;
      };
      return Object.assign(tracked, { pieceSize: send.pieceSize, abort: send.abort });
    },
    forget(name) {
      known.delete(name);
    },
  };
}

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
    listAll: async () => (ids.files ? new Map((await od.listFolder(ids.files)).map((f) => [f.name, { id: f.id, size: f.size }])) : new Map()),
    findOne: (name) => od.fileAt(`${FILES_FOLDER}/${name}`),
    missing: () => new MicrosoftError('not-found', 'This file’s encrypted copy is missing from your OneDrive.', 404),
  });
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

    async create({ keyringText, vaultText, kid }) {
      if (ids.note) {
        // A note that a vault moved away from here: a new vault takes its place, and that of a key
        // ring that was left with it.
        for (const id of [ids.vault, ids.keyring]) if (id) await od.remove(id);
        Object.assign(ids, { keyring: null, vault: null, note: false });
      }
      ids.keyring = (await od.createText(KEYRING_FILE_NAME, keyringText)).id;
      return this.createVault(vaultText, kid);
    },

    async createVault(vaultText) {
      const item = await od.createText(VAULT_FILE_NAME, vaultText);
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

    async readVault() {
      for (let attempt = 0; attempt < 3; attempt++) {
        const before = await orGone(od.revision(ids.vault));
        const text = await orGone(od.readText(ids.vault));
        if ((await orGone(od.revision(ids.vault))) === before) return { text, rev: before };
      }
      throw new Error('The vault keeps changing on another device. Try again in a moment.');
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
     * its key ring and encrypted files go to OneDrive's recycle bin.
     */
    async retire(noteText) {
      await od.updateText(ids.vault, noteText);
      if (ids.keyring) await od.remove(ids.keyring);
      if (ids.files) await od.remove(ids.files);
      Object.assign(ids, { files: null, keyring: null, note: true });
      copies.reset();
    },

    /** Stores a new encrypted copy under `name`: returns send(piece, offset, total) for the piece writer. */
    async openUpload({ name, signal, onWait }) {
      copies.checked(name);
      if (!ids.files) {
        try {
          ids.files = await od.folder(FILES_FOLDER);
        } catch (err) {
          // Some OneDrives refuse to make a folder outright (an error of their own): uploading
          // into it by name makes it.
          if (!['drive', 'busy', 'not-found'].includes(err.code)) throw err;
          return copies.track(name, await od.startUpload({ folderName: FILES_FOLDER, name, signal, onWait }));
        }
      }
      return copies.track(name, await od.startUpload({ parentId: ids.files, name, signal, onWait }));
    },

    /** Deletes an encrypted copy to the recycle bin (one that's gone already counts as deleted). */
    async trash(name) {
      const id = await copies.find(name);
      if (!id) return;
      await od.remove(id);
      copies.forget(name);
    },
    readRange: async (name, start, end) => (await od.readRange(await copies.locate(name), start, end)).body,
    readBytes: async (name, start, end) => (await od.readRange(await copies.locate(name), start, end)).arrayBuffer(),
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
    describe: async (entry) => ({ source: 'link', links: [dropbox.streamSource(pathOf(entry.blob))] }),

    async load() {
      const [keyring, vault] = await Promise.all([dropbox.readText(DROPBOX_KEYRING), dropbox.readText(DROPBOX_VAULT)]);
      if (vault) copies.reload();
      note = vault && movedNote(vault.text) ? vault.rev : '';
      left = (note && keyring?.rev) || '';
      return { keyring: keyring?.text || null, vault };
    },

    async create({ keyringText, vaultText }) {
      left = await dropbox.writeText(DROPBOX_KEYRING, keyringText, { over: left });
      const rev = await this.createVault(vaultText);
      left = '';
      return rev;
    },

    async createVault(vaultText) {
      // A note that a vault moved away from here: a new vault takes its place.
      const rev = await dropbox.writeText(DROPBOX_VAULT, vaultText, { over: note });
      note = '';
      return rev;
    },

    saveKeyring: async (text) => void (await dropbox.writeText(DROPBOX_KEYRING, text, { over: 'any' })),
    /** Saves the key ring, making its file if this place has none yet (a vault found without one). */
    putKeyring: async (text) => void (await dropbox.writeText(DROPBOX_KEYRING, text, { over: 'any' })),
    freeSpace: async () => (await dropbox.storage()).free,
    storage: () => dropbox.storage(),

    async vaultRevision() {
      const found = await dropbox.fileAt(DROPBOX_VAULT);
      if (!found) throw gone();
      return found.rev;
    },
    writeVault: (text, rev) => dropbox.writeText(DROPBOX_VAULT, text, { over: rev || 'any' }),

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
     * its key ring and encrypted files go to Dropbox's "Deleted files".
     */
    async retire(noteText) {
      note = await dropbox.writeText(DROPBOX_VAULT, noteText, { over: 'any' });
      await dropbox.remove(DROPBOX_KEYRING);
      await dropbox.removeFolder(DROPBOX_FILES);
      copies.reset();
    },

    /**
     * Stores a new encrypted copy under `name`: returns send(piece, offset, total) for the piece
     * writer. One that doesn't fit isn't sent: Dropbox would only say so at the very end.
     * `onSent()`: all of it was sent, and the next one can go. (Dropbox puts what was sent in its
     * place one request at a time, for all that wait then. The other clouds do that as part of
     * the last piece, so with them there's nothing to tell.)
     */
    async openUpload({ name, size, signal, onWait, onSent }) {
      const path = pathOf(name);
      const done = await room.take(size);
      const upload = dropbox.startUpload({ path, signal, onWait, onSent });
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
      return copies.track(name, Object.assign(send, { pieceSize: upload.pieceSize, abort }));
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
    readBytes: async (name, start, end) => (await readCopy(name, start, end)).arrayBuffer(),
  };
}

export function createCloudBackend(auth) {
  const drive = new Drive(() => auth.accessToken, accessOver(auth));
  const ids = { root: null, files: null, keyring: null, vault: null, note: false }; // note: the vault moved away from here
  const copies = createCopies({
    listAll: () => drive.findCopies(),
    findOne: (name) => drive.findCopy(name),
    missing: () => new GoogleError('not-found', 'This file’s encrypted copy is missing from your Google Drive.', 404),
  });

  async function rootFolder() {
    ids.root ??= await drive.createFolder('Secure Box', null, 'root');
    return ids.root;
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
      const items = await drive.findParts();
      const of = (kind) => items.filter((f) => f.kind === kind);
      ids.root = of('root')[0]?.id || null;
      ids.files = (of('files').find((f) => f.parents?.includes(ids.root)) || of('files')[0])?.id || null;
      const keyring = of('keyring')[0] || null;
      const vault = (keyring && of('vault').find((v) => v.kid === keyring.kid)) || of('vault')[0] || null;
      if (!keyring && !vault) {
        // Nothing here: the Secure Box folder (or its files) may have been put in the bin by hand.
        const binned = await drive.findParts({ trashed: true });
        if (binned.some((f) => f.kind === 'keyring' || f.kind === 'vault')) return { keyring: null, vault: null, inBin: true };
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

    async create({ keyringText, vaultText, kid }) {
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
      return this.createVault(vaultText, kid);
    },

    async createVault(vaultText, kid) {
      const file = await drive.createText({
        name: VAULT_FILE_NAME,
        parentId: await rootFolder(),
        text: vaultText,
        appProperties: { [TAG]: 'vault', kid },
        description: 'Secure Box vault: your passwords, notes and file index, encrypted. Do not delete.',
      });
      ids.vault = file.id;
      return file.headRevisionId;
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

    async readVault() {
      // Revision before and after the read must agree, or another device wrote in between.
      for (let attempt = 0; attempt < 3; attempt++) {
        const before = await head();
        const text = await drive.readText(ids.vault);
        if ((await head()) === before) return { text, rev: before };
      }
      throw new Error('The vault keeps changing on another device. Try again in a moment.');
    },

    /** Takes Secure Box's folder and files out of the bin: the folder first, then anything binned on its own. */
    async restoreFromBin() {
      const binned = await drive.findParts({ trashed: true });
      for (const item of [...binned.filter((f) => f.kind === 'root'), ...binned.filter((f) => f.kind !== 'root')]) await drive.untrash(item.id);
    },

    /**
     * Renames the vault's folder (after load()). For a vault Secure Box moved over from its
     * previous connection: Google Drive would otherwise show two folders called “Secure Box”.
     */
    async renameFolder(name) {
      if (ids.root) await drive.rename(ids.root, name);
    },

    /** Looks for the vault again (it may have been taken out of the bin). */
    async findAgain() {
      const { vault } = await this.load();
      if (!vault) throw new GoogleError('gone', 'Secure Box still can’t find your vault in your Google Drive.');
    },

    /**
     * Saves an open vault again after it was deleted for good: beside its own key ring, if only the
     * vault's file went, else in a new Secure Box folder with its key ring. Nothing of another
     * vault in the same Drive is touched. One saved again by another device: a GoogleError 'exists'.
     */
    async recreate({ keyringText, vaultText, kid }) {
      const parts = await drive.findParts();
      const own = (kind) => parts.find((f) => f.kind === kind && f.kid === kid);
      if (own('vault')) throw new GoogleError('exists', 'Your vault is in your Google Drive again.', 409);
      const inside = (part, kind) => parts.find((f) => f.kind === kind && part?.parents?.includes(f.id));
      const root = inside(own('keyring'), 'root');
      const files = root && parts.find((f) => f.kind === 'files' && f.parents?.includes(root.id));
      Object.assign(ids, { root: root?.id || null, files: files?.id || null, keyring: own('keyring')?.id || null, vault: null, note: false });
      copies.reset();
      await this.putKeyring(keyringText, kid);
      return this.createVault(vaultText, kid);
    },

    /** The encrypted copies stored here: name -> { size }. */
    listBlobs: () => copies.list(),
    absent: (names, options) => copies.absent(names, options),

    /**
     * Deletes this vault to the bin: its Secure Box folder with everything in it, its own key
     * ring, vault and files folder if they were moved out of it, and the encrypted copies it names
     * (`names`) if they were. Nothing of another vault in the same Drive is touched.
     */
    async removeAll(names = []) {
      const parts = await drive.findParts();
      const own = new Set([ids.files, ids.keyring, ids.vault].filter(Boolean));
      if (ids.root) await drive.trash(ids.root);
      for (const part of parts) {
        if (own.has(part.id) && !(ids.root && part.parents?.includes(ids.root))) await drive.trash(part.id);
      }
      // What's left of its copies (not in the bin with its folder): those moved out of it.
      const named = new Set(names);
      for (const [name, { id }] of await drive.findCopies()) if (named.has(name)) await drive.trash(id);
      Object.assign(ids, { root: null, files: null, keyring: null, vault: null, note: false });
      copies.reset();
    },

    /**
     * After the vault moved away (migrate.js): it becomes `noteText`, a note of where it went, and
     * its key ring and encrypted files (`names`, wherever they are) go to the Google Drive bin.
     */
    async retire(noteText, names = []) {
      await drive.updateText(ids.vault, noteText);
      if (ids.keyring) await drive.trash(ids.keyring);
      if (ids.files) await drive.trash(ids.files); // with the copies in it
      const named = new Set(names);
      for (const [name, { id }] of await drive.findCopies()) if (named.has(name)) await drive.trash(id); // ones moved out of it
      Object.assign(ids, { files: null, keyring: null, note: true });
      copies.reset();
    },

    /** Stores a new encrypted copy under `name`: returns send(piece, offset, total) for the piece writer. */
    async openUpload({ name, size, signal, onWait }) {
      copies.checked(name);
      ids.files ??= await drive.createFolder(FILES_FOLDER, await rootFolder(), 'files');
      return copies.track(name, await drive.startUpload({ name, parentId: ids.files, size, appProperties: { [TAG]: 'blob', blob: name }, signal, onWait }));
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
    readBytes: async (name, start, end) => new Response(await drive.readRange(await copies.locate(name), start, end)).arrayBuffer(),
  };
}
