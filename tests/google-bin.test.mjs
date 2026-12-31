// Google Drive's bin (backend.js, createCloudBackend). Drive takes a folder there, and out again, at
// once, but goes on listing what's in it as it was for some seconds. What Secure Box says and does
// then has to be right all the same: a vault taken out of the bin has its files, one put there is
// gone, and a move never counts a copy as there that's in the bin.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { createCloudBackend } from '../src/core/backend.js';
import { movedNoteText } from '../src/core/vault.js';
import { StandInDrive } from './stand-in-drive.mjs';
import './like-chrome.mjs';

const LAG = 10_000;
const auth = () => ({ accessToken: 'gtoken', expiresAt: Date.now() + 3_600_000, identity: { email: 'me@gmail.example.com', sub: 'g-1' } });
const FOLDER = 'application/vnd.google-apps.folder';
const names = (n) => Array.from({ length: n }, () => crypto.randomUUID());
const text = (data) => new TextEncoder().encode(data);

let now;
/** A Drive whose time stands still until `pass`. */
function driveWith(options = {}) {
  now = 1_000_000;
  const drive = new StandInDrive({ lag: LAG, clock: () => now, ...options });
  globalThis.fetch = drive.fetch;
  return drive;
}
const pass = (ms = 3 * LAG) => (now += ms);
/** Puts a vault there as Secure Box makes one, with an encrypted copy for each of `copies`. */
function vaultIn(drive, copies = [], { kid = 'kid1', inside = [] } = {}) {
  const root = drive.make({ name: 'Secure Box', mimeType: FOLDER, parents: inside, appProperties: { secureBox: 'root' } });
  const files = drive.make({ name: 'Encrypted files', mimeType: FOLDER, parents: [root.id], appProperties: { secureBox: 'files' } });
  const keyring = drive.make({ name: 'Secure Box Key Ring.json', parents: [root.id], appProperties: { secureBox: 'keyring', kid } }, text(`{"format":"secure-box-keyring","kid":"${kid}"}`));
  const vault = drive.make({ name: 'Secure Box Vault.json', parents: [root.id], appProperties: { secureBox: 'vault', kid } }, text(`{"format":"secure-box-vault","kid":"${kid}"}`));
  const blobs = copies.map((name) => drive.make({ name, parents: [files.id], appProperties: { secureBox: 'blob', blob: name } }, text(`copy ${name}`)));
  pass(); // made some time ago
  return { root, files, keyring, vault, blobs };
}
const opened = async () => {
  const backend = createCloudBackend(auth());
  await backend.load();
  return backend;
};
const textOf = async (backend, name) => new TextDecoder().decode(await backend.readBytes(name, 0, 40));
const { fetch } = globalThis;
beforeEach(() => mock.method(console, 'warn', () => {}));
afterEach(() => {
  mock.restoreAll();
  globalThis.fetch = fetch;
});

for (const many of [3, 60]) {
  test(`a vault taken out of the bin has all its ${many} files at once, though Drive doesn’t list them yet`, async () => {
    const copies = names(many);
    const drive = driveWith();
    const there = vaultIn(drive, copies);
    drive.bin(there.blobs[0]); // deleted in Secure Box before: it's in the bin by itself, and stays there
    drive.bin(there.root);
    pass();
    const backend = createCloudBackend(auth());
    assert.equal((await backend.load()).inBin, true);
    await backend.restoreFromBin();
    const loaded = await backend.load();
    assert.ok(loaded.keyring && loaded.vault, 'the vault is found again');
    const [deleted, first, ...rest] = copies;
    assert.equal(await textOf(backend, first), `copy ${first}`, 'a file opens at once');
    assert.deepEqual(await backend.absent([first, ...rest]), [], 'none is called missing');
    assert.deepEqual(await backend.absent(copies), [deleted], 'but one that was deleted by itself is');
    const really = crypto.randomUUID();
    assert.deepEqual(await backend.absent([...rest, really]), [really], 'and one that never was there');
    await assert.rejects(backend.readRange(really, 0, 1), { code: 'not-found' });
    pass();
    assert.deepEqual(await backend.absent(rest, { fresh: true }), []);
    assert.equal((await backend.listBlobs()).size, copies.length - 1);
  });
}

test('while Drive goes on taking a vault’s files out of its bin, one by one, none is ever called missing', async () => {
  for (let step = 1; step <= 40; step++) {
    const copies = names(step % 2 ? 30 : 12);
    const drive = driveWith({ lag: (f) => (f.lagsBy ??= 200 + Math.random() * 6000) }); // each file in its own time
    const there = vaultIn(drive, copies);
    drive.bin(there.root);
    pass(60_000);
    const answer = drive.fetch;
    globalThis.fetch = async (...args) => {
      now += step * 25; // time goes by with every request
      return answer(...args);
    };
    const backend = createCloudBackend(auth());
    await backend.load();
    await backend.restoreFromBin();
    await backend.load();
    for (let look = 0; look < 4; look++) {
      assert.deepEqual(await backend.absent(copies, { fresh: look % 2 === 1 }), [], `step ${step}, look ${look}`);
      assert.equal(await textOf(backend, copies[look]), `copy ${copies[look]}`);
      now += 500;
    }
  }
});

test('a vault put in the bin is gone from its place at once: another can take it', async () => {
  const old = names(5);
  const drive = driveWith();
  const there = vaultIn(drive, old, { kid: 'theirs' });
  const backend = await opened();
  await backend.removeAll();
  assert.equal(drive.list().filter((x) => x.startsWith('bin: ')).length, 9, 'its two folders, key ring, vault and files');
  assert.deepEqual(await backend.load(), { keyring: null, vault: null, inBin: true, savedLast: '' }, 'nothing is there any more');
  assert.equal((await backend.listBlobs()).size, 0, 'nor any of its files');
  const rev = await backend.create({ keyringText: '{"kid":"mine"}', vaultText: '{"vault":"mine"}', kid: 'mine' });
  await (await backend.openUpload({ name: old[0], size: 4 }))(text('mine'), 0, 4); // (even one of the same name)
  const loaded = await backend.load();
  assert.deepEqual([loaded.keyring, loaded.vault.text, loaded.vault.rev], ['{"kid":"mine"}', '{"vault":"mine"}', rev], 'the new vault, not the one in the bin');
  assert.deepEqual([...(await backend.listBlobs())], [[old[0], { size: 4 }]]);
  assert.deepEqual([there.root, ...there.blobs].map((f) => f.trashed), [true, ...old.map(() => false)], 'the old one is in the bin as a whole');
  pass();
  const later = await opened();
  assert.deepEqual([...(await later.listBlobs())], [[old[0], { size: 4 }]]);
});

test('“Restore it” for a vault that was taken out of the bin by hand meanwhile: another one in there stays there', async () => {
  for (const open of [true, false]) {
    for (const wait of [0, 3000, 60_000]) {
      const when = `${open ? 'open' : 'at the start page'}, ${wait} ms later`;
      const copies = names(6);
      const drive = driveWith();
      const older = vaultIn(drive, names(2), { kid: 'older' });
      drive.bin(older.root);
      const there = vaultIn(drive, copies);
      const backend = createCloudBackend(auth());
      if (open) await backend.load();
      drive.bin(there.root);
      pass();
      if (open) await assert.rejects(backend.vaultRevision(), { code: 'trashed' }, when);
      else assert.equal((await backend.load()).inBin, true, when);
      drive.bin(there.root, false);
      pass(wait);
      await backend.restoreFromBin();
      assert.equal(drive.trashed(older.root), true, `the older one stays in the bin (${when})`);
      if (!open) assert.match((await backend.load()).vault.text, /"kid":"kid1"/, when);
      pass();
      assert.deepEqual([there.root, there.files, there.keyring, there.vault, ...there.blobs].map((f) => drive.trashed(f)), Array(10).fill(false), when);
      assert.deepEqual(await backend.absent(copies), [], when);
    }
  }
});

test('a vault deleted a moment ago is in the bin for the next sign-in, too, and comes back whole', async () => {
  const copies = names(20);
  const drive = driveWith();
  const other = vaultIn(drive, names(2), { kid: 'older' }); // deleted long ago
  drive.bin(other.root);
  const there = vaultIn(drive, copies);
  await (await opened()).removeAll(copies);
  for (const when of ['at once', 'later']) {
    const backend = createCloudBackend(auth());
    const loaded = await backend.load();
    assert.deepEqual([loaded.keyring, loaded.vault, loaded.inBin], [null, null, true], when);
    assert.equal(loaded.savedLast, drive.view(there.vault).modifiedTime, 'the one that’s offered is the one saved last');
    await backend.restoreFromBin();
    assert.match((await backend.load()).vault.text, /"kid":"kid1"/);
    assert.deepEqual(await backend.absent(copies), []);
    assert.equal(drive.trashed(other.root), true, 'the older one stays in the bin');
    drive.bin(there.root);
    pass();
  }
});

test('parts of a vault moved to a folder of yours are still found', async () => {
  const drive = driveWith();
  const there = vaultIn(drive, names(1));
  there.keyring.parents = ['a-folder-of-yours'];
  there.vault.parents = ['a-folder-of-yours'];
  drive.calls.length = 0;
  const loaded = await (await opened()).load();
  assert.ok(loaded.keyring && loaded.vault);
  there.keyring.parents = there.vault.parents = [there.root.id];
  drive.calls.length = 0;
  await opened();
  assert.deepEqual(drive.calls.filter((c) => /files\/[^/]+$/.test(c)).length, 2, 'usually nothing is asked about a folder: only the two files are read');
});

test('clearing the place a vault moved away from takes a request for its folder, not one for each file', async () => {
  const copies = names(80);
  const drive = driveWith();
  const there = vaultIn(drive, copies);
  const mine = drive.make({ name: 'My own folder', mimeType: FOLDER });
  there.blobs[7].parents = [mine.id]; // moved out of “Encrypted files” by hand
  const backend = await opened();
  drive.calls.length = 0;
  await backend.retire(movedNoteText('dropbox'), copies);
  assert.equal(drive.calls.filter((c) => c.startsWith('PATCH /files')).length, 3, 'its key ring, its files’ folder, and the file that wasn’t in it');
  assert.deepEqual([there.keyring, there.files, there.blobs[7], there.blobs[0]].map((f) => f.trashed), [true, true, true, false]);
  assert.equal((await backend.listBlobs()).size, 0);

  // The vault moves straight back: from this page, or from one opened since.
  for (const place of [backend, await opened()]) {
    assert.equal((await place.listBlobs()).size, 0, 'a copy in the bin isn’t counted as there');
  }
  pass();
  assert.equal(drive.list().filter((x) => x.startsWith('blob')).length, 0);
});

test('a files’ folder deleted while the vault is open holds nothing, and one only you see does', async () => {
  const copies = names(4);
  const drive = driveWith();
  const there = vaultIn(drive, copies);
  const backend = await opened();
  assert.equal((await backend.listBlobs()).size, 4);
  // Moved to a folder Secure Box doesn't see: Drive says there's no such file.
  there.blobs[1].parents = ['a-folder-of-yours'];
  assert.equal((await backend.listBlobs()).size, 4);
  // “Encrypted files” to the bin with its folder, then for good: its files are listed for a while still.
  drive.bin(there.root);
  assert.deepEqual([...(await backend.listBlobs()).keys()], [copies[1]]);
  drive.files.delete(there.files.id);
  drive.files.delete(there.root.id);
  assert.deepEqual([...(await backend.listBlobs()).keys()], [copies[1]]);
});

test('a vault whose files were moved out of its folder is taken from the bin, and put there, with them', async () => {
  const drive = driveWith();
  const copies = names(3);
  const there = vaultIn(drive, copies);
  const mine = drive.make({ name: 'Elsewhere', mimeType: FOLDER });
  there.files.parents = [mine.id];
  const backend = await opened();
  await backend.removeAll(copies);
  assert.deepEqual([there.root, there.files].map((f) => f.trashed), [true, true]);
  assert.equal((await backend.listBlobs()).size, 0);
  pass();
  const later = createCloudBackend(auth());
  assert.equal((await later.load()).inBin, true);
  await later.restoreFromBin();
  await later.load();
  assert.deepEqual(await later.absent(copies), []);
});
