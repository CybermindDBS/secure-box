// A vault made in a place since Secure Box looked at it, by another device or window (or its file put
// back there): it's never written over nor made twice, it's opened, and what's said says so.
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
globalThis.document = { addEventListener() {}, hasFocus: () => true, visibilityState: 'visible', querySelector: () => null, querySelectorAll: () => [] };
globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), isSecureContext: true };
// What they leave running (a channel to other windows, a clock) would keep this process going.
const { BroadcastChannel, setInterval, setTimeout } = globalThis;
globalThis.BroadcastChannel = undefined;
globalThis.setInterval = (...args) => setInterval(...args).unref();
globalThis.setTimeout = (run, ms, ...args) => {
  const timer = setTimeout(run, ms, ...args);
  return ms > 2000 ? timer.unref() : timer; // a message that goes away by itself
};
const { toasts } = await import('../src/session/bridge.js');
const { createAccount, openAccount, startNewVault, unlock } = await import('../src/session/vaults.js');
const { createCloudBackend, createDropboxBackend, createOneDriveBackend } = await import('../src/core/backend.js');
const { createKeyring, serializeKeyring } = await import('../src/core/keyring.js');
const { createLocalBackend } = await import('../src/core/localstore.js');
const { VaultCipher, applyChange, emptyVault, makeItem, movedNoteText } = await import('../src/core/vault.js');
const { state } = await import('../src/session/store.js');
Object.assign(globalThis, { BroadcastChannel }); // (an open vault's clock, begun later, doesn't keep it going either)

const auth = (provider) => ({ provider, accessToken: 'token', expiresAt: Date.now() + 3_600_000, driveGranted: true, identity: { email: 'you@example.com', sub: 'you' } });
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const [mine, theirs] = await Promise.all(['a password of mine', 'their own long password'].map(async (password) => {
  const { doc, master } = await createKeyring(password);
  const cipher = await VaultCipher.create(master);
  const vault = applyChange(emptyVault(), { op: 'put', item: makeItem({ title: 'Kept' }) });
  return { password, kid: master.kid, keyringText: serializeKeyring(doc), vaultText: await cipher.seal(vault) };
}));

beforeEach(() => {
  stored.clear();
  toasts.set([]);
  for (const name of ['error', 'warn']) mock.method(console, name, () => {});
});
afterEach(() => mock.restoreAll());

/** Google Drive as these need it: files in a list, oldest first, several of one name allowed. `onMake(file)` runs before each. */
function googleDrive() {
  const drive = { files: [], onMake: () => {} };
  let made = 0;
  const seen = (f) => ({ id: f.id, parents: f.parents, appProperties: f.appProperties, headRevisionId: `r${f.id}`, createdTime: f.createdTime });
  mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const u = new URL(url);
    const id = u.pathname.split('/').at(-1);
    const method = init.method || 'GET';
    if (method === 'GET' && id === 'files') {
      const q = u.searchParams.get('q');
      const kinds = [...q.matchAll(/value='(\w+)'/g)].map((m) => m[1]);
      return json({ files: drive.files.filter((f) => Boolean(f.trashed) === q.includes('trashed = true') && (!kinds.length || kinds.includes(f.appProperties.secureBox))).map(seen) });
    }
    if (method === 'GET') return new Response(drive.files.find((f) => f.id === id).text);
    if (method === 'POST') {
      const [, meta, text] = u.pathname.startsWith('/upload/') ? /(\{.*\})\r\n[^]*?\r\n\r\n([^]*)\r\n--/.exec(await new Response(init.body).text()) : [null, init.body, ''];
      const file = { id: `N${++made}`, ...JSON.parse(meta), text, createdTime: new Date(1_800_000_000_000 + made * 1000).toISOString() };
      await drive.onMake(file);
      drive.files.push(file);
      drive.files.sort((a, b) => a.createdTime.localeCompare(b.createdTime));
      return json(seen(file));
    }
    const at = drive.files.findIndex((f) => f.id === id);
    if (method === 'DELETE') drive.files.splice(at, 1);
    else Object.assign(drive.files[at], JSON.parse(init.body));
    return method === 'DELETE' ? new Response(null, { status: 204 }) : json({ id });
  });
  drive.kinds = () => drive.files.filter((f) => !f.trashed).map((f) => `${f.appProperties.secureBox} ${f.text ? JSON.parse(f.text).kid === mine.kid ? 'mine' : 'theirs' : ''}`.trim());
  return drive;
}
const IN_DRIVE = { code: 'exists', message: 'There’s already a vault in your Google Drive, set up by another device or window in the meantime.' };

test('Google Drive, which takes two files of one name: a vault made since is found, and two made at once end as one', async () => {
  const drive = googleDrive();
  const [here, there] = [createCloudBackend(auth('google')), createCloudBackend(auth('google'))];
  await Promise.all([here.load(), there.load()]);
  await there.create(theirs);
  await assert.rejects(here.create(mine), IN_DRIVE);
  assert.deepEqual(drive.kinds(), ['root', 'keyring theirs', 'vault theirs'], 'nothing was made beside it');
  // Looked at again, it's no surprise any more; its vault file deleted, a new one can be made.
  await here.load();
  drive.files.splice(2, 1);
  await here.load();
  await here.createVault(theirs.vaultText, theirs.kid);
  await assert.rejects(there.createVault(theirs.vaultText, theirs.kid), IN_DRIVE, 'and another device, which saw none, makes no second one');
  assert.deepEqual(drive.kinds(), ['root', 'keyring theirs', 'vault theirs']);

  // At the very same moment: both look, both see nothing, both make theirs.
  drive.files.length = 0;
  const pair = [createCloudBackend(auth('google')), createCloudBackend(auth('google'))];
  await Promise.all(pair.map((backend) => backend.load()));
  let waiting = [];
  drive.onMake = (file) => {
    if (file.appProperties.secureBox !== 'vault') return undefined;
    return new Promise((go) => { waiting.push(go); if (waiting.length === 2) for (const each of waiting) each(); }); // until both have their key rings there
  };
  const made = await Promise.allSettled([pair[0].create(mine), pair[1].create(theirs)]);
  assert.deepEqual(made.map((m) => m.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(made.find((m) => m.reason).reason.message, IN_DRIVE.message);
  const won = made[0].reason ? 'theirs' : 'mine';
  assert.deepEqual(drive.kinds(), ['root', `keyring ${won}`, `vault ${won}`], 'one vault stays, whole');
  // The other device opens that one.
  assert.equal((await pair[made[0].reason ? 0 : 1].load()).keyring, (won === 'mine' ? mine : theirs).keyringText);

  // Where only the note of a vault that moved away is, a new vault still takes its place.
  drive.onMake = () => {};
  drive.files.length = 0;
  await there.load();
  await there.create(theirs);
  Object.assign(drive.files.at(-1), { text: movedNoteText('local') });
  drive.files.splice(1, 1);
  await here.load();
  await here.create(mine);
  assert.deepEqual(drive.kinds(), ['root', 'keyring mine', 'vault mine']);
});

test('OneDrive and Dropbox refuse a second one by themselves: it says what’s there', async () => {
  const items = {};
  mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/special/approot/children')) return json({ value: Object.entries(items).map(([id, i]) => ({ id, name: i.name, file: {}, eTag: `${id}-1` })) });
    if (pathname.endsWith('/contentStream')) return new Response(items[pathname.split('/').at(-2)].text);
    const name = decodeURIComponent(/approot:\/([^:]+):/.exec(pathname)[1]);
    if (Object.values(items).some((i) => i.name === name)) return json({ error: { code: 'nameAlreadyExists' } }, 409);
    const id = `I${Object.keys(items).length + 1}`;
    items[id] = { name, text: init.body };
    return json({ id, eTag: `${id}-1` }, 201);
  });
  const [here, there] = [createOneDriveBackend(auth('microsoft')), createOneDriveBackend(auth('microsoft'))];
  await Promise.all([here.load(), there.load()]);
  await there.create(theirs);
  await assert.rejects(here.create(mine), { code: 'exists', message: 'There’s already a vault in your OneDrive, set up by another device or window in the meantime.' });
  assert.deepEqual(Object.values(items).map((i) => i.text), [theirs.keyringText, theirs.vaultText]);

  mock.restoreAll();
  for (const name of ['error', 'warn']) mock.method(console, name, () => {});
  const dropbox = new StandInDropbox();
  mock.method(globalThis, 'fetch', dropbox.fetch);
  await createDropboxBackend(auth('dropbox')).create(theirs);
  await assert.rejects(createDropboxBackend(auth('dropbox')).create(mine), { code: 'exists', message: 'There’s already a vault in your Dropbox, set up by another device or window in the meantime.' });
});

test('a folder on this device: a vault put there since is never written over, whichever way a new one would be made', async () => {
  const documents = new MemDir('Documents');
  const vaultHere = () => createLocalBackend({ where: 'folder', handle: documents });
  const taken = { code: 'exists', message: 'There’s already a vault in “Documents”, set up by another device or window in the meantime.' };
  const inside = async () => Promise.all(['Secure Box Key Ring.json', 'Secure Box Vault.json'].map(async (name) => (await (await (await documents.getDirectoryHandle('Secure Box')).getFileHandle(name)).getFile()).text()));
  const [here, there] = [vaultHere(), vaultHere()];
  assert.deepEqual([await here.load(), await there.load()], [{ keyring: null, vault: null }, { keyring: null, vault: null }]);
  // Both at once: windows take turns, and the second finds what the first made.
  const turns = [];
  let last = Promise.resolve();
  const { navigator } = globalThis;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: (name, run) => (turns.push(name), name.includes(':new:') ? (last = last.catch(() => {}).then(run)) : run()) } } });
  const made = await Promise.allSettled([there.create(theirs), here.create(mine)]);
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: navigator });
  assert.equal(turns.filter((name) => name.includes(':new:')).length, 2);
  assert.deepEqual(made.map((m) => m.status), ['fulfilled', 'rejected']);
  assert.equal(made[1].reason.message, taken.message);
  assert.deepEqual(await inside(), [theirs.keyringText, theirs.vaultText]);
  await assert.rejects(here.createVault(mine.vaultText), taken, 'a new, empty vault for a key ring whose vault file was missing');
  await assert.rejects(here.recreate(mine), taken, 'an open vault saved again');
  assert.deepEqual(await inside(), [theirs.keyringText, theirs.vaultText]);
  // It opens there, though it was refused a moment ago; and with only another vault's key ring there, that one stays.
  assert.equal((await here.load()).keyring, theirs.keyringText);
  const open = createLocalBackend({ where: 'folder', handle: documents, kid: mine.kid });
  await (await documents.getDirectoryHandle('Secure Box')).removeEntry('Secure Box Vault.json');
  await assert.rejects(open.recreate(mine), taken);
  // Its own key ring there: saved beside it.
  await createLocalBackend({ where: 'folder', handle: documents, kid: theirs.kid }).recreate(theirs);
  assert.deepEqual(await inside(), [theirs.keyringText, theirs.vaultText]);
});

test('a master password chosen where another device made a vault meanwhile: that vault asks for its own', async () => {
  const dropbox = new StandInDropbox();
  mock.method(globalThis, 'fetch', dropbox.fetch);
  const signIn = auth('dropbox');
  Object.assign(state, { unlocked: false, provider: 'dropbox', backend: createDropboxBackend(signIn), auth: signIn, auths: { dropbox: signIn }, identity: signIn.identity, switching: null, gate: null, keyringDoc: null });
  await openAccount();
  assert.equal(state.gate.panel, 'start');
  await createDropboxBackend(auth('dropbox')).create(theirs);
  await createAccount('a good long sentence of mine', 'a good long sentence of mine');
  assert.equal(state.gate.panel, 'unlock');
  assert.deepEqual(toasts.get().map((t) => [t.message, t.detail]), [['There’s already a vault in your Dropbox, set up by another device or window in the meantime.', 'Unlock it with the master password chosen there.']]);
  assert.equal(dropbox.text('/Secure Box Vault.json'), theirs.vaultText);
});

test('a key ring there first, its vault’s file a little later (made just then, or still syncing): it opens', async () => {
  const documents = new MemDir('Documents');
  await createLocalBackend({ where: 'folder', handle: documents }).create(mine);
  const inside = await documents.getDirectoryHandle('Secure Box');
  const file = inside.children.get('Secure Box Vault.json');
  inside.children.delete('Secure Box Vault.json');
  Object.assign(state, { unlocked: false, provider: 'local', backend: createLocalBackend({ where: 'folder', handle: documents, kid: mine.kid }), auth: null, auths: {}, identity: null, switching: null, gate: null, keyringDoc: null, drafts: new Map(), pending: new Map(), masters: new Map(), kids: {} });
  await openAccount();
  assert.equal(state.gate.panel, 'unlock');
  inside.children.set('Secure Box Vault.json', file);
  await unlock(mine.password);
  assert.equal(state.unlocked, true, JSON.stringify(state.gate));
  assert.deepEqual(state.vault.items.map((i) => i.title), ['Kept']);
});

test('“Start a new, empty vault” when the vault’s file is back by then: the vault is opened, and none is made', async () => {
  const documents = new MemDir('Documents');
  await createLocalBackend({ where: 'folder', handle: documents }).create(mine);
  const inside = await documents.getDirectoryHandle('Secure Box');
  const file = inside.children.get('Secure Box Vault.json');
  inside.children.delete('Secure Box Vault.json');
  Object.assign(state, { unlocked: false, provider: 'local', backend: createLocalBackend({ where: 'folder', handle: documents, kid: mine.kid }), auth: null, auths: {}, identity: null, switching: null, gate: null, keyringDoc: null, drafts: new Map(), pending: new Map(), masters: new Map(), kids: {} });
  await openAccount();
  await unlock(mine.password);
  assert.equal(state.gate.panel, 'missing-vault');
  inside.children.set('Secure Box Vault.json', file); // restored from the Recycle Bin, or synced at last
  await startNewVault();
  assert.equal(state.unlocked, true, JSON.stringify(state.gate));
  assert.deepEqual(state.vault.items.map((i) => i.title), ['Kept']);
  assert.deepEqual(toasts.get().map((t) => [t.message, t.detail]), [['Your vault’s file is back', 'So your vault was opened, and no new one was made.']]);
  assert.equal(await (await file.getFile()).text(), mine.vaultText);
});

test('… and when that vault can’t be opened just then: it says so, nothing is made, and it opens at the next try', async () => {
  const documents = new MemDir('Documents');
  await createLocalBackend({ where: 'folder', handle: documents }).create(mine);
  const inside = await documents.getDirectoryHandle('Secure Box');
  const file = inside.children.get('Secure Box Vault.json');
  inside.children.delete('Secure Box Vault.json');
  Object.assign(state, { unlocked: false, vault: null, provider: 'local', backend: createLocalBackend({ where: 'folder', handle: documents, kid: mine.kid }), auth: null, auths: {}, identity: null, switching: null, gate: null, keyringDoc: null, drafts: new Map(), pending: new Map(), masters: new Map(), kids: {} });
  await openAccount();
  await unlock(mine.password);
  assert.equal(state.gate.panel, 'missing-vault');
  inside.children.set('Secure Box Vault.json', file); // back, but cut off while it's still being written
  const whole = await (await file.getFile()).text();
  const write = async (text) => { const w = await file.createWritable(); await w.write(text); await w.close(); };
  await write(whole.slice(0, 200));
  await startNewVault();
  assert.equal(state.unlocked, false);
  assert.equal(state.gate.panel, 'problem', JSON.stringify(state.gate));
  assert.equal(await (await file.getFile()).text(), whole.slice(0, 200), 'what’s there isn’t written over');
  assert.deepEqual(toasts.get().filter((x) => /file is back/.test(x.message)), [], 'not called back when it isn’t');
  await write(whole);
  await openAccount();
  await unlock(mine.password);
  assert.deepEqual(state.vault.items.map((i) => i.title), ['Kept']);
});
