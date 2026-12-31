// The streaming worker (public/sw.js), run whole: files encrypted as the app does it, read the way
// a player, a viewer or a download reads them, from a cloud that takes its time, breaks off
// midway or refuses. What comes out is compared byte for byte, and the requests are counted.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import '../src/core/stream-core.js';
import '../src/core/zip-core.js';
import { encryptFile, layout } from '../src/core/fileformat.js';
import { readZipDirectory, readZipEntry } from '../src/core/zip.js';

const MB = 1024 * 1024;
const CODE = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const random = (n) => {
  const out = new Uint8Array(n);
  for (let at = 0; at < n; at += 65536) crypto.getRandomValues(out.subarray(at, Math.min(n, at + 65536)));
  return out;
};
const same = (a, b, why) => assert.ok(Buffer.from(a).equals(Buffer.from(b)), why || 'the same bytes');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A file as the app stores it: { entry, plain, sealed }. */
async function stored(name, type, plain, thumbnail = null) {
  const id = crypto.randomUUID();
  const parts = [];
  const { total } = layout({ size: plain.length, thumbBytes: thumbnail?.length || 0 });
  const meta = await encryptFile({ file: new File([plain], name, { type }), fileId: id, thumbnail, write: async (bytes) => void parts.push(bytes.slice()) });
  const sealed = new Uint8Array(await new Blob(parts).arrayBuffer());
  assert.equal(sealed.length, total);
  return { entry: { id, blob: id, name, type, size: plain.length, key: meta.key, chunk: meta.chunk, thumbBytes: meta.thumbBytes }, plain, sealed };
}

/**
 * The worker with one Secure Box window and `files` in a cloud. `asked`: the requests that reached the
 * cloud. `trouble`: what goes wrong with the next ones, in turn: a Response, 'unreachable', 'silent'
 * (no answer ever), { cut } (it breaks off after so many bytes), { short } (it ends there without a
 * word), { stall } (nothing more comes after those) or { hold } (a promise before the rest goes on).
 * `patience`: how long the worker waits for a silent cloud here, in ms (instead of half a minute),
 * `carry`: how long a request a player dropped waits to be carried on (instead of 5 seconds),
 * `keep`: how long it remembers what a window said about a file (instead of a minute).
 */
function start(files, { source = 'link', links = null } = {}) {
  const asked = [];
  const trouble = [];
  const told = [];
  const box = { locked: false, zip: null, trouble, asked, told, said: [], fresh: 0, quicker: null, links, windows: [], beginning: 0, most: 0, limit: Infinity, refusals: 0, patience: 30_000, carry: 5000, keep: 60_000, stopped: 0 };
  const byId = new Map(files.map((f) => [f.entry.id, f]));
  const fetch = async (url, { method = 'GET', headers = {}, signal } = {}) => {
    const given = new Headers(headers);
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(given.get('Range')).map(Number);
    const id = given.get('Dropbox-API-Arg') || new URL(url).pathname.split('/').pop();
    const request = { from, to, how: `${method} ${new URL(url).host}`, token: given.get('Authorization') || '', sent: 0, over: false, signal };
    asked.push(request);
    const wrong = box.down ? 'unreachable' : trouble.shift();
    box.most = Math.max(box.most, ++box.beginning);
    if (box.beginning > box.limit) {
      box.beginning--;
      box.refusals++;
      throw new TypeError('Failed to fetch');
    }
    await pause(2);
    box.beginning--;
    if (signal?.aborted) throw new DOMException('Stopped.', 'AbortError');
    if (wrong === 'unreachable') throw new TypeError('Failed to fetch');
    if (wrong === 'silent' || box.silent) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException(`Stopped ${++box.stopped}.`, 'AbortError'))));
    if (wrong instanceof Response) return wrong;
    if (id === box.gone) return new Response('', { status: 404 });
    const whole = new URL(url).host === 'whole.test'; // an address that sends all of a file, whatever part is asked for
    if (!whole && from >= byId.get(id).sealed.length) return new Response('', { status: 416 });
    const bytes = whole ? byId.get(id).sealed : byId.get(id).sealed.slice(from, to + 1);
    let at = 0;
    return new Response(
      new ReadableStream({
        async pull(controller) {
          if (wrong?.hold && at) await wrong.hold;
          if (wrong?.stall !== undefined && at >= wrong.stall) return new Promise((resolve) => signal.addEventListener('abort', () => resolve(box.stopped++)));
          if (signal?.aborted) return controller.error(new DOMException('Stopped.', 'AbortError'));
          if (wrong?.cut !== undefined && at >= wrong.cut) return controller.error(new TypeError('network error'));
          if (wrong?.short !== undefined && at >= wrong.short) return controller.close();
          controller.enqueue(bytes.slice(at, (at += 200_000)));
          request.sent = Math.min(at, bytes.length);
          request.over = at >= bytes.length;
          return request.over ? controller.close() : undefined;
        },
      }),
      { status: whole ? 200 : 206 },
    );
  };
  const answer = (message) => {
    told.push(message);
    if (box.locked) return { error: 'locked' };
    const file = byId.get(message.fileId);
    if (message.type === 'unibox-describe') {
      if (!file) return { error: 'This file is gone.', status: 404 };
      if (message.fresh) box.fresh++;
      const token = `T${box.fresh}`;
      const at = { entry: { ...file.entry }, source };
      return source === 'drive' ? { ...at, token, id: file.entry.id } : { ...at, links: (box.links || [{ url: 'https://cloud.test/{id}', token }]).map((l) => ({ ...l, url: l.url.replace('{id}', file.entry.id), ...(l.arg ? { arg: file.entry.id } : {}) })) };
    }
    if (message.type === 'unibox-link') return { link: box.quicker && { url: `${box.quicker}/${file.entry.id}` } };
    if (message.type === 'unibox-zip') return box.zip || { error: 'expired' };
    if (message.type === 'unibox-read' && box.refused) return box.refused;
    if (message.type === 'unibox-read') return { bytes: byId.get(message.name).sealed.slice(message.start, message.end + 1).buffer };
    return null;
  };
  const page = {
    id: 'page',
    url: 'https://box.test/',
    frameType: 'top-level',
    focused: true,
    visibilityState: 'visible',
    postMessage: (message, [port] = []) => (port ? Promise.resolve(answer(message)).then((reply) => port.postMessage(reply)) : box.said.push(message)),
  };
  const on = {};
  const self = {
    registration: { scope: 'https://box.test/' },
    location: { origin: 'https://box.test' },
    navigator: { onLine: true },
    clients: { matchAll: async () => [page, ...box.windows] },
    addEventListener: (type, run) => (on[type] = run),
    UniboxStream: globalThis.UniboxStream,
    UniboxZip: globalThis.UniboxZip,
  };
  // What it keeps for a minute doesn't keep the test waiting for a minute.
  const later = (run, ms) => {
    const wait = ms === 30_000 ? box.patience : ms === 5000 ? box.carry : ms === 60_000 ? box.keep : ms;
    const timer = setTimeout(run, wait);
    if (wait > 4000) timer.unref();
    return timer;
  };
  new Function('self', 'importScripts', 'fetch', 'setTimeout', CODE)(self, () => {}, fetch, later);
  const get = (path, headers = {}) => new Promise((resolve) => on.fetch({ request: new Request(`https://box.test/__unibox/${path}`, { headers }), clientId: 'page', respondWith: resolve }));
  return Object.assign(box, {
    get,
    /** What a player or viewer asks for: bytes `from` to `to` of a file. */
    read: (file, from, to = '') => get(`file/${file.entry.id}`, { Range: `bytes=${from}-${to}` }),
    lock() {
      box.locked = true;
      on.message({ data: { type: 'unibox-lock' }, source: page });
    },
    /** What it says it has under way, as a window asks before a lock. */
    busy: () => new Promise((resolve) => on.message({ data: { type: 'unibox-busy' }, source: page, ports: [{ postMessage: resolve }], waitUntil() {} })),
    navigator: self.navigator,
    page,
  });
}
const bytesOf = async (res) => new Uint8Array(await (await res).arrayBuffer());
/** Reads `n` bytes of `res`, then stops, as a player does that reads on elsewhere. */
async function some(res, n) {
  const reader = res.body.getReader();
  const parts = [];
  for (let got = 0; got < n; got += parts.at(-1).length) parts.push((await reader.read()).value);
  await reader.cancel();
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

const film = await stored('film.mp4', 'video/mp4', random(12 * MB + 12_345), random(30_000));
const paper = await stored('paper.pdf', 'application/pdf', random(5 * MB + 77), random(300_000));

test('a video that starts playing takes two requests, however often the player asks for its start and end', async () => {
  for (const [source, links] of [['drive', null], ['link', [{ url: 'https://cloud.test/{id}', token: 'T', place: 'Dropbox', arg: true }]]]) await startsPlaying(source, links);
});
async function startsPlaying(source, links) {
  const box = start([film], { source, links });
  const { size } = film.entry;
  // Chrome: from the start; the index isn't there, so its end; then from the start again.
  const first = await box.read(film, 0);
  assert.deepEqual([first.status, first.headers.get('Content-Range'), first.headers.get('Content-Type')], [206, `bytes 0-${size - 1}/${size}`, 'video/mp4']);
  same(await some(first, 100_000), film.plain.subarray(0, MB));
  const end = await box.read(film, size - 150_000);
  same(await bytesOf(end), film.plain.subarray(size - 150_000));
  same(await bytesOf(box.read(film, 0)), film.plain);
  assert.equal(box.asked.length, 2, JSON.stringify(box.asked));
  assert.equal(box.asked[0].from, 0, 'the header, thumbnail and content in one go');
  // A jump back to what was read a moment ago: it's still there.
  const at = 7 * MB + 500;
  same(await some(await box.read(film, at), 1), film.plain.subarray(at, 8 * MB));
  assert.equal(box.asked.length, 2);
  box.lock();
}

/** OneDrive's addresses of a file: its own, which keeps to the part that's asked for, and one that always sends all of it. */
const ONEDRIVE = [{ url: 'https://direct.test/{id}' }, { url: 'https://whole.test/{id}', token: 'T', whole: true }];
/** What became of a request: its answer came whole, was cut short, or is still on. */
const fate = (request) => (request.over ? 'whole' : request.signal.aborted ? 'cut' : 'on');
const LONG = await stored('Long.mp4', 'video/mp4', random(38 * MB + 321), random(20_000));
/** The worker with a long video in a cloud, whose header it knows from its thumbnail. */
async function longVideo(source, links) {
  const box = start([LONG], { source, links });
  await bytesOf(box.get(`file/${LONG.entry.id}?part=thumb`));
  box.asked.length = 0;
  return box;
}

test('a jump in a video: what the player drops and asks for again is carried on, so it waits for the cloud once', async () => {
  const dropbox = [{ url: 'https://cloud.test/{id}', token: 'T', place: 'Dropbox', arg: true }];
  for (const [cloud, source, links] of [['Google Drive', 'drive', null], ['Dropbox', 'link', dropbox], ['OneDrive', 'link', ONEDRIVE]]) {
    const box = await longVideo(source, links);
    box.carry = 150;
    // It plays from 2 MB on. Then you jump to 20 MB.
    const first = (await box.read(LONG, 2 * MB)).body.getReader();
    for (let i = 2; i < 8; i++) same((await first.read()).value, LONG.plain.subarray(i * MB, (i + 1) * MB));
    await pause(30);
    await first.cancel();
    if (cloud !== 'OneDrive') assert.deepEqual(box.asked.map(fate), ['cut'], `${cloud}: left open, it would hold up the next`);
    const before = box.asked.length;
    const jump = 20 * MB + 5000;
    // Chrome takes the first bytes, drops the answer, asks for more of where it was, and for where it jumped to again.
    same(await some(await box.read(LONG, jump), 10), LONG.plain.subarray(jump, 21 * MB));
    const [back, on] = await Promise.all([box.read(LONG, 8 * MB), box.read(LONG, jump + 262_144)]);
    same(await some(back, 10), LONG.plain.subarray(8 * MB, 9 * MB), cloud);
    const reader = on.body.getReader();
    const parts = [];
    for (let got = 0; got < 6 * MB; got += parts.at(-1).length) parts.push((await reader.read()).value);
    const read = new Uint8Array(await new Blob(parts).arrayBuffer());
    same(read, LONG.plain.subarray(jump + 262_144, jump + 262_144 + read.length), cloud);
    const asked = box.asked.slice(before).map((a) => Math.floor(a.from / MB));
    assert.deepEqual(asked.filter((from) => from < 20), [], `${cloud}: ${asked}`);
    assert.equal(new Set(asked).size, asked.length, `${cloud} was asked for the same part twice: ${asked}`);
    if (cloud !== 'OneDrive') assert.equal(asked.length, 1);
    if (cloud !== 'OneDrive') assert.deepEqual(box.asked.map(fate), ['cut', 'on'], cloud);
    await reader.cancel();
    // Only two wait at a time, and once one is carried on, the other not for long.
    box.carry = 5000;
    box.asked.length = 0;
    for (const from of [9, 15, 33]) await some(await box.read(LONG, from * MB), 10);
    await pause(30);
    if (cloud !== 'OneDrive') assert.deepEqual(box.asked.map(fate), ['cut', 'on', 'on'], cloud);
    const again = (await box.read(LONG, 15 * MB + 300_000)).body.getReader();
    await again.read();
    await pause(400);
    if (cloud !== 'OneDrive') assert.deepEqual(box.asked.map(fate), ['cut', 'on', 'cut'], cloud);
    await again.cancel();
    // A lock ends those as well.
    box.lock();
    assert.ok(!box.asked.some((a) => fate(a) === 'on'), cloud);
    assert.equal((await box.read(LONG, 26 * MB)).status, 403);
  }
});

const refused = () => new Response('', { status: 403 });

test('OneDrive: what plays comes in pieces, one after another, and a jump cuts none of them short', async () => {
  const long = LONG;
  const box = await longVideo('link', ONEDRIVE);
  box.carry = 40;
  const { size } = long.entry;
  const sizes = () => box.asked.map((a) => Math.round((a.to - a.from + 1) / MB));
  // Read on without a break: they grow, none is asked for twice, and none is left out.
  same(await bytesOf(box.read(long, 6 * MB)), long.plain.subarray(6 * MB));
  assert.deepEqual(sizes().slice(0, 3), [4, 8, 16]);
  assert.ok(box.asked.every((a, i) => a.over && (!i || a.from === box.asked[i - 1].to + 1)));
  // A jump: what was asked for still comes to its end, and nothing more is asked for there.
  box.asked.length = 0;
  same(await some(await box.read(long, 9 * MB), 10), long.plain.subarray(9 * MB, 10 * MB));
  same(await some(await box.read(long, 20 * MB), 10), long.plain.subarray(20 * MB, 21 * MB));
  await pause(150);
  assert.deepEqual([sizes(), box.asked.map(fate)], [[4, 4], ['whole', 'whole']]);
  // A player that has enough for now: the next piece waits until it reads on.
  box.asked.length = 0;
  const reader = (await box.read(long, 4 * MB)).body.getReader();
  let got = (await reader.read()).value.length;
  await pause(120);
  assert.deepEqual(sizes(), [4, 8]);
  for (let next = await reader.read(); !next.done; next = await reader.read()) got += next.value.length;
  assert.equal(got, size - 4 * MB);
  // Its start and end when it begins to play: nothing of the start is asked for again.
  box.asked.length = 0;
  same(await some(await box.read(long, 0), 100_000), long.plain.subarray(0, MB));
  same(await bytesOf(box.read(long, size - 150_000)), long.plain.subarray(size - 150_000));
  same(await some(await box.read(long, 0), 9 * MB), long.plain.subarray(0, 9 * MB));
  assert.equal(box.asked.filter((a) => a.from < MB).length, 1);
  // Anything else than a player gets it in one go.
  box.asked.length = 0;
  same(await bytesOf(box.get(`file/${long.entry.id}?download=1`)), long.plain);
  assert.equal(box.asked.length, 1);
  box.lock();
});

test('OneDrive: a big piece just begun isn’t waited for after a jump, and a lock ends every one at once', async () => {
  const long = LONG;
  const box = await longVideo('link', ONEDRIVE);
  box.carry = 40;
  let go;
  const held = () => ({ hold: new Promise((resolve) => (go = resolve)) });
  // The second piece, of 8 MB, has only begun when the player reads on elsewhere.
  box.trouble.push({}, held());
  same(await some(await box.read(long, 2 * MB), 3 * MB), long.plain.subarray(2 * MB, 5 * MB));
  await pause(20);
  assert.deepEqual(box.asked.map(fate), ['whole', 'on'], 'it may be carried on');
  await pause(80);
  assert.deepEqual(box.asked.map(fate), ['whole', 'cut'], 'to its end would take longer than it’s worth');
  go();
  // A piece that comes to its end after a jump doesn't after a lock.
  box.asked.length = 0;
  box.trouble.length = 0;
  box.trouble.push({}, held());
  const reader = (await box.read(long, 12 * MB)).body.getReader();
  await reader.read();
  const jump = box.read(long, 20 * MB);
  await pause(10);
  assert.equal(box.asked.at(-1).signal.aborted, false);
  box.lock();
  assert.ok(!box.asked.some((a) => fate(a) === 'on'));
  go();
  assert.equal((await jump).status, 403);
  await assert.rejects(async () => {
    for (;;) if ((await reader.read()).done) return;
  }, /locked/);
});

test('OneDrive: a piece that breaks off, ends early or is refused: read on from there, from wherever it can be had', async () => {
  const rest = LONG.plain.subarray(MB);
  for (const wrong of [{ cut: 3 * MB }, { short: 3 * MB }]) {
    const box = await longVideo('link', ONEDRIVE);
    box.trouble.push({}, wrong);
    same(await bytesOf(box.read(LONG, MB)), rest, JSON.stringify(wrong));
    assert.equal(box.fresh, 1);
    assert.ok(box.asked[2].from > box.asked[1].from + 2 * MB, 'not from the piece’s start again');
    box.lock();
  }
  // Its address ran out between two pieces: a new one.
  const box = await longVideo('link', ONEDRIVE);
  box.trouble.push({}, refused());
  same(await bytesOf(box.read(LONG, MB)), rest);
  assert.deepEqual([box.fresh, box.asked.every((a) => a.how === 'GET direct.test')], [1, true]);
  // The new one is refused too: the rest from the address that sends all of the file, asked once.
  const third = await longVideo('link', ONEDRIVE);
  third.trouble.push({}, refused(), refused());
  same(await bytesOf(third.read(LONG, MB)), rest);
  assert.equal(third.asked.filter((a) => a.how === 'GET whole.test').length, 1);
  // The browser can't reach OneDrive any more, but the window can: it reads the rest, as the player reads it.
  const other = await longVideo('link', ONEDRIVE);
  const reader = (await other.read(LONG, MB)).body.getReader();
  const parts = [(await reader.read()).value];
  other.down = true;
  await pause(60);
  const reads = () => other.told.filter((m) => m.type === 'unibox-read').length;
  assert.ok(reads() <= 4, `${reads()} parts read ahead`);
  for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(next.value);
  same(new Uint8Array(await new Blob(parts).arrayBuffer()), rest);
  assert.ok(reads() > 4);
  box.lock();
  third.lock();
  other.lock();
});

test('what a window said about a file is kept for a while after its last use, and as long as it’s being read', async () => {
  const box = start([film]);
  box.keep = 60;
  const described = () => box.told.filter((m) => m.type === 'unibox-describe').length;
  const reader = (await box.read(film, 0)).body.getReader();
  await reader.read();
  assert.equal(described(), 1);
  await pause(200);
  assert.deepEqual(await box.busy(), { downloads: 0, windows: 0, streams: 1 }); // still being read: a jump finds all of it there
  same(await some(await box.read(film, 5 * MB), 10), film.plain.subarray(5 * MB, 6 * MB));
  assert.equal(described(), 1);
  await reader.cancel();
  await pause(250);
  assert.deepEqual(await box.busy(), { downloads: 0, windows: 0, streams: 0 });
  await bytesOf(box.read(film, 0, 99));
  assert.equal(described(), 2, 'nobody read it any more: it’s asked for anew');
  box.lock();
});

test('a lock while a video’s end is still on its way: that stops too, and nothing of it stays', async () => {
  const box = start([film], { source: 'drive' });
  let come;
  box.trouble.push(null, { hold: new Promise((resolve) => (come = resolve)) });
  const reader = (await box.read(film, 0)).body.getReader();
  await reader.read();
  for (let i = 0; i < 100 && box.asked.length < 2; i++) await pause(5);
  assert.equal(box.asked.length, 2, 'its start, and its end');
  assert.ok(box.asked[1].from > box.asked[0].from + 4 * MB);
  box.lock();
  assert.ok(box.asked.every((a) => a.signal.aborted), 'both are stopped at once');
  come();
  await assert.rejects(async () => {
    while (!(await reader.read()).done);
  });
  for (let i = 0; i < 100 && (await box.busy()).streams; i++) await pause(5); // the end is let go of a moment after the start
  assert.deepEqual(await box.busy(), { downloads: 0, windows: 0, streams: 0 });
  assert.equal((await box.read(film, 0)).status, 403);
});

test('any part of a file comes out as it went in, a video’s and a document’s', async () => {
  for (const file of [film, paper]) {
    const box = start([file]);
    const { size } = file.entry;
    const parts = [[0, 0], [size - 1, size - 1], [0, size - 1], [MB - 1, MB], [3 * MB, 3 * MB + 10], [size - 300_000, size - 1], [2 * MB + 5, 4 * MB + 9]];
    for (let i = 0; i < 12; i++) {
      const from = Math.floor(Math.random() * size);
      parts.push([from, from + Math.floor(Math.random() * (size - from))]);
    }
    for (const [from, to] of parts) {
      const res = await box.read(file, from, to);
      assert.equal(res.headers.get('Content-Length'), String(to - from + 1));
      same(await bytesOf(res), file.plain.subarray(from, to + 1), `${file.entry.name} ${from}-${to}`);
    }
    // Several at once, as a player and a preview do.
    const several = await Promise.all(parts.slice(0, 6).map(([from, to]) => bytesOf(box.read(file, from, to))));
    several.forEach((bytes, i) => same(bytes, file.plain.subarray(parts[i][0], parts[i][1] + 1)));
    same(await bytesOf(box.get(`file/${file.entry.id}`)), file.plain, 'without a range');
    assert.equal((await box.read(file, size)).status, 416);
    assert.equal((await bytesOf(box.get(`file/${file.entry.id}?part=thumb`))).length, file.entry.thumbBytes);
  }
});

test('a connection that breaks off while a file is read is taken up again from there', async () => {
  const box = start([film, paper]);
  box.trouble.push({}, { cut: 3 * MB }); // its header (behind a big thumbnail), and its content
  same(await bytesOf(box.get(`file/${paper.entry.id}?download=1`)), paper.plain);
  assert.equal(box.asked.length, 3);
  assert.ok(box.asked[2].from > 2 * MB, 'not from the start again');
  // The same for a video, where a new address is asked for too.
  box.asked.length = 0;
  box.trouble.push({ cut: 5 * MB }, {}, 'unreachable');
  same(await bytesOf(box.read(film, 0)), film.plain);
  assert.ok(box.fresh >= 1);
});

test('a copy that was cut short is said to be, soon and whichever way it’s read, instead of a broken connection', async () => {
  const text = await stored('small.txt', 'text/plain', random(300));
  const ways = [['page', null], ['drive', null], ['link', [{ url: 'https://cloud.test/{id}', token: 'T', place: 'Dropbox', arg: true }]], ['link', ONEDRIVE]];
  const said = [500, 'This file’s encrypted copy is incomplete: it was cut short.'];
  await Promise.all(
    ways.flatMap(([source, links]) =>
      [film, text].flatMap((file) =>
        // In its content, a little before its end, where a chunk begins, in its header, and with nothing left of it.
        [file.sealed.length / 2, file.sealed.length - 100, file.sealed.length - 100_000, 20, 0].map(async (length) => {
          const box = start([{ ...file, sealed: file.sealed.subarray(0, Math.max(0, Math.floor(length))) }], { source, links });
          const what = `${source} ${links?.length || ''} ${file.entry.name} ${length}`;
          const res = await box.get(`file/${file.entry.id}`);
          if (res.status === 200) {
            // What's there comes, then it breaks off, and the window is told why.
            await assert.rejects(bytesOf(res), undefined, what);
            const { status, why } = box.said.find((m) => m.type === 'unibox-stopped');
            assert.deepEqual([status || 500, why], said, what);
          } else assert.deepEqual([res.status, await res.text()], said, what);
          assert.ok(box.asked.length <= 6, `${what}: ${box.asked.length} requests`);
          box.lock();
        }),
      ),
    ),
  );
  // A connection that ends its answers early, each in another place, isn't taken for that.
  const box = start([film]);
  box.trouble.push({ short: MB }, { short: 200_000 }, { short: 2 * MB });
  same(await bytesOf(box.read(film, 0)), film.plain);
  box.lock();
});

test('a connection that breaks off while a file’s header is read is taken up again too', async () => {
  for (const wrong of [{ cut: 0 }, { short: 0 }]) {
    for (const file of [film, paper]) {
      const box = start([file]);
      box.trouble.push(wrong); // (a big thumbnail before the content: the header has a request of its own)
      same(await bytesOf(box.get(`file/${file.entry.id}`)), file.plain, `${file.entry.name} ${JSON.stringify(wrong)}`);
      box.lock();
    }
  }
});

test('a cloud that goes silent counts as a broken connection: asked once more, taken up from there, or said in the end', async () => {
  const video = await stored('Clip.mp4', 'video/mp4', random(6 * MB + 77));
  const small = await stored('Note.txt', 'text/plain', random(900));
  const at = { url: 'https://cloud.test/{id}', token: 'T', place: 'Dropbox', arg: true };
  for (const [source, links, place] of [['link', [at], 'Dropbox'], ['link', null, 'OneDrive'], ['drive', null, 'Google Drive']]) {
    const box = start([video, small], { source, links });
    box.patience = 40;
    // No answer begins: the request is stopped, and another one sent.
    box.trouble.push('silent');
    same(await bytesOf(box.read(small, 0)), small.plain, `${place}: the second time`);
    assert.deepEqual([box.asked.length, box.stopped], [2, 1], place);
    // Nothing more comes midway: on from there.
    box.asked.length = 0;
    box.trouble.push({ stall: 3 * MB });
    same(await bytesOf(box.get(`file/${video.entry.id}?download=1`)), video.plain, `${place}: taken up again`);
    assert.equal(box.asked.length, 2, place);
    assert.ok(box.asked[1].from > 2 * MB, 'nothing that had arrived is fetched again');
    // Never an answer: it says so, rather than wait for ever.
    box.asked.length = 0;
    box.silent = true;
    const res = await box.read(video, 5 * MB);
    assert.equal(res.status, 504, place);
    assert.equal(await res.text(), `${place} didn’t answer in time. Try again.`);
    assert.equal(box.asked.length, 2, place);
    box.lock();
  }
});

test('a paused player isn’t a silent cloud: nothing is given up while nobody reads', async () => {
  const video = await stored('Clip.mp4', 'video/mp4', random(9 * MB));
  const box = start([video]);
  box.patience = 30;
  const reader = (await box.read(video, 0)).body.getReader();
  let got = (await reader.read()).value.length;
  await pause(200);
  for (let next = await reader.read(); !next.done; next = await reader.read()) got += next.value.length;
  assert.equal(got, video.plain.length);
  assert.equal(box.stopped, 0);
  box.lock();
});

test('an access that ended is said at once, not tried again for a minute; a failure that passes is', async () => {
  const box = start([film]);
  const at = 3 * MB;
  same(await some(await box.read(film, at), 1), film.plain.subarray(at, 4 * MB));
  // Every address refuses, and so does the page's own access.
  const no = () => new Response('{"error":{}}', { status: 401 });
  box.trouble.push(no(), no(), no(), no());
  box.refused = { error: 'Your Microsoft access has ended.', status: 0 };
  const from = Date.now();
  const refused = await box.read(film, 6 * MB);
  assert.deepEqual([refused.status, await refused.text()], [502, 'Your Microsoft access has ended.']);
  assert.ok(Date.now() - from < 400, `after ${Date.now() - from} ms`);
  // Busy for a moment while it plays: it goes on.
  Object.assign(box, { links: [{ url: 'https://cloud.test/{id}', token: 'T' }], refused: null });
  box.trouble.length = 0;
  const res = await box.read(film, 5 * MB);
  box.trouble.push({ cut: 100_000 }, no(), no());
  same(await bytesOf(res), film.plain.subarray(5 * MB));
});

test('locking stops what’s being read, and nothing of it is handed out after', async () => {
  const box = start([film]);
  let go;
  box.trouble.push({ hold: new Promise((resolve) => (go = resolve)) });
  const res = await Promise.race([box.read(film, 0), pause(50)]);
  assert.equal(res, undefined, 'it waits for its first bytes');
  box.trouble.length = 0;
  const playing = await box.read(film, 3 * MB);
  const reader = playing.body.getReader();
  await reader.read();
  box.lock();
  go();
  await assert.rejects(async () => {
    for (;;) if ((await reader.read()).done) return;
  }, /locked/);
  for (const from of [0, film.entry.size - 1000]) {
    const after = await box.read(film, from);
    assert.deepEqual([after.status, await after.text()], [403, 'Secure Box is locked.']);
  }
});

test('Dropbox: asked with the file named in a header, then at the quicker address once there is one', async () => {
  const links = [
    { url: 'https://content.dropboxapi.com/2/files/download', arg: true, token: 'T', place: 'Dropbox' },
    { url: 'https://content.dropboxapi.com/2/files/download/{id}', token: 'T', place: 'Dropbox' },
  ];
  const box = start([film, paper], { links });
  box.quicker = 'https://uc1.dl.dropboxusercontent.com';
  same(await some(await box.read(film, 0), 10), film.plain.subarray(0, MB));
  assert.deepEqual([box.asked[0].how, box.asked[0].token], ['POST content.dropboxapi.com', 'Bearer T']);
  await pause(30);
  same(await some(await box.read(film, 8 * MB), 10), film.plain.subarray(8 * MB, 9 * MB));
  assert.deepEqual([box.asked.at(-1).how, box.asked.at(-1).token], ['GET uc1.dl.dropboxusercontent.com', '']);
  // It ran out: the usual address again.
  box.trouble.push(new Response('Gone', { status: 410 }));
  same(await some(await box.read(film, 6 * MB), 10), film.plain.subarray(6 * MB, 7 * MB));
  assert.equal(box.asked.at(-1).how, 'POST content.dropboxapi.com');
  // One that isn't there says so, whatever is asked for.
  box.trouble.push(new Response(JSON.stringify({ error_summary: 'path/not_found/..' }), { status: 409 }));
  const gone = await box.get(`file/${paper.entry.id}`);
  assert.deepEqual([gone.status, await gone.text()], [404, 'This file’s encrypted copy is missing from your Dropbox.']);
  // No address works: the page reads it instead.
  box.down = true;
  same(await bytesOf(box.get(`file/${paper.entry.id}`)), paper.plain);
  assert.ok(box.told.some((m) => m.type === 'unibox-read'));
  // A document isn't read in jumps: no quicker address is asked for.
  assert.equal(box.told.filter((m) => m.type === 'unibox-link').length, 1);
});

test('OneDrive: the address that sends the whole file is only used from the start, or when no new one helps', async () => {
  const hosts = () => box.asked.splice(0).map((a) => a.how.slice(4));
  const box = await longVideo('link', ONEDRIVE);
  same(await some(await box.read(LONG, 0), 10), LONG.plain.subarray(0, MB));
  await pause(30);
  hosts();
  // Its address ran out during a long video: a new one is asked for, and the jump begins where it goes to.
  box.trouble.push(refused());
  same(await some(await box.read(LONG, 10 * MB), 10), LONG.plain.subarray(10 * MB, 11 * MB));
  await pause(30);
  assert.deepEqual([[...new Set(hosts())], box.fresh], [['direct.test'], 1]);
  // The new one is refused as well: all of the file, and what comes before is left out.
  box.trouble.push(refused(), refused());
  same(await some(await box.read(LONG, 25 * MB), 10), LONG.plain.subarray(25 * MB, 26 * MB));
  assert.deepEqual([hosts(), box.fresh], [['direct.test', 'direct.test', 'whole.test'], 2]);
  box.lock();
  // From the start there's nothing to leave out: no need to ask for a new one first.
  const paperBox = start([paper], { links: ONEDRIVE });
  paperBox.trouble.push(refused());
  same(await bytesOf(paperBox.get(`file/${paper.entry.id}`)), paper.plain);
  assert.equal(paperBox.fresh, 0);
});

test('back online, a file goes on from the cloud itself; the window reads it only while nothing else works', async () => {
  const box = await longVideo('link', null);
  await some(await box.read(LONG, 0), 100_000);
  await pause(20);
  const reads = () => box.told.filter((m) => m.type === 'unibox-read').length;
  box.down = true;
  box.refused = { error: 'You’re offline. Connect to the internet, then try again.', status: 503 };
  const off = await box.read(LONG, 10 * MB);
  assert.deepEqual([off.status, await off.text()], [503, box.refused.error]);
  // Connected again: the cloud is asked, with a new address.
  box.down = false;
  box.refused = null;
  let before = reads();
  same(await some(await box.read(LONG, 10 * MB), 10), LONG.plain.subarray(10 * MB, 11 * MB));
  assert.equal(reads(), before);
  await pause(30);
  // This browser can't reach the cloud's addresses, but the window can read the file: it stays with that.
  box.down = true;
  same(await some(await box.read(LONG, 20 * MB), 10), LONG.plain.subarray(20 * MB, 21 * MB));
  await pause(30);
  before = [reads(), box.fresh];
  assert.ok(before[0]);
  same(await some(await box.read(LONG, 30 * MB), 10), LONG.plain.subarray(30 * MB, 31 * MB));
  assert.ok(reads() > before[0]);
  assert.equal(box.fresh, before[1], 'addresses aren’t asked for every time');
  box.lock();
});

test('a copy that was missing and is put back opens at once, though it’s at another address now', async () => {
  const gone = 'This file’s encrypted copy is missing from your';
  for (const [cloud, source] of [['OneDrive', 'link'], ['Google Drive', 'drive']]) {
    const box = start([paper], { source, links: source === 'link' ? [{ url: 'https://cloud.test/{id}', token: 'T' }] : null });
    box.gone = paper.entry.id;
    const none = await box.get(`file/${paper.entry.id}`);
    assert.deepEqual([none.status, await none.text()], [404, `${gone} ${cloud}.`]);
    // The window is asked where it is each time, and not told an address from before.
    const asks = () => box.told.filter((m) => m.type === 'unibox-describe').length;
    const before = asks();
    box.gone = null;
    same(await bytesOf(box.get(`file/${paper.entry.id}`)), paper.plain);
    assert.equal(asks(), before + 1, cloud);
  }
});

test('Dropbox: a folder of photos and a ZIP of many small files begin no more downloads at once than it takes', async () => {
  const photos = await Promise.all(Array.from({ length: 40 }, (_, i) => stored(`photo ${i}.jpg`, 'image/jpeg', random(3000 + i), random(900 + i))));
  const links = [{ url: 'https://content.dropboxapi.com/2/files/download', arg: true, token: 'T', place: 'Dropbox' }];
  const box = start(photos, { links });
  const pictures = await Promise.all(photos.map((p) => box.get(`file/${p.entry.id}?part=thumb`)));
  assert.deepEqual([...new Set(pictures.map((r) => r.status))], [200]);
  assert.equal(box.most, 16);
  assert.equal(box.asked.length, 40);
  box.most = 0;
  box.zip = { name: 'Photos.zip', entries: photos.map((p) => ({ path: p.entry.name, size: p.entry.size, mtime: 0, fileId: p.entry.id })) };
  const zip = readZipDirectory(await bytesOf(box.get('zip/job/Photos.zip')));
  assert.equal(zip.entries.size, 40);
  same(await readZipEntry(zip, 'photo 39.jpg'), photos[39].plain);
  assert.ok(box.most > 4 && box.most <= 16, `${box.most} at once`);
  // One it refuses all the same (another device is downloading too) is asked for again soon after.
  const again = start(photos.slice(0, 14), { links });
  again.limit = 12;
  const slower = await Promise.all(photos.slice(0, 14).map((p) => again.get(`file/${p.entry.id}?part=thumb`)));
  assert.deepEqual([...new Set(slower.map((r) => r.status))], [200]);
  assert.deepEqual([again.refusals, again.asked.length], [2, 16]);
  assert.ok(!again.told.some((m) => m.type === 'unibox-read'), 'the page wasn’t asked to read them instead');
});

test('a download that breaks off midway: the window is told why, but not when it was stopped', async () => {
  const note = await stored('note.txt', 'text/plain', new TextEncoder().encode('Kyoto in spring'));
  const lost = await stored('lost.txt', 'text/plain', random(500));
  const box = start([note, lost, film]);
  const stopped = () => box.said.filter((m) => m.type === 'unibox-stopped');
  box.zip = { name: 'Trip.zip', entries: [note, lost, film].map((f) => ({ path: `Trip/${f.entry.name}`, size: f.entry.size, fileId: f.entry.id })) };
  box.gone = lost.entry.id;
  await assert.rejects(bytesOf(box.get('zip/job/Trip.zip')));
  await pause(20);
  assert.deepEqual(stopped(), [{ type: 'unibox-stopped', url: 'https://box.test/__unibox/zip/job/Trip.zip', why: 'Couldn’t make the ZIP: the encrypted copy of “lost.txt” is missing.', status: 404 }]);
  // A player is told about too: it only knows that it can't read on.
  box.said.length = 0;
  film.sealed[7 * MB] ^= 1;
  await assert.rejects(bytesOf(box.read(film, 2 * MB)));
  film.sealed[7 * MB] ^= 1;
  await pause(20);
  assert.deepEqual(stopped().map((m) => [m.url, m.why]), [[`https://box.test/__unibox/file/${film.entry.id}`, 'This file failed its integrity check: its encrypted copy is damaged or was tampered with.']]);
  // One that's read to its end, or that you stopped, isn't told about; nor one a lock stopped.
  box.said.length = 0;
  same(await bytesOf(box.get(`file/${film.entry.id}?download=1`)), film.plain);
  await some(await box.get(`file/${film.entry.id}?download=1`), 10);
  box.gone = '';
  await some(await box.get('zip/job/Trip.zip'), 10);
  const running = (await box.get(`file/${film.entry.id}?download=1`)).body.getReader();
  await running.read();
  box.lock();
  await assert.rejects(async () => {
    while (!(await running.read()).done);
  });
  await pause(20);
  assert.deepEqual(stopped(), []);
});

test('a download counts from the moment it’s asked for, so that Lock asks first, until it ends, fails or is stopped', async () => {
  const zip = { name: 'Trip.zip', entries: [{ path: `Trip/${film.entry.name}`, size: film.entry.size, fileId: film.entry.id }] };
  /** A worker whose first answer from the cloud stops midway until `go()`, asked for `path`. */
  const begin = async (path, headers) => {
    const box = Object.assign(start([film]), { zip });
    let go;
    box.trouble.push({ hold: new Promise((resolve) => (go = resolve)) });
    const coming = box.get(path, headers);
    await pause(50);
    return { box, go, coming, downloads: async () => (await box.busy()).downloads, told: () => box.said.filter((m) => m.type === 'unibox-downloads').map((m) => m.running) };
  };
  for (const path of [`file/${film.entry.id}?download=1`, 'zip/job/Trip.zip']) {
    const { box, go, coming, downloads, told } = await begin(path);
    assert.deepEqual([await downloads(), told()], [1, [1]], `${path}: its first bytes are on their way`);
    go();
    const res = await coming;
    assert.deepEqual([res.status, await downloads()], [200, 1], path);
    await bytesOf(res);
    await pause(5);
    assert.deepEqual([await downloads(), told()], [0, [1, 0]], `${path}: saved`);
    await some(await box.get(path), 10);
    assert.deepEqual([await downloads(), told()], [0, [1, 0, 1, 0]], `${path}: stopped in the browser`);

    const locked = await begin(path);
    locked.box.lock();
    locked.go();
    assert.equal((await locked.coming).status, 403, path);
    assert.deepEqual([await locked.downloads(), locked.told()], [0, [1, 0]], `${path}: locked before its first bytes`);

    const refused = Object.assign(start([film], { source: 'drive' }), { zip });
    refused.trouble.push(...Array.from({ length: 6 }, () => new Response('{}', { status: 401 })));
    assert.equal((await refused.get(path)).status, 401, path);
    assert.equal((await refused.busy()).downloads, 0, `${path}: it can’t be had`);
  }
  // What's only shown isn't a download.
  const shown = await begin(`file/${film.entry.id}`, { Range: 'bytes=0-' });
  assert.deepEqual([await shown.downloads(), shown.told()], [0, []]);
  shown.go();
  await some(await shown.coming, 10);
});

test('why a file can’t be read is what the window that has it says, not one that’s locked or has another vault open', async () => {
  const box = start([paper]);
  const another = (id, says) => ({ ...box.page, id, focused: false, postMessage: (message, [port] = []) => port?.postMessage(says) });
  box.down = true;
  box.refused = { error: 'You’re offline. Connect to the internet, then try again.', status: 503 };
  for (const said of [{ error: 'locked' }, { error: 'Your Microsoft access has ended. Reconnect to continue.', status: 401 }, { error: 'This file’s encrypted copy is missing from your OneDrive.', status: 404 }]) {
    box.windows = [another('other', said)];
    const res = await box.get(`file/${paper.entry.id}`);
    assert.deepEqual([res.status, await res.text()], [503, box.refused.error], said.error);
  }
  // Locked meanwhile, in every window.
  box.refused = { error: 'locked' };
  box.windows = [another('other', { error: 'locked' })];
  const locked = await box.get(`file/${paper.entry.id}`);
  assert.deepEqual([locked.status, await locked.text()], [403, 'Secure Box is locked.']);
});

test('a jump in a video that can’t be read: the window is told why, as the player isn’t', async () => {
  const box = start([film, paper]);
  const stopped = () => box.said.filter((m) => m.type === 'unibox-stopped').map((m) => [m.url, m.why, m.status]);
  await some(await box.read(film, 0), 100_000);
  await pause(20);
  box.down = true;
  box.refused = { error: 'You’re offline. Connect to the internet, then try again.', status: 503 };
  // Its start is still at hand, so asking for that tells nothing of what's wrong.
  assert.equal((await box.read(film, 0, 0)).status, 206);
  assert.deepEqual(stopped(), []);
  const far = await box.read(film, 7 * MB);
  assert.deepEqual([far.status, await far.text()], [503, box.refused.error]);
  await pause(20);
  assert.deepEqual(stopped(), [[`https://box.test/__unibox/file/${film.entry.id}`, box.refused.error, 503]]);
  // A download that can't begin says so itself: its answer is read by the window that asked for it.
  box.said.length = 0;
  assert.equal((await box.get(`file/${paper.entry.id}?download=1`)).status, 503);
  await pause(20);
  assert.deepEqual(stopped(), []);
});

test('Google Drive: an access that ran out while a file is open is renewed once, by the page', async () => {
  const box = start([paper], { source: 'drive' });
  same(await some(await box.read(paper, 0, 10), 5), paper.plain.subarray(0, 11));
  box.trouble.push(new Response(JSON.stringify({ error: { code: 401, message: 'x' } }), { status: 401 }));
  same(await bytesOf(box.read(paper, MB)), paper.plain.subarray(MB));
  assert.deepEqual(box.asked.slice(-2).map((a) => a.token), ['Bearer T0', 'Bearer T1']);
});

test('a ZIP: every file and folder in it whole, and one that can’t be made says why', async () => {
  const note = await stored('note.txt', 'text/plain', new TextEncoder().encode('Kyoto in spring'));
  const empty = await stored('empty.txt', 'text/plain', new Uint8Array(0));
  const files = [note, empty, paper, film];
  const box = start(files);
  const entries = [{ path: 'Trip/', dir: true, size: 0 }, ...files.map((f) => ({ path: `Trip/${f.entry.name}`, size: f.entry.size, fileId: f.entry.id }))];
  box.zip = { name: 'Trip.zip', entries };
  box.trouble.push({}, { cut: MB }); // the second file breaks off midway
  const res = await box.get('zip/job/Trip.zip');
  assert.deepEqual([res.status, res.headers.get('Content-Type')], [200, 'application/zip']);
  const bytes = await bytesOf(res);
  assert.equal(bytes.length, Number(res.headers.get('Content-Length')));
  const zip = readZipDirectory(bytes);
  for (const f of files) same(await readZipEntry(zip, `Trip/${f.entry.name}`), f.plain, f.entry.name);

  // Nothing but folders and empty files: nothing has to be read first.
  box.zip = { name: 'Empty.zip', entries: [entries[0], entries[2]] };
  assert.equal((await box.get('zip/job/Empty.zip')).status, 200);
  // The first file is missing, or the access is over: said at once, with the file's name where it's one of many.
  const alone = start([note, paper]);
  alone.zip = { name: 'Trip.zip', entries: [entries[0], entries[2], { ...entries[1] }] };
  alone.trouble.push(new Response('', { status: 404 }));
  const missing = await alone.get('zip/job/Trip.zip');
  assert.deepEqual([missing.status, await missing.text()], [404, 'Couldn’t make the ZIP: the encrypted copy of “note.txt” is missing.']);
  const over = start([note], { source: 'drive' });
  over.zip = { name: 'Trip.zip', entries: [entries[1]] };
  for (let i = 0; i < 4; i++) over.trouble.push(new Response('{}', { status: 401 }));
  const ended = await over.get('zip/job/Trip.zip');
  assert.equal(ended.status, 401);
  assert.match(await ended.text(), /\baccess has ended\b/); // what offers Reconnect goes by (explain.js, saysAccessEnded)
  // Damaged, or cut short: which one, so that the others can be downloaded without it.
  const spoilt = note.sealed.slice();
  spoilt[spoilt.length - 1] ^= 1;
  for (const sealed of [spoilt, note.sealed.subarray(0, 60)]) {
    const broken = start([{ ...note, sealed }, paper]);
    broken.zip = { name: 'Trip.zip', entries: [{ ...entries[1] }, entries[3]] };
    const damaged = await broken.get('zip/job/Trip.zip');
    assert.deepEqual([damaged.status, await damaged.text()], [500, 'Couldn’t make the ZIP: the encrypted copy of “note.txt” is damaged. Leave that file out to download the rest.']);
  }
  // Changed since the list was made, or the list is too old.
  alone.zip = { name: 'Trip.zip', entries: [{ ...entries[1], size: 3 }] };
  assert.match(await (await alone.get('zip/job/Trip.zip')).text(), /changed while it was being zipped/);
  alone.zip = null;
  assert.equal((await alone.get('zip/job/Trip.zip')).status, 410);
});
