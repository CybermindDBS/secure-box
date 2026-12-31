/**
 * The "This device" vault: passwords and files kept on this device only. It works like the cloud
 * vaults (same key ring, same encryption, same app), but nothing in it is ever uploaded.
 *
 * Where it lives
 *   folder   a folder you choose (Chrome and Edge on computers, Chrome on Android): ordinary
 *            encrypted files you can see, copy and back up. The browser asks once per visit to
 *            allow it. One that another app syncs is fine too, but when two devices save before
 *            it has, that app keeps just one of the two vault files, or puts the other aside,
 *            where Secure Box never reads it: the app says so once.
 *   browser  an experiment, off in production (experiments.js): the browser's private storage
 *            for Secure Box (the "origin private file system"). Works in every modern browser,
 *            phones included, but isn't visible as files, goes away if someone clears this site's
 *            data, and stays behind at this address if Secure Box moves to another; we ask for
 *            persistent storage (the browser then never clears it on its own) and make backups easy.
 *
 * Layout, in either place, exactly as in the clouds (a vault is the same everywhere):
 *   Secure Box Key Ring.json   the key ring (your master key, locked)
 *   Secure Box Vault.json      the vault: passwords, folders, files and their keys, encrypted
 *   Encrypted files/<name>     one encrypted copy per file (fileformat.js), named in the vault
 * In the browser, each vault has a folder named after its master key's id. In a chosen folder,
 * the vault sits in a "Secure Box" subfolder; anything else found there was put in by hand and is
 * still unencrypted, so the app offers to encrypt it (strays()).
 */
import { isEncryptedCopy } from './fileformat.js';
import { BoxError, zipEntries, zipEntryData, zipFolder } from './localbox.js';
import { KEYRING_FILE_NAME, parseKeyring } from './keyring.js';
import { FILES_FOLDER, VAULT_FILE_NAME, isBlobName, parseEnvelope } from './vault.js';
import { BROWSER_VAULT } from '../experiments.js';
import { takenWords, worded } from './failure.js';

const VAULT_DIR = 'Secure Box';
const KEYRING = KEYRING_FILE_NAME;
const INDEX = VAULT_FILE_NAME;
const FILES = FILES_FOLDER;
const BACKUP_FORMAT = 'secure-box-backup';
const BACKUP_VERSION = 1;
/** The day of `time` where you are (YYYY-MM-DD), for a file name: not in UTC, which can be another day. */
const localDay = (time) => {
  const d = new Date(time);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const DB_NAME = 'secure-box-local';
const IGNORED = /^(\..*|desktop\.ini|thumbs\.db|.*\.crswap)$/i; // hidden files, OS clutter, a browser's half-written files
// Copies of the key ring or vault that a sync service made when two computers changed them at
// once ("Secure Box Vault (1).json", "Secure Box Vault-LAPTOP.json"): Secure Box's own, never
// files put in by hand.
const OWN_COPY = /^Secure Box (Vault|Key Ring)\b.*\.json$/i;
const COPY_NAME = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i; // an encrypted copy's, anywhere in a file's name

/** Why a vault kept in the browser is gone. */
export const BROWSER_GONE = 'This site’s data in the browser was cleared (in the browser’s settings, by a clean-up tool, or by the browser itself to free up space), and your vault in this browser went with it.';

export class LocalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LocalError';
    this.code = code;
  }
}

/** What this browser can do. On iPhone and iPad, only Home Screen apps are safe from Safari's 7-day clean-up. */
export function localSupport() {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
  return {
    // The browser's own storage: only where that experiment is on (experiments.js).
    browser: BROWSER_VAULT && typeof navigator.storage?.getDirectory === 'function' && typeof FileSystemFileHandle !== 'undefined' && 'createWritable' in FileSystemFileHandle.prototype,
    folder: typeof window.showDirectoryPicker === 'function',
    ios,
    standalone,
  };
}

// ---------------------------------------------------------------------------
// Chosen folders are remembered per master key id in IndexedDB (a handle, no secrets)
// ---------------------------------------------------------------------------
function idb(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('folders');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('folders', mode);
      const request = run(tx.objectStore('folders'));
      tx.oncomplete = () => {
        db.close();
        resolve(request?.result);
      };
      tx.onerror = tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

const spaceKey = (kid, demo) => (demo ? `demo:${kid}` : kid);

async function browserBase(demo, create) {
  const opfs = await navigator.storage.getDirectory();
  return opfs.getDirectoryHandle(demo ? 'secure-box-demo' : 'secure-box', { create });
}

async function has(dir, name, kind = 'file') {
  try {
    await (kind === 'file' ? dir.getFileHandle(name) : dir.getDirectoryHandle(name));
    return true;
  } catch {
    return false;
  }
}

/**
 * What `read(file)` makes of the file `open()` finds (null: there's none). Once another window or an
 * app that syncs has replaced it, what was opened before can't be read any more: it's opened again.
 */
async function readAgain(open, read) {
  for (let attempt = 0; ; attempt++) {
    const file = await open();
    try {
      return file && (await read(file));
    } catch (err) {
      if (attempt === 4 || (err?.name !== 'NotFoundError' && err?.name !== 'NotReadableError')) throw err;
      await new Promise((resolve) => setTimeout(resolve, 40 * 2 ** attempt)); // 0.6 s in all
    }
  }
}
const textOf = (file) => file.text();

/** The vault's own folder inside a chosen folder (or the chosen folder itself, if that's the one). */
async function folderRoot(picked, create) {
  if ((await has(picked, INDEX)) || (await has(picked, KEYRING))) return picked;
  return picked.getDirectoryHandle(VAULT_DIR, { create });
}

/** The key id of the vault in a vault's own folder, by its key ring; null without one that can be read. */
async function kidIn(root) {
  try {
    return JSON.parse(await readAgain(async () => (await root.getFileHandle(KEYRING)).getFile(), textOf)).kid || null;
  } catch {
    return null;
  }
}

/** The key id of the vault in a chosen folder (in it, or in its "Secure Box" folder), or null if it holds none. */
export async function vaultIn(picked) {
  try {
    return await kidIn(await folderRoot(picked, false));
  } catch {
    return null;
  }
}

/** Whether a chosen folder holds a vault, even one whose key ring or vault file is missing or damaged. */
export async function holdsVault(picked) {
  const root = await folderRoot(picked, false).catch(() => null);
  return Boolean(root) && ((await has(root, KEYRING)) || (await has(root, INDEX)));
}

/** Whether a chosen folder is one where a vault keeps its encrypted files: a vault made in there would go when that one is deleted or moved. */
export async function isFilesFolder(picked) {
  if (picked.name !== FILES || (await holdsVault(picked))) return false;
  for await (const [name] of picked.entries()) if (isBlobName(name)) return true;
  return false;
}

/**
 * The local vaults on this device: [{ kid, where, handle?, name, ready }]. `ready` is false for
 * a folder that needs permission again.
 */
export async function findLocalVaults({ demo = false } = {}) {
  const support = localSupport();
  const found = [];
  if (support.folder && !demo) {
    const keys = await idb('readonly', (s) => s.getAllKeys()).catch(() => []);
    for (const kid of keys || []) {
      const handle = await idb('readonly', (s) => s.get(kid)).catch(() => null);
      if (!handle) continue;
      let permission = 'prompt';
      try {
        permission = await handle.queryPermission({ mode: 'readwrite' });
      } catch {
        /* treated as "ask again" */
      }
      found.push({ kid, where: 'folder', handle, name: handle.name, ready: permission === 'granted' });
    }
  }
  if (BROWSER_VAULT && support.browser) {
    try {
      const base = await browserBase(demo, false);
      for await (const [kid, dir] of base.entries()) {
        if (dir.kind !== 'directory' || !(await has(dir, INDEX)) || !(await has(dir, KEYRING))) continue;
        found.push({ kid, where: 'browser', name: 'This browser', ready: true });
      }
    } catch {
      /* no local vault in this browser */
    }
  }
  return found;
}

/**
 * The browser's "File editing" setting is off (for this site, for every site, or by an
 * organization): it then refuses every folder at once, with no window and no question. The words
 * say "turn it on", as its choices are called differently on Android. `what`: what Secure Box
 * can't do; `then`: what to do once it's on.
 */
const editingOff = (what, then) =>
  worded(new LocalError('editing-off', ''), `Your browser has “File editing” turned off for this site, so Secure Box can’t ${what}`, `turn it on in the browser’s site settings, then ${then}`);

/** Why the browser's folder window didn't open (`err`, from showDirectoryPicker), in words. */
export function folderWindowFailed(err) {
  // For the setting, Chrome has only its general words; its other refusals say why ("File picker already active.").
  if (err.name === 'NotAllowedError' && /not allowed by the user agent or the platform/i.test(err.message)) return editingOff('use a folder', 'choose a folder');
  const said = String(err.message || err.name).replace(/^Failed to execute '\w+' on '\w+': /, '').trim().replace(/[.!]\s*$/, '');
  return worded(new LocalError('folder-window', ''), `Your browser couldn’t open its folder window: “${said}”`, 'choose a folder again');
}

/**
 * Asks for access to a remembered folder again; needs a click. Resolves false when you say no, and
 * throws when the browser refuses without asking ("File editing" is off). It then goes on refusing
 * that folder, even with the setting on again, until every Secure Box tab was closed.
 */
export async function allowFolder(handle) {
  const answer = await handle.requestPermission({ mode: 'readwrite' });
  if (answer === 'denied') throw editingOff(`open “${handle.name}”`, 'close Secure Box and open it again');
  return answer === 'granted';
}

export async function forgetFolder(kid, { demo = false } = {}) {
  await idb('readwrite', (s) => s.delete(spaceKey(kid, demo))).catch(() => {});
}

// ---------------------------------------------------------------------------
// Moving and deleting touch only a vault's own entries (key ring, vault, files), so anything
// else in a chosen folder stays where it is.
// ---------------------------------------------------------------------------
const ignoreMissing = (err) => {
  if (err?.name !== 'NotFoundError') throw err;
};

async function isEmpty(dir) {
  return Boolean((await dir.entries().next()).done);
}

/** False once a directory was deleted (or moved) outside Secure Box: then everything on its handle fails. */
const reachable = (dir) => dir.entries().next().then(() => true, () => false);

/** Deletes a vault's own entries from its directory, the key ring first: a delete that stops halfway leaves no vault. */
export async function removeVault(dir) {
  for (const name of [KEYRING, INDEX]) await dir.removeEntry(name).catch(ignoreMissing);
  const files = await dir.getDirectoryHandle(FILES).catch(() => null);
  if (files && (await holdsVault(files))) {
    // Another vault was set up in there (isFilesFolder): only this one's copies go.
    const copies = [];
    for await (const [name] of files.entries()) if (isBlobName(name)) copies.push(name);
    for (const name of copies) await files.removeEntry(name).catch(ignoreMissing);
    return;
  }
  await dir.removeEntry(FILES, { recursive: true }).catch(ignoreMissing);
}

// ---------------------------------------------------------------------------
// The backend (same calls as the cloud ones in backend.js)
// ---------------------------------------------------------------------------
/**
 * `kid` names an existing vault in the browser (or comes with create()); `handle` is a chosen
 * folder. `existing`: a vault this device had is expected here, so finding none means it was
 * deleted or moved outside Secure Box. `notify()` runs after each save, so other windows can
 * reload; `onGone(err)` once the vault turns out to be gone, whatever was being done with it.
 */
export function createLocalBackend({ where = 'browser', handle = null, kid = null, demo = false, existing = false, notify = () => {}, onGone = () => {} }) {
  let root = null;
  let filesDir = null;
  let stamp = '';
  let currentKid = kid;
  let lost = null; // set once the vault turns out to be gone (see goneError)

  const taken = () => takenWords(new LocalError('exists', ''), where === 'folder' ? `in “${handle.name}”` : 'on this device');
  const lockName = () => `secure-box-local:${where}:${spaceKey(currentKid || handle?.name || 'new', demo)}`;
  const withLock = (run) => (navigator.locks ? navigator.locks.request(lockName(), run) : run());

  async function open(create = false) {
    if (lost) throw lost; // never quietly make a new, empty vault where the old one was
    if (root) return root;
    if (where === 'folder') {
      try {
        root = await folderRoot(handle, create);
      } catch (err) {
        throw err.name === 'NotFoundError' ? await goneError() : err;
      }
    } else {
      if (!BROWSER_VAULT || !currentKid) throw new LocalError('missing', 'There is no vault on this device yet.');
      try {
        root = await (await browserBase(demo, create)).getDirectoryHandle(currentKid, { create });
      } catch (err) {
        throw err.name === 'NotFoundError' && existing ? await goneError() : err;
      }
    }
    // The encrypted files' folder is made when a file first needs it, so a vault found emptied
    // is left exactly as it was found.
    filesDir = await root.getDirectoryHandle(FILES, { create }).catch((err) => {
      if (err.name === 'NotFoundError') return null;
      throw err;
    });
    return root;
  }

  /** The encrypted files' folder, made first if `create`; null while there's none. */
  async function filesFolder(create = false) {
    const top = await open(create);
    if (!filesDir && create) {
      try {
        filesDir = await top.getDirectoryHandle(FILES, { create: true });
      } catch (err) {
        throw await notFound(err);
      }
    }
    return filesDir;
  }

  /**
   * The vault was deleted or moved outside Secure Box (`emptied`: its folder is still there, but
   * not its files). From now on every call says so, until findAgain() finds it again; the app
   * hears of it once, through onGone().
   */
  async function goneError(emptied = false) {
    const top = root;
    root = null;
    filesDir = null;
    if (lost) return lost;
    let message;
    const held = existing || currentKid; // (false for a place a vault is only on its way to)
    if (BROWSER_VAULT && where === 'browser') message = BROWSER_GONE;
    else if (!(await reachable(handle))) message = `The folder “${handle.name}”${held ? ' that held your vault on this device' : ''} can’t be found. If it’s on a USB or network drive, connect it again.`;
    else if (!held) message = `The “${VAULT_DIR}” folder in “${handle.name}” was moved or deleted meanwhile.`;
    else if (emptied && top && (await has(top, KEYRING))) message = `Your vault’s file isn’t in “${handle.name}” any more: it was moved or deleted.`;
    else if (emptied) message = `Your vault’s files aren’t in “${handle.name}” any more: they were moved or deleted.`;
    else message = `Your vault isn’t in “${handle.name}” any more: its “${VAULT_DIR}” folder was moved or deleted.`;
    lost = new LocalError('gone', message);
    onGone(lost);
    return lost;
  }

  /** After a "not found": is just that one entry missing, or the whole vault? */
  async function stillThere() {
    const top = root;
    if (!top || !(await reachable(top))) return false;
    return (await has(top, INDEX)) || (await has(top, KEYRING));
  }

  /** `err`, or the vault's own "gone" error when a "not found" came from the vault going. */
  async function notFound(err) {
    return err?.name === 'NotFoundError' && !(await stillThere()) ? goneError() : err;
  }

  async function readFile(name) {
    const top = await open();
    try {
      return await (await top.getFileHandle(name)).getFile();
    } catch (err) {
      if (err.name !== 'NotFoundError') throw err;
      if (!(await reachable(top))) throw await goneError();
      return null;
    }
  }

  /** What `read` makes of the vault's file, or its key ring's; null when there's none. */
  const readNow = (name, read) => readAgain(() => readFile(name), read);
  const revision = async () => (await readNow(INDEX, stampOf)) || '';
  const wholeVault = () => readNow(INDEX, async (file) => ({ text: await file.text(), rev: await stampOf(file) }));

  async function writeFile(name, text) {
    let handleOf;
    let dir;
    let added = false; // it wasn't there: an empty one left behind would pass for a damaged one
    try {
      dir = await open(true);
      added = !(await has(dir, name));
      handleOf = await dir.getFileHandle(name, { create: true });
    } catch (err) {
      throw err.name === 'NotFoundError' ? await goneError() : asLocal(err, { file: name });
    }
    let writable = null;
    try {
      writable = await handleOf.createWritable(); // replaces the old file in one step, on close()
      await writable.write(text);
      await writable.close();
    } catch (err) {
      // The half-written copy goes (it would take up space); the file itself is as it was.
      await writable?.abort().catch(() => {});
      if (added && (await handleOf.getFile().catch(() => null))?.size === 0) await dir.removeEntry(name).catch(() => {});
      throw asLocal(await notFound(err), { file: name, unchanged: true });
    }
    return handleOf.getFile().catch(async (err) => {
      throw asLocal(await notFound(err), { file: name });
    });
  }

  /**
   * A failure of the disk (a DOMException) as a LocalError that says what happened and what to
   * do: `file` is the one it happened to (the vault's, the key ring's, or an encrypted copy's),
   * `reading` whether it was being read; `unchanged`: what was on the disk stayed as it was.
   * Anything else is returned as it is.
   */
  function asLocal(err, { file = INDEX, reading = false, unchanged = false } = {}) {
    if (!(err instanceof DOMException) || err.name === 'AbortError') return err;
    const folder = where === 'folder' ? `“${handle.name}”` : '';
    const what = file === INDEX || file === KEYRING ? 'your vault’s file' : 'a file in your vault’s folder';
    const made = (code, why, advice) => Object.assign(worded(new LocalError(code, ''), why, advice), { unchanged, detail: err.name });
    console.warn(`Secure Box: the disk said ${err.name}.`, err.message);
    switch (err.name) {
      case 'NotAllowedError':
      case 'SecurityError':
        return folder ? made('permission', `The browser took back Secure Box’s permission to use ${folder}`, 'allow it again') : made('permission', 'The browser refused Secure Box access to its storage', 'try again');
      case 'QuotaExceededError':
        return folder ? made('disk-full', `The drive with the folder ${folder} is full`, 'free up space on this computer, then try again') : made('disk-full', 'This browser’s storage for Secure Box is full', 'free up space on this computer, then try again');
      case 'NoModificationAllowedError':
      case 'InvalidModificationError':
        return made('in-use', `Another program on this computer is using ${what} (a backup or sync app, say)`, 'try again in a moment');
      case 'NotFoundError': // the vault is there (else it's "gone", see notFound), so it's only this file
        return made('in-use', 'A file in your vault’s folder was replaced or deleted just now (by another window, or by a backup or sync app, say)', 'try again in a moment');
      case 'InvalidStateError':
        if (!reading) return made('in-use', `Another program on this computer is using ${what} (a backup or sync app, say)`, 'try again in a moment');
      // falls through: it changed while it was being read
      case 'NotReadableError': {
        const which = file === INDEX || file === KEYRING ? 'your vault' : 'this file';
        return folder
          ? made('unreadable', `Couldn’t read ${which} from ${folder}`, 'if a cloud app keeps this folder online-only, connect to the internet, or set the folder to stay on this device')
          : made('unreadable', `Couldn’t read ${which} from this browser’s storage`, 'try again');
      }
      default: {
        // Something Secure Box doesn't know of: the browser's own words, quoted as theirs.
        const said = String(err.message || err.name).trim().replace(/[.!]\s*$/, '');
        return made('disk', `${folder ? `The disk with ${folder}` : 'This browser’s storage'} answered with an error: “${said}”`, 'try again');
      }
    }
  }

  /** `run`, with what the disk says put in words (asLocal). */
  const inWords = (run, options) =>
    async function guarded(...args) {
      try {
        return await run.apply(this, args);
      } catch (err) {
        throw asLocal(err, options);
      }
    };

  /**
   * The vault file's revision: when it was saved, and the random salt that save sealed it with,
   * so two saves never look alike, however coarse the disk's clock (FAT32 keeps 2-second times)
   * and however alike their sizes. The salt is near the start of the file, so little is read, and
   * nothing of one just written: `text` is what's in it.
   */
  async function stampOf(file, text = '') {
    const salt = /"salt":"([^"]+)"/.exec(text ? text.slice(0, 512) : await file.slice(0, 512).text())?.[1];
    return `${file.lastModified}:${salt || file.size}`;
  }

  async function remember() {
    if (where === 'folder' && currentKid) await idb('readwrite', (s) => s.put(handle, spaceKey(currentKid, demo))).catch(() => {});
  }

  const checked = (name) => {
    if (!isBlobName(name)) throw new Error('Not a file of this device’s vault.');
    return name;
  };

  /** The vault's own folder goes too once it's empty: the key id's folder in the browser, "Secure Box" in a chosen one. */
  async function dropFolder(top) {
    if (!(await isEmpty(top))) return;
    if (BROWSER_VAULT && where === 'browser') await (await browserBase(demo, false)).removeEntry(currentKid).catch(() => {});
    else if (!(await top.isSameEntry(handle))) await handle.removeEntry(VAULT_DIR).catch(() => {});
  }

  /** An encrypted copy to write: { dir, writable }. Their folder is made again if just that was deleted meanwhile. */
  async function openCopy(name) {
    for (let again = false; ; again = true) {
      const dir = await filesFolder(true);
      try {
        return { dir, writable: await (await dir.getFileHandle(checked(name), { create: true })).createWritable() };
      } catch (err) {
        const why = await notFound(err);
        if (again || why !== err || err.name !== 'NotFoundError') throw why;
        filesDir = null;
      }
    }
  }

  async function blobOf(name) {
    const dir = await filesFolder();
    try {
      if (!dir) throw new DOMException('There are no encrypted files here.', 'NotFoundError');
      return await (await dir.getFileHandle(checked(name))).getFile();
    } catch (err) {
      const why = await notFound(err);
      if (why !== err || err.name !== 'NotFoundError') throw why;
      throw new LocalError('not-found', 'This file’s encrypted copy is missing from the vault on this device.');
    }
  }

  const backend = {
    kind: 'local',
    provider: 'local',
    where,
    get kid() {
      return currentKid;
    },
    get name() {
      return where === 'folder' ? handle.name : 'This browser';
    },
    get identity() {
      return { sub: `local:${currentKid || ''}`, email: '' };
    },
    tokenExpiresAt: () => Infinity,
    describe: () => ({ source: 'page' }), // the streaming worker asks this page for the bytes

    async load() {
      if (BROWSER_VAULT && where === 'browser' && !currentKid) return { keyring: null, vault: null }; // a new vault, not made yet
      try {
        // A newly chosen folder gets its vault folder now; a known one must still be there.
        await open(where === 'folder' && !currentKid);
      } catch (err) {
        if (BROWSER_VAULT && err.name === 'NotFoundError' && where === 'browser') return { keyring: null, vault: null };
        throw err;
      }
      const [keyring, vault] = await Promise.all([readNow(KEYRING, textOf), wholeVault()]);
      // A vault this device had, found emptied: its files were deleted or moved outside Secure Box.
      if (existing && keyring === null && !vault) throw await goneError(true);
      existing ||= keyring !== null || Boolean(vault);
      if (keyring && !currentKid) {
        try {
          currentKid = JSON.parse(keyring).kid;
        } catch {
          /* the app reports a damaged key ring */
        }
      }
      await remember();
      stamp = vault?.rev || '';
      return { keyring, vault };
    },

    /** Makes the vault's files. A vault another window (or an app that syncs) put there since stays as it is: 'exists'. */
    async create({ keyringText, vaultText, kid: newKid }) {
      const make = async () => {
        const before = currentKid;
        currentKid ||= newKid;
        const top = await open(true);
        if ((await has(top, KEYRING)) || (await has(top, INDEX))) {
          currentKid = before;
          throw taken();
        }
        await writeFile(KEYRING, keyringText);
        let rev;
        try {
          rev = await this.createVault(vaultText);
        } catch (err) {
          // A key ring by itself would pass for a vault that lost its vault file.
          await top.removeEntry(KEYRING).catch(() => {});
          throw err;
        }
        existing = true;
        await remember();
        return rev;
      };
      // Windows take turns, whatever key each has: the second one finds what the first one made.
      return navigator.locks ? navigator.locks.request(`secure-box-local:new:${handle?.name || ''}`, make) : make();
    },

    /** After the vault was found gone: looks for it again (it may have been put back), from scratch. */
    async findAgain() {
      lost = null;
      root = null;
      filesDir = null;
      const top = await open();
      if (!(await has(top, INDEX))) throw await goneError(true);
    },

    /** Whether the vault can be saved again where it was: in the browser always, in a folder while that folder is there. */
    placeIsThere: async () => (BROWSER_VAULT && where === 'browser') || reachable(handle),

    /** After the vault was found gone: the names of the encrypted copies still in its folder, if only its own files went. */
    async copiesLeft() {
      const names = [];
      if (where !== 'folder') return names;
      const dir = await (await folderRoot(handle, false)).getDirectoryHandle(FILES);
      for await (const [name, entry] of dir.entries()) if (entry.kind === 'file') names.push(name);
      return names;
    },

    /**
     * Asks for the permission to use the vault's folder again, after the browser took it back;
     * resolves true once it's allowed. Must come straight from a click (the browser asks then).
     */
    allowAgain: async () => where === 'folder' && allowFolder(handle),

    /**
     * Whether the browser took back the permission to read the vault's folder: resolves with the
     * failure that says so, or null. Quick, and asks you nothing.
     */
    async refused() {
      const now = where === 'folder' ? await handle.queryPermission?.({ mode: 'read' }).catch(() => 'granted') : 'granted';
      return !now || now === 'granted' ? null : asLocal(new DOMException('Not allowed to read the folder.', 'NotAllowedError'));
    },

    /**
     * Saves an open vault again where it was, after it was deleted outside Secure Box: its key
     * ring and vault, from what's open. Its encrypted files can't come back this way. A vault that's
     * there again by now, or another one's key ring, stays as it is: 'exists'.
     */
    async recreate({ keyringText, vaultText }) {
      lost = null;
      root = null;
      filesDir = null;
      const there = await open(true).then(kidIn);
      if ((await has(root, INDEX)) || (there && currentKid && there !== currentKid)) throw taken();
      await writeFile(KEYRING, keyringText);
      return this.createVault(vaultText);
    },

    /** Makes the vault's file; one that's there by now stays as it is: 'exists'. */
    async createVault(vaultText) {
      return withLock(async () => {
        if (await has(await open(true), INDEX)) throw taken();
        stamp = await stampOf(await writeFile(INDEX, vaultText), vaultText);
        notify();
        return stamp;
      });
    },

    async saveKeyring(text) {
      await writeFile(KEYRING, text);
    },
    putKeyring(text) {
      return this.saveKeyring(text);
    },
    /** Free space for this site's storage in the browser, in bytes; null for a chosen folder (browsers don't say). */
    async freeSpace() {
      if (!BROWSER_VAULT || where === 'folder') return null;
      const { quota, usage } = (await navigator.storage?.estimate?.()) || {};
      return Number.isFinite(quota) ? Math.max(0, quota - (usage || 0)) : null;
    },

    /** Only the key ring (its text, or null). */
    readKeyring: () => readNow(KEYRING, textOf),
    vaultRevision: revision,

    /** Replaces the vault, but only if it's still the version this window last read. */
    writeVault(text, rev) {
      return withLock(async () => {
        if (rev && (await revision()) !== rev) throw new LocalError('conflict', 'The vault changed in another window.');
        stamp = await stampOf(await writeFile(INDEX, text), text);
        notify();
        return stamp;
      });
    },

    async readVault() {
      const vault = await wholeVault();
      if (!vault) throw await goneError(true); // its folder is there, but the file isn’t
      return vault;
    },

    /** Stores a new encrypted copy under `name`: returns send(piece, offset, total) for the piece writer. */
    async openUpload({ name }) {
      const { dir, writable } = await openCopy(name);
      const send = async (piece, offset, total) => {
        try {
          await writable.write(piece);
          if (offset + piece.length < total) return null;
          await writable.close();
        } catch (err) {
          throw asLocal(await notFound(err), { file: name });
        }
        return name;
      };
      send.abort = async () => {
        await writable.abort().catch(() => {});
        await dir.removeEntry(name).catch(() => {});
      };
      return send;
    },

    /** The encrypted copies stored here: name -> { size } (none while this place has no vault yet). */
    async listBlobs() {
      const found = new Map();
      const dir = await filesFolder().catch((err) => {
        if (err.name === 'NotFoundError') return null; // nothing made here yet
        throw err;
      });
      if (!dir) return found;
      try {
        for await (const [name, entry] of dir.entries()) {
          if (entry.kind === 'file' && isBlobName(name)) found.set(name, { size: (await entry.getFile()).size });
        }
      } catch (err) {
        if (err.name !== 'NotFoundError') throw err;
        const why = await notFound(err);
        if (why !== err) throw why;
        filesDir = null; // only that folder was deleted: it's made again when a file needs it
        found.clear();
      }
      return found;
    },

    /** Of `names`, the ones whose encrypted copy isn't here (deleted outside Secure Box, say). */
    async absent(names) {
      const here = new Set();
      const top = await open();
      try {
        // Found afresh: a folder deleted, or put back, since the vault opened.
        const dir = await top.getDirectoryHandle(FILES);
        if (names.length <= 8) {
          for (const name of names) {
            const found = await dir.getFileHandle(checked(name)).then(
              () => true,
              (err) => {
                if (err.name !== 'NotFoundError') throw err;
                return false;
              },
            );
            if (found) here.add(name);
          }
        } else for await (const [name] of dir.entries()) here.add(name);
      } catch (err) {
        const why = await notFound(err);
        if (why !== err || err.name !== 'NotFoundError') throw why; // the vault itself went, or worse
        // No encrypted files' folder: none of the copies is here.
      }
      return names.filter((name) => !here.has(name));
    },

    /** Deletes an encrypted copy (one that's gone already counts as deleted). */
    async trash(name) {
      const dir = await filesFolder();
      if (!dir) return; // no encrypted files here at all
      await dir.removeEntry(checked(name)).catch(async (err) => {
        if (err.name !== 'NotFoundError') throw err;
        if ((existing || currentKid) && !(await stillThere())) throw await goneError(); // (a vault only on its way here isn't gone)
      });
    },

    readRange: async (name, start, end) => (await blobOf(name)).slice(start, end + 1).stream(),
    readBytes: async (name, start, end) => (await blobOf(name)).slice(start, end + 1).arrayBuffer(),

    // ---- Keeping it safe --------------------------------------------------
    /** 'files' (a real folder), 'protected' (the browser won't clear it by itself) or 'unprotected'. */
    async protection() {
      if (!BROWSER_VAULT || where === 'folder') return 'files';
      return (await navigator.storage?.persisted?.()) ? 'protected' : 'unprotected';
    },
    /** Asks the browser for persistent storage. Firefox asks the person; others decide by themselves. */
    async protect() {
      return BROWSER_VAULT && Boolean(await navigator.storage?.persist?.());
    },

    /**
     * Unencrypted files someone put into a folder vault by hand. Secure Box's own files never
     * count, wherever they are: encrypted copies (by their name, or by what's in them, if one was
     * renamed or moved), and sync services' copies of the key ring or vault. One put into
     * “Encrypted files”, which sounds like the place to have a file encrypted, goes to the top of
     * the vault.
     */
    async strays() {
      if (where !== 'folder') return [];
      const top = await open();
      const found = [];
      const walk = async (dir, path, among = false) => {
        for await (const [name, entry] of dir.entries()) {
          if (IGNORED.test(name) || OWN_COPY.test(name) || (dir === top && [KEYRING, INDEX].includes(name))) continue;
          if (entry.kind !== 'file') {
            const copies = dir === top && name === FILES;
            await walk(entry, copies ? path : [...path, name], among || copies);
            continue;
          }
          // Among the copies, a sync app's second or half-written one has the copy's name in its own.
          if (isBlobName(name) || (among && COPY_NAME.test(name))) continue;
          const file = await entry.getFile();
          if (!(await isEncryptedCopy(file))) found.push({ name, path, parent: dir, file });
        }
      };
      await walk(top, []);
      return found;
    },
    async removeStray(stray) {
      await stray.parent.removeEntry(stray.name);
    },
    async pruneEmptyFolders() {
      const top = await open();
      const prune = async (dir) => {
        let empty = true;
        for await (const [name, entry] of dir.entries()) {
          if (entry.kind === 'directory' && (await prune(entry)) && !(dir === top && name === FILES)) await dir.removeEntry(name).catch(() => {});
          else empty = false;
        }
        return empty;
      };
      await prune(top);
    },

    // ---- Moving and deleting ------------------------------------------------
    /** The vault's own folder (made if `create`): see the layout at the top. */
    root: (create = false) => open(create),

    /** A place chosen for a transfer that didn't happen (migrate.js): its folders go if they hold nothing. */
    async dropIfEmpty() {
      if (!root) return;
      const top = root;
      root = null;
      filesDir = null;
      const files = await top.getDirectoryHandle(FILES).catch(() => null);
      if (files && (await isEmpty(files))) await top.removeEntry(FILES).catch(() => {});
      await dropFolder(top);
    },

    /**
     * Deletes this vault from this device: its key ring, vault and encrypted files, and nothing
     * else. The folder is then like one newly chosen: another vault can go there (migrate.js).
     * `rev`: only if the vault is still the version last read, as with a save ('conflict').
     */
    async removeAll(names = [], { rev = '' } = {}) {
      await withLock(async () => {
        const top = await open();
        const now = rev && (await revision());
        if (now && now !== rev) throw new LocalError('conflict', 'The vault changed in another window.');
        await removeVault(top);
        root = null;
        filesDir = null;
        await dropFolder(top);
      });
      existing = false;
      if (where === 'folder') currentKid = null;
    },

    /** A transfer that's tried again (migrate.js): looks for the folder again, as a drive that was gone may be back. */
    startOver() {
      lost = null;
      root = null;
      filesDir = null;
    },

    // ---- Backups ----------------------------------------------------------
    /**
     * One ZIP of the vault exactly as stored, laid out as it is in every place: key ring, vault
     * and the encrypted copies, nothing decrypted. It opens only with your master password or
     * Emergency Kit, so it can be kept anywhere. `missing`: the file entries whose encrypted copy
     * isn't here (deleted outside Secure Box), so isn't in the backup either. `pack(items,
     * { onProgress })`, if given, packs the ZIP instead (in a worker: packing reads every byte to
     * checksum it); if it can't, the ZIP is packed here.
     */
    async backup(fileEntries, { onProgress, signal, pack = null } = {}) {
      // Read now: what's saved while the copies are packed isn't part of this backup.
      const [keyring, vault] = await Promise.all([readNow(KEYRING, textOf), readNow(INDEX, textOf)]);
      if (!keyring || !vault) throw new LocalError('missing', 'The vault on this device is incomplete.');
      const now = Date.now();
      const copies = [];
      const missing = [];
      for (const entry of fileEntries) {
        try {
          copies.push({ path: `${FILES}/${checked(entry.blob)}`, file: await blobOf(entry.blob) });
        } catch (err) {
          if (err?.code !== 'not-found') throw err;
          missing.push(entry);
        }
      }
      const manifest = { format: BACKUP_FORMAT, version: BACKUP_VERSION, kid: currentKid, created: new Date(now).toISOString(), files: copies.length };
      const text = (name, value) => ({ path: name, file: new File([value], name, { lastModified: now }) });
      const items = [
        text('backup.json', JSON.stringify(manifest, null, 2)),
        text(KEYRING, keyring),
        text(INDEX, vault),
        { path: `${FILES}/`, dir: true, mtime: now },
        ...copies,
      ];
      const packed = pack
        ? await pack(items, { onProgress }).catch((err) => {
            console.warn('Packing the backup in a worker failed, so it’s packed here:', err);
            return null;
          })
        : null;
      const blob = packed || (await zipFolder(items, { onProgress, signal }));
      return { blob, missing, name: `Secure Box backup (this device) ${localDay(now)}.zip` };
    },

    /**
     * The encrypted copy `name` out of `backup` (readBackup), written here. Resolves with
     * 'restored', 'lacking' (the backup doesn't have it) or 'damaged' (it can't be read there).
     */
    async restoreBlob(backup, name, onBytes) {
      const entry = backup.blob(checked(name));
      if (!entry) return 'lacking';
      const { dir, writable } = await openCopy(name);
      try {
        for await (const bytes of zipEntryData(entry.content, entry)) {
          await writable.write(bytes);
          onBytes?.(bytes.length);
        }
        await writable.close();
        return 'restored';
      } catch (err) {
        await writable.abort().catch(() => {});
        await dir.removeEntry(name).catch(() => {});
        if (err instanceof BoxError) return 'damaged';
        throw await notFound(err);
      }
    },
  };
  // What the disk says, in words, from everything that reads or writes it.
  const reads = { reading: true };
  const copies = { file: 'copy' };
  const wrap = { load: reads, readKeyring: reads, readVault: reads, vaultRevision: reads, findAgain: reads, create: {}, createVault: {}, recreate: {}, saveKeyring: { file: KEYRING }, writeVault: {}, root: {}, openUpload: copies, restoreBlob: copies, listBlobs: { ...reads, ...copies }, absent: { ...reads, ...copies }, trash: copies, removeAll: copies, backup: reads };
  for (const [name, options] of Object.entries(wrap)) backend[name] = inWords(backend[name], options);
  backend.readBytes = inWords(backend.readBytes, { ...reads, ...copies });
  // A copy's bytes, read as they're needed: what the disk says then is put in words too.
  const readRange = inWords(backend.readRange, { ...reads, ...copies });
  backend.readRange = async (name, start, end) => {
    const reader = (await readRange(name, start, end)).getReader();
    return new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (err) {
          controller.error(asLocal(err, { ...reads, ...copies }));
        }
      },
      cancel: (reason) => reader.cancel(reason),
    });
  };
  return backend;
}

/**
 * Reads what a vault can be restored from: one or more ZIP files (`files`: a File, or a list).
 *   - A Secure Box backup (⋯ → Back up this vault): backup.json, then the key ring, the vault and
 *     its encrypted copies, exactly as stored.
 *   - A vault's folder as Google Drive, OneDrive or Dropbox download it from their own websites
 *     (whatever it's called there; Google Drive may split it over several ZIP files). A vault is
 *     the same in every place, so that's a whole vault too: the way back when Secure Box can't see
 *     it there any more, for one because it now connects to that cloud as a different app.
 * Resolves with { from: 'backup' | 'download', manifest: { kid, … }, keyring, vault, blob(name),
 * names() }: blob(name) is the ZIP entry of that encrypted copy (with the file it's in), or null.
 */
export async function readBackup(files) {
  const list = Array.isArray(files) ? files : [files];
  const notBackup = (name = '') => new LocalError('not-backup', `${name ? `“${name}”` : 'That'} isn’t a Secure Box backup or a ZIP file of a vault’s folder, or it’s damaged.`);
  const entries = []; // every file in every ZIP, each with the ZIP it's in
  for (const file of list) {
    const read = async (from, to) => {
      try {
        return new Uint8Array(await file.slice(from, to + 1).arrayBuffer());
      } catch (err) {
        console.warn('Reading the chosen ZIP file failed:', err);
        throw new LocalError('zip-gone', `“${file.name}” can’t be read any more. If it was moved or changed, or is on a drive that was disconnected, choose it again.`);
      }
    };
    const content = { size: file.size, read };
    let found;
    try {
      found = await zipEntries(content);
    } catch (err) {
      if (err instanceof LocalError) throw err;
      if (err?.code === 'zip') throw new LocalError('zip', `${list.length > 1 ? `“${file.name}”` : 'That ZIP file'} is packed in a way Secure Box doesn’t read.`);
      throw notBackup(list.length > 1 ? file.name : '');
    }
    for (const entry of found) if (!entry.dir) entries.push({ ...entry, content });
  }
  const readText = async (entry) => {
    if (!entry || entry.size > 64 * 1024 * 1024) throw notBackup();
    const parts = [];
    try {
      for await (const bytes of zipEntryData(entry.content, entry)) parts.push(bytes);
    } catch (err) {
      throw err instanceof LocalError ? err : notBackup();
    }
    return new Blob(parts).text();
  };
  const inThose = list.length > 1 ? 'those ZIP files' : 'that ZIP file';
  const manifestEntry = entries.find((e) => e.path === 'backup.json');
  const from = manifestEntry ? 'backup' : 'download';
  // Intact, but in a format this version doesn't read (Secure Box is still changing its formats).
  const otherVersion = () => new LocalError('other-version', `${manifestEntry ? 'That backup' : 'That vault'} was made by another version of Secure Box, so this one can’t restore it.`);
  let manifest = null;
  let root = ''; // where the vault's parts are in the ZIP
  if (manifestEntry) {
    if (list.length > 1) throw new LocalError('several', 'Restore one backup at a time.');
    try {
      manifest = JSON.parse(await readText(manifestEntry));
    } catch {
      throw notBackup();
    }
    if (manifest?.format !== BACKUP_FORMAT) throw typeof manifest?.format === 'string' && manifest.format.startsWith('secure-box-') ? otherVersion() : notBackup();
    if (manifest.version !== BACKUP_VERSION) throw manifest.version > BACKUP_VERSION ? new LocalError('newer', 'That backup was made by a newer version of Secure Box.') : otherVersion();
  } else {
    // A folder download: the vault's parts are wherever its key ring is (“Secure Box/”, or the top).
    const rings = entries.filter((e) => e.path === KEYRING || e.path.endsWith(`/${KEYRING}`));
    if (!rings.length) {
      if (entries.some((e) => copyName(e.path))) {
        throw new LocalError('no-keyring', `The vault’s key ring (${KEYRING}) isn’t in ${inThose}. If your download came as several ZIP files, choose all of them.`);
      }
      throw notBackup();
    }
    if (new Set(rings.map((e) => e.path)).size > 1) throw new LocalError('several', `There’s more than one vault in ${inThose}. Download one vault’s folder at a time.`);
    root = rings[0].path.slice(0, -KEYRING.length);
    if (!entries.some((e) => e.path === `${root}${INDEX}`)) {
      throw new LocalError('no-vault', `The vault file (${INDEX}) isn’t in ${inThose}. If your download came as several ZIP files, choose all of them. Otherwise, download the vault’s whole folder again.`);
    }
    // The parts of one download have each file once. The same file twice is the same download chosen
    // twice, or another one whose folder has the same name.
    for (const path of [`${root}${KEYRING}`, `${root}${INDEX}`]) {
      const texts = new Set();
      for (const entry of entries) if (entry.path === path) texts.add(await readText(entry));
      if (texts.size > 1) throw new LocalError('several', 'Those ZIP files hold more than one vault, or one vault at different times. Choose the files of one download at a time.');
    }
  }
  const vault = await readText(entries.find((e) => e.path === `${root}${INDEX}`));
  let envelope;
  try {
    envelope = parseEnvelope(vault);
  } catch (err) {
    if (err?.code === 'moved') throw new LocalError('moved', `${manifestEntry ? 'That backup holds' : list.length > 1 ? 'Those ZIP files hold' : 'That ZIP file holds'} only a note that its vault moved to another place, not the vault itself.`);
    throw err?.code === 'other-version' ? otherVersion() : notBackup();
  }
  const keyring = await readText(entries.find((e) => e.path === `${root}${KEYRING}`));
  if (!manifestEntry) {
    let doc;
    try {
      doc = parseKeyring(keyring);
    } catch {
      throw notBackup();
    }
    if (doc.kid !== envelope.kid) throw new LocalError('mismatch', `The key ring in ${inThose} is another vault’s, so it can’t open the vault beside it.`);
    manifest = { kid: doc.kid };
  }
  // The encrypted copies, by name: in “Encrypted files” next to the key ring in a backup; in any
  // “Encrypted files” folder of a download (every part of a split one, or that folder downloaded alone).
  const copies = new Map();
  for (const entry of entries) {
    const name = copyName(entry.path);
    if (name && !copies.has(name) && (!manifestEntry || entry.path === `${FILES}/${name}`)) copies.set(name, entry);
  }
  return { from, manifest, keyring, vault, blob: (name) => copies.get(name) || null, names: () => [...copies.keys()] };
}

/** The name of the encrypted copy at `path` in a ZIP (“…/Encrypted files/<name>”), or ''. */
function copyName(path) {
  const parts = path.split('/');
  const name = parts.at(-1);
  return parts.at(-2) === FILES && isBlobName(name) ? name : '';
}
