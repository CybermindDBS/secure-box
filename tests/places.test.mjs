// A vault is the same in every place: it names each encrypted copy, and each place finds a copy
// by that name its own way (Google Drive by Secure Box's private tag on the copy, OneDrive by its
// path in the app's folder), remembering where each one is for the session.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { folderOf } from '../src/core/clouds.js';
import { createCloudBackend, createCopies, createOneDriveBackend } from '../src/core/backend.js';
import { movedNote, movedNoteText } from '../src/core/vault.js';
import './like-chrome.mjs';

const auth = { accessToken: 'token', expiresAt: Date.now() + 3_600_000, identity: { email: 'you@example.com', sub: 'you' } };
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const bytes = (text, headers = {}) => {
  const data = new TextEncoder().encode(text);
  const range = /bytes=(\d+)-(\d+)/.exec(headers.Range || '');
  return range ? new Response(data.slice(Number(range[1]), Number(range[2]) + 1), { status: 206 }) : new Response(data);
};
const textOf = async (body) => new Response(body).text();
const [A, B, C, D] = ['0f8fad5b-d9cb-469f-a165-70867728950e', '7c9e6679-7425-40de-944b-e07fc1f90ae7', '16fd2706-8baf-433b-82eb-8c7fada847da', '886313e1-3b8a-5372-9b90-0c9aee199e5d'];

/** Runs `body(calls)` with fetch answered by `answer(url, init)`; calls are noted as "METHOD url". */
async function withFetch(answer, body) {
  const real = globalThis.fetch;
  const realWarn = console.warn;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${init.method || 'GET'} ${decodeURIComponent(String(url))}`);
    return answer(String(url), init);
  };
  console.warn = () => {};
  try {
    await body(calls);
  } finally {
    globalThis.fetch = real;
    console.warn = realWarn;
  }
}

const blobTag = (id, name, size = 10, folder = 'F') => ({ id, size: String(size), parents: [folder], appProperties: { secureBox: 'blob', blob: name } });
const FOLDER_STATE = 'trashed,explicitlyTrashed,parents'; // what's asked about a folder of copies in Google Drive

test('Google Drive finds each copy by its tag: all at once when the vault loads, then any newer one alone', async () => {
  const contents = { IDA: 'aaaaaaaaaa', IDB: 'bbbbbbbbbb', OLD: 'stale copy', IDD: 'dddd', K: '{"format":"secure-box-keyring"}', V: '{"format":"secure-box-vault"}' };
  const trashed = [];
  let upload = null;
  const answer = (url, init) => {
    const u = new URL(url);
    const q = u.searchParams.get('q') || '';
    if (u.pathname === '/drive/v3/files' && q.includes('trashed = true')) return json({ files: [] }); // none is on its way out of the bin
    if (u.pathname === '/drive/v3/files' && q.includes("key='secureBox' and value='blob'")) {
      // Two pages; the same name twice: the newer copy (listed first) wins.
      assert.equal(u.searchParams.get('orderBy'), 'createdTime desc');
      return u.searchParams.get('pageToken') === 'p2' ? json({ files: [blobTag('OLD', A)] }) : json({ files: [blobTag('IDA', A)], nextPageToken: 'p2' });
    }
    if (u.pathname === '/drive/v3/files' && q.includes("key='blob'")) return json({ files: q.includes(B) ? [{ id: 'IDB', size: '10' }] : [] });
    if (u.pathname === '/drive/v3/files') {
      const parts = [['R', 'root'], ['F', 'files'], ['K', 'keyring'], ['V', 'vault']];
      return json({ files: parts.map(([id, kind]) => ({ id, appProperties: { secureBox: kind, kid: 'kid1' }, headRevisionId: 'r1', parents: kind === 'root' ? [] : ['R'] })) });
    }
    if (u.pathname === '/drive/v3/files/generateIds') return json({ ids: ['IDD', 'IDE'] });
    if (u.pathname === '/upload/drive/v3/files') {
      return new Response(init.body).text().then((sent) => {
        upload = JSON.parse(/\{.*\}/.exec(sent)[0]);
        return json({ id: upload.id });
      });
    }
    const id = /\/files\/([^/?]+)/.exec(u.pathname)?.[1];
    if (u.searchParams.get('fields') === FOLDER_STATE) return json({ trashed: false, explicitlyTrashed: false, parents: ['R'] });
    if (init.method === 'PATCH') {
      trashed.push(id);
      return json({ id });
    }
    if (u.searchParams.get('alt') === 'media') return id in contents ? bytes(contents[id], init.headers) : json({ error: { code: 404 } }, 404);
    throw new Error(`unexpected ${init.method || 'GET'} ${url}`);
  };
  await withFetch(answer, async (calls) => {
    const backend = createCloudBackend(auth);
    await backend.load();
    assert.equal(await textOf(await backend.readRange(A, 0, 3)), 'aaaa', 'the newer of two copies with one name');
    assert.equal(await textOf(await backend.readRange(A, 4, 5)), 'aa');
    assert.equal(calls.filter((c) => c.includes("value='blob'")).length, 2, 'one listing (two pages), then remembered');

    // A copy stored since (by another device) is looked up on its own, once.
    assert.equal(await textOf(await backend.readRange(B, 0, 9)), 'bbbbbbbbbb');
    await backend.readRange(B, 0, 0);
    assert.equal(calls.filter((c) => c.includes(`value='${B}'`)).length, 1);
    await assert.rejects(backend.readRange(C, 0, 1), { code: 'not-found', status: 404 });

    // Deleting: a missing copy counts as deleted; a found one goes to the bin by Drive's id.
    await backend.trash(C);
    await backend.trash(A);
    assert.deepEqual(trashed, ['IDA']);

    // A new copy is tagged with its name, and found from the upload's answer without a lookup.
    const send = await backend.openUpload({ name: D, size: 4 });
    assert.equal(await send(new TextEncoder().encode('dddd'), 0, 4), 'IDD');
    assert.deepEqual(upload, { id: 'IDD', name: D, mimeType: 'application/octet-stream', parents: ['F'], appProperties: { secureBox: 'blob', blob: D } });
    const before = calls.length;
    assert.deepEqual(await backend.describe({ id: 'file', blob: D }), { source: 'drive', token: 'token', id: 'IDD' });
    assert.equal(await textOf(await backend.readRange(D, 1, 2)), 'dd');
    assert.equal(calls.slice(before).filter((c) => c.includes('q=')).length, 0);

    // Only names that are a copy's random id are ever looked up (nothing else reaches a query).
    await assert.rejects(backend.readRange("x' or name contains '", 0, 1), /Not an encrypted copy/);
  });
});

test('OneDrive finds each copy by its name in the files folder, then by its path for one stored since', async () => {
  const contents = { IDA: 'aaaaaaaaaa', IDB: 'bbbbbbbbbb', K: '{"format":"secure-box-keyring"}', V: '{"format":"secure-box-vault"}' };
  const removed = [];
  const answer = (url, init) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    if (path === '/v1.0/me/drive/special/approot/children') {
      const parentReference = { name: 'Secure Box 1' };
      return json({ value: [{ id: 'K', name: 'Secure Box Key Ring.json', file: {}, parentReference }, { id: 'V', name: 'Secure Box Vault.json', file: {}, eTag: 'e1', parentReference }, { id: 'F', name: 'Encrypted files', folder: {}, parentReference }] });
    }
    if (path === '/v1.0/me/drive/items/F/children') return json({ value: [{ id: 'IDA', name: A, size: 10, file: {} }] });
    if (path === `/v1.0/me/drive/special/approot:/Encrypted files/${B}`) return json({ id: 'IDB', size: 10, file: {} });
    if (path.startsWith('/v1.0/me/drive/special/approot:/Encrypted files/')) return json({ error: { code: 'itemNotFound', message: 'Not found' } }, 404);
    const id = /\/items\/([^/]+)/.exec(path)?.[1];
    if (init.method === 'DELETE') {
      removed.push(id);
      return new Response(null, { status: 204 });
    }
    if (path.endsWith('/contentStream') && id in contents) return bytes(contents[id], init.headers);
    throw new Error(`unexpected ${init.method || 'GET'} ${url}`);
  };
  await withFetch(answer, async (calls) => {
    const backend = createOneDriveBackend(auth);
    assert.equal(folderOf('microsoft'), 'Secure Box');
    const loaded = await backend.load();
    assert.equal(loaded.vault.rev, 'e1');
    assert.equal(folderOf('microsoft'), 'Secure Box 1', 'as OneDrive calls it in this account');
    assert.equal(await textOf(await backend.readRange(A, 2, 4)), 'aaa');
    assert.equal(await textOf(await backend.readRange(B, 0, 3)), 'bbbb', 'stored since the listing: found by its path');
    await backend.readRange(B, 0, 0);
    assert.equal(calls.filter((c) => c.includes(`Encrypted files/${B}`)).length, 1, 'then remembered');
    await assert.rejects(backend.readRange(C, 0, 1), { code: 'not-found' });
    await backend.trash(C);
    await backend.trash(B);
    assert.deepEqual(removed, ['IDB']);
    assert.deepEqual([...(await backend.listBlobs())], [[A, { size: 10 }]]);
  });
});

/** A Google Drive holding one vault (folder R, key ring K, vault V, files folder F) for the save and delete tests. */
function driveWith({ parts, copies = [], revisions, onWrite = () => {}, trashed = [] }) {
  return (url, init) => {
    const u = new URL(url);
    const q = u.searchParams.get('q') || '';
    if (u.pathname === '/drive/v3/files' && q.includes("value='blob'")) return json({ files: copies.filter(([, , gone]) => !gone?.()).map(([id, name, , folder]) => blobTag(id, name, 10, folder)) });
    if (u.pathname === '/drive/v3/files') return json({ files: parts.map(([id, kind, parent, kid = 'kid1']) => ({ id, appProperties: { secureBox: kind, kid }, headRevisionId: revisions.at(-1), parents: parent ? [parent] : [] })) });
    if (u.searchParams.get('fields') === 'headRevisionId,trashed') return json({ headRevisionId: revisions.at(-1), trashed: false });
    if (u.searchParams.get('fields') === FOLDER_STATE) return json({ error: { code: 404 } }, 404); // a folder of yours, which Secure Box doesn't see
    if (u.pathname === '/drive/v3/files/V/revisions') return json({ revisions: revisions.map((id) => ({ id })) });
    if (u.pathname.startsWith('/drive/v3/files/V/revisions/')) return new Response(`the vault at ${u.pathname.split('/').pop()}`);
    if (u.searchParams.get('alt') === 'media') return new Response('{}');
    if (u.pathname === '/upload/drive/v3/files/V' && init.method === 'PATCH') return json({ headRevisionId: onWrite(init.body) });
    if (init.method === 'PATCH' && JSON.parse(init.body).trashed) {
      trashed.push(u.pathname.split('/').pop());
      return json({ id: 'ok' });
    }
    throw new Error(`unexpected ${init.method || 'GET'} ${url}`);
  };
}
const oneVault = [['R', 'root'], ['F', 'files', 'R'], ['K', 'keyring', 'R'], ['V', 'vault', 'R']];

test('Google Drive saves only over the version it read, and says when it replaced another device’s save', async () => {
  const revisions = ['r1'];
  let crossing = false;
  const onWrite = () => {
    if (crossing) revisions.push(`r${revisions.length + 1}`); // another device's save lands first
    revisions.push(`r${revisions.length + 1}`);
    return revisions.at(-1);
  };
  await withFetch(driveWith({ parts: oneVault, revisions, onWrite }), async (calls) => {
    const backend = createCloudBackend(auth);
    await backend.load();
    assert.equal(await backend.writeVault('first', 'r1'), 'r2', 'straight after the version it read');

    revisions.push('r3'); // another device saved since this window last read
    const before = calls.length;
    await assert.rejects(backend.writeVault('second', 'r2'), { code: 'conflict' });
    assert.ok(!calls.slice(before).some((c) => c.startsWith('PATCH')), 'nothing was written');

    crossing = true; // another device saves between the check and this write
    await assert.rejects(backend.writeVault('third', 'r3'), (err) => err.code === 'overwrote' && err.overwrote === 'r4' && err.rev === 'r5');
    assert.equal(await backend.readRevision('r4'), 'the vault at r4', 'that save can be read back, to put the change on top of it');
  });
});

test('Google Drive: removing a vault takes only its own parts and copies, never another vault’s in the same Drive', async () => {
  const trashed = [];
  const parts = [['R', 'root'], ['F', 'files', 'R'], ['K', 'keyring', 'elsewhere'], ['V', 'vault', 'R'], ['R2', 'root', null, 'kid2'], ['K2', 'keyring', 'R2', 'kid2'], ['V2', 'vault', 'R2', 'kid2']];
  // A is in this vault's folder (in the bin with it once that goes), B was moved out of it, X is another vault's.
  const copies = [['IDA', A, () => trashed.includes('R')], ['IDB', B, null, 'elsewhere'], ['IDX', C, null, 'F9']];
  await withFetch(driveWith({ parts, copies, revisions: ['r1'], trashed }), async () => {
    const backend = createCloudBackend(auth);
    await backend.load();
    await backend.removeAll([A, B]);
    assert.deepEqual(trashed, ['R', 'K', 'IDB']);
  });
});

test('the first files of a new vault, started together, share one folder', async () => {
  const soon = () => new Promise((resolve) => setTimeout(resolve, 5));
  let made = 0;
  const google = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/drive/v3/files' && init.method === 'POST') return made++, await soon(), json({ id: `F${made}` });
    if (u.pathname === '/drive/v3/files/generateIds') return json({ ids: ['I1', 'I2', 'I3'] });
    if (u.pathname === '/drive/v3/files') return json({ files: (u.searchParams.get('q') || '').includes("value='blob'") ? [] : [['R', 'root'], ['K', 'keyring', 'R'], ['V', 'vault', 'R']].map(([id, kind, parent]) => ({ id, appProperties: { secureBox: kind, kid: 'kid1' }, headRevisionId: 'r1', parents: parent ? [parent] : [] })) });
    if (u.searchParams.get('alt') === 'media') return new Response('{"format":"secure-box-vault"}');
    if (u.pathname === '/upload/drive/v3/files') return new Response(init.body).text().then((sent) => json({ id: JSON.parse(/\{.*\}/.exec(sent)[0]).id }));
    throw new Error(`unexpected ${init.method || 'GET'} ${url}`);
  };
  const oneDrive = async (url, init) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (init.method === 'POST' && path.endsWith('/children')) return made++, await soon(), json({ id: `F${made}` });
    if (path.endsWith('/special/approot/children')) return json({ value: [{ id: 'V', name: 'Secure Box Vault.json', file: {}, eTag: 'e1' }] });
    if (path.endsWith('/special/approot')) return json({ id: 'ROOT', name: 'Secure Box' });
    if (init.method === 'PUT') return json({ id: 'NEW', size: 3 });
    if (path.endsWith('/contentStream')) return bytes('{"format":"secure-box-vault"}', init.headers);
    throw new Error(`unexpected ${init.method || 'GET'} ${url}`);
  };
  for (const [name, answer, make] of [['Google Drive', google, createCloudBackend], ['OneDrive', oneDrive, createOneDriveBackend]]) {
    made = 0;
    await withFetch(answer, async (calls) => {
      const backend = make(auth);
      await backend.load();
      const sends = await Promise.all([A, B, C].map((id) => backend.openUpload({ name: id, size: 3 })));
      await Promise.all(sends.map((send) => send(new Uint8Array(3), 0, 3)));
      assert.equal(made, 1, `${name}: ${calls.join('\n')}`);
    });
  }
});

test('Google Drive: a vault moved away leaves a note of where it went, and a vault made there later takes its place', async () => {
  const trashed = [];
  let note = '';
  const live = (id) => !trashed.includes(id);
  const answer = (url, init) => {
    const u = new URL(url);
    const q = u.searchParams.get('q') || '';
    if (u.pathname === '/drive/v3/files' && q.includes("value='blob'")) return json({ files: [blobTag('IDA', A), blobTag('IDB', B, 10, 'elsewhere')].filter((f) => f.id !== 'IDA' || live('F')) });
    if (u.pathname === '/drive/v3/files') return json({ files: [...oneVault, ['F2', 'files', 'R']].filter(([id]) => live(id)).map(([id, kind, parent]) => ({ id, appProperties: { secureBox: kind, kid: 'kid1' }, headRevisionId: 'r1', parents: parent ? [parent] : [] })) });
    if (u.searchParams.get('alt') === 'media') return new Response(u.pathname.endsWith('/V') ? note || '{"format":"secure-box-vault"}' : '{"format":"secure-box-keyring"}');
    if (u.pathname === '/upload/drive/v3/files/V' && init.method === 'PATCH') {
      note = init.body;
      return json({ headRevisionId: 'r2' });
    }
    if (u.pathname === '/upload/drive/v3/files' && init.method === 'POST') return json({ id: 'NEW', headRevisionId: 'n1' });
    if (init.method === 'PATCH') {
      trashed.push(u.pathname.split('/').pop());
      return json({ id: 'ok' });
    }
    throw new Error(`unexpected ${init.method || 'GET'} ${url}`);
  };
  await withFetch(answer, async () => {
    const backend = createCloudBackend(auth);
    await backend.load();
    await backend.retire(movedNoteText('microsoft'), [A, B]);
    assert.equal(movedNote(note).to, 'microsoft');
    assert.deepEqual(trashed, ['K', 'F', 'F2', 'IDB'], 'its key ring, its files folder (copies and all), a second one, and a copy moved out of it');
    // Opened again later, from anywhere: the note says where it went; a new vault there replaces it.
    const later = createCloudBackend(auth);
    const loaded = await later.load();
    assert.deepEqual([loaded.keyring, movedNote(loaded.vault.text).to], [null, 'microsoft']);
    await later.create({ keyringText: '{}', vaultText: '{}', kid: 'kid1' });
    assert.ok(trashed.includes('V'), 'the note went to the bin first');
    // The same with its key ring still there (clearing the old place was cut off after the note).
    trashed.length = 0;
    const cutOff = createCloudBackend(auth);
    await cutOff.load();
    await cutOff.create({ keyringText: '{}', vaultText: '{}', kid: 'kid2' });
    assert.deepEqual(trashed, ['V', 'K'], 'the note and that key ring went to the bin first');
  });
});

test('OneDrive: the vault is read by the link its listing brought, else as before; a change costs one request more than asking', async () => {
  const at = 'https://files.microsoftpersonalcontent.com';
  let vault = 'v1';
  let refused = false;
  const answer = (url, init) => {
    const { pathname, origin } = new URL(url);
    if (origin === at) {
      assert.ok(!new Headers(init.headers).has('Authorization'), 'the link needs no token, and gets none');
      if (refused) return new Response('', { status: 403 });
      return new Response(pathname === '/K' ? 'the key ring' : vault);
    }
    if (pathname.endsWith('/approot/children')) {
      assert.match(url, /content\.downloadUrl/);
      return json({ value: [{ id: 'K', name: 'Secure Box Key Ring.json', file: {}, '@microsoft.graph.downloadUrl': `${at}/K` }, { id: 'V', name: 'Secure Box Vault.json', file: {}, eTag: 'e1', '@microsoft.graph.downloadUrl': `${at}/V` }] });
    }
    if (pathname.endsWith('/items/V/contentStream')) return new Response(vault);
    if (pathname.endsWith('/items/V/content') && init.method === 'PUT') {
      vault = init.body;
      return json({ id: 'V', eTag: 'e3', '@microsoft.graph.downloadUrl': `${at}/V` });
    }
    if (pathname.endsWith('/items/V')) return json({ eTag: 'e2' });
    throw new Error(`unexpected ${init.method || 'GET'} ${url}`);
  };
  await withFetch(answer, async (calls) => {
    const backend = createOneDriveBackend(auth);
    const count = (what) => calls.filter((c) => c.includes(what)).length;
    assert.deepEqual(await backend.load(), { keyring: 'the key ring', vault: { text: 'v1', rev: 'e1' } });
    assert.equal(calls.length, 3);
    // Changed on another device: its revision was just asked for, so only the text is fetched.
    vault = 'v2';
    calls.length = 0;
    assert.deepEqual(await backend.readVault(await backend.vaultRevision()), { text: 'v2', rev: 'e2' });
    assert.equal(calls.length, 2);
    // The link ran out: read the other way, and not tried again.
    refused = true;
    assert.deepEqual(await backend.readVault('e2'), { text: 'v2', rev: 'e2' });
    assert.equal(count('/contentStream'), 1);
    calls.length = 0;
    await backend.readVault('e2');
    assert.deepEqual([count(at), count('/contentStream')], [0, 1]);
    // A save brings a fresh link.
    refused = false;
    assert.equal(await backend.writeVault('v3', 'e2'), 'e3');
    calls.length = 0;
    assert.equal((await backend.readVault('e3')).text, 'v3');
    assert.deepEqual([calls.length, count(at)], [1, 1]);
  });
});

test('OneDrive: a vault moved away leaves a note of where it went; its key ring and files go to the recycle bin', async () => {
  const removed = [];
  let note = '';
  let made = 0;
  const answer = (url, init) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path === '/v1.0/me/drive/special/approot/children') return json({ value: [{ id: 'K', name: 'Secure Box Key Ring.json', file: {} }, { id: 'V', name: 'Secure Box Vault.json', file: {}, eTag: 'e1' }, { id: 'F', name: 'Encrypted files', folder: {} }] });
    if (path === '/v1.0/me/drive/items/F/children') return json({ value: [] });
    if (path.endsWith('/contentStream')) return new Response(path.includes('/V/') && note ? note : '{"format":"secure-box-vault"}');
    if (path === '/v1.0/me/drive/items/V/content' && init.method === 'PUT') {
      note = init.body;
      return json({ eTag: 'e2' });
    }
    if (path.startsWith('/v1.0/me/drive/special/approot:/') && init.method === 'PUT') return json({ id: `NEW${(made += 1)}`, eTag: 'n1' });
    if (init.method === 'DELETE') {
      removed.push(path.split('/').pop());
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected ${init.method || 'GET'} ${url}`);
  };
  await withFetch(answer, async () => {
    const backend = createOneDriveBackend(auth);
    await backend.load();
    await backend.retire(movedNoteText('google'));
    assert.equal(movedNote(note).to, 'google');
    assert.deepEqual(removed, ['K', 'F']);
    // A new vault takes the note's place, and that of a key ring still there with it.
    removed.length = 0;
    const later = createOneDriveBackend(auth);
    assert.equal(movedNote((await later.load()).vault.text).to, 'google');
    await later.create({ keyringText: '{}', vaultText: '{}', kid: 'kid2' });
    assert.deepEqual([removed, made], [['V', 'K'], 2]);
  });
});

test('Google Drive: a vault an earlier version made is told apart from one deleted, in the Drive or in its bin', async () => {
  const files = { live: [], bin: [] };
  const answer = (url) => {
    const u = new URL(url);
    const q = u.searchParams.get('q') || '';
    if (u.pathname !== '/drive/v3/files') throw new Error(`unexpected ${url}`);
    if (q.includes("key='secureBox'")) return json({ files: [] }); // no vault of this version, here or in the bin
    return json({ files: q.includes('trashed = true') ? files.bin : files.live });
  };
  await withFetch(answer, async () => {
    const look = async () => (await createCloudBackend(auth).load()).otherVersion;
    assert.equal(await look(), undefined, 'nothing at all: no vault, of any version');
    files.live = [blobTag('LEFT', A)];
    assert.equal(await look(), undefined, 'encrypted copies of this version, left by a transfer that stopped, are no vault of another version');
    files.live = [{ id: 'OLD', appProperties: { unibox: 'root' } }, blobTag('LEFT', A)];
    assert.equal(await look(), 'here', 'a vault made by an earlier version (its own tags) is said to be one, never "deleted"');
    files.live = [];
    files.bin = [{ id: 'OLD', appProperties: { unibox: 'vault' } }];
    assert.equal(await look(), 'bin', 'and once it was put in the bin to start over, a new vault can be made');
  });
});

test('a copy deleted outside Secure Box is found missing in a cloud, and one stored since is not', async () => {
  const [A, B, C, D] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const there = new Map([
    [A, { id: 'idA', size: 1 }],
    [B, { id: 'idB', size: 2 }],
  ]);
  let listed = 0;
  const lookups = [];
  const copies = createCopies({
    listAll: async () => {
      listed++;
      return new Map(there);
    },
    findOne: async (name) => {
      lookups.push(name);
      return there.get(name) || null;
    },
    missing: () => new Error('missing'),
  });
  copies.reload(); // as the vault loads
  there.set(C, { id: 'idC', size: 3 }); // stored by another device after the listing
  assert.deepEqual(await copies.absent([A, B, C, D]), [D]);
  assert.equal(listed, 1, 'the listing made when the vault loaded answers for the rest');
  assert.deepEqual(lookups, [C, D], 'only the ones it didn’t have are looked up on their own');

  // Deleted since: the listing still has it; a fresh look finds it gone, then back once put back.
  there.delete(A);
  assert.deepEqual(await copies.absent([A]), []);
  assert.deepEqual(await copies.absent([A], { fresh: true }), [A]);
  there.set(A, { id: 'idA2', size: 1 });
  assert.deepEqual(await copies.absent([A], { fresh: true }), []);
  // Many of them afresh: they're listed again, rather than looked up one by one.
  const many = Array.from({ length: 9 }, () => crypto.randomUUID());
  for (const name of many) there.set(name, { id: `id ${name}`, size: 1 });
  const before = listed;
  lookups.length = 0;
  assert.deepEqual(await copies.absent([...many, D], { fresh: true }), [D]);
  assert.deepEqual([listed - before, lookups], [1, [D]]);
  for (const name of many) there.delete(name);

  // Many that are gone (their folder deleted in the cloud, say): one more listing tells, not one
  // request for each. One stored since the listing before is in it.
  const lost = Array.from({ length: 200 }, () => crypto.randomUUID());
  const late = crypto.randomUUID();
  const since = listed;
  lookups.length = 0;
  there.set(late, { id: 'idLate', size: 1 });
  assert.deepEqual(await copies.absent([A, ...lost, late]), lost);
  assert.deepEqual([listed - since, lookups], [1, []]);
  // Asked for afresh, the listing made for it is enough.
  assert.deepEqual(await copies.absent([A, ...lost], { fresh: true }), lost);
  assert.deepEqual([listed - since, lookups], [2, []]);
  there.delete(late);

  // One that isn't in the first page is asked for on its own, not kept waiting for the rest.
  let rest;
  lookups.length = 0;
  const long = createCopies({
    listAll: async (onPage) => {
      await null;
      onPage([[A, there.get(A)]]);
      await new Promise((resolve) => (rest = resolve));
      return new Map(there);
    },
    findOne: async (name) => {
      lookups.push(name);
      return there.get(name) || null;
    },
    missing: () => new Error('missing'),
  });
  long.reload();
  assert.deepEqual([await long.find(A), await long.find(C)], ['idA2', 'idC']);
  assert.deepEqual(lookups, [C]);
  // Checking them all waits for all of them.
  const gone = long.absent([A, B, C, D]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(lookups, [C]);
  rest();
  assert.deepEqual(await gone, [D]);
  assert.deepEqual(lookups, [C, D]);

  // A listing that failed is made again, rather than one lookup per copy.
  let offline = true;
  lookups.length = 0;
  const flaky = createCopies({
    listAll: async () => {
      if (offline) {
        offline = false;
        throw new Error('offline');
      }
      return new Map(there);
    },
    findOne: async (name) => {
      lookups.push(name);
      return null;
    },
    missing: () => new Error('missing'),
  });
  flaky.reload();
  assert.deepEqual(await flaky.absent([A, B, C]), []);
  assert.deepEqual(lookups, []);
});
