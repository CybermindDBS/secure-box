// The page's side of the streaming worker (core/stream.js): how a new version takes over without
// cutting anything off, and how a window that lost its worker gets it back.
import assert from 'node:assert/strict';
import { test } from 'node:test';

/** A browser's service workers, as far as the page deals with them. */
class Workers extends EventTarget {
  controller = null;
  registered = [];
  registration = null;
  async register(url) {
    this.registered.push(String(url));
    this.onRegister?.(String(url));
    return this.registration;
  }
  async getRegistration() {
    return this.registration;
  }
}
/** One worker: what it's told lands in `told`; `busy` is its answer to unibox-busy (none: it says nothing). */
function worker(name, busy) {
  const told = [];
  const self = Object.assign(new EventTarget(), {
    scriptURL: `https://box.test/${name}`,
    state: 'activated',
    told,
    busy,
    postMessage(message, [port] = []) {
      told.push(message.type);
      if (port && self.busy) port.postMessage(self.busy);
      self.on?.(message.type);
    },
  });
  return self;
}

const workers = new Workers();
Object.defineProperty(globalThis.navigator, 'serviceWorker', { value: workers, configurable: true });
globalThis.window = Object.assign(new EventTarget(), { isSecureContext: true });
let playing = null;
globalThis.document = { baseURI: 'https://box.test/', querySelector: (what) => (what === 'video, audio' ? playing : null) };
const { askWorker, startStreaming, streamsBusy, whenStopped, whyStopped } = await import('../src/core/stream.js');

const turn = async (n = 20) => {
  while (n--) await new Promise((resolve) => setImmediate(resolve));
};
const answers = { ok: () => new Response('the file', { headers: { 'Content-Type': 'image/png' } }), host: () => new Response('<h1>Page not found</h1>', { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), locked: () => new Response('locked', { status: 423, headers: { 'Content-Type': 'text/plain' } }) };
/** Every message from here on is counted anew, with `active` in charge and `waiting` behind it. */
async function begin({ active, waiting = null, controlled = true }) {
  workers.registration = Object.assign(new EventTarget(), { active, waiting, installing: null });
  workers.controller = controlled ? active : null;
  workers.registered.length = 0;
  workers.onRegister = null;
  playing = null;
  return startStreaming({ describe: async () => null, read: async () => null, quicker: async () => null });
}

test('a new version takes over once nothing is being read any more, in any window', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = worker('sw.js', { downloads: 0, windows: 1, streams: 2 });
  const next = worker('sw.js');
  assert.equal(await begin({ active: old, waiting: next }), true);
  await turn();
  assert.deepEqual(next.told, [], 'a video plays in another window: it waits');
  old.busy = { downloads: 1, windows: 1, streams: 1 };
  t.mock.timers.tick(30_000);
  await turn();
  assert.deepEqual(next.told, [], 'a download runs: it waits');
  old.busy = { downloads: 0, windows: 1, streams: 0 };
  t.mock.timers.tick(30_000);
  await turn();
  assert.deepEqual(next.told, ['unibox-take-over']);
});

test('one that comes out while the page is open does the same', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = worker('sw.js', { downloads: 0, windows: 0, streams: 0 });
  await begin({ active: old });
  const next = worker('sw.js');
  next.state = 'installing';
  workers.registration.installing = next;
  workers.registration.dispatchEvent(new Event('updatefound'));
  await turn();
  assert.deepEqual(next.told, []);
  next.state = 'installed';
  Object.assign(workers.registration, { installing: null, waiting: next });
  next.dispatchEvent(new Event('statechange'));
  await turn();
  assert.deepEqual(next.told, ['unibox-take-over']);
});

test('an earlier version doesn’t say what it’s reading: it’s followed only once nothing can be', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = worker('sw.js', { downloads: 0, windows: 1 });
  const next = worker('sw.js');
  await begin({ active: old, waiting: next });
  await turn();
  const later = async () => (t.mock.timers.tick(30_000), await turn(), next.told.length);
  assert.equal(await later(), 0, 'another window is open');
  old.busy = { downloads: 1, windows: 0 };
  assert.equal(await later(), 0, 'a download runs');
  old.busy = { downloads: 0, windows: 0 };
  playing = {};
  assert.equal(await later(), 0, 'a video is open here');
  playing = null;
  old.busy = null;
  assert.equal(await later(), 0, 'it doesn’t answer');
  t.mock.timers.tick(1000);
  await turn();
  old.busy = { downloads: 0, windows: 0 };
  assert.equal(await later(), 1);
});

test('a page opened past the worker (Shift+Reload) asks it to serve this page too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const active = worker('sw.js', { downloads: 0, windows: 0, streams: 0 });
  active.on = (type) => {
    if (type !== 'unibox-claim') return;
    workers.controller = active;
    queueMicrotask(() => workers.dispatchEvent(new Event('controllerchange')));
  };
  assert.equal(await begin({ active, controlled: false }), true);
  assert.deepEqual(active.told, ['unibox-claim']);
});

test('a window whose requests don’t reach the worker any more gets it back, once for all of them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lost = worker('sw.js', { downloads: 0, windows: 0, streams: 0 });
  await begin({ active: lost });
  workers.registered.length = 0;
  let there = false;
  workers.onRegister = (url) => {
    there = true;
    workers.controller = workers.registration.active = worker(url, { downloads: 0, windows: 0, streams: 0 }); // it takes over by itself
    queueMicrotask(() => workers.dispatchEvent(new Event('controllerchange')));
  };
  const had = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => (asked.push(url), there ? answers.ok() : answers.host());
  try {
    let told = 0;
    const [one, two] = await Promise.all([askWorker('__unibox/file/a', undefined, () => told++), askWorker('__unibox/file/b')]);
    assert.deepEqual([await one.text(), await two.text(), told], ['the file', 'the file', 1]);
    assert.deepEqual(workers.registered, ['sw.js?again'], 'started anew once, under another address');
    assert.deepEqual(asked, ['__unibox/file/a', '__unibox/file/b', '__unibox/file/-', '__unibox/file/a', '__unibox/file/b']);
    // Lost once more: that address is taken by now.
    there = false;
    assert.equal(await (await askWorker('__unibox/file/a')).text(), 'the file');
    assert.deepEqual(workers.registered, ['sw.js?again', 'sw.js?anew']);
    // Another window has had it brought back meanwhile: it isn't started again, which would cut that one off.
    there = false;
    globalThis.fetch = async (url) => (url.endsWith('/-') && (there = true), there ? answers.ok() : answers.host());
    assert.equal(await (await askWorker('__unibox/file/a')).text(), 'the file');
    assert.equal(workers.registered.length, 2);
    // What the worker itself answers is passed on: a copy that's missing, a vault that's locked.
    globalThis.fetch = async () => answers.locked();
    assert.equal((await askWorker('__unibox/file/a')).status, 423);
    assert.equal(workers.registered.length, 2);
  } finally {
    globalThis.fetch = had;
  }
});

test('a new version that took over is tried at once, before a file is opened', async (t) => {
  const active = worker('sw.js', { downloads: 0, windows: 0, streams: 0 });
  await begin({ active });
  await turn();
  const had = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => (asked.push(url), answers.locked());
  t.after(() => (globalThis.fetch = had));
  workers.dispatchEvent(new Event('controllerchange'));
  await turn();
  assert.ok(asked.length && asked.every((url) => url === '__unibox/file/-'), asked.join());
});

test('a worker that can’t be had back: it says to reload the page, not that a file is missing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await begin({ active: worker('sw.js', { downloads: 0, windows: 0, streams: 0 }) });
  const had = globalThis.fetch;
  globalThis.fetch = async () => answers.host();
  t.after(() => (globalThis.fetch = had));
  const asking = askWorker('__unibox/file/a').catch((err) => err);
  await turn();
  t.mock.timers.tick(5000);
  const err = await asking;
  assert.equal(err.message, 'This tab can’t read files any more. Reload the page, then try again.');
  assert.equal(err.status, undefined);
});

test('why a file broke off: waited for a moment, as the player knows first, and kept apart for each file', async () => {
  await begin({ active: worker('sw.js') });
  const says = (name, why, status = 503) => workers.dispatchEvent(Object.assign(new Event('message'), { data: { type: 'unibox-stopped', url: `https://box.test/__unibox/file/${name}`, why, status } }));
  const film = whyStopped('__unibox/file/film');
  setTimeout(() => says('film', 'You’re offline.'), 20);
  setTimeout(() => says('song', 'It’s gone.', 404), 25); // another one, in another window
  assert.deepEqual([(await film).why, (await film).status], ['You’re offline.', 503]);
  await turn();
  assert.deepEqual([(await whyStopped('https://box.test/__unibox/file/song')).status, (await whyStopped('__unibox/file/film')).why], [404, 'You’re offline.']);
  assert.equal(await whyStopped('__unibox/file/picture', 60), null); // it's damaged, say
});

test('a frame or a download doesn’t say why it broke off: that’s passed on, with its status, for as long as it’s wanted', async () => {
  await begin({ active: worker('sw.js') });
  const says = (name, why, status) => workers.dispatchEvent(Object.assign(new Event('message'), { data: { type: 'unibox-stopped', url: `https://box.test/__unibox/file/${name}`, why, status } }));
  const heard = new Set(); // (each begin() above listens too)
  const first = whenStopped('__unibox/file/paper', (why, status) => heard.add(`first: ${why} ${status}`));
  says('paper', 'It’s gone.', 404);
  says('letter', 'It’s damaged.', 500); // another one
  const second = whenStopped('__unibox/file/paper', (why, status) => heard.add(`second: ${why} ${status}`)); // shown again
  first(); // the earlier view goes after the new one is there
  says('paper', 'It’s damaged.', 500);
  second();
  says('paper', 'It’s gone.', 404);
  assert.deepEqual([...heard], ['first: It’s gone. 404', 'second: It’s damaged. 500']);
});

test('what the worker says it has under way; nothing is made up when it doesn’t answer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const active = worker('sw.js', { downloads: 2, windows: 1, streams: 3 });
  assert.deepEqual(await streamsBusy(active), { downloads: 2, windows: 1, streams: 3 });
  active.busy = null;
  const asking = streamsBusy(active);
  t.mock.timers.tick(1000);
  assert.deepEqual(await asking, { downloads: 0, windows: null, streams: null });
  workers.controller = null;
  assert.deepEqual(await streamsBusy(), { downloads: 0, windows: null, streams: null });
});
