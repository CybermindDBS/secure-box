// A vault deleted outside Secure Box (gone.js): the clouds say so plainly ("trashed" while it's
// in the Google Drive bin, "gone" once deleted), so the app can offer the way back instead of
// failing every save; and a Google Drive vault put in the bin is found there and taken out.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCloudBackend, createOneDriveBackend } from '../src/core/backend.js';
import { createKeyring, serializeKeyring } from '../src/core/keyring.js';
import './like-chrome.mjs';

const auth = { accessToken: 'token', expiresAt: Date.now() + 3_600_000, identity: { email: 'you@example.com', sub: 'you' } };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const notFound = () => json({ error: { code: 404, message: 'File not found.' } }, 404);

/** Runs `body` with fetch answered by `answer(url, init)`. */
async function withFetch(answer, body) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => answer(String(url), init);
  try {
    await body();
  } finally {
    globalThis.fetch = real;
  }
}

/**
 * A Google Drive holding Secure Box's items: `live` and `bin` list [id, kind] (kind: root,
 * keyring, vault…); `head()` answers the vault's revision; `write()` a save; PATCHes are noted.
 */
function googleDrive(drive) {
  drive.patches = [];
  return (url, init) => {
    const method = init.method || 'GET';
    if (url.includes('/files?')) {
      const inBin = new URL(url).searchParams.get('q').includes('trashed = true');
      return json({ files: (inBin ? drive.bin : drive.live).map(([id, kind]) => ({ id, appProperties: { secureBox: kind, kid: 'kid1' }, headRevisionId: 'r1', parents: [] })) });
    }
    if (url.includes('alt=media')) return new Response('{}', { status: 200 });
    if (url.includes('fields=headRevisionId,trashed')) return drive.head();
    if (url.includes('/upload/') && method === 'PATCH') return drive.write();
    if (method === 'PATCH') {
      drive.patches.push(`${url.match(/files\/([^?]+)/)[1]}:${JSON.parse(init.body).trashed}`);
      return json({ id: 'ok' });
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
}

test('Google Drive: a vault put in the bin while open is "trashed", one deleted for good is "gone"', async () => {
  const drive = { live: [['k1', 'keyring'], ['v1', 'vault']], bin: [], head: () => json({ headRevisionId: 'r1', trashed: false }) };
  await withFetch(googleDrive(drive), async () => {
    const backend = createCloudBackend(auth);
    await backend.load();
    assert.equal(await backend.vaultRevision(), 'r1');
    // In the bin, Drive would still take saves: Secure Box stops and asks instead.
    drive.head = () => json({ headRevisionId: 'r1', trashed: true });
    await assert.rejects(backend.vaultRevision(), { code: 'trashed' });
    await assert.rejects(backend.readVault(), { code: 'trashed' });
    // Its revision just asked for: that says it, and isn't asked for once more to read the vault.
    drive.head = () => {
      throw new Error('asked again');
    };
    assert.equal((await backend.readVault('r1')).rev, 'r1');
    drive.head = () => notFound();
    await assert.rejects(backend.vaultRevision(), { code: 'gone' });
  });
});

test('Google Drive: saving to a vault deleted for good is "gone"', async () => {
  const drive = { live: [['k1', 'keyring'], ['v1', 'vault']], bin: [], write: () => notFound() };
  await withFetch(googleDrive(drive), async () => {
    const backend = createCloudBackend(auth);
    await backend.load();
    await assert.rejects(backend.writeVault('{}'), { code: 'gone' });
  });
});

test('Google Drive: opening finds a vault put in the bin, and takes it out, its folder first', async () => {
  const drive = { live: [], bin: [['k1', 'keyring'], ['v1', 'vault'], ['f0', 'root']] };
  await withFetch(googleDrive(drive), async () => {
    const backend = createCloudBackend(auth);
    const loaded = await backend.load();
    assert.equal(loaded.inBin, true);
    assert.equal(loaded.keyring, null);
    await backend.restoreFromBin();
  });
  assert.deepEqual(drive.patches, ['f0:false', 'k1:false', 'v1:false']);
});

/** A Google Drive with these items ({ id, kind, kid, parents, at: when it was saved last, bin }); what's asked of it goes into `asked`. */
function driveOf(items, asked) {
  return (url, init) => {
    const method = init.method || 'GET';
    if (url.includes('/files?')) {
      const inBin = new URL(url).searchParams.get('q').includes('trashed = true');
      const seen = items.filter((f) => Boolean(f.bin) === inBin && f.kind !== 'blob');
      return json({ files: seen.map((f) => ({ id: f.id, parents: f.parents || [], appProperties: { secureBox: f.kind, kid: f.kid }, headRevisionId: `${f.id}-r`, modifiedTime: f.at })) });
    }
    const id = url.match(/files\/([^?]+)/)[1];
    const item = items.find((f) => f.id === id);
    if (method === 'GET') return !item ? notFound() : url.includes('alt=media') ? new Response(`the text of ${id}`) : json({ headRevisionId: `${id}-r`, trashed: Boolean(item.bin) });
    asked.push(`${method} ${id}`);
    if (method === 'PATCH' && !url.includes('/upload/')) item.bin = JSON.parse(init.body).trashed;
    return json({ id, headRevisionId: `${id}-r2` });
  };
}
/** A vault's folder, key ring, vault file and encrypted files' folder, saved last `at`. */
const vaultParts = (n, kid, at, bin = false) => [
  { id: `root${n}`, kind: 'root', bin },
  { id: `ring${n}`, kind: 'keyring', kid, parents: [`root${n}`], at: '2026-01-01', bin },
  { id: `vault${n}`, kind: 'vault', kid, parents: [`root${n}`], at, bin },
  { id: `files${n}`, kind: 'files', parents: [`root${n}`], bin },
];

test('Google Drive: two vaults in the bin: the one saved last comes out, or the one that was open; the other stays', async () => {
  const drive = [...vaultParts(1, 'mine', '2026-05-01', true), ...vaultParts(2, 'mine', '2026-06-01', true), ...vaultParts(3, 'other', '2026-04-01', true)];
  const asked = [];
  await withFetch(driveOf(drive, asked), async () => {
    const backend = createCloudBackend(auth);
    assert.deepEqual(await backend.load(), { keyring: null, vault: null, inBin: true, savedLast: '2026-06-01' });
    await backend.restoreFromBin();
    assert.deepEqual(asked.splice(0), ['PATCH root2', 'PATCH ring2', 'PATCH vault2', 'PATCH files2']);
    const loaded = await backend.load();
    assert.deepEqual([loaded.keyring, loaded.vault.text], ['the text of ring2', 'the text of vault2']);
    // Put in the bin again while it's open, when another one was saved later.
    Object.assign(drive.find((f) => f.id === 'vault3'), { at: '2026-07-01' });
    for (const part of drive) part.bin = true;
    await assert.rejects(backend.vaultRevision(), { code: 'trashed' });
    await backend.restoreFromBin();
    assert.deepEqual(asked.splice(0), ['PATCH root2', 'PATCH ring2', 'PATCH vault2', 'PATCH files2']);
    // Only the vault's own files there, and its folder still in Drive.
    for (const part of drive) part.bin = part.id !== 'root2';
    Object.assign(drive.find((f) => f.id === 'vault2'), { at: '2026-08-01' });
    const another = createCloudBackend(auth);
    assert.equal((await another.load()).savedLast, '2026-08-01');
    await another.restoreFromBin();
    assert.deepEqual(asked, ['PATCH ring2', 'PATCH vault2', 'PATCH files2']);
  });
});

test('Google Drive: an older vault taken out of the bin by hand, beside the one in use: the one in use stays the one that opens', async () => {
  const drive = [...vaultParts(1, 'old', '2026-05-01'), ...vaultParts(2, 'mine', '2026-06-01')];
  const asked = [];
  await withFetch(driveOf(drive, asked), async () => {
    const backend = createCloudBackend(auth);
    const loaded = await backend.load();
    assert.deepEqual([loaded.keyring, loaded.vault.text], ['the text of ring2', 'the text of vault2']);
    // The other one is saved later, on another device: what's open keeps to its own files.
    Object.assign(drive.find((f) => f.id === 'vault1'), { at: '2026-07-01' });
    assert.deepEqual([await backend.readKeyring('mine'), await backend.readKeyring('old'), await backend.readKeyring()], ['the text of ring2', 'the text of ring1', 'the text of ring1']);
    await backend.readKeyring('mine');
    await backend.putKeyring('{}', 'mine');
    assert.deepEqual(asked.splice(0), ['PATCH ring2']);
    // The other one moved to another place, and left a note with the same key: that isn't it.
    const both = [{ ...drive[2], kid: 'mine', at: '2026-08-01' }, ...drive.slice(4)];
    await withFetch(driveOf(both, asked), async () => assert.equal((await createCloudBackend(auth).load()).vault.text, 'the text of vault2'));
    // Its files deleted for good: the other vault isn't taken for it, and its key ring stays as it is.
    drive.splice(4);
    await assert.rejects(backend.findAgain('mine'), { code: 'gone' });
    assert.equal(await backend.readKeyring('mine'), null);
    // Saved again by another device: new files, which are found by its key.
    drive.push(...vaultParts(4, 'mine', '2026-06-02'));
    await backend.findAgain('mine');
    assert.deepEqual([await backend.vaultRevision(), (await backend.readVault()).text], ['vault4-r', 'the text of vault4']);
    await backend.putKeyring('{}', 'mine');
    assert.deepEqual(asked, ['PATCH ring4']);
  });
});

test('Google Drive: nothing there and nothing in the bin is simply no vault yet', async () => {
  const drive = { live: [], bin: [] };
  await withFetch(googleDrive(drive), async () => {
    const loaded = await createCloudBackend(auth).load();
    assert.deepEqual(loaded, { keyring: null, vault: null });
  });
});

test('OneDrive: a vault deleted outside Secure Box is "gone"', async () => {
  await withFetch(
    () => json({ error: { code: 'itemNotFound', message: 'The resource could not be found.' } }, 404),
    async () => {
      const backend = createOneDriveBackend(auth);
      await assert.rejects(backend.vaultRevision(), { code: 'gone' });
      await assert.rejects(backend.writeVault('{}', 'etag'), { code: 'gone' });
    },
  );
});

/**
 * A OneDrive holding Secure Box's folder: `items` by id ({ name, text } or { name, folder }).
 * Like the real one, a new file whose name is taken is refused.
 */
function oneDrive(items) {
  let made = 0;
  const tag = (item) => `"${item.name},${item.version || 1}"`;
  return (url, init) => {
    const method = init.method || 'GET';
    const { pathname } = new URL(url);
    if (method === 'GET' && pathname.endsWith('/special/approot/children')) {
      return json({ value: Object.entries(items).map(([id, item]) => ({ id, name: item.name, eTag: tag(item), size: item.text?.length || 0, ...(item.folder ? { folder: {} } : { file: {} }) })) });
    }
    const named = pathname.match(/\/special\/approot:\/([^/:]+):\/content$/);
    if (named && method === 'PUT') {
      const name = decodeURIComponent(named[1]);
      if (Object.values(items).some((i) => i.name === name)) return json({ error: { code: 'nameAlreadyExists', message: 'An item with the same name already exists.' } }, 409);
      const id = `new${++made}`;
      items[id] = { name, text: init.body };
      return json({ id, eTag: tag(items[id]) }, 201);
    }
    const [, id, content] = pathname.match(/\/items\/([^/]+)(\/content)?$/) || [];
    if (!items[id]) return json({ error: { code: 'itemNotFound', message: 'The resource could not be found.' } }, 404);
    if (method === 'PUT' && content) Object.assign(items[id], { text: init.body, version: (items[id].version || 1) + 1 });
    else if (content) return new Response(items[id].text);
    return json({ id, eTag: tag(items[id]) });
  };
}

const KEYRING = 'Secure Box Key Ring.json';
const VAULT = 'Secure Box Vault.json';
/** Two key rings of one vault (before and after a new master password), and one of another vault. */
const rings = (async () => {
  const mine = await createKeyring('a password of mine');
  const changed = await createKeyring('a new password of mine', mine.master);
  const other = await createKeyring('somebody else’s password');
  return { kid: mine.doc.kid, mine: serializeKeyring(mine.doc), changed: serializeKeyring(changed.doc), other: serializeKeyring(other.doc) };
})();

test('OneDrive: "Save it again" when only the vault’s file was deleted uses its key ring still there', async () => {
  const { kid, mine, changed, other } = await rings;
  const items = { k1: { name: KEYRING, text: mine }, v1: { name: VAULT, text: '{"v":1}' }, f1: { name: 'Encrypted files', folder: true } };
  await withFetch(oneDrive(items), async () => {
    const backend = createOneDriveBackend(auth);
    await backend.load();
    delete items.v1;
    await assert.rejects(backend.vaultRevision(), { code: 'gone' });
    const rev = await backend.recreate({ keyringText: changed, vaultText: '{"v":2}', kid });
    assert.deepEqual(Object.entries(items).map(([id, i]) => [id, i.name, i.text]), [['k1', KEYRING, changed], ['f1', 'Encrypted files', undefined], ['new1', VAULT, '{"v":2}']]);
    assert.equal(await backend.vaultRevision(), rev);
    // Deleted with everything else: both are made again.
    for (const id of Object.keys(items)) delete items[id];
    await backend.recreate({ keyringText: mine, vaultText: '{"v":3}', kid });
    assert.deepEqual(Object.values(items).map((i) => [i.name, i.text]), [[KEYRING, mine], [VAULT, '{"v":3}']]);
    // Saved again by another device meanwhile: that one stays.
    await assert.rejects(backend.recreate({ keyringText: mine, vaultText: '{"v":4}', kid }), { code: 'exists' });
    assert.equal(Object.values(items).find((i) => i.name === VAULT).text, '{"v":3}');
    // Another vault's key ring there: never written over.
    for (const id of Object.keys(items)) delete items[id];
    items.k9 = { name: KEYRING, text: other };
    await assert.rejects(backend.recreate({ keyringText: mine, vaultText: '{"v":5}', kid }), { code: 'exists' });
    assert.deepEqual(Object.values(items), [{ name: KEYRING, text: other }]);
  });
});

test('Google Drive: "Save it again" uses its own key ring and folder still there, never another vault’s', async () => {
  const parts = [
    { id: 'r9', kind: 'root', kid: '', parents: [] },
    { id: 'k9', kind: 'keyring', kid: 'other', parents: ['r9'] },
    { id: 'v9', kind: 'vault', kid: 'other', parents: ['r9'] },
    { id: 'r1', kind: 'root', kid: '', parents: [] },
    { id: 'k1', kind: 'keyring', kid: 'mine', parents: ['r1'] },
  ];
  let requests = [];
  const answer = (url, init) => {
    const method = init.method || 'GET';
    if (url.includes('/files?q=') || url.includes('/files?')) {
      if (method === 'GET') return json({ files: parts.map((p) => ({ id: p.id, parents: p.parents, appProperties: { secureBox: p.kind, kid: p.kid }, headRevisionId: 'r' })) });
      const meta = url.includes('/upload/') ? JSON.parse(init.body.split('\r\n\r\n')[1].split('\r\n--')[0]) : JSON.parse(init.body);
      requests.push(`make ${meta.appProperties.secureBox} in ${meta.parents?.[0] || 'My Drive'}`);
      const id = `new${requests.length}`;
      parts.push({ id, kind: meta.appProperties.secureBox, kid: meta.appProperties.kid || '', parents: meta.parents || [] });
      return json({ id, headRevisionId: 'r' });
    }
    if (method === 'PATCH') {
      requests.push(`write ${url.match(/files\/([^?]+)/)[1]}`);
      return json({ id: 'ok', headRevisionId: 'r2' });
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  await withFetch(answer, async () => {
    const backend = createCloudBackend(auth);
    await backend.recreate({ keyringText: '{}', vaultText: '{}', kid: 'mine' });
    assert.deepEqual(requests, ['write k1', 'make vault in r1'], 'only the vault’s file had gone');
    await assert.rejects(backend.recreate({ keyringText: '{}', vaultText: '{}', kid: 'mine' }), { code: 'exists' }, 'saved again by another device');
    // Everything of it gone: a folder of its own, not the other vault's.
    requests = [];
    parts.splice(3);
    await backend.recreate({ keyringText: '{}', vaultText: '{}', kid: 'mine' });
    assert.deepEqual(requests, ['make root in My Drive', 'make keyring in new1', 'make vault in new1']);
  });
});
