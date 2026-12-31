// A whole vault in Dropbox (core/backend.js, createDropboxBackend), against the stand-in: made,
// opened, saved, found again, deleted, moved away and moved here, with real encryption, so what
// ends up in Dropbox is the same vault as in any other place.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCloudBackend, createDropboxBackend, createOneDriveBackend, trashCopies } from '../src/core/backend.js';
import { createPieceWriter, decryptFile, encryptFile, layout } from '../src/core/fileformat.js';
import { createKeyring, serializeKeyring } from '../src/core/keyring.js';
import { checkPlace, copyFiles, encryptedSize, lookAt } from '../src/core/transfer.js';
import { VaultCipher, applyChange, emptyVault, makeFileEntry, movedNote, movedNoteText } from '../src/core/vault.js';
import { MB, StandInDropbox } from './stand-in-dropbox.mjs';
import './like-chrome.mjs';

const KEYRING = '/Secure Box Key Ring.json';
const VAULT = '/Secure Box Vault.json';
const signedIn = (token = 'token') => ({ accessToken: token, expiresAt: Date.now() + 4 * 3_600_000, identity: { email: 'you@example.com', sub: 'dbid:AAAyou' } });
const random = (n) => {
  const data = new Uint8Array(n);
  for (let at = 0; at < n; at += 65536) crypto.getRandomValues(data.subarray(at, Math.min(n, at + 65536)));
  return data;
};

/** Runs `body(dropbox, backend, auth)` against a stand-in Dropbox, with waits a hundred times shorter. */
async function withVault(body, options = {}) {
  const dropbox = new StandInDropbox(options);
  const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, warn: console.warn };
  globalThis.fetch = dropbox.fetch;
  globalThis.setTimeout = (fn, ms, ...args) => real.setTimeout(fn, ms / 100, ...args);
  console.warn = () => {};
  const auth = signedIn();
  try {
    return await body(dropbox, createDropboxBackend(auth), auth);
  } finally {
    globalThis.fetch = real.fetch;
    globalThis.setTimeout = real.setTimeout;
    console.warn = real.warn;
  }
}

/** Stores `data` as the encrypted copy `name`. */
async function store(backend, name, data) {
  const send = await backend.openUpload({ name, size: data.length });
  let id = null;
  for (let at = 0; at < data.length; at += send.pieceSize) id = await send(data.subarray(at, at + send.pieceSize), at, data.length);
  return id;
}

/** A file encrypted into `backend` as an upload does it; resolves with its vault entry. */
async function addFile(backend, name, data) {
  const id = crypto.randomUUID();
  const file = new File([data], name, { type: 'application/octet-stream' });
  const plan = layout({ size: file.size, thumbBytes: 0 });
  const send = await backend.openUpload({ name: id, size: plan.total });
  const writer = createPieceWriter({ total: plan.total, send, pieceSize: send.pieceSize });
  const meta = await encryptFile({ file, fileId: id, write: (b) => writer.write(b) });
  return makeFileEntry({ id, name, type: file.type, size: file.size, folder: null, blob: id, key: meta.key, chunk: meta.chunk, thumbBytes: meta.thumbBytes });
}

/** Two key rings of one vault (before and after a new master password), and one of another vault. */
const rings = (async () => {
  const mine = await createKeyring('a password of mine');
  const changed = await createKeyring('a new password of mine', mine.master);
  const other = await createKeyring('somebody else’s password');
  return { master: mine.master, kid: mine.doc.kid, mine: serializeKeyring(mine.doc), changed: serializeKeyring(changed.doc), other: serializeKeyring(other.doc) };
})();

test('every cloud offers what the app asks of one', () => {
  const [google, microsoft, dropbox] = [createCloudBackend, createOneDriveBackend, createDropboxBackend].map((make) => Object.keys(make(signedIn())));
  assert.deepEqual(microsoft.filter((name) => !dropbox.includes(name)), []);
  assert.deepEqual(google.filter((name) => microsoft.includes(name) && !dropbox.includes(name)), []);
});

test('a vault in Dropbox: the same three things under the same names, opened and saved again', async () => {
  const { master, kid, mine } = await rings;
  const cipher = await VaultCipher.create(master);
  await withVault(async (dropbox, backend) => {
    assert.deepEqual(await backend.load(), { keyring: null, vault: null });
    assert.equal(lookAt(await backend.load(), kid).kind, 'empty');
    const first = await backend.create({ keyringText: mine, vaultText: await cipher.seal(emptyVault()), kid });
    const entry = await addFile(backend, 'notes.txt', random(3000));
    const vault = applyChange(emptyVault(), { op: 'file-put', file: entry });
    const sealed = await cipher.seal(vault);
    assert.equal(await backend.vaultRevision(), first);
    const second = await backend.writeVault(sealed, first);
    assert.deepEqual(dropbox.paths(), [`/Encrypted files/${entry.blob}`, KEYRING, VAULT].sort());
    assert.ok(!dropbox.text(VAULT).includes('notes.txt'), 'nothing readable');

    // Another device (or this one tomorrow).
    const elsewhere = createDropboxBackend(signedIn());
    const loaded = await elsewhere.load();
    assert.deepEqual(loaded, { keyring: mine, vault: { text: sealed, rev: second } });
    assert.equal(lookAt(loaded, kid).kind, 'same');
    const { vault: opened } = await checkPlace({ backend: elsewhere, cipher, kid, files: [entry] });
    assert.deepEqual(opened, vault);
    const plain = await new Blob(await decryptFile(await elsewhere.readRange(entry.blob, 0, encryptedSize(entry) - 1), entry)).arrayBuffer();
    assert.equal(plain.byteLength, 3000);

    // It saves; the first device's next save sees that, and doesn't go over it.
    const third = await elsewhere.writeVault(await cipher.seal(emptyVault()), second);
    assert.equal(await backend.vaultRevision(), third);
    await assert.rejects(backend.writeVault(sealed, second), { code: 'conflict' });
    assert.equal((await backend.readVault()).rev, third);
    // A new master password: over the key ring there.
    await backend.saveKeyring('{"new":"ring"}');
    assert.equal(dropbox.text(KEYRING), '{"new":"ring"}');
    // Earlier versions of both.
    assert.deepEqual((await backend.versions('vault')).map((v) => v.id), [second, first]);
    assert.equal(await backend.readVersion('vault', second), sealed);
    assert.equal((await backend.versions('keyring')).length, 1);
  });
});

test('a vault made meanwhile on another device is never written over', async () => {
  const { mine, other } = await rings;
  await withVault(async (dropbox, backend) => {
    await backend.load();
    await createDropboxBackend(signedIn()).create({ keyringText: other, vaultText: '{"theirs":1}' });
    await assert.rejects(backend.create({ keyringText: mine, vaultText: '{"mine":1}' }), { code: 'exists' });
    assert.deepEqual([dropbox.text(KEYRING), dropbox.text(VAULT)], [other, '{"theirs":1}']);
  });
});

test('encrypted copies: stored by name, found again, missing ones told, and room asked before anything is sent', async () => {
  const [A, B, C] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await withVault(async (dropbox, backend) => {
    await backend.create({ keyringText: '{}', vaultText: '{"v":1}' });
    await backend.load();
    const data = random(5000);
    assert.equal(await store(backend, A, data), `/Encrypted files/${A}`);
    assert.ok(Buffer.from(await backend.readBytes(A, 100, 199)).equals(Buffer.from(data.subarray(100, 200))));
    const arg = `{"path":"/Encrypted files/${A}"}`;
    const download = 'https://content.dropboxapi.com/2/files/download';
    assert.deepEqual(await backend.describe({ blob: A }), {
      source: 'link',
      links: [{ url: download, arg, token: 'token', place: 'Dropbox' }, { url: `${download}?arg=${encodeURIComponent(arg)}`, token: 'token', place: 'Dropbox' }],
    });
    const quicker = await backend.quicker({ blob: A });
    assert.ok(Buffer.from(await (await fetch(quicker.url)).arrayBuffer()).equals(Buffer.from(data)));
    // One stored by another device since is found; one that isn't there says so.
    dropbox.put(`/Encrypted files/${B}`, random(10));
    assert.deepEqual(await backend.absent([A, B, C]), [C]);
    assert.deepEqual([...(await backend.listBlobs())].sort(), [[A, { size: 5000 }], [B, { size: 10 }]].sort());
    await assert.rejects(backend.readBytes(C, 0, 1), { code: 'not-found', message: 'This file’s encrypted copy is missing from your Dropbox.' });
    // Deleted, and put back, outside Secure Box: seen when looked at afresh.
    dropbox.delete(`/Encrypted files/${A}`);
    assert.deepEqual(await backend.absent([A, B], { fresh: true }), [A]);
    dropbox.put(`/Encrypted files/${A}`, data);
    assert.deepEqual(await backend.absent([A, B], { fresh: true }), []);
    // Only ever names a vault uses.
    await assert.rejects(backend.readBytes('../Secure Box Key Ring.json', 0, 1), /Not an encrypted copy/);
    await assert.rejects(backend.trash('Secure Box Vault.json'), /Not an encrypted copy/);

    // Too big for what's left: told at once, with nothing sent.
    dropbox.others = dropbox.allocated - dropbox.used() - 1 * MB;
    const before = dropbox.calls.length;
    const big = createDropboxBackend(signedIn());
    await assert.rejects(big.openUpload({ name: C, size: 2 * MB }), { code: 'quota' });
    assert.deepEqual(dropbox.calls.slice(before).map((c) => c.route), ['users/get_space_usage']);
    // Two that fit only one at a time: the second waits for no surprise at the end either.
    const send = await big.openUpload({ name: C, size: 700 * 1024 });
    await assert.rejects(big.openUpload({ name: crypto.randomUUID(), size: 700 * 1024 }), { code: 'quota' });
    await send.abort();
    await big.openUpload({ name: crypto.randomUUID(), size: 700 * 1024 });
  });
});

test('deleting copies: one, or many in one request; one gone already counts, and its room is there at once', async () => {
  await withVault(async (dropbox, backend) => {
    const names = Array.from({ length: 5 }, () => crypto.randomUUID());
    for (const name of names) await store(backend, name, random(200));
    assert.deepEqual(await backend.absent(names), []);
    await backend.trash(names[0]);
    await backend.trash(names[0]);
    assert.deepEqual(await backend.absent(names), [names[0]]);
    dropbox.delete(`/Encrypted files/${names[1]}`);
    const gone = [];
    dropbox.calls.length = 0;
    assert.deepEqual(await trashCopies(backend, names, { onTrashed: (name) => gone.push(name) }), []);
    assert.deepEqual(gone, names);
    assert.equal(dropbox.routes('files/delete_batch').length, 1);
    assert.deepEqual(dropbox.paths(), []);
    assert.deepEqual(await backend.absent(names), names);

    // Filled from outside a moment after its free space was asked: Dropbox says so at the end of
    // that upload, and the next is told before it's sent. One deleted: there's room again at once.
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    await store(backend, a, random(1000));
    dropbox.others = dropbox.allocated - dropbox.used();
    const full = { code: 'quota', message: 'Your Dropbox is full. Free up space, then try again.' };
    await assert.rejects(store(backend, b, random(900)), full);
    dropbox.calls.length = 0;
    await assert.rejects(backend.openUpload({ name: b, size: 900 }), full);
    assert.deepEqual(dropbox.calls.map((c) => c.route), ['users/get_space_usage']);
    await trashCopies(backend, [a]);
    await store(backend, b, random(900));
    assert.equal(dropbox.paths().length, 1);

    // One Dropbox keeps: named, with why, and still known to be there.
    dropbox.next('files/delete_v2', { status: 409, error: { '.tag': 'other' } });
    const [stayed] = await trashCopies(backend, [b]);
    assert.equal(stayed.name, b);
    assert.equal(stayed.err.code, 'drive');
    assert.deepEqual(await backend.absent([b]), []);
  });
});

test('a vault deleted outside Secure Box is “gone”, and found again once restored', async () => {
  await withVault(async (dropbox, backend) => {
    const rev = await backend.create({ keyringText: '{"k":1}', vaultText: '{"v":1}' });
    dropbox.delete(VAULT);
    await assert.rejects(backend.vaultRevision(), { code: 'gone', message: 'Your vault was deleted from Dropbox.' });
    await assert.rejects(backend.readVault(), { code: 'gone' });
    await assert.rejects(backend.writeVault('{"v":2}', rev), { code: 'conflict' }); // read again next, which says it's gone
    assert.equal(dropbox.text(VAULT), undefined, 'never quietly made again');
    await assert.rejects(backend.findAgain(), { code: 'gone', message: 'Secure Box still can’t find your vault in your Dropbox.' });
    dropbox.put(VAULT, '{"v":1}');
    await backend.findAgain();
    assert.equal((await backend.readVault()).text, '{"v":1}');
  });
});

test('“Save it again”: over its own key ring, never over another vault’s, and never over a vault that’s back', async () => {
  const { kid, mine, changed, other } = await rings;
  const start = (after) =>
    withVault(async (dropbox, backend) => {
      await backend.create({ keyringText: mine, vaultText: '{"v":1}' });
      await after(dropbox, (vaultText) => backend.recreate({ keyringText: changed, vaultText, kid }), backend);
    });
  // Only the vault's file was deleted.
  await start(async (dropbox, saveAgain, backend) => {
    dropbox.delete(VAULT);
    const rev = await saveAgain('{"v":2}');
    assert.deepEqual([dropbox.text(KEYRING), dropbox.text(VAULT)], [changed, '{"v":2}']);
    assert.equal(await backend.vaultRevision(), rev);
  });
  // All of it.
  await start(async (dropbox, saveAgain) => {
    for (const path of dropbox.paths()) dropbox.delete(path);
    await saveAgain('{"v":2}');
    assert.deepEqual([dropbox.text(KEYRING), dropbox.text(VAULT)], [changed, '{"v":2}']);
  });
  // Another vault was set up there since: not over its key ring.
  await start(async (dropbox, saveAgain) => {
    for (const path of dropbox.paths()) dropbox.delete(path);
    dropbox.put(KEYRING, other);
    await assert.rejects(saveAgain('{"v":2}'), { code: 'exists' });
    assert.deepEqual([dropbox.text(KEYRING), dropbox.text(VAULT)], [other, undefined]);
  });
  // It was restored, or another device saved it again: that one stays.
  await start(async (dropbox, saveAgain) => {
    dropbox.put(VAULT, '{"v":"back"}');
    await assert.rejects(saveAgain('{"v":2}'), { code: 'exists' });
    assert.equal(dropbox.text(VAULT), '{"v":"back"}');
  });
});

test('a vault moved away leaves a note; its key ring and files go; a new vault takes the note’s place', async () => {
  const { mine, other } = await rings;
  await withVault(async (dropbox, backend) => {
    await backend.create({ keyringText: mine, vaultText: '{"v":1}' });
    for (let i = 0; i < 3; i++) await store(backend, crypto.randomUUID(), random(50));
    await backend.retire(movedNoteText('google'));
    assert.deepEqual(dropbox.paths(), [VAULT]);
    assert.equal(movedNote(dropbox.text(VAULT)).to, 'google');
    assert.equal(lookAt(await backend.load(), 'kid').kind, 'empty');
    // Made right after (in the same window), and on another device.
    await backend.createVault('{"v":2}');
    assert.equal(dropbox.text(VAULT), '{"v":2}');
    await backend.retire(movedNoteText('microsoft'));
    const elsewhere = createDropboxBackend(signedIn());
    await elsewhere.load();
    await elsewhere.create({ keyringText: mine, vaultText: '{"v":3}' });
    assert.equal(dropbox.text(VAULT), '{"v":3}');
    // The note was replaced meanwhile by another device's vault: not over that.
    await elsewhere.retire(movedNoteText('google'));
    await backend.load();
    dropbox.put(VAULT, '{"v":"theirs"}');
    await assert.rejects(backend.createVault('{"v":4}'), { code: 'conflict' });
    assert.equal(dropbox.text(VAULT), '{"v":"theirs"}');
    // Its key ring stayed with the note (clearing the old place was cut off there): a new vault
    // takes that place too, but not that of one another device made meanwhile.
    dropbox.put(VAULT, movedNoteText('google'));
    dropbox.put(KEYRING, other);
    await backend.load();
    await backend.create({ keyringText: mine, vaultText: '{"v":5}' });
    assert.deepEqual([dropbox.text(KEYRING), dropbox.text(VAULT)], [mine, '{"v":5}']);
    dropbox.put(VAULT, movedNoteText('google'));
    await backend.load();
    dropbox.put(KEYRING, other);
    await assert.rejects(backend.create({ keyringText: mine, vaultText: '{"v":6}' }), { code: 'conflict' });
    assert.equal(dropbox.text(KEYRING), other);
    assert.equal(movedNote(dropbox.text(VAULT)).to, 'google');
  });
});

test('deleting the vault removes all of it, and nothing else in the folder', async () => {
  await withVault(async (dropbox, backend) => {
    await backend.create({ keyringText: '{}', vaultText: '{"v":1}' });
    for (let i = 0; i < 3; i++) await store(backend, crypto.randomUUID(), random(50));
    dropbox.put('/My own notes.txt', 'left alone');
    await backend.removeAll();
    assert.deepEqual(dropbox.paths(), ['/My own notes.txt']);
    assert.deepEqual(await backend.load(), { keyring: null, vault: null });
    await backend.removeAll(); // twice is fine
    await backend.create({ keyringText: '{}', vaultText: '{"v":2}' });
    assert.equal((await backend.readVault()).text, '{"v":2}');
  });
});

test('a vault moves from one Dropbox to another whole, and picks up where it stopped', async () => {
  const { master, kid, mine } = await rings;
  const cipher = await VaultCipher.create(master);
  const [from, to] = [new StandInDropbox({ account: 'dbid:FROM' }), new StandInDropbox({ account: 'dbid:TO' })];
  from.tokens = new Map([['from', 'dbid:FROM']]);
  to.tokens = new Map([['to', 'dbid:TO']]);
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => (init.headers.Authorization === 'Bearer from' ? from : to).fetch(url, init);
  try {
    const old = createDropboxBackend(signedIn('from'));
    const next = createDropboxBackend(signedIn('to'));
    await old.create({ keyringText: mine, vaultText: await cipher.seal(emptyVault()) });
    const entries = [];
    for (const [name, size] of [['a.txt', 3000], ['b.jpg', 9 * MB], ['c.txt', 10], ['d.txt', 20_000]]) entries.push(await addFile(old, name, random(size)));
    const vault = applyChange(emptyVault(), { op: 'batch', changes: entries.map((file) => ({ op: 'file-put', file })) });
    await next.load();
    await copyFiles({ from: old, to: next, files: [entries[0]] }); // it stopped after the first
    from.delete(`/Encrypted files/${entries[2].blob}`); // and one is missing at the old place
    const result = await copyFiles({ from: old, to: next, files: entries });
    assert.deepEqual([result.copied, result.kept, result.missing.map((f) => f.name)], [2, 1, ['c.txt']]);
    assert.equal(to.crossed, 0, 'several at once never cross');
    await next.create({ keyringText: mine, vaultText: await cipher.seal(vault), kid });
    const there = await checkPlace({ backend: next, cipher, kid, files: entries, skip: new Set([entries[2].id]) });
    assert.equal(there.vault.files.length, 4);
    for (const i of [0, 1, 3]) {
      const path = `/encrypted files/${entries[i].blob}`;
      assert.ok(Buffer.from(to.files.get(path).bytes).equals(Buffer.from(from.files.get(path).bytes)), 'the same bytes');
    }
    await old.retire(movedNoteText('dropbox'));
    assert.equal(movedNote(from.text(VAULT)).to, 'dropbox');
  } finally {
    globalThis.fetch = real;
  }
});

test('many small files going to Dropbox go together', async () => {
  await withVault(async (dropbox, backend) => {
    const files = Array.from({ length: 70 }, () => crypto.randomUUID()).map((blob) => ({ blob, name: blob, bytes: 500 }));
    const from = { readRange: async () => new Blob([random(500)]).stream() };
    assert.equal((await copyFiles({ from, to: backend, files })).copied, 70);
    assert.equal(dropbox.paths().length, 70);
    const sent = dropbox.routes('files/upload_session/append_batch').map((c) => c.arg.entries.length);
    assert.equal(sent.reduce((n, k) => n + k), 70);
    assert.ok(sent.length <= 4, `a few requests, not ${sent.length}`);
  });
});

test('many files going to Dropbox: three are sent at a time, also while it puts others in their place', async () => {
  await withVault(async (dropbox, backend) => {
    const size = 4 * MB + 100;
    const data = random(size);
    const files = Array.from({ length: 12 }, () => crypto.randomUUID()).map((blob) => ({ blob, name: blob, bytes: size }));
    const from = { readRange: async () => new Blob([data]).stream() };
    dropbox.takes = 20_000; // 200 ms here, and 5 ms to send one
    let now = 0;
    let most = 0;
    const answer = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (!url.endsWith('/upload_session/start')) return answer(url, init);
      most = Math.max(most, ++now);
      await new Promise((resolve) => setTimeout(resolve, 500));
      now--;
      return answer(url, init);
    };
    assert.equal((await copyFiles({ from, to: backend, files })).copied, 12);
    assert.equal(most, 3);
    const places = dropbox.routes('files/upload_session/finish_batch_v2').map((c) => c.arg.entries.length);
    assert.ok(places.length <= 3, `not one for every three: ${places}`);
    assert.equal(dropbox.crossed, 0);
  });
});

test('an access the cloud refuses is over, in every cloud, until there’s a new one; and whether it was ended early', async () => {
  const dropboxSays = (tag) => () => new Response(JSON.stringify({ error_summary: `${tag}/`, error: { '.tag': tag } }), { status: 401 });
  const refusals = {
    google: [createCloudBackend, () => new Response(JSON.stringify({ error: { code: 401, errors: [{ reason: 'authError' }] } }), { status: 401 })],
    microsoft: [createOneDriveBackend, () => new Response(JSON.stringify({ error: { code: 'InvalidAuthenticationToken' } }), { status: 401 })],
    dropbox: [createDropboxBackend, dropboxSays('invalid_access_token')],
  };
  const real = { fetch: globalThis.fetch, warn: console.warn };
  console.warn = () => {};
  try {
    for (const [name, [make, refuse]] of Object.entries(refusals)) {
      const auth = signedIn();
      const lasts = auth.expiresAt;
      const backend = make(auth);
      globalThis.fetch = async () => refuse();
      assert.equal(backend.tokenExpiresAt(), lasts, name);
      assert.equal(backend.endedEarly(), false, name);
      // One it had before, refused late: it says nothing about the one in use.
      const load = backend.load();
      auth.accessToken = 'a newer one';
      await assert.rejects(load, { code: 'expired' }, name);
      assert.equal(backend.tokenExpiresAt(), lasts, name);
      for (let again = 0; again < 2; again++) {
        await assert.rejects(backend.load(), { code: 'expired' }, name);
        assert.equal(backend.tokenExpiresAt(), 0, `${name}: Reconnect is offered, though its time isn’t up`);
        assert.equal(backend.endedEarly(), true, name);
        assert.equal(auth.expiresAt, 0, `${name}: no other vault is opened with it either`);
      }
      Object.assign(auth, { accessToken: 'a new one', expiresAt: Date.now() + 30_000 });
      assert.deepEqual([backend.tokenExpiresAt(), backend.endedEarly()], [auth.expiresAt, false], name);
      if (name === 'dropbox') globalThis.fetch = async () => dropboxSays('expired_access_token')();
      await assert.rejects(backend.load(), { code: 'expired' }, name);
      assert.deepEqual([backend.tokenExpiresAt(), backend.endedEarly()], [0, false], `${name}: its time was up`);
    }
    // Dropbox says itself that an access ran out, whatever this computer's clock makes of it.
    const auth = signedIn();
    const told = [];
    const backend = createDropboxBackend(auth, { onTakenBack: () => told.push('taken back') });
    await assert.rejects(backend.load(), { code: 'expired' });
    assert.deepEqual([backend.endedEarly(), told], [false, []]);
    Object.assign(auth, signedIn('another'));
    globalThis.fetch = async () => dropboxSays('invalid_access_token')();
    await assert.rejects(backend.load(), { code: 'expired' });
    assert.deepEqual([backend.endedEarly(), told], [true, ['taken back']]);
  } finally {
    globalThis.fetch = real.fetch;
    console.warn = real.warn;
  }
});

test('Dropbox: the app’s whole folder deleted there: restored before the next sign-in, or listed nowhere any more', async () => {
  const { master, kid, mine } = await rings;
  const cipher = await VaultCipher.create(master);
  const vaultText = await cipher.seal(emptyVault());
  /** What a sign-in at Dropbox does there: a new access, and a new folder if the old one is still deleted. */
  const signInAgain = (dropbox, auth) => {
    const token = `token${dropbox.takenBack.size + 1}`;
    dropbox.tokens.set(token, 'dbid:AAAyou');
    dropbox.deletedFolder = null;
    Object.assign(auth, signedIn(token));
  };
  await withVault(async (dropbox, backend, auth) => {
    const rev = await backend.create({ keyringText: mine, vaultText, kid });
    const copy = await addFile(backend, 'a.txt', random(900));
    dropbox.deleteAppFolder();
    await assert.rejects(backend.vaultRevision(), { code: 'expired' });
    assert.equal(backend.endedEarly(), true, 'the Reconnect dialog can say why, and what to do first');
    // Restored there first: all of it is back, also for the open vault.
    assert.equal(dropbox.restoreAppFolder(), true);
    signInAgain(dropbox, auth);
    assert.equal(await backend.vaultRevision(), rev);
    assert.equal((await backend.readBytes(copy.blob, 0, 9)).byteLength, 10);

    // Signed in first: there's a new, empty folder, and nothing to restore.
    dropbox.deleteAppFolder();
    await assert.rejects(backend.vaultRevision(), { code: 'expired' });
    signInAgain(dropbox, auth);
    assert.equal(dropbox.restoreAppFolder(), false);
    await assert.rejects(backend.vaultRevision(), { code: 'gone' });
    assert.equal(await backend.restorable(), false);
    assert.deepEqual(await backend.load(), { keyring: null, vault: null });
    // Saved again from what's open; then only its file is deleted: that one can be restored there.
    await backend.recreate({ keyringText: mine, vaultText, kid });
    assert.equal(await backend.restorable(), false, 'it’s there');
    dropbox.delete(VAULT);
    await assert.rejects(backend.vaultRevision(), { code: 'gone' });
    assert.equal(await backend.restorable(), true);
  });
});
