// Parts of Secure Box loaded when first needed (core/parts.js): when one can't be, what it says. An
// update is one cause, no connection the other, and only the first is helped by reloading the page.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { loadPart } from '../src/core/parts.js';

globalThis.location = new URL('https://box.test/index.html');
const online = (is) => Object.defineProperty(globalThis, 'navigator', { value: { onLine: is }, configurable: true });
const fails = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module: https://box.test/assets/gone-abc.js'));

beforeEach(() => {
  online(true);
  mock.method(console, 'error', () => {});
});
afterEach(() => mock.restoreAll());

test('a part that loads is handed over as it is', async () => {
  assert.deepEqual(await loadPart(async () => ({ part: 1 })), { part: 1 });
});

test('the site answers, so the part’s old file is gone from it: an update, and reloading helps', async () => {
  const asked = [];
  mock.method(globalThis, 'fetch', async (url, { method, cache }) => (asked.push([url, method, cache]), new Response(null, { status: 200 })));
  await assert.rejects(loadPart(fails), { message: 'Secure Box was updated while this page was open. Reload the page, then try again.' });
  assert.deepEqual(asked, [['/index.html', 'HEAD', 'no-store']]);
});

test('no connection: it says so, and nothing of reloading, which would lose the page', async () => {
  const fetching = mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('Failed to fetch');
  });
  await assert.rejects(loadPart(fails), { code: 'network', offline: false, message: 'Secure Box couldn’t reach its own site, box.test. Check your connection and try again.' });
  online(false);
  await assert.rejects(loadPart(fails), { code: 'network', offline: true, message: 'You’re offline. Connect to the internet, then try again.' });
  assert.equal(fetching.mock.callCount(), 1, 'the browser knows it’s offline: nothing is asked');
});
