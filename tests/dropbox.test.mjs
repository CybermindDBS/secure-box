// Dropbox, against a stand-in that answers as Dropbox's reference says Dropbox does
// (stand-in-dropbox.mjs): signing in, reading, saving over the right version only, uploads that
// survive lost answers, changes that never cross, deletes, the storage, and every refusal in words.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock, test } from 'node:test';
import './like-chrome.mjs';
import {
  DROPBOX_FULL,
  DROPBOX_PIECE,
  Dropbox,
  beginDropboxSignIn,
  createRoom,
  dropboxFailure,
  dropboxUnanswered,
  headerJson,
  reconnectDropboxWithPopup,
  tagsOf,
  takeDropboxRedirect,
} from '../src/core/dropbox.js';
import { isAuthPopupReturn, isSignInReturn, relayAuthPopupReturn, takeGoogleRedirect } from '../src/core/google.js';
import { GB, MB, StandInDropbox } from './stand-in-dropbox.mjs';

const text = (body) => new Response(body).text();
const bytes = (n, from = 0) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + from) % 251);
const sameBytes = (a, b) => assert.ok(Buffer.from(a).equals(Buffer.from(b)), 'the same bytes');

/**
 * Runs `body(dropbox, client)` with every request going to a stand-in Dropbox, and waits a
 * hundred times shorter than they are (between tries, between questions about a job).
 */
async function withDropbox(body, options = {}) {
  const dropbox = new StandInDropbox(options);
  const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, warn: console.warn };
  globalThis.fetch = dropbox.fetch;
  globalThis.setTimeout = (fn, ms, ...args) => real.setTimeout(fn, ms / 100, ...args);
  console.warn = () => {};
  const session = { token: 'token' };
  try {
    return await body(dropbox, new Dropbox(() => session.token), session);
  } finally {
    globalThis.fetch = real.fetch;
    globalThis.setTimeout = real.setTimeout;
    console.warn = real.warn;
  }
}

/** Runs `body` while the browser says it's offline, or not (Node's navigator doesn't say either way). */
const setOnline = (online) => Object.defineProperty(globalThis.navigator, 'onLine', { value: online, configurable: true, writable: true });
const forgetOnline = () => delete globalThis.navigator.onLine;

// ---------------------------------------------------------------------------
// Signing in
// ---------------------------------------------------------------------------
const HOME = 'https://box.test/';
/** The browser tab: where it is, where it's sent, and what it keeps. */
const tab = { went: '' };
const goTo = (href) => {
  const url = new URL(href);
  globalThis.location = { origin: url.origin, pathname: url.pathname, search: url.search, hash: url.hash, assign: (to) => (tab.went = to) };
};
const kept = new Map();
globalThis.sessionStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) };
globalThis.history = { replaceState: (_, __, href) => goTo(new URL(href, HOME).href) };
goTo(HOME);

/** A sign-in from the page `HOME`, up to the page Dropbox sends the browser back to. */
async function signIn(dropbox, options = {}, answer = {}) {
  goTo(HOME);
  await beginDropboxSignIn({ clientId: 'app', ...options });
  goTo(dropbox.authorize(tab.went, answer));
}

test('signing in asks for Secure Box’s own folder only, for a few hours, and with nothing to steal on the way', async () => {
  goTo(HOME);
  await beginDropboxSignIn({ clientId: 'app', loginHint: 'you@example.com' });
  const asked = new URL(tab.went);
  assert.equal(`${asked.origin}${asked.pathname}`, 'https://www.dropbox.com/oauth2/authorize');
  const said = Object.fromEntries(asked.searchParams);
  const { state, verifier } = JSON.parse(kept.get('unibox.dbauth'));
  assert.deepEqual(said, {
    client_id: 'app',
    response_type: 'code',
    redirect_uri: 'https://box.test/index.html',
    scope: 'account_info.read files.metadata.read files.content.read files.content.write',
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    token_access_type: 'online', // no refresh token: nothing that lasts
  });
  assert.match(state, /^db\.[\w-]{22}$/);
  assert.match(verifier, /^[\w-]{43}$/);
  assert.ok(!tab.went.includes(verifier) && !tab.went.includes('example.com'), 'neither the secret half nor the email goes into the address');

  // Another account, approving again, and by itself: never "without showing anything" (prompt=none),
  // which Dropbox answers with its sign-in page all the same, or with an "Error (500)".
  const prompts = [];
  for (const options of [{ prompt: 'select_account' }, { prompt: 'consent' }, { silent: true, loginHint: 'you@example.com' }]) {
    await beginDropboxSignIn({ clientId: 'app', ...options });
    prompts.push(new URL(tab.went).searchParams.get('prompt'));
  }
  assert.deepEqual(prompts, ['login', 'consent', null]);
  kept.clear();
});

test('back from Dropbox: the code in the address becomes a sign-in, and leaves the address', async () => {
  await withDropbox(async (dropbox) => {
    assert.equal(dropboxUnanswered(), false);
    await signIn(dropbox);
    assert.equal(dropboxUnanswered(), true, 'until Dropbox’s answer is taken');
    assert.ok(location.search.includes('code=') && isSignInReturn() && !isAuthPopupReturn());
    const auth = await takeDropboxRedirect('app');
    const lasts = auth.expiresAt - Date.now();
    assert.ok(lasts > 3.99 * 3600_000 && lasts <= 4 * 3600_000, 'four hours');
    assert.deepEqual({ ...auth, expiresAt: 0 }, {
      provider: 'dropbox',
      accessToken: 'token2',
      refreshToken: '',
      expiresAt: 0,
      identity: { sub: 'dbid:AAAyou', email: 'you@example.com' },
      driveGranted: true,
      chosen: false, // whoever is signed in to Dropbox here: Secure Box says so when that's unusual
    });
    assert.equal(location.search, '', 'the code is out of the address');
    assert.equal(dropboxUnanswered(), false);
    assert.equal(kept.size, 0);

    // Asked which account: whichever it is, it was chosen. The access is handed over at once
    // (vaults.js reads the vault with it), before Dropbox has said what the account is called.
    await signIn(dropbox, { prompt: 'select_account' });
    const early = [];
    const whole = await takeDropboxRedirect('app', { onAccess: (given) => early.push(given, { ...given.identity }) });
    assert.equal(whole.chosen, true);
    assert.equal(early[0], whole, 'the same sign-in, completed later');
    assert.deepEqual(early[1], { sub: 'dbid:AAAyou', email: '' });
    assert.equal(whole.identity.email, 'you@example.com');

    // A permission left out: Secure Box asks for it (as with the other clouds).
    dropbox.scope = 'account_info.read files.metadata.read files.content.read';
    await signIn(dropbox);
    assert.equal((await takeDropboxRedirect('app')).driveGranted, false);
  });
});

test('one address can have several accounts: a team’s goes by the team’s name too', async () => {
  await withDropbox(async (dropbox) => {
    dropbox.accounts.set('dbid:AAAteam', { email: 'you@example.com', team: 'Acme' });
    await signIn(dropbox, {}, { account: 'dbid:AAAteam' });
    assert.deepEqual((await takeDropboxRedirect('app')).identity, { sub: 'dbid:AAAteam', email: 'you@example.com · Acme' });
    // In the background, only the one used last is taken, whichever of them that was.
    await signIn(dropbox, { silent: true, loginHint: 'you@example.com' }, { account: 'dbid:AAAteam' });
    await assert.rejects(takeDropboxRedirect('app'), { code: 'other-account', silent: true, message: 'You’re signed in to Dropbox as you@example.com · Acme, but this browser last used you@example.com there.' });
    await signIn(dropbox, { silent: true, loginHint: 'you@example.com · Acme' }, { account: 'dbid:AAAteam' });
    assert.equal((await takeDropboxRedirect('app')).identity.sub, 'dbid:AAAteam');
    await signIn(dropbox, { silent: true, loginHint: 'you@example.com · Acme' });
    await assert.rejects(takeDropboxRedirect('app'), { code: 'other-account', silent: true });
  });
  goTo(HOME);
});

test('a page that isn’t Dropbox’s answer is left to the others, and Dropbox’s is left alone by them', async () => {
  for (const href of [HOME, `${HOME}?demo`, `${HOME}#state=abc&id_token=x`, `${HOME}#code=x&state=ms.abc`]) {
    goTo(href);
    assert.equal(await takeDropboxRedirect('app'), null);
    assert.equal(location.search + location.hash, new URL(href).search + new URL(href).hash, 'the address stays as it was');
  }
  goTo(`${HOME}?code=x&state=db.abc`);
  assert.equal(takeGoogleRedirect('google-app'), null);
  assert.ok(location.search.includes('db.abc'));
  goTo(HOME);
});

test('a sign-in that fails says why; one tried in the background never does', async () => {
  await withDropbox(async (dropbox) => {
    // Cancelled on Dropbox's page.
    await signIn(dropbox, {}, { error: 'access_denied' });
    await assert.rejects(takeDropboxRedirect('app'), (err) => err.code === 'access_denied' && err.message === 'Sign-in was cancelled.' && !err.silent);
    assert.equal(location.search, '');

    // An answer meant for another tab, or made up.
    await signIn(dropbox);
    goTo(location.origin + location.pathname + location.search.replace(/state=db\.[^&]+/, 'state=db.other'));
    await assert.rejects(takeDropboxRedirect('app'), { code: 'state', message: 'This sign-in was already used, or was started in another tab. Please sign in again.' });
    assert.equal(dropbox.tokens.size, 1, 'and its code was never used');

    // Secure Box's own registration.
    await signIn(dropbox);
    await assert.rejects(takeDropboxRedirect('another-app'), (err) => {
      assert.equal(err.code, 'registration');
      assert.equal(err.title, 'Secure Box can’t sign in to Dropbox right now');
      assert.equal(err.body, 'The problem is with Secure Box’s registration at Dropbox, not with your account. Your vault is still in your Dropbox: nothing is lost.');
      assert.equal(err.detail, 'invalid_client');
      return true;
    });

    // A code that ran out.
    await signIn(dropbox);
    dropbox.codes.clear();
    await assert.rejects(takeDropboxRedirect('app'), { code: 'invalid_grant', message: 'The Dropbox sign-in expired. Please sign in again.' });

    // By itself: Dropbox showed its own page, where you pressed Cancel; and signed in there as someone else.
    await signIn(dropbox, { silent: true, loginHint: 'you@example.com' }, { error: 'access_denied' });
    await assert.rejects(takeDropboxRedirect('app'), { code: 'access_denied', silent: true });
    dropbox.accounts.set('dbid:AAAother', 'other@example.com');
    await signIn(dropbox, { silent: true, loginHint: 'you@example.com' }, { account: 'dbid:AAAother' });
    await assert.rejects(takeDropboxRedirect('app'), { code: 'other-account', silent: true, message: 'You’re signed in to Dropbox as other@example.com, but this browser last used you@example.com there.' });
    await signIn(dropbox, { silent: true, loginHint: 'You@Example.com' });
    assert.equal((await takeDropboxRedirect('app')).identity.sub, 'dbid:AAAyou', 'the same address, however it’s written');

    // Not set up here.
    await signIn(dropbox);
    await assert.rejects(takeDropboxRedirect(''), { code: 'setup' });
  });
  goTo(HOME);
});

test('once Dropbox was gone to for nothing, Secure Box waits to be asked to', async (t) => {
  const local = new Map();
  globalThis.localStorage = { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, String(v)), removeItem: (k) => local.delete(k) };
  const { dropboxNeedsYou, dropboxSignedIn, noteAskedDropbox } = await import('../src/session/memory.js');
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  assert.equal(dropboxNeedsYou(), false);
  noteAskedDropbox();
  assert.equal(dropboxNeedsYou(), false, 'it may be answering right now, in another tab');
  t.mock.timers.tick(21_000);
  assert.equal(dropboxNeedsYou(), true, 'it showed a page of its own, and you left it');
  t.mock.timers.setTime(1_799_000_000_000);
  assert.equal(dropboxNeedsYou(), true, 'also after the clock was set back');
  dropboxSignedIn();
  assert.equal(dropboxNeedsYou(), false);
  assert.equal(local.size, 0, 'and nothing stays behind');
  delete globalThis.localStorage;
});

test('Reconnect: a pop-up, for the account that’s open and no other', async () => {
  const popups = [];
  let closed = 0; // pop-ups that closed themselves
  const had = { window: globalThis.window, document: globalThis.document };
  globalThis.document = { hasFocus: () => true };
  globalThis.window = {
    open: (url, name, features) => {
      const popup = { name, features, closed: false, location: { href: url }, close: () => (popup.closed = true) };
      popups.push(popup);
      return popup;
    },
    close: () => closed++,
  };
  /** The pop-up's page: Dropbox answers, and the page it goes back to hands that to the app's tab. */
  const answer = async (dropbox, options) => {
    const popup = popups.at(-1);
    while (!popup.location.href) await new Promise((resolve) => setImmediate(resolve));
    const { prompt } = Object.fromEntries(new URL(popup.location.href).searchParams);
    goTo(dropbox.authorize(popup.location.href, options));
    assert.ok(isAuthPopupReturn(), 'the pop-up knows itself');
    const before = closed;
    relayAuthPopupReturn();
    assert.equal(location.search, '');
    while (closed === before) await new Promise((resolve) => setTimeout(resolve, 10));
    return prompt;
  };
  try {
    await withDropbox(async (dropbox) => {
      dropbox.accounts.set('dbid:AAAother', 'other@example.com');
      const reconnect = (signal) => reconnectDropboxWithPopup({ clientId: 'app', expectedSub: 'dbid:AAAyou', signal });

      let done = reconnect();
      assert.equal(await answer(dropbox), undefined, 'nothing to choose when Dropbox knows who it is');
      assert.equal((await done).identity.sub, 'dbid:AAAyou');
      assert.equal((await done).chosen, false);
      assert.equal(popups[0].name, 'unibox-dropbox');

      // Someone else is signed in to Dropbox here: said, and the next pop-up asks to sign in anew.
      done = reconnect();
      done.catch(() => {});
      await answer(dropbox, { account: 'dbid:AAAother' });
      await assert.rejects(done, {
        code: 'wrong-account',
        message: 'That was a different Dropbox account (other@example.com). Try again: Dropbox then asks you to sign in, so you can use the account you unlocked Secure Box with.',
      });
      done = reconnect();
      assert.equal(await answer(dropbox), 'login');
      assert.equal((await done).identity.email, 'you@example.com');
      assert.equal((await done).chosen, true);
      done = reconnect();
      assert.equal(await answer(dropbox), undefined, 'and only the next one');
      await done;

      // Cancelled in Secure Box: the pop-up goes too.
      const stop = new AbortController();
      done = reconnect(stop.signal);
      stop.abort();
      await assert.rejects(done, { code: 'cancelled' });
      assert.equal(popups.at(-1).closed, true);

      globalThis.window.open = () => null;
      await assert.rejects(reconnect(), { code: 'popup-blocked' });
    });
  } finally {
    Object.assign(globalThis, had);
    goTo(HOME);
  }
});

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------
test('a text file comes with the version it is; one that isn’t there is nothing, not a failure', async () => {
  await withDropbox(async (dropbox, client) => {
    const rev = dropbox.put('/Secure Box Vault.json', '{"a":"ü 😀"}');
    assert.deepEqual(await client.readText('/Secure Box Vault.json'), { text: '{"a":"ü 😀"}', rev });
    assert.equal(await client.readText('/Other.json'), null);
    // Read again after a passing failure: one that never arrived, one lost, Dropbox's own trouble.
    const before = dropbox.calls.length;
    dropbox.next('files/download', 'unsent').next('files/download', { status: 503, body: 'upstream' });
    assert.equal((await client.readText('/Secure Box Vault.json')).rev, rev);
    assert.equal(dropbox.calls.length, before + 3);
    // Not after one that needs something done first.
    dropbox.next('files/download', { status: 409, error: { '.tag': 'path', path: { '.tag': 'restricted_content' } } });
    await assert.rejects(client.readText('/Secure Box Vault.json'), { code: 'harmful' });
    assert.equal(dropbox.calls.length, before + 4);
  });
});

test('parts of a file come back exactly, also from a Dropbox that sends all of it', async () => {
  await withDropbox(async (dropbox, client) => {
    const file = bytes(1000);
    dropbox.put('/Encrypted files/a', file);
    sameBytes(await (await client.readRange('/Encrypted files/a', 10, 99)).arrayBuffer(), file.slice(10, 100));
    sameBytes(await (await client.readRange('/Encrypted files/a', 990, 2000)).arrayBuffer(), file.slice(990));
    dropbox.next('files/download', { status: 200, bytes: file });
    sameBytes(await (await client.readRange('/Encrypted files/a', 10, 99)).arrayBuffer(), file.slice(10, 100));
    await assert.rejects(client.readRange('/Encrypted files/b', 0, 1), { code: 'not-found', status: 404 });
  });
});

test('the streaming worker’s addresses for a file work by themselves, whatever is in its name', async () => {
  await withDropbox(async (dropbox, client) => {
    const path = '/Encrypted files/Größe 100% “a&b” 😀';
    dropbox.put(path, 'streamed');
    const [named, plain] = client.streamSources(path);
    // The file named in a header: the same address for every file, so the browser asks about it once.
    const same = client.streamSources('/another')[0];
    assert.deepEqual([named.url, named.place, plain.place], [same.url, 'Dropbox', 'Dropbox']);
    const answers = await Promise.all([
      fetch(named.url, { method: 'POST', headers: { Authorization: `Bearer ${named.token}`, 'Dropbox-API-Arg': named.arg, Range: 'bytes=2-5' } }),
      fetch(plain.url, { headers: { Authorization: `Bearer ${plain.token}`, Range: 'bytes=2-5' } }),
    ]);
    for (const res of answers) assert.deepEqual([res.status, await res.text(), res.headers.get('Content-Range')], [206, 'ream', 'bytes 2-5/8']);
    assert.equal(await text((await client.readRange(path, 0, 7)).body), 'streamed');

    // A quicker one for a file read in jumps: no token, asked for once, and again when it's old.
    const link = await client.temporaryLink(path);
    assert.equal(link.token, undefined);
    assert.equal(await (await fetch(link.url, { headers: { Range: 'bytes=2-5' } })).text(), 'ream');
    assert.equal((await client.temporaryLink(path)).url, link.url);
    assert.equal(dropbox.routes('files/get_temporary_link').length, 1);
    client.links.get(path).until = Date.now() - 1;
    assert.notEqual((await client.temporaryLink(path)).url, link.url);
  });
  assert.equal(headerJson({ path: '/ü\u007f😀' }), '{"path":"/\\u00fc\\u007f\\ud83d\\ude00"}');
});

test('a folder is listed in full, page by page, and from the start again when Dropbox lost its place', async () => {
  await withDropbox(async (dropbox, client) => {
    assert.equal((await client.listFolder('/Encrypted files')).size, 0, 'no folder yet: no files');
    dropbox.pageSize = 2;
    for (const name of ['a', 'b', 'c', 'd', 'e']) dropbox.put(`/Encrypted files/${name}`, bytes(10));
    const all = new Map(['a', 'b', 'c', 'd', 'e'].map((name) => [name, 10]));
    assert.deepEqual(await client.listFolder('/Encrypted files'), all);
    assert.equal(dropbox.routes('files/list_folder').length, 2);
    assert.equal(dropbox.routes('files/list_folder/continue').length, 2);
    const reset = { status: 409, error: { '.tag': 'reset' } };
    dropbox.next('files/list_folder/continue', reset);
    assert.deepEqual(await client.listFolder('/Encrypted files'), all);
    dropbox.next('files/list_folder/continue', reset, 3);
    await assert.rejects(client.listFolder('/Encrypted files'), (err) => err.tags[0] === 'reset', 'not for ever');
  });
});

test('earlier versions: newest first, without the current one; all of them once the file is deleted', async () => {
  await withDropbox(async (dropbox, client) => {
    const revs = ['one', 'two', 'three'].map((v) => dropbox.put('/Secure Box Vault.json', v));
    const found = await client.versions('/Secure Box Vault.json');
    assert.deepEqual(found.map((v) => v.id), [revs[1], revs[0]]);
    assert.ok(found[0].at > found[1].at && found[1].at > 0);
    assert.equal(await client.readVersion(revs[0]), 'one');
    dropbox.delete('/Secure Box Vault.json');
    assert.deepEqual((await client.versions('/Secure Box Vault.json')).map((v) => v.id), [revs[2], revs[1], revs[0]]);
    assert.deepEqual(await client.versions('/Never there.json'), []);
  });
});

// ---------------------------------------------------------------------------
// Changing
// ---------------------------------------------------------------------------
test('a save goes over the version it was made from, and nothing else', async () => {
  await withDropbox(async (dropbox, client) => {
    const path = '/Secure Box Vault.json';
    const first = await client.writeText(path, 'one');
    assert.deepEqual(dropbox.calls.at(-1).arg, { path, mode: 'add', autorename: false, mute: true, strict_conflict: false });
    const second = await client.writeText(path, 'two', { over: first });
    assert.deepEqual(dropbox.calls.at(-1).arg, { path, mode: { '.tag': 'update', update: first }, autorename: false, mute: true, strict_conflict: true });
    assert.notEqual(second, first);

    // Another device saved meanwhile.
    dropbox.put(path, 'theirs');
    await assert.rejects(client.writeText(path, 'mine', { over: second }), { code: 'conflict' });
    assert.equal(dropbox.text(path), 'theirs');
    // As a new file: never over one that's there.
    await assert.rejects(client.writeText(path, 'mine'), { code: 'exists' });
    assert.equal(dropbox.text(path), 'theirs');
    // Over any version: the key ring.
    await client.writeText(path, 'mine', { over: 'any' });
    assert.equal(dropbox.text(path), 'mine');
    // Deleted meanwhile: never quietly made again.
    const { rev } = await client.readText(path);
    dropbox.delete(path);
    await assert.rejects(client.writeText(path, 'again', { over: rev }), { code: 'conflict' });
    assert.equal(dropbox.text(path), undefined);
  });
});

test('a lost answer: writing the same again changes nothing, but a save over one version isn’t repeated blindly', async () => {
  await withDropbox(async (dropbox, client) => {
    dropbox.next('files/upload', 'lost');
    const rev = await client.writeText('/Secure Box Key Ring.json', 'ring');
    assert.equal(dropbox.history.get('/secure box key ring.json').length, 1, 'written once');
    assert.equal(dropbox.files.get('/secure box key ring.json').rev, rev);

    const vault = await client.writeText('/Secure Box Vault.json', 'one');
    dropbox.next('files/upload', 'lost');
    const before = dropbox.calls.length;
    await assert.rejects(client.writeText('/Secure Box Vault.json', 'two', { over: vault }), { code: 'network' });
    assert.equal(dropbox.calls.length, before + 1, 'whoever saves the vault checks what’s there first');
  });
});

test('changes to one Dropbox go one after another; one that crosses another device’s is made again', async () => {
  await withDropbox(async (dropbox, client) => {
    dropbox.takes = 200;
    dropbox.put('/Encrypted files/old', 'x');
    await Promise.all([
      client.writeText('/a.json', 'a'),
      client.writeText('/b.json', 'b'),
      client.remove('/Encrypted files/old'),
      client.removeMany(['/Encrypted files/none']),
      client.writeText('/c.json', 'c', { over: 'any' }),
    ]);
    assert.equal(dropbox.crossed, 0);
    assert.deepEqual(dropbox.paths(), ['/a.json', '/b.json', '/c.json']);

    // Another device's change is under way.
    const busy = { status: 429, error: { reason: { '.tag': 'too_many_write_operations' } }, retryAfter: 0 };
    dropbox.next('files/upload', busy, 2);
    const { rev } = await client.readText('/a.json');
    await client.writeText('/a.json', 'a2', { over: rev });
    assert.equal(dropbox.text('/a.json'), 'a2');
    // One that fails doesn't hold up the ones after it.
    const results = await Promise.allSettled([client.writeText('/a.json', 'a3', { over: rev }), client.writeText('/d.json', 'd')]);
    assert.deepEqual(results.map((r) => r.status), ['rejected', 'fulfilled']);
  });
});

// ---------------------------------------------------------------------------
// Uploading
// ---------------------------------------------------------------------------
/** Sends `file` to `path` as the piece writer does. */
async function upload(client, path, file, options = {}) {
  const send = client.startUpload({ path, ...options });
  let id = null;
  for (let at = 0; at < file.length || at === 0; at += send.pieceSize) id = await send(file.subarray(at, at + send.pieceSize), at, file.length);
  return id;
}

test('a file goes up in pieces, and shows in Dropbox only once it’s all there', async () => {
  await withDropbox(async (dropbox, client) => {
    const file = bytes(2 * DROPBOX_PIECE + 100);
    const send = client.startUpload({ path: '/Encrypted files/big' });
    assert.equal(send.pieceSize, DROPBOX_PIECE);
    assert.equal(await send(file.subarray(0, DROPBOX_PIECE), 0, file.length), null);
    assert.equal(await send(file.subarray(DROPBOX_PIECE, 2 * DROPBOX_PIECE), DROPBOX_PIECE, file.length), null);
    assert.deepEqual(dropbox.paths(), []);
    assert.equal(await send(file.subarray(2 * DROPBOX_PIECE), 2 * DROPBOX_PIECE, file.length), '/Encrypted files/big');
    sameBytes(dropbox.files.get('/encrypted files/big').bytes, file);
    assert.deepEqual(
      dropbox.calls.map((c) => [c.route, c.size, c.arg.close ?? '']),
      [
        ['files/upload_session/start', DROPBOX_PIECE, false],
        ['files/upload_session/append_v2', DROPBOX_PIECE, false],
        ['files/upload_session/append_v2', 100, true],
        ['files/upload_session/finish_batch_v2', 0, ''],
      ],
    );
    assert.deepEqual(dropbox.calls.at(-1).arg.entries[0].commit, { path: '/Encrypted files/big', mode: 'add', autorename: false, mute: true });
    // A small one: sent whole, then put in its place.
    dropbox.calls.length = 0;
    await upload(client, '/Encrypted files/small', bytes(10));
    assert.deepEqual(dropbox.calls.map((c) => c.arg.close ?? c.arg.entries.length), [true, 1]);
  });
});

test('a piece lost on the way is sent again; one whose answer was lost isn’t', async () => {
  await withDropbox(async (dropbox, client) => {
    const file = bytes(3 * DROPBOX_PIECE);
    const sizes = () => dropbox.routes('files/upload_session/append_v2').map((c) => [c.arg.cursor.offset / DROPBOX_PIECE, c.size / DROPBOX_PIECE]);
    // Never arrived: the same piece again.
    dropbox.next('files/upload_session/append_v2', 'unsent');
    await upload(client, '/a', file);
    assert.deepEqual(sizes(), [[1, 1], [1, 1], [2, 1]]);
    sameBytes(dropbox.files.get('/a').bytes, file);

    // Arrived, but no answer: Dropbox says where it is, and that piece isn't sent a third time.
    dropbox.calls.length = 0;
    dropbox.next('files/upload_session/append_v2', 'lost');
    await upload(client, '/b', file);
    assert.deepEqual(sizes(), [[1, 1], [1, 1], [2, 1]]);
    sameBytes(dropbox.files.get('/b').bytes, file);

    // The first piece, and the last one.
    for (const [path, route, wrong] of [['/c', 'files/upload_session/start', 'lost'], ['/d', 'files/upload_session/start', 'unsent']]) {
      dropbox.next(route, wrong);
      await upload(client, path, file);
      sameBytes(dropbox.files.get(path).bytes, file);
    }
    dropbox.calls.length = 0;
    const send = client.startUpload({ path: '/e' });
    await send(file.subarray(0, DROPBOX_PIECE), 0, 2 * DROPBOX_PIECE);
    dropbox.next('files/upload_session/append_v2', 'lost');
    assert.equal(await send(file.subarray(DROPBOX_PIECE, 2 * DROPBOX_PIECE), DROPBOX_PIECE, 2 * DROPBOX_PIECE), '/e');
    sameBytes(dropbox.files.get('/e').bytes, file.subarray(0, 2 * DROPBOX_PIECE));

    // Dropbox got part of a piece: only the rest of it goes again.
    dropbox.calls.length = 0;
    const half = client.startUpload({ path: '/f' });
    await half(file.subarray(0, DROPBOX_PIECE), 0, file.length);
    const [session] = [...dropbox.sessions.values()].slice(-1);
    session.pieces.push(file.slice(DROPBOX_PIECE, DROPBOX_PIECE + 1000));
    session.size += 1000;
    await half(file.subarray(DROPBOX_PIECE, 2 * DROPBOX_PIECE), DROPBOX_PIECE, file.length);
    await half(file.subarray(2 * DROPBOX_PIECE), 2 * DROPBOX_PIECE, file.length);
    assert.deepEqual(dropbox.routes('files/upload_session/append_v2').map((c) => c.size), [DROPBOX_PIECE, DROPBOX_PIECE - 1000, DROPBOX_PIECE]);
    sameBytes(dropbox.files.get('/f').bytes, file);
  });
});

test('an upload Dropbox no longer knows says so, so the file starts over', async () => {
  await withDropbox(async (dropbox, client) => {
    const file = bytes(2 * DROPBOX_PIECE);
    const send = client.startUpload({ path: '/a' });
    await send(file.subarray(0, DROPBOX_PIECE), 0, file.length);
    dropbox.sessions.clear();
    await assert.rejects(send(file.subarray(DROPBOX_PIECE), DROPBOX_PIECE, file.length), { code: 'session-gone', message: 'Dropbox lost part of the upload. Try uploading the file again.' });
    // The same when it's only noticed as the file is put in its place.
    dropbox.next('files/upload_session/finish_batch_v2', () => {
      dropbox.sessions.clear();
      return { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entries: [{ '.tag': 'failure', failure: { '.tag': 'lookup_failed', lookup_failed: { '.tag': 'not_found' } } }] }) };
    });
    await assert.rejects(upload(client, '/b', bytes(10)), { code: 'session-gone' });
    assert.deepEqual(dropbox.paths(), []);
  });
});

test('an upload says when all of it is sent, before it’s in its place: the next can go meanwhile', async () => {
  await withDropbox(async (dropbox, client) => {
    const file = bytes(DROPBOX_PIECE + 10);
    const told = [];
    const onSent = () => told.push(dropbox.paths().length);
    const send = client.startUpload({ path: '/a', onSent });
    await send(file.subarray(0, DROPBOX_PIECE), 0, file.length);
    assert.deepEqual(told, [], 'not while a piece is still to come');
    await send(file.subarray(DROPBOX_PIECE), DROPBOX_PIECE, file.length);
    assert.deepEqual(told, [0]);
    assert.deepEqual(dropbox.paths(), ['/a']);
    // One that can't be sent never says so.
    dropbox.next('files/upload_session/start', { status: 409, error: { '.tag': 'other' } });
    await assert.rejects(upload(client, '/b', bytes(10), { onSent }));
    assert.deepEqual(told, [0]);
  });
});

test('uploads that finish together are put in their places together, and one failing leaves the others be', async () => {
  await withDropbox(async (dropbox, client) => {
    dropbox.takes = 300;
    const names = ['a', 'b', 'c', 'd', 'e'];
    await Promise.all(names.map((name) => upload(client, `/${name}`, bytes(50, name.charCodeAt(0)))));
    assert.deepEqual(dropbox.paths(), names.map((n) => `/${n}`));
    const finishes = dropbox.routes('files/upload_session/finish_batch_v2').map((c) => c.arg.entries.length);
    assert.equal(finishes.reduce((n, k) => n + k), 5);
    assert.ok(finishes.length <= 2, `${finishes.length} requests`);
    assert.equal(dropbox.crossed, 0);

    // One of them can't be: a full Dropbox, say. The others are there, and it says why.
    dropbox.others = dropbox.allocated - dropbox.used() - 100;
    const results = await Promise.allSettled([upload(client, '/f', bytes(60)), upload(client, '/g', bytes(1000)), upload(client, '/h', bytes(40))]);
    assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
    assert.equal(results[1].reason.code, 'quota');
    assert.equal(results[1].reason.message, 'Your Dropbox is full. Free up space, then try again.');
  });
});

test('putting an upload in its place: again when Dropbox is busy, and never twice after a lost answer', async () => {
  await withDropbox(async (dropbox, client) => {
    const busy = { '.tag': 'failure', failure: { '.tag': 'too_many_write_operations' } };
    dropbox.next('files/upload_session/finish_batch_v2', { status: 503, body: 'busy' }).next('files/upload_session/finish_batch_v2', { body: { entries: [busy] } });
    await upload(client, '/a', bytes(10));
    assert.equal(dropbox.routes('files/upload_session/finish_batch_v2').length, 3);
    // Dropbox did it, and only its answer was lost: the file is there, and that's that.
    dropbox.next('files/upload_session/finish_batch_v2', 'lost');
    await upload(client, '/b', bytes(10));
    assert.equal(dropbox.history.get('/b').length, 1);
    assert.deepEqual(dropbox.paths(), ['/a', '/b']);
    // No answer for a whole minute, after all of the upload was sent: asked once more.
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      dropbox.next('files/upload_session/finish_batch_v2', () => {
        mock.timers.tick(61_000);
        throw new TypeError('Failed to fetch');
      });
      await upload(client, '/slow', bytes(10));
      assert.equal(dropbox.history.get('/slow').length, 1);
    } finally {
      mock.timers.reset();
    }
    // One that won't pass isn't tried again.
    const before = dropbox.routes('files/upload_session/finish_batch_v2').length;
    dropbox.next('files/upload_session/finish_batch_v2', { status: 401, error: { '.tag': 'expired_access_token' } });
    await assert.rejects(upload(client, '/c', bytes(10)), { code: 'expired' });
    assert.equal(dropbox.routes('files/upload_session/finish_batch_v2').length, before + 1);
  });
});

test('a sign-in that runs out during an upload: it waits for Reconnect, then goes on where it was', async () => {
  await withDropbox(async (dropbox, client, session) => {
    const file = bytes(2 * DROPBOX_PIECE);
    const told = [];
    const onWait = (waits) => {
      told.push(waits);
      if (waits === 'signin') {
        dropbox.tokens.set('fresh', 'dbid:AAAyou');
        setTimeout(() => (session.token = 'fresh'), 1000);
      }
    };
    const send = client.startUpload({ path: '/a', onWait });
    await send(file.subarray(0, DROPBOX_PIECE), 0, file.length);
    dropbox.tokens.delete('token');
    assert.equal(await send(file.subarray(DROPBOX_PIECE), DROPBOX_PIECE, file.length), '/a');
    assert.deepEqual(told, ['signin', false]);
    sameBytes(dropbox.files.get('/a').bytes, file);

    // The same at the very end, as it's put in its place.
    told.length = 0;
    session.token = 'token';
    dropbox.tokens.set('token', 'dbid:AAAyou').delete('fresh');
    dropbox.next('files/upload_session/finish_batch_v2', { status: 401, error: { '.tag': 'expired_access_token' } });
    await upload(client, '/b', bytes(10), { onWait });
    assert.deepEqual(told, ['signin', false]);

    // Nobody to tell, or a copy of a vault being moved, whose dialog asks: it fails instead of waiting.
    dropbox.tokens.clear();
    told.length = 0;
    await assert.rejects(upload(client, '/c', bytes(10)), { code: 'expired' });
    await assert.rejects(upload(client, '/c', bytes(10), { onWait, keep: true }), { code: 'expired' });
    await assert.rejects(client.startUpload({ path: '/d', size: 10, onWait, keep: true })(bytes(10), 0, 10), { code: 'expired' });
    assert.deepEqual(told, []);
  });
});

test('a connection that drops during an upload: it waits for it, then goes on where Dropbox got to', async () => {
  const had = globalThis.window;
  globalThis.window = new EventTarget();
  try {
    await withDropbox(async (dropbox, client) => {
      const told = [];
      const onWait = (waits) => {
        told.push(waits);
        if (!waits) return;
        setTimeout(() => {
          setOnline(true);
          globalThis.window.dispatchEvent(new Event('online'));
        }, 1000);
      };
      dropbox.next('files/upload_session/start', () => {
        setOnline(false);
        throw new TypeError('Failed to fetch');
      });
      await upload(client, '/a', bytes(10), { onWait });
      dropbox.next('files/upload_session/finish_batch_v2', () => {
        setOnline(false);
        throw new TypeError('Failed to fetch');
      });
      await upload(client, '/b', bytes(10), { onWait });
      assert.deepEqual(told, [true, false, true, false]);
      assert.deepEqual(dropbox.paths(), ['/a', '/b']);
    });
  } finally {
    globalThis.window = had;
    forgetOnline();
  }
});

test('a stopped upload leaves nothing behind, however late it’s stopped', async () => {
  await withDropbox(async (dropbox, client) => {
    // While a piece is on its way.
    const early = new AbortController();
    const send = client.startUpload({ path: '/a', signal: early.signal });
    await send(bytes(DROPBOX_PIECE), 0, 2 * DROPBOX_PIECE);
    early.abort();
    await assert.rejects(send(bytes(DROPBOX_PIECE), DROPBOX_PIECE, 2 * DROPBOX_PIECE), { name: 'AbortError' });

    // Waiting for its turn to be put in its place: it's taken off the list.
    dropbox.takes = 300;
    const waiting = new AbortController();
    const other = client.writeText('/other.json', 'x');
    const late = upload(client, '/b', bytes(10), { signal: waiting.signal });
    late.catch(() => {});
    while (!client.sent.length) await new Promise((resolve) => setImmediate(resolve));
    waiting.abort();
    await assert.rejects(late, { name: 'AbortError' });
    await other;
    assert.equal(client.sent.length, 0);

    // On its way there already: it goes again.
    const last = new AbortController();
    dropbox.takes = 1000;
    const there = upload(client, '/c', bytes(10), { signal: last.signal });
    there.catch(() => {});
    while (!dropbox.changing) await new Promise((resolve) => setImmediate(resolve));
    last.abort();
    await assert.rejects(there, { name: 'AbortError' });
    await client.turn(() => {});
    assert.deepEqual(dropbox.paths(), ['/other.json']);
  });
});

// Small files go many to a request.
const small = (client, path, file, options = {}) => client.startUpload({ path, size: file.length, coming: () => true, ...options })(file, 0, file.length);
const sentTogether = (dropbox) => dropbox.routes('files/upload_session/append_batch').map((c) => c.arg.entries.length);

test('small files go together: one request with all their bytes, one that puts them in their places', async () => {
  await withDropbox(async (dropbox, client) => {
    const files = Array.from({ length: 12 }, (_, i) => bytes(1000 + i, i));
    let told = 0;
    const done = files.map((file, i) => small(client, `/Encrypted files/${i}`, file, { onSent: () => told++ }));
    assert.equal(told, 12, 'the next file can come at once, to go with them');
    assert.deepEqual(await Promise.all(done), files.map((_, i) => `/Encrypted files/${i}`));
    files.forEach((file, i) => sameBytes(dropbox.files.get(`/encrypted files/${i}`).bytes, file));
    assert.deepEqual(dropbox.calls.map((c) => c.route), ['files/upload_session/start_batch', 'files/upload_session/append_batch', 'files/upload_session/finish_batch_v2']);
    assert.deepEqual(sentTogether(dropbox), [12]);
    assert.deepEqual([client.small.length, client.groups], [0, 0]);

    // One on its own goes straight to its place.
    dropbox.calls.length = 0;
    assert.equal(await small(client, '/one', bytes(500)), '/one');
    assert.deepEqual(dropbox.calls.map((c) => c.route), ['files/upload']);
    assert.deepEqual(dropbox.calls[0].arg, { path: '/one', mode: 'add', autorename: false, mute: true });
    // Not when other changes (saving the vault, say) would wait long for it.
    dropbox.calls.length = 0;
    client.pace = 0.1;
    assert.equal(await small(client, '/slow', bytes(500)), '/slow');
    assert.deepEqual(dropbox.calls.map((c) => c.route), ['files/upload_session/start', 'files/upload_session/finish_batch_v2']);
  });
});

test('small files: nothing is waited for once no more are coming', async () => {
  await withDropbox(async (dropbox, client) => {
    let left = 5; // files the queue still has to send, as files.js counts them
    const coming = () => left > 0;
    const done = Array.from({ length: 5 }, (_, i) => {
      assert.equal(client.groups, 0, 'the others are waited for');
      return small(client, `/${i}`, bytes(100, i), { coming, onSent: () => left-- });
    });
    assert.equal(client.groups, 1, 'they go with the last one, without a timer');
    await Promise.all(done);
    assert.deepEqual(sentTogether(dropbox), [5]);
    // One on its own (a text edited here, say): at once too.
    const one = small(client, '/one', bytes(100), { coming: undefined });
    assert.equal(client.groups, 1);
    await one;
  });
});

test('small files: at most fifty to a request, and no more taken in than the next one carries', async () => {
  await withDropbox(async (dropbox, client) => {
    const told = [];
    const done = Array.from({ length: 220 }, (_, i) => small(client, `/${i}`, bytes(10, i), { onSent: () => told.push(i) }));
    // Three requests under way, the next one full: the ones after it wait to be asked for.
    assert.equal(told.length, 200);
    assert.equal(client.groups, 3);
    await Promise.all(done);
    assert.equal(told.length, 220);
    assert.deepEqual(sentTogether(dropbox), [50, 50, 50, 50, 20]);
    assert.equal(dropbox.paths().length, 220);
    assert.equal(dropbox.crossed, 0);
    // And at most 16 MB.
    dropbox.calls.length = 0;
    await Promise.all(Array.from({ length: 6 }, (_, i) => small(client, `/big ${i}`, bytes(4 * MB, i))));
    assert.deepEqual(sentTogether(dropbox), [4, 2]);
  });
});

test('small files sent together: ones whose answer was lost, or that got lost, or that Dropbox was too busy for', async () => {
  await withDropbox(async (dropbox, client) => {
    const send = (names, size = 100) => Promise.allSettled([...names].map((name) => small(client, `/${name}`, bytes(size, name.charCodeAt(0)))));
    const how = (results) => results.map((r) => r.reason?.code || r.value).join(' ');
    // They arrived, but no answer came: they're not sent a third time, nor put there twice.
    dropbox.next('files/upload_session/append_batch', 'lost');
    assert.equal(how(await send('abc')), '/a /b /c');
    assert.deepEqual(sentTogether(dropbox), [3, 3]);
    assert.equal(dropbox.history.get('/a').length, 1);
    // They never arrived.
    dropbox.next('files/upload_session/append_batch', 'unsent').next('files/upload_session/start_batch', { status: 503, body: 'busy' });
    assert.equal(how(await send('def')), '/d /e /f');
    // One Dropbox was too busy for goes again, alone; one it lost starts over (files.js); the rest are there.
    dropbox.calls.length = 0;
    dropbox.next('files/upload_session/append_batch', { body: { entries: [{ '.tag': 'failure', failure: { '.tag': 'too_many_requests' } }, { '.tag': 'failure', failure: { '.tag': 'not_found' } }] } });
    assert.equal(how(await send('gh')), '/g session-gone');
    assert.deepEqual(sentTogether(dropbox), [2, 1]);
    // An answer that says nothing about them.
    dropbox.next('files/upload_session/append_batch', { body: {} });
    assert.equal(how(await send('ij')), 'drive drive');
    // One on its own, its answer lost: the same file is the same file.
    dropbox.next('files/upload', 'lost');
    assert.equal(how(await send('k')), '/k');
    assert.equal(dropbox.history.get('/k').length, 1);
    // Full: only the ones that don't fit fail.
    dropbox.others = dropbox.allocated - dropbox.used() - 250;
    assert.equal(how(await send('lmn')), '/l /m quota');
    for (const name of 'abcdefgklm') sameBytes(dropbox.files.get(`/${name}`).bytes, bytes(100, name.charCodeAt(0)));
  });
});

test('small files sent together: a sign-in that runs out, and a stopped one, change nothing for the others', async () => {
  await withDropbox(async (dropbox, client, session) => {
    const told = { a: [], b: [] };
    const again = () => {
      dropbox.tokens.set('fresh', 'dbid:AAAyou');
      setTimeout(() => (session.token = 'fresh'), 1000);
    };
    const waits = (name) => (what) => {
      told[name].push(what);
      if (name === 'b' && what) again();
    };
    dropbox.tokens.clear();
    await Promise.all(['a', 'b'].map((name) => small(client, `/${name}`, bytes(10), { onWait: waits(name) })));
    assert.deepEqual(told, { a: ['signin', false], b: ['signin', false] });
    assert.deepEqual(dropbox.paths(), ['/a', '/b']);
    // Nobody to tell: they fail instead.
    session.token = 'gone';
    assert.deepEqual((await Promise.allSettled([small(client, '/c', bytes(10)), small(client, '/d', bytes(10))])).map((r) => r.reason?.code), ['expired', 'expired']);
    session.token = 'fresh';

    // Stopped before they go, while they're sent, and while they're put in their places.
    for (const [when, route] of [['before', ''], ['sending', 'files/upload_session/append_batch'], ['placing', 'files/upload_session/finish_batch_v2'], ['alone', 'files/upload']]) {
      dropbox.calls.length = 0;
      const stop = new AbortController();
      const stopping = small(client, `/${when} stopped`, bytes(10), { signal: stop.signal });
      const others = when === 'alone' ? [] : [1, 2].map((n) => small(client, `/${when} ${n}`, bytes(10)));
      dropbox.takes = 1000;
      while (route && !dropbox.routes(route).length) await new Promise((resolve) => setImmediate(resolve));
      stop.abort();
      await assert.rejects(stopping, { name: 'AbortError' });
      await Promise.all(others);
      dropbox.takes = 0;
      await client.turn(() => {});
      await client.turn(() => {});
      assert.deepEqual(dropbox.paths().filter((p) => p.startsWith(`/${when}`)), others.map((_, i) => `/${when} ${i + 1}`), when);
    }
    // All of them stopped: nothing goes at all.
    dropbox.calls.length = 0;
    const all = new AbortController();
    const none = Promise.allSettled([1, 2].map((n) => small(client, `/none ${n}`, bytes(10), { signal: all.signal })));
    all.abort();
    assert.deepEqual((await none).map((r) => r.reason?.name), ['AbortError', 'AbortError']);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(dropbox.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Deleting
// ---------------------------------------------------------------------------
test('deleting: a file, a folder with all in it, and what’s gone already counts', async () => {
  await withDropbox(async (dropbox, client) => {
    for (const name of ['a', 'b', 'c']) dropbox.put(`/Encrypted files/${name}`, 'x');
    await client.remove('/Encrypted files/a');
    await client.remove('/Encrypted files/a');
    assert.deepEqual(dropbox.paths(), ['/Encrypted files/b', '/Encrypted files/c']);
    await client.removeFolder('/Encrypted files');
    await client.removeFolder('/Encrypted files');
    assert.deepEqual(dropbox.paths(), []);
    // More files than Dropbox deletes in one go: the files first, then the folder.
    for (const name of ['a', 'b', 'c']) dropbox.put(`/Encrypted files/${name}`, 'x');
    dropbox.next('files/delete_v2', { status: 409, error: { '.tag': 'too_many_files' } });
    await client.removeFolder('/Encrypted files');
    assert.deepEqual(dropbox.paths(), []);
    assert.equal(dropbox.folders.size, 0);
    // One that can't be deleted says why.
    dropbox.put('/a', 'x');
    dropbox.next('files/delete_v2', { status: 409, error: { '.tag': 'path_write', path_write: { '.tag': 'no_write_permission' } } });
    await assert.rejects(client.remove('/a'), { code: 'refused' });
  });
});

test('deleting one file takes one request, also one that’s gone already', async () => {
  await withDropbox(async (dropbox, client) => {
    dropbox.put('/a', 'x');
    const gone = [];
    assert.deepEqual(await client.removeMany(['/a'], (path) => gone.push(path)), []);
    assert.deepEqual(await client.removeMany(['/a'], (path) => gone.push(path)), []);
    assert.deepEqual([gone, dropbox.calls.length, dropbox.routes('files/delete_v2').length], [['/a', '/a'], 2, 2]);
    dropbox.put('/a', 'x');
    dropbox.next('files/delete_v2', { status: 409, error: { '.tag': 'path_write', path_write: { '.tag': 'no_write_permission' } } });
    const stayed = await client.removeMany(['/a'], () => assert.fail('it stayed'));
    assert.deepEqual(stayed.map((s) => [s.path, s.err.code]), [['/a', 'refused']]);
  });
});

test('deleting many: some at a time, asked about until it’s done, and only what really stayed is told', async () => {
  await withDropbox(async (dropbox, client) => {
    const paths = Array.from({ length: 60 }, (_, i) => `/Encrypted files/${i}`);
    for (const path of paths.slice(0, 50)) dropbox.put(path, 'x'); // ten are gone already
    dropbox.polls = 2;
    const gone = [];
    const all = client.removeMany(paths, (path) => gone.push(path));
    // What's saved meanwhile isn't refused: it goes in between, not after all of them. That's so too
    // for what waits until the changes before it are made (see changesMade).
    await new Promise((resolve) => setTimeout(resolve, 100));
    await client.changesMade();
    await client.writeText('/Vault.json', 'saved');
    assert.equal(gone.length, 10, 'the rest goes afterwards');
    assert.deepEqual(await all, []);
    assert.equal(gone.length, 60);
    assert.deepEqual(dropbox.routes('files/delete_batch').map((c) => c.arg.entries.length), [10, 10, 10, 10, 10, 10]);
    assert.equal(dropbox.routes('files/delete_batch/check').length, 12);
    assert.equal(dropbox.crossed, 0);
    assert.deepEqual(dropbox.paths(), ['/Vault.json']);
    dropbox.delete('/Vault.json');

    // Several folders deleted one after another: a save still waits for one request at most.
    dropbox.calls.length = 0;
    for (const path of paths) dropbox.put(path, 'x');
    const folders = [0, 1, 2].map((n) => client.removeMany(paths.slice(n * 20, n * 20 + 20)));
    while (!dropbox.routes('files/delete_batch').length) await new Promise((resolve) => setTimeout(resolve, 5));
    await client.writeText('/Vault.json', 'saved');
    assert.equal(dropbox.routes('files/delete_batch').length, 1, 'the other folders wait');
    assert.deepEqual(await Promise.all(folders), [[], [], []]);
    assert.deepEqual([dropbox.paths(), dropbox.crossed], [['/Vault.json'], 0]);
    dropbox.delete('/Vault.json');
    dropbox.calls.length = 0;

    // Dropbox was too busy for some of them: those again, on their own.
    dropbox.polls = 0;
    for (const name of ['a', 'b', 'c']) dropbox.put(`/${name}`, 'x');
    dropbox.calls.length = 0;
    let busy = true;
    dropbox.busyWith = (path) => path === '/b' && busy && !(busy = false);
    gone.length = 0;
    assert.deepEqual(await client.removeMany(['/a', '/b', '/c'], (path) => gone.push(path)), []);
    assert.deepEqual(gone, ['/a', '/c', '/b']);
    assert.deepEqual(dropbox.routes('files/delete_batch').map((c) => c.arg.entries.map((e) => e.path)), [['/a', '/b', '/c'], ['/b']]);

    // One it won't delete stays, with the reason; the rest went.
    for (const name of ['a', 'b']) dropbox.put(`/${name}`, 'x');
    dropbox.next('files/delete_batch', {
      body: { '.tag': 'complete', entries: [{ '.tag': 'success', metadata: {} }, { '.tag': 'failure', failure: { '.tag': 'path_write', path_write: { '.tag': 'no_write_permission' } } }] },
    });
    const stayed = await client.removeMany(['/a', '/b']);
    assert.deepEqual(stayed.map((s) => [s.path, s.err.code]), [['/b', 'refused']]);

    // Nothing gets through: all of them stayed, for that reason, and Dropbox isn't asked again for each.
    dropbox.calls.length = 0;
    dropbox.tokens.clear();
    const none = await client.removeMany(paths);
    assert.equal(none.length, 60);
    assert.ok(none.every((s) => s.err.code === 'expired'));
    assert.equal(dropbox.calls.length, 1);
  });
});

// ---------------------------------------------------------------------------
// The storage
// ---------------------------------------------------------------------------
test('how much is left: the account’s, the team’s, or the member’s own limit, whichever is less', async () => {
  await withDropbox(async (dropbox, client) => {
    dropbox.others = 1.5 * GB;
    assert.deepEqual(await client.storage(), { free: 0.5 * GB, total: 2 * GB, over: 0, bin: 0 });
    dropbox.others = 2.25 * GB;
    assert.deepEqual(await client.storage(), { free: 0, total: 2 * GB, over: 0.25 * GB, bin: 0 });
    const answers = async (body) => {
      dropbox.next('users/get_space_usage', { body });
      const { free, total, over } = await client.storage();
      return [free, total, over].map((n) => n && n / GB);
    };
    const team = (more) => ({ used: 3 * GB, allocation: { '.tag': 'team', used: 80 * GB, allocated: 100 * GB, user_within_team_space_allocated: 0, user_within_team_space_limit_type: { '.tag': 'off' }, user_within_team_space_used_cached: 3 * GB, ...more } });
    assert.deepEqual(await answers(team()), [20, 100, 0]);
    // The member's own limit counts only where going over it stops uploads.
    const own = { user_within_team_space_allocated: 4 * GB };
    assert.deepEqual(await answers(team({ ...own, user_within_team_space_limit_type: { '.tag': 'alert_only' } })), [20, 100, 0]);
    assert.deepEqual(await answers(team({ ...own, user_within_team_space_limit_type: { '.tag': 'stop_sync' } })), [1, 4, 0]);
    assert.deepEqual(await answers(team({ ...own, used: 99.5 * GB, user_within_team_space_limit_type: { '.tag': 'stop_sync' } })), [0.5, 100, 0]);
    // Something Dropbox may add one day: unknown, not nothing.
    assert.deepEqual(await answers({ used: 1, allocation: { '.tag': 'other' } }), [null, null, 0]);
  });
});

test('room: each upload is counted while it’s under way, and one that doesn’t fit is told before it’s sent', async () => {
  const storage = { free: 100 * MB };
  let asked = 0;
  const room = createRoom(async () => {
    asked++;
    return { free: storage.free };
  });
  mock.timers.enable({ apis: ['Date'], now: 1e12 });
  try {
    const first = await room.take(60 * MB);
    const second = await room.take(30 * MB);
    assert.equal(asked, 1, 'remembered for a minute');
    // 10 MB left: asked again before saying so.
    await assert.rejects(room.take(20 * MB), { code: 'quota', message: 'There isn’t enough space left in your Dropbox (10 MB free). Free up space, then try again.' });
    assert.equal(asked, 2);
    // One that's stored takes its room for good, however often it's said to be over.
    first(true);
    first(true);
    storage.free = 40 * MB;
    await assert.rejects(room.take(50 * MB), { code: 'quota' });
    assert.equal(asked, 3);
    await assert.rejects(room.take(11 * MB), { code: 'quota' }, 'the second is still under way');
    second(false);
    const third = await room.take(5 * MB);
    assert.equal(asked, 5, 'after one that failed, how much is left is asked anew');
    third(true);
    // Someone made room meanwhile.
    storage.free = 500 * MB;
    await room.take(400 * MB);
    assert.equal(asked, 6);
    // A minute gone by: asked again.
    mock.timers.tick(61_000);
    await room.take(1);
    assert.equal(asked, 7);
    // With plenty of room, it's asked again only after ten.
    storage.free = 5 * GB;
    mock.timers.tick(61_000);
    await room.take(1);
    mock.timers.tick(9 * 60_000);
    await room.take(2 * GB);
    assert.equal(asked, 8);
    mock.timers.tick(61_000);
    await room.take(1);
    assert.equal(asked, 9);
    // What's asked for the notes about the storage counts too.
    storage.free = 10 * MB;
    assert.deepEqual(await room.look(), { free: 10 * MB });
    await assert.rejects(room.take(11 * MB), { code: 'quota' });
    await assert.rejects(createRoom(async () => ({ free: 0 })).take(1), { message: `${DROPBOX_FULL}. Free up space, then try again.` });
  } finally {
    mock.timers.reset();
  }
  // It can't be told: the upload goes ahead, and Dropbox has the last word.
  const warn = console.warn;
  console.warn = () => {};
  try {
    const blind = createRoom(async () => {
      throw dropboxFailure('busy', 503);
    });
    assert.equal(typeof (await blind.take(GB)), 'function');
    assert.equal(typeof (await createRoom(async () => ({ free: null })).take(GB)), 'function');
  } finally {
    console.warn = warn;
  }
});

// ---------------------------------------------------------------------------
// What Dropbox's answers mean
// ---------------------------------------------------------------------------
test('Dropbox’s answers become words: what happened, whose side it’s on, and what to do', async () => {
  const path = (tag, more) => ({ '.tag': 'path', path: { '.tag': tag, ...more } });
  const failed = (tag, more) => ({ '.tag': 'path', reason: { '.tag': tag, ...more }, upload_session_id: 'S' });
  const cases = [
    [{ status: 401, error: { '.tag': 'expired_access_token' } }, 'expired', 'Your Dropbox access has ended. Reconnect to continue.'],
    [{ status: 401, error: { '.tag': 'invalid_access_token' } }, 'expired', 'Your Dropbox access has ended. Reconnect to continue.'],
    [{ status: 401, error: { '.tag': 'missing_scope', required_scope: 'files.content.write' } }, 'drive-scope', 'Secure Box needs permission to use its folder in your Dropbox.'],
    [{ status: 401, error: { '.tag': 'user_suspended' } }, 'refused', 'Dropbox has suspended this account. Sign in at dropbox.com to see why.'],
    [{ error: failed('insufficient_space') }, 'quota', 'Your Dropbox is full. Free up space, then try again.'],
    [{ error: failed('team_folder', { team_folder: { '.tag': 'team_folder_insufficient_space' } }) }, 'quota', 'Your Dropbox has reached the storage limit your team set. Free up space, then try again.'],
    [{ error: { '.tag': 'path', path: { '.tag': 'upload_traffic_limit_reached' } } }, 'upload-limit', 'Your Dropbox account has reached its upload limit for this month.'],
    [{ status: 429, error: { reason: { '.tag': 'too_many_requests' } }, retryAfter: 7 }, 'throttled', 'Dropbox is limiting how often Secure Box can use it right now. Try again in a minute.', { retryAfter: 7 }],
    [{ error: failed('too_many_write_operations') }, 'throttled', 'Dropbox is limiting how often Secure Box can use it right now. Try again in a minute.'],
    [{ error: path('not_found') }, 'not-found', 'Dropbox couldn’t find a file Secure Box needs. It may have been deleted a moment ago. Try again.'],
    [{ error: failed('conflict', { conflict: { '.tag': 'file' } }) }, 'exists', 'A file with that name already exists in Dropbox.'],
    [{ error: path('restricted_content') }, 'harmful', 'Dropbox won’t hand over this file: it restricted it.'],
    [{ error: path('locked') }, 'busy', 'Dropbox is keeping this file locked for now. Try again in a few minutes.'],
    [{ status: 500, body: 'oops' }, 'busy', 'Dropbox is having problems on its side. Try again in a few minutes.'],
    [{ status: 403, error: { '.tag': 'other' }, body: { user_message: { text: 'Your admin turned this off.' } } }, 'refused', 'Dropbox refused Secure Box access: “Your admin turned this off”.'],
    [{ status: 403, body: '' }, 'refused', 'Dropbox refused Secure Box access to its folder. If this is a team account, its admin may not allow it.'],
    [{ error: failed('no_write_permission') }, 'refused', 'Dropbox refused Secure Box access to its folder. If this is a team account, its admin may not allow it.'],
    [{ status: 400, body: 'Error in call to API function "files/upload": bad.' }, 'drive', 'Dropbox answered with an error: “Error in call to API function "files/upload": bad”. Try again.'],
    [{ error: { '.tag': 'something_new' } }, 'drive', 'Dropbox answered with an error: “something_new”. Try again.'],
  ];
  await withDropbox(async (dropbox, client) => {
    for (const [answer, code, message, more = {}] of cases) {
      dropbox.next('files/upload', answer);
      await assert.rejects(client.send('files/upload', { path: '/a' }, { content: true, body: 'x' }), { name: 'DropboxError', code, message, ...more }, `${code}: ${JSON.stringify(answer)}`);
    }
  });
  assert.deepEqual(tagsOf(failed('conflict', { conflict: { '.tag': 'file' } })), ['path', 'conflict', 'file']);
  assert.deepEqual(tagsOf(undefined), []);
  // The connection's own.
  assert.equal(dropboxFailure('timeout').message, 'Dropbox didn’t answer in time. Try again.');
  assert.equal(dropboxFailure('network').message, 'Secure Box couldn’t reach Dropbox. Check your connection and try again.');
  setOnline(false);
  try {
    const offline = dropboxFailure('network');
    assert.deepEqual([offline.message, offline.offline], ['You’re offline. Connect to the internet, then try again.', true]);
  } finally {
    forgetOnline();
  }
});
