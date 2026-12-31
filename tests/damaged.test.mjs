// A vault file or key ring file that's damaged or missing: opening the vault offers what can take its
// place (session/damaged.js), and switching to it from another vault says which vault it is, what's
// wrong with it and what to do (session/vaults.js), with the open vault left as it is.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { StandInDropbox } from './stand-in-dropbox.mjs';
import './like-chrome.mjs';

// Vite gives a worker's address for "?worker&url"; here nothing runs in one.
registerHooks({ resolve: (name, context, next) => (name.endsWith('?worker&url') ? { url: 'data:text/javascript,export default ""', shortCircuit: true } : next(name, context)) });

// The session's modules look at the page as they load.
globalThis.location = new URL('https://box.test/');
globalThis.history = { state: null, replaceState() {}, pushState() {} };
const stored = new Map();
globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) };
globalThis.sessionStorage = globalThis.localStorage;
let picked = null; // the file the browser's own window gives
const input = () => ({ files: [], addEventListener(type, run) { this[type] = run; }, remove() {}, click() { this.files = picked ? [picked] : []; this.change(); } });
globalThis.document = { addEventListener() {}, hasFocus: () => true, visibilityState: 'visible', querySelector: () => null, querySelectorAll: () => [], createElement: input, body: { append() {} } };
globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), isSecureContext: true };
// What they leave running (a channel to other windows, a clock) would keep this process going.
const { BroadcastChannel, setInterval, setTimeout } = globalThis;
globalThis.BroadcastChannel = undefined;
globalThis.setInterval = (...args) => setInterval(...args).unref();
globalThis.setTimeout = (run, ms, ...args) => {
  const timer = setTimeout(run, ms, ...args);
  return ms > 2000 ? timer.unref() : timer; // a message that goes away by itself
};
const { answerAll, dialogs, toasts } = await import('../src/session/bridge.js');
const { openAccount, problemAction, switchVault, whyNoKeyring } = await import('../src/session/vaults.js');
const { laterCopy } = await import('../src/session/damaged.js');
const { keyringScope } = await import('../src/session/passwords.js');
const memory = await import('../src/session/memory.js');
const { createDropboxBackend } = await import('../src/core/backend.js');
const { createKeyring, serializeKeyring, withNewPassword } = await import('../src/core/keyring.js');
const { VaultCipher, emptyVault, movedNoteText } = await import('../src/core/vault.js');
const { state } = await import('../src/session/store.js');
Object.assign(globalThis, { BroadcastChannel, setInterval });

const KEYRING = '/Secure Box Key Ring.json';
const VAULT = '/Secure Box Vault.json';
const auth = () => ({ provider: 'dropbox', accessToken: 'token', expiresAt: Date.now() + 4 * 3_600_000, driveGranted: true, identity: { email: 'you@example.com', sub: 'dbid:AAAyou' } });
const made = (async () => {
  const mine = await createKeyring('a password of mine');
  const other = await createKeyring('somebody else’s password');
  const cipher = await VaultCipher.create(mine.master);
  return { master: mine.master, cipher, keyring: serializeKeyring(mine.doc), doc: mine.doc, other: serializeKeyring(other.doc), vault: await cipher.seal(emptyVault()) };
})();
const shown = () => toasts.get().map((t) => [t.message, t.detail]);
/** Waits for Secure Box's next question, and answers it. Resolves with { title, message }. */
async function reply(value) {
  for (let turn = 0; !dialogs.get().length; turn++) {
    assert.ok(turn < 2000, `it asked nothing; the card is ${state.gate.panel}: ${state.gate.title || ''}`);
    await new Promise(setImmediate);
  }
  const { title, message } = dialogs.get().at(-1).props;
  answerAll(null, value);
  return { title, message };
}

let dropbox;
beforeEach(async () => {
  stored.clear();
  picked = null;
  for (const name of ['error', 'warn']) mock.method(console, name, () => {});
  toasts.set([]);
  dropbox = new StandInDropbox();
  mock.method(globalThis, 'fetch', dropbox.fetch);
  const { keyring, vault } = await made;
  dropbox.put(KEYRING, keyring);
  dropbox.put(VAULT, vault);
});
afterEach(() => mock.restoreAll());

/** Another vault is open, with the same key; Dropbox is signed in. */
async function anotherOpen() {
  const { master, doc, cipher } = await made;
  Object.assign(state, {
    unlocked: true, provider: 'microsoft', backend: { kind: 'cloud', readKeyring: async () => null }, identity: { email: 'you@example.com', sub: 'me' }, switching: null, auths: { dropbox: auth() },
    master, keyringDoc: doc, cipher, vault: emptyVault(), rev: '1', kids: {}, masters: new Map(), drafts: new Map(), pending: new Map(),
  });
}
/** Dropbox was signed in on the start page. */
const atTheGate = () => Object.assign(state, { unlocked: false, provider: 'dropbox', auth: auth(), auths: {}, identity: auth().identity, backend: createDropboxBackend(auth()), master: null, keyringDoc: null, loaded: null, vault: null, cipher: null, switching: null });

test('switching to a vault that can’t be read: which one, what’s wrong, what to do; the open one stays', async () => {
  const { keyring, vault } = await made;
  const reads = (path) => dropbox.routes('files/download').filter((c) => c.arg.path === path).length;
  for (const [what, change, words] of [
    ['its file cut off', () => dropbox.put(VAULT, vault.slice(0, 200)), 'Its file is damaged. To look for an earlier version of it, lock Secure Box, then open Dropbox.'],
    ['its file changed', () => dropbox.put(VAULT, vault.replace(/"ct":\s*"[^"]{8}/, (m) => m.slice(0, -8) + 'AAAAAAAA')), 'Its file is damaged. To look for an earlier version of it, lock Secure Box, then open Dropbox.'],
    ['a newer version’s', () => dropbox.put(VAULT, vault.replace(/"version":\s*\d+/, '"version": 99')), 'This vault was written by a newer version of Secure Box. Reload this page to get the newest Secure Box, then try again.'],
    ['its key ring cut off', () => dropbox.put(KEYRING, keyring.slice(0, 100)), 'Its key ring file is damaged. To look for a copy of it, or to restore a key ring backup, lock Secure Box, then open Dropbox.'],
    ['its key ring missing', () => dropbox.delete(KEYRING), 'Its key ring file (Secure Box Key Ring.json) is missing. Restore it from “Deleted files” in your Dropbox, then try again. To use a key ring backup instead, lock Secure Box, then open Dropbox.'],
  ]) {
    dropbox.put(KEYRING, keyring);
    dropbox.put(VAULT, vault);
    change();
    dropbox.calls.length = 0;
    toasts.set([]);
    await anotherOpen();
    await switchVault('dropbox');
    assert.deepEqual(shown(), [['Couldn’t open your Dropbox vault', words]], what);
    assert.deepEqual([state.provider, state.switching, state.unlocked], ['microsoft', null, true], what);
    if (/damaged/.test(words)) assert.equal(reads(/key ring/.test(words) ? KEYRING : VAULT), 3, `${what}: read again, twice, before it says so`);
  }
});

test('a download cut off once isn’t a damaged vault: it’s read again, and opens', async () => {
  const { keyring, vault } = await made;
  for (const [path, whole] of [[VAULT, vault], [KEYRING, keyring]]) {
    dropbox.put(path, whole.slice(0, 150));
    await anotherOpen();
    const answer = dropbox.fetch;
    let first = true;
    globalThis.fetch.mock.mockImplementation(async (url, init) => {
      const res = await answer(url, init);
      if (first && String(init?.headers?.['Dropbox-API-Arg'] || '').includes(path.slice(1))) {
        first = false;
        dropbox.put(path, whole);
      }
      return res;
    });
    toasts.set([]);
    await switchVault('dropbox');
    assert.deepEqual(shown().map(([message]) => message), ['Opened your Dropbox vault'], path);
    assert.equal(state.provider, 'dropbox');
    globalThis.fetch.mock.mockImplementation(dropbox.fetch);
  }
});

test('a missing key ring: an earlier version of it is offered, put back, and the vault asks for its password', async () => {
  const { keyring } = await made;
  dropbox.delete(KEYRING);
  atTheGate();
  let opening = openAccount();
  const asked = await reply(false);
  assert.equal(asked.title, 'Key ring not found');
  assert.match(asked.message, /^Your vault is in your Dropbox, but its key ring \(the file your master password opens\) is missing\. Dropbox keeps earlier versions of it: Secure Box found one that can be read, saved on /);
  await opening;
  assert.deepEqual([state.gate.panel, state.gate.declined], ['missing-keyring', true]);
  opening = openAccount();
  await reply(true);
  await opening;
  assert.equal(dropbox.text(KEYRING), keyring);
  assert.equal(state.gate.panel, 'unlock');
  assert.match(shown()[0][0], /^Your key ring is back as it was on .+\. Unlock with the master password it had then\.$/);
});

test('a vault with another vault’s key ring: its own is found among the earlier versions and put back', async () => {
  const { keyring, other } = await made;
  dropbox.put(KEYRING, other);
  atTheGate();
  let opening = openAccount();
  const asked = await reply(false);
  assert.equal(asked.title, 'Your vault has another vault’s key ring');
  assert.match(asked.message, /^Your vault is in your Dropbox, but the key ring beside it \(the file your master password opens\) is another vault’s, so it can’t open this one\. Dropbox keeps earlier versions of it: Secure Box found the right one, saved on /);
  await opening;
  assert.deepEqual([state.gate.panel, state.gate.title, state.gate.action, state.gate.again], ['problem', asked.title, 'keyring-restore', true]);
  assert.match(state.gate.message, /so it can’t open this one\. Choose Try again to be offered a copy again, or restore a key ring backup\. A key ring backup /);
  assert.equal(dropbox.text(KEYRING), other, 'nothing is changed until you say so');
  opening = openAccount();
  await reply(true);
  await opening;
  assert.equal(dropbox.text(KEYRING), keyring);
  assert.equal(state.gate.panel, 'unlock');
  assert.match(shown()[0][0], /^Your key ring is back as it was on /);

  // None left: only a key ring backup helps, and the card says so.
  dropbox.put(KEYRING, other);
  dropbox.history.clear();
  atTheGate();
  await openAccount();
  assert.match(state.gate.message, /so it can’t open this one\. Secure Box found no copy of the right one\. A key ring backup /);

  // Chosen from another vault, it says what's wrong and where it's put right.
  await anotherOpen();
  toasts.set([]);
  await switchVault('dropbox');
  assert.equal(state.provider, 'microsoft', 'the open vault stays');
  assert.deepEqual(shown(), [['Couldn’t open your Dropbox vault', 'The key ring beside it is another vault’s, so it can’t open this one. To look for the right one, or to restore a key ring backup, lock Secure Box, then open Dropbox.']]);
});

test('of two copies of a key ring, the later one: a password changed since isn’t undone', async () => {
  const { doc, master } = await made;
  const changed = await withNewPassword(doc, master, 'a new password of mine');
  const [older, newer] = [{ here: true, text: serializeKeyring(doc) }, { at: 1, text: serializeKeyring(changed) }];
  assert.equal(laterCopy(older, newer), newer);
  assert.equal(laterCopy(newer, older), newer);
  assert.equal(laterCopy(older, null), older);
  assert.equal(laterCopy(null, newer), newer);
  assert.equal(laterCopy(null, null), null);
  const same = { at: 1, text: older.text };
  assert.equal(laterCopy(older, same), older, 'the one at hand when they’re the same');
});

test('a missing key ring with no copy left: a key ring backup takes its place, but not another vault’s', async () => {
  const { keyring, other } = await made;
  dropbox.delete(KEYRING);
  dropbox.history.clear();
  atTheGate();
  await openAccount();
  assert.deepEqual([state.gate.panel, state.gate.declined], ['missing-keyring', false]);
  const newer = JSON.stringify({ ...JSON.parse(keyring), version: 2 });
  for (const [name, text, words] of [
    ['notes.txt', 'nothing of the kind', '“notes.txt” isn’t a Secure Box key ring backup. It’s the .json file saved with ⋯ → Key ring backup.'],
    ['cut.json', keyring.slice(0, 200), '“cut.json” is a key ring backup, but it’s damaged, so it can’t be read. Choose another copy of it, if you have one.'],
    ['newer.json', newer, '“newer.json” was saved by a newer version of Secure Box. Reload this page to get the newest Secure Box, then try again.'],
    ['Secure Box Key Ring backup (x).json', other, '“Secure Box Key Ring backup (x).json” is the key ring of another vault, which has its own master key, so it can’t open this one.'],
  ]) {
    picked = new File([text], name);
    await problemAction('keyring-restore');
    assert.deepEqual([state.gate.panel, state.gate.title, state.gate.message, state.gate.again], ['problem', 'Key ring not found', words, true]);
    assert.equal(dropbox.text(KEYRING), undefined, 'nothing was put there');
  }
  picked = new File([keyring], 'Secure Box Key Ring backup (y).json');
  await problemAction(state.gate.action);
  assert.equal(dropbox.text(KEYRING), keyring);
  assert.equal(state.gate.panel, 'unlock');
  assert.deepEqual(shown().map(([message]) => message), ['Your key ring is back from “Secure Box Key Ring backup (y).json”. Unlock with the master password it had.']);
});

test('a new vault with the master password of another: why the place chosen has no key ring to give', async () => {
  const why = () => whyNoKeyring(createDropboxBackend(auth()), auth());
  dropbox.delete(KEYRING);
  assert.equal(await why(), 'Your vault is in Dropbox, but its key ring (the file your master password opens) is missing there. Open that vault first to put a copy back, or choose a key ring backup.');
  const at = new Date(2026, 11, 24, 12);
  const day = at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  for (const [to, where] of [['local', 'a device of yours'], ['microsoft', 'OneDrive'], ['dropbox', 'another Dropbox account']]) {
    dropbox.put(VAULT, movedNoteText(to, at));
    assert.equal(await why(), `Your vault isn’t in Dropbox any more: it was moved to ${where} on ${day}. Choose the place it’s in now, or a key ring backup.`);
  }
  dropbox.delete(VAULT);
  assert.equal(await why(), 'There’s no Secure Box vault in Dropbox for you@example.com. If yours is in another Dropbox account, try again and sign in with that one.');
});

test('a damaged key ring that’s left as it is: the card has the “Try again” it speaks of', async () => {
  const { keyring } = await made;
  dropbox.put(KEYRING, keyring.slice(0, 100));
  atTheGate();
  const opening = openAccount();
  assert.equal((await reply(false)).title, 'Your key ring file is damaged');
  await opening;
  assert.match(state.gate.message, /Choose Try again to be offered a copy again, or restore a key ring backup\./);
  assert.deepEqual([state.gate.panel, state.gate.action, state.gate.again], ['problem', 'keyring-restore', true]);
});

test('changing the master password or the kit: which vaults it’s for, now and later, and which have their own', async () => {
  await anotherOpen();
  const { doc } = await made;
  const you = { email: 'you@example.com', sub: 'me' };
  state.config = { dropboxAppKey: 'app-key', microsoftClientId: 'app-id' };
  state.kids = { microsoft: doc.kid };
  assert.equal(await keyringScope(), 'It changes for your OneDrive vault.');
  // Not opened since unlocking, but this browser remembers whose key each vault had.
  memory.saveHint(you.email, 'dropbox');
  assert.equal(await keyringScope(), 'It changes for your OneDrive vault.', 'nothing known of that account’s vault');
  memory.rememberCloudVault('dropbox', you, doc.kid);
  memory.rememberDeviceChoice({ kid: doc.kid, where: 'folder' });
  assert.equal(await keyringScope(), 'It changes for your OneDrive vault. Your Dropbox vault and the one on this device keep the previous one until you switch to them: do that before you lock Secure Box.');
  memory.rememberDeviceChoice({ kid: 'another', where: 'folder' });
  assert.equal(await keyringScope(), 'It changes for your OneDrive vault. Your Dropbox vault keeps the previous one until you switch to it: do that before you lock Secure Box. Your vault on this device has a master password of its own, which stays as it is.');
  state.kids = { microsoft: doc.kid, dropbox: 'yet another' };
  assert.equal(await keyringScope({ kit: true }), 'The new one is for your OneDrive vault. Your Dropbox vault and the one on this device have Emergency Kits of their own, which stay as they are.');
  // Opened since unlocking: a cloud whose access lasts is in reach, one whose access is over isn't.
  memory.rememberDeviceChoice(null);
  state.kids = { microsoft: doc.kid, dropbox: doc.kid };
  const dropboxAuth = { provider: 'dropbox', accessToken: 'token', expiresAt: Date.now() + 3_600_000 };
  state.auths = { ...state.auths, dropbox: dropboxAuth };
  assert.equal(await keyringScope(), 'It changes for your OneDrive and Dropbox vaults.');
  dropboxAuth.expiresAt = Date.now() - 1000;
  assert.equal(await keyringScope(), 'It changes for your OneDrive vault. Your Dropbox vault keeps the previous one until you switch to it: do that before you lock Secure Box.');
  dropboxAuth.refreshToken = 'renews it'; // Microsoft's: renewed without asking
  assert.equal(await keyringScope(), 'It changes for your OneDrive and Dropbox vaults.');
  delete state.auths.dropbox;
});
