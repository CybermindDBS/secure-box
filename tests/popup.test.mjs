// Signing in again in a pop-up (Reconnect). The pop-up closes as soon as it has handed over its
// answer, and then the access still has to be fetched, which takes Dropbox seconds: that isn't
// "closed before you signed in". A pop-up that closes without an answer is, for every cloud.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconnectDropboxWithPopup } from '../src/core/dropbox.js';
import { isAuthPopupReturn, reconnectWithPopup, relayAuthPopupReturn } from '../src/core/google.js';
import { reconnectMicrosoftWithPopup } from '../src/core/microsoft.js';

const HOME = 'https://box.test/';
const goTo = (href) => {
  const { origin, pathname, search, hash } = new URL(href);
  globalThis.location = { origin, pathname, search, hash };
};
globalThis.history = { replaceState: (_, __, href) => goTo(new URL(href, HOME).href) };
goTo(HOME);

let popup;
globalThis.document = { hasFocus: () => true };
globalThis.window = {
  open: (url) => (popup = { closed: false, location: { href: url }, close: () => (popup.closed = true) }),
  close: () => (popup.closed = true), // the pop-up's own page, once it has handed over its answer
};

const later = () => new Promise((resolve) => setImmediate(resolve));
const until = async (done, what) => {
  for (let i = 0; i < 2000 && !done(); i++) await later();
  assert.ok(done(), what);
};

const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const TENANT = '0f8fad5b-d9cb-469f-a165-70867728950e';
/** What each cloud answers once it's asked for the access, and the account that must come of it. */
const CLOUDS = [
  {
    name: 'Dropbox',
    reconnect: (options) => reconnectDropboxWithPopup({ clientId: 'app', expectedSub: 'dbid:AAAyou', ...options }),
    token: () => ({ access_token: 'new', token_type: 'bearer', expires_in: 14399, scope: 'files.metadata.read files.content.read files.content.write', account_id: 'dbid:AAAyou' }),
    account: { account_id: 'dbid:AAAyou', email: 'you@example.com' },
    sub: 'dbid:AAAyou',
  },
  {
    name: 'Microsoft',
    reconnect: (options) => reconnectMicrosoftWithPopup({ clientId: 'app', loginHint: 'you@example.com', previous: { identity: { sub: 'ms:you', email: 'you@example.com' } }, ...options }),
    token: (asked) => ({
      access_token: 'new',
      refresh_token: 'refresh',
      expires_in: 3600,
      scope: 'Files.ReadWrite.AppFolder',
      id_token: `${part({ alg: 'none' })}.${part({ iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, aud: 'app', nonce: asked.get('nonce'), oid: 'you', email: 'you@example.com' })}.x`,
    }),
    sub: 'ms:you',
  },
];

for (const { name, reconnect, token, account, sub } of CLOUDS) {
  test(`${name}: the access may take long to come after the pop-up closed`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const realFetch = globalThis.fetch;
    let handOut = null; // the answer to the request for the access, when it's let go
    let asked;
    globalThis.fetch = (url) => (String(url).endsWith('/token') ? new Promise((resolve) => (handOut = () => resolve(Response.json(token(asked))))) : Promise.resolve(Response.json(account)));
    try {
      let answers = 0;
      let over = '';
      const done = reconnect({ onAnswer: () => answers++ });
      done.then(() => (over = 'signed in'), (err) => (over = err.code));
      await until(() => popup.location.href, 'the pop-up goes to the sign-in page');
      asked = new URL(popup.location.href).searchParams;
      t.mock.timers.tick(90_000); // you, typing a password there
      assert.equal(answers, 0);

      goTo(`${asked.get('redirect_uri')}?code=c&state=${asked.get('state')}`);
      assert.ok(isAuthPopupReturn());
      relayAuthPopupReturn();
      await until(() => handOut, 'the access is asked for');
      assert.equal(answers, 1, 'said once, as soon as the answer is here');
      t.mock.timers.tick(100);
      assert.ok(popup.closed);
      for (let i = 0; i < 20; i++) {
        t.mock.timers.tick(1000);
        await later();
      }
      assert.equal(over, '', 'still waiting for the access, twenty seconds on');
      handOut();
      const auth = await done;
      assert.equal(auth.accessToken, 'new');
      assert.equal(auth.identity.sub, sub);
      assert.equal(answers, 1);
    } finally {
      globalThis.fetch = realFetch;
      goTo(HOME);
    }
  });

  test(`${name}: a request for the access that’s never answered ends too`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const realFetch = globalThis.fetch;
    let sent = false;
    globalThis.fetch = (url, { signal }) => {
      sent = true;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    };
    try {
      const done = reconnect({});
      done.catch(() => {});
      await until(() => popup.location.href, 'the pop-up goes to the sign-in page');
      const said = new URL(popup.location.href).searchParams;
      goTo(`${said.get('redirect_uri')}?code=c&state=${said.get('state')}`);
      relayAuthPopupReturn();
      await until(() => sent, 'the access is asked for');
      t.mock.timers.tick(31_000);
      await assert.rejects(done, (err) => ['network', 'timeout'].includes(err.code) && err.message.length > 20);
    } finally {
      globalThis.fetch = realFetch;
      goTo(HOME);
    }
  });
}

test('a pop-up closed without an answer is said, for every cloud', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const all = [...CLOUDS.map((cloud) => cloud.reconnect), (options) => reconnectWithPopup({ clientId: 'app', loginHint: 'you@example.com', expectedSub: 'you', ...options })];
  for (const reconnect of all) {
    let answers = 0;
    const done = reconnect({ onAnswer: () => answers++ });
    done.catch(() => {});
    await until(() => popup.location.href, 'the pop-up goes to the sign-in page');
    popup.closed = true;
    for (let i = 0; i < 10; i++) t.mock.timers.tick(500);
    await assert.rejects(done, { code: 'popup-closed' });
    assert.equal(answers, 0);
  }
});
