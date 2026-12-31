// Uploads survive a passing failure (#20): a piece lost in transit is sent again, from where the
// cloud says it got to, instead of failing the whole file.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPieceWriter } from '../src/core/fileformat.js';
import { Drive } from '../src/core/google.js';
import { OneDrive } from '../src/core/microsoft.js';
import { backoff, transient } from '../src/core/retry.js';
import './like-chrome.mjs';

test('which failures are worth trying again', () => {
  assert.equal(transient({ code: 'network' }), true);
  assert.equal(transient({ status: 429 }), true);
  assert.equal(transient({ status: 500 }), true);
  assert.equal(transient({ status: 503 }), true);
  assert.equal(transient({ status: 507 }), false); // storage full: trying again won't help
  assert.equal(transient({ status: 401 }), false); // signed out: needs Reconnect
  assert.equal(transient({ status: 403 }), false);
  assert.equal(transient({ name: 'AbortError', code: 'network' }), false); // stopped on purpose
  assert.ok(backoff(0) >= 1000 && backoff(0) < 1400);
  assert.equal(backoff(3, 5), 5000); // Retry-After wins
  assert.equal(backoff(20), 30_000);
});

const BIG = 100 * 1024 * 1024; // the size of a file that goes in pieces

/** Runs `body` with fetch answered by `answer(url, init)`; returns the requests made. */
async function withFetch(answer, body) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', range: init.headers?.['Content-Range'] });
    return answer(String(url), init);
  };
  try {
    await body();
  } finally {
    globalThis.fetch = real;
  }
  return calls;
}

test('Google Drive: a piece lost in transit is resumed from where Drive got to', async () => {
  const SESSION = 'https://upload.example/drive-session';
  let puts = 0;
  let id = null;
  const calls = await withFetch(
    (url, init) => {
      if (url.includes('uploadType=resumable')) return new Response('{}', { status: 200, headers: { Location: SESSION } });
      if (url !== SESSION) throw new Error(`unexpected ${url}`);
      const range = init.headers['Content-Range'];
      if (range === 'bytes */100') return new Response('', { status: 308, headers: { Range: 'bytes=0-59' } }); // Drive has 60 bytes
      puts++;
      if (puts === 1) throw new TypeError('Failed to fetch'); // the first try never got an answer
      if (range === 'bytes 60-99/100') return new Response(JSON.stringify({ id: 'drive-file-1' }), { status: 200 });
      return new Response(`unexpected range ${range}`, { status: 400 });
    },
    async () => {
      const send = await new Drive(() => 'token').startUpload({ name: 'fid', parentId: 'parent', size: BIG, appProperties: {} });
      id = await send(new Uint8Array(100), 0, 100);
    },
  );
  assert.equal(id, 'drive-file-1');
  assert.deepEqual(
    calls.filter((c) => c.url === SESSION).map((c) => c.range),
    ['bytes 0-99/100', 'bytes */100', 'bytes 60-99/100'],
  );
});

test('Google Drive: when the whole piece had arrived, only the answer is fetched again', async () => {
  const SESSION = 'https://upload.example/drive-session-2';
  let puts = 0;
  let result = 'unset';
  await withFetch(
    (url, init) => {
      if (url.includes('uploadType=resumable')) return new Response('{}', { status: 200, headers: { Location: SESSION } });
      if (init.headers['Content-Range'] === 'bytes */200') return new Response('', { status: 308, headers: { Range: 'bytes=0-99' } });
      puts++;
      if (puts === 1) return new Response('Service unavailable', { status: 503 });
      throw new Error('the piece must not be sent twice');
    },
    async () => {
      const send = await new Drive(() => 'token').startUpload({ name: 'fid', parentId: 'parent', size: BIG, appProperties: {} });
      result = await send(new Uint8Array(100), 0, 200); // the first of two pieces
    },
  );
  assert.equal(result, null); // more to come; nothing sent twice
});

test('OneDrive: a piece lost in transit is resumed from the next byte OneDrive expects', async () => {
  const UPLOAD = 'https://upload.example/onedrive-session';
  let puts = 0;
  let id = null;
  const calls = await withFetch(
    (url, init) => {
      if (url.includes('createUploadSession')) return new Response(JSON.stringify({ uploadUrl: UPLOAD }), { status: 200 });
      if (url !== UPLOAD) throw new Error(`unexpected ${url}`);
      if ((init.method || 'GET') === 'GET') return new Response(JSON.stringify({ nextExpectedRanges: ['60-'] }), { status: 200 });
      puts++;
      if (puts === 1) throw new TypeError('Failed to fetch');
      if (init.headers['Content-Range'] === 'bytes 60-99/100') return new Response(JSON.stringify({ id: 'onedrive-file-1' }), { status: 201 });
      return new Response('unexpected', { status: 400 });
    },
    async () => {
      const send = await new OneDrive(() => 'token').startUpload({ parentId: 'folder-id', name: 'fid' });
      id = await send(new Uint8Array(100), 0, 100);
    },
  );
  assert.equal(id, 'onedrive-file-1');
  assert.deepEqual(
    calls.filter((c) => c.url === UPLOAD).map((c) => `${c.method} ${c.range || ''}`.trim()),
    ['PUT bytes 0-99/100', 'GET', 'PUT bytes 60-99/100'],
  );
});

test('a failure that won’t pass by itself fails at once', async () => {
  const SESSION = 'https://upload.example/drive-session-3';
  await withFetch(
    (url) => {
      if (url.includes('uploadType=resumable')) return new Response('{}', { status: 200, headers: { Location: SESSION } });
      return new Response(JSON.stringify({ error: { message: 'Insufficient permissions', errors: [{ reason: 'insufficientPermissions' }] } }), { status: 403 });
    },
    async () => {
      const send = await new Drive(() => 'token').startUpload({ name: 'fid', parentId: 'parent', size: BIG, appProperties: {} });
      await assert.rejects(send(new Uint8Array(100), 0, 100), { code: 'drive-scope' });
    },
  );
});

// ---------------------------------------------------------------------------
// A small file goes in one request
// ---------------------------------------------------------------------------
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const DATA = new TextEncoder().encode('encrypted bytes');

test('Google Drive: a small file goes in one request, under an id asked for beforehand', async () => {
  const details = { name: 'fid', parentId: 'parent', size: DATA.length, appProperties: { secureBox: 'blob', blob: 'fid' } };
  const sent = [];
  let trouble = [];
  const drive = new Drive(() => 'token');
  const answer = async (url, init) => {
    if (url.includes('/files/generateIds')) return reply({ ids: ['ID1', 'ID2', 'ID3', 'ID4', 'ID5'] });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    if (!url.includes('uploadType=multipart')) throw new Error(`unexpected ${url}`);
    const [, boundary] = /boundary=(\S+)$/.exec(init.headers['Content-Type']);
    const parts = (await new Response(init.body).text()).split(`--${boundary}`);
    sent.push({ details: JSON.parse(parts[1].split('\r\n\r\n')[1]), bytes: parts[2].split('\r\n\r\n')[1].replace(/\r\n$/, ''), end: parts[3] });
    const wrong = trouble.shift();
    if (wrong) return wrong();
    return reply({ id: sent.at(-1).details.id });
  };
  const upload = async (options = {}) => (await drive.startUpload({ ...details, ...options }))(DATA, 0, DATA.length);
  const calls = await withFetch(answer, async () => {
    assert.equal(await upload(), 'ID1');
    assert.deepEqual(sent[0], { details: { id: 'ID1', name: 'fid', mimeType: 'application/octet-stream', parents: ['parent'], appProperties: { secureBox: 'blob', blob: 'fid' } }, bytes: 'encrypted bytes', end: '--' });
    // It arrived, but the answer was lost: Drive has that id already, so it isn't there twice.
    trouble = [() => Promise.reject(new TypeError('Failed to fetch')), () => reply({ error: { code: 409, errors: [{ reason: 'fileIdInUse' }] } }, 409)];
    assert.equal(await upload(), 'ID2');
    // Refused: at once, and there's nothing to take away.
    trouble = [() => reply({ error: { code: 403, errors: [{ reason: 'storageQuotaExceeded' }] } }, 403)];
    const full = await drive.startUpload(details);
    await assert.rejects(full(DATA, 0, DATA.length), { code: 'quota' });
    await full.abort();
    // Stopped while it's sent: if it arrived, it goes again.
    const stop = new AbortController();
    trouble = [() => (stop.abort(), Promise.reject(new DOMException('Stopped.', 'AbortError')))];
    const stopped = await drive.startUpload({ ...details, signal: stop.signal });
    await assert.rejects(stopped(DATA, 0, DATA.length), { name: 'AbortError' });
    await stopped.abort();
  });
  assert.equal(calls.filter((c) => c.url.includes('generateIds')).length, 1, 'ids for many files at a time');
  assert.deepEqual(calls.filter((c) => c.method === 'DELETE').map((c) => c.url), ['https://www.googleapis.com/drive/v3/files/ID4']);
});

test('Google Drive: refused for a reason Secure Box doesn’t know, a small file goes as the others do, and so do the next', async () => {
  const SESSION = 'https://upload.example/drive-session-4';
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const refused of ['/files/generateIds', 'uploadType=multipart']) {
      const drive = new Drive(() => 'token');
      const calls = await withFetch(
        (url) => {
          if (url.includes(refused)) return reply({ error: { code: 400, message: 'Something new' } }, 400);
          if (url.includes('/files/generateIds')) return reply({ ids: ['ID1', 'ID2'] });
          if (url.includes('uploadType=resumable')) return new Response('{}', { status: 200, headers: { Location: SESSION } });
          if (url === SESSION) return reply({ id: 'made' });
          throw new Error(`unexpected ${url}`);
        },
        async () => {
          for (let i = 0; i < 2; i++) assert.equal(await (await drive.startUpload({ name: 'fid', parentId: 'parent', size: DATA.length, appProperties: {} }))(DATA, 0, DATA.length), 'made');
        },
      );
      assert.equal(calls.filter((c) => c.url.includes(refused)).length, 1, refused);
    }
  } finally {
    console.warn = warn;
  }
});

test('OneDrive: a small file goes in one request, never over another, and a lost answer is no second copy', async () => {
  const od = new OneDrive(() => 'token');
  let trouble = [];
  let there = { id: 'THERE', size: DATA.length };
  const answer = (url, init) => {
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    if (init.method !== 'PUT') return reply(there);
    const wrong = trouble.shift();
    return wrong ? wrong() : reply({ id: 'NEW', '@microsoft.graph.downloadUrl': 'https://files.example/new' }, 201);
  };
  const lost = () => Promise.reject(new TypeError('Failed to fetch'));
  const taken = () => reply({ error: { code: 'nameAlreadyExists', message: 'x' } }, 409);
  const calls = await withFetch(answer, async () => {
    const upload = async (options = {}) => (await od.startUpload({ parentId: 'P!1', name: 'fid', size: DATA.length, ...options }))(DATA, 0, DATA.length);
    assert.equal(await upload(), 'NEW');
    assert.equal(await od.downloadUrl('NEW'), 'https://files.example/new', 'its link came with the answer');
    trouble = [lost, taken];
    assert.equal(await upload(), 'THERE');
    // Something else is there under that name: never taken for this file.
    there = { id: 'OTHER', size: 3 };
    trouble = [lost, taken];
    await assert.rejects(upload(), { code: 'exists' });
    trouble = [taken];
    await assert.rejects(upload(), { code: 'exists' });
    // No folder yet: OneDrive makes it.
    await upload({ parentId: undefined, folderName: 'Encrypted files' });
    // Stopped while it's sent: if it arrived, it goes to the recycle bin.
    const stop = new AbortController();
    trouble = [() => (stop.abort(), Promise.reject(new DOMException('Stopped.', 'AbortError')))];
    const send = await od.startUpload({ parentId: 'P!1', name: 'gone', size: DATA.length, signal: stop.signal });
    await assert.rejects(send(DATA, 0, DATA.length), { name: 'AbortError' });
    await send.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const G = 'https://graph.microsoft.com/v1.0/me/drive';
  assert.equal(calls[0].url, `${G}/items/P!1:/fid:/content?@microsoft.graph.conflictBehavior=fail`);
  assert.ok(calls.some((c) => c.url === `${G}/special/approot:/Encrypted%20files/fid:/content?@microsoft.graph.conflictBehavior=fail`));
  assert.deepEqual(calls.filter((c) => c.method === 'DELETE').map((c) => c.url), [`${G}/items/OTHER`]);
});

test('an upload stopped on its way that arrives later is cleared then; one of a move stays for the next try', async (t) => {
  const real = globalThis.setTimeout;
  const later = [];
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...args) => (ms === 3000 || ms === 12_000 ? later.push({ ms, run }) : real(run, ms, ...args)));
  const settle = () => new Promise((resolve) => real(resolve, 20));
  let arrived = false;
  let stop;
  const stopped = () => (stop.abort(), Promise.reject(new DOMException('Stopped.', 'AbortError')));
  const missing = () => reply({ error: { code: 404, message: 'x' } }, 404);
  const gone = () => new Response(null, { status: 204 });
  const google = (url, init) => {
    if (url.includes('/files/generateIds')) return reply({ ids: ['ID1', 'ID2', 'ID3'] });
    if (init.method === 'DELETE') return arrived ? gone() : missing();
    if (url.includes('uploadType=resumable')) return new Response(null, { status: 200, headers: { Location: 'https://upload.example/session' } });
    if (init.method === 'POST' || init.method === 'PUT') return stopped();
    return reply({ files: arrived ? [{ id: 'ID9', size: '1', appProperties: { blob: 'fid' } }] : [] });
  };
  const oneDrive = (url, init) => {
    if (init.method === 'DELETE') return gone();
    if (init.method === 'POST') return reply({ uploadUrl: 'https://upload.example/session' });
    if (init.method === 'PUT') return stopped();
    return arrived ? reply({ id: 'LATE' }) : missing();
  };
  const warn = t.mock.method(console, 'warn', () => {});
  for (const [cloud, answer, start] of [
    ['Google Drive', google, (options) => new Drive(() => 'token').startUpload({ name: 'fid', parentId: 'P', appProperties: {}, ...options })],
    ['OneDrive', oneDrive, (options) => new OneDrive(() => 'token').startUpload({ name: 'fid', parentId: 'P', ...options })],
  ]) {
    for (const size of [DATA.length, BIG]) {
      for (const keep of [false, true]) {
        arrived = false;
        later.length = 0;
        stop = new AbortController();
        const calls = await withFetch(answer, async () => {
          const send = await start({ size, signal: stop.signal, keep });
          await assert.rejects(send(DATA, size - DATA.length, size), { name: 'AbortError' });
          await send.abort();
          await settle();
          assert.equal(later.length, keep ? 0 : 1, `${cloud}, ${size} bytes`);
          if (keep) return;
          arrived = true;
          later.shift().run();
          await settle();
          assert.equal(later.length, 0, 'once it’s gone, that’s it');
        });
        const deleted = calls.filter((c) => c.method === 'DELETE' && !c.url.includes('session')).length;
        assert.equal(deleted > 0, !keep, `${cloud}, ${size} bytes, ${keep ? 'a move' : 'an upload'}`);
      }
    }
  }
  warn.mock.restore();
});

test('pieces follow the connection: bigger on a fast one, smaller on a slow one, always in the cloud’s units', async (t) => {
  const MB = 1024 * 1024;
  const sent = [];
  let speed = 0; // ms a piece takes
  const now = performance.now.bind(performance);
  let passed = 0;
  t.mock.method(performance, 'now', () => now() + passed);
  const pieces = async (total, unit, first = 8 * MB) => {
    sent.length = 0;
    const send = async (piece, offset) => {
      passed += speed;
      sent.push(piece.length / MB);
      return offset + piece.length === total ? 'id' : null;
    };
    const writer = createPieceWriter({ total, send: Object.assign(send, { pieceSize: first, pieceUnit: unit }) });
    const chunk = new Uint8Array(MB);
    for (let at = 0; at < total; at += MB) await writer.write(total - at < MB ? chunk.subarray(0, total - at) : chunk);
    assert.equal(writer.result, 'id');
    return [...sent];
  };
  speed = 1000;
  assert.deepEqual(await pieces(100 * MB, 256 * 1024), [8, 16, 32, 32, 12]);
  speed = 5000;
  assert.deepEqual(await pieces(30 * MB, 256 * 1024), [8, 8, 8, 6]);
  speed = 20_000;
  assert.deepEqual(await pieces(17 * MB, 256 * 1024), [8, 4, 2, 2, 1]);
  assert.deepEqual(await pieces(17 * MB, 4 * MB), [8, 4, 4, 1], 'never under one unit');
  speed = 1000;
  assert.deepEqual(await pieces(30 * MB, 0), [8, 8, 8, 6], 'a cloud that doesn’t say gets even pieces');
  assert.deepEqual(await pieces(80 * MB, 320 * 1024, 10 * MB), [10, 20, 40, 10]);
});
