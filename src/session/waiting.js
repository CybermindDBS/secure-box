/**
 * Deletes waiting for room in a full storage (what each check does is core/waiting.js).
 *
 * When a cloud's storage is full, the vault can't be saved, so a delete can't be saved either,
 * and deleting the usual way frees nothing on its own: the cloud's bin still counts. Asked first,
 * Secure Box moves the files' encrypted copies to the bin, keeps a note on this device of which
 * files wait (sealed with the vault's own key, naming them only by their random ids), and shows
 * them "In the bin", with a note at the top of Files saying what to do. Once there's room (the
 * bin emptied), it saves the vault without them by itself. A copy brought back from the bin keeps
 * its file. The note outlives a lock or a closed window; on another device, or once this browser's
 * data is cleared, the files show as "Encrypted copy missing" until they're removed.
 *
 * Dropbox doesn't count deleted files: moving the copies there makes room by itself. So nothing
 * more is asked, the vault is saved right after, and the delete waits only if it still can't be.
 *
 * Normal use costs nothing: opening a vault reads one small note on this device. While something
 * waits, a check (one small request for the free space, and one for the waiting files' copies)
 * runs when the window is shown again, when the connection is back, after a save, and every five
 * minutes. The vault is saved only once there's room, and not again at the same free space after
 * a refusal, so it's never uploaded in vain.
 */
import { trashCopies } from '../core/backend.js';
import { isFull, isOffline } from '../core/failure.js';
import { transient } from '../core/retry.js';
import { vaultIndex } from '../core/vault.js';
import {
  MOVED,
  TO_MOVE,
  WAS_MISSING,
  addToNote,
  askWords,
  backWords,
  cleanNote,
  copyBytes,
  dropFromNote,
  finishedWords,
  foldersToPutBack,
  isEmpty,
  markInNote,
  noteData,
  noticeWords,
  placeWords,
  planCheck,
  pruneNote,
  removableFolders,
  roomToSave,
  settleFolders,
  topLevel,
  waitingItemWords,
} from '../core/waiting.js';
import { ask, toast } from './bridge.js';
import { commit } from './cloud.js';
import { openPage, tellFailed } from './explain.js';
import { files, isMissingCopy, noteCopy } from './files.js';
import * as memory from './memory.js';
import { DEMO, createStore, state } from './store.js';
import { doing } from './work.js';

const CHECK_EVERY = 5 * 60_000;
const SETTLE = 20_000; // a check prompted by the window being shown again: at most one in this long

/** What Files shows: the waiting files and folders (id -> 'bin' | 'move' | 'missing' | 'folder'), and the note above them. */
export const waitingStore = createStore({ items: new Map(), notice: null });

let note = null; // the open vault's note (core/waiting.js), or null
let loadedFor = ''; // whose note that is: 'provider:account:key id'
let loading = null; // { place, promise }
let checking = null;
let lastCheck = -Infinity;
let refused = null; // { free, at }: a save refused for want of room (core/waiting.js roomToSave)
let latest = null; // the latest storage check, for the note's words
let holding = false; // a delete finishing right away (Dropbox): nothing of it shows as waiting meanwhile
let timer = 0;
let writing = Promise.resolve(true);

const cloudVault = () => Boolean(state.unlocked && state.cipher && state.vault && state.backend && state.backend.kind !== 'local');
const placeNow = () => `${state.provider}:${state.identity?.sub || ''}:${state.cipher?.kid || ''}`;
const current = () => cloudVault() && loadedFor && placeNow() === loadedFor;

/** Whether a file or folder waits, and how: 'bin' | 'move' | 'missing' | 'folder' (or undefined). */
export const waitingKind = (id) => waitingStore.get().items.get(id);

// ---------------------------------------------------------------------------
// The note on this device
// ---------------------------------------------------------------------------
/** The note kept for `place`, opened with `cipher`; one that can't be opened is set aside. */
async function readNote(place, cipher) {
  const sealed = memory.waitingNote(place);
  if (!sealed) return null;
  try {
    const found = cleanNote(await cipher.openNote(sealed, place));
    if (found) return found;
  } catch (err) {
    console.warn('Deletes waiting for room: this device’s note can’t be opened, so it’s set aside.', err);
  }
  // Its files then show as "Encrypted copy missing", and can be removed from there.
  if (memory.waitingNote(place) === sealed) memory.rememberWaitingNote(place, null);
  return null;
}

/** The open vault's note, read once each time a vault opens. */
function load() {
  if (!cloudVault()) return Promise.resolve(null);
  const place = placeNow();
  if (loadedFor === place) return Promise.resolve(note);
  if (loading?.place === place) return loading.promise;
  const promise = readNote(place, state.cipher)
    .then((found) => {
      if (placeNow() !== place) return null; // another vault opened meanwhile
      note = found;
      loadedFor = place;
      refused = null;
      latest = null;
      return note;
    })
    .finally(() => {
      if (loading?.promise === promise) loading = null;
    });
  loading = { place, promise };
  return promise;
}

/**
 * Makes `next` the note: shown at once, then sealed and kept on this device, one write after
 * another. Resolves false when this browser wouldn't keep it.
 */
function setNote(next) {
  note = isEmpty(next) ? null : next;
  show();
  const place = loadedFor;
  const write = async () => {
    if (!place || placeNow() !== place) return false;
    if (!note) return memory.rememberWaitingNote(place, null);
    const sealed = await state.cipher.sealNote(noteData(note), place);
    if (placeNow() !== place) return false;
    return memory.rememberWaitingNote(place, sealed);
  };
  writing = writing.then(write, write);
  return writing;
}

/** Another Secure Box window changed the note: follow it. */
async function reread() {
  if (!current()) return;
  const place = loadedFor;
  const found = await readNote(place, state.cipher);
  if (placeNow() !== place) return;
  note = found;
  show();
}

// ---------------------------------------------------------------------------
// What Files shows
// ---------------------------------------------------------------------------
function show() {
  if (holding) return;
  if (!note || !current()) {
    const { items, notice } = waitingStore.get();
    if (items.size || notice) waitingStore.set({ items: new Map(), notice: null });
    stopTimer();
    return;
  }
  const index = vaultIndex(state.vault);
  const items = new Map();
  let binned = 0;
  let bytes = 0;
  for (const [id, kind] of note.files) {
    const file = index.files.get(id);
    if (!file) continue;
    items.set(id, kind === MOVED ? 'bin' : kind === WAS_MISSING ? 'missing' : 'move');
    if (kind !== WAS_MISSING) {
      binned++;
      bytes += copyBytes(file);
    }
  }
  for (const id of note.folders) if (index.folders.has(id)) items.set(id, 'folder');
  if (!items.size) {
    waitingStore.set({ items, notice: null });
    stopTimer();
    return;
  }
  const top = topLevel(note, index);
  const names = [...top.folders, ...top.files].map((x) => x.name);
  const notice = noticeWords(state.provider, { names, oneFile: names.length === 1 && top.files.length === 1, files: binned }, { bytes, storage: latest, refused: Boolean(refused) });
  waitingStore.set({ items, notice });
  startTimer();
}

function startTimer() {
  if (!timer) timer = setInterval(() => check({ force: true }), CHECK_EVERY);
}

function stopTimer() {
  clearInterval(timer);
  timer = 0;
}

/** What a click on a waiting file or folder says (FilesView). */
export function tellWaiting(entry) {
  const kind = waitingKind(entry.id);
  if (!kind) return;
  const { title, detail } = waitingItemWords(state.provider, kind, entry.name);
  toast(title, 'info', { detail });
}

/** The note's button: the cloud's bin or storage page; in the demo, its own bin. */
export function openBin(href) {
  if (DEMO) return demoBin();
  return openPage(href);
}

/**
 * The demo has no Google Drive to go to: what you'd do there is done here instead. Its bin is
 * emptied, or what's in it restored; or space is freed elsewhere (as if old mail were deleted).
 */
async function demoBin() {
  const backend = state.backend;
  if (!backend?.emptyBin) return;
  const binned = backend.binBytes() > 0;
  const choice = await ask('choose', {
    title: 'The demo’s Google Drive',
    message: binned
      ? 'In Google Drive, you’d empty the bin here, or restore a file from it. Or you’d free up space by deleting something else, such as old mail. Try any of them here.'
      : 'The bin is empty. In Google Drive, you’d free up space by deleting something else, such as old mail. Try it here.',
    choices: [
      ...(binned ? [{ id: 'restore', label: 'Restore all' }] : []),
      ...(backend.makeRoom ? [{ id: 'room', label: 'Free up space', primary: !binned }] : []),
      ...(binned ? [{ id: 'empty', label: 'Empty the bin', primary: true }] : []),
    ],
    cancelLabel: 'Close',
    stack: true,
  });
  if (choice === 'empty') backend.emptyBin();
  else if (choice === 'restore') backend.restoreBin();
  else if (choice === 'room') backend.makeRoom?.(100 * 1024 * 1024);
  else return;
  check({ force: true });
}

// ---------------------------------------------------------------------------
// A delete the storage was too full to save
// ---------------------------------------------------------------------------
/** Of copy `names`, the ones there now, asked afresh (one may have been brought back from the bin). */
async function presentCopies(backend, names) {
  if (!names.length) return new Set();
  if (names.length > 20 && backend.listBlobs) {
    const listed = await backend.listBlobs();
    return new Set(names.filter((name) => listed.has(name)));
  }
  const gone = new Set(await backend.absent(names, { fresh: true }));
  return new Set(names.filter((name) => !gone.has(name)));
}

/** The cloud's storage now: null when it gave no answer, { free: null } when it can't say. */
async function storageOf(backend) {
  if (!backend.storage) return { free: null };
  try {
    return await backend.storage();
  } catch (err) {
    console.warn('Deletes waiting for room: the storage check:', err);
    return null;
  }
}

/** Folder ids from `file`'s folder up, that the note has: a file that stays keeps them. */
function foldersAbove(file, index) {
  const found = [];
  for (let id = file.folder, n = 0; id && n < 256; id = index.folders.get(id)?.parent ?? null, n++) if (note?.folders.has(id)) found.push(id);
  return found;
}

/**
 * Moves the waiting `list` of files' copies to the bin, a few at a time, noting each that went.
 * One that fails for a moment (offline, say) is tried again at the next check; one the cloud
 * won't move comes off the note, its file still in the vault. Resolves with those: [{ file, err }].
 */
async function moveToBin(list, backend, progress = () => {}) {
  const moved = [];
  const fileOf = new Map(list.map((file) => [file.blob, file]));
  const stayed = await trashCopies(backend, [...fileOf.keys()], {
    onTrashed: (name) => {
      moved.push(fileOf.get(name).id);
      progress();
    },
  });
  const refusedHere = stayed.filter(({ err }) => !(transient(err) || isOffline(err) || err?.code === 'expired' || err?.code === 'cancelled')).map(({ name, err }) => ({ file: fileOf.get(name), err }));
  if (!note || state.backend !== backend) return refusedHere;
  let next_ = markInNote(note, moved, MOVED);
  if (refusedHere.length) {
    const index = vaultIndex(state.vault);
    next_ = dropFromNote(next_, { files: refusedHere.map((r) => r.file.id), folders: refusedHere.flatMap((r) => foldersAbove(r.file, index)) });
  }
  await setNote(next_);
  return refusedHere;
}

/** Says which files the cloud wouldn't move to its bin: they stay in the vault. */
function tellRefused(refusedHere) {
  if (!refusedHere.length) return;
  const one = refusedHere.length === 1;
  const p = placeWords(state.provider);
  tellFailed(`move ${one ? `“${refusedHere[0].file.name}”` : `${refusedHere.length} files`} to ${p.into}`, refusedHere[0].err, one ? 'it’s still in your vault' : 'they’re still in your vault');
}

/**
 * A delete the storage was too full to save (files.js deleteEntries): asks, then moves the files'
 * encrypted copies to the bin and waits for room. `chosen`: the folder and file ids chosen;
 * `folders`, `list`: every folder id and file going (the chosen folders' insides too);
 * `missing`: copy names already missing. Resolves 'waiting', 'deleted' (moving the copies made
 * room, in Dropbox: files.js says so), 'cancelled' (nothing more to say), or 'no' when it can't be
 * done here (files.js then says the delete failed). `moving(on)` marks the files as being deleted
 * while their copies go.
 */
export async function waitForRoom({ chosen, folders, list, missing, moving = () => {} }) {
  if (!cloudVault() || !list.length) return 'no';
  await load();
  if (!current()) return 'no';
  const backend = state.backend;
  const place = loadedFor;
  const index = vaultIndex(state.vault);
  const already = note?.files || new Map();
  let toMove = list.filter((f) => !missing.has(f.blob) && !already.has(f.id));
  const names = [...chosen.folders.map((id) => index.folders.get(id)?.name), ...chosen.files.map((id) => index.files.get(id)?.name)].filter(Boolean);
  // Which copies are really there to move (one may be in the bin already, moved from another
  // device), and the storage, so the question says exactly what happens and what it frees.
  const [there, storage] = toMove.length ? await Promise.all([presentCopies(backend, toMove.map((f) => f.blob)).catch(() => null), storageOf(backend)]) : [null, null];
  const lost = new Set(missing);
  if (there) {
    for (const f of toMove) if (!there.has(f.blob)) lost.add(f.blob);
    toMove = toMove.filter((f) => there.has(f.blob));
  }
  const ours = toMove.reduce((n, f) => n + copyBytes(f), 0);
  // Where deleted files don't count (Dropbox), moving the copies there makes room by itself, and
  // that they go there is what the delete said: nothing more to ask.
  const makesRoom = !placeWords(state.provider).binCounts && toMove.length > 0;
  const words = askWords(state.provider, { names, oneFile: !chosen.folders.length && chosen.files.length === 1, moving: toMove.length }, { freed: (storage?.bin ?? 0) + ours, over: storage?.over ?? 0, binKnown: storage?.bin != null });
  const answer = makesRoom || (await ask('choose', { title: words.title, message: words.message, steps: words.steps, choices: [{ id: 'go', label: words.confirmLabel, primary: true }], cancelLabel: 'Cancel', stack: true })) === 'go';
  if (!answer || !current() || placeNow() !== place || state.backend !== backend) return 'cancelled';
  // As it will be once they're moved: these files' copies in the bin too (the next check measures
  // it). The delete's save was just refused: it isn't tried again at this free space, unless
  // moving the copies makes room.
  if (makesRoom) {
    latest = null;
    refused = null;
  } else {
    if (storage) latest = storage.bin == null ? storage : { ...storage, bin: storage.bin + ours };
    refused = { free: storage?.free ?? null, at: Date.now() };
  }
  const before = note;
  holding = makesRoom;
  try {
    // The note first: whatever happens next (the window closed, the connection lost), this device
    // knows what waits, and goes on from there.
    const kept = await setNote(addToNote(note, { files: list.map((f) => [f.id, lost.has(f.blob) ? WAS_MISSING : TO_MOVE]), folders }));
    if (!kept) {
      note = before;
      return 'no';
    }
    if (toMove.length) {
      moving(true);
      tellRefused(await doing('delete', (progress) => moveToBin(toMove, backend, progress), toMove.length, names.length === 1 ? `“${names[0]}”` : `${names.length} items`));
      if (makesRoom) return await finishNow(list, place);
    }
  } finally {
    moving(false);
    holding = false;
    show();
  }
  check({ force: true }); // there may be room after all (the bin emptied meanwhile)
  return 'waiting';
}

/**
 * The copies that went made room (Dropbox): the vault is saved without their files now. The save
 * itself tells whether there's room, as the storage's count may take a moment to follow. Resolves
 * as waitForRoom does.
 */
async function finishNow(list, place) {
  while (checking) await checking;
  await check({ force: true, asked: true });
  if (placeNow() !== place) return 'cancelled'; // locked, or another vault opened meanwhile
  const inVault = vaultIndex(state.vault).files;
  const stay = list.filter((f) => inVault.has(f.id));
  if (!stay.length) return 'deleted';
  if (stay.some((f) => note?.files.has(f.id))) return 'waiting';
  // Dropbox wouldn't move some of them (said already): they stay in the vault, and the others went.
  const went = list.length - stay.length;
  if (went) toast(`Deleted ${went === 1 ? 'the other file' : `the other ${went} files`}`);
  return 'cancelled';
}

// ---------------------------------------------------------------------------
// Checks: back from the bin, and finishing once there's room
// ---------------------------------------------------------------------------
/**
 * A check, when something waits. `force`: even if one ran a moment ago. `asked`: for a delete just
 * asked for, whose copies made room by going (finishNow): it waits for its turn, tries the save
 * whatever the storage says, and leaves saying how it went to that.
 */
function check({ force = false, asked = false } = {}) {
  if (checking) return checking;
  if (!note || !current()) return null;
  const now = performance.now();
  if (!force && now - lastCheck < SETTLE) return null;
  lastCheck = now;
  const place = loadedFor;
  // One window at a time checks (and saves) for a vault.
  const run = () => (globalThis.navigator?.locks ? navigator.locks.request(`secure-box-waiting:${place}`, { ifAvailable: !asked }, (lock) => (lock ? runCheck(asked) : null)) : runCheck(asked));
  checking = run()
    .catch((err) => console.warn('Deletes waiting for room:', err))
    .finally(() => {
      checking = null;
    });
  return checking;
}

async function runCheck(asked) {
  const backend = state.backend;
  const place = loadedFor;
  const still = () => Boolean(note) && current() && placeNow() === place && state.backend === backend;
  let index = vaultIndex(state.vault);
  const pruned = settleFolders(pruneNote(note, index), index);
  if (pruned !== note) await setNote(pruned);
  if (!still()) return;

  // Which copies are there now: one back from the bin keeps its file.
  const waitingFiles = [...note.files.keys()].map((id) => index.files.get(id)).filter(Boolean);
  let present;
  try {
    present = await presentCopies(backend, waitingFiles.map((f) => f.blob));
  } catch (err) {
    console.warn('Deletes waiting for room: checking the copies:', err);
    return; // no answer (offline, say): the next check
  }
  if (!still()) return;
  index = vaultIndex(state.vault);
  const found = planCheck(note, index, present);
  if (found.restored.length) {
    const back = found.restored.map((id) => index.files.get(id)).filter(Boolean);
    await setNote(settleFolders(dropFromNote(note, { files: found.restored, folders: back.flatMap((f) => foldersAbove(f, index)) }), index));
    for (const file of back) noteCopy(file, true);
    toast(backWords(state.provider, back.map((f) => f.name)));
    if (!still()) return;
  }
  // Copies still to go to the bin (moving them failed for a moment): now.
  if (found.move.length) {
    tellRefused(await moveToBin(found.move.map((id) => index.files.get(id)), backend));
    if (!still()) return;
  }

  // Room? Asked first: a save that would be refused isn't sent.
  const storage = await storageOf(backend);
  if (!still()) return;
  if (storage && storage.free != null) latest = storage;
  show();
  if (!asked && !roomToSave(storage, refused, Date.now())) return;

  // The vault, saved without what waits.
  index = vaultIndex(state.vault);
  const leaving = [...note.files].filter(([id, kind]) => kind !== TO_MOVE && index.files.has(id)).map(([id]) => id);
  const leavingSet = new Set(leaving);
  const folders = removableFolders(note, index, leavingSet);
  if (!leaving.length && !folders.length) return;
  const before = index;
  const removing = leaving.every((id) => note.files.get(id) === WAS_MISSING);
  const top = topLevel({ files: new Map(leaving.map((id) => [id, 0])), folders: new Set(folders) }, before);
  const names = [...top.folders, ...top.files].map((x) => x.name);
  try {
    await doing('delete', () => commit({ op: 'remove', folders, files: leaving }), 1, names.length === 1 ? `“${names[0]}”` : `${names.length} items`);
  } catch (err) {
    if (isFull(err)) refused = { free: storage?.free ?? null, at: Date.now() };
    else console.warn('Deletes waiting for room: the save:', err);
    return;
  }
  refused = null;
  latest = null;

  // A copy brought back from the bin in that very moment: its file goes back in, where it was.
  const removed = leaving.map((id) => before.files.get(id)).filter(Boolean);
  let back = [];
  try {
    const there = await presentCopies(backend, removed.map((f) => f.blob));
    back = removed.filter((f) => there.has(f.blob));
  } catch (err) {
    console.warn('Deletes waiting for room: checking the copies after saving:', err);
  }
  if (back.length && state.backend === backend) {
    const now = vaultIndex(state.vault);
    const folderPuts = new Map();
    for (const file of back) for (const folder of foldersToPutBack(file, before, now)) folderPuts.set(folder.id, folder);
    try {
      await commit({ op: 'batch', changes: [...[...folderPuts.values()].map((folder) => ({ op: 'folder-put', folder })), ...back.map((file) => ({ op: 'file-put', file }))] });
      toast(backWords(state.provider, back.map((f) => f.name)));
    } catch (err) {
      const one = back.length === 1;
      tellFailed(`keep ${one ? `“${back[0].name}”` : `${back.length} files`}`, err, `${one ? 'it' : 'they'} came back from ${placeWords(state.provider).from} just as Secure Box finished deleting ${one ? 'it' : 'them'}`);
    }
  }

  // What was saved comes off the note; the open folder moves on if it went.
  if (!note || placeNow() !== place) return;
  await setNote(settleFolders(dropFromNote(note, { files: leaving, folders }), vaultIndex(state.vault)));
  files.vaultChanged();
  const finished = names.length && !asked ? finishedWords({ names }, { removing }) : '';
  if (finished && back.length < removed.length) toast(finished);
}

// ---------------------------------------------------------------------------
// The rest of the session
// ---------------------------------------------------------------------------
/** The vault opened or changed (a sync, a restore): its note is read, kept to what it still has, and checked. */
export function waitingVaultChanged() {
  if (!cloudVault()) return;
  load()
    .then(() => {
      if (!note || !current()) return show();
      const index = vaultIndex(state.vault);
      const pruned = settleFolders(pruneNote(note, index), index);
      if (pruned !== note) setNote(pruned);
      else show();
      setTimeout(() => check(), 2500); // once the vault has settled in
      return undefined;
    })
    .catch((err) => console.warn('Deletes waiting for room:', err));
}

/** Another vault opened, or the vault locked: nothing of this one's is shown or checked. */
export function resetWaiting() {
  note = null;
  loadedFor = '';
  loading = null;
  refused = null;
  latest = null;
  lastCheck = -Infinity;
  stopTimer();
  waitingStore.set({ items: new Map(), notice: null });
}

if (typeof window !== 'undefined') {
  // The demo's storage starts afresh each time the page opens: what waited in it before is gone.
  if (DEMO) memory.forgetWaitingNotes();
  const shown = () => {
    if (document.visibilityState === 'visible') check();
  };
  document.addEventListener('visibilitychange', shown);
  window.addEventListener('focus', shown);
  window.addEventListener('secure-box:online', () => check({ force: true }));
  window.addEventListener('secure-box:saved', () => check({ force: true })); // a save went through: there's room
  window.addEventListener('storage', (event) => {
    if (event.key === memory.waitingKey) reread();
  });
}
