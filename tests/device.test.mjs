// The vault on this device (session/device.js): restoring it from a backup, or from ZIP files of its
// folder. Into the open vault: what's missing comes back, encrypted copies deleted by hand too, and
// the list knows at once. At the start page: a whole vault, or nothing; also when its folder is gone.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { StandInDropbox } from './stand-in-dropbox.mjs';
import { MemDir } from './stand-in-folder.mjs';
import './like-chrome.mjs';

// Vite gives a worker's address for "?worker&url"; here nothing runs in one.
registerHooks({ resolve: (name, context, next) => (name.endsWith('?worker&url') ? { url: 'data:text/javascript,export default ""', shortCircuit: true } : next(name, context)) });

// The session's modules look at the page as they load.
globalThis.location = new URL('https://box.test/');
globalThis.history = { state: null, replaceState() {}, pushState() {} };
const stored = new Map();
globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) };
globalThis.sessionStorage = globalThis.localStorage;
let picked = []; // the files the browser's own window gives
const input = () => ({ files: [], addEventListener(type, run) { this[type] = run; }, remove() {}, click() { this.files = picked; this.change(); } });
globalThis.document = { addEventListener() {}, removeEventListener() {}, hasFocus: () => true, visibilityState: 'visible', querySelector: () => null, querySelectorAll: () => [], createElement: input, body: { append() {} } };
let folder = null; // the folder chosen in the browser's own window
globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: false, addEventListener() {} }), isSecureContext: true, showDirectoryPicker: async () => folder });
const remembered = new Map(); // which folder holds which vault, as the browser keeps it (just enough of IndexedDB)
globalThis.indexedDB = {
  open() {
    const request = {};
    const store = { get: (kid) => ({ result: remembered.get(kid) }), put: (handle, kid) => void remembered.set(kid, handle), delete: (kid) => void remembered.delete(kid), getAllKeys: () => ({ result: [...remembered.keys()] }) };
    const transaction = () => {
      const tx = { objectStore: () => store };
      queueMicrotask(() => tx.oncomplete());
      return tx;
    };
    queueMicrotask(() => {
      request.result = { close() {}, transaction };
      request.onsuccess();
    });
    return request;
  },
};
// What they leave running (a channel to other windows, a clock) would keep this process going.
const { BroadcastChannel, setInterval, setTimeout } = globalThis;
globalThis.BroadcastChannel = undefined;
globalThis.setInterval = (...args) => setInterval(...args).unref();
globalThis.setTimeout = (run, ms, ...args) => {
  const timer = setTimeout(run, ms, ...args);
  return ms > 2000 ? timer.unref() : timer; // a message that goes away by itself
};
const { answerAll, dialogs, toasts } = await import('../src/session/bridge.js');
const { backupDevice, chooseDeviceWhere, createDeviceVault, deleteDeviceAtGate, restoreDamagedDevice, restoreDevice, restoreDeviceFromGate, showDeviceNew, showMissingDevice } = await import('../src/session/device.js');
const { syncNow } = await import('../src/session/cloud.js');
const { files } = await import('../src/session/files.js');
const { recoverVault, recoverWith } = await import('../src/session/gone.js');
const { changePassword, keyringScope, saveItem } = await import('../src/session/passwords.js');
const { adoptFrom, openAccount } = await import('../src/session/vaults.js');
const { createDropboxBackend } = await import('../src/core/backend.js');
const { createKeyring, parseKeyring, serializeKeyring, unlockWithPassword, verifyRevision, withNewPassword } = await import('../src/core/keyring.js');
const { createPieceWriter, encryptFile, layout } = await import('../src/core/fileformat.js');
const { zipFolder } = await import('../src/core/localbox.js');
const { createLocalBackend, readBackup, vaultIn } = await import('../src/core/localstore.js');
const { VaultCipher, applyChange, emptyVault, makeFileEntry, makeItem, parseEnvelope } = await import('../src/core/vault.js');
const { state } = await import('../src/session/store.js');
Object.assign(globalThis, { BroadcastChannel, setInterval });

const DAY = 86_400_000;
async function vaultOf(password) {
  const { doc, master } = await createKeyring(password);
  return { doc, master, cipher: await VaultCipher.create(master), keyring: serializeKeyring(doc) };
}
const both = Promise.all([vaultOf('the vault on this device'), vaultOf('another vault’s password')]);

/** Puts a file's encrypted copy into the vault's folder, as an upload would. Resolves with its entry, a day old. */
async function addFile(backend, name, size = 3000) {
  const id = crypto.randomUUID();
  const file = new File([crypto.getRandomValues(new Uint8Array(size))], name, { type: 'text/plain' });
  const plan = layout({ size, thumbBytes: 0 });
  const send = await backend.openUpload({ name: id, size: plan.total });
  const writer = createPieceWriter({ total: plan.total, send, pieceSize: send.pieceSize });
  const meta = await encryptFile({ file, fileId: id, write: (b) => writer.write(b) });
  const entry = makeFileEntry({ id, name, type: file.type, size, folder: null, blob: id, key: meta.key, chunk: meta.chunk, thumbBytes: meta.thumbBytes });
  return { ...entry, added: Date.now() - DAY, updated: Date.now() - DAY };
}

/** A vault in a folder with three files and an item, open, and a backup of it. */
async function openWithBackup() {
  const [mine] = await both;
  const disk = {}; // what it says to a read or write (stand-in-folder.mjs)
  const documents = new MemDir('Documents', disk);
  const backend = createLocalBackend({ where: 'folder', handle: documents });
  await backend.load();
  const list = [];
  for (const name of ['one.txt', 'two.txt', 'three.txt']) list.push(await addFile(backend, name));
  const item = makeItem({ title: 'A login', username: 'me', password: 'secret' });
  const all = applyChange(emptyVault(), { op: 'batch', changes: [...list.map((file) => ({ op: 'file-put', file })), { op: 'put', item }] });
  await backend.create({ keyringText: mine.keyring, vaultText: await mine.cipher.seal(all), kid: mine.master.kid });
  const { blob, name } = await backend.backup(all.files);
  // Since then: the item and three.txt were deleted, and two.txt's encrypted copy by hand.
  const now = applyChange(all, { op: 'batch', changes: [{ op: 'delete', id: item.id }, { op: 'remove', files: [list[2].id] }] });
  for (const gone of [list[1], list[2]]) await backend.trash(gone.blob);
  const rev = await backend.writeVault(await mine.cipher.seal(now), await backend.vaultRevision());
  Object.assign(state, {
    unlocked: true, provider: 'local', backend, identity: null, auth: null, auths: {}, switching: null, moving: '',
    master: mine.master, keyringDoc: parseKeyring(mine.keyring), cipher: mine.cipher, vault: now, rev, kids: {}, drafts: new Map(), pending: new Map(), loaded: null,
  });
  await verifyRevision(state.keyringDoc, mine.master);
  state.masters = new Map([[mine.master.kid, { master: mine.master, keyringDoc: state.keyringDoc }]]);
  return { backend, disk, folder: documents, backup: new File([blob], name, { type: 'application/zip' }), list, cipher: mine.cipher };
}
const said = () => toasts.get().map((t) => t.message);

beforeEach(() => {
  stored.clear();
  remembered.clear();
  picked = [];
  folder = null;
  toasts.set([]);
  for (const name of ['error', 'warn']) mock.method(console, name, () => {});
});
afterEach(() => mock.restoreAll());

test('a new master password reaches this device’s vault though it isn’t open, where the browser needn’t ask first', async () => {
  const { backend, folder: documents } = await openWithBackup();
  const { kid } = state.master;
  remembered.set(kid, documents);
  // A cloud vault with the same key ring is the open one.
  const cloud = { kind: 'cloud', provider: 'google', tokenExpiresAt: () => Infinity, vaultRevision: async () => state.rev, readKeyring: async () => cloud.keyring, putKeyring: async (text) => void (cloud.keyring = text), keyring: serializeKeyring(state.keyringDoc) };
  Object.assign(state, { provider: 'google', backend: cloud, identity: { email: 'you@example.com', sub: 'me' }, kids: { google: kid }, config: { googleClientId: 'app-id' } });
  localStorage.setItem('secure-box.deviceVault', JSON.stringify({ kid, where: 'folder' }));
  const later = 'It changes for your Google Drive vault. Your vault on this device keeps the previous one until you switch to it: do that before you lock Secure Box.';
  let permission = 'prompt';
  documents.queryPermission = async () => permission;
  assert.equal(await keyringScope(), later);
  permission = 'granted'; // "Allow on every visit"
  assert.equal(await keyringScope(), 'It changes for your Google Drive vault and the one on this device.');
  const next = 'a new one, four words long';
  assert.equal(await changePassword({ current: 'the vault on this device', next, confirm: next }), '');
  assert.deepEqual(said(), ['Master password changed']);
  await assert.doesNotReject(unlockWithPassword(parseKeyring(await backend.readKeyring()), next));
});

test('a backup restored into the open vault: what it lacks comes back, missing copies too, and the list knows', async () => {
  const { backend, backup, list, cipher } = await openWithBackup();
  await files.checkCopies();
  assert.deepEqual([...files.store.get().missing], [list[1].blob], 'two.txt’s copy is missing');
  picked = [backup];
  await restoreDevice();
  await new Promise((r) => setTimeout(r, 20)); // the look at the copies runs by itself
  assert.deepEqual(said(), ['Restored 2 items and 1 missing file.']);
  assert.deepEqual(state.vault.files.map((f) => f.name).sort(), ['one.txt', 'three.txt', 'two.txt']);
  assert.deepEqual(state.vault.items.map((i) => i.title), ['A login']);
  assert.deepEqual([...files.store.get().missing], [], 'nothing is marked as missing any more');
  assert.deepEqual(await backend.absent(state.vault.files.map((f) => f.blob)), []);
  assert.equal((await cipher.open(parseEnvelope((await backend.readVault()).text))).files.length, 3, 'saved');
  assert.deepEqual([state.device.busy, state.device.doing], ['', '']);

  // The same again: nothing to add.
  toasts.set([]);
  await restoreDevice();
  assert.deepEqual(said(), ['Nothing to add: everything in that backup is already here']);
});

test('a backup of another vault, and a file that isn’t one, change nothing', async () => {
  const { backup } = await openWithBackup();
  const [, other] = await both;
  const elsewhere = createLocalBackend({ where: 'folder', handle: new MemDir('Elsewhere') });
  await elsewhere.load();
  await elsewhere.create({ keyringText: other.keyring, vaultText: await other.cipher.seal(emptyVault()), kid: other.master.kid });
  const theirs = await elsewhere.backup([]);
  const before = structuredClone(state.vault);
  for (const [file, words] of [
    [new File([theirs.blob], theirs.name), /^That backup is of another vault, which has its own master key, so it can’t be restored into this one\.$/],
    [new File(['not a zip'], 'photo.zip'), /isn’t a/],
    [new File([backup.slice(0, backup.size - 400)], 'cut off.zip'), /isn’t a|damaged|incomplete/],
  ]) {
    toasts.set([]);
    picked = [file];
    await restoreDevice();
    assert.equal(said().length, 1);
    assert.match(said()[0], words);
    assert.deepEqual(state.vault, before);
    assert.deepEqual([state.device.busy, state.device.doing], ['', '']);
  }
});

/** The vault's folder as a ZIP file of Windows PowerShell's (Compress-Archive): its names have backslashes. */
async function windowsZip(name, inside) {
  const packed = await zipFolder(inside.map(([path, data]) => ({ path: `Secure Box/${path}`, file: new File([data], path) })));
  const bytes = Buffer.from(await packed.arrayBuffer());
  for (const [path] of inside) {
    const [mine, theirs] = [`Secure Box/${path}`, `Secure Box/${path}`.replaceAll('/', '\\')].map((text) => Buffer.from(text));
    for (let at = bytes.indexOf(mine); at >= 0; at = bytes.indexOf(mine)) theirs.copy(bytes, at);
  }
  assert.ok(bytes.includes('Secure Box\\Secure Box') || bytes.includes('Secure Box\\Encrypted files\\'));
  return new File([bytes], name, { type: 'application/zip' });
}

test('the vault’s folder in ZIP files Windows made, in two parts: one part alone says what it lacks', async () => {
  const { backend, list, cipher } = await openWithBackup();
  const [mine] = await both;
  const four = await addFile(backend, 'four.txt');
  const copyOf = async (entry) => [`Encrypted files/${entry.blob}`, await backend.readBytes(entry.blob, 0, layout({ size: entry.size, thumbBytes: entry.thumbBytes }).total - 1)];
  // The folder as it was with one.txt and four.txt; since then one.txt's copy and four.txt were deleted.
  const all = applyChange(state.vault, { op: 'batch', changes: [{ op: 'remove', files: [list[1].id] }, { op: 'file-put', file: four }] });
  const first = await windowsZip('download-001.zip', [['Secure Box Key Ring.json', mine.keyring], ['Secure Box Vault.json', await cipher.seal(all)], await copyOf(list[0])]);
  const second = await windowsZip('download-002.zip', [await copyOf(four)]);
  for (const gone of [list[0], four]) await backend.trash(gone.blob);

  picked = [first];
  await restoreDevice();
  assert.deepEqual(said(), ['Restored 1 missing file. One file’s encrypted copy is still missing: that ZIP file doesn’t have it either. One file wasn’t restored: that ZIP file doesn’t have its encrypted copy. If it came as several ZIP files, choose all of them.']);
  assert.ok(!state.vault.files.some((f) => f.name === 'four.txt'));

  toasts.set([]);
  picked = [second]; // the part without the vault's own two files
  await restoreDevice();
  assert.deepEqual(said(), ['The vault’s key ring (Secure Box Key Ring.json) isn’t in that ZIP file. If your download came as several ZIP files, choose all of them.']);

  toasts.set([]);
  picked = [second, first];
  await restoreDevice();
  assert.deepEqual(said(), ['Restored 1 item. One file’s encrypted copy is still missing: those ZIP files don’t have it either.']);
  assert.deepEqual(state.vault.files.map((f) => f.name).sort(), ['four.txt', 'one.txt', 'two.txt']);
  assert.deepEqual(await backend.absent([list[0].blob, four.blob]), []);
});

const FULL = 'The drive with the folder “Documents” is full. Free up space on this computer, then try again.';
const full = () => new DOMException('made up', 'QuotaExceededError');
/** A folder that isn't asked about again, on a disk of its own (`disk.failWrite`: what it says to a write). */
const chosen = (name, disk = {}) => Object.assign(new MemDir(name, disk), { queryPermission: async () => 'granted', requestPermission: async () => 'granted' });
/** Everything in a folder, as paths. */
const paths = (dir, at = '') => [...dir.children].flatMap(([name, entry]) => (entry.kind === 'file' ? [at + name] : [`${at}${name}/`, ...paths(entry, `${at}${name}/`)])).sort();
/** Runs `action`, answering “Where should the restored vault go?” with the folder that's next. */
async function choosing(action, title = 'Where should the restored vault go?') {
  let over = false;
  const running = action().finally(() => (over = true));
  running.catch(() => {}); // (whoever asked hears of it)
  while (!over) {
    if (dialogs.get().length) {
      assert.equal(dialogs.get().at(-1).props.title, title);
      answerAll(null, true);
    }
    await new Promise(setImmediate);
  }
  return running;
}
/** Nothing is open, and this browser knows of no vault on this device: the start page. */
const locked = () => {
  remembered.clear();
  Object.assign(state, { unlocked: false, backend: null, master: null, cipher: null, keyringDoc: null, vault: null, gate: null });
};
/** `file`, with one byte changed inside the encrypted copy `name`. */
async function spoiled(file, name) {
  const bytes = Buffer.from(await file.arrayBuffer());
  bytes[bytes.indexOf(name) + name.length + 700] ^= 1;
  return new File([bytes], file.name);
}

test('the vault’s folder was deleted: its backup brings it back, from the card that says so', async () => {
  const { backup, list } = await openWithBackup();
  const [mine] = await both;
  const { kid } = mine.master;
  locked();
  // The folder is still remembered, but there's nothing in it any more.
  remembered.set(kid, chosen('Vaults'));
  showMissingDevice('Your vault isn’t in “Vaults” any more: its “Secure Box” folder was moved or deleted.');
  picked = [new File(['not a zip'], 'photo.zip')];
  await choosing(restoreDeviceFromGate);
  assert.equal(state.gate.panel, 'vault-missing', 'the card stays, with what’s wrong on it');
  assert.match(state.gate.message, /isn’t in “Vaults” any more/);
  assert.match(state.gate.error, /^That isn’t a Secure Box backup/);

  picked = [backup];
  folder = chosen('New place');
  await choosing(restoreDeviceFromGate);
  assert.deepEqual(said(), ['Restored. Unlock it with your master password.']);
  assert.deepEqual(paths(folder), ['Secure Box/', 'Secure Box/Encrypted files/', ...list.map((f) => `Secure Box/Encrypted files/${f.blob}`), 'Secure Box/Secure Box Key Ring.json', 'Secure Box/Secure Box Vault.json'].sort());
  assert.equal(remembered.get(kid), folder);
  assert.notEqual(state.gate.panel, 'vault-missing');

  // Now it is here: the same again would make a second one.
  toasts.set([]);
  const restored = folder;
  locked();
  remembered.set(kid, restored);
  showDeviceNew();
  folder = chosen('A third place');
  await choosing(restoreDeviceFromGate);
  assert.equal(state.gate.error, 'This device already has that vault. Open it, then use ⋯ → Restore a backup… to add what’s missing.');
  // So it is with a vault whose key ring is lost: opening it says so, and what to do.
  await (await restored.getDirectoryHandle('Secure Box')).removeEntry('Secure Box Key Ring.json');
  await choosing(restoreDeviceFromGate);
  assert.match(state.gate.error, /^This device already has that vault/);
  // Nor does another vault's take a folder that holds what's left of one.
  remembered.clear();
  folder = restored;
  await choosing(restoreDeviceFromGate);
  assert.equal(state.gate.error, '“New place” holds a vault already. Choose another folder.');
});

test('a restore that stops halfway leaves nothing behind, and works in the same folder afterwards', async () => {
  const { backup, list, folder: source } = await openWithBackup();
  const disk = {};
  folder = chosen('Documents', disk);
  picked = [backup];
  for (const [when, fails] of [
    ['at the last encrypted copy', (name) => name === list[2].blob],
    ['at the key ring', (name) => name === 'Secure Box Key Ring.json'],
    ['at the vault itself', (name) => name === 'Secure Box Vault.json'],
  ]) {
    locked();
    showDeviceNew();
    disk.failWrite = (name) => fails(name) && full();
    await choosing(restoreDeviceFromGate);
    assert.deepEqual([state.gate.panel, state.gate.error], ['device-new', FULL], when);
    assert.deepEqual(paths(folder), [], when);
    assert.equal(remembered.size, 0, when);
  }
  // An encrypted copy that was in the folder before stays, whatever happens, and isn't written again.
  const copies = await (await folder.getDirectoryHandle('Secure Box', { create: true })).getDirectoryHandle('Encrypted files', { create: true });
  const old = await copies.getFileHandle(list[0].blob, { create: true });
  const { data } = (await (await source.getDirectoryHandle('Secure Box')).getDirectoryHandle('Encrypted files')).children.get(list[0].blob);
  old.data = data;
  disk.failWrite = (name) => name === 'Secure Box Vault.json' && full();
  await choosing(restoreDeviceFromGate);
  assert.equal(state.gate.error, FULL);
  assert.deepEqual(paths(folder), ['Secure Box/', 'Secure Box/Encrypted files/', `Secure Box/Encrypted files/${list[0].blob}`]);
  disk.failWrite = undefined;
  await choosing(restoreDeviceFromGate);
  assert.deepEqual(said(), ['Restored. Unlock it with your master password.']);
  assert.equal(paths(folder).length, 7);
  assert.equal(old.data, data);
});

test('one damaged encrypted copy in a backup doesn’t hold up the rest', async () => {
  const { backend, backup, list } = await openWithBackup();
  picked = [await spoiled(backup, list[2].blob)];
  await restoreDevice();
  assert.deepEqual(said(), ['Restored 1 item and 1 missing file. One file wasn’t restored: its encrypted copy in that backup is damaged.']);
  assert.deepEqual(state.vault.files.map((f) => f.name).sort(), ['one.txt', 'two.txt']);
  assert.deepEqual(await backend.absent(list.map((f) => f.blob)), [list[2].blob], 'what was written of it is gone');

  toasts.set([]);
  locked();
  showDeviceNew();
  folder = chosen('New place');
  await choosing(restoreDeviceFromGate);
  assert.deepEqual(said(), ['Restored. Unlock it with your master password. One file won’t open: its encrypted copy in that backup is damaged.']);
  assert.equal(paths(folder).length, 6);
});

test('a restore into the open vault that’s cut short keeps what’s back by then, and says why', async () => {
  const { backend, backup, list, disk } = await openWithBackup();
  disk.failWrite = (name) => name === list[2].blob && full();
  picked = [backup];
  await restoreDevice();
  assert.deepEqual(said(), [`Restored 1 item and 1 missing file, but not everything. ${FULL}`]);
  assert.deepEqual(state.vault.items.map((i) => i.title), ['A login']);
  assert.deepEqual(await backend.absent(list.map((f) => f.blob)), [list[2].blob]);

  // The ZIP file itself goes (its USB stick was taken out): that's named, not the vault's folder.
  toasts.set([]);
  disk.failWrite = undefined;
  let reads = 0;
  const stick = new File([backup], 'backup.zip');
  stick.slice = (...range) => (reads++ < 8 ? backup.slice(...range) : { arrayBuffer: async () => { throw new DOMException('made up', 'NotReadableError'); } });
  await backend.trash(list[1].blob);
  picked = [stick];
  await restoreDevice();
  const gone = '“backup.zip” can’t be read any more. If it was moved or changed, or is on a drive that was disconnected, choose it again.';
  assert.ok([gone, `Restored 1 missing file, but not everything. ${gone}`].includes(said()[0]), said()[0]);

  // And with everything back in place, the rest comes too.
  toasts.set([]);
  picked = [backup];
  await restoreDevice();
  assert.match(said()[0], /^Restored 1 item( and 1 missing file)?\.$/);
  assert.deepEqual(state.vault.files.map((f) => f.name).sort(), ['one.txt', 'three.txt', 'two.txt']);
});

test('a restore whose changes can’t be saved leaves no copies behind that nothing would use', async () => {
  const { backend, backup, list, disk } = await openWithBackup();
  const before = structuredClone(state.vault);
  disk.failWrite = (name) => name === 'Secure Box Vault.json' && full();
  picked = [backup];
  await restoreDevice();
  assert.deepEqual(said(), [FULL]);
  assert.deepEqual(state.vault, before);
  assert.deepEqual(await backend.absent(list.map((f) => f.blob)), [list[2].blob], 'three.txt’s went again; two.txt has its own back');
});

test('a backup made after the master password was changed: the vault it’s restored into takes that one too', async () => {
  const { backend } = await openWithBackup();
  const [mine] = await both;
  const next = 'the master password since then';
  const later = await withNewPassword(mine.doc, mine.master, next);
  const elsewhere = createLocalBackend({ where: 'folder', handle: new MemDir('Elsewhere') });
  await elsewhere.load();
  const item = makeItem({ title: 'Made there', username: 'me', password: 'secret' });
  await elsewhere.create({ keyringText: serializeKeyring(later), vaultText: await mine.cipher.seal(applyChange(emptyVault(), { op: 'put', item })), kid: mine.master.kid });
  const { blob, name } = await elsewhere.backup([]);
  picked = [new File([blob], name)];
  await restoreDevice();
  assert.deepEqual(said(), ['Restored 1 item. One file’s encrypted copy is still missing: that backup doesn’t have it either.']); // (two.txt's)
  await assert.doesNotReject(unlockWithPassword(parseKeyring(await backend.readKeyring()), next));
  assert.equal(state.keyringDoc.revision, later.revision);
});

test('the vault’s folder downloaded from a cloud, while this device has a vault with the same key: where to restore it instead', async () => {
  const { backend, folder: documents, cipher } = await openWithBackup();
  const [mine] = await both;
  const zip = await windowsZip('Secure Box.zip', [['Secure Box Key Ring.json', mine.keyring], ['Secure Box Vault.json', await cipher.seal(emptyVault())]]);
  locked();
  remembered.set(mine.master.kid, documents);
  picked = [zip];
  showDeviceNew();
  await choosing(restoreDeviceFromGate);
  assert.deepEqual([state.gate.panel, state.gate.error], ['device-new', 'This device already has a vault with the same master key. Open it, then use ⋯ → Restore a backup… there to add what’s in that ZIP file.']);
  assert.ok(await backend.readKeyring(), 'and it’s as it was');
});

test('this device’s vault deleted without opening it: only its own files go, and why when they can’t', async () => {
  const { backend, disk, folder: documents } = await openWithBackup();
  const { kid } = state.master;
  documents.children.set('mine.txt', new MemDir('mine.txt'));
  locked();
  remembered.set(kid, documents);
  Object.assign(state, { provider: 'local', backend });
  const answer = async (value) => {
    const running = deleteDeviceAtGate();
    while (!dialogs.get().length) await new Promise(setImmediate);
    const { title, message } = dialogs.get().at(-1).props;
    answerAll(null, value);
    await running;
    return [title, message];
  };
  assert.deepEqual(await answer(false), ['Delete the vault on this device?', 'This deletes its passwords and files from “Documents” › Secure Box for good, without opening it. Anything else in that folder stays. Your vaults in the cloud aren’t affected.']);
  assert.ok(documents.children.get('Secure Box').children.size, 'not without a yes');
  disk.failRemove = () => new DOMException('made up', 'NoModificationAllowedError');
  await answer(true);
  assert.deepEqual([state.gate.title, state.gate.deletable], ['Couldn’t delete it', true]);
  assert.match(state.gate.message, /^Another program on this computer is using/);
  disk.failRemove = undefined;
  await answer(true);
  assert.deepEqual([...documents.children.keys()], ['mine.txt']);
  assert.equal(remembered.size, 0);
  assert.equal(state.gate.message, 'Your vault on this device was deleted.');
});

test('a cloud vault whose key ring is missing gets the copy this device’s vault has', async () => {
  const { folder: documents, cipher } = await openWithBackup();
  const [mine, other] = await both;
  const dropbox = new StandInDropbox();
  mock.method(globalThis, 'fetch', dropbox.fetch);
  dropbox.put('/Secure Box Vault.json', await cipher.seal(emptyVault()));
  dropbox.history.delete('/secure box key ring.json');
  const auth = { provider: 'dropbox', accessToken: 'token', expiresAt: Date.now() + DAY, driveGranted: true, identity: { email: 'you@example.com', sub: 'dbid:AAAyou' } };
  const opening = async (value) => {
    locked();
    remembered.set(mine.master.kid, documents);
    Object.assign(state, { provider: 'dropbox', auth, auths: {}, identity: auth.identity, backend: createDropboxBackend(auth), loaded: null });
    let asked = null;
    let over = false;
    const running = openAccount().finally(() => (over = true));
    while (!over) {
      if (dialogs.get().length) (asked = dialogs.get().at(-1).props), answerAll(null, value);
      await new Promise(setImmediate);
    }
    await running;
    return asked;
  };
  documents.queryPermission = async () => 'granted';
  const { title, message } = await opening(true);
  assert.equal(title, 'Key ring not found');
  assert.match(message, /^Your vault is in your Dropbox, but its key ring \(the file your master password opens\) is missing\. Your vault on this device has a copy of it, last changed on .+: Secure Box can put that copy in its place\./);
  assert.equal(dropbox.text('/Secure Box Key Ring.json'), mine.keyring);
  assert.equal(state.gate.panel, 'unlock');
  // One that can't be read, another vault's, or one behind a question of the browser's: not offered.
  const keyring = documents.children.get('Secure Box').children;
  const kept = keyring.get('Secure Box Key Ring.json');
  for (const [what, prepare] of [
    ['damaged', () => keyring.set('Secure Box Key Ring.json', { kind: 'file', getFile: async () => new File(['{ "format"'], 'x') })],
    ['another vault’s', () => keyring.set('Secure Box Key Ring.json', { kind: 'file', getFile: async () => new File([other.keyring], 'x') })],
    ['not allowed yet', () => (keyring.set('Secure Box Key Ring.json', kept), (documents.queryPermission = async () => 'prompt'))],
  ]) {
    dropbox.delete('/Secure Box Key Ring.json');
    dropbox.history.delete('/secure box key ring.json');
    prepare();
    assert.equal(await opening(true), null, what);
    assert.deepEqual([state.gate.panel, state.gate.declined], ['missing-keyring', false], what);
  }
});

test('a new vault with this device’s master password, whose key ring a newer Secure Box wrote: it says so, and what to do', async () => {
  const { folder: documents } = await openWithBackup();
  const [mine] = await both;
  const { kid } = mine.master;
  locked();
  remembered.set(kid, documents);
  documents.queryPermission = async () => 'granted';
  const files = documents.children.get('Secure Box').children;
  files.set('Secure Box Key Ring.json', { kind: 'file', getFile: async () => new File([mine.keyring.replace(/"version":\s*1/, '"version": 9')], 'x') });
  state.gate = { panel: 'adopt', step: 'source' };
  await adoptFrom('local');
  assert.equal(state.gate.step, 'source');
  assert.match(state.gate.error, /newer version of Secure Box.*Reload this page to get the newest Secure Box, then try again\.$/);
});

test('a damaged vault file replaced from a backup: the vault opens even when the disk fills up meanwhile', async () => {
  const { backend, backup, list, disk } = await openWithBackup();
  Object.assign(state, { unlocked: false, vault: null });
  disk.failWrite = (name) => name === list[2].blob && full();
  picked = [backup];
  await restoreDamagedDevice();
  assert.deepEqual(said(), ['Your vault is back, but not all of its encrypted copies. The drive with the folder “Documents” is full. For the rest, unlock it, then choose ⋯ → Restore a backup… again.']);
  assert.notEqual(state.gate.title, 'Your vault file is damaged');
  assert.deepEqual(await backend.absent(list.map((f) => f.blob)), [list[2].blob]);
});

test('the vault’s own files deleted while it’s open: it says what saving it again brings back, by what’s still there', async () => {
  const { backend, folder: documents } = await openWithBackup();
  await files.checkCopies(); // (two.txt’s encrypted copy was missing before: that’s no news)
  const box = await documents.getDirectoryHandle('Secure Box');
  const asked = async (...names) => {
    for (const name of names) await box.removeEntry(name, { recursive: true });
    const done = recoverVault(await backend.readVault().then(() => assert.fail('still there'), (err) => err));
    for (let turn = 0; !dialogs.get().length && turn < 200; turn++) await new Promise((r) => setTimeout(r, 5));
    const { text } = dialogs.get().at(-1).props;
    await recoverWith('again');
    answerAll(null, 'back');
    assert.equal(await done, true);
    return text;
  };
  const own = ['Secure Box Vault.json', 'Secure Box Key Ring.json'];
  const again = 'Your vault’s files aren’t in “Documents” any more: they were moved or deleted. If that was a mistake, restore it from the Recycle Bin (the Trash on a Mac), then choose Try again: everything comes back, files too. Or save what’s open again in “Documents”:';
  assert.equal(await asked(...own), `${again} nothing is lost, as the encrypted copies of your files are still there.`);
  assert.deepEqual(said(), ['Your vault is saved again.']);
  assert.equal(await backend.vaultRevision(), state.rev);

  // Its encrypted copies went as well.
  toasts.set([]);
  assert.equal(await asked(...own, 'Encrypted files'), `${again} your passwords, notes and folders come back, but not its files.`);
  assert.deepEqual(said(), ['Your vault is saved again. Files deleted with it won’t open: restore them from a backup, or delete them here.']);

  // One without files has none to miss.
  toasts.set([]);
  state.vault = { ...state.vault, files: [] };
  assert.equal(await asked(...own), `${again} your passwords, notes and folders come back.`);
  assert.deepEqual(said(), ['Your vault is saved again.']);
});

/** After this, whatever opens the vault's file finds it replaced a moment later, the first `times` times (by `text`, or as it was). */
function replacedOnOpening(disk, times, text = null, which = /^Secure Box (Vault|Key Ring)\.json$/) {
  const all = times;
  disk.opened = (file) => {
    if (!which.test(file.name) || times <= 0) return;
    times -= 1;
    file.data = text === null ? new Uint8Array(file.data) : new TextEncoder().encode(text);
  };
  return () => all - times;
}

test('the vault’s files replaced by another window, or a sync app, just as they’re read: they’re read again', async () => {
  for (const replaced of ['NotFoundError', 'NotReadableError']) {
    const { backend, disk, folder: documents, cipher } = await openWithBackup();
    disk.replaced = replaced; // how the browser calls it: in its own folders, and in a real one
    const rev = await backend.vaultRevision();
    const now = await backend.readVault();
    const other = createLocalBackend({ where: 'folder', handle: documents });
    for (const [what, read] of Object.entries({
      revision: async () => assert.equal(await backend.vaultRevision(), rev),
      vault: async () => assert.deepEqual(await backend.readVault(), now),
      keyring: async () => assert.equal(await backend.readKeyring(), serializeKeyring(state.keyringDoc)),
      opening: async () => assert.deepEqual(await other.load(), { keyring: serializeKeyring(state.keyringDoc), vault: now }),
    })) {
      const count = replacedOnOpening(disk, 2);
      await read();
      assert.equal(count(), 2, `${what}, ${replaced}`);
    }
    // Saving looks at the vault's revision first. What it wrote itself isn't read back.
    replacedOnOpening(disk, 1);
    const saved = await backend.writeVault(await cipher.seal(state.vault), rev);
    disk.opened = null;
    assert.notEqual(saved, rev);
    assert.equal(await backend.vaultRevision(), saved);
  }
});

test('two windows save in the same instant: both changes are there, and nothing stays unsaved', async () => {
  const { backend, disk, cipher } = await openWithBackup();
  const theirs = makeItem({ title: 'From the other window', username: '', password: '', url: '', notes: '' });
  const count = replacedOnOpening(disk, 1, await cipher.seal(applyChange(state.vault, { op: 'put', item: theirs })));
  saveItem({ type: 'login', title: 'From this window', username: 'me', password: 'secret', url: '', notes: '' });
  for (let turn = 0; (state.drafts.size || state.pending.size || !state.vault.items.length) && turn < 400; turn++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(count(), 1, 'the other window’s save came right after this one opened the file');
  assert.deepEqual([...state.drafts.values()].map((draft) => draft.error), []);
  const there = await cipher.open(parseEnvelope((await backend.readVault()).text));
  assert.deepEqual(there.items.map((i) => i.title).sort(), ['From the other window', 'From this window']);
  assert.deepEqual(state.vault.items.map((i) => i.title).sort(), ['From the other window', 'From this window']);
});

test('a vault’s file that keeps being replaced, or can’t be written for it: said in words, and it’s worth another try', async () => {
  const { backend, disk, cipher } = await openWithBackup();
  const words = 'A file in your vault’s folder was replaced or deleted just now (by another window, or by a backup or sync app, say). Try again in a moment.';
  replacedOnOpening(disk, 99);
  await assert.rejects(backend.readVault(), (err) => err.code === 'in-use' && err.message === words);
  disk.opened = null;
  disk.failOpen = () => new DOMException('A requested file or directory could not be found at the time an operation was processed.', 'NotFoundError');
  await assert.rejects(cipher.seal(state.vault).then((text) => backend.writeVault(text, state.rev)), (err) => err.code === 'in-use' && err.message === words && err.unchanged);
  await assert.rejects(backend.openUpload({ name: crypto.randomUUID() }), (err) => err.code === 'in-use' && err.message === words);
  // One that can't be read at all is called that.
  disk.failOpen = null;
  disk.replaced = 'NotReadableError';
  replacedOnOpening(disk, 99);
  await assert.rejects(backend.readVault(), (err) => err.code === 'unreadable' && /^Couldn’t read your vault from “Documents”\./.test(err.message));
});

test('a backup made while something is saved has the vault as it was when it began', async () => {
  const { backend, disk, folder: documents, list, cipher } = await openWithBackup();
  const before = (await backend.readVault()).text;
  const saved = await cipher.seal(applyChange(state.vault, { op: 'put', item: makeItem({ title: 'Saved meanwhile' }) }));
  const box = await documents.getDirectoryHandle('Secure Box');
  let copies = 0;
  disk.opened = (file) => {
    if (file.name === list[0].blob && !copies++) box.children.get('Secure Box Vault.json').data = new TextEncoder().encode(saved);
  };
  const { blob, missing } = await backend.backup(state.vault.files);
  assert.equal(copies, 1);
  assert.deepEqual(missing.map((f) => f.name), ['two.txt']);
  const inside = await readBackup(new File([blob], 'Backup.zip'));
  assert.equal(inside.vault, before);
  assert.equal((await backend.readVault()).text, saved);

  // One that can't be made says so, and why.
  disk.failRead = () => new DOMException('The requested file could not be read.', 'NotReadableError');
  await backupDevice();
  assert.deepEqual(toasts.get().map((t) => [t.message, t.detail]), [['Couldn’t back up your vault', 'Couldn’t read your vault from “Documents”. If a cloud app keeps this folder online-only, connect to the internet, or set the folder to stay on this device.']]);
  assert.deepEqual([state.device.busy, state.device.doing], ['', '']);
});

test('“Encrypted files” deleted while the vault is open: the next upload makes it again, and so does a restore', async () => {
  const { backend, folder: documents, backup, list } = await openWithBackup();
  const box = await documents.getDirectoryHandle('Secure Box');
  await addFile(backend, 'before.txt'); // (its folder is known by now)
  await box.removeEntry('Encrypted files', { recursive: true });
  const added = await addFile(backend, 'four.txt');
  assert.deepEqual(await backend.absent([added.blob, list[0].blob]), [list[0].blob]);
  assert.deepEqual([...(await backend.listBlobs()).keys()], [added.blob]);

  await box.removeEntry('Encrypted files', { recursive: true });
  picked = [backup];
  await restoreDevice();
  assert.deepEqual(said(), ['Restored 2 items and 2 missing files.']);
  assert.deepEqual(await backend.absent(state.vault.files.map((f) => f.blob)), []);
});

test('the folder chosen for a vault is where another one keeps its files: it says so, and makes none in there', async () => {
  const { backup, folder: documents } = await openWithBackup();
  const own = await documents.getDirectoryHandle('Secure Box');
  const inside = Object.assign(await own.getDirectoryHandle('Encrypted files'), { queryPermission: async () => 'granted' });
  const before = paths(documents);
  const wrong = '“Encrypted files” is where a vault keeps its files. Choose the folder it’s in, or another one.';
  const another = '“Encrypted files” is where a vault keeps its files. Choose another folder.';
  folder = inside;
  await assert.rejects(choosing(() => chooseDeviceWhere({ moving: 'folder' }), 'Choose another folder'), { message: another, code: 'same-folder' }, 'the open vault’s new place');
  locked();
  showDeviceNew();
  folder = inside;
  await createDeviceVault('folder');
  assert.deepEqual([state.gate.panel, state.gate.error], ['device-new', wrong], 'a new vault, or opening one');
  picked = [backup];
  await choosing(restoreDeviceFromGate);
  assert.equal(state.gate.error, another, 'a restored one');
  assert.deepEqual(paths(documents), before, 'nothing changed there');
  // A folder of that name with other things in it is as good as any.
  folder = chosen('Encrypted files');
  folder.children.set('mine.txt', new MemDir('mine.txt'));
  await choosing(restoreDeviceFromGate);
  assert.deepEqual(said(), ['Restored. Unlock it with your master password.']);
  assert.ok(await vaultIn(folder));
});

test('a vault that was set up inside another one’s “Encrypted files” stays when that one goes', async () => {
  const { backend, folder: documents, list } = await openWithBackup();
  const [, other] = await both;
  const own = await documents.getDirectoryHandle('Secure Box');
  const inside = await own.getDirectoryHandle('Encrypted files');
  const inner = createLocalBackend({ where: 'folder', handle: inside });
  await inner.load();
  const file = await addFile(inner, 'inner.txt');
  await inner.create({ keyringText: other.keyring, vaultText: await other.cipher.seal(emptyVault()), kid: other.master.kid });
  assert.ok(inside.children.has(list[0].blob));
  await backend.removeAll();
  assert.deepEqual(paths(documents), ['Encrypted files/', 'Encrypted files/Secure Box/', 'Encrypted files/Secure Box/Encrypted files/', `Encrypted files/Secure Box/Encrypted files/${file.blob}`, 'Encrypted files/Secure Box/Secure Box Key Ring.json', 'Encrypted files/Secure Box/Secure Box Vault.json'].map((p) => `Secure Box/${p}`).concat('Secure Box/').sort());
  assert.equal(await vaultIn(inside), other.master.kid);
});

test('encrypted copies put back by hand: the next sync finds them, and their files aren’t called missing any more', async () => {
  const { backup, folder: documents, list } = await openWithBackup();
  files.reset(); // as for every vault that opens
  await files.checkCopies();
  const { missing } = files.store.get();
  assert.deepEqual([...missing], [list[1].blob], 'two.txt’s was deleted by hand');
  // It comes back, as out of the Recycle Bin.
  const elsewhere = createLocalBackend({ where: 'folder', handle: new MemDir('Elsewhere') });
  await elsewhere.load();
  await elsewhere.restoreBlob(await readBackup(backup), list[1].blob, () => {});
  const from = await (await (await elsewhere.root()).getDirectoryHandle('Encrypted files')).getFileHandle(list[1].blob);
  const into = await (await documents.getDirectoryHandle('Secure Box')).getDirectoryHandle('Encrypted files');
  into.children.set(list[1].blob, from);
  await syncNow();
  for (let i = 0; i < 200 && files.store.get().missing.size; i++) await new Promise(setImmediate);
  assert.equal(files.store.get().missing.size, 0);
  assert.deepEqual(said(), ['Already up to date']);
});
