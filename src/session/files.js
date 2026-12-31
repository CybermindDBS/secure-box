/**
 * The Files tab: a file manager over the encrypted index in the vault. Names and folders exist
 * only inside the vault; the cloud (or this device) holds opaque, randomly named blobs.
 *
 * Uploads run a few at a time, are saved to the vault in small batches, survive a passing
 * network failure (the clouds' uploads resume piece by piece), wait while the browser is offline
 * and go on by themselves once it's back, pause when the sign-in runs out, start over once when
 * the cloud forgets one, and stop together when the storage is full. Deleting takes the files out
 * of the vault first, then deletes their encrypted copies; any copy that can't be deleted yet is
 * remembered (inside the encrypted vault) and tried again later. When the storage is too full to
 * save a delete, the copies go to the bin first and the delete finishes once there's room
 * (waiting.js).
 */
import { trashCopies } from '../core/backend.js';
import { cloud } from '../core/clouds.js';
import { MAX_FILE_SIZE, createPieceWriter, decryptFile, encryptFile, layout } from '../core/fileformat.js';
import { canThumbnail, formatBytes, guessType, kindOf } from '../core/filetypes.js';
import { browserOffline, isFull, isOffline, shortWhy, whyOf } from '../core/failure.js';
import { askWorker, downloadsUnderWay, fileUrl, forgetStreams, whenStopped, whyStopped, zipUrl } from '../core/stream.js';
import { makeThumbnail } from '../core/thumbs.js';
import { copiesBack, forgetThumbs } from './thumbs.js';
import { runTask } from '../workers/pool.js';
import { collectTree, copiesInUse, folderChain, makeFileEntry, makeFolder, uniqueName, uniqueNameWhere, vaultIndex } from '../core/vault.js';
import { ask, confirmDialog, dialogs, dismissToast, toast } from './bridge.js';
import { commit, connected, driveFresh, ensureDrive, reconnectAfterRefusal, workHere } from './cloud.js';
import { saysAccessEnded, saysMissing, storagePageFor, tellFailed } from './explain.js';
import { roomFor } from './storage.js';
import { downloadFile, eachDropped, namesOf, pickFiles, tellUnread } from './io.js';
import { pushNav } from './nav.js';
import { providerName } from './places.js';
import { pref } from './prefs.js';
import { DEMO, createStore, pause, state } from './store.js';
import { dropFromViewer } from './viewer.js';
import { doing, workCount } from './work.js';
import { resetWaiting, tellWaiting, waitForRoom, waitingKind, waitingVaultChanged } from './waiting.js';

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
export const ROOT_NAME = 'All files';
export const KIND_ICON = { image: 'image', video: 'video', audio: 'audio', pdf: 'file', doc: 'note', sheet: 'sheet', slides: 'slides', code: 'code', text: 'note', archive: 'archive', other: 'file' };

const store = createStore({
  folder: null, // the open folder (null: All files)
  query: '',
  selected: new Set(),
  anchor: null, // where a Shift range starts
  pending: new Map(), // id -> 'deleting' | 'moving' | 'renaming' (#10)
  missing: new Set(), // names of encrypted copies that aren't where the vault is (deleted outside Secure Box, say)
  added: null, // a folder just made: shown and lit up for a moment, not chosen
  transfers: [], // what the uploads tray shows: a row for each upload
  summary: null, // and their totals (snapshot)
  tray: 'open', // 'open' | 'collapsed'
});
const get = () => store.get();
const set = (patch) => store.set((v) => ({ ...v, ...patch }));

/** Lights up `id` for a moment where it now is (a folder just made), without choosing it. */
function markAdded(id) {
  set({ added: id });
  setTimeout(() => {
    if (get().added === id) set({ added: null });
  }, 1800);
}

const vault = () => state.vault;
const isLocal = () => state.backend?.kind === 'local';
// Found by id at once, however big the vault (core/vault.js, vaultIndex).
const index = () => (vault() ? vaultIndex(vault()) : null);
const folderById = (id) => (id ? index()?.folders.get(id) : undefined);
const fileById = (id) => (id ? index()?.files.get(id) : undefined);
export { fileById, folderById };

// ===========================================================================
// What is shown
// ===========================================================================
const timeOf = (item) => {
  const t = new Date(item.updated || item.created || Date.now()).getTime();
  return Number.isFinite(t) ? t : Date.now();
};

function sortFiles(list, sort) {
  const byName = (a, b) => collator.compare(a.name, b.name);
  if (sort === 'type') {
    const kinds = new Map(list.map((f) => [f, kindOf(f)]));
    return list.sort((a, b) => collator.compare(kinds.get(a), kinds.get(b)) || byName(a, b));
  }
  const order = {
    updated: (a, b) => timeOf(b) - timeOf(a) || byName(a, b),
    size: (a, b) => b.size - a.size || byName(a, b),
  }[sort];
  return list.sort(order || byName);
}

/** The folders and files the Files tab shows: the open folder's, or everything matching a search. */
export function visibleEntries(v = vault(), folder = get().folder, query = get().query, sort = pref('sort')) {
  if (!v) return { folders: [], files: [] };
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length) {
    const match = (name) => terms.every((t) => name.toLowerCase().includes(t));
    return {
      folders: v.folders.filter((f) => match(f.name)).sort((a, b) => collator.compare(a.name, b.name)),
      files: sortFiles(v.files.filter((f) => match(f.name)), sort),
    };
  }
  const { foldersIn, filesIn } = vaultIndex(v);
  return {
    folders: [...foldersIn(folder)].sort((a, b) => collator.compare(a.name, b.name)),
    files: sortFiles([...filesIn(folder)], sort),
  };
}

/** What a folder holds at any depth: { folders, files, bytes } (worked out once per vault). */
export const folderStats = (folderId) => vaultIndex(vault()).totals(folderId);

export const folderPath = (file) => [ROOT_NAME, ...folderChain(vault(), file.folder).map((f) => f.name)].join(' / ');
export const crumbsOf = (folder) => folderChain(vault(), folder);

// ===========================================================================
// Moving around and choosing
// ===========================================================================
// Opening a folder is a step Back can return from (looked up when called: the modules import each other).
let onNavigate = () => pushNav();

/** `push: false` when the browser's Back or Forward brought us here (no new history entry). */
export function openFolder(id, { push = true } = {}) {
  const target = id && folderById(id) ? id : null;
  const moved = get().folder !== target || get().query;
  set({ folder: target, query: '', selected: new Set(), anchor: null });
  if (push && moved) onNavigate();
}

export function goUp() {
  const folder = folderById(get().folder);
  if (folder) openFolder(folder.parent ?? null);
}

export function setFilesQuery(query) {
  set({ query, selected: new Set(), anchor: null });
}

export function setSelection(ids, anchor = undefined) {
  set({ selected: new Set(ids), ...(anchor !== undefined ? { anchor } : {}) });
}

export function toggleSelected(id) {
  const selected = new Set(get().selected);
  if (selected.has(id)) selected.delete(id);
  else selected.add(id);
  set({ selected, anchor: id });
}

/** Shift: everything from the anchor to `id` in `order`; with `add` (Ctrl/⌘ too) on top of what's chosen. */
export function selectRange(id, order, { add = false } = {}) {
  const anchor = get().anchor ?? id;
  const a = order.indexOf(anchor);
  const b = order.indexOf(id);
  if (a < 0 || b < 0) return setSelection([id], id);
  const range = order.slice(Math.min(a, b), Math.max(a, b) + 1);
  set({ selected: new Set(add ? [...get().selected, ...range] : range) });
}

export const clearSelection = () => set({ selected: new Set(), anchor: null });

export function selection() {
  const ids = [...get().selected];
  return { folders: ids.filter((id) => folderById(id)), files: ids.filter((id) => fileById(id)) };
}

/**
 * `folderIds` and `fileIds` without what waits for room to finish deleting (waiting.js): it's on
 * its way out. Null, once that's said, when nothing else was chosen.
 */
function settled(folderIds, fileIds) {
  const left = { folders: folderIds.filter((id) => !waitingKind(id)), files: fileIds.filter((id) => !waitingKind(id)) };
  if (left.folders.length || left.files.length || !(folderIds.length || fileIds.length)) return left;
  const first = folderById(folderIds[0]) || fileById(fileIds[0]);
  if (first) tellWaiting(first);
  return null;
}

const setPending = (ids, what) => {
  const pending = new Map(get().pending);
  for (const id of ids) {
    if (what) pending.set(id, what);
    else pending.delete(id);
  }
  set({ pending });
};

// ===========================================================================
// Reading files: streamed through the service worker, or decrypted in the page
// ===========================================================================
const objectUrls = new Map();

async function decryptHere(file, part = 'content', { onProgress } = {}) {
  const plan = layout({ size: file.size, thumbBytes: file.thumbBytes, chunk: file.chunk });
  const end = part === 'thumb' ? plan.contentStart - 1 : plan.total - 1;
  const stream = await state.backend.readRange(file.blob, 0, end);
  return decryptFile(stream, file, { part, onProgress });
}

export async function sourceUrl(file) {
  if (state.streaming) return fileUrl(file.id);
  if (!objectUrls.has(file.id)) objectUrls.set(file.id, URL.createObjectURL(new Blob(await decryptHere(file), { type: file.type })));
  return objectUrls.get(file.id);
}

/** Why the streaming worker couldn't read a file: `why`, with the status it gave. */
function readFailure(status, why) {
  if (status === 401) return Object.assign(new Error(`${providerName()} access has ended. Reconnect, then try again.`), { status, code: 'expired' });
  return Object.assign(new Error(why || `The file couldn’t be read (${status}).`), { status });
}

/** A file's bytes, asked of the streaming worker, read to the end. */
async function readFromWorker(file, init) {
  const url = fileUrl(file.id);
  const res = await askWorker(url, { ...init, cache: 'no-store' });
  if (!res.ok) throw readFailure(res.status, await res.text());
  try {
    return await res.arrayBuffer();
  } catch {
    // It broke off midway. The browser says no more than that; the worker says why.
    const stop = await whyStopped(url);
    throw readFailure(stop?.status || 503, stop?.why || 'The file couldn’t be read to its end. Try again.');
  }
}

export async function fetchBytes(file) {
  if (state.streaming) return readFromWorker(file);
  return new Blob(await decryptHere(file)).arrayBuffer();
}

/** Plaintext bytes [start, end] of a file (to sniff unknown types). */
export async function fetchRange(file, start, end) {
  if (state.streaming) return new Uint8Array(await readFromWorker(file, { headers: { Range: `bytes=${start}-${end}` } }));
  return new Uint8Array(await new Blob(await decryptHere(file)).arrayBuffer()).subarray(start, end + 1);
}

// ===========================================================================
// Encrypted copies that went missing (deleted outside Secure Box, say)
// ===========================================================================
/** A "not found" for a file's encrypted copy, from wherever it was read. */
export const isMissingCopy = (err) => err?.code === 'not-found' || err?.status === 404;

/** Notes that a file's encrypted copy is missing (`there` false), or there after all. */
export function noteCopy(file, there) {
  const missing = get().missing;
  if (missing.has(file.blob) !== there) return;
  const next = new Set(missing);
  if (there) {
    next.delete(file.blob);
    copiesBack(new Set([file.blob]));
  } else next.add(file.blob);
  set({ missing: next });
}

/**
 * Looks for files whose encrypted copy isn't where the vault is: deleted by hand from the
 * vault's folder, say, or in the cloud's own app. Their entries stay (only an entry can open a
 * copy that's put back), marked missing, so they can be put back or removed. A file added or
 * changed in the last few minutes isn't counted yet: a sync service, or a cloud's search, may
 * still be catching up with it.
 */
export async function checkCopies() {
  const backend = state.backend;
  const v = vault();
  if (!backend?.absent || !v?.files.length) return;
  const settled = Date.now() - 2 * 60_000;
  const names = v.files.filter((f) => timeOf(f) < settled).map((f) => f.blob);
  let gone;
  try {
    gone = await backend.absent(names);
  } catch (err) {
    console.warn('Checking the encrypted copies:', err);
    return;
  }
  if (state.backend !== backend) return;
  const checked = new Set(names);
  copiesBack(new Set([...get().missing].filter((name) => checked.has(name) && !gone.includes(name))));
  set({ missing: new Set([...[...get().missing].filter((name) => !checked.has(name)), ...gone]) });
}

/**
 * Of `list`, the files whose encrypted copy is missing. Asked about afresh when one may have gone
 * since the vault opened (`fresh`), and when all were missing before: they may be back.
 */
async function copiesGone(list, { fresh = list.every((f) => get().missing.has(f.blob)) } = {}) {
  const backend = state.backend;
  if (!backend?.absent) return [];
  const names = new Set(await backend.absent(list.map((f) => f.blob), { fresh }));
  const gone = (f) => names.has(f.blob);
  if (state.backend === backend) for (const f of list) noteCopy(f, !gone(f));
  return list.filter(gone);
}

/** Is this file's encrypted copy missing? (When that can't be told now, opening it will.) */
export const copyGone = (file) => copiesGone([file]).then((gone) => gone.length > 0, () => false);

// Where a missing copy was, and how to get it back, in each cloud.
const MISSING_FROM = {
  google: ['in your Google Drive', 'take it out of the bin there'],
  microsoft: ['in your OneDrive', 'restore it from the OneDrive recycle bin'],
  dropbox: ['in your Dropbox', 'restore it from “Deleted files” there'],
};

function missingFrom() {
  if (DEMO && state.provider !== 'local') return ['in the demo vault', 'put it back'];
  if (state.provider !== 'local') return MISSING_FROM[state.provider] || MISSING_FROM.google;
  return state.backend?.where === 'folder' ? ['in the vault’s folder', 'put it back from the Recycle Bin or Trash, or restore a backup'] : ['in this browser', 'restore a backup'];
}

/** What to say about a file whose encrypted copy is missing, for where the vault is. */
export function missingCopyText() {
  const [where, back] = missingFrom();
  return `It isn’t ${where} any more, so it can’t be opened. If it was deleted by mistake, ${back}, then try again. Otherwise, remove the file from your vault.`;
}

/** The whole decrypted file as a File (to share it to another app). */
export async function fileForSharing(file) {
  return new File([await fetchBytes(file)], file.name, { type: file.type || 'application/octet-stream' });
}

export function releaseUrls() {
  for (const url of objectUrls.values()) URL.revokeObjectURL(url);
  objectUrls.clear();
}

/**
 * Hands a service-worker URL to the browser as a download. Chrome can send <a download> clicks
 * straight to the server, skipping the worker; a navigation in a hidden frame always reaches it.
 * If the worker answers with an error instead of a file, the frame shows its text, and when the
 * download of `name` breaks off midway the worker says so: pass it on. But when it's that the
 * cloud's access is over, that asks to Reconnect, and the download starts again, at a new address
 * (`address()`: Reconnect clears what the worker was told). When an encrypted copy is missing,
 * `missing()` has its say first: it resolves with true once it has told about it itself.
 */
function downloadViaWorker(address, { name, missing, again = true }) {
  const url = address();
  const failed = async (why, begun) => {
    if (again && saysAccessEnded(why)) {
      return reconnectAfterRefusal()
        .then(() => downloadViaWorker(address, { name, missing, again: false }))
        .catch((err) => err?.code !== 'cancelled' && tellFailed(`download “${name}”`, err));
    }
    if (saysMissing(why) && (await missing().catch(() => false))) return undefined;
    const text = why && why.length <= 200 ? why : 'Try again.';
    return toast(begun ? `The download of “${name}” stopped` : `Couldn’t download “${name}”`, 'error', { detail: text });
  };
  whenStopped(url, (why) => failed(why, true));
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.title = 'Download';
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.addEventListener('load', () => {
    let text = '';
    try {
      text = frame.contentDocument?.body?.textContent?.trim() || '';
    } catch {
      /* not readable: nothing to report */
    }
    if (!text) return;
    frame.remove();
    failed(text, false);
  });
  frame.src = url;
  document.body.append(frame);
  setTimeout(() => frame.remove(), 120_000);
}

export async function download(file) {
  if (waitingKind(file.id)) return tellWaiting(file);
  await ensureDrive();
  // The worker streams the decrypted file straight into the browser's download.
  if (state.streaming) downloadViaWorker(() => fileUrl(file.id, { download: true }), { name: file.name, missing: async () => void noteCopy(file, false) });
  // Without it, the file is decrypted here first, counted as a download under way until it's
  // handed to the browser (Auto-lock waits for it; Lock asks first).
  else await doing('download', (moved) => saveHere(file, moved));
}

/** Decrypts `file` in the page and hands it to the browser as a download. */
async function saveHere(file, moved) {
  downloadFile(file.name, new Blob(await decryptHere(file, 'content', { onProgress: moved }), { type: file.type }), file.type);
}

/** Without the streaming worker, files go one at a time, each one decrypted here first. */
async function downloadEach(list) {
  if (list.length > 10 && !(await confirmDialog({ title: `Download ${list.length} files?`, message: 'Each file is decrypted and saved separately. Your browser may ask to allow multiple downloads.', confirmLabel: 'Download' }))) return;
  for (const [i, file] of list.entries()) {
    await ensureDrive(); // Reconnect, when it's needed, isn't counted: it waits for you
    // The files still to come count as under way too, until the last is handed over.
    await doing(
      'download',
      async (moved) => {
        await saveHere(file, moved);
        if (i < list.length - 1) await pause(400); // let the browser start each download
      },
      list.length - i,
    );
  }
}

/** A file or folder name that unpacks safely on Windows, macOS and Linux. */
function zipName(name) {
  const clean = String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
  return clean && clean !== '.' && clean !== '..' ? clean : '_';
}

function uniqueZipName(taken, name, isFile) {
  const dot = isFile ? name.lastIndexOf('.') : -1;
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let pick = name;
  for (let n = 2; taken.has(pick.toLowerCase()); n++) pick = `${stem} (${n})${ext}`;
  taken.add(pick.toLowerCase());
  return pick;
}

/** ZIP entries for chosen folders (with everything inside) and files, in a stable order. */
function zipEntries(folderIds, fileIds) {
  const v = vault();
  const byName = (a, b) => collator.compare(a.name, b.name);
  const covered = new Set(folderIds.flatMap((id) => collectTree(v, id).folderIds));
  const entries = [];
  const addFile = (file, path, taken) => {
    entries.push({ path: `${path}${uniqueZipName(taken, zipName(file.name), true)}`, size: file.size, mtime: timeOf(file), fileId: file.id });
  };
  const addFolder = (folder, path, taken) => {
    const here = `${path}${uniqueZipName(taken, zipName(folder.name), false)}/`;
    entries.push({ path: here, dir: true, mtime: timeOf(folder) });
    const inner = new Set();
    const { foldersIn, filesIn } = vaultIndex(v);
    for (const sub of [...foldersIn(folder.id)].sort(byName)) addFolder(sub, here, inner);
    for (const file of [...filesIn(folder.id)].sort(byName)) if (!waitingKind(file.id)) addFile(file, here, inner);
  };
  const top = new Set();
  // A folder or file already inside another chosen folder isn't added twice.
  for (const id of folderIds) {
    const folder = folderById(id);
    if (folder && !covered.has(folder.parent)) addFolder(folder, '', top);
  }
  for (const id of fileIds) {
    const file = fileById(id);
    if (file && !covered.has(file.folder)) addFile(file, '', top);
  }
  return entries;
}

/**
 * Of `chosen`, files to download, the ones marked as missing their encrypted copy: a ZIP would
 * break off at the first of them. A few are looked for again, as they may be back by now.
 */
async function lostOf(chosen) {
  const marked = chosen.filter((f) => get().missing.has(f.blob));
  return marked.length && marked.length <= 20 ? copiesGone(marked).catch(() => marked) : marked;
}

/** Whether to download without the `lost` ones: `rest` files are left then. */
async function goOnWithout(lost, rest) {
  const one = lost.length === 1;
  const which = namesOf(lost);
  const why = `The encrypted ${one ? 'copy' : 'copies'} of ${which} ${one ? 'isn’t' : 'aren’t'} ${missingFrom()[0]} any more`;
  if (rest) return confirmDialog({ title: `Download without ${one ? which : `${lost.length} files`}?`, message: `${why}, so ${one ? 'it' : 'they'} can’t be downloaded.`, confirmLabel: 'Download the rest' });
  toast(one ? `${which} can’t be downloaded` : 'These files can’t be downloaded', 'error', { detail: `${why}.` });
  return false;
}

/** Several folders and files as one ZIP that keeps the folders, built while it downloads. */
export async function downloadZip(folderIds, fileIds) {
  let entries = zipEntries(folderIds, fileIds);
  const chosen = entries.filter((e) => !e.dir).map((e) => fileById(e.fileId));
  if (!chosen.length) return toast('Nothing to download: the chosen folders are empty.');
  await ensureDrive();
  const lost = await lostOf(chosen);
  if (lost.length) {
    if (!(await goOnWithout(lost, chosen.length - lost.length))) return undefined;
    const without = new Set(lost.map((f) => f.id));
    entries = entries.filter((e) => !without.has(e.fileId));
  }
  const list = entries.filter((e) => !e.dir);
  if (!state.streaming) return downloadEach(list.map((e) => fileById(e.fileId)).filter(Boolean));
  const single = folderIds.length === 1 && !fileIds.length ? folderById(folderIds[0]) : null;
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const name = single ? `${zipName(single.name)}.zip` : `Secure Box ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.zip`;
  // One went missing since the vault opened: whether to go on without it is asked then, as above.
  const missing = async () => {
    const gone = await copiesGone(list.map((e) => fileById(e.fileId)).filter(Boolean), { fresh: true });
    if (gone.length) downloadZip(folderIds, fileIds).catch((err) => tellFailed(`make the ZIP “${name}”`, err));
    return gone.length > 0;
  };
  downloadViaWorker(() => zipUrl({ name, entries }), { name, missing });
  const bytes = list.reduce((n, e) => n + e.size, 0);
  toast(`Downloading ${name}: ${list.length} ${list.length === 1 ? 'file' : 'files'}, ${formatBytes(bytes)}`);
  return undefined;
}

/** One file downloads as itself; anything more becomes one ZIP that keeps the folders. */
export function downloadEntries(folderIds, fileIds) {
  const left = settled(folderIds, fileIds);
  if (!left) return undefined;
  if (!left.folders.length && left.files.length === 1) return download(fileById(left.files[0]));
  return downloadZip(left.folders, left.files);
}

// ===========================================================================
// Changes: new folder, rename, move, delete
// ===========================================================================
export async function newFolder() {
  const name = await ask('prompt', { title: 'New folder', label: 'Folder name', value: 'Untitled folder', confirmLabel: 'Create' });
  if (!name) return;
  await ensureDrive();
  const parent = get().folder;
  const siblings = index().foldersIn(parent).map((f) => f.name);
  const folder = makeFolder({ name: uniqueName(name, siblings, { isFolder: true }), parent });
  try {
    await connected(() => commit({ op: 'folder-put', folder }));
  } catch (err) {
    return tellFailed(`make the folder “${folder.name}”`, err);
  }
  markAdded(folder.id); // shown where it landed; choosing stays the checkbox's job
}

export async function renameEntry(entry, isFolder) {
  if (waitingKind(entry.id)) return tellWaiting(entry);
  const name = await ask('prompt', { title: isFolder ? 'Rename folder' : 'Rename file', label: 'Name', value: entry.name, confirmLabel: 'Rename', selectStem: !isFolder });
  if (!name || name === entry.name) return;
  setPending([entry.id], 'renaming');
  try {
    // Only the new name goes: it applies to the folder or file as it is now (another device may
    // have changed it meanwhile), and is kept apart from the names already beside it there.
    const fields = { name, ...(isFolder ? {} : { type: guessType(name, entry.type) }), updated: Date.now() };
    await connected(() => commit({ op: isFolder ? 'folder-update' : 'file-update', id: entry.id, fields }));
    if (!(isFolder ? folderById(entry.id) : fileById(entry.id))) toast(`“${entry.name}” was deleted on another device or in another window.`, 'error');
  } catch (err) {
    tellFailed(`rename “${entry.name}”`, err, 'its name is as it was');
  } finally {
    setPending([entry.id], null);
  }
}

export async function moveEntries(folderIds, fileIds, target) {
  const left = settled(folderIds, fileIds);
  if (!left) return;
  ({ folders: folderIds, files: fileIds } = left);
  if (!folderIds.length && !fileIds.length) return;
  const blocked = new Set(folderIds.flatMap((id) => collectTree(vault(), id).folderIds));
  const ids = [...folderIds, ...fileIds];
  const one = ids.length === 1;
  const what = one ? `“${(folderById(ids[0]) || fileById(ids[0])).name}”` : `${ids.length} items`;
  if (target === undefined) {
    const choice = await ask('moveTo', { title: `Move ${what} to…`, exclude: [...blocked], from: get().folder });
    if (!choice) return;
    target = choice.folder;
  }
  if (target !== null && blocked.has(target)) return toast('A folder can’t be moved into itself.', 'error');
  const into = target && folderById(target)?.name;
  setPending(ids, 'moving');
  try {
    await ensureDrive();
    // Each move applies to the folder or file as it is now (another device may have renamed,
    // edited or deleted it meanwhile); names are kept apart from those already in the target.
    const now = Date.now();
    const changes = [
      ...folderIds.filter((id) => folderById(id) && folderById(id).parent !== target).map((id) => ({ op: 'folder-update', id, fields: { parent: target, updated: now } })),
      ...fileIds.filter((id) => fileById(id) && fileById(id).folder !== target).map((id) => ({ op: 'file-update', id, fields: { folder: target, updated: now } })),
    ];
    if (!changes.length) return;
    await connected(() => commit({ op: 'batch', changes }));
    clearSelection();
    const gone = changes.filter((c) => !(c.op === 'file-update' ? fileById(c.id) : folderById(c.id))).length;
    if (gone) toast(`${one ? `${what} was` : gone === 1 ? 'One of them was' : `${gone} of them were`} deleted on another device or in another window meanwhile.`, 'error');
    else if (target && !folderById(target)) toast(`${into ? `“${into}”` : 'That folder'} was deleted on another device or in another window, so ${one ? what : `the ${what}`} went to ${ROOT_NAME}.`, 'error');
    else toast(`Moved to ${target ? folderById(target).name : ROOT_NAME}`);
  } catch (err) {
    tellFailed(`move ${what}`, err, one ? 'it’s where it was' : 'they’re where they were');
  } finally {
    setPending(ids, null);
  }
}

/** Where the encrypted copies of `n` deleted files go, as a sentence after another one ('' for none). */
const trashNote = (n) => (n ? ` The encrypted ${n === 1 ? 'copy goes' : 'copies go'} to ${cloud(state.provider).yourBin}.` : '');

export async function deleteEntries(folderIds, fileIds) {
  const going = settled(folderIds, fileIds);
  if (!going) return undefined;
  ({ folders: folderIds, files: fileIds } = going);
  const trees = folderIds.map((id) => collectTree(vault(), id));
  const allFolders = [...new Set(trees.flatMap((t) => t.folderIds))];
  const chosen = fileIds.map(fileById).filter(Boolean);
  const allFiles = [...new Map([...trees.flatMap((t) => t.files), ...chosen].map((f) => [f.id, f])).values()];
  const several = folderIds.length + fileIds.length > 1;
  const label = several ? `${folderIds.length + fileIds.length} items` : `“${(folderById(folderIds[0]) || fileById(fileIds[0])).name}”`;
  // Files whose encrypted copy is missing just come off the vault's list: there's nothing else to delete.
  const gone = !folderIds.length && allFiles.length > 0 && allFiles.every((f) => get().missing.has(f.blob));
  const one = allFiles.length === 1;
  // What goes besides what was chosen: the files in the folders.
  const within = allFiles.length - chosen.length;
  const where = several ? `in the ${folderIds.length === 1 ? 'folder' : `${folderIds.length} folders`}` : 'inside';
  const what = `${several ? 'them' : label}${within ? ` and the ${within === 1 ? 'file' : `${within} files`} ${where}` : ''}`;
  const ok = await confirmDialog({
    title: gone ? `Remove ${label} from your vault?` : `Delete ${label}?`,
    message: gone
      ? `${one ? 'Its encrypted copy is' : 'Their encrypted copies are'} missing, so ${one ? 'it' : 'they'} can’t be opened. This takes ${one ? 'it' : 'them'} off your vault${isLocal() ? '' : ' on every device'}. It can’t be undone.`
      : isLocal()
        ? `This deletes ${what} from the vault on this device. It can’t be undone.`
        : `This removes ${what} from Secure Box on every device.${trashNote(allFiles.length)}`,
    confirmLabel: gone ? 'Remove' : 'Delete',
    danger: true,
  });
  if (!ok) return;
  // The viewer moves on from them now: they're deleted here, not "deleted elsewhere".
  for (const f of allFiles) dropFromViewer(f.id);
  const ids = [...folderIds, ...fileIds];
  setPending(ids, 'deleting');
  const copies = allFiles.map((f) => f.blob);
  const deletedWords = gone ? 'Removed from your vault' : several ? `Deleted ${label}` : 'Deleted';
  try {
    // Out of the vault first, with a note of the encrypted copies still to delete: if deleting
    // them fails now, a later sync finishes the job.
    await connected(() => commit({ op: 'batch', changes: [{ op: 'remove', folders: allFolders, files: allFiles.map((f) => f.id) }, ...(copies.length ? [{ op: 'trash-add', names: copies }] : [])] }));
  } catch (err) {
    setPending(ids, null);
    // The storage is too full to save the delete, and deleting the usual way would free nothing
    // (the bin still counts): asked first, the copies go to the bin now, and the delete finishes
    // once there's room. In Dropbox (deleted files don't count) it's finished right away.
    if (isFull(err) && allFiles.length && !isLocal()) {
      const outcome = await waitForRoom({ chosen: { folders: folderIds, files: fileIds }, folders: allFolders, list: allFiles, missing: get().missing, moving: (on) => setPending(ids, on ? 'deleting' : null) });
      if (outcome === 'waiting' || outcome === 'deleted') clearSelection();
      if (outcome === 'deleted') toast(deletedWords);
      if (outcome !== 'no') return undefined;
    }
    const one = ids.length === 1;
    return tellFailed(`${gone ? 'remove' : 'delete'} ${label}`, err, one ? 'it’s still in your vault' : 'they’re still in your vault');
  }
  setPending(ids, null);
  clearSelection();
  toast(deletedWords);
  const left = await deleteCopies(copies);
  if (left.length) toast(`Deleted from Secure Box. ${copies.length === 1 ? 'Its encrypted copy' : left.length === 1 ? 'One encrypted copy' : `${left.length} encrypted copies`} couldn’t be removed yet: Secure Box tries again on the next sync.`, 'error');
}

// Deleting thousands of copies takes a cloud minutes: what went is noted in the vault this often,
// so that the next time it's opened goes on from there.
const NOTE_EVERY = 60_000;
const beingDeleted = new Set(); // their names while that goes on: none is asked for twice (retryTrash, after a sync)

/** Deletes encrypted copies, by name; returns the ones that couldn't be deleted (they stay on the vault's list). */
async function deleteCopies(all) {
  const names = all.filter((name) => !beingDeleted.has(name));
  if (!names.length) return [];
  const backend = state.backend;
  // A copy a file uses again (restored from a backup, or brought back by a change from another
  // device) is never deleted: it just comes off the list.
  const inUse = copiesInUse(vault());
  let done = names.filter((name) => inUse.has(name));
  let noted = performance.now();
  const note = async () => {
    if (!done.length || state.backend !== backend) return;
    const gone = done;
    done = [];
    noted = performance.now();
    await commit({ op: 'trash-done', names: gone }).catch((err) => {
      done.push(...gone);
      console.warn('Trash list:', err);
    });
  };
  for (const name of names) beingDeleted.add(name);
  try {
    // As many at a time as uploads (thousands of files deleted at once don't take hours).
    const left = await trashCopies(
      backend,
      names.filter((n) => !inUse.has(n)),
      {
        parallel: parallel(),
        onTrashed: (name) => {
          done.push(name);
          if (performance.now() - noted > NOTE_EVERY) note();
        },
      },
    );
    for (const { name, err } of left) console.warn('Delete: the encrypted copy stayed', name, err);
    await note();
    return left.map(({ name }) => name);
  } finally {
    for (const name of names) beingDeleted.delete(name);
  }
}

let retrying = false;

/** Encrypted copies left over from earlier deletes: try again (after unlocking and syncing). */
export async function retryTrash() {
  const names = vault()?.trash || [];
  if (!names.length || retrying || !state.unlocked || !driveFresh(60_000)) return;
  retrying = true;
  try {
    await deleteCopies([...names]);
  } finally {
    retrying = false;
  }
}

export function deleteSelection() {
  const s = selection();
  if (s.folders.length || s.files.length) return deleteEntries(s.folders, s.files);
  return undefined;
}

// ===========================================================================
// Saving an edited text file: in memory only, never on disk
// ===========================================================================
/**
 * Saves new contents (`bytes`) for the text file `base`. They're encrypted here with a fresh key
 * under the file's own id, into a new encrypted copy with a storage name of its own, so the old
 * copy is never overwritten in place. The file then points to the new copy, and the old one is
 * deleted like any deleted file (a later sync finishes the job if that fails now).
 * With `asNew` (the file changed or went away elsewhere meanwhile) the text becomes a new file in
 * the same folder. Resolves with the saved file's entry. If an edit was saved elsewhere at the
 * very same moment, nothing is replaced: this fails with code 'changed' (textedit.js asks).
 */
export const saveTextFile = (base, bytes, { asNew = false } = {}) => connected(() => saveText(base, bytes, asNew));

async function saveText(base, bytes, asNew) {
  const current = asNew ? null : fileById(base.id);
  const folder = current ? current.folder : folderById(base.folder) ? base.folder : null;
  const id = current ? current.id : crypto.randomUUID();
  const name = current ? current.name : uniqueName(base.name, index().filesIn(folder).map((f) => f.name));
  const type = base.type || 'text/plain';
  const file = new File([bytes], name, { type, lastModified: Date.now() });
  const plan = layout({ size: file.size, thumbBytes: 0 });
  const backend = state.backend;
  const blob = crypto.randomUUID(); // the new copy's name, recorded in the vault (vault.js, cleanFile)
  const send = await backend.openUpload({ name: blob, size: plan.total });
  const writer = createPieceWriter({ total: plan.total, send });
  let meta;
  try {
    meta = await encryptFile({ file, fileId: id, thumbnail: null, write: (piece) => writer.write(piece) });
  } catch (err) {
    await send.abort?.();
    throw err;
  }
  const entry = makeFileEntry({ id, name, type, size: file.size, folder, blob, key: meta.key, chunk: meta.chunk, thumbBytes: meta.thumbBytes }, current);
  const old = current?.blob;
  // The new copy goes into the file as it is now (a rename elsewhere meanwhile stays), and only if
  // its copy is still the one this edit started from; one deleted meanwhile comes back with it.
  const change = current
    ? { op: 'file-update', id, ifBlob: old, fields: { type, size: file.size, blob, key: meta.key, chunk: meta.chunk, thumbBytes: meta.thumbBytes, updated: entry.updated }, orAdd: entry }
    : { op: 'file-put', file: entry };
  try {
    await commit({ op: 'batch', changes: [change, ...(old ? [{ op: 'trash-add', names: [old] }] : [])] });
  } catch (err) {
    // Not saved: the new copy goes again, and the file stays as it was.
    if (state.backend === backend) await backend.trash(blob).catch(() => {});
    throw err;
  }
  if (fileById(id)?.blob !== blob) {
    // Another edit was saved elsewhere at the same moment, and stays: this copy goes again.
    if (state.backend === backend) await backend.trash(blob).catch(() => {});
    throw Object.assign(new Error('This file was saved on another device or in another window at the same moment.'), { code: 'changed' });
  }
  forgetStreams(); // the open file now reads from its new copy
  if (old) deleteCopies([old]).catch((err) => console.warn('Old copy:', err));
  return entry;
}

// ===========================================================================
// Uploads
// ===========================================================================
const tasks = [];
const ACTIVE = new Set(['queued', 'preparing', 'uploading', 'saving', 'paused']);
const RUNNING = new Set(['queued', 'preparing', 'uploading', 'saving']);
let running = 0; // uploads sending their encrypted copy right now (not the ones going into the vault)
let placing = 0; // uploads sent in full, which Dropbox still has to put in their place (backend.js, onSent)
let reading = 0; // dropped folders still being read: their files are queued as they're found
let drops = 0; // bumped by Stop all: a dropped folder still being read stops there
let stoppedFor = ''; // the storage is full: nothing else starts until you retry
let stoppedNote = 0; // the message that says so, which goes when you do
let clearing = 0; // the clock that takes the upload box away once everything in it is done
const parallel = () => (state.backend?.kind === 'local' ? 2 : 3);

// What's waiting to start, oldest first, taken from the front, so starting the next of thousands
// doesn't go through all of them each time. It may still hold some that were cancelled since.
let waiting = [];
let head = 0;
const queueUp = (task) => waiting.push(task);
function nextWaiting() {
  while (head < waiting.length) {
    const task = waiting[head++];
    if (task.status === 'queued') return task;
  }
  waiting = [];
  head = 0;
  return null;
}
/** Whether more uploads are about to be sent (backend.js, openUpload). */
const moreComing = () => running > 0 || head < waiting.length;

// What the tray shows: a row for each upload, made again only when that upload changed, and the
// totals, at most every 150 ms however many files are going.
let snapTimer = 0;
function rowOf(task) {
  const row = task.row;
  const pausedFor = task.status === 'paused' ? task.pausedFor || 'signin' : '';
  if (row && row.status === task.status && row.progress === task.progress && row.error === task.error && row.pausedFor === pausedFor) return row;
  task.type ??= guessType(task.file.name, task.file.type);
  task.row = { id: task.id, name: task.file.name, savedAs: task.savedAs || '', size: task.file.size, type: task.type, status: task.status, progress: task.progress, error: task.error, local: task.local, pausedFor };
  return task.row;
}
function snapshot() {
  clearTimeout(snapTimer);
  snapTimer = 0;
  // `offline`: of the paused ones, those waiting for the connection (they carry on by themselves).
  const sum = { files: 0, active: 0, failed: 0, paused: 0, offline: 0, stopped: 0, finished: 0, bytes: 0, sent: 0, local: tasks.length > 0, reading: reading > 0 };
  const transfers = tasks.map((task) => {
    const row = rowOf(task);
    if (!row.local) sum.local = false;
    if (row.status === 'cancelled') {
      sum.stopped++;
      return row;
    }
    sum.files++;
    sum.bytes += row.size;
    sum.sent += row.size * (row.status === 'done' ? 1 : row.progress);
    if (row.status === 'done') sum.finished++;
    else if (row.status === 'error') sum.failed++;
    else if (row.status === 'paused') {
      sum.paused++;
      if (row.pausedFor === 'offline') sum.offline++;
    } else sum.active++;
    return row;
  });
  set({ transfers, summary: sum });
}
const snapSoon = () => {
  snapTimer ||= setTimeout(snapshot, 150);
};

/** Whether files just chosen go into the vault: they fit, or are tried anyway (storage.js), and weren't stopped meanwhile. */
async function fits(chosen) {
  const drop = drops;
  return (await roomFor(chosen)) && drop === drops;
}

/** Opens the browser's file picker and uploads what's chosen into the open folder. */
export async function upload({ directory = false } = {}) {
  if (!driveFresh(10 * 60_000)) {
    await ensureDrive(); // reconnect first; the file picker needs a fresh click
    return toast('Reconnected — choose Upload again.');
  }
  const target = get().folder;
  const picked = await pickFiles({ folder: directory });
  if (!(await fits(picked))) return undefined;
  enqueue(picked.map((file) => ({ file, path: directory ? file.webkitRelativePath.split('/').slice(0, -1) : [] })), target);
  return undefined;
}

/**
 * Files and folders dropped on the Files tab (or on a folder), with their folders. A dropped
 * folder of thousands starts uploading at once: its files are queued a batch at a time as
 * they're found, instead of after the whole folder has been read.
 */
export async function uploadFromDrop(dataTransfer, target = get().folder) {
  // Entries must be read before the drop event finishes.
  const entries = [...dataTransfer.items].map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
  const plain = [...dataTransfer.files];
  // Files only (not folders, read as they upload): their sizes are known, so the space is checked first.
  if ((!entries.length || entries.every((entry) => entry.isFile)) && !(await fits(plain))) return;
  if (!entries.length) {
    enqueue(plain.map((file) => ({ file, path: [] })), target);
    return;
  }
  reading++;
  const drop = drops;
  let found = [];
  let more = false; // a later batch of the same drop
  let sentAt = performance.now();
  const send = () => {
    if (drop !== drops) found = []; // stopped meanwhile
    if (found.length) enqueue(found, target, { more });
    more ||= found.length > 0;
    found = [];
    sentAt = performance.now();
  };
  const each = (file, path) => {
    found.push({ file, path });
    if (found.length >= 200 || performance.now() - sentAt > 250) send();
  };
  eachDropped(entries, each, () => drop !== drops)
    .then((unread) => {
      send();
      if (drop !== drops) return; // stopped meanwhile: nothing more to say
      if (unread.length) tellUnread(unread);
      else if (!more) toast(entries.length === 1 ? `“${entries[0].name}” is empty: there’s nothing to upload.` : 'These folders are empty: there’s nothing to upload.');
    })
    .finally(() => {
      reading--;
      snapSoon();
      pump(); // nothing more is coming from this drop
    });
}

/**
 * Queues files for the open vault. An item may carry `after()`, run once it's encrypted and
 * saved. Resolves when every item has finished, failed or stopped. `more`: another batch of
 * files from the same drop (when the storage filled up meanwhile, they stop too).
 */
export function enqueue(items, target = get().folder, { more = false } = {}) {
  if (!items.length) return Promise.resolve([]);
  if (!more) startAgain();
  const added = items.map(({ file, path, after }) => {
    const task = { id: crypto.randomUUID(), file, path, target, after, backend: state.backend, local: state.backend?.kind === 'local', progress: 0, status: 'queued', error: '', abort: new AbortController() };
    task.finished = new Promise((resolve) => {
      task.settle = resolve;
    });
    if (stoppedFor) {
      task.status = 'error';
      task.error = stoppedFor;
      task.settle('error');
    } else queueUp(task);
    return task;
  });
  for (const task of added) tasks.push(task);
  set({ tray: 'open' });
  snapshot();
  pump();
  return Promise.all(added.map((t) => t.finished));
}

function pump() {
  while (running < parallel()) {
    const task = nextWaiting();
    if (!task) break;
    if (task.backend !== state.backend) {
      // The vault changed: what's still waiting belonged to the one that closed.
      task.status = 'cancelled';
      task.settle('cancelled');
      continue;
    }
    const waits = task.local ? '' : browserOffline() ? 'offline' : !driveFresh(2 * 60_000) ? 'signin' : '';
    if (waits) {
      // Offline, or the sign-in about to run out: they wait, for the connection or Reconnect & resume.
      for (const t of [task, ...tasks.filter((t) => t.status === 'queued')]) Object.assign(t, { status: 'paused', pausedFor: waits, live: false });
      snapSoon();
      break;
    }
    run(task);
  }
  if (!reading && !tasks.some((t) => ACTIVE.has(t.status))) {
    newFolders.clear();
    newPaths.clear();
    clearTimeout(clearing);
    if (tasks.length && tasks.every((t) => t.status === 'done')) clearing = setTimeout(clearFinished, 4000);
  }
}

/**
 * An upload: its encrypted copy is sent, then it goes into the vault with others that finish
 * about then. One whose copy is stored already (it was waiting for the connection, or a fresh
 * sign-in, when it was to be saved) only goes into the vault. The next file starts once this one
 * is sent.
 */
async function run(task) {
  running++;
  task.status = 'preparing';
  snapSoon();
  let entry = task.entry || null;
  let sent = false;
  const onSent = () => {
    if (sent) return;
    sent = true;
    running--;
    placing++;
    pump();
  };
  if (!entry) {
    try {
      entry = await uploadOne(task, onSent);
    } catch (err) {
      failed(task, err);
    }
  }
  if (sent) placing--;
  else running--;
  if (entry) {
    // The encrypted copy is stored: the next file starts while this one is saved to the vault.
    task.entry = entry;
    task.status = 'saving';
    task.progress = 1;
    snapSoon();
    pump();
    try {
      // Saved under another name when one beside it has its name ("Report (2).pdf"): the tray says so.
      const name = await saveEntry(entry, task.backend);
      task.entry = null;
      task.savedAs = name !== task.file.name ? name : '';
      task.status = 'done';
      if (task.after) await Promise.resolve().then(task.after).catch((err) => console.warn('After saving:', err));
    } catch (err) {
      failed(task, err);
    }
  }
  // Paused, or starting over: not finished yet.
  if (task.status !== 'paused' && task.status !== 'queued') task.settle?.(task.status);
  snapSoon();
  pump();
}

/** Failures an upload waits out instead of failing: a sign-in that ran out, or no connection. */
const waitsFor = (err) => (err?.code === 'expired' ? 'signin' : isOffline(err) ? 'offline' : '');

/**
 * An upload that didn't go through: stopped; waiting, for "Reconnect & resume" after a sign-in
 * that ran out, or for the connection (then it goes on by itself); started over, once, when the
 * cloud forgot it; or failed.
 */
function failed(task, err) {
  const waits = waitsFor(err);
  if (err?.name === 'AbortError') {
    task.status = 'cancelled';
    task.error = '';
    dropCopy(task);
  } else if (waits) {
    task.status = 'paused';
    task.pausedFor = waits;
    task.live = false; // nothing of it is under way: it starts again (a stored copy only goes into the vault)
    if (!task.entry) task.progress = 0;
    task.error = '';
    task.abort = new AbortController();
  } else if (err?.code === 'session-gone' && !task.restarted && !task.entry) {
    // The cloud forgot the upload (it ran out, say): the file starts over by itself, once.
    task.restarted = true;
    Object.assign(task, { status: 'queued', progress: 0, error: '', abort: new AbortController() });
    queueUp(task);
  } else {
    task.status = 'error';
    task.error = uploadError(err);
    task.entry = null; // its copy went (saveBatch): trying again sends it again
    if (isFull(err) || err?.code === 'folder-limit' || err?.code === 'upload-limit') stopQueue(err);
  }
}

/** Why an upload failed, for its row: what happened and what to do, short of the storage's story. */
function uploadError(err) {
  if (err?.code === 'quota') return `${shortWhy(err)}. Free up space, then retry.`;
  if (err?.code === 'folder-limit') return 'Google’s limit of 500,000 items in your vault’s folder is reached.';
  if (err?.code === 'upload-limit') return `${shortWhy(err)}. Retry once Dropbox allows uploads again.`;
  return err?.message || String(err);
}

/** A stored copy that won't go into the vault (the upload was stopped) goes again. */
function dropCopy(task) {
  if (!task.entry) return;
  task.backend?.trash(task.entry.blob).catch(() => {});
  task.entry = null;
}

/**
 * The storage is full (or Google's folder limit, or Dropbox's monthly upload limit, is reached):
 * everything still waiting stops, with one message, rather than each failing the same way in turn.
 */
function stopQueue(err) {
  if (stoppedFor) return;
  stoppedFor = uploadError(err);
  let stopped = 0;
  for (const t of tasks) {
    if (t.status === 'queued' || (t.status === 'paused' && !t.live)) {
      t.status = 'error';
      t.error = stoppedFor;
      dropCopy(t);
      t.settle?.('error');
      stopped++;
    }
  }
  const page = storagePageFor(err);
  const rest = stopped ? ` The ${stopped === 1 ? 'upload' : `${stopped} uploads`} still waiting ${stopped === 1 ? 'was' : 'were'} stopped too.` : '';
  const several = tasks.filter((t) => t.status === 'error' || ACTIVE.has(t.status)).length > 1;
  const say = (detail, more = {}) => toast('Couldn’t upload', 'error', { detail, ...more });
  if (err?.code === 'folder-limit') stoppedNote = say(`Your vault’s folder in Google Drive has reached Google’s limit of 500,000 items.${rest}`);
  else if (err?.code === 'upload-limit') stoppedNote = say(`${whyOf(err)}.${rest} Retry once Dropbox allows uploads again.`);
  else stoppedNote = say(`${whyOf(err)}.${rest} Free up space, then retry ${several ? 'them' : 'it'}.`, page ? { button: 'Manage storage', href: page } : {});
}

/** You retry, or upload something else: the queue goes again, and what had stopped it isn't said any more. */
function startAgain() {
  stoppedFor = '';
  if (stoppedNote) dismissToast(stoppedNote);
  stoppedNote = 0;
}

// The folders of dropped folders that the vault doesn't have yet, shared by the files going into
// them. Each goes into the vault together with the first file saved in it (saveBatch), not in a
// save of its own, so a cancelled upload leaves no empty folders behind either.
const newFolders = new Map(); // the id it was given -> { folder, saved }
const newPaths = new Map(); // where it was dropped, and its path there -> the same

const nameIs = (name) => {
  const lower = name.toLowerCase();
  return (folder) => folder.name.toLowerCase() === lower;
};
const folderNamed = (parent, name) => index().foldersIn(parent).find(nameIs(name));

/** The id of the folder a file goes to: `path` in `target`. */
function folderAt(target, path) {
  // The folder it was going into was deleted meanwhile: All files instead.
  let parent = target && folderById(target) ? target : null;
  let key = parent || '';
  for (const name of path) {
    key += `/${name.toLowerCase()}`;
    const folder = makeFolder({ name, parent });
    const there = folderNamed(parent, folder.name) || newPaths.get(key)?.folder;
    if (!there) {
      const plan = { folder, saved: false };
      newFolders.set(folder.id, plan);
      newPaths.set(key, plan);
    }
    parent = (there || folder).id;
  }
  return parent;
}

/**
 * For files about to be saved in folder `id`: puts the new folders that takes into `making`
 * (id -> { folder, saved }), the outer ones first. Returns the folder's id: another one's, when
 * one of that name was made there meanwhile. One deleted since it was saved isn't made again.
 */
function foldersFor(id, making) {
  const plan = newFolders.get(id);
  if (!plan || plan.saved || making.has(plan.folder.id)) return plan ? plan.folder.id : id;
  const parent = plan.folder.parent && foldersFor(plan.folder.parent, making);
  if (parent && !folderById(parent) && !making.has(parent)) return parent; // deleted, with all that was in it
  const there = folderNamed(parent, plan.folder.name);
  const twin = there || [...making.values()].map(({ folder }) => folder).filter((f) => f.parent === parent).find(nameIs(plan.folder.name));
  plan.folder = twin || { ...plan.folder, parent };
  plan.saved = Boolean(there);
  if (!twin) making.set(plan.folder.id, plan);
  return plan.folder.id;
}

/** Encrypts and stores one file's copy (`onSent`: backend.js); resolves with its vault entry (not saved to the vault yet). */
async function uploadOne(task, onSent) {
  const { file } = task;
  if (file.size > MAX_FILE_SIZE) throw new Error(`Files up to ${formatBytes(MAX_FILE_SIZE)} are supported.`);
  const folder = folderAt(task.target, task.path);
  const id = crypto.randomUUID();
  const type = guessType(file.name, file.type);
  // Photos' thumbnails are made in a worker; a video's needs the page (a <video> element).
  const thumbnail = !canThumbnail({ name: file.name, type })
    ? null
    : type.startsWith('image/')
      ? await runTask('thumbnail', { file }).catch(() => makeThumbnail(file, type))
      : await makeThumbnail(file, type);
  const plan = layout({ size: file.size, thumbBytes: thumbnail?.length || 0 });
  task.status = 'uploading';
  snapSoon();
  const { backend } = task;
  // Stored under the file's own id. Offline mid-way, it waits for the connection, paused (so it
  // doesn't keep the vault unlocked), and goes on from where it stopped once it's back.
  // Dropbox waits there for a fresh sign-in too ('signin').
  const onWait = (waits) => {
    if (task.status === 'cancelled') return;
    Object.assign(task, waits ? { status: 'paused', pausedFor: waits === 'signin' ? 'signin' : 'offline', live: true } : { status: 'uploading', pausedFor: '', live: false });
    snapSoon();
  };
  const send = await backend.openUpload({ name: id, size: plan.total, signal: task.abort.signal, onWait, onSent, coming: moreComing });
  const writer = createPieceWriter({
    total: plan.total,
    send,
    onProgress: (p) => {
      task.progress = p;
      snapSoon();
    },
  });
  let meta;
  try {
    meta = await encryptFile({ file, fileId: id, thumbnail, write: (bytes) => writer.write(bytes), signal: task.abort.signal });
  } catch (err) {
    await send.abort?.(); // the upload session (or a half-written file here) goes
    throw err;
  }
  return makeFileEntry({ id, name: file.name, type, size: file.size, folder, blob: id, key: meta.key, chunk: meta.chunk, thumbBytes: meta.thumbBytes });
}

// Saved to the vault together: while one save is under way, the files that finish meanwhile
// wait for the next one, so thousands of files make a few dozen vault saves instead of
// thousands (each save writes the whole vault, which grows with every file).
let batch = [];
let batchTimer = 0;
let saving = null; // the save under way

function saveEntry(entry, backend) {
  return new Promise((resolve, reject) => {
    batch.push({ entry, backend, resolve, reject, at: Date.now() });
    saveSoon();
  });
}

/** Saves what's waiting: now if nothing else is uploading, else within a second, to take in more. */
function saveSoon() {
  if (saving || !batch.length) return; // the next save goes once this one is done
  // (Behind another tab, a browser holds timers back, up to a minute: a file that comes later than that does it.)
  if (!(running + placing) || batch.length >= 1000 || Date.now() - batch[0].at >= 1000) flush();
  else batchTimer ||= setTimeout(flush, 1000);
}

/** Saves everything waiting to go into the vault now; resolves when the save under way is done. */
function flush() {
  clearTimeout(batchTimer);
  batchTimer = 0;
  if (saving || !batch.length) return saving || Promise.resolve();
  saving = (async () => {
    await batch[0].backend.changesMade?.(); // the uploads Dropbox puts in their place before this save go with it
    const items = batch;
    batch = [];
    await saveBatch(items).catch((err) => {
      // Something unexpected: none of them is left waiting for ever.
      console.warn('Saving uploads:', err);
      for (const { reject } of items) reject(err);
    });
  })().finally(() => {
    saving = null;
    saveSoon();
  });
  return saving;
}

async function saveBatch(items) {
  // Copies stored for a vault that's closed since (another one opened) never go into this one.
  const elsewhere = items.filter((it) => it.backend !== state.backend);
  for (const { entry, backend, reject } of elsewhere) {
    backend.trash(entry.blob).catch(() => {});
    reject(new Error('Another vault was opened before this file was saved.'));
  }
  items = items.filter((it) => it.backend === state.backend);
  if (!items.length) return;
  const { filesIn } = index();
  const names = new Map(); // folder -> { taken, counters }: the names there, as each file takes one
  const making = new Map(); // folders that aren't in the vault yet
  const changes = items.map(({ entry }) => {
    const folder = foldersFor(entry.folder, making);
    let here = names.get(folder);
    if (!here) names.set(folder, (here = { taken: new Set(filesIn(folder).map((f) => f.name.toLowerCase())), counters: new Map() }));
    const name = uniqueNameWhere(entry.name, (lower) => here.taken.has(lower), { counters: here.counters });
    here.taken.add(name.toLowerCase());
    return { op: 'file-put', file: { ...entry, name, folder } };
  });
  const noteFolders = () => {
    for (const [id, plan] of making) if (folderById(id)) plan.saved = true;
  };
  try {
    // A passing failure is tried again for about a minute (commit).
    await commit({ op: 'batch', changes: [...[...making.values()].map(({ folder }) => ({ op: 'folder-put', folder })), ...changes] });
    noteFolders();
  } catch (err) {
    noteFolders();
    // When the answer to an earlier try was lost, that one may have gone through: those are saved.
    const inVault = copiesInUse(vault());
    const saved = items.filter(({ entry }) => inVault.has(entry.blob));
    for (const it of saved) it.resolve(fileById(it.entry.id)?.name || it.entry.name);
    for (const { entry, backend, reject } of items.filter((it) => !saved.includes(it))) {
      // Waiting for the connection or a fresh sign-in: the copy stays, to go into the vault then.
      if (!waitsFor(err)) discardCopy(backend, entry.blob, err);
      reject(err);
    }
    return;
  }
  // A folder deleted meanwhile in another window or device: those files are in All files now.
  const moved = changes.filter((c) => c.file.folder && fileById(c.file.id)?.folder !== c.file.folder);
  if (moved.length) toast(`${moved.length === 1 ? `“${moved[0].file.name}” was` : `${moved.length} files were`} saved in ${ROOT_NAME}: the folder ${moved.length === 1 ? 'it was going to' : 'they were going to'} was deleted meanwhile.`);
  items.forEach(({ resolve }, i) => resolve(changes[i].file.name));
}

/**
 * A copy that won't go into the vault goes again. When the storage is full and Google refused
 * the save, it's deleted for good rather than moved to the bin, where it would take up space for
 * 30 days: nothing can depend on it, as the vault never had it. (Dropbox doesn't count its bin.)
 */
function discardCopy(backend, name, err) {
  const gone = err?.code === 'quota' && backend.discard ? backend.discard(name) : backend.trash(name);
  gone.catch(() => {});
}

function requeue(task) {
  dropCopy(task);
  Object.assign(task, { status: 'queued', progress: 0, error: '', savedAs: '', abort: new AbortController(), backend: state.backend, restarted: false, live: false });
  task.finished = new Promise((resolve) => {
    task.settle = resolve;
  });
  queueUp(task);
}

export function retryTask(id) {
  const task = tasks.find((t) => t.id === id);
  if (!task) return;
  requeue(task);
  startAgain();
  snapshot();
  pump();
}

/** The tray's Retry all: every upload that failed goes again. */
export function retryFailed() {
  for (const task of tasks) if (task.status === 'error') requeue(task);
  startAgain();
  snapshot();
  pump();
}

export function cancelTask(id) {
  const task = tasks.find((t) => t.id === id);
  if (!task) return;
  task.abort.abort();
  if (task.status === 'queued' || (task.status === 'paused' && !task.live)) {
    task.status = 'cancelled';
    dropCopy(task);
    task.settle?.('cancelled');
  }
  snapshot();
}

/** Paused uploads start again (ones waiting inside their upload go on by themselves). */
function resume(which) {
  for (const t of tasks) {
    if (t.status === 'paused' && !t.live && which(t)) {
      // Another vault opened meanwhile: pump() stops it, unless its copy is stored there already.
      t.status = 'queued';
      if (!t.entry) t.backend = state.backend;
      queueUp(t);
    }
  }
  snapshot();
  pump();
}

/** Reconnect & resume: uploads paused when the sign-in ran out (or the connection) start again. */
export async function resumePaused() {
  await ensureDrive();
  resume(() => true);
}

// Back online: uploads that were waiting for the connection carry on by themselves.
window.addEventListener('secure-box:online', () => resume((t) => t.pausedFor === 'offline'));

export function clearFinished() {
  if (reading || tasks.some((t) => ACTIVE.has(t.status))) return;
  const keep = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  tasks.length = 0;
  for (const task of keep) tasks.push(task);
  snapshot();
}

/** The tray's ✕: with uploads unfinished it asks first, since closing stops them (#14). */
export async function closeTray() {
  const unfinished = tasks.filter((t) => ACTIVE.has(t.status));
  if (unfinished.length) {
    const n = unfinished.length;
    const ok = await confirmDialog({
      title: `Stop ${n === 1 ? 'the upload' : `${n} uploads`}?`,
      message: `${n === 1 ? 'A file hasn’t' : `${n} files haven’t`} finished ${tasks[0]?.local ? 'saving' : 'uploading'}. ${n === 1 ? 'It won’t' : 'They won’t'} be saved if you stop now.`,
      confirmLabel: n === 1 ? 'Stop upload' : 'Stop uploads',
      cancelLabel: 'Keep uploading',
      danger: true,
    });
    if (!ok) return;
    await stopAll();
  }
  tasks.length = 0;
  waiting = [];
  head = 0;
  snapshot();
}

export const toggleTray = () => set({ tray: get().tray === 'open' ? 'collapsed' : 'open' });

/** Stops every upload, and resolves once all of them have stopped. */
export async function stopAll() {
  drops++;
  const live = tasks.filter((t) => ACTIVE.has(t.status));
  for (const task of live) cancelTask(task.id);
  await Promise.all(live.map((t) => t.finished));
}

/** Files are on their way into the queue: a dropped folder is being read, or the cloud is asked whether they fit. */
const adding = () => reading > 0 || workCount('add') > 0;
const unfinished = () => adding() || tasks.some((t) => ACTIVE.has(t.status));

// Leaving the page while anything a lock would stop is under way (cloud.js workHere: uploads,
// downloads, a move, Encrypt & decrypt, an item being saved...), or with something unsaved (a
// text file's changes, an item that wasn't saved), asks first: a download needs a Secure Box
// window for its keys (and, from a vault on this device, for its bytes), so closing the last one
// stops it. A lock never asks: it must always go through, and the lock button has asked already
// when it should. An Emergency Kit that's on screen to be saved is shown only this once: asked too.
window.addEventListener('beforeunload', (event) => {
  if (state.gate.panel === 'kit' || dialogs.get().some((d) => d.kind === 'kit')) event.preventDefault();
  if (!state.unlocked) return;
  const work = workHere();
  if (unfinished() || downloadsUnderWay() > 0 || work.downloads || work.tasks.length || work.tasksPaused.length || work.unsaved.length || work.unsavedNew.length) event.preventDefault();
});

// ===========================================================================
// What the rest of the session relies on
// ===========================================================================
export const files = {
  store,
  busy: () => tasks.some((t) => RUNNING.has(t.status)),
  adding,
  unfinished,
  unfinishedCount: () => tasks.filter((t) => ACTIVE.has(t.status)).length,
  /** Uploads under way, the ones waiting their turn included. */
  runningCount: () => tasks.filter((t) => RUNNING.has(t.status)).length,
  /** Uploads paused: until Reconnect & resume, or until the connection is back (those then carry on by themselves). */
  pausedCount: () => tasks.filter((t) => t.status === 'paused').length,
  stopAll,
  /** Uploads whose encrypted copy is stored, saved to the vault now (before locking, say). */
  async saveWaiting() {
    for (let i = 0; i < 3 && (saving || batch.length); i++) await (saving || flush());
  },
  checkCopies,
  /** After a sync: files marked missing are looked for again, as their copies may have been put back since. */
  checkMissing() {
    if (get().missing.size) checkCopies();
  },
  /** Another vault opened: start at the top, nothing chosen. */
  reset() {
    set({ folder: null, query: '', selected: new Set(), anchor: null, pending: new Map(), missing: new Set() });
    resetWaiting();
    releaseUrls();
    forgetThumbs();
  },
  /** Another vault opened: its finished uploads aren't this vault's to retry. */
  clearTransfers() {
    if (unfinished()) return;
    tasks.length = 0;
    snapshot();
  },
  /** The vault changed (a sync, a restore): forget what's gone, retry pending deletes. */
  vaultChanged() {
    const v = get();
    const selected = new Set([...v.selected].filter((id) => fileById(id) || folderById(id)));
    const folder = v.folder && !folderById(v.folder) ? null : v.folder;
    if (selected.size !== v.selected.size || folder !== v.folder) set({ selected, folder });
    retryTrash().catch((err) => console.warn('Trash retry:', err));
    waitingVaultChanged(); // and deletes waiting for room are kept to what's still there, and checked
  },
  enqueue,
  folder: () => get().folder,
  goTo: (folder, options) => openFolder(folder, options),
  setQuery: setFilesQuery,
  onNavigate(fn) {
    onNavigate = fn;
  },
  key: null, // the Files tab's keyboard handler, while it's shown
  searchKey: null,
};
