// Deletes waiting for room in a full storage (core/waiting.js, session/waiting.js): the note kept
// on this device (sealed with the vault's own key, for one place only), what each check decides
// (copies back from the bin keep their files, folders go only with nothing left in them), when a
// save is tried, the words for each case, and the clouds' storage numbers they rest on.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKeyring } from '../src/core/keyring.js';
import { Drive } from '../src/core/google.js';
import { OneDrive } from '../src/core/microsoft.js';
import { VaultCipher, emptyVault, makeFileEntry, makeFolder, vaultIndex } from '../src/core/vault.js';
import './like-chrome.mjs';
import {
  BIN_PAGES,
  MOVED,
  TO_MOVE,
  WAS_MISSING,
  addToNote,
  askWords,
  backWords,
  cleanNote,
  dropFromNote,
  finishedWords,
  foldersToPutBack,
  isEmpty,
  markInNote,
  noteData,
  noticeWords,
  pillWords,
  planCheck,
  pruneNote,
  removableFolders,
  roomToSave,
  settleFolders,
  topLevel,
  waitingItemWords,
} from '../src/core/waiting.js';

const GB = 1024 ** 3;
const NB = '\u00a0'; // sizes never break across lines
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

/** A file entry, as the vault keeps it. */
const fileIn = (name, folder = null) => makeFileEntry({ name, type: 'text/plain', size: 1000, folder, blob: crypto.randomUUID(), key: 'A'.repeat(43), chunk: 65536 });

/** Photos (with Trip, and Empty, inside), a.jpg in Photos, b.jpg in Trip, c.txt at the top. */
function sampleVault() {
  const photos = makeFolder({ name: 'Photos' });
  const trip = makeFolder({ name: 'Trip', parent: photos.id });
  const empty = makeFolder({ name: 'Empty', parent: photos.id });
  const a = fileIn('a.jpg', photos.id);
  const b = fileIn('b.jpg', trip.id);
  const c = fileIn('c.txt');
  return { photos, trip, empty, a, b, c, vault: { ...emptyVault(), folders: [photos, trip, empty], files: [a, b, c] } };
}

test('the note on this device: sealed with the vault’s key, for one place, never readable or movable', async () => {
  const cipher = await VaultCipher.create((await createKeyring('waiting note password')).master);
  const place = `google:you:${cipher.kid}`;
  const data = noteData(addToNote(null, { files: [['file-1', TO_MOVE], ['file-2', WAS_MISSING]], folders: ['folder-1'] }, 1234));
  const sealed = await cipher.sealNote(data, place);
  assert.ok(!sealed.includes('file-1') && !sealed.includes('folder-1'), 'nothing in it can be read');
  assert.deepEqual(await cipher.openNote(sealed, place), data);
  assert.notEqual(await cipher.sealNote(data, place), sealed, 'a new key each time');
  // Another place (a copy of the vault elsewhere has the same key), another key, or a change: refused.
  await assert.rejects(cipher.openNote(sealed, `microsoft:you:${cipher.kid}`), { code: 'decrypt-failed' });
  const other = await VaultCipher.create((await createKeyring('another password')).master);
  await assert.rejects(other.openNote(sealed, place), { code: 'wrong-key' });
  const env = JSON.parse(sealed);
  const changed = JSON.stringify({ ...env, ct: `${env.ct[0] === 'A' ? 'B' : 'A'}${env.ct.slice(1)}` });
  await assert.rejects(cipher.openNote(changed, place), { code: 'decrypt-failed' });
  // A note is never taken for a vault, nor a vault for a note.
  await assert.rejects(cipher.open(env), { code: 'bad-vault' });
  await assert.rejects(cipher.openNote(await cipher.seal(emptyVault()), place), { code: 'bad-note' });
  await assert.rejects(cipher.openNote('{"format": "secure-box-device-note"', place), { code: 'bad-note' });
});

test('a stored note is checked: anything else is no note, and odd entries are left out', () => {
  for (const raw of [null, {}, { v: 2, files: [], folders: [] }, { v: 1, files: {}, folders: [] }]) assert.equal(cleanNote(raw), null);
  const note = cleanNote({ v: 1, at: 5, files: [['ok', MOVED], ['bad-state', 7], [42, TO_MOVE], 'loose', ['x'.repeat(65), MOVED]], folders: ['d', 3, ''] });
  assert.deepEqual([...note.files], [['ok', MOVED]]);
  assert.deepEqual([...note.folders], ['d']);
  assert.equal(note.at, 5);
  // Adding keeps a waiting file's state; dropping and marking change only what's named.
  let next = addToNote(note, { files: [['ok', TO_MOVE], ['new', TO_MOVE]], folders: ['e'] }, 9);
  assert.deepEqual([...next.files], [['ok', MOVED], ['new', TO_MOVE]]);
  next = markInNote(next, ['new', 'unknown'], MOVED);
  assert.deepEqual([...next.files], [['ok', MOVED], ['new', MOVED]]);
  next = dropFromNote(next, { files: ['ok'], folders: ['d', 'e'] });
  assert.deepEqual([...next.files], [['new', MOVED]]);
  assert.equal(next.folders.size, 0);
  assert.ok(isEmpty(dropFromNote(next, { files: ['new'] })));
  assert.ok(isEmpty(null));
});

test('a check: copies back from the bin keep their files, ones still to go are moved, the rest leave', () => {
  const { photos, trip, empty, a, b, c, vault } = sampleVault();
  const index = vaultIndex(vault);
  const note = addToNote(null, { files: [[a.id, MOVED], [b.id, MOVED], [c.id, TO_MOVE]], folders: [photos.id, trip.id, empty.id] });
  // Nothing there: everything goes, folders and all.
  assert.deepEqual(planCheck(note, index, new Set()), { move: [], restored: [], gone: [a.id, b.id, c.id] });
  assert.deepEqual(removableFolders(note, index, new Set([a.id, b.id, c.id])).sort(), [photos.id, trip.id, empty.id].sort());
  // b.jpg brought back from the bin, c.txt's copy still to go to it.
  const found = planCheck(note, index, new Set([b.blob, c.blob]));
  assert.deepEqual(found, { move: [c.id], restored: [b.id], gone: [a.id] });
  // b.jpg stays, so the folders it's in stay too; Empty still goes, with a.jpg.
  const after = settleFolders(dropFromNote(note, { files: [b.id], folders: [trip.id, photos.id] }), index);
  assert.deepEqual([...after.folders], [empty.id]);
  assert.deepEqual(removableFolders(after, index, new Set([a.id])), [empty.id]);
  // Something added to Trip meanwhile (not waiting) keeps Trip and Photos.
  const d = fileIn('d.jpg', trip.id);
  const grown = vaultIndex({ ...vault, files: [...vault.files, d] });
  assert.deepEqual(removableFolders(note, grown, new Set([a.id, b.id])), [empty.id]);
  // A missing copy found again counts as brought back.
  const missing = addToNote(null, { files: [[c.id, WAS_MISSING]] });
  assert.deepEqual(planCheck(missing, index, new Set([c.blob])).restored, [c.id]);
  // With no file waiting, no folder waits: deleting folders alone frees nothing.
  assert.equal(settleFolders(addToNote(null, { folders: [empty.id] }), index).folders.size, 0);
});

test('what the vault no longer has comes off the note; a file put back gets its folders back, top down', () => {
  const { photos, trip, a, b, vault } = sampleVault();
  const note = addToNote(null, { files: [[a.id, MOVED], [b.id, MOVED], ['gone-file', MOVED]], folders: [photos.id, 'gone-folder'] });
  const pruned = pruneNote(note, vaultIndex(vault));
  assert.deepEqual([...pruned.files.keys()], [a.id, b.id]);
  assert.deepEqual([...pruned.folders], [photos.id]);
  assert.equal(pruneNote(pruned, vaultIndex(vault)), pruned, 'unchanged when nothing went');
  const before = vaultIndex(vault);
  const now = vaultIndex({ ...vault, folders: vault.folders.filter((f) => f.id !== photos.id && f.id !== trip.id), files: [] });
  assert.deepEqual(foldersToPutBack(b, before, now).map((f) => f.name), ['Photos', 'Trip']);
  assert.deepEqual(foldersToPutBack(b, before, before), []);
  // What the words name: what's waiting that isn't inside a folder that's waiting too.
  const top = topLevel(addToNote(null, { files: [[a.id, MOVED], [b.id, MOVED]], folders: [photos.id, trip.id] }), before);
  assert.deepEqual([top.folders.map((f) => f.name), top.files.map((f) => f.name)], [['Photos'], []]);
});

test('a save is tried only once there’s room, and not again at the same free space after a refusal', () => {
  const now = 1_000_000;
  assert.equal(roomToSave(null, null, now), false, 'no answer about the storage');
  assert.equal(roomToSave({ free: 0 }, null, now), false, 'full');
  assert.equal(roomToSave({ free: 5000 }, null, now), true);
  assert.equal(roomToSave({ free: 5000 }, { free: 5000, at: now }, now), false, 'refused at this free space');
  assert.equal(roomToSave({ free: 5001 }, { free: 5000, at: now }, now), true, 'more room since');
  assert.equal(roomToSave({ free: null }, null, now), true, 'can’t be told: tried');
  assert.equal(roomToSave({ free: null }, { free: null, at: now - 60_000 }, now), false, 'not again within 5 minutes');
  assert.equal(roomToSave({ free: null }, { free: null, at: now - 5 * 60_000 }, now), true);
});

test('the question before moving anything to the bin, for Google Drive and OneDrive', () => {
  assert.deepEqual(askWords('google', { names: ['Evening clip.webm'], oneFile: true, moving: 1 }, { freed: 1.2 * GB }), {
    title: 'Your Google storage is full',
    message: 'So Secure Box can’t save your vault without “Evening clip.webm”. Deleting it the usual way frees nothing on its own: files in the Drive bin still count.',
    steps: ['Secure Box moves it to your Drive bin now.', `You empty the bin, which frees 1.2${NB}GB.`, 'Secure Box then finishes deleting it by itself. Google can take a while to count the freed space.'],
    confirmLabel: 'Move to bin',
  });
  const folder = askWords('microsoft', { names: ['Photos'], oneFile: false, moving: 12 }, { freed: 3 * GB });
  assert.equal(folder.title, 'Your OneDrive is full');
  assert.equal(folder.message, 'So Secure Box can’t save your vault without “Photos”. Deleting it the usual way frees nothing on its own: files in the OneDrive recycle bin still count.');
  assert.deepEqual(folder.steps, ['Secure Box moves the 12 files to your OneDrive recycle bin now.', `You empty the recycle bin, which frees 3${NB}GB.`, 'Secure Box then finishes deleting it by itself. Microsoft can take a while to count the freed space.']);
  assert.equal(folder.confirmLabel, 'Move to recycle bin');
  // Without the bin's size: at least these files, and never "isn't enough" (it can't be told).
  assert.equal(askWords('google', { names: ['x'], oneFile: true, moving: 1 }, { freed: 2048, over: 1 * GB, binKnown: false }).steps[1], `You empty the bin, which frees at least 2${NB}KB.`);
  const several = askWords('google', { names: ['a', 'b', 'c'], oneFile: false, moving: 1 }, { freed: 2048 });
  assert.match(several.message, /without these 3 items\. Deleting them the usual way/);
  assert.equal(several.steps[0], 'Secure Box moves the file to your Drive bin now.');
  // Over the limit by more than the bin will hold: it says how much more to free.
  const short = askWords('google', { names: ['Evening clip.webm'], oneFile: true, moving: 1 }, { freed: 1.2 * GB, over: 3.4 * GB });
  assert.equal(short.steps[1], `You empty the bin, which frees 1.2${NB}GB. That isn’t enough on its own: your Google storage is 3.4${NB}GB over its limit, so free up 2.2${NB}GB more too.`);
  // Every copy missing already ("Encrypted copy missing"): nothing to move, only room to make.
  assert.deepEqual(askWords('google', { names: ['Old scan.pdf'], oneFile: true, moving: 0 }), {
    title: 'Your Google storage is full',
    message: 'So Secure Box can’t take “Old scan.pdf” off your vault yet.',
    steps: ['You free up space. Its encrypted copy may be in your Drive bin, which still counts until it’s emptied.', 'Secure Box then finishes taking it off your vault by itself. Google can take a while to count the freed space.'],
    confirmLabel: 'Remove when there’s room',
  });
  assert.match(askWords('microsoft', { names: ['a', 'b'], oneFile: false, moving: 0 }).steps[0], /^You free up space\. Their encrypted copies may be in your OneDrive recycle bin/);
});

test('the note at the top of Files while something waits, with the way to the bin', () => {
  const one = { names: ['Evening clip.webm'], oneFile: true, files: 1 };
  assert.deepEqual(noticeWords('google', one, { bytes: 1.2 * GB, storage: { over: 0, bin: 1.2 * GB } }), {
    title: 'Waiting to finish deleting “Evening clip.webm”.',
    text: `Secure Box moved it to your Drive bin, which still counts toward your full storage. Empty the bin to free 1.2${NB}GB, and Secure Box finishes by itself once Google counts the freed space. To keep the file instead, restore it from the bin.`,
    button: 'Open the bin',
    href: BIN_PAGES.google,
  });
  // Without the bin's size: at least these files; with other things in the bin: all it holds.
  assert.match(noticeWords('google', one, { bytes: 1.2 * GB }).text, new RegExp(`Empty the bin to free at least 1.2${NB}GB, and`));
  assert.match(noticeWords('google', one, { bytes: 1.2 * GB, storage: { over: 0, bin: 3 * GB } }).text, new RegExp(`Empty the bin to free 3${NB}GB, and`));
  assert.deepEqual(noticeWords('microsoft', one, { bytes: 1.2 * GB, storage: { over: 0, bin: 1.2 * GB } }), {
    title: 'Waiting to finish deleting “Evening clip.webm”.',
    text: `Secure Box moved it to your OneDrive recycle bin, which still counts toward your full storage. Empty the recycle bin from OneDrive’s storage page to free 1.2${NB}GB, and Secure Box finishes by itself once Microsoft counts the freed space. To keep the file instead, restore it from the recycle bin.`,
    button: 'Manage storage',
    href: BIN_PAGES.microsoft,
  });
  const folder = noticeWords('google', { names: ['Photos'], oneFile: false, files: 12 }, { bytes: 3 * GB });
  assert.match(folder.text, /^Secure Box moved its 12 files to your Drive bin/);
  assert.match(folder.text, /To keep the files instead, restore them from the bin\.$/);
  assert.equal(noticeWords('google', { names: ['a', 'b'], oneFile: false, files: 2 }).title, 'Waiting to finish deleting 2 items.');
  // More over the limit than the bin holds: emptying it isn't enough, and the button goes to the storage page.
  const short = noticeWords('google', one, { bytes: 1.2 * GB, storage: { over: 3.4 * GB, bin: 1.2 * GB } });
  assert.match(short.text, new RegExp(`Empty the bin and free up 2.2${NB}GB more as well: your Google storage is 3.4${NB}GB over its limit\\. Secure Box finishes by itself`));
  assert.deepEqual([short.button, short.href], ['Manage storage', 'https://drive.google.com/drive/quota']);
  assert.equal(noticeWords('google', one, { bytes: 1, storage: { over: 100, bin: 1000 } }).button, 'Open the bin');
  // Only files whose copy was missing: about making room.
  assert.deepEqual(noticeWords('google', { names: ['Old scan.pdf'], oneFile: true, files: 0 }), {
    title: 'Waiting to finish removing “Old scan.pdf” from your vault.',
    text: 'Your Google storage is full, so Secure Box can’t save your vault yet. Free up space, and Secure Box finishes by itself once Google counts it. Its encrypted copy may be in your Drive bin, which still counts until it’s emptied.',
    button: 'Manage storage',
    href: 'https://drive.google.com/drive/quota',
  });
});

test('Dropbox: deleted files don’t count there, so a delete only waits while the storage is still over', () => {
  const page = 'https://www.dropbox.com/account/plan';
  const one = { names: ['Evening clip.webm'], oneFile: true, files: 1 };
  const waiting = 'Waiting to finish deleting “Evening clip.webm”.';
  const moved = 'Secure Box moved it to “Deleted files” in your Dropbox';
  const keep = 'To keep the file instead, restore it from “Deleted files”.';
  assert.deepEqual(noticeWords('dropbox', one, { bytes: 1.2 * GB, storage: { free: 0, over: 3.4 * GB, bin: 0 } }), {
    title: waiting,
    text: `${moved}, which frees its space. But your Dropbox is still 3.4${NB}GB over its limit, so your vault can’t be saved yet. Free up at least that much, and Secure Box finishes by itself. ${keep}`,
    button: 'Manage storage',
    href: page,
  });
  assert.deepEqual(noticeWords('dropbox', one, { bytes: 1, storage: { free: 0, over: 0, bin: 0 }, refused: true }), {
    title: waiting,
    text: `${moved}, which frees its space. But your Dropbox is still full, so your vault can’t be saved yet. Free up space, and Secure Box finishes by itself. ${keep}`,
    button: 'Manage storage',
    href: page,
  });
  // There's room, and the save failed another way: it says so, with nothing to press.
  assert.deepEqual(noticeWords('dropbox', one, { bytes: 1, storage: { free: 5 * GB, over: 0, bin: 0 } }), {
    title: waiting,
    text: `${moved}. Your vault couldn’t be saved without it yet, so Secure Box tries again by itself. ${keep}`,
    button: '',
    href: '',
  });
  const folder = noticeWords('dropbox', { names: ['Photos'], oneFile: false, files: 12 }, { refused: true });
  assert.match(folder.text, /^Secure Box moved its 12 files to “Deleted files” in your Dropbox, which frees their space\./);
  assert.match(folder.text, /To keep the files instead, restore them from “Deleted files”\.$/);
  // Only files whose copy was missing: about making room, and what makes it.
  assert.deepEqual(noticeWords('dropbox', { names: ['Old scan.pdf'], oneFile: true, files: 0 }), {
    title: 'Waiting to finish removing “Old scan.pdf” from your vault.',
    text: 'Your Dropbox is full, so Secure Box can’t save your vault yet. Free up space, and Secure Box finishes by itself. Deleted files don’t count, so deleting some here makes room.',
    button: 'Manage storage',
    href: page,
  });
  assert.deepEqual(askWords('dropbox', { names: ['Old scan.pdf'], oneFile: true, moving: 0 }), {
    title: 'Your Dropbox is full',
    message: 'So Secure Box can’t take “Old scan.pdf” off your vault yet.',
    steps: ['You free up space. Deleted files don’t count, so deleting some here makes room.', 'Secure Box then finishes taking it off your vault by itself.'],
    confirmLabel: 'Remove when there’s room',
  });
  assert.equal(pillWords('dropbox', 'bin'), 'In “Deleted files”');
  assert.deepEqual(waitingItemWords('dropbox', 'bin', 'a.txt'), {
    title: '“a.txt” is in “Deleted files” in your Dropbox',
    detail: 'It’s deleted from your vault once there’s room to save it. To keep it instead, restore it from there.',
  });
  assert.equal(waitingItemWords('dropbox', 'missing', 'a.txt').detail, 'Secure Box takes it off your vault once there’s room in your Dropbox.');
  assert.equal(backWords('dropbox', ['a.txt']), '“a.txt” is back from “Deleted files”, so it stays in your vault');
});

test('a waiting card’s label, what a click on it says, and what’s said when a check finds something', () => {
  assert.equal(pillWords('google', 'bin'), 'In the bin');
  assert.equal(pillWords('microsoft', 'bin'), 'In the recycle bin');
  assert.equal(pillWords('google', 'missing'), 'Waiting to remove');
  assert.equal(pillWords('google', 'folder'), 'Waiting to delete');
  assert.equal(pillWords('google', 'move'), 'Waiting to delete');
  assert.deepEqual(waitingItemWords('google', 'bin', 'Evening clip.webm'), { title: '“Evening clip.webm” is in your Drive bin', detail: 'It’s deleted once you empty the bin. To keep it instead, restore it from there.' });
  assert.deepEqual(waitingItemWords('microsoft', 'missing', 'Old scan.pdf'), { title: '“Old scan.pdf” is waiting to be removed', detail: 'Secure Box takes it off your vault once there’s room in your OneDrive.' });
  assert.equal(waitingItemWords('google', 'folder', 'Photos').title, '“Photos” is waiting to be deleted');
  assert.equal(backWords('google', ['Evening clip.webm']), '“Evening clip.webm” is back from the bin, so it stays in your vault');
  assert.equal(backWords('microsoft', ['a', 'b']), '2 files are back from the recycle bin, so they stay in your vault');
  assert.equal(finishedWords({ names: ['Evening clip.webm'] }), 'Finished deleting “Evening clip.webm”');
  assert.equal(finishedWords({ names: ['a', 'b', 'c'] }), 'Finished deleting 3 items');
  assert.equal(finishedWords({ names: ['Old scan.pdf'] }, { removing: true }), 'Finished removing “Old scan.pdf” from your vault');
});

test('the clouds say how far over the limit the storage is, and what the bin holds', async () => {
  const real = globalThis.fetch;
  try {
    // Google: usage includes the bin.
    globalThis.fetch = async () => json({ storageQuota: { limit: String(15 * GB), usage: String(16 * GB), usageInDrive: String(9 * GB), usageInDriveTrash: String(2 * GB) } });
    assert.deepEqual(await new Drive(() => 'token').storage(), { free: 0, total: 15 * GB, over: 1 * GB, bin: 2 * GB });
    globalThis.fetch = async () => json({ storageQuota: { limit: String(15 * GB), usage: String(5 * GB) } });
    assert.deepEqual(await new Drive(() => 'token').storage(), { free: 10 * GB, total: 15 * GB, over: 0, bin: null });
    globalThis.fetch = async () => json({ storageQuota: { usage: '100', usageInDriveTrash: '7' } }); // no limit
    assert.deepEqual(await new Drive(() => 'token').storage(), { free: null, total: null, over: 0, bin: 7 });
    // OneDrive: its recycle bin is "deleted"; over its limit, "remaining" may go below zero.
    globalThis.fetch = async () => json({ quota: { total: 5 * GB, used: 6 * GB, remaining: -1 * GB, deleted: 0.5 * GB, state: 'exceeded' } });
    assert.deepEqual(await new OneDrive(() => 'token').storage(), { free: 0, total: 5 * GB, state: 'exceeded', over: 1 * GB, bin: 0.5 * GB });
    globalThis.fetch = async () => json({ quota: { total: 5 * GB, used: 6 * GB, remaining: 0, deleted: 2 * GB, state: 'exceeded' } });
    assert.equal((await new OneDrive(() => 'token').storage()).over, 1 * GB, 'from what’s used, when "remaining" stops at zero');
    globalThis.fetch = async () => json({ quota: { total: 5 * GB, used: 1 * GB, remaining: 4 * GB, state: 'normal' } });
    assert.deepEqual(await new OneDrive(() => 'token').storage(), { free: 4 * GB, total: 5 * GB, state: 'normal', over: 0, bin: null });
  } finally {
    globalThis.fetch = real;
  }
});
