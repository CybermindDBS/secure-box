// When storage fails: the clouds' answers in words (what happened, whose side it's on, what to
// do), which failures are tried again and for how long, waiting for the connection instead of
// trying again while offline, and the words each part of the screen shows for them
// (session/explain.js), with the notes about the storage itself (session/storage.js).
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { createCloudBackend, createDropboxBackend, createOneDriveBackend } from '../src/core/backend.js';
import { isFull, isOffline, shortWhy } from '../src/core/failure.js';
import { layout } from '../src/core/fileformat.js';
import { formatBytes } from '../src/core/filetypes.js';
import { Drive, GOOGLE_FULL, GoogleError, driveFailure } from '../src/core/google.js';
import { ONEDRIVE_FULL, OneDrive } from '../src/core/microsoft.js';
import { backoff, fetchWithin, retrying, transient, waitForConnection } from '../src/core/retry.js';

// The session's modules read the page's address and storage as they load.
globalThis.location = new URL('https://box.test/');
const stored = new Map();
globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) };
globalThis.sessionStorage = globalThis.localStorage;
const { STORAGE_PAGES, failedSentence, failedWords, missingVaultText, notSavedText, reconnectWords, savesWhenOnline, saysAccessEnded, storagePageFor, tellFailed, waitsOut } = await import('../src/session/explain.js');
const memory = await import('../src/session/memory.js');
const { noteStorage, roomFor } = await import('../src/session/storage.js');
const { answer, dialogs, modalClosed, modalOpened, toast, toasts, waitsBehind } = await import('../src/session/bridge.js');
const { state } = await import('../src/session/store.js');

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
/** Google Drive's answer to a request that failed, with its reason. */
const googleSays = (status, reason = '', message = '', headers = {}) => json({ error: { code: status, message, errors: reason ? [{ reason }] : [] } }, status, headers);
/** Microsoft Graph's answer to a request that failed, with its code. */
const graphSays = (status, code, message = '', headers = {}) => json({ error: { code, message } }, status, headers);
const unreachable = () => {
  throw new TypeError('Failed to fetch'); // how a request that can't be sent looks
};

/** Runs `body` with fetch answered by `reply(url, init, n)` (n: how many requests came before); it gets the list of requests. */
async function withFetch(reply, body) {
  const real = globalThis.fetch;
  const warn = console.warn;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {} });
    return reply(String(url), init, calls.length - 1);
  };
  console.warn = () => {};
  try {
    return await body(calls);
  } finally {
    globalThis.fetch = real;
    console.warn = warn;
  }
}

/** Whether the browser says it's online (Node's navigator doesn't say either way). */
const setOnline = (online) => Object.defineProperty(globalThis.navigator, 'onLine', { value: online, configurable: true, writable: true });
const forgetOnline = () => delete globalThis.navigator.onLine;

/** Runs `body` while the browser says it's offline. */
async function offline(body) {
  setOnline(false);
  try {
    return await body();
  } finally {
    forgetOnline();
  }
}

/** Runs `body` with a window to hear 'online' from. */
async function withWindow(body) {
  const had = globalThis.window;
  globalThis.window = new EventTarget();
  try {
    return await body(globalThis.window);
  } finally {
    globalThis.window = had;
    forgetOnline();
  }
}

// ---------------------------------------------------------------------------
// The clouds' answers, in words
// ---------------------------------------------------------------------------
test('Google Drive’s answers become words: what happened, whose side it’s on, and what to do', async () => {
  const drive = new Drive(() => 'token');
  const url = 'https://www.googleapis.com/drive/v3/files/F';
  const cases = [
    [() => googleSays(401, 'authError'), { code: 'expired' }],
    [() => googleSays(403, 'storageQuotaExceeded', 'The user’s Drive storage quota has been exceeded.'), { code: 'quota', message: `${GOOGLE_FULL}. Free up space, then try again.` }],
    [() => googleSays(403, 'dailyLimitExceeded'), { code: 'app-limit', message: 'Google Drive has paused Secure Box for now. That’s a limit on Secure Box, not on your account. Try again later.' }],
    [() => googleSays(403, 'userRateLimitExceeded'), { code: 'throttled', message: 'Google Drive is limiting how often Secure Box can use it right now. Try again in a minute.' }],
    [() => googleSays(429, '', '', { 'Retry-After': '7' }), { code: 'throttled', retryAfter: 7 }],
    [() => googleSays(403, 'numChildrenInNonRootLimitExceeded'), { code: 'folder-limit', message: 'Your vault’s folder in Google Drive has reached Google’s limit of 500,000 items.' }],
    [() => googleSays(403, 'domainPolicy'), { code: 'admin' }],
    [() => googleSays(403, 'cannotDownloadAbusiveFile'), { code: 'harmful', message: 'Google Drive won’t hand over this file: it flagged it as possibly harmful.' }],
    [() => googleSays(403, 'insufficientPermissions', 'Insufficient Permission'), { code: 'drive-scope' }],
    [() => googleSays(403, 'accessNotConfigured', 'Google Drive API has not been used in project 1 before or it is disabled.'), { code: 'drive-disabled' }],
    [() => googleSays(503, 'backendError'), { code: 'busy', message: 'Google Drive is having problems on its side. Try again in a few minutes.' }],
    [() => new Response('<html>Bad Gateway</html>', { status: 502 }), { code: 'busy' }],
    [() => googleSays(408), { code: 'timeout', message: 'Google Drive didn’t answer in time. Try again.' }],
    [() => googleSays(404, 'notFound'), { code: 'not-found' }],
    // Something Secure Box doesn't know of: Google's own words, quoted as theirs.
    [() => googleSays(400, 'badRequest', 'Invalid field selection.'), { code: 'drive', message: 'Google Drive answered with an error: “Invalid field selection”. Try again.' }],
  ];
  for (const [reply, expected] of cases) await withFetch(reply, () => assert.rejects(drive.send(url, {}), expected, JSON.stringify(expected)));
  assert.ok(isFull(driveFailure('quota', 403, GOOGLE_FULL)));
});

test('OneDrive’s answers become words too', async () => {
  const od = new OneDrive(() => 'token');
  const url = 'https://graph.microsoft.com/v1.0/me/drive/items/X';
  const cases = [
    [() => graphSays(401, 'InvalidAuthenticationToken'), { code: 'expired' }],
    [() => graphSays(507, 'insufficientStorage'), { code: 'quota', message: `${ONEDRIVE_FULL}. Free up space, then try again.` }],
    [() => graphSays(403, 'quotaLimitReached'), { code: 'quota' }],
    [() => graphSays(429, 'activityLimitReached', '', { 'Retry-After': '5' }), { code: 'throttled', retryAfter: 5, message: 'OneDrive is limiting how often Secure Box can use it right now. Try again in a minute.' }],
    [() => graphSays(503, 'serviceNotAvailable', '', { 'Retry-After': '5' }), { code: 'throttled', retryAfter: 5 }],
    [() => graphSays(503, 'serviceNotAvailable'), { code: 'busy', message: 'OneDrive is having problems on its side. Try again in a few minutes.' }],
    [() => graphSays(423, 'resourceLocked'), { code: 'busy', message: 'OneDrive is keeping this file locked for now. Try again in a few minutes.' }],
    [() => graphSays(403, 'serviceReadOnly'), { code: 'read-only', message: 'OneDrive is read-only for a while (Microsoft maintenance). Try again later.' }],
    [() => graphSays(403, 'malwareDetected'), { code: 'harmful' }],
    [() => graphSays(403, 'accessDenied'), { code: 'refused' }],
    [() => graphSays(404, 'itemNotFound'), { code: 'not-found' }],
    [() => graphSays(400, 'invalidRequest', 'Invalid request.'), { code: 'drive', message: 'OneDrive answered with an error: “Invalid request”. Try again.' }],
  ];
  for (const [reply, expected] of cases) await withFetch(reply, () => assert.rejects(od.send(url, {}), expected, JSON.stringify(expected)));
  // Without its permission to use the folder, it's the permission that's asked for again.
  await withFetch(
    () => graphSays(403, 'accessDenied'),
    () => assert.rejects(new OneDrive(() => 'token', () => false).send(url, {}), { code: 'drive-scope' }),
  );
});

// ---------------------------------------------------------------------------
// Trying again, and not waiting for ever
// ---------------------------------------------------------------------------
test('Google Drive: a read is tried again after a passing failure; a request that makes something only when Google certainly didn’t take it', async () => {
  const drive = new Drive(() => 'token');
  const soon = { 'Retry-After': '0.01' }; // the cloud asks for a short wait: the test needn't take long
  await withFetch(
    (url, init, n) => [googleSays(503, 'backendError', '', soon), googleSays(429, 'rateLimitExceeded', '', soon)][n] || json({ headRevisionId: 'R' }),
    async (calls) => {
      assert.equal(await drive.revision('F'), 'R');
      assert.equal(calls.length, 3);
    },
  );
  // A new folder: when Drive fails on its side, it may have made it all the same.
  await withFetch(
    () => googleSays(503, 'backendError', '', soon),
    async (calls) => {
      await assert.rejects(drive.createFolder('Files', 'P', 'files'), { code: 'busy' });
      assert.equal(calls.length, 1, 'not tried again');
    },
  );
  // Asked to slow down, it certainly didn't.
  await withFetch(
    (url, init, n) => (n === 0 ? googleSays(429, 'rateLimitExceeded', '', soon) : json({ id: 'NEW' })),
    async (calls) => {
      assert.equal(await drive.createFolder('Files', 'P', 'files'), 'NEW');
      assert.equal(calls.length, 2);
    },
  );
});

test('trying again: only after a passing failure, never while offline, and only for as long as it’s given', async () => {
  const busy = (seconds) => Object.assign(driveFailure('busy', 503), { retryAfter: seconds });
  let n = 0;
  assert.equal(
    await retrying(async () => {
      if (n++ < 2) throw busy(0.01);
      return 'done';
    }),
    'done',
  );
  assert.equal(n, 3);
  // Something to be done first (free up space) isn't tried again.
  n = 0;
  await assert.rejects(
    retrying(async () => {
      n++;
      throw driveFailure('quota', 403, GOOGLE_FULL, 'free up space, then try again');
    }),
    { code: 'quota' },
  );
  assert.equal(n, 1);
  // Within the time it's given.
  n = 0;
  const started = Date.now();
  await assert.rejects(
    retrying(
      async () => {
        n++;
        throw busy(0.04);
      },
      { budget: 100 },
    ),
    { code: 'busy' },
  );
  assert.ok(n >= 2 && n <= 4, `${n} tries`);
  assert.ok(Date.now() - started < 1000);
  // Offline: at once (whoever asked waits for the connection instead).
  await offline(async () => {
    n = 0;
    await assert.rejects(
      retrying(async () => {
        n++;
        throw driveFailure('network');
      }),
      { code: 'network', offline: true },
    );
    assert.equal(n, 1);
  });
  assert.ok(transient(driveFailure('timeout')) && transient(driveFailure('throttled', 429)));
  assert.ok(!transient(new DOMException('Stopped.', 'AbortError')) && !transient(driveFailure('quota', 403)));
  assert.equal(backoff(0, 3), 3000); // as long as the cloud asked
  assert.equal(backoff(12), 30_000); // and never more than 30 s
});

test('offline, a request fails at once and says so; online, a request that can’t be sent says what to check', async () => {
  const drive = new Drive(() => 'token');
  await offline(() =>
    withFetch(unreachable, async (calls) => {
      await assert.rejects(drive.revision('F'), (err) => {
        assert.equal(err.code, 'network');
        assert.equal(err.offline, true);
        assert.equal(err.message, 'You’re offline. Connect to the internet, then try again.');
        assert.ok(isOffline(err));
        return true;
      });
      assert.equal(calls.length, 1, 'not tried again while offline');
    }),
  );
  await withFetch(unreachable, () =>
    assert.rejects(drive.send('https://www.googleapis.com/drive/v3/files/F', {}), {
      code: 'network',
      offline: false,
      message: 'Secure Box couldn’t reach Google Drive. Check your connection and try again.',
    }),
  );
});

test('a request with no answer in time, or whose answer stops arriving, fails as “no answer in time”; a stop stays a stop', async () => {
  const fail = (kind) => Object.assign(new Error(kind), { code: kind });
  // Like fetch(): it ends only when its signal aborts.
  const hang = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  await withFetch(hang, () => assert.rejects(fetchWithin('https://x.test/', {}, { timeout: 30, fail }), { code: 'timeout' }));
  // The answer starts, then stops arriving.
  const stalls = () => new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([1, 2, 3])) }));
  await withFetch(stalls, () => assert.rejects(fetchWithin('https://x.test/', {}, { idle: 30, fail }), { code: 'timeout' }));
  await withFetch(stalls, async () => {
    const res = await fetchWithin('https://x.test/', {}, { idle: 30, stream: true, fail });
    await assert.rejects(res.arrayBuffer(), { code: 'timeout' });
  });
  // Stopped by whoever asked: a stop, not a failure.
  await withFetch(hang, async () => {
    const stop = new AbortController();
    const asked = fetchWithin('https://x.test/', { signal: stop.signal }, { timeout: 5000, fail });
    stop.abort();
    await assert.rejects(asked, { name: 'AbortError' });
  });
  await withFetch(unreachable, () => assert.rejects(fetchWithin('https://x.test/', {}, { fail }), { code: 'network' }));
});

// ---------------------------------------------------------------------------
// Waiting for the connection
// ---------------------------------------------------------------------------
test('waiting for the connection: only for a failure while offline, and only for whoever can wait', async () => {
  assert.equal(await waitForConnection(driveFailure('network'), undefined, () => {}), false); // online: a passing failure, tried again as usual
  await offline(async () => {
    assert.equal(await waitForConnection(driveFailure('network'), undefined, undefined), false); // nobody to tell
    assert.equal(await waitForConnection(driveFailure('busy', 503), undefined, () => {}), false);
  });
  // Stopped while waiting: told it's over all the same.
  await withWindow(async () => {
    setOnline(false);
    const told = [];
    const stop = new AbortController();
    const waiting = waitForConnection(driveFailure('network'), stop.signal, (on) => told.push(on));
    stop.abort();
    await assert.rejects(waiting, { name: 'AbortError' });
    assert.deepEqual(told, [true, false]);
  });
});

test('an upload that loses the connection waits for it, then goes on from where Google Drive got to', async () => {
  const drive = new Drive(() => 'token');
  const session = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=S';
  const told = [];
  const ranges = [];
  await withWindow((win) =>
    withFetch(
      (url, init) => {
        if (init.method === 'POST') return new Response('', { headers: { Location: session } });
        const range = init.headers['Content-Range'];
        ranges.push(range);
        if (ranges.length === 1) {
          setOnline(false); // the connection drops part-way...
          throw new TypeError('Failed to fetch');
        }
        if (range === 'bytes */10') return new Response('', { status: 308, headers: { Range: 'bytes=0-3' } }); // ...after Drive got 4 bytes
        return json({ id: 'NEW' });
      },
      async () => {
        const onWait = (on) => {
          told.push(on);
          if (on)
            setTimeout(() => {
              setOnline(true);
              win.dispatchEvent(new Event('online'));
            }, 10);
        };
        const send = await drive.startUpload({ name: 'n', parentId: 'P', size: 10, appProperties: {}, onWait });
        assert.equal(await send(new Uint8Array(10), 0, 10), 'NEW');
      },
    ),
  );
  assert.deepEqual(told, [true, false]);
  assert.deepEqual(ranges, ['bytes 0-9/10', 'bytes */10', 'bytes 4-9/10']);
});

test('a OneDrive upload that loses the connection likewise goes on from where OneDrive got to', async () => {
  const od = new OneDrive(() => 'token');
  const link = 'https://my.microsoftpersonalcontent.com/personal/abc/_api/v2.0/uploadSession?guid=1&tempauth=K';
  const told = [];
  const ranges = [];
  await withWindow((win) =>
    withFetch(
      (url, init) => {
        if (url.includes('createUploadSession')) return json({ uploadUrl: link });
        if (init.method !== 'PUT') return json({ nextExpectedRanges: ['6-'] }); // OneDrive got 6 bytes
        ranges.push(init.headers['Content-Range']);
        if (ranges.length === 1) {
          setOnline(false);
          throw new TypeError('Failed to fetch');
        }
        return json({ id: 'NEW' });
      },
      async () => {
        const onWait = (on) => {
          told.push(on);
          if (on)
            setTimeout(() => {
              setOnline(true);
              win.dispatchEvent(new Event('online'));
            }, 10);
        };
        const send = await od.startUpload({ parentId: 'P!1', name: 'n', onWait });
        assert.equal(await send(new Uint8Array(10), 0, 10), 'NEW');
      },
    ),
  );
  assert.deepEqual(told, [true, false]);
  assert.deepEqual(ranges, ['bytes 0-9/10', 'bytes 6-9/10']);
});

// ---------------------------------------------------------------------------
// The words on the screen
// ---------------------------------------------------------------------------
test('a change that wasn’t saved says why, that it’s kept, and what to do', async () => {
  state.provider = 'google';
  const full = driveFailure('quota', 403, GOOGLE_FULL, 'free up space, then try again');
  assert.equal(notSavedText(full), `${GOOGLE_FULL}. Free up space, then try again. It’s kept here.`);
  assert.equal(notSavedText(driveFailure('busy', 503), { edit: true }), 'Google Drive is having problems on its side. Your changes are kept here: try again in a few minutes.');
  assert.equal(notSavedText(driveFailure('network')), 'Secure Box couldn’t reach Google Drive. It’s kept here: check your connection and try again.');
  assert.equal(notSavedText(new GoogleError('expired', 'Your Google access has ended.', 401)), 'Google Drive access has ended. It’s kept here until you try again.');
  await offline(() => {
    const err = driveFailure('network');
    assert.ok(savesWhenOnline(err));
    assert.equal(notSavedText(err, { edit: true }), 'You’re offline. Your changes are kept here and save by themselves when you’re back online.');
    assert.equal(notSavedText(err), 'You’re offline. It’s kept here and saves by itself when you’re back online.');
  });
  assert.ok(!savesWhenOnline(driveFailure('network')), 'online, it waits for Try again');
  // A folder on this device: what was on the disk is as it was.
  const disk = Object.assign(new Error('x'), { code: 'disk-full', why: 'The drive with the folder “Vaults” is full', advice: 'free up space on this computer, then try again', unchanged: true });
  assert.equal(notSavedText(disk), 'The drive with the folder “Vaults” is full. Free up space on this computer, then try again. It’s kept here, and your vault on the disk wasn’t changed.');
  assert.equal(notSavedText(new Error('Something broke.')), 'Something broke. It’s kept here until you try again.');
  state.provider = 'microsoft';
  assert.equal(notSavedText(new GoogleError('cancelled', 'x')), 'OneDrive is disconnected. It’s kept here until you try again.');
  state.provider = 'google';
});

test('Reconnect says why: the access ran out, or the cloud ended it before its time', () => {
  assert.deepEqual(reconnectWords('google'), { title: 'Reconnect Google Drive', text: 'For your security, Google’s access lasts one hour. Reconnect to keep working — your vault stays unlocked.' });
  assert.deepEqual(reconnectWords('dropbox'), { title: 'Reconnect Dropbox', text: 'For your security, Dropbox’s access lasts a few hours. Reconnect to keep working — your vault stays unlocked.' });
  assert.deepEqual(reconnectWords('microsoft', true), {
    title: 'Reconnect OneDrive',
    text: 'Microsoft ended Secure Box’s access early. That happens, for example, when you remove Secure Box in your Microsoft account. Reconnect to keep working — your vault stays unlocked.',
  });
  // Dropbox: a deleted folder has to be restored first, as the sign-in hides it there.
  const open = reconnectWords('dropbox', true);
  assert.equal(open.title, 'Dropbox ended Secure Box’s access');
  assert.match(open.text, /\(Apps › Secure Box Vault\) is deleted, or when you disconnect Secure Box in your Dropbox settings\. Your vault stays unlocked here\.$/);
  assert.match(open.first.text, /^If the folder was deleted, restore it first: once you reconnect, /);
  assert.equal(open.first.href, 'https://www.dropbox.com/deleted_files');
  const closed = reconnectWords('dropbox', true, { open: false });
  assert.match(closed.text, /Dropbox settings\.$/, 'no vault is open');
  assert.match(closed.first.text, /once you sign in, /);
});

test('a vault that isn’t in its cloud any more: what became of it, and only a way back there is', () => {
  assert.equal(missingVaultText('google', true, 'try again'), 'Secure Box can’t find its folder in your Google Drive, not even in the bin, so it was deleted for good.');
  assert.equal(
    missingVaultText('microsoft', true, 'try again'),
    'Secure Box’s folder there (Apps › Secure Box) has no vault in it. If your vault was deleted by mistake, restore it from the OneDrive recycle bin, then try again.',
  );
  assert.equal(
    missingVaultText('dropbox', true, 'open it again'),
    'Secure Box’s folder there (Apps › Secure Box Vault) has no vault in it. If your vault was deleted by mistake, restore it from “Deleted files” in your Dropbox, then open it again.',
  );
  const lost = missingVaultText('dropbox', false, 'open it again');
  assert.match(lost, /has no vault in it, and “Deleted files” doesn’t list one\. That happens when the whole folder was deleted: Dropbox’s support may still be able to bring it back\.$/);
  assert.ok(!lost.includes('restore it from'), 'nothing to restore where it isn’t listed');
});

test('Secure Box doesn’t go to Dropbox by itself after a trip that led nowhere, or once Dropbox ended its access', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  assert.equal(memory.dropboxNeedsYou(), false);
  memory.noteAskedDropbox();
  assert.equal(memory.dropboxNeedsYou(), false, 'another tab can be on its way there');
  t.mock.timers.tick(21_000);
  assert.deepEqual([memory.dropboxNeedsYou(), memory.dropboxEnded()], [true, false]);
  memory.dropboxSignedIn();
  assert.equal(memory.dropboxNeedsYou(), false);
  memory.noteDropboxEnded();
  assert.deepEqual([memory.dropboxNeedsYou(), memory.dropboxEnded()], [true, true], 'at once');
  memory.dropboxSignedIn();
  assert.deepEqual([memory.dropboxNeedsYou(), memory.dropboxEnded()], [false, false]);
});

test('something that couldn’t be done says what, why, what’s still as it was, and what to do', async () => {
  state.provider = 'google';
  const full = driveFailure('quota', 403, GOOGLE_FULL, 'free up space, then try again');
  assert.equal(shortWhy(full), 'Your Google storage is full');
  assert.deepEqual(failedWords('delete “Tax 2025.pdf”', full, 'it’s still in your vault'), {
    title: 'Couldn’t delete “Tax 2025.pdf”',
    detail: 'Your Google storage is full, so it’s still in your vault. Free up space, then try again.',
    page: STORAGE_PAGES.google,
  });
  assert.deepEqual(failedWords('rename “a.txt”', new GoogleError('expired', 'x', 401), 'its name is as it was'), {
    title: 'Couldn’t rename “a.txt”',
    detail: 'Google Drive access has ended, so its name is as it was. Reconnect, then try again.',
    page: '',
  });
  assert.equal(failedWords('make the folder “Taxes”', driveFailure('busy', 503)).detail, 'Google Drive is having problems on its side. Try again in a few minutes.');
  assert.equal(failedSentence(driveFailure('busy', 503)), 'Not saved. Google Drive is having problems on its side. Try again in a few minutes.');
  assert.equal(failedSentence(new GoogleError('expired', 'x', 401)), 'Google Drive access has ended, so nothing was saved. Reconnect, then try again.');
  assert.equal(failedSentence(new Error('The vault changed.')), 'Not saved. The vault changed. Try again.');
  assert.equal(storagePageFor(full, 'microsoft'), STORAGE_PAGES.microsoft);
  assert.equal(storagePageFor(driveFailure('busy', 503)), '');
  // Whether trying again later can work (the viewer offers Try again then).
  assert.ok(waitsOut(driveFailure('busy', 503)) && waitsOut({ status: 503 }) && waitsOut({ status: 429 }));
  assert.ok(!waitsOut(full) && !waitsOut({ status: 404 }) && !waitsOut(undefined));
  // With the storage full, the message offers the storage page.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    tellFailed('make the folder “Taxes”', full);
    const shown = toasts.get().at(-1);
    assert.deepEqual([shown.message, shown.tone, shown.button, shown.href], ['Couldn’t make the folder “Taxes”', 'error', 'Manage storage', STORAGE_PAGES.google]);
  } finally {
    mock.timers.reset();
    toasts.set([]);
  }
});

test('a full Dropbox says what makes room there, and what being over its limit can cost', async () => {
  const shown = () => toasts.get().map((t) => [t.message, t.tone, t.detail, t.button, t.href]);
  const open = (sub, storage) => Object.assign(state, { provider: 'dropbox', identity: { sub }, unlocked: true, backend: { kind: 'cloud', storage: async () => storage } });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const cant = 'Secure Box can open your vault, but can’t save changes or upload files until you free up';
    const makesRoom = 'Deleted files don’t count, so deleting some here makes room.';
    toasts.set([]);
    open('full', { free: 0, total: 2 * GB, over: 0, bin: 0 });
    await noteStorage();
    assert.deepEqual(shown(), [['Your Dropbox is full', 'warn', `${cant} space. ${makesRoom}`, 'Manage storage', 'https://www.dropbox.com/account/plan']]);
    toasts.set([]);
    open('over', { free: 0, total: 2 * GB, over: 0.5 * GB, bin: 0 });
    await noteStorage();
    assert.deepEqual(shown(), [
      [
        'Your Dropbox is over its storage limit',
        'warn',
        `${cant} at least ${formatBytes(0.5 * GB)}. ${makesRoom} If it stays over the limit, Dropbox may delete files, those changed longest ago first, after telling you.`,
        'Manage storage',
        'https://www.dropbox.com/account/plan',
      ],
    ]);
    // The free plan's 2 GB: a note from 200 MB, not from 1 GB.
    toasts.set([]);
    open('some', { free: 300 * MB, total: 2 * GB, over: 0, bin: 0 });
    await noteStorage();
    assert.equal(toasts.get().length, 0);
    open('little', { free: 200 * MB, total: 2 * GB, over: 0, bin: 0 });
    await noteStorage();
    assert.deepEqual(shown()[0].slice(0, 3), ['Your Dropbox is almost full', 'warn', `${formatBytes(200 * MB)} left. Saving and uploading stop when it’s full.`]);
  } finally {
    mock.timers.reset();
    toasts.set([]);
    Object.assign(state, { unlocked: false, backend: null, identity: null, provider: null });
  }
});

test('almost full: said once when a cloud vault opens; a OneDrive over its limit says it’s read-only', async () => {
  const open = (provider, sub, storage) => Object.assign(state, { provider, identity: { sub }, unlocked: true, backend: { kind: 'cloud', storage: async () => storage } });
  const shown = () => toasts.get().map((t) => [t.message, t.tone, t.detail, t.button, t.href]);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    toasts.set([]);
    open('google', 'a', { free: 300 * MB, total: 15 * GB });
    await noteStorage();
    assert.deepEqual(shown(), [['Your Google storage is almost full', 'warn', `${formatBytes(300 * MB)} left. Saving and uploading stop when it’s full.`, 'Manage storage', STORAGE_PAGES.google]]);
    await noteStorage();
    assert.equal(toasts.get().length, 1, 'once each time the page opens');
    // Plenty left, or more than a tenth of a small storage: nothing to say.
    toasts.set([]);
    open('google', 'b', { free: 5 * GB, total: 15 * GB });
    await noteStorage();
    open('google', 'c', { free: 0.5 * GB, total: 2 * GB });
    await noteStorage();
    assert.equal(toasts.get().length, 0);
    open('google', 'd', { free: 0.1 * GB, total: 2 * GB });
    await noteStorage();
    assert.equal(toasts.get().length, 1);
    // A OneDrive over its limit.
    toasts.set([]);
    open('microsoft', 'e', { free: 0, total: 5 * GB, state: 'exceeded' });
    await noteStorage();
    assert.deepEqual(shown(), [
      [
        'Your OneDrive is over its storage limit, so it’s read-only',
        'warn',
        'Secure Box can open your vault but can’t save changes. Microsoft freezes a OneDrive that stays over its limit, and may then delete its files. Free up space soon.',
        'Manage storage',
        STORAGE_PAGES.microsoft,
      ],
    ]);
    // A vault on this device, or no answer about the storage: nothing.
    toasts.set([]);
    Object.assign(state, { identity: { sub: 'f' }, backend: { kind: 'local' } });
    await noteStorage();
    open('google', 'g', null);
    state.backend.storage = async () => {
      throw driveFailure('busy', 503);
    };
    const warn = console.warn;
    console.warn = () => {};
    await noteStorage().finally(() => {
      console.warn = warn;
    });
    assert.equal(toasts.get().length, 0);
  } finally {
    mock.timers.reset();
    toasts.set([]);
    Object.assign(state, { unlocked: false, backend: null, identity: null });
  }
});

test('a note that stays until pressed never covers a dialog it wasn’t said in: it waits behind it', () => {
  const [item, question] = [{ name: 'an open item' }, { name: 'a question on top of it' }]; // stand for <dialog>s
  const behind = (top) => toasts.get().map((t) => waitsBehind(t, top));
  toasts.set([]);
  toast('Your Dropbox is full', 'warn', { button: 'Manage storage' });
  assert.deepEqual(behind(undefined), [false], 'no dialog: it shows');
  modalOpened(item);
  assert.deepEqual(behind(item), [true], 'from before the dialog opened');
  toast('Password copied', 'info', { button: 'Got it' }); // said in the dialog
  toast('Your Google storage is almost full', 'warn', { button: 'Manage storage', unasked: true });
  assert.deepEqual(behind(item), [true, false, true], 'what was said in it shows there; what nothing led to waits');
  modalOpened(question);
  assert.deepEqual(behind(question), [true, true, true], 'a dialog on top of that one isn’t covered either');
  modalClosed(question);
  assert.deepEqual(behind(item), [true, false, true]);
  modalClosed(item);
  assert.deepEqual(behind(undefined), [false, false, false], 'all of them are there again once it closed');
  // Messages that go by themselves show on top of whatever is open.
  toasts.set([]);
  toast('Item deleted');
  assert.equal(waitsBehind(toasts.get()[0], item), false);
  toasts.set([]);
});

test('before uploading files that won’t fit, Secure Box asks first', async () => {
  const encrypted = (...sizes) => sizes.reduce((n, size) => n + layout({ size, thumbBytes: 0 }).total, 0);
  const nextDialog = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return dialogs.get().at(-1);
  };
  Object.assign(state, { provider: 'google', backend: { kind: 'cloud', storage: async () => ({ free: 100 * MB, total: 15 * GB }) } });
  try {
    assert.equal(await roomFor([{ size: 10 * MB }]), true);
    assert.equal(dialogs.get().length, 0, 'it fits: no question');
    const asked = roomFor([{ size: 80 * MB }, { size: 40 * MB }]);
    const dialog = await nextDialog();
    assert.deepEqual(dialog.props, {
      title: 'Not enough space in your Google storage',
      message: `These 2 files need ${formatBytes(encrypted(80 * MB, 40 * MB))}, and ${formatBytes(100 * MB)} is free. With Upload anyway, files upload until it’s full, and the rest stop.`,
      confirmLabel: 'Upload anyway',
      cancelLabel: 'Cancel',
      danger: false,
    });
    answer(dialog.id, true);
    assert.equal(await asked, true);
    state.provider = 'microsoft';
    const one = roomFor([{ size: 200 * MB }]);
    const single = await nextDialog();
    assert.equal(single.props.title, 'Not enough space in your OneDrive');
    assert.equal(single.props.message, `This file needs ${formatBytes(encrypted(200 * MB))}, and ${formatBytes(100 * MB)} is free, so it would stop when it’s full.`);
    answer(single.id, false);
    assert.equal(await one, false);
    // No answer about the space, or a vault on this device (the disk says when it's full): go ahead.
    state.backend.storage = async () => {
      throw driveFailure('network');
    };
    const warn = console.warn;
    console.warn = () => {};
    assert.equal(await roomFor([{ size: 200 * MB }]).finally(() => (console.warn = warn)), true);
    state.backend = { kind: 'local' };
    assert.equal(await roomFor([{ size: 200 * MB }]), true);
    assert.equal(dialogs.get().length, 0);
  } finally {
    Object.assign(state, { backend: null, provider: null });
  }
});

// ---------------------------------------------------------------------------
// The streaming worker (public/sw.js): files read straight from Google Drive
// ---------------------------------------------------------------------------
/** The service worker, loaded on its own with `fetch` as its network. */
async function loadWorker(fetch) {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const worker = {
    importScripts: () => {},
    registration: { scope: 'https://box.test/' },
    addEventListener: () => {},
    clients: { matchAll: async () => [] },
    navigator: { onLine: true },
    UniboxStream: {},
    UniboxZip: {},
    ...{ URL, Response, Headers, ReadableStream, MessageChannel, AbortController, setTimeout, clearTimeout, console, fetch },
  };
  worker.self = worker;
  vm.createContext(worker);
  vm.runInContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), worker);
  return worker;
}

test('the streaming worker says what Google Drive’s answers mean, in the app’s words', async () => {
  const worker = await loadWorker(unreachable);
  const meaning = async (res) => ({ ...(await worker.driveProblem(res)) }); // a plain object of this test's own
  const expired = { status: 401, expired: true, text: 'Google Drive access has ended. Reconnect in Secure Box.' };
  assert.deepEqual(await meaning(googleSays(401, 'authError')), expired);
  assert.deepEqual(await meaning(googleSays(403, 'insufficientPermissions')), expired);
  assert.deepEqual(await meaning(googleSays(404, 'notFound')), { status: 404, text: 'This file’s encrypted copy is missing from your Google Drive.' });
  assert.deepEqual(await meaning(googleSays(403, 'dailyLimitExceeded')), { status: 503, text: 'Google Drive has paused Secure Box for now. That’s a limit on Secure Box, not on your account. Try again later.' });
  assert.deepEqual(await meaning(googleSays(429, '', '', { 'Retry-After': '3' })), { status: 503, again: true, after: 3, text: 'Google Drive is limiting how often Secure Box can use it right now. Try again in a minute.' });
  assert.equal((await meaning(googleSays(403, 'userRateLimitExceeded'))).again, true);
  assert.deepEqual(await meaning(googleSays(403, 'cannotDownloadAbusiveFile')), { status: 403, text: 'Google Drive won’t hand over this file: it flagged it as possibly harmful.' });
  assert.deepEqual(await meaning(googleSays(408)), { status: 504, again: true, text: 'Google Drive didn’t answer in time. Try again.' });
  assert.deepEqual(await meaning(new Response('<html>Bad Gateway</html>', { status: 502 })), { status: 503, again: true, after: 0, text: 'Google Drive is having problems on its side. Try again in a few minutes.' });
  assert.deepEqual(await meaning(googleSays(403, 'forbidden', 'The user does not have access.')), { status: 502, text: 'Google Drive answered with an error: “The user does not have access”. Try again.' });
});

test('the streaming worker asks Secure Box’s windows only, not the frames its own answers are shown in', async () => {
  const worker = await loadWorker(unreachable);
  const said = { error: 'Your Dropbox access has ended. Reconnect to continue.', status: 401 };
  const client = (id, frameType, reply) => ({ id, url: 'https://box.test/', frameType, postMessage: (message, [port]) => reply && port.postMessage(reply) });
  worker.clients.matchAll = async () => [client('frame', 'nested'), client('window', 'top-level', said)];
  const errors = [];
  let late;
  const answer = await Promise.race([worker.askWindows({ type: 'unibox-read' }, 'window', { wait: 60_000, errors }), new Promise((resolve) => (late = setTimeout(resolve, 3000, 'still waiting')))]);
  clearTimeout(late);
  assert.equal(answer, null);
  assert.deepEqual([...errors], [said], 'its reason comes at once');
});

test('a ZIP whose first file can’t be read says why, instead of breaking off', async () => {
  const worker = await loadWorker(unreachable);
  Object.assign(worker.UniboxZip, { checkPath: () => {}, plan: (items) => ({ items, total: 3 }), localHeader: () => new Uint8Array([1]), dataDescriptor: () => new Uint8Array([2]), centralDirectory: () => new Uint8Array([3]), fetchAhead: () => ({ take: () => null }), crc32: () => 0 });
  const entries = [{ path: 'Papers/', dir: true, size: 0 }, { path: 'Papers/empty.txt', size: 0, fileId: 'E' }, { path: 'Papers/letter.txt', size: 5, fileId: 'F' }];
  worker.askWindows = async () => ({ data: { name: 'Papers.zip', entries }, clientId: 'window', url: 'https://box.test/' });
  const looked = [];
  const url = new URL('https://box.test/__unibox/zip/job/Papers.zip');
  worker.describe = async (id, client) => (looked.push([id, client]), { entry: { id }, prefix: 'read a moment ago' });
  worker.encrypted = async () => {
    throw Object.assign(new Error('Your Dropbox access has ended. Reconnect to continue.'), { status: 401 });
  };
  await assert.rejects(worker.serveZip({ clientId: '' }, url), (err) => err.status === 401 && saysAccessEnded(err.message));
  assert.deepEqual(looked, [['F', 'window']], 'the first file with something in it');
  // One that's gone is named: "this file" could be any of them.
  worker.encrypted = async () => {
    throw Object.assign(new Error('This file’s encrypted copy is missing from your Dropbox.'), { status: 404 });
  };
  await assert.rejects(worker.serveZip({ clientId: '' }, url), { status: 404, message: 'Couldn’t make the ZIP: the encrypted copy of “letter.txt” is missing.' });
  looked.pop();
  // Nothing in it but folders and empty files: there's nothing to look at first.
  entries.pop();
  const res = await worker.serveZip({ clientId: '' }, url);
  assert.deepEqual([res.status, res.headers.get('Content-Type')], [200, 'application/zip']);
  assert.equal(looked.length, 1);
  await res.body.cancel();
});

test('every cloud, and the streaming worker, say it in the same words when the access is over', async () => {
  const worker = await loadWorker(unreachable);
  assert.ok(saysAccessEnded((await worker.driveProblem(googleSays(401, 'authError'))).text));
  const auth = () => ({ accessToken: 't', expiresAt: Date.now() + 1e6, identity: { sub: 's', email: 'you@example.com' } });
  for (const [create, answer] of [
    [createCloudBackend, () => googleSays(401, 'authError')],
    [createOneDriveBackend, () => graphSays(401, 'InvalidAuthenticationToken')],
    [createDropboxBackend, () => json({ error_summary: 'invalid_access_token/..', error: { '.tag': 'invalid_access_token' } }, 401)],
  ]) {
    await withFetch(answer, () => assert.rejects(create(auth()).load(), (err) => err.code === 'expired' && saysAccessEnded(err.message)));
  }
  for (const other of ['This file’s encrypted copy is missing from your Dropbox.', 'You’re offline. Connect to the internet, then try again.', 'Secure Box is locked.']) assert.ok(!saysAccessEnded(other));
});

test('the streaming worker tries Google Drive again after a passing failure, and stops at once offline', async () => {
  const info = () => ({ id: 'F', session: 'app', lock: 0, key: {}, entry: { id: 'E' }, token: 'T' });
  let calls = 0;
  const flaky = async () => (++calls === 1 ? googleSays(503, 'backendError', '', { 'Retry-After': '0.01' }) : new Response('bytes', { status: 206 }));
  const worker = await loadWorker(flaky);
  const body = await worker.encrypted(info(), 0, 4);
  assert.equal(await new Response(body).text(), 'bytes');
  assert.equal(calls, 2);
  // Offline: said at once, in a status the viewer offers Try again for.
  calls = 0;
  const offlineWorker = await loadWorker(async () => {
    calls++;
    throw new TypeError('Failed to fetch');
  });
  offlineWorker.navigator.onLine = false;
  await assert.rejects(offlineWorker.encrypted(info(), 0, 4), { status: 503, message: 'You’re offline. Connect to the internet, then try again.' });
  assert.equal(calls, 1);
  assert.ok(waitsOut({ status: 503 }));
  // Something trying again won't fix: at once too.
  calls = 0;
  const harmful = await loadWorker(async () => {
    calls++;
    return googleSays(403, 'cannotDownloadAbusiveFile');
  });
  await assert.rejects(harmful.encrypted(info(), 0, 4), { status: 403 });
  assert.equal(calls, 1);
});

test('the streaming worker reads from Dropbox with the token, and tells a missing file from every other refusal', async () => {
  const link = { url: 'https://content.dropboxapi.com/2/files/download?arg=x', token: 'T', place: 'Dropbox' };
  const info = () => ({ id: 'F', session: 'app', lock: 0, key: {}, entry: { id: 'E' }, source: 'link', links: [link] });
  const dropboxSays = (status, error, summary) => json({ error_summary: `${summary}/..`, error }, status);
  let asked = null;
  const reads = async (reply, given = info()) => {
    const worker = await loadWorker(async (url, init) => {
      asked = { url, ...init.headers };
      return reply();
    });
    // The page: no fresher address, so the bytes are read there next (with its own messages).
    worker.ask = async () => null;
    worker.pageBytes = () => 'the page';
    return worker.linkBytes(given, 0, 4);
  };
  assert.equal(await new Response(await reads(() => new Response('bytes', { status: 206 }))).text(), 'bytes');
  assert.deepEqual(asked, { url: link.url, Range: 'bytes=0-4', Authorization: 'Bearer T' });
  const missing = dropboxSays(409, { '.tag': 'path', path: { '.tag': 'not_found' } }, 'path/not_found');
  await assert.rejects(reads(() => missing), { status: 404, message: 'This file’s encrypted copy is missing from your Dropbox.' });
  // Refused for another reason, busy, or signed out: not missing.
  for (const refusal of [
    dropboxSays(409, { '.tag': 'path', path: { '.tag': 'restricted_content' } }, 'path/restricted_content'),
    dropboxSays(401, { '.tag': 'expired_access_token' }, 'expired_access_token'),
    dropboxSays(429, { reason: { '.tag': 'too_many_requests' } }, 'too_many_requests'),
    new Response('oops', { status: 500 }),
  ]) assert.equal(await reads(() => refusal), 'the page');
  // OneDrive, as before.
  const oneDrive = { ...info(), links: [{ url: 'https://x.example/file' }] };
  await assert.rejects(reads(() => graphSays(404, 'itemNotFound'), oneDrive), { status: 404, message: 'This file’s encrypted copy is missing from your OneDrive.' });
});
