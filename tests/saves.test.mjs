// Saving and checking for changes (session/cloud.js): how few requests they take, that they take
// turns, and that the list's header says what's true meanwhile. Uploads into new folders
// (session/files.js) go into the vault together with those folders, in one save.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import './like-chrome.mjs';

// Vite gives a worker's address for "?worker&url"; here nothing runs in one.
registerHooks({ resolve: (name, context, next) => (name.endsWith('?worker&url') ? { url: 'data:text/javascript,export default ""', shortCircuit: true } : next(name, context)) });

// The session's modules look at the page as they load.
globalThis.location = new URL('https://box.test/');
const stored = new Map();
globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.document = { addEventListener() {}, hasFocus: () => true, visibilityState: 'visible', querySelector: () => null, querySelectorAll: () => [] };
globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: false, addEventListener() {} }), isSecureContext: true });
// What they leave running (a channel to other windows, clocks) would keep this process going.
const { BroadcastChannel, setInterval, setTimeout } = globalThis;
globalThis.BroadcastChannel = undefined;
globalThis.setInterval = (...args) => setInterval(...args).unref();
const { commit, inTurn, syncNow, workHere } = await import('../src/session/cloud.js');
const { deleteEntries, download, enqueue, files, retryFailed, retryTask, saveTextFile, uploadFromDrop, visibleEntries } = await import('../src/session/files.js');
const { saveItem } = await import('../src/session/passwords.js');
const { placeRows } = await import('../src/session/places.js');
const memory = await import('../src/session/memory.js');
const { answerAll, dialogs, toasts } = await import('../src/session/bridge.js');
const { recoverWith } = await import('../src/session/gone.js');
const { GOOGLE_FULL, driveFailure } = await import('../src/core/google.js');
const { createKeyring } = await import('../src/core/keyring.js');
const { VaultCipher, applyChange, emptyVault, makeFileEntry, makeFolder, makeItem, parseEnvelope } = await import('../src/core/vault.js');
const { state, subscribe } = await import('../src/session/store.js');
Object.assign(globalThis, { BroadcastChannel, setInterval });

const { doc, master } = await createKeyring('saves test password');
const cipher = await VaultCipher.create(master);
const pause = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const conflict = () => Object.assign(new Error('The vault changed on another device.'), { code: 'conflict' });

/**
 * A cloud with a vault in it. `asked`: the requests for the vault's file, in order. `wait`: what
 * the next requests of a kind wait for ({ write: promise }), before the cloud looks at them.
 */
async function cloudWith(vault = emptyVault()) {
  const kept = { text: await cipher.seal(vault), rev: 'r1' };
  let saves = 1;
  const cloud = {
    kind: 'cloud',
    provider: 'google',
    identity: { sub: 'me', email: '' },
    asked: [],
    wait: {},
    copies: new Map(),
    tokenExpiresAt: () => Infinity,
    async vaultRevision() {
      cloud.asked.push('revision');
      await cloud.wait.revision;
      return kept.rev;
    },
    async readVault() {
      cloud.asked.push('read');
      await cloud.wait.read;
      return { ...kept };
    },
    async writeVault(text, rev) {
      cloud.asked.push('write');
      await cloud.wait.write;
      if (rev && rev !== kept.rev) throw conflict();
      Object.assign(kept, { text, rev: `r${++saves}` });
      return kept.rev;
    },
    /** What's in the cloud now. */
    there: () => cipher.open(parseEnvelope(kept.text)),
    /** Another device saves a change. */
    async elsewhere(change) {
      Object.assign(kept, { text: await cipher.seal(applyChange(await cloud.there(), change)), rev: `r${++saves}` });
    },
    async openUpload({ name }) {
      const parts = [];
      const send = async (bytes, offset, total) => {
        parts.push(bytes.slice());
        if (offset + bytes.length < total) return null;
        cloud.copies.set(name, parts);
        return name;
      };
      return Object.assign(send, { abort: async () => {} });
    },
    trash: async (name) => void cloud.copies.delete(name),
    absent: async () => [],
    storage: async () => ({ free: null, total: null }),
  };
  return cloud;
}

/** Opens `cloud`'s vault, as an unlock does. */
async function open(cloud) {
  Object.assign(state, { unlocked: true, provider: 'google', backend: cloud, identity: cloud.identity, auth: { expiresAt: Infinity }, master, masters: new Map([[master.kid, { master, keyringDoc: doc }]]), keyringDoc: doc, kids: { google: master.kid }, cipher, vault: await cloud.there(), rev: 'r1', sync: 'idle', syncProblem: '', section: 'files' });
  return cloud;
}
/** What the list's header went through, from now on. */
function watch() {
  const seen = [state.sync];
  const stop = subscribe(() => seen.at(-1) === state.sync || seen.push(state.sync));
  return () => {
    stop();
    return seen;
  };
}
const said = () => toasts.get().map((t) => t.message);
const note = (title) => ({ op: 'put', item: makeItem({ type: 'note', title, notes: 'x' }) });
const titles = (vault) => vault.items.map((it) => it.title).sort();

beforeEach(() => toasts.set([]));
afterEach(() => {
  answerAll();
  Object.assign(state, { unlocked: false, backend: null, vault: null });
});

test('a save is one request, unless the vault changed elsewhere: then it goes on top of that', async () => {
  const cloud = await open(await cloudWith());
  await commit(note('Mine'));
  assert.deepEqual(cloud.asked, ['write']);
  await cloud.elsewhere(note('Theirs'));
  cloud.asked.length = 0;
  await commit(note('Mine too'));
  assert.deepEqual(cloud.asked, ['write', 'revision', 'read', 'write']);
  assert.deepEqual(titles(await cloud.there()), ['Mine', 'Mine too', 'Theirs']);
  assert.deepEqual(titles(state.vault), ['Mine', 'Mine too', 'Theirs']);
});

test('a save whose answer was lost isn’t made twice', async () => {
  const cloud = await open(await cloudWith());
  const write = cloud.writeVault;
  let lost = 1;
  cloud.writeVault = async (...args) => {
    const rev = await write(...args);
    if (lost-- > 0) throw Object.assign(new Error('No answer.'), { code: 'network' });
    return rev;
  };
  await commit(note('Once'));
  assert.deepEqual(titles(await cloud.there()), ['Once']);
  assert.equal(state.rev, 'r3');
});

test('a save that gets no answer for a minute is tried once more, then said to have failed', async () => {
  const cloud = await open(await cloudWith());
  const write = cloud.writeVault;
  const silent = async () => {
    cloud.asked.push('silence');
    mock.timers.tick(61_000);
    throw Object.assign(new Error('Google Drive didn’t answer in time.'), { code: 'timeout', retryAfter: 0.01 });
  };
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    cloud.writeVault = (...args) => {
      cloud.writeVault = write;
      return silent(...args);
    };
    await commit(note('Second time lucky'));
    assert.deepEqual(cloud.asked, ['silence', 'revision', 'write']);
    assert.deepEqual(titles(await cloud.there()), ['Second time lucky']);
    cloud.asked.length = 0;
    cloud.writeVault = silent;
    await assert.rejects(commit(note('Never')), { code: 'timeout' });
    assert.deepEqual(cloud.asked, ['silence', 'revision', 'silence']);
    assert.deepEqual(titles(state.vault), ['Second time lucky']);
  } finally {
    mock.timers.reset();
  }
});

test('a check for changes that finds nothing new names what still isn’t saved here', async () => {
  const cloud = await open(await cloudWith());
  const { writeVault } = cloud;
  cloud.writeVault = async () => Promise.reject(driveFailure('quota', 403, GOOGLE_FULL, 'free up space, then try again'));
  const typed = (title) => ({ type: 'login', title, username: '', password: 'x', url: '', notes: '' });
  const failed = async (n) => {
    for (let i = 0; i < 100 && [...state.drafts.values()].filter((draft) => draft.error).length < n; i++) await pause(5);
  };
  await saveItem(typed('Bank'));
  await failed(1);
  toasts.set([]);
  await syncNow();
  assert.deepEqual(toasts.get().map((t) => [t.message, t.detail]), [['Already up to date', '“Bank” still isn’t saved: open it to try again.']]);
  await saveItem(typed('Library'));
  await failed(2);
  toasts.set([]);
  await syncNow();
  assert.deepEqual(toasts.get().map((t) => t.detail), ['“Bank” and “Library” still aren’t saved: open them to try again.']);
  state.drafts = new Map();
  cloud.writeVault = writeVault;
});

test('a check for changes asks for the revision, downloads the vault only when there’s a new one, and never says “Saved”', async () => {
  const cloud = await open(await cloudWith());
  let seen = watch();
  await syncNow();
  assert.deepEqual([cloud.asked, seen(), said()], [['revision'], ['idle', 'syncing', 'idle'], ['Already up to date']]);
  await cloud.elsewhere(note('Theirs'));
  toasts.set([]);
  cloud.asked.length = 0;
  seen = watch();
  await syncNow();
  assert.deepEqual([cloud.asked, seen(), said()], [['revision', 'read'], ['idle', 'syncing', 'idle'], ['Updated with changes made elsewhere']]);
  assert.deepEqual(titles(state.vault), ['Theirs']);
});

test('saves and checks take turns: none undoes another, and “Saved” is said once all is saved', async () => {
  const cloud = await open(await cloudWith());
  // A slow download of the vault, and a save asked for meanwhile.
  await cloud.elsewhere(note('Theirs'));
  let read;
  cloud.wait.read = new Promise((resolve) => (read = resolve));
  const seen = watch();
  const checked = syncNow({ quiet: true });
  await pause(5);
  const saved = commit(note('Mine'));
  await pause(5);
  assert.deepEqual(cloud.asked, ['revision', 'read'], 'the save waits for its turn');
  read();
  await Promise.all([checked, saved]);
  assert.deepEqual(titles(state.vault), ['Mine', 'Theirs']);
  assert.deepEqual(titles(await cloud.there()), ['Mine', 'Theirs']);
  // Two saves, and a check that ends between them.
  let write;
  cloud.wait.write = new Promise((resolve) => (write = resolve));
  const all = [commit(note('One')), syncNow({ quiet: true }), commit(note('Two'))];
  await pause(5);
  write();
  await Promise.all(all);
  assert.deepEqual(seen(), ['idle', 'syncing', 'saving', 'saved', 'saving', 'saved']);
  assert.deepEqual(titles(await cloud.there()), ['Mine', 'One', 'Theirs', 'Two']);
  assert.deepEqual(said(), []);
});

test('a save that fails isn’t called saved, nor the ones after it unsaved', async () => {
  const cloud = await open(await cloudWith());
  const write = cloud.writeVault;
  cloud.writeVault = async () => {
    cloud.writeVault = write;
    throw Object.assign(new Error('Full.'), { code: 'quota' });
  };
  const seen = watch();
  await assert.rejects(commit(note('Lost')), { code: 'quota' });
  assert.deepEqual(seen(), ['idle', 'saving', 'idle']);
  await commit(note('Kept'));
  assert.equal(state.sync, 'saved');
  assert.deepEqual(titles(await cloud.there()), ['Kept']);
});

test('another vault opens after a save under way, which goes into the vault it was made in', async () => {
  const folder = makeFolder({ name: 'Trip' });
  const cloud = await open(await cloudWith({ ...emptyVault(), folders: [folder] }));
  const other = Object.assign(await cloudWith(applyChange(emptyVault(), note('In the other vault'))), { provider: 'microsoft', identity: { sub: 'me', email: '' } });
  let write;
  cloud.wait.write = new Promise((resolve) => (write = resolve));
  const renamed = commit({ op: 'folder-update', id: folder.id, fields: { name: 'Kyoto' } });
  // What the switch does last (vaults.js switchVault), once the other vault is loaded.
  const switched = inTurn(async () => Object.assign(state, { provider: 'microsoft', backend: other, vault: await other.there(), rev: 'r1' }));
  await pause(5);
  assert.equal(state.backend, cloud);
  write();
  await Promise.all([renamed, switched]);
  assert.deepEqual((await cloud.there()).folders.map((f) => f.name), ['Kyoto']);
  assert.deepEqual([state.backend, titles(state.vault), state.vault.folders], [other, ['In the other vault'], []]);
});

// ---------------------------------------------------------------------------
// Folders of dropped folders
// ---------------------------------------------------------------------------
const file = (name, size = 10) => new File([new Uint8Array(size)], name, { type: 'application/octet-stream' });
const item = (path) => ({ file: file(path.split('/').at(-1)), path: path.split('/').slice(0, -1) });
/** The vault's files, each with the names of the folders it's in. */
const paths = (vault) => {
  const folders = new Map(vault.folders.map((f) => [f.id, f]));
  const at = (id) => (id ? `${folders.has(id) ? at(folders.get(id).parent) + folders.get(id).name : '?'}/` : '');
  return vault.files.map((f) => at(f.folder) + f.name).sort();
};

test('a folder’s files and new folders go into the vault in one save, the outer folders first', async () => {
  const cloud = await open(await cloudWith());
  const tree = ['Trip/map.bin', 'Trip/Day 1/a.bin', 'Trip/Day 1/b.bin', 'trip/Day 2/Night/c.bin', 'Trip/Day 2./d.bin'];
  assert.deepEqual(await enqueue(tree.map(item)), tree.map(() => 'done'));
  assert.deepEqual(cloud.asked, ['write']);
  const saved = await cloud.there();
  assert.deepEqual(paths(saved), ['Trip/Day 1/a.bin', 'Trip/Day 1/b.bin', 'Trip/Day 2./d.bin', 'Trip/Day 2/Night/c.bin', 'Trip/map.bin']);
  assert.equal(saved.folders.length, 5);
  saved.folders.forEach((f, i) => assert.ok(!f.parent || saved.folders.findIndex((g) => g.id === f.parent) < i));
  // Again, into the folders that are there now.
  await enqueue([item('Trip/Day 1/e.bin'), item('TRIP/Day 3/f.bin')]);
  assert.equal((await cloud.there()).folders.length, 6);
  assert.ok(paths(state.vault).includes('Trip/Day 3/f.bin'));
});

test('new folders: one made elsewhere meanwhile is used, one deleted meanwhile isn’t made again, and a stopped upload leaves none', async () => {
  const cloud = await open(await cloudWith());
  // Made in another window while the file was on its way.
  const opening = cloud.openUpload;
  const trip = makeFolder({ name: 'Trip' });
  cloud.openUpload = async (options) => {
    cloud.openUpload = opening;
    await cloud.elsewhere({ op: 'folder-put', folder: trip });
    await syncNow({ quiet: true });
    return opening(options);
  };
  await enqueue([item('trip/Day 1/a.bin')]);
  assert.deepEqual(paths(await cloud.there()), ['Trip/Day 1/a.bin']);
  assert.equal(state.vault.folders.filter((f) => !f.parent).length, 1);

  // Deleted (with all that was in it) while its second file was on its way.
  let go;
  const second = new Promise((resolve) => (go = resolve));
  let n = 0;
  cloud.openUpload = async (options) => {
    if (++n === 2) await second;
    return opening(options);
  };
  const done = enqueue([item('Gone/b.bin'), item('Gone/Deeper/c.bin')]);
  for (let i = 0; i < 400 && !paths(state.vault).includes('Gone/b.bin'); i++) await pause(5);
  const gone = state.vault.folders.find((f) => f.name === 'Gone');
  await commit({ op: 'remove', folders: [gone.id], files: state.vault.files.filter((f) => f.folder === gone.id).map((f) => f.id) });
  go();
  await done;
  assert.deepEqual(paths(await cloud.there()), ['Trip/Day 1/a.bin', 'c.bin']);
  assert.ok(!state.vault.folders.some((f) => ['Gone', 'Deeper'].includes(f.name)));
  assert.deepEqual(said().slice(-1), ['“c.bin” was saved in All files: the folder it was going to was deleted meanwhile.']);

  // Refused: neither the file nor its folder is there.
  cloud.openUpload = async () => Promise.reject(new Error('Refused.'));
  assert.deepEqual(await enqueue([item('Never/d.bin')]), ['error']);
  assert.ok(!(await cloud.there()).folders.some((f) => f.name === 'Never'));
});

// ---------------------------------------------------------------------------
// What's asked before a delete, saves with nothing to save, the places before signing in
// ---------------------------------------------------------------------------
test('a full storage stops the queue, with one message that goes once you try again', async () => {
  const cloud = await open(await cloudWith());
  const opening = cloud.openUpload;
  let full = true;
  cloud.openUpload = async (options) => {
    const send = await opening(options);
    return Object.assign(async (...args) => {
      if (full) throw driveFailure('quota', 403, GOOGLE_FULL, 'free up space, then try again');
      return send(...args);
    }, { abort: async () => {} });
  };
  const about = () => toasts.get().filter((t) => t.message === 'Couldn’t upload').map((t) => t.detail);
  const all = enqueue(Array.from({ length: 5 }, (_, i) => item(`${i}.bin`)));
  assert.deepEqual(await all, Array(5).fill('error'));
  assert.equal(about().length, 1);
  assert.match(about()[0], /full\. .*The 2 uploads still waiting were stopped too\. Free up space, then retry them\.$/);
  full = false;
  retryFailed();
  assert.deepEqual(about(), []);
  const there = async (name) => (await cloud.there()).files.some((f) => f.name === name);
  for (let i = 0; i < 400 && !(await there('4.bin')); i++) await pause(5);
  for (const n of [0, 1, 2, 3, 4]) assert.ok(await there(`${n}.bin`));
  // Just one: that's what it says, and its own Retry takes the message away too.
  full = true;
  assert.deepEqual(await enqueue([item('one.bin')]), ['error']);
  assert.match(about()[0], /full\. .*Free up space, then retry it\.$/);
  full = false;
  retryTask(files.store.get().transfers.find((t) => t.name === 'one.bin').id);
  assert.deepEqual(about(), []);
  for (let i = 0; i < 400 && !(await there('one.bin')); i++) await pause(5);
  assert.ok(await there('one.bin'));
});

test('files just chosen count as under way while the cloud is asked whether they fit; stopped meanwhile, none is uploaded', async () => {
  const cloud = await open(await cloudWith());
  let say;
  cloud.storage = () => new Promise((resolve) => (say = resolve));
  const dropped = (name) => ({ items: [], files: [new File(['x'.repeat(50)], name)] });
  // Locking or switching asks first, and leaving the page too.
  const first = uploadFromDrop(dropped('kept.txt'));
  assert.ok(files.unfinished());
  assert.deepEqual(workHere().tasks, ['adding files']);
  // A move under way, and one that waits for the connection: Lock asks about both, Auto-lock waits for the first.
  state.moving = 'copy';
  assert.deepEqual([workHere().tasks, workHere().tasksPaused], [['copying your vault', 'adding files'], []]);
  state.movingWaits = true;
  assert.deepEqual([workHere().tasks, workHere().tasksPaused], [['adding files'], ['copying your vault']]);
  Object.assign(state, { moving: '', movingWaits: false });
  say({ free: 1e9, total: 2e9 });
  await first;
  await pause(300);
  assert.deepEqual(state.vault.files.map((f) => f.name), ['kept.txt']);
  // Another vault opens meanwhile: they don't end up in that one.
  Object.assign(cloud, { storage: () => new Promise((resolve) => (say = resolve)) });
  state.backend = { ...cloud, storage: cloud.storage };
  const second = uploadFromDrop(dropped('stopped.txt'));
  assert.ok(files.unfinished());
  await files.stopAll();
  say({ free: 1e9, total: 2e9 });
  await second;
  await pause(100);
  assert.ok(!files.unfinished());
  assert.deepEqual(state.vault.files.map((f) => f.name), ['kept.txt']);
});

test('a cloud that makes one change at a time: a save waits its turn, and takes in what was put in its place before it', async () => {
  const cloud = await open(await cloudWith());
  const placed = {}; // when the cloud puts each group of files in its place
  const gate = (name) => new Promise((resolve) => (placed[name] = resolve));
  const [first, second] = [gate('first'), gate('second')];
  let sent = 0;
  cloud.openUpload = async ({ name, onSent }) =>
    Object.assign(
      async () => {
        const group = sent++ < 2 ? first : second;
        onSent();
        await group;
        cloud.copies.set(name, []);
        return name;
      },
      { abort: async () => {} },
    );
  cloud.changesMade = () => second.then(() => pause());
  const all = enqueue(Array.from({ length: 4 }, (_, i) => ({ file: new File([`text ${i}`], `${i}.txt`), path: [] })));
  while (sent < 4) await pause(5);
  placed.first();
  await pause(1100); // the first two would go by themselves now
  assert.deepEqual(cloud.asked, [], 'the save waits for the change under way');
  placed.second();
  await all;
  assert.deepEqual(cloud.asked, ['write']);
  assert.equal((await cloud.there()).files.length, 4);
});

test('before a delete, what goes is counted as you see it: what you chose, and the files in its folders', async () => {
  const trip = makeFolder({ name: 'Trip' });
  const day = makeFolder({ name: 'Day 1', parent: trip.id });
  const empty = makeFolder({ name: 'Empty' });
  const copy = (name, folder = null) => makeFileEntry({ name, folder, size: 1, chunk: 1 << 20, blob: crypto.randomUUID(), key: 'k'.repeat(43), type: 'text/plain' });
  const [a, b, c, d] = [copy('a.txt', trip.id), copy('b.txt', day.id), copy('c.txt'), copy('d.txt')];
  const cloud = await open(await cloudWith({ ...emptyVault(), folders: [trip, day, empty], files: [a, b, c, d] }));
  const asked = async (folders, files) => {
    const done = deleteEntries(folders, files);
    await pause();
    const [{ title, message }] = dialogs.get().map((dialog) => dialog.props);
    answerAll(null, false);
    await done;
    return [title, message];
  };
  const bin = (what, copies) => `This removes ${what} from Secure Box on every device.${copies ? ` The encrypted ${copies} to your Google Drive bin.` : ''}`;
  assert.deepEqual(await asked([], [c.id]), ['Delete “c.txt”?', bin('“c.txt”', 'copy goes')]);
  assert.deepEqual(await asked([], [c.id, d.id]), ['Delete 2 items?', bin('them', 'copies go')]);
  assert.deepEqual(await asked([empty.id], []), ['Delete “Empty”?', bin('“Empty”')]);
  assert.deepEqual(await asked([day.id], []), ['Delete “Day 1”?', bin('“Day 1” and the file inside', 'copy goes')]);
  assert.deepEqual(await asked([trip.id], []), ['Delete “Trip”?', bin('“Trip” and the 2 files inside', 'copies go')]);
  assert.deepEqual(await asked([trip.id], [c.id]), ['Delete 2 items?', bin('them and the 2 files in the folder', 'copies go')]);
  assert.deepEqual(await asked([trip.id, empty.id], [c.id, d.id]), ['Delete 4 items?', bin('them and the 2 files in the 2 folders', 'copies go')]);
  // It says afterwards what it said before.
  cloud.trash = async () => {};
  const done = deleteEntries([trip.id], [c.id]);
  await pause();
  answerAll(null, true);
  await done;
  assert.ok(said().some((text) => text.startsWith('Deleted 2 items')), said().join(' | '));
  assert.deepEqual(state.vault.files.map((f) => f.name), ['d.txt']);
});

test('deleting many files: what’s gone already is noted now and then, and no copy is deleted twice', async () => {
  const many = Array.from({ length: 12 }, (_, i) => makeFileEntry({ name: `${i}.txt`, folder: null, size: 1, chunk: 1 << 20, blob: crypto.randomUUID(), key: 'k'.repeat(43), type: 'text/plain' }));
  const cloud = await open(await cloudWith({ ...emptyVault(), files: many }));
  const real = performance.now.bind(performance);
  let later = 0; // each takes the cloud 11 seconds, 3 at a time
  const clock = mock.method(performance, 'now', () => real() + later);
  const asked = [];
  const listed = []; // the vault's list in the cloud, each time one goes
  cloud.trash = async (name) => {
    asked.push(name);
    if (asked.length === 5) {
      // Meanwhile another device saves a change, and it's noticed here.
      await cloud.elsewhere(note('Theirs'));
      await syncNow({ quiet: true });
    }
    await pause(20);
    later += 11_000;
    listed.push((await cloud.there()).trash.length);
  };
  const done = deleteEntries([], many.map((f) => f.id));
  await pause();
  answerAll(null, true);
  await done;
  clock.mock.restore();
  assert.deepEqual(asked.toSorted(), many.map((f) => f.blob).sort(), 'each just once');
  assert.ok(listed.at(-1) < 12 && listed.at(-1) > 0, `some were off the list before the last one went: ${listed}`);
  for (let i = 0; i < 100 && (await cloud.there()).trash.length; i++) await pause(5); // the last note may still be on its way
  assert.deepEqual((await cloud.there()).trash, []);
  assert.deepEqual(titles(state.vault), ['Theirs']);
});

test('deleting many files: a note of what’s gone that can’t be saved on the way is made at the end', async () => {
  const many = Array.from({ length: 6 }, (_, i) => makeFileEntry({ name: `${i}.txt`, folder: null, size: 1, chunk: 1 << 20, blob: crypto.randomUUID(), key: 'k'.repeat(43), type: 'text/plain' }));
  const cloud = await open(await cloudWith({ ...emptyVault(), files: many }));
  const real = performance.now.bind(performance);
  let later = 0;
  const clock = mock.method(performance, 'now', () => real() + later);
  const warned = mock.method(console, 'warn', () => {});
  const { writeVault } = cloud;
  let refused = 0;
  cloud.trash = async () => {
    later += 70_000; // time for a note after each
    cloud.writeVault = async () => (refused++, Promise.reject(Object.assign(new Error('made up'), { code: 'forbidden' })));
    await pause(10);
    if (refused) cloud.writeVault = writeVault;
  };
  const done = deleteEntries([], many.map((f) => f.id));
  await pause();
  answerAll(null, true);
  await done;
  clock.mock.restore();
  assert.ok(refused, 'one couldn’t be made');
  assert.deepEqual(warned.mock.calls.map((c) => c.arguments[0]).filter((words) => words !== 'Trash list:'), []);
  warned.mock.restore();
  assert.deepEqual((await cloud.there()).trash, []);
  assert.deepEqual(said().slice(1), [], 'nothing is said about it: the files are gone, and so are their copies');
});

test('an edited text file: a new copy takes the old one’s place, or none does and it says so', async () => {
  const cloud = await open(await cloudWith());
  await uploadFromDrop({ items: [], files: [new File(['first'], 'List.txt', { type: 'text/plain' })] });
  for (let i = 0; i < 100 && !state.vault.files.length; i++) await pause(10);
  const [before] = state.vault.files;
  const saved = await saveTextFile(before, new TextEncoder().encode('second, longer'));
  assert.deepEqual([saved.id, saved.name, saved.size], [before.id, 'List.txt', 14]);
  assert.notEqual(saved.blob, before.blob);
  for (let i = 0; i < 100 && cloud.copies.size > 1; i++) await pause(10);
  assert.deepEqual([...cloud.copies.keys()], [saved.blob], 'the old copy goes');
  for (let i = 0; i < 100 && (await cloud.there()).trash.length; i++) await pause(10);
  assert.deepEqual((await cloud.there()).trash, []);
  // The change can't be saved: the new copy goes again, and the file stays as it was.
  const { writeVault } = cloud;
  cloud.writeVault = async () => Promise.reject(Object.assign(new Error('made up'), { code: 'forbidden' }));
  await assert.rejects(saveTextFile(saved, new TextEncoder().encode('third')), { code: 'forbidden' });
  cloud.writeVault = writeVault;
  assert.deepEqual([...cloud.copies.keys()], [saved.blob]);
  assert.equal(state.vault.files[0].blob, saved.blob);
  // Another device saved the same file at that moment: neither is lost, it asks what to do.
  await cloud.elsewhere({ op: 'file-update', id: saved.id, fields: { blob: crypto.randomUUID(), size: 3 } });
  await assert.rejects(saveTextFile(saved, new TextEncoder().encode('third')), { code: 'changed' });
});

test('leaving the page asks first while something would be lost by it, and only then', async () => {
  const leaving = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const cloud = await open(await cloudWith());
  assert.equal(leaving(), false, 'nothing under way');
  let say;
  cloud.storage = () => new Promise((resolve) => (say = resolve));
  const adding = uploadFromDrop({ items: [], files: [new File(['x'], 'one.txt')] });
  assert.equal(leaving(), true, 'files are being added');
  say({ free: 1e9, total: 2e9 });
  await adding;
  for (let i = 0; i < 100 && !state.vault.files.length; i++) await pause(10);
  await pause(50);
  assert.equal(leaving(), false, 'they’re saved');
  state.moving = 'move';
  assert.equal(leaving(), true, 'a move is under way');
  state.moving = '';
  state.unlocked = false;
  assert.equal(leaving(), false, 'locked: nothing here to lose');
  state.gate = { panel: 'kit' };
  assert.equal(leaving(), true, 'an Emergency Kit that isn’t saved yet');
  state.gate = { panel: 'unlock' };
});

test('a vault that moved away while it’s open: a change is said not to be saved only when there was one', async () => {
  const cloud = await open(await cloudWith());
  const at = new Date(2026, 11, 24);
  const moved = (to) => async () => {
    throw Object.assign(new Error('Your vault was moved.'), { code: 'moved', note: { to, at: at.toISOString() } });
  };
  const asked = async () => {
    for (let turn = 0; !dialogs.get().length && turn < 200; turn++) await pause(5);
    const { kind, props } = dialogs.get().at(-1);
    answerAll();
    return [kind, props.title, props.text];
  };
  const when = at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const there = (where, next) => ['vaultGone', 'Your vault was moved', `Another window or device moved it to ${where} on ${when}, so nothing more can be saved here. ${next}`];

  cloud.vaultRevision = moved('dropbox');
  const checked = syncNow({ quiet: true });
  assert.deepEqual(await asked(), there('Dropbox', 'Open it there to carry on.'));
  await checked;
  cloud.vaultRevision = moved('local');
  const again = syncNow({ quiet: true });
  assert.deepEqual(await asked(), there('a device of yours', 'Open it on that device, under This device.'));
  await again;

  cloud.writeVault = moved('dropbox');
  const save = commit(note('A change')).catch((err) => err.code);
  assert.deepEqual(await asked(), there('Dropbox', 'Open it there to carry on. Your last change wasn’t saved: make it again there.'));
  assert.equal(await save, 'moved');
});

/** Waits until Secure Box asks something. */
async function asks() {
  for (let turn = 0; !dialogs.get().length && turn < 200; turn++) await pause(5);
}

/** The vault's file in `cloud` is deleted. Calling what this gives: it's there again as a new file, `other`'s, found only by looking for it anew. */
function deleteFrom(cloud) {
  const gone = async () => {
    throw Object.assign(new Error('Secure Box can’t find your vault any more.'), { code: 'gone' });
  };
  Object.assign(cloud, { vaultRevision: gone, readVault: gone, writeVault: gone, findAgain: gone });
  return ({ vaultRevision, readVault, writeVault, there }) => {
    cloud.findAgain = async () => void Object.assign(cloud, { vaultRevision, readVault, writeVault, there });
  };
}

test('a vault deleted, then saved again on another device: carried on with, and what only this one had stays', async () => {
  const both = applyChange(emptyVault(), note('Both'));
  const withTheirs = applyChange(both, note('Theirs'));
  const theirs = () => cloudWith(withTheirs);
  const everything = ['Both', 'Only here', 'Theirs'];

  // A check finds the new file. The other device hadn't seen the last change made here.
  const cloud = await open(await cloudWith(both));
  await commit(note('Only here'));
  deleteFrom(cloud)(await theirs());
  await syncNow({ quiet: true });
  assert.deepEqual([dialogs.get(), titles(state.vault), titles(await cloud.there()), state.syncProblem], [[], everything, everything, '']);
  assert.deepEqual(toasts.get().map((t) => [t.message, t.detail]), [['Your vault is back.', 'It was deleted from your Google Drive, and put back since.']]);

  // A save finds it: the change goes into it.
  deleteFrom(cloud)(await theirs());
  await commit(note('One more'));
  assert.deepEqual([dialogs.get(), titles(await cloud.there())], [[], [...everything, 'One more'].sort()]);

  // Nothing here that the new file lacks: it isn't written.
  const same = await cloudWith(state.vault);
  deleteFrom(cloud)(same);
  await syncNow({ quiet: true });
  assert.deepEqual([dialogs.get(), same.asked.includes('write')], [[], false]);

  // Another vault is there now: it stays as it is, and it asks what to do about this one.
  const { master: another } = await createKeyring('another test password');
  const others = Object.assign(await cloudWith(), { readVault: async () => ({ text: await (await VaultCipher.create(another)).seal(emptyVault()), rev: 'x' }), vaultRevision: async () => 'x' });
  deleteFrom(cloud)(others);
  const save = commit(note('Not there')).catch((err) => err.code);
  await asks();
  assert.equal(dialogs.get().at(-1).props.title, 'Your vault was deleted from Google Drive');
  await assert.rejects(recoverWith('retry'), /^VaultError: Another vault has taken this one’s place\./);
  answerAll();
  assert.deepEqual([await save, others.asked], ['gone', []]);
});

test('a vault deleted while it’s open and put back later: what only this device had is saved, also when that fails at first', async () => {
  const both = applyChange(emptyVault(), note('Both'));
  const cloud = await open(await cloudWith(both));
  await commit(note('Only here'));
  const again = deleteFrom(cloud);
  const checked = syncNow({ quiet: true });
  await asks();
  assert.deepEqual([dialogs.get().at(-1).props.title, state.syncProblem], ['Your vault was deleted from Google Drive', 'stale']);

  const older = await cloudWith(both); // an earlier copy of it, from a backup, say
  const { writeVault } = older;
  let full = true;
  older.writeVault = async (...args) => {
    if (full) throw Object.assign(new Error('Your Google Drive is full.'), { code: 'full' });
    return writeVault(...args);
  };
  again(older);
  await assert.rejects(recoverWith('retry'), /is full/);
  await syncNow({ quiet: true }); // it's found now, so a check says nothing more
  full = false;
  await recoverWith('retry');
  assert.deepEqual([titles(await cloud.there()), titles(state.vault), state.syncProblem, said()], [['Both', 'Only here'], ['Both', 'Only here'], '', ['Your vault is back.']]);
  answerAll(null, 'back');
  await checked;
});

test('Save with nothing changed saves nothing', async () => {
  const cloud = await open(await cloudWith(applyChange(emptyVault(), note('A note'))));
  const [item] = state.vault.items;
  assert.equal(saveItem({ ...item, title: ' A note ' }, item), '');
  await pause(5);
  assert.deepEqual([cloud.asked, state.vault.items[0].updated, state.selectedId], [[], item.updated, item.id]);
  assert.equal(saveItem({ ...item, title: 'Another title' }, item), '');
  for (let i = 0; i < 100 && state.pending.size; i++) await pause(5);
  assert.deepEqual([cloud.asked, titles(await cloud.there())], [['write'], ['Another title']]);
});

test('a place counts as used last once something was opened or signed in to, not after a first sign-in given up', () => {
  Object.assign(state, { config: { googleClientId: 'g', microsoftClientId: 'm', dropboxAppKey: 'd' } });
  const last = () => placeRows().find((row) => row.last)?.provider ?? null;
  assert.equal(last(), null);
  memory.rememberProvider('dropbox'); // (written by an earlier version on the way to Dropbox's page)
  assert.equal(last(), null);
  memory.saveHint('me@example.com', 'dropbox');
  assert.equal(last(), 'dropbox');
  localStorage.removeItem('secure-box.loginHint.dropbox');
  memory.rememberDeviceChoice({ kid: 'k', where: 'folder' });
  memory.rememberProvider('local');
  assert.equal(last(), 'local');
});

/** What a browser says was dropped: { name: text }, a folder holding more of them, and null for what it can't read. */
const droppedEntries = (tree) =>
  Object.entries(tree).map(([name, what]) => {
    const lost = (failed) => queueMicrotask(() => failed(new DOMException('A requested file or directory could not be found at the time an operation was processed.', 'NotFoundError')));
    if (what === null || typeof what === 'string') return { name, isFile: true, isDirectory: false, file: (done, failed) => (what === null ? lost(failed) : done(new File([what], name))) };
    let rest = what.lost ? null : droppedEntries(what);
    return { name, isFile: false, isDirectory: true, createReader: () => ({ readEntries: (done, failed) => (rest ? done(rest.splice(0, 2)) : lost(failed)) }) };
  });
const dropOf = (tree) => ({ items: droppedEntries(tree).map((entry) => ({ webkitGetAsEntry: () => entry })), files: [] });

test('a dropped folder: one file that can’t be read doesn’t keep the others out, and it’s named', async () => {
  const cloud = await open(await cloudWith());
  const added = () => state.vault.files.map((f) => `${state.vault.folders.find((x) => x.id === f.folder)?.name || ''}/${f.name}`).sort();
  await uploadFromDrop(dropOf({ Trip: { '1.txt': '1', '2.txt': null, '3.txt': '3', Day: { '4.txt': '4' } }, 'alone.txt': 'a' }));
  for (let i = 0; i < 400 && added().length < 4; i++) await pause(5);
  assert.deepEqual(added(), ['/alone.txt', 'Day/4.txt', 'Trip/1.txt', 'Trip/3.txt']);
  assert.equal((await cloud.there()).files.length, 4);
  assert.deepEqual(toasts.get().map((n) => [n.message, n.detail, n.button]), [['“2.txt” couldn’t be read, so it wasn’t added', 'Check that it opens, then add it again.', 'Got it']]);
  toasts.set([]);
  await uploadFromDrop(dropOf({ Many: { a: null, b: null, c: null, d: null, 'e.txt': 'e' } }));
  for (let i = 0; i < 400 && !toasts.get().length; i++) await pause(5);
  assert.deepEqual(toasts.get().map((n) => [n.message, n.detail]), [['4 files couldn’t be read, so they weren’t added', '“a”, “b” and 2 more. Check that they open, then add them again.']]);
  for (let i = 0; i < 400 && files.unfinished(); i++) await pause(5);
  // An empty folder: nothing happens, and it says why.
  toasts.set([]);
  await uploadFromDrop(dropOf({ Empty: { Inside: {} } }));
  await pause(20);
  assert.deepEqual(said(), ['“Empty” is empty: there’s nothing to upload.']);
  assert.ok(!files.unfinished());
  // Stopped while it's read: no more is added, and nothing is said.
  toasts.set([]);
  const before = added().length;
  let give;
  const slow = { name: 'Slow', isFile: false, isDirectory: true, createReader: () => ({ readEntries: (done) => (give = () => done(droppedEntries({ 'late.txt': 'l', 'lost.txt': null }))) }) };
  await uploadFromDrop({ items: [{ webkitGetAsEntry: () => slow }], files: [] });
  await files.stopAll();
  give();
  await pause(50);
  assert.deepEqual([added().length, said(), files.unfinished()], [before, [], false]);
});

test('a download that fails says which file, and why', async (t) => {
  await open(await cloudWith());
  const had = { body: document.body, baseURI: document.baseURI, createElement: document.createElement, streaming: state.streaming };
  // (The frame is taken away after two minutes: that doesn't keep the tests going.)
  globalThis.setTimeout = (run, ms, ...rest) => (ms > 60_000 ? setTimeout(run, ms, ...rest).unref() : setTimeout(run, ms, ...rest));
  t.after(() => (Object.assign(document, had), (state.streaming = had.streaming), (globalThis.setTimeout = setTimeout)));
  const frames = [];
  Object.assign(document, { baseURI: 'https://box.test/', body: { append: (frame) => frames.push(frame) }, createElement: () => Object.assign(new EventTarget(), { setAttribute() {}, remove() {} }) });
  state.streaming = true;
  const said2 = () => toasts.get().map((n) => [n.message, n.detail]);
  const answers = async (text) => {
    toasts.set([]);
    await download({ id: 'f1', name: 'Film.mp4', blob: 'b1' });
    const frame = frames.at(-1);
    frame.contentDocument = { body: { textContent: text } };
    frame.dispatchEvent(new Event('load'));
    await pause();
    return said2();
  };
  assert.deepEqual(await answers('Google Drive is having problems on its side. Try again in a few minutes.'), [['Couldn’t download “Film.mp4”', 'Google Drive is having problems on its side. Try again in a few minutes.']]);
  assert.deepEqual(await answers('x'.repeat(300)), [['Couldn’t download “Film.mp4”', 'Try again.']]);
  assert.deepEqual(await answers(''), []); // the browser took it as a download
});
