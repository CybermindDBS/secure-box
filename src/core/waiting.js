/**
 * Deletes waiting for room in a full storage: what each check does, and the words for it, apart
 * from the page so they can be tested on their own (session/waiting.js does the work).
 *
 * When a cloud's storage is full, the vault can't be saved, so neither can a delete. Deleting the
 * usual way frees nothing on its own either: the cloud's bin still counts. So, once asked, Secure
 * Box moves the files' encrypted copies to the bin, keeps a note on this device of which files
 * wait, and once there's room (the bin emptied), saves the vault without them. A copy brought
 * back from the bin meanwhile keeps its file. Dropbox doesn't count deleted files: there the copies
 * go without a question, and the delete waits only if that still isn't enough.
 *
 * The note names things only by the vault's random ids:
 *   { v: 1, at, files: [[id, state]], folders: [id] }
 * where a file's state is
 *   TO_MOVE      its copy is still to go to the bin (moving it failed for a moment: offline, say)
 *   MOVED        its copy went to the bin
 *   WAS_MISSING  its copy was missing already ("Encrypted copy missing"): nothing to move
 * In memory: { at, files: Map id -> state, folders: Set of ids }.
 */
import { CLOUDS } from './clouds.js';
import { layout } from './fileformat.js';
import { formatBytes } from './filetypes.js';

export const TO_MOVE = 0;
export const MOVED = 1;
export const WAS_MISSING = 2;
const STATES = new Set([TO_MOVE, MOVED, WAS_MISSING]);

const isId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 64;

export const emptyNote = () => ({ at: 0, files: new Map(), folders: new Set() });
export const isEmpty = (note) => !note || (!note.files.size && !note.folders.size);

/** A stored note, checked: the note, or null for anything else. */
export function cleanNote(raw) {
  if (!raw || raw.v !== 1 || !Array.isArray(raw.files) || !Array.isArray(raw.folders)) return null;
  const files = new Map();
  for (const entry of raw.files) if (Array.isArray(entry) && isId(entry[0]) && STATES.has(entry[1])) files.set(entry[0], entry[1]);
  return { at: Number.isFinite(raw.at) ? raw.at : 0, files, folders: new Set(raw.folders.filter(isId)) };
}

/** The note as stored. */
export const noteData = (note) => ({ v: 1, at: note.at, files: [...note.files], folders: [...note.folders] });

/** `note` with `files` ([id, state]) and `folders` (ids) added: a file already waiting keeps the state it has. */
export function addToNote(note, { files = [], folders = [] }, at = Date.now()) {
  const next = { at, files: new Map(note?.files || []), folders: new Set(note?.folders || []) };
  for (const [id, state] of files) if (!next.files.has(id)) next.files.set(id, state);
  for (const id of folders) next.folders.add(id);
  return next;
}

/** `note` without the files and folders given. */
export function dropFromNote(note, { files = [], folders = [] }) {
  const next = { at: note.at, files: new Map(note.files), folders: new Set(note.folders) };
  for (const id of files) next.files.delete(id);
  for (const id of folders) next.folders.delete(id);
  return next;
}

/** `note` with the files given in `state`. */
export function markInNote(note, ids, state) {
  const next = { at: note.at, files: new Map(note.files), folders: new Set(note.folders) };
  for (const id of ids) if (next.files.has(id)) next.files.set(id, state);
  return next;
}

/** `note` without what the vault (`index`: vaultIndex) no longer has: finished or deleted elsewhere. */
export function pruneNote(note, index) {
  const files = new Map([...note.files].filter(([id]) => index.files.has(id)));
  const folders = new Set([...note.folders].filter((id) => index.folders.has(id)));
  if (files.size === note.files.size && folders.size === note.folders.size) return note;
  return { at: note.at, files, folders };
}

/**
 * What a check finds, from the note, the vault (`index`) and the copies there now (`present`: a
 * Set of copy names): { move, restored, gone }, lists of file ids.
 *   move      copies still to go to the bin (they're there)
 *   restored  copies back from the bin (or missing ones found again): their files stay
 *   gone      copies in the bin, or gone for good: the vault is saved without their files
 */
export function planCheck(note, index, present) {
  const move = [];
  const restored = [];
  const gone = [];
  for (const [id, state] of note.files) {
    const file = index.files.get(id);
    if (!file) continue;
    const there = present.has(file.blob);
    if (state === TO_MOVE) (there ? move : gone).push(id);
    else (there ? restored : gone).push(id);
  }
  return { move, restored, gone };
}

/**
 * The waiting folders the vault can be saved without, when the files `leaving` go: those with
 * nothing inside that stays (a file brought back, or something added since that isn't waiting).
 * What stays keeps the folders it's in.
 */
export function removableFolders(note, index, leaving) {
  if (!note.folders.size) return [];
  const keep = new Set();
  const keepUp = (folderId) => {
    for (let id = folderId, n = 0; id && !keep.has(id) && n < 256; id = index.folders.get(id)?.parent ?? null, n++) keep.add(id);
  };
  for (const file of index.files.values()) if (file.folder && !leaving.has(file.id)) keepUp(file.folder);
  for (const folder of index.folders.values()) if (folder.parent && !note.folders.has(folder.id)) keepUp(folder.parent);
  return [...note.folders].filter((id) => index.folders.has(id) && !keep.has(id));
}

/**
 * `note` with only the folders that still wait: those that go once every waiting file has gone
 * (one holding a file brought back, or anything added since, stays, and so isn't waiting). With
 * no file waiting, no folder does: deleting folders alone never waits, as it frees nothing.
 */
export function settleFolders(note, index) {
  if (!note.folders.size) return note;
  const folders = note.files.size ? new Set(removableFolders(note, index, new Set(note.files.keys()))) : new Set();
  if (folders.size === note.folders.size) return note;
  return { at: note.at, files: new Map(note.files), folders };
}

/** The folders (top down) a file brought back needs again: those in `before` that the vault now lacks. */
export function foldersToPutBack(file, before, now) {
  const chain = [];
  for (let id = file.folder, n = 0; id && n < 256; id = before.folders.get(id)?.parent ?? null, n++) {
    if (now.folders.has(id)) break;
    const folder = before.folders.get(id);
    if (!folder) break;
    chain.unshift(folder);
  }
  return chain;
}

/** The bytes a file's encrypted copy takes. */
export const copyBytes = (file) => layout({ size: file.size, thumbBytes: file.thumbBytes, chunk: file.chunk }).total;

/** What's waiting, as the words name it: the ones not inside a folder that's waiting too. */
export function topLevel(note, index) {
  const folders = [...note.folders].map((id) => index.folders.get(id)).filter((f) => f && !note.folders.has(f.parent));
  const files = [...note.files.keys()].map((id) => index.files.get(id)).filter((f) => f && !note.folders.has(f.folder));
  return { folders, files };
}

/**
 * Whether to try saving now, from the latest storage check (`storage`: null when it got no
 * answer, { free: null } when the free space can't be told) and the last save refused for want
 * of room (`refused`: { free, at }, or null). A save that would be refused isn't sent: not while
 * full, nor again at the same free space (where it can't be told, not again within 5 minutes).
 */
export function roomToSave(storage, refused, now = Date.now()) {
  if (!storage) return false;
  if (storage.free == null) return !refused || now - refused.at >= 5 * 60_000;
  return storage.free > 0 && (!refused || refused.free == null || storage.free > refused.free);
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------
/**
 * What the words here call each cloud's bin, beside its names in clouds.js: `bin` ("files in the
 * …"), `into` ("moved to …"), `from` ("back from …"), `move` (the button) and `emptyIt`. Dropbox's
 * is never emptied to make room, as it doesn't count.
 */
const PLACES = {
  google: { ...CLOUDS.google, bin: 'Drive bin', into: 'your Drive bin', from: 'the bin', move: 'Move to bin', emptyIt: 'Empty the bin' },
  microsoft: { ...CLOUDS.microsoft, bin: 'OneDrive recycle bin', into: 'your OneDrive recycle bin', from: 'the recycle bin', move: 'Move to recycle bin', emptyIt: 'Empty the recycle bin from OneDrive’s storage page' },
  dropbox: { ...CLOUDS.dropbox, into: '“Deleted files” in your Dropbox', from: '“Deleted files”' },
};
export const placeWords = (provider) => PLACES[provider] || PLACES.google;

/** Whether deleting frees space in `provider`'s storage, said where it's full. */
export const binNote = (provider) => {
  const { binCounts, bin } = placeWords(provider);
  return binCounts ? `Files in your ${bin} still count.` : 'Deleted files don’t count, so deleting some here makes room.';
};

/** Where each cloud's bin is emptied: Google's own bin; OneDrive's storage page has "Empty recycle bin". */
export const BIN_PAGES = { google: 'https://drive.google.com/drive/trash', microsoft: CLOUDS.microsoft.storagePage };

/** A size in words that never breaks across lines ("1.2 GB"). */
export const sizeWords = (bytes) => formatBytes(bytes).replace(' ', '\u00a0');

const quoted = (name) => `“${name}”`;
const filesWord = (n) => (n === 1 ? 'the file' : `the ${n} files`);

/**
 * What a delete (or what's waiting) is called: “its name” for one thing, else "these 3 items"
 * (`these`) or "3 items". `subject`: { names: the names of what was chosen (folders and files) }.
 */
const whatOf = ({ names }, these = false) => (names.length === 1 ? quoted(names[0]) : `${these ? 'these ' : ''}${names.length} items`);

/**
 * The question when a delete can't be saved because the storage is full: { title, message,
 * steps, confirmLabel }.
 *   subject   { names, oneFile: a single file was chosen, moving: copies that go to the bin }
 *   freed     bytes emptying the bin frees (the bin's own size, once the copies are in it)
 *   over      bytes the storage is over its limit (0: not over, or not known)
 * With nothing to move (every copy missing already), it's about taking them off the vault. In
 * Dropbox that's the only case that asks: moving copies to "Deleted files" makes room by itself.
 */
export function askWords(provider, subject, { freed = 0, over = 0, binKnown = true } = {}) {
  const p = placeWords(provider);
  const what = whatOf(subject, true);
  const it = subject.names.length === 1 ? 'it' : 'them';
  if (!subject.moving) {
    const copy = subject.oneFile ? 'Its encrypted copy' : 'Their encrypted copies';
    return {
      title: `Your ${p.storage} is full`,
      message: `So Secure Box can’t take ${what} off your vault yet.`,
      steps: p.binCounts
        ? [`You free up space. ${copy} may be in ${p.into}, which still counts until it’s emptied.`, `Secure Box then finishes taking ${it} off your vault by itself. ${p.company} can take a while to count the freed space.`]
        : [`You free up space. ${binNote(provider)}`, `Secure Box then finishes taking ${it} off your vault by itself.`],
      confirmLabel: 'Remove when there’s room',
    };
  }
  const moving = subject.oneFile ? 'it' : filesWord(subject.moving);
  // Without the bin's size (no answer from the cloud), what it frees is at least these files.
  const more = binKnown && over > freed ? over - freed : 0;
  return {
    title: `Your ${p.storage} is full`,
    message: `So Secure Box can’t save your vault without ${what}. Deleting ${it} the usual way frees nothing on its own: files in the ${p.bin} still count.`,
    steps: [
      `Secure Box moves ${moving} to ${p.into} now.`,
      more
        ? `You empty ${p.from}, which frees ${sizeWords(freed)}. That isn’t enough on its own: your ${p.storage} is ${sizeWords(over)} over its limit, so free up ${sizeWords(more)} more too.`
        : `You empty ${p.from}, which frees ${binKnown ? '' : 'at least '}${sizeWords(freed)}.`,
      `Secure Box then finishes deleting ${it} by itself. ${p.company} can take a while to count the freed space.`,
    ],
    confirmLabel: p.move,
  };
}

/**
 * The note at the top of Files while something waits: { title, text, button, href }.
 *   subject   { names: what's waiting, as topLevel names it; oneFile: that's a single file;
 *               files: how many of its files went to the bin }
 *   bytes     what those files' copies take in the bin
 *   storage   the latest storage check ({ free, over, bin }), or null
 *   refused   the last save was refused for want of room
 * With nothing in the bin (only files whose copy was missing), it's about making room. No button
 * when there's nothing to do but wait.
 */
export function noticeWords(provider, subject, { bytes = 0, storage = null, refused = false } = {}) {
  const p = placeWords(provider);
  const what = whatOf(subject);
  const manage = { button: 'Manage storage', href: p.storagePage };
  if (!subject.files) {
    const copy = subject.oneFile ? 'Its encrypted copy' : 'Their encrypted copies';
    return {
      title: `Waiting to finish removing ${what} from your vault.`,
      text: [
        `Your ${p.storage} is full, so Secure Box can’t save your vault yet.`,
        p.binCounts
          ? `Free up space, and Secure Box finishes by itself once ${p.company} counts it. ${copy} may be in ${p.into}, which still counts until it’s emptied.`
          : `Free up space, and Secure Box finishes by itself. ${binNote(provider)}`,
      ].join(' '),
      ...manage,
    };
  }
  const one = subject.names.length === 1;
  const moved = subject.oneFile ? 'it' : one ? `its ${subject.files === 1 ? 'file' : `${subject.files} files`}` : filesWord(subject.files);
  const keep = subject.oneFile ? 'the file' : subject.files === 1 ? 'the file' : 'the files';
  const them = subject.oneFile || subject.files === 1 ? 'it' : 'them';
  // What emptying the bin frees: all it holds (these files' copies, and anything else in it),
  // else at least these. The storage is over its limit by more than that: emptying it isn't enough.
  const over = storage?.over || 0;
  if (!p.binCounts) {
    // Moving them made room, but not enough; or there's room, and the save failed another way.
    const full = refused || storage?.free === 0;
    return {
      title: `Waiting to finish deleting ${what}.`,
      text: [
        `Secure Box moved ${moved} to ${p.into}${full ? `, which frees ${subject.files === 1 ? 'its' : 'their'} space` : ''}.`,
        !full
          ? `Your vault couldn’t be saved without ${them} yet, so Secure Box tries again by itself.`
          : over
            ? `But your ${p.storage} is still ${sizeWords(over)} over its limit, so your vault can’t be saved yet. Free up at least that much, and Secure Box finishes by itself.`
            : `But your ${p.storage} is still full, so your vault can’t be saved yet. Free up space, and Secure Box finishes by itself.`,
        `To keep ${keep} instead, restore ${them} from ${p.from}.`,
      ].join(' '),
      ...(full ? manage : { button: '', href: '' }),
    };
  }
  const inBin = storage?.bin == null ? null : Math.max(storage.bin, bytes);
  const short = inBin !== null && over > inBin;
  const frees = inBin !== null ? sizeWords(inBin) : `at least ${sizeWords(bytes)}`;
  return {
    title: `Waiting to finish deleting ${what}.`,
    text: [
      `Secure Box moved ${moved} to ${p.into}, which still counts toward your full storage.`,
      short
        ? `${p.emptyIt} and free up ${sizeWords(over - inBin)} more as well: your ${p.storage} is ${sizeWords(over)} over its limit. Secure Box finishes by itself once ${p.company} counts the freed space.`
        : `${p.emptyIt} to free ${frees}, and Secure Box finishes by itself once ${p.company} counts the freed space.`,
      `To keep ${keep} instead, restore ${them} from ${p.from}.`,
    ].join(' '),
    ...(short || provider === 'microsoft' ? manage : { button: 'Open the bin', href: BIN_PAGES.google }),
  };
}

/** A waiting file or folder's label on its card. */
export function pillWords(provider, kind) {
  const p = placeWords(provider);
  return { bin: `In ${p.from}`, missing: 'Waiting to remove' }[kind] || 'Waiting to delete';
}

/** What a click on a waiting file or folder says: { title, detail }. */
export function waitingItemWords(provider, kind, name) {
  const p = placeWords(provider);
  if (kind === 'bin') return { title: `${quoted(name)} is in ${p.into}`, detail: `${p.binCounts ? `It’s deleted once you empty ${p.from}.` : 'It’s deleted from your vault once there’s room to save it.'} To keep it instead, restore it from there.` };
  if (kind === 'missing') return { title: `${quoted(name)} is waiting to be removed`, detail: `Secure Box takes it off your vault once there’s room in your ${p.storage}.` };
  if (kind === 'move') return { title: `${quoted(name)} is waiting to be deleted`, detail: `Secure Box moves it to ${p.into} when it can, and finishes deleting it once there’s room.` };
  return { title: `${quoted(name)} is waiting to be deleted`, detail: `Secure Box finishes deleting it once there’s room in your ${p.storage}.` };
}

/** Said when a check finds files back from the bin: they stay. */
export function backWords(provider, names) {
  const p = placeWords(provider);
  return names.length === 1 ? `${quoted(names[0])} is back from ${p.from}, so it stays in your vault` : `${names.length} files are back from ${p.from}, so they stay in your vault`;
}

/** Said once the vault is saved without what waited (`removing`: only files whose copy was missing). */
export const finishedWords = (subject, { removing = false } = {}) => (removing ? `Finished removing ${whatOf(subject)} from your vault` : `Finished deleting ${whatOf(subject)}`);
