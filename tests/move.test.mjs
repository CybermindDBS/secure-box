// Move or copy this vault (session/migrate.js): the places it offers, and which account each one
// signs in to. Another account of the open vault's cloud always asks which one, and so does "Use a
// different account"; a cloud already signed in to is used as it is.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Vite gives a worker's address for "?worker&url"; here nothing runs in one.
registerHooks({ resolve: (name, context, next) => (name.endsWith('?worker&url') ? { url: 'data:text/javascript,export default ""', shortCircuit: true } : next(name, context)) });

// The session's modules look at the page as they load.
globalThis.location = new URL('https://box.test/');
const stored = new Map();
globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.document = { addEventListener() {}, hasFocus: () => true, visibilityState: 'visible', querySelector: () => null, querySelectorAll: () => [] };
const asked = []; // the sign-in pages opened
globalThis.window = {
  addEventListener() {},
  removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  isSecureContext: true,
  /** A pop-up: the page it's sent to is noted. */
  open(url) {
    const popup = {
      closed: false,
      close: () => (popup.closed = true),
      location: {
        set href(to) {
          asked.push(new URL(to));
        },
      },
    };
    if (url) asked.push(new URL(url));
    return popup;
  },
};
// What they leave running (a channel to other windows, a clock) would keep this process going.
const { BroadcastChannel, setInterval } = globalThis;
globalThis.BroadcastChannel = undefined;
globalThis.setInterval = (...args) => setInterval(...args).unref();
const { destinations, lookThere } = await import('../src/session/migrate.js');
const { state } = await import('../src/session/store.js');
Object.assign(globalThis, { BroadcastChannel, setInterval });

const COMPANY = { google: 'Google', microsoft: 'Microsoft', dropbox: 'Dropbox' };
const ASKS_WHICH = { google: 'select_account', microsoft: 'select_account', dropbox: 'login' }; // how each is asked for the choice
const signedIn = (provider) => ({ provider, accessToken: 'token', expiresAt: Date.now() + 3_600_000, identity: { email: `you@${provider}.example.com`, sub: 'you' }, driveGranted: true });
const until = async (done) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
};

/** The page lookThere signs in on, or null when it needs none; the sign-in is then cancelled. */
async function signInPage(row, options) {
  asked.length = 0;
  const stop = new AbortController();
  const looking = lookThere(row, { ...options, signal: stop.signal });
  let over = false;
  looking.catch(() => {}).finally(() => (over = true));
  await until(() => asked.length || over);
  stop.abort();
  await looking.catch(() => {});
  return asked[0] || null;
}

test('the places a vault can go: each cloud this copy is set up for, and another account of its own', () => {
  Object.assign(state, { config: { googleClientId: 'g', microsoftClientId: '0f8fad5b-d9cb-469f-a165-70867728950e', dropboxAppKey: 'd' }, master: { kid: 'kid' }, auths: {} });
  const names = () => destinations().map((row) => row.name);
  state.provider = 'google';
  assert.deepEqual(names(), ['Another Google account', 'OneDrive', 'Dropbox', 'This device']);
  state.provider = 'dropbox';
  assert.deepEqual(names(), ['Google Drive', 'OneDrive', 'Another Dropbox account', 'This device']);
  state.config = { ...state.config, dropboxAppKey: '' };
  state.provider = 'google';
  assert.deepEqual(names(), ['Another Google account', 'OneDrive', 'This device'], 'without an app key, Dropbox isn’t there');
});

test('another account is always asked for by a choice of accounts; a cloud signed in to already isn’t asked again', async () => {
  Object.assign(state, { config: { googleClientId: 'g', microsoftClientId: '0f8fad5b-d9cb-469f-a165-70867728950e', dropboxAppKey: 'd' }, master: { kid: 'kid' } });
  const real = { fetch: globalThis.fetch, warn: console.warn };
  globalThis.fetch = async () => new Response('{}', { status: 404 }); // nothing to look at: only the sign-in counts here
  console.warn = () => {};
  try {
    for (const provider of ['google', 'microsoft', 'dropbox']) {
      const elsewhere = provider === 'google' ? 'microsoft' : 'google';
      const auths = { [provider]: signedIn(provider), [elsewhere]: signedIn(elsewhere) };
      Object.assign(state, { provider, auths, auth: auths[provider], identity: auths[provider].identity });
      // From the open vault's own cloud: another account of it, though this one is signed in.
      const other = destinations().find((row) => row.other);
      assert.equal(other.name, `Another ${COMPANY[provider]} account`);
      assert.equal((await signInPage(other, { another: false }))?.searchParams.get('prompt'), ASKS_WHICH[provider], `another ${COMPANY[provider]} account`);

      // From elsewhere: the account signed in there is used, unless you ask for a different one.
      Object.assign(state, { provider: elsewhere, auth: auths[elsewhere], identity: auths[elsewhere].identity });
      const row = destinations().find((r) => r.provider === provider);
      assert.equal(await signInPage(row, { another: false }), null, `${COMPANY[provider]}: signed in already`);
      const different = await signInPage(row, { another: true });
      assert.equal(different?.searchParams.get('prompt'), ASKS_WHICH[provider], `a different ${COMPANY[provider]} account`);
      assert.equal(different.searchParams.get('login_hint'), null, 'and none is suggested');
    }
  } finally {
    globalThis.fetch = real.fetch;
    console.warn = real.warn;
  }
});
