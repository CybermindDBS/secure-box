// Several vaults in one session (session/vaults.js, cloud.js, migrate.js): what's asked for in one
// is done in that one or not at all, also when another opens before it's done. Above all their key
// rings: each opens one vault, and another's in its place locks that vault for good. And of two
// copies of one key ring, a move or copy keeps the later one. Then a move or copy to a place that
// holds another vault, replaced by this one: also when it stops on the way, wherever that is.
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
globalThis.document = { addEventListener() {}, removeEventListener() {}, hasFocus: () => true, visibilityState: 'visible', querySelector: () => null, querySelectorAll: () => [] };
globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: false, addEventListener() {} }), isSecureContext: true });
// What they leave running (a channel to other windows, a clock) would keep this process going.
const { BroadcastChannel, setInterval, setTimeout } = globalThis;
globalThis.BroadcastChannel = undefined;
globalThis.setInterval = (...args) => setInterval(...args).unref();
globalThis.setTimeout = (run, ms, ...args) => {
  const timer = setTimeout(run, ms, ...args);
  return ms > 2000 ? timer.unref() : timer; // a message that goes away by itself
};
const { answerAll, dialogs, toasts } = await import('../src/session/bridge.js');
const { commit, connected, inTurn, reconnectNow, refreshQuietly } = await import('../src/session/cloud.js');
const { recoverWith } = await import('../src/session/gone.js');
const { dropCopies, openCopy, openTheirs, reconnect, spaceFor, transfer } = await import('../src/session/migrate.js');
const { changePassword, keyringScope, newEmergencyKit } = await import('../src/session/passwords.js');
const { enterVault, freshenOpenKeyring, spreadKeyring, switchVault } = await import('../src/session/vaults.js');
const { createDropboxBackend } = await import('../src/core/backend.js');
const { createKeyring, isNewer, parseKeyring, serializeKeyring, trustedRevision, unlockWithPassword, verifyRevision, withNewPassword } = await import('../src/core/keyring.js');
const { createPieceWriter, encryptFile, layout } = await import('../src/core/fileformat.js');
const { createLocalBackend } = await import('../src/core/localstore.js');
const { lookAt } = await import('../src/core/transfer.js');
const { VaultCipher, applyChange, emptyVault, makeFileEntry, makeItem, movedNoteText, parseEnvelope } = await import('../src/core/vault.js');
const { state } = await import('../src/session/store.js');
Object.assign(globalThis, { BroadcastChannel, setInterval });

const KEYRING = '/Secure Box Key Ring.json';
const VAULT = '/Secure Box Vault.json';
const DAY = 86_400_000;

/** A vault with a master key of its own, its key ring changed `changes` times. */
async function vaultOf(password, changes = 0) {
  let { doc, master } = await createKeyring(password);
  for (let i = 0; i < changes; i++) doc = await withNewPassword(doc, master, password);
  return { doc, master, cipher: await VaultCipher.create(master), keyring: serializeKeyring(doc) };
}
const both = Promise.all([vaultOf('the first vault’s password'), vaultOf('the second vault’s password', 5)]); // the second one's revision is higher

/** A cloud that holds one vault. `wait`: what its next key ring reads wait for. */
async function placeWith({ keyring, cipher }, provider) {
  const place = {
    kind: 'cloud', provider, identity: { sub: provider, email: '' }, wait: null, keyring, saved: [],
    text: await cipher.seal(emptyVault()), rev: 1,
    tokenExpiresAt: () => Date.now() + DAY,
    async readKeyring() {
      await place.wait;
      return place.keyring;
    },
    async saveKeyring(text) {
      place.keyring = text;
    },
    async putKeyring(text) {
      place.keyring = text;
    },
    load: async () => ({ keyring: place.keyring, vault: { text: place.text, rev: String(place.rev) } }),
    vaultRevision: async () => String(place.rev),
    readVault: async () => ({ text: place.text, rev: String(place.rev) }),
    async writeVault(text) {
      place.text = text;
      return String(++place.rev);
    },
    listBlobs: async () => new Map(),
    absent: async () => [],
    storage: async () => null,
    readRange: async () => null,
    openUpload: async () => null,
    there: () => cipher.open(parseEnvelope(place.text)),
  };
  return place;
}
/** Opens `vault` (at `place`) as the first one of a session. */
async function open(vault, place) {
  Object.assign(state, {
    unlocked: true, provider: place.provider, backend: place, identity: place.identity, auth: null, auths: {}, switching: null, moving: '',
    master: vault.master, keyringDoc: parseKeyring(vault.keyring), cipher: vault.cipher, vault: emptyVault(), rev: String(place.rev), kids: {}, drafts: new Map(), pending: new Map(), loaded: null,
  });
  await verifyRevision(state.keyringDoc, vault.master);
  state.masters = new Map([[vault.master.kid, { master: vault.master, keyringDoc: state.keyringDoc }]]);
}
/** What the switch to another vault does last (vaults.js switchVault), once it's loaded and open. */
async function enter(vault, place) {
  const keyringDoc = parseKeyring(vault.keyring);
  await verifyRevision(keyringDoc, vault.master);
  const contents = await place.there();
  await inTurn(() => {
    state.visit++;
    enterVault({ provider: place.provider, backend: place, auth: null, keyringDoc, cipher: vault.cipher, vault: contents, rev: String(place.rev), master: vault.master });
  });
}
const held = () => {
  let release;
  const wait = new Promise((resolve) => (release = resolve));
  return { wait, release };
};
const soon = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits for Secure Box's next question, and answers it. */
async function reply(value) {
  for (let turn = 0; !dialogs.get().length; turn++) {
    assert.ok(turn < 2000, 'it asked nothing');
    await new Promise(setImmediate);
  }
  const { kind, props } = dialogs.get().at(-1);
  answerAll(null, value);
  return { kind, ...props };
}
const said = () => toasts.get().map((t) => [t.message, t.detail]);

beforeEach(() => {
  stored.clear();
  toasts.set([]);
  for (const name of ['error', 'warn']) mock.method(console, name, () => {});
});
afterEach(() => mock.restoreAll());

// ---------------------------------------------------------------------------
// Key rings
// ---------------------------------------------------------------------------
test('another vault’s key ring is never newer than a vault’s own, whatever its revision', async () => {
  const [first, second] = await both;
  assert.ok(trustedRevision(second.doc) > trustedRevision(first.doc));
  assert.equal(isNewer(second.doc, first.doc), false);
  assert.equal(isNewer(first.doc, second.doc), false);
  assert.equal(isNewer(first.doc, null), true);
});

test('another vault opens while the first one’s key ring copies are compared: each keeps its own', async () => {
  const [first, second] = await both;
  const [a, b] = [await placeWith(first, 'dropbox'), await placeWith(second, 'microsoft')];
  await open(first, a);
  const { wait, release } = held();
  a.wait = wait;
  const spreading = spreadKeyring(); // as an unlock does, in the background
  await soon();
  await enter(second, b);
  release();
  await spreading;
  assert.equal(a.keyring, first.keyring, 'the first vault’s key ring stays as it was');
  assert.equal(b.keyring, second.keyring);
  assert.equal(state.keyringDoc.kid, second.doc.kid);
  assert.equal(state.master, second.master);
  const kept = state.masters.get(first.doc.kid);
  assert.deepEqual([kept.master, kept.keyringDoc.kid], [first.master, first.doc.kid], 'and switching back opens it');
});

test('the same for a look at the open vault’s key ring: the other vault’s isn’t replaced by it', async () => {
  const [first, second] = await both;
  const newer = serializeKeyring(await withNewPassword(first.doc, first.master, 'changed on another device', { after: 9 }));
  const [a, b] = [await placeWith({ ...first, keyring: newer }, 'dropbox'), await placeWith(second, 'microsoft')];
  await open(first, a);
  const { wait, release } = held();
  a.wait = wait;
  const looking = freshenOpenKeyring();
  await soon();
  await enter(second, b);
  release();
  assert.equal((await looking).kid, first.doc.kid, 'it answers for the vault it was asked about');
  assert.equal(state.keyringDoc.kid, second.doc.kid);
  assert.equal(state.masters.get(first.doc.kid).keyringDoc.revision, 10, 'its newer copy is known now');
});

test('a new Emergency Kit goes into the vault it was asked for in, also when another opens meanwhile', async () => {
  const [first, second] = await both;
  const [a, b] = [await placeWith(first, 'dropbox'), await placeWith(second, 'microsoft')];
  await open(first, a);
  const { wait, release } = held();
  a.wait = wait;
  const making = newEmergencyKit();
  assert.equal((await reply(true)).title, 'Make a new Emergency Kit?');
  await soon();
  await enter(second, b);
  release();
  assert.equal((await reply(true)).kind, 'kit');
  await making;
  assert.equal(b.keyring, second.keyring, 'the second vault’s key ring is untouched');
  assert.equal(state.keyringDoc.kid, second.doc.kid);
  const changed = parseKeyring(a.keyring);
  assert.deepEqual([changed.kid, changed.recovery.id === first.doc.recovery.id], [first.doc.kid, false]);
  assert.equal(state.masters.get(first.doc.kid).keyringDoc.revision, changed.revision);
});

/** `vault` open from OneDrive (a stand-in), and the same key ring's vault in Dropbox, signed in this session. */
async function openWithDropbox(vault) {
  const dropbox = new StandInDropbox();
  dropbox.put(KEYRING, vault.keyring);
  dropbox.put(VAULT, await vault.cipher.seal(emptyVault()));
  const answers = { fetch: dropbox.fetch };
  mock.method(globalThis, 'fetch', (...args) => answers.fetch(...args));
  const a = await placeWith(vault, 'microsoft');
  await open(vault, a);
  const { kid } = vault.master;
  const auth = { provider: 'dropbox', accessToken: 'token', expiresAt: Date.now() + 4 * 3_600_000, driveGranted: true, identity: { email: 'you@example.com', sub: 'dbid:AAAyou' } };
  Object.assign(state, { auths: { dropbox: auth }, kids: { microsoft: kid, dropbox: kid }, config: { dropboxAppKey: 'app-key', microsoftClientId: 'app-id' } });
  return { a, dropbox, auth, answers, ringThere: () => parseKeyring(dropbox.text(KEYRING)) };
}
const FIRST = 'the first vault’s password';
const NEXT = 'a new one, four words long';
const NOT_THERE = 'Secure Box couldn’t reach it just now. Switch to it before you lock, and it takes the new one.';

test('a new master password goes to the other vaults in reach; one that can’t be reached is named, and takes it once you switch to it', async () => {
  const [first] = await both;
  const { a, dropbox, auth, answers, ringThere } = await openWithDropbox(first);
  assert.equal(await keyringScope(), 'It changes for your OneDrive and Dropbox vaults.');
  assert.equal(await changePassword({ current: FIRST, next: NEXT, confirm: NEXT }), '');
  assert.deepEqual(said(), [['Master password changed', '']]);
  assert.deepEqual([parseKeyring(a.keyring).revision, ringThere().revision], [state.keyringDoc.revision, state.keyringDoc.revision]);
  await assert.doesNotReject(unlockWithPassword(ringThere(), NEXT));

  // Dropbox's access is over: it can't be asked.
  toasts.set([]);
  auth.expiresAt = Date.now() - 1000;
  const before = ringThere().revision;
  assert.equal(await changePassword({ current: NEXT, next: `${NEXT} again`, confirm: `${NEXT} again` }), '');
  assert.deepEqual(said(), [['Master password changed', ''], ['Your Dropbox vault still has the previous master password', NOT_THERE]]);
  assert.equal(ringThere().revision, before);

  // It lasts, but Dropbox doesn't answer: it isn't waited for any longer than 15 s.
  toasts.set([]);
  auth.expiresAt = Date.now() + 3_600_000;
  answers.fetch = () => new Promise(() => {});
  // (The clock that's waited for keeps this process going, or Node 22 ends the test there. The others needn't.)
  const timers = mock.method(globalThis, 'setTimeout', (run, ms, ...args) => (ms === 15_000 ? setTimeout(run, 5, ...args) : setTimeout(run, ms, ...args).unref()));
  assert.equal(await changePassword({ current: `${NEXT} again`, next: NEXT, confirm: NEXT }), '');
  timers.mock.restore();
  assert.equal(said().at(-1)[0], 'Your Dropbox vault still has the previous master password');

  // Switching to it: it opens without a question, and has the new one then.
  answers.fetch = dropbox.fetch;
  await switchVault('dropbox');
  assert.deepEqual([state.provider, dialogs.get()], ['dropbox', []]);
  assert.equal(ringThere().revision, state.keyringDoc.revision);
  await assert.doesNotReject(unlockWithPassword(ringThere(), NEXT));
});

test('unlocked with the previous master password where a change didn’t arrive: switching to the vault it was made in brings it here too', async () => {
  const [first] = await both;
  const { a, dropbox, auth, ringThere } = await openWithDropbox(first);
  const changed = await withNewPassword(first.doc, first.master, NEXT);
  a.keyring = serializeKeyring(changed);
  // Dropbox's vault is the open one now, with the older copy.
  Object.assign(state, { provider: 'dropbox', backend: createDropboxBackend(auth), identity: auth.identity, auth, rev: '' });
  await state.backend.load();
  assert.equal(state.keyringDoc.revision, first.doc.revision);
  const answer = mock.method(globalThis, 'fetch', dropbox.fetch);
  await spreadKeyring(); // as an unlock does: OneDrive isn't signed in yet, so nothing to learn from
  assert.equal(ringThere().revision, first.doc.revision);
  // What switching to OneDrive does with the key ring there, newer than this session's.
  await enter({ ...first, keyring: a.keyring }, a);
  state.masters.set(first.master.kid, { master: first.master, keyringDoc: state.keyringDoc });
  await spreadKeyring(a);
  assert.equal(ringThere().revision, changed.revision);
  await assert.doesNotReject(unlockWithPassword(ringThere(), NEXT));
  answer.mock.restore();
});

test('a new Emergency Kit: a vault that can’t be reached is named; one that moved away isn’t', async () => {
  const [first] = await both;
  const { dropbox, auth, ringThere } = await openWithDropbox(first);
  auth.expiresAt = Date.now() - 1000;
  const making = newEmergencyKit();
  const asked = await reply(true);
  assert.match(asked.message, /The new one is for your OneDrive vault\. Your Dropbox vault keeps the previous one until you switch to it: do that before you lock Secure Box\./);
  assert.equal((await reply(true)).kind, 'kit');
  await making;
  assert.deepEqual(said(), [['New Emergency Kit ready: the old one no longer works', ''], ['Your Dropbox vault still has the previous Emergency Kit', NOT_THERE]]);
  assert.equal(ringThere().revision, first.doc.revision);

  // Its files are gone from Dropbox by now: nothing there has the previous one.
  toasts.set([]);
  auth.expiresAt = Date.now() + 3_600_000;
  for (const path of dropbox.paths()) dropbox.files.delete(path.toLowerCase());
  assert.equal(await changePassword({ current: FIRST, next: NEXT, confirm: NEXT }), '');
  assert.deepEqual([said(), dropbox.paths()], [[['Master password changed', '']], []]);
});

test('the vault moved away or was deleted on another device meanwhile: a new master password isn’t written there by itself', async () => {
  const [first] = await both;
  const { dropbox, auth } = await openWithDropbox(first);
  // Dropbox's is the open one.
  const backend = createDropboxBackend(auth);
  const { vault } = await backend.load();
  Object.assign(state, { provider: 'dropbox', backend, identity: auth.identity, auth, auths: {}, rev: vault.rev, vault: emptyVault() });
  dropbox.files.delete(KEYRING.toLowerCase());
  dropbox.put(VAULT, movedNoteText('local'));
  const words = { current: FIRST, next: NEXT, confirm: NEXT };
  const moved = changePassword(words);
  assert.equal((await reply(null)).title, 'Your vault was moved');
  assert.match(await moved, /^Not saved\. /);
  assert.deepEqual([dropbox.paths(), state.keyringDoc.revision], [[VAULT], first.doc.revision], 'no key ring beside the note');

  // Deleted, not moved: it asks as well, and once it's saved again the change goes through.
  dropbox.files.clear();
  const again = changePassword(words);
  for (let turn = 0; !dialogs.get().length && turn < 200; turn++) await soon();
  assert.equal(dialogs.get().at(-1).props.title, 'Your vault was deleted from Dropbox');
  assert.deepEqual(dropbox.paths(), []);
  await recoverWith('again');
  answerAll(null, 'back');
  assert.equal(await again, '');
  assert.deepEqual(dropbox.paths(), [KEYRING, VAULT]);
  await assert.doesNotReject(unlockWithPassword(parseKeyring(dropbox.text(KEYRING)), NEXT));
});

test('another vault has taken the open one’s place: a new master password or Emergency Kit isn’t written over its key ring', async () => {
  const [first, second] = await both;
  const a = await placeWith(first, 'microsoft');
  await open(first, a);
  a.keyring = second.keyring; // deleted on another device, and a new vault made there
  assert.equal(await changePassword({ current: FIRST, next: NEXT, confirm: NEXT }), 'Not saved. Another vault has taken this one’s place. Lock Secure Box, then unlock the new one with its master password.');
  const making = newEmergencyKit();
  await reply(true);
  await making;
  assert.deepEqual(said().at(-1), ['Couldn’t make a new Emergency Kit', 'Another vault has taken this one’s place. Lock Secure Box, then unlock the new one with its master password.']);
  assert.equal(a.keyring, second.keyring);
  assert.equal(state.keyringDoc.revision, first.doc.revision);
});

test('copying into a place whose master password was changed later keeps that one, here too', async () => {
  const [first] = await both;
  const dropbox = new StandInDropbox();
  mock.method(globalThis, 'fetch', dropbox.fetch);
  const later = await withNewPassword(first.doc, first.master, 'changed on another device');
  dropbox.put(KEYRING, serializeKeyring(later));
  dropbox.put(VAULT, await first.cipher.seal(emptyVault()));
  const auth = { provider: 'dropbox', accessToken: 'token', expiresAt: Date.now() + 4 * 3_600_000, driveGranted: true, identity: { email: 'you@example.com', sub: 'dbid:AAAyou' } };
  for (const mode of ['copy', 'move']) {
    const a = await placeWith(first, 'microsoft');
    a.removeAll = async () => {};
    a.retire = async () => {};
    await open(first, a);
    const backend = createDropboxBackend(auth);
    const look = lookAt(await backend.load(), first.master.kid);
    assert.equal(look.kind, 'same');
    await transfer({ dest: { provider: 'dropbox', backend, auth, label: 'Dropbox', where: null }, look, there: emptyVault(), compare: null, their: null }, { mode });
    const there = parseKeyring(dropbox.text(KEYRING));
    assert.equal(there.revision, later.revision, `${mode}: the later one stays there`);
    await assert.doesNotReject(unlockWithPassword(there, 'changed on another device'));
    assert.equal(state.keyringDoc.revision, later.revision, `${mode}: and is this vault’s now`);
    if (mode === 'copy') assert.equal(parseKeyring(a.keyring).revision, later.revision, 'also where this vault is kept');
  }
});

test('the master password was changed on another device just before a move or copy: the vault arrives with the new one', async () => {
  const [first] = await both;
  const later = await withNewPassword(first.doc, first.master, 'changed on another device');
  for (const mode of ['copy', 'move'])
    for (const kind of ['empty', 'same']) {
      const dropbox = new StandInDropbox();
      mock.method(globalThis, 'fetch', dropbox.fetch);
      if (kind === 'same') {
        dropbox.put(KEYRING, first.keyring);
        dropbox.put(VAULT, await first.cipher.seal(emptyVault()));
      }
      const a = await placeWith(first, 'microsoft');
      a.retire = async () => {};
      await open(first, a);
      a.keyring = serializeKeyring(later); // on the other device, since this one opened it
      const backend = createDropboxBackend(auth);
      const look = lookAt(await backend.load(), first.master.kid);
      assert.equal(look.kind, kind);
      await transfer({ dest: { provider: 'dropbox', backend, auth, label: 'Dropbox', where: null }, look, there: kind === 'same' ? emptyVault() : null, compare: null, their: null }, { mode });
      await assert.doesNotReject(unlockWithPassword(parseKeyring(dropbox.text(KEYRING)), 'changed on another device'), `${mode}, ${kind}`);
      assert.equal(state.keyringDoc.revision, later.revision, `${mode}, ${kind}: this window knows it too`);
    }
});

for (const from of ['dropbox', 'local'])
  test(`what's saved at the old place in the last moments of a move comes along, a new master password too (from ${from === 'local' ? 'a folder, in another window' : 'Dropbox, on another device'})`, async () => {
    const [first] = await both;
    const dropbox = new StandInDropbox();
    mock.method(globalThis, 'fetch', dropbox.fetch);
    const folders = { local: new MemDir('Vaults'), to: new MemDir('Documents') };
    const place = () => (from === 'local' ? createLocalBackend({ where: 'folder', handle: folders.local, kid: first.master.kid, existing: true }) : createDropboxBackend(auth));
    const contents = await keepAt(from === 'local' ? createLocalBackend({ where: 'folder', handle: folders.local }) : place(), first, NAMES);
    const source = place();
    const loaded = await source.load();
    await open(first, source);
    Object.assign(state, { provider: from, auth: from === 'local' ? null : auth, vault: contents, rev: loaded.vault.rev });

    // The other one: a file uploaded, a password saved, and the master password changed, once the move is about to clear the old place.
    const other = place();
    await other.load();
    const late = await addFile(other, 'late.txt', 3000);
    const later = await withNewPassword(first.doc, first.master, 'changed in the last moments');
    const more = await first.cipher.seal(applyChange(contents, { op: 'batch', changes: [{ op: 'file-put', file: late }, { op: 'put', item: makeItem({ title: 'Saved in the last moments' }) }] }));
    let cleared = 0;
    for (const name of ['retire', 'removeAll']) {
      const real = source[name]?.bind(source);
      if (real)
        source[name] = async (...args) => {
          if (!cleared++) {
            await other.writeVault(more, loaded.vault.rev);
            await other.putKeyring(serializeKeyring(later), first.master.kid);
          }
          return real(...args);
        };
    }
    const backend = createLocalBackend({ where: 'folder', handle: folders.to });
    const plan = { dest: { provider: 'local', backend, auth: null, label: 'Documents', where: 'folder' }, look: lookAt(await backend.load(), first.master.kid), there: null, compare: null, their: null };
    const result = await transfer(plan, { mode: 'move' });
    assert.equal(result.leftover, null);
    assert.ok(cleared > 1, 'it looked again');
    const fresh = createLocalBackend({ where: 'folder', handle: folders.to, kid: first.master.kid, existing: true });
    const { keyring, vault } = await fresh.load();
    const arrived = await first.cipher.open(parseEnvelope(vault.text));
    const copies = await fresh.listBlobs();
    assert.deepEqual(arrived.files.filter((f) => copies.has(f.blob)).map((f) => f.name).sort(), [...NAMES, 'late.txt'].sort());
    assert.deepEqual(arrived.items.map((it) => it.title), ['Saved in the last moments']);
    assert.deepEqual([state.vault.items.length, state.vault.files.length, result.contents.items, result.contents.files], [1, 6, 1, 6], 'also in this window, and in what it says');
    await assert.doesNotReject(unlockWithPassword(parseKeyring(keyring), 'changed in the last moments'));
    // The old place is cleared: Dropbox keeps the note.
    if (from === 'local') assert.deepEqual([...folders.local.children.keys()], []);
    else assert.deepEqual([dropbox.paths(), JSON.parse(dropbox.text(VAULT)).to], [[VAULT], 'local']);
  });

test('a move’s old place keeps changing, was deleted meanwhile, or can’t be cleared at once: it says so, or is just cleared', async () => {
  const [first] = await both;
  for (const now of ['changing', 'deleted', 'stops']) {
    const dropbox = new StandInDropbox();
    mock.method(globalThis, 'fetch', dropbox.fetch);
    const contents = await keepAt(createDropboxBackend(auth), first, NAMES);
    const source = createDropboxBackend(auth);
    const loaded = await source.load();
    await open(first, source);
    Object.assign(state, { provider: 'dropbox', auth, vault: contents, rev: loaded.vault.rev });
    const retire = source.retire.bind(source);
    let change = true;
    source.retire = async (...args) => {
      if (change && now === 'deleted') dropbox.delete(VAULT);
      else if (change && now === 'stops') dropbox.next('files/delete_v2', { status: 409, error: { '.tag': 'other' } }); // once the note is there
      else if (change) dropbox.put(VAULT, await first.cipher.seal(contents));
      return retire(...args);
    };
    const backend = createLocalBackend({ where: 'folder', handle: new MemDir('Documents') });
    const plan = { dest: { provider: 'local', backend, auth: null, label: 'Documents', where: 'folder' }, look: lookAt(await backend.load(), first.master.kid), there: null, compare: null, their: null };
    const { leftover } = await transfer(plan, { mode: 'move' });
    if (now !== 'deleted') {
      if (now === 'changing') assert.match(leftover.message, /changed on another device/);
      assert.ok(leftover, now);
      assert.ok(dropbox.paths().includes(KEYRING), 'the key ring isn’t cleared');
      change = false;
      await leftover.retry();
    } else assert.equal(leftover, null);
    assert.deepEqual([dropbox.paths(), JSON.parse(dropbox.text(VAULT)).to, state.vault.files.length], [[VAULT], 'local', NAMES.length]);
  }
});

// ---------------------------------------------------------------------------
// Moving or copying over another vault
// ---------------------------------------------------------------------------
/** Encrypts a file into `backend` as an upload would; resolves with its vault entry. */
async function addFile(backend, name, size) {
  const id = crypto.randomUUID();
  const file = new File([crypto.getRandomValues(new Uint8Array(size))], name);
  const plan = layout({ size, thumbBytes: 0 });
  const send = await backend.openUpload({ name: id, size: plan.total });
  const writer = createPieceWriter({ total: plan.total, send, pieceSize: send.pieceSize });
  const meta = await encryptFile({ file, fileId: id, write: (b) => writer.write(b) });
  return makeFileEntry({ id, name, type: '', size, folder: null, blob: id, key: meta.key, chunk: meta.chunk, thumbBytes: 0 });
}
/** Puts `vault` with files called `names` at `backend`. Resolves with its contents. */
async function keepAt(backend, vault, names) {
  await backend.load();
  const files = [];
  for (const name of names) files.push(await addFile(backend, name, 3000));
  const contents = applyChange(emptyVault(), { op: 'batch', changes: files.map((file) => ({ op: 'file-put', file })) });
  await backend.create({ keyringText: vault.keyring, vaultText: await vault.cipher.seal(contents), kid: vault.master.kid });
  return contents;
}
const auth = { provider: 'dropbox', accessToken: 'token', expiresAt: Date.now() + DAY, driveGranted: true, identity: { email: 'you@example.com', sub: 'dbid:AAAyou' } };
const NAMES = ['one.txt', 'two.txt', 'three.txt', 'four.txt', 'five.txt'];
/**
 * The first vault open in a folder on this device, and the second one at the destination (`to`):
 * another folder, or Dropbox. Resolves with the plan the dialog has then, and what's looked at after.
 */
async function overAnother(to, { empty = false } = {}) {
  const [first, second] = await both;
  const from = createLocalBackend({ where: 'folder', handle: new MemDir('From') });
  const contents = await keepAt(from, first, NAMES);
  await open(first, from);
  Object.assign(state, { vault: contents, rev: (await from.load()).vault.rev });
  const folder = new MemDir('Documents');
  const dropbox = new StandInDropbox();
  mock.method(globalThis, 'fetch', dropbox.fetch);
  const place = (kid = null) => (to === 'local' ? createLocalBackend({ where: 'folder', handle: folder, kid, existing: Boolean(kid) }) : createDropboxBackend(auth));
  if (!empty) await keepAt(place(), second, ['theirs.txt']);
  const backend = place(empty ? null : second.master.kid);
  const look = lookAt(await backend.load(), first.master.kid);
  assert.equal(look.kind, empty ? 'empty' : 'other');
  // What the destination is asked for: the copies sent, and how often it was cleared.
  const asked = { sent: [], cleared: 0 };
  const { openUpload, removeAll } = backend;
  Object.assign(backend, {
    openUpload: (options) => (asked.sent.push(options.name), openUpload.call(backend, options)),
    removeAll: (...args) => (asked.cleared++, removeAll.apply(backend, args)),
  });
  const plan = { dest: { provider: to, backend, auth: to === 'local' ? null : auth, label: to, where: null }, look, there: null, compare: null, their: null };
  /** What's there now, read as anyone would: whose vault, and the files it opens with their copies. */
  const there = async () => {
    const fresh = place();
    const { keyring, vault } = await fresh.load();
    const copies = await fresh.listBlobs();
    if (!vault) return { keyring: Boolean(keyring), vault: null, copies: copies.size };
    assert.equal(parseKeyring(keyring).kid, first.master.kid);
    const files = (await first.cipher.open(parseEnvelope(vault.text))).files;
    return { keyring: true, vault: files.filter((f) => copies.has(f.blob)).map((f) => f.name).sort(), copies: copies.size };
  };
  return { plan, asked, there, folder, dropbox };
}
const WHOLE = { keyring: true, vault: [...NAMES].sort(), copies: NAMES.length };

test('a vault at the other place that can’t be opened: why, in plain words', async () => {
  const [first, second] = await both;
  const vaultText = await first.cipher.seal(emptyVault());
  const why = (keyring, text, kid = first.master.kid) => {
    const { kind, reason } = lookAt({ keyring, vault: text && { text, rev: '1' } }, kid);
    return kind === 'unreadable' ? reason : kind;
  };
  const changed = (text, fields) => JSON.stringify({ ...JSON.parse(text), ...fields });
  assert.equal(why(first.keyring, vaultText), 'same');
  assert.equal(why(first.keyring, vaultText.slice(0, 90)), 'its vault file is damaged');
  assert.equal(why(first.keyring, '{"some":"thing else"}'), 'its vault file is damaged');
  assert.equal(why(first.keyring.slice(0, 90), vaultText), 'its key ring file is damaged');
  assert.equal(why(first.keyring, changed(vaultText, { version: 99 })), 'a newer version of Secure Box wrote it');
  assert.equal(why(second.keyring, vaultText), 'the key ring beside it is another vault’s');
  assert.equal(why(null, vaultText, second.master.kid), 'its key ring is missing, and it was made with another master key');
});

test('a vault of the other place whose contents are damaged can’t be combined, only replaced', async () => {
  const { plan } = await overAnother('dropbox');
  const [, second] = await both;
  const env = plan.look.env;
  const spoiled = { ...env, ct: `${env.ct.slice(0, 40)}${env.ct[40] === 'A' ? 'B' : 'A'}${env.ct.slice(41)}` };
  await assert.rejects(openTheirs({ ...plan, look: { ...plan.look, env: spoiled } }, 'the second vault’s password'), /its vault file is damaged, so the two can’t be combined/);
  assert.equal((await openTheirs(plan, 'the second vault’s password')).their.master.kid, second.master.kid);
});

test('“Open the copy” opens it in the account it went to, not in the one used there before', async () => {
  const { plan, there, dropbox: theirs } = await overAnother('dropbox', { empty: true });
  const mine = new StandInDropbox({ email: 'other@example.com', account: 'dbid:AAAother' });
  mine.tokens = new Map([['another token', 'dbid:AAAother']]);
  const before = { ...plan.dest.auth, accessToken: 'another token', identity: { email: 'other@example.com', sub: 'dbid:AAAother' } };
  mock.method(globalThis, 'fetch', (url, init) => (/another token/.test(JSON.stringify(init?.headers || {})) ? mine : theirs).fetch(url, init));
  Object.assign(state, { auths: { dropbox: before }, config: { dropboxAppKey: 'app-key' } });
  await transfer(plan, { mode: 'copy' });
  assert.equal(state.provider, 'local', 'a copy leaves the open vault open');
  const { dropbox: account } = state.auths;
  assert.equal(account, before);
  await openCopy(plan);
  assert.deepEqual([state.provider, state.identity.email, state.vault.files.length, dialogs.get()], ['dropbox', 'you@example.com', NAMES.length, []]);
  assert.deepEqual([await there(), mine.calls.length], [WHOLE, 0]);
});

test('how much is copied, and whether it fits: with “Replace it”, everything, once the old vault is gone', () => {
  // The place has most of this vault's copies already, beside a big vault of its own.
  const plan = { all: 900, rest: 40, frees: 0, free: 100 };
  assert.deepEqual(spaceFor(plan, false), { need: 40, frees: 0, short: false });
  assert.deepEqual(spaceFor(plan, true), { need: 900, frees: 0, short: true }, 'a bin that counts gives nothing back');
  assert.deepEqual(spaceFor({ ...plan, frees: 850 }, true), { need: 900, frees: 850, short: false });
  assert.deepEqual(spaceFor({ ...plan, frees: 850, rest: 101 }, false), { need: 101, frees: 0, short: true }, 'combined, nothing goes');
  assert.equal(spaceFor({ ...plan, free: null }, true).short, false, 'a place that doesn’t say');
});

for (const to of ['local', 'dropbox']) {
  const place = to === 'local' ? 'on this device' : 'in Dropbox';
  test(`the vault ${place} is replaced by the open one, copied or moved`, async () => {
    for (const mode of ['copy', 'move']) {
      const { plan, asked, there } = await overAnother(to);
      const result = await transfer(plan, { mode, replace: true });
      assert.deepEqual([result.contents.files, result.combined, result.updated, result.ownKey, result.leftover], [5, false, false, false, null], mode);
      assert.deepEqual(await there(), WHOLE, mode);
      assert.equal(asked.cleared, 1);
      assert.equal(state.provider, mode === 'move' ? to : 'local');
      assert.equal(state.backend.kid ?? state.master.kid, (await both)[0].master.kid, 'known by its own key from now on');
    }
  });

  test(`replacing the one ${place}, stopped and tried again: it’s cleared once, and picks up where it stopped`, async () => {
    const { plan, asked, there } = await overAnother(to);
    const stop = new AbortController();
    await assert.rejects(transfer(plan, { mode: 'copy', replace: true, signal: stop.signal, onProgress: (p) => p.done && stop.abort() }), { name: 'AbortError' });
    assert.equal(plan.dest.cleared, true, 'the dialog says the vault that was there is gone');
    const { copies } = await there();
    assert.ok(copies > 0, 'some were made (in Dropbox, small ones go together)');
    asked.sent.length = 0;
    const result = await transfer(plan, { mode: 'copy', replace: true });
    assert.equal(asked.cleared, 1);
    assert.equal(asked.sent.length, NAMES.length - copies, 'the copies made before stayed');
    assert.deepEqual([result.combined, result.updated], [false, false]);
    assert.deepEqual(await there(), WHOLE);
  });

  test(`a copy ${place} that can’t be checked once it’s written: it stays, and trying again checks it`, async () => {
    for (const empty of [true, false]) {
      const { plan, asked, there } = await overAnother(to, { empty });
      const { load } = plan.dest.backend;
      let failed = false;
      plan.dest.backend.load = async () => {
        if (!plan.dest.written || failed) return load.call(plan.dest.backend);
        failed = true;
        throw new Error('Secure Box couldn’t reach it.');
      };
      await assert.rejects(transfer(plan, { mode: 'copy', replace: !empty }), /couldn’t reach it/);
      assert.equal(plan.dest.written, true, 'which the dialog says');
      const result = await transfer(plan, { mode: 'copy', replace: !empty });
      assert.deepEqual([result.contents.files, result.combined, result.updated], [5, false, false]);
      assert.equal(asked.sent.length, NAMES.length, 'nothing was copied twice');
      await dropCopies(plan); // closing it now, or without trying again, takes nothing from that vault
      assert.deepEqual(await there(), WHOLE);
    }
  });

  test(`a copy ${place} given up before its vault was written leaves nothing there`, async () => {
    const { plan, there, folder } = await overAnother(to, { empty: true });
    plan.dest.backend.createVault = async () => {
      throw new Error('Secure Box couldn’t reach it.');
    };
    await assert.rejects(transfer(plan, { mode: 'copy' }), /couldn’t reach it/);
    assert.deepEqual(await there(), { keyring: to !== 'local', vault: null, copies: NAMES.length }); // (on this device, a key ring by itself goes at once)
    await dropCopies(plan);
    if (to === 'local') assert.equal(folder.children.size, 0, 'nor the folder made for it');
    else assert.deepEqual(await there(), { keyring: false, vault: null, copies: 0 });
    assert.deepEqual(said(), []);
  });
}

test('a file on its way when a copy is stopped, and closed, is cleared when it arrives; not once it’s copied again', async (t) => {
  const real = globalThis.setTimeout;
  for (const again of [false, true]) {
    const later = [];
    t.mock.method(globalThis, 'setTimeout', (run, ms, ...args) => (ms === 3000 || ms === 12_000 ? later.push(run) : real(run, ms, ...args)));
    const { plan, there, dropbox } = await overAnother('dropbox', { empty: true });
    const { backend } = plan.dest;
    const { openUpload } = backend;
    const stop = new AbortController();
    const onTheirWay = [];
    backend.openUpload = async ({ name }) => {
      onTheirWay.push(name);
      return async () => (stop.abort(), Promise.reject(new DOMException('Stopped.', 'AbortError')));
    };
    await assert.rejects(transfer(plan, { mode: 'copy', signal: stop.signal }), { name: 'AbortError' });
    await dropCopies(plan);
    assert.equal(later.length, 1);
    backend.openUpload = openUpload;
    if (again) await transfer({ ...plan, dest: { ...plan.dest, tried: false } }, { mode: 'copy' });
    else for (const name of onTheirWay) dropbox.put(`/Encrypted files/${name}`, 'encrypted');
    assert.equal((await there()).copies, again ? NAMES.length : onTheirWay.length);
    if (!again) {
      // One of them isn't there yet when it looks: it looks once more, later.
      const [last] = onTheirWay;
      dropbox.delete(`/Encrypted files/${last}`);
      later.shift()();
      for (let i = 0; i < 40 && !later.length; i++) await new Promise((resolve) => real(resolve, 50));
      assert.deepEqual([later.length, (await there()).copies], [1, 0]);
      dropbox.put(`/Encrypted files/${last}`, 'encrypted');
    }
    later.shift()();
    for (let i = 0; i < 40 && ((await there()).copies > 0) !== again; i++) await new Promise((resolve) => real(resolve, 50));
    assert.equal(later.length, 0);
    assert.deepEqual(await there(), again ? WHOLE : { keyring: false, vault: null, copies: 0 });
    t.mock.restoreAll();
  }
  assert.deepEqual(said(), []);
});

test('the old folder can’t be cleared after a move, as another program uses a file in it: it says so, and clears it later', async () => {
  const { plan, there } = await overAnother('dropbox', { empty: true });
  const warn = mock.method(console, 'warn', () => {});
  const old = await state.backend.root();
  const { opts } = old;
  opts.failRemove = (name) => name === 'Encrypted files' && new DOMException('An attempt was made to modify an object where modifications are not allowed.', 'NoModificationAllowedError');
  const { leftover } = await transfer(plan, { mode: 'move' });
  assert.equal(leftover.message, 'Another program on this computer is using a file in your vault’s folder (a backup or sync app, say). Try again in a moment.');
  assert.equal(state.provider, 'dropbox', 'it opens from its new place all the same');
  assert.deepEqual(await there(), WHOLE);
  await assert.rejects(leftover.retry(), { code: 'in-use' });
  opts.failRemove = null;
  await leftover.retry();
  assert.ok(old.removed, 'the folder too');
  warn.mock.restore();
});

test('copies that can’t be removed after a stopped copy: it says so', async () => {
  const { plan } = await overAnother('dropbox', { empty: true });
  const stop = new AbortController();
  await assert.rejects(transfer(plan, { mode: 'copy', signal: stop.signal, onProgress: (p) => p.done && stop.abort() }), { name: 'AbortError' });
  plan.dest.backend.trashMany = async (names) => names.map((name) => ({ name, err: new Error('no connection') }));
  await dropCopies(plan);
  assert.deepEqual(said(), [['What was copied to dropbox so far couldn’t be removed', 'It’s encrypted, and used if your vault is moved or copied there again.']]);
});

test('a vault set up at the other place while the copies were on their way: it stays, and trying again combines the two', async () => {
  const [first, second] = await both;
  for (const to of ['local', 'dropbox']) {
    for (const theirs of [second, first]) {
      const { plan, there, folder } = await overAnother(to, { empty: true });
      const { backend } = plan.dest;
      const { create } = backend;
      const elsewhere = to === 'local' ? createLocalBackend({ where: 'folder', handle: folder }) : createDropboxBackend(auth);
      const vaultText = await theirs.cipher.seal(emptyVault());
      backend.create = async (made) => {
        backend.create = create;
        await elsewhere.create({ keyringText: theirs.keyring, vaultText, kid: theirs.master.kid });
        return create.call(backend, made);
      };
      await assert.rejects(transfer(plan, { mode: 'copy' }), { code: 'exists', message: `There’s already a vault in ${to === 'local' ? '“Documents”' : 'your Dropbox'}, set up by another device or window in the meantime.` });
      const now = await elsewhere.load();
      assert.deepEqual([now.keyring, now.vault.text], [theirs.keyring, vaultText], `${to}: nothing was written over it`);
      if (theirs === first) {
        const result = await transfer(plan, { mode: 'copy' });
        assert.deepEqual([result.contents.files, result.missing], [5, []]);
        assert.deepEqual(await there(), WHOLE);
      } else {
        await assert.rejects(transfer(plan, { mode: 'copy' }), /Its master password is needed to combine the two/);
        await dropCopies(plan);
        const left = await elsewhere.load();
        assert.deepEqual([left.keyring, left.vault.text, (await elsewhere.listBlobs()).size], [theirs.keyring, vaultText, 0], 'closed: what was copied is gone again');
      }
    }
  }
});

test('a drive that comes back: a copy to its folder can be tried again', async () => {
  const { plan, there, folder } = await overAnother('local', { empty: true });
  const connected = (is, entry = folder) => {
    entry.removed = !is; // everything on the drive fails while it's away
    for (const child of entry.children?.values() || []) connected(is, child);
  };
  connected(false);
  await assert.rejects(transfer(plan, { mode: 'copy' }), { code: 'gone', message: 'The folder “Documents” can’t be found. If it’s on a USB or network drive, connect it again.' });
  connected(true);
  await transfer(plan, { mode: 'copy' });
  assert.deepEqual(await there(), WHOLE);
});

// ---------------------------------------------------------------------------
// What's asked for in one vault
// ---------------------------------------------------------------------------
test('a change that has to wait is never made in the vault opened meanwhile', async () => {
  const [first, second] = await both;
  const [a, b] = [await placeWith(first, 'dropbox'), await placeWith(second, 'microsoft')];
  const change = { op: 'put', item: makeItem({ type: 'note', title: 'Meant for the first' }) };
  const LEFT = { code: 'left', message: 'Another vault was opened before this was done.' };

  // It waits for its turn, behind the other vault's opening.
  await open(first, a);
  const turn = held();
  inTurn(() => turn.wait);
  const entering = enter(second, b);
  await soon(50);
  const queued = commit(change);
  turn.release();
  await assert.rejects(queued, LEFT);
  await entering;

  // It waits for the cloud's access to be renewed.
  await open(first, a);
  a.tokenExpiresAt = () => 0;
  const { wait, release } = held();
  mock.method(globalThis, 'fetch', () => wait);
  Object.assign(state, { config: { microsoftClientId: '0f8fad5b-d9cb-469f-a165-70867728950e' }, auth: { provider: 'microsoft', refreshToken: 'r', expiresAt: 0, identity: a.identity } });
  const asked = connected(() => commit(change));
  asked.catch(() => {});
  await soon();
  await enter(second, b);
  release(new Response(JSON.stringify({ access_token: 'new', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } }));
  if (dialogs.get().length) answerAll(null, true); // (or it asks to reconnect)
  await assert.rejects(asked, LEFT);

  assert.deepEqual((await b.there()).items, [], 'nothing of the first vault’s is in the second');
  assert.equal(b.rev, 1);
});

test('access renewed for one cloud is never given to another whose vault opened meanwhile', async () => {
  const [first, second] = await both;
  const [a, b] = [await placeWith(first, 'microsoft'), await placeWith(second, 'google')];
  await open(first, a);
  const theirs = { provider: 'microsoft', accessToken: 'old', refreshToken: 'r', expiresAt: Date.now() + 1000, identity: a.identity };
  const google = { provider: 'google', accessToken: 'Google’s', expiresAt: Date.now() + 60_000, identity: b.identity };
  Object.assign(state, { config: { microsoftClientId: '0f8fad5b-d9cb-469f-a165-70867728950e' }, auth: theirs, auths: { microsoft: theirs, google } });
  const { wait, release } = held();
  mock.method(globalThis, 'fetch', () => wait);
  const renewing = refreshQuietly();
  await enter(second, b);
  state.auth = google;
  release(new Response(JSON.stringify({ access_token: 'Microsoft’s', refresh_token: 'r2', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } }));
  assert.equal(await renewing, true);
  assert.equal(google.accessToken, 'Google’s');
  assert.deepEqual([theirs.accessToken, theirs.refreshToken], ['Microsoft’s', 'r2'], 'OneDrive has it, for when you switch back');
});

test('the target’s access ran out during a move: OneDrive’s is renewed by itself, another cloud’s needs its window', async () => {
  const [first] = await both;
  await open(first, await placeWith(first, 'google'));
  state.config = { microsoftClientId: '0f8fad5b-d9cb-469f-a165-70867728950e' };
  const plan = (provider, more = {}) => ({ dest: { provider, label: provider, auth: { provider, accessToken: 'old', expiresAt: Date.now() - 1000, identity: { sub: 'you', email: 'you@example.com' }, ...more } } });
  const opened = [];
  window.open = (...given) => (opened.push(given[1]), null); // the browser blocks it: what's asked is seen anyway
  const answer = (body, status) => mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  try {
    const onedrive = plan('microsoft', { refreshToken: 'r' });
    answer({ access_token: 'new', refresh_token: 'r2', expires_in: 3600 }, 200);
    await reconnect(onedrive, 'to');
    assert.deepEqual([onedrive.dest.auth.accessToken, onedrive.dest.auth.refreshToken, opened.length], ['new', 'r2', 0]);
    // It's over for good: a window has to be opened after all.
    mock.restoreAll();
    answer({ error: 'invalid_grant', error_description: 'AADSTS700084: made up' }, 400);
    onedrive.dest.auth.expiresAt = Date.now() - 1000;
    await assert.rejects(reconnect(onedrive, 'to'), { code: 'popup-blocked' });
    assert.deepEqual([onedrive.dest.auth.accessToken, opened.length], ['new', 1]);
  } finally {
    delete window.open;
  }
  await reconnect({ dest: { provider: 'local', auth: null } }, 'to'); // a folder needs none
});

test('signed in again without allowing Secure Box to use Google Drive: nothing is taken for reconnected, and the next try asks for it', async () => {
  const [first] = await both;
  const place = await placeWith(first, 'google');
  await open(first, place);
  const auth = { provider: 'google', accessToken: 'old', expiresAt: Date.now() - 1000, identity: { sub: 'you', email: 'you@example.com' } };
  Object.assign(state, { config: { googleClientId: 'app' }, auth, auths: { google: auth }, identity: auth.identity });
  const drive = 'https://www.googleapis.com/auth/drive.file';
  let ticked = false;
  const prompts = [];
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  // Google's window: you sign in there, and tick its box for Google Drive or not.
  window.open = (address) => {
    const asked = new URL(address).searchParams;
    prompts.push(asked.get('prompt') || '');
    const idToken = `${part({ alg: 'none' })}.${part({ iss: 'https://accounts.google.com', aud: 'app', nonce: asked.get('nonce'), sub: 'you', email: 'you@example.com' })}.x`;
    const said = new URLSearchParams({ state: asked.get('state'), access_token: 'new', id_token: idToken, expires_in: '3599', scope: `openid email${ticked ? ` ${drive}` : ''}` });
    setTimeout(() => {
      const answer = new BroadcastChannel('unibox-auth');
      answer.postMessage({ fragment: String(said) });
      answer.close();
    });
    return { closed: false, close() {} };
  };
  const why = { message: 'Secure Box needs access to Google Drive. Try again, and tick the Google Drive permission when Google asks.' };
  try {
    await assert.rejects(reconnectNow(), why);
    assert.equal(auth.accessToken, 'old', 'an access that can’t do anything isn’t used');
    assert.deepEqual(said(), []);
    // The same for the vault's new place, during a move.
    const plan = { dest: { provider: 'google', auth: { ...auth } } };
    await assert.rejects(reconnect(plan, 'to'), why);
    assert.equal(plan.dest.auth.accessToken, 'old');

    ticked = true;
    await reconnectNow();
    assert.equal(auth.accessToken, 'new');
    assert.deepEqual(said().map(([message]) => message), ['Reconnected to Google Drive']);
    await reconnect(plan, 'to');
    assert.equal(plan.dest.auth.accessToken, 'new');
    assert.deepEqual(prompts, ['', 'consent', 'consent', ''], 'Google shows its boxes again until it’s ticked');
  } finally {
    delete window.open;
  }
});

test('no other vault opens while a backup is being restored into this one', async () => {
  const [first] = await both;
  const a = await placeWith(first, 'local');
  await open(first, a);
  state.auths = { dropbox: { provider: 'dropbox' } };
  state.device = { ...state.device, busy: 'Restoring… 40%', doing: 'restore' };
  try {
    await switchVault('dropbox');
    assert.deepEqual([state.provider, state.switching], ['local', null]);
    assert.deepEqual(said().map(([message]) => message), ['Your backup is still being restored to this vault. Switch once it’s done.']);
  } finally {
    state.device = { ...state.device, busy: '', doing: '' };
  }
});
