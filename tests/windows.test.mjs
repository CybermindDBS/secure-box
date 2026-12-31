// Several Secure Box windows in one browser, each with a vault of its own (session/windows.js,
// memory.js, vaults.js): after a reload or a lock a window comes back to the vault it had, not to
// another window's, and a wrong master password names the vault it's asked for.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, beforeEach, mock, test } from 'node:test';
import './like-chrome.mjs';

// Vite gives a worker's address for "?worker&url"; here nothing runs in one.
registerHooks({ resolve: (name, context, next) => (name.endsWith('?worker&url') ? { url: 'data:text/javascript,export default ""', shortCircuit: true } : next(name, context)) });

// The session's modules look at the page as they load.
globalThis.location = new URL('https://box.test/');
globalThis.history = { state: null, replaceState() {}, pushState() {} };
const storage = () => {
  const kept = new Map();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k), clear: () => kept.clear() };
};
globalThis.localStorage = storage(); // the browser's: every window's
globalThis.sessionStorage = storage(); // this window's own
globalThis.document = { addEventListener() {}, removeEventListener() {}, hasFocus: () => true, visibilityState: 'visible', querySelector: () => null, querySelectorAll: () => [] };
globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: false, addEventListener() {} }), isSecureContext: true });
// What they leave running (a channel to other windows, a clock) would keep this process going.
const { BroadcastChannel, setInterval } = globalThis;
globalThis.BroadcastChannel = class extends BroadcastChannel {
  constructor(name) {
    super(name);
    this.unref();
    channelName = name;
  }
};
let channelName = '';
globalThis.setInterval = (...args) => setInterval(...args).unref();
const memory = await import('../src/session/memory.js');
const { requestSession } = await import('../src/session/windows.js');
const { recover, signIn, unlock } = await import('../src/session/vaults.js');
const { placeRows } = await import('../src/session/places.js');
const { createKeyring, withNewPassword } = await import('../src/core/keyring.js');
const { state } = await import('../src/session/store.js');
Object.assign(globalThis, { setInterval });

/** Another window with a vault open: answers a request for its session, as windows.js does. */
const others = [];
function anotherWindow(provider) {
  const channel = new globalThis.BroadcastChannel(channelName);
  channel.onmessage = ({ data }) => {
    if (data.type !== 'request') return;
    const auth = provider === 'local' ? null : { provider, accessToken: 'token', expiresAt: Date.now() + 3_600_000, identity: { sub: provider } };
    channel.postMessage({ type: 'offer', id: data.id, session: { vault: { provider }, auth, master: { kid: `${provider}’s key`, key: new Uint8Array(32) }, unlockedAt: Date.now() } });
  };
  others.push(channel);
}
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  for (const channel of others.splice(0)) channel.close();
  for (const name of ['error', 'warn']) mock.method(console, name, () => {});
});
after(() => others.forEach((channel) => channel.close()));

test('a window comes back to the vault it had, a new one to the one used last in this browser', () => {
  assert.equal(memory.lastProvider(), null);
  memory.rememberProvider('microsoft'); // here
  localStorage.setItem('secure-box.provider', 'local'); // then in another window
  assert.equal(memory.lastProvider(), 'microsoft');
  sessionStorage.clear(); // a new window
  assert.equal(memory.lastProvider(), 'local');
  memory.rememberProvider('dropbox');
  assert.deepEqual([memory.windowProvider(), localStorage.getItem('secure-box.provider')], ['dropbox', 'dropbox']);
  // Its vault was moved by another window, which has it open in its new place: there it goes.
  localStorage.setItem('secure-box.provider', 'local');
  memory.forgetWindowProvider();
  assert.equal(memory.lastProvider(), 'local');
  sessionStorage.setItem('secure-box.provider', 'something else');
  assert.equal(memory.lastProvider(), 'local');
});

test('a sign-in given up at the cloud’s page forgets neither the place used last nor its account', async () => {
  const went = [];
  location.assign = (url) => went.push(new URL(url).searchParams);
  state.config = { googleClientId: 'g', microsoftClientId: 'm', dropboxAppKey: 'd' };
  memory.rememberProvider('microsoft');
  memory.saveHint('me@example.com', 'microsoft');
  const rows = () => placeRows().map((row) => [row.provider, row.account, row.last]);
  const before = rows();
  assert.deepEqual(before.find(([, , last]) => last), ['microsoft', 'me@example.com', true]);
  for (const [prompt, provider] of [['select_account', 'microsoft'], ['', 'google'], ['select_account', 'dropbox']]) {
    await signIn(prompt, provider); // off to that page; opened anew, or back with “cancelled”, it all looks as before
    assert.equal(state.provider, provider);
    assert.deepEqual(rows(), before, provider);
  }
  await signIn('', 'microsoft');
  assert.deepEqual(went.map((asked) => asked.get('login_hint')), [null, null, null, 'me@example.com']); // another account: Microsoft isn't told the last one
  state.provider = null;
});

test('told to forget a folder: no place counts as the one used last, in this window or a new one', () => {
  memory.rememberProvider('local');
  assert.deepEqual([memory.lastProvider(), memory.windowProvider()], ['local', 'local']);
  memory.forgetWindowProvider();
  assert.deepEqual([memory.lastProvider(), memory.windowProvider()], ['local', null], 'only this window: the browser still knows');
  memory.rememberProvider('local');
  memory.forgetProvider();
  assert.deepEqual([memory.lastProvider(), memory.windowProvider()], [null, null]);
});

test('a vault that missed a new master password: it says which one it still has, and how it gets the new one', async () => {
  const { doc, master } = await createKeyring('the previous password');
  const changed = await withNewPassword(doc, master, 'the new password, longer');
  Object.assign(state, { unlocked: false, provider: 'dropbox', keyringDoc: doc, gate: { panel: 'unlock' } });
  memory.rememberKeyring(doc.kid, doc.revision);
  await unlock('the new password, longer');
  assert.equal(state.gate.error, 'That master password is not correct.', 'this browser saw no change');
  memory.rememberKeyring(doc.kid, changed.revision, { passwordChanged: true });
  await unlock('the new password, longer');
  const day = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  assert.equal(state.gate.error, `This vault still has your previous master password: you changed it on ${day} in another vault. Enter the previous one. Then switch to that other vault once, and this one takes the new password too.`);
  // The newest copy: a wrong one is just wrong.
  state.keyringDoc = changed;
  await unlock('the previous password');
  assert.equal(state.gate.error, 'That master password is not correct.');
});

test('a window that had a vault joins only a window that has that one open', async () => {
  anotherWindow('local');
  assert.equal((await requestSession())?.vault.provider, 'local', 'a new window: any');
  assert.equal(await requestSession('microsoft', 150), null, 'not another vault’s');
  anotherWindow('microsoft');
  const session = await requestSession('microsoft');
  assert.deepEqual([session.vault.provider, session.master.kid], ['microsoft', 'microsoft’s key']);
});

test('a wrong master password or recovery key: which vault it’s for, when there’s more than one key', async () => {
  const { doc } = await createKeyring('the password of this vault');
  const { recovery } = await createKeyring('another vault’s password');
  const newPassword = 'a new sentence for this one 42';
  Object.assign(state, { unlocked: false, provider: 'microsoft', keyringDoc: doc, gate: { panel: 'unlock' } });
  memory.rememberCloudVault('microsoft', { email: 'you@example.com', sub: 'you' }, doc.kid);
  const say = async () => {
    await unlock('not this one');
    const password = state.gate.error;
    await recover({ key: recovery.text, password: newPassword, confirm: newPassword });
    return [password, state.gate.error];
  };
  assert.deepEqual(await say(), ['That master password is not correct.', 'This recovery key doesn’t open your vault. A newer Emergency Kit may have replaced it.']);
  memory.rememberDeviceChoice({ kid: 'fedcba9876543210', where: 'folder' }); // a vault with a key ring of its own
  assert.deepEqual(await say(), ['That isn’t the master password of your OneDrive vault.', 'This recovery key doesn’t open your OneDrive vault. It may be another vault’s, or a newer Emergency Kit may have replaced it.']);
  state.provider = 'local';
  assert.equal((await say())[0], 'That isn’t the master password of your vault on this device.');
});
