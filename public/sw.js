/*
 * Secure Box service worker: a private, in-browser "server" for encrypted files.
 *
 * Requests to <app>/__unibox/file/<id> are answered by fetching the encrypted bytes (straight
 * from Google Drive, OneDrive or Dropbox with HTTP Range requests, or a piece at a time from the
 * Secure Box page for a vault on this device) and decrypting chunk by chunk as they stream in, so
 * videos can seek and nothing is downloaded in full. Responses are marked no-store and
 * nothing is ever written to Cache Storage, IndexedDB or disk by this worker.
 * File keys and the cloud's token are asked from the open Secure Box tab when needed and kept in
 * memory for a minute (or for as long as a file they're for is still being read), and so are the
 * decrypted start and end of a video or sound that's playing. When Secure Box locks they're dropped
 * at once, and whatever is still being decrypted for it (playback, a download, a thumbnail) stops.
 */
// stream-core.js decrypts Secure Box files ("SECBOXF1"); zip-core.js builds ZIP downloads.
importScripts('assets/stream-core.js', 'assets/zip-core.js');
var S = self.UniboxStream;
var Z = self.UniboxZip;
var PREFIX = new URL('./__unibox/file/', self.registration.scope).pathname;
var ZIP_PREFIX = new URL('./__unibox/zip/', self.registration.scope).pathname;
var KEEP = 60000; // how long what a window said about a file is kept for the next request
var known = new Map(); // file id -> { info, timer }
var live = new Set(); // what's being decrypted right now: { session, stop }
// Locks so far, per session (the demo's windows have one of their own): what was asked for
// before a lock is no longer good after it, wherever it's still held.
var locks = { app: 0, demo: 0 };
// The page hands over encrypted bytes a piece at a time, only as they're needed: a video starts
// and seeks at once instead of waiting for the whole file. A piece can take a while to arrive
// over a slow connection, so the page gets longer to answer than for a quick question.
var PAGE_PIECE = 4 * 1024 * 1024;
var READ_WAIT = 60000;
// A player reads a video in jumps: its start, its end (phones put the index there), then its start
// again, each a request of its own that a cloud takes up to a second to begin answering. When you
// jump, Chrome drops the answer once it begins, asks for more of the place it came from (and drops
// that), and then for the one it jumped to again. So the end is fetched along with the start, what
// was decrypted of both is kept, and so is what was decrypted last; and a request dropped when it
// had just begun waits a moment to be carried on: only the first one waits for the cloud. Any
// other ends at once: left open, it would hold up the next.
var FIRST = 4; // chunks (1 MiB each) kept of the start, and how far a request may have come that waits
var RECENT = 8; // and of anywhere else, the last ones: more than are read ahead of a player
var PLAYED = 3; // files these are kept of at once, the ones played last
var CARRY_ON = 5000; // how long, in ms, a request waits to be carried on
var CARRIED = 2; // how many of a file wait at once
var SOON = 300; // how long the others still wait once one is carried on
var BRIEFLY = 50; // how long a player gets to drop what it asked for, before more than what's kept is fetched
var playing = []; // what's known of those files, the one played last at the end
var ALONG = 256 * 1024; // a thumbnail up to this size is read past, on the way from the header to the content
// OneDrive begins slowly after a request that was cut short, as each jump in a video cuts one: the
// next needs seconds for what takes half of one otherwise. So a file that's playing is read from it
// in pieces of these sizes (the last from then on), each to its end. The next is asked for once the
// one before has come, and no more than HELD of it is still to be read. Where a player stops reading,
// a piece still comes to its end when no more than HURRY of it is missing.
var PIECES = [4 * 1024 * 1024, 8 * 1024 * 1024, 16 * 1024 * 1024];
var HELD = 2 * 1024 * 1024;
var HURRY = 4 * 1024 * 1024;
// A connection that breaks off midway is taken up again from there, for up to a minute.
var RESUME_FOR = 60000;
// One can also die without a word: a cloud that doesn't begin to answer, or stops sending midway, for
// this long while it's waited for counts as broken off (as with the page's own requests, core/retry.js).
var SILENCE = 30000;

// At an address of its own (sw.js?…) it's registered only when the open windows have lost their worker
// (core/stream.js, revive): nothing is read through the one in charge then, so it needn't be waited for.
self.addEventListener('install', function () {
  if (self.location.search) self.skipWaiting();
});
self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});
self.addEventListener('message', function (event) {
  var type = event.data && event.data.type;
  // A new version takes over when a window says so: once the one in charge has nothing under way
  // (core/stream.js, handOver). Doing so by itself, it would cut off a video or a download that's
  // still running five minutes later, and leave Chrome's open windows without a worker.
  if (type === 'unibox-take-over') event.waitUntil(self.skipWaiting());
  else if (type === 'unibox-claim') event.waitUntil(self.clients.claim()); // by a window that was opened without a worker
  else if (type === 'unibox-forget') forgetKnown();
  else if (type === 'unibox-lock') lockDown(sessionOf(event.source && event.source.url));
  // A window about to lock asks first: locking would stop downloads that are still running.
  else if (type === 'unibox-busy' && event.ports && event.ports[0]) event.waitUntil(answerBusy(event.source, event.ports[0]));
});

/**
 * The open Secure Box windows. A frame inside one is a window to the browser as well (a PDF, or a
 * download that failed: this worker's own answers), but it never replies.
 */
async function boxWindows() {
  var clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return clients.filter(function (c) {
    return c.frameType !== 'nested';
  });
}

/**
 * Tells a window about to lock how many downloads are running, and how many other windows of its
 * session are open: it asks them what they have under way, and is done once all have answered.
 * `streams`: everything being read right now, by any window (what a new version waits for).
 */
async function answerBusy(asker, port) {
  var session = sessionOf(asker && asker.url);
  var clients = await boxWindows();
  var windows = clients.filter(function (c) {
    return (!asker || c.id !== asker.id) && sessionOf(c.url) === session;
  }).length;
  port.postMessage({ downloads: downloadsRunning(session), windows: windows, streams: live.size + downloads.size });
}

/** Which session a Secure Box window belongs to: the demo's windows share one of their own. */
function sessionOf(url) {
  try {
    return new URL(url).searchParams.has('demo') ? 'demo' : 'app';
  } catch (err) {
    return 'app';
  }
}

/**
 * A Secure Box window locked, and every window of its session with it: each key and token kept
 * for that session goes at once, and whatever is being decrypted for it stops (playback, a
 * download), rather than running on to its end.
 */
function lockDown(session) {
  locks[session] += 1;
  known.forEach(function (hit, fileId) {
    if (hit.info.session !== session) return;
    clearTimeout(hit.timer);
    known.delete(fileId);
    forget(hit.info);
  });
  live.forEach(function (run) {
    if (run.session === session) run.stop();
  });
}

/** Lets go of what `info` holds: the file's key and entry (its name), the cloud's token and addresses, and what's kept of its content. */
function forget(info) {
  letGo(info, true);
  info.key = null;
  info.entry = null;
  info.token = null;
  info.links = null;
  info.header = null;
  info.prefix = null;
}

/** `info`, unless Secure Box locked since it was asked for (then it's let go of here too). */
function held(info) {
  if (info.key && locks[info.session] === info.lock) return info;
  forget(info);
  throw httpError(403, 'Secure Box is locked.');
}

/** The file's key, unless Secure Box locked since it was asked for. */
function keyOf(info) {
  return held(info).key;
}

/** Keeps what a window said about a file for the next request (a video's next range, say). */
function remember(fileId, info) {
  var old = known.get(fileId);
  if (old) {
    clearTimeout(old.timer);
    letGo(old.info);
  }
  var hit = { info: info, timer: 0 };
  var over = function () {
    if (known.get(fileId) !== hit) return;
    // Still being read, so it's in memory anyway: a jump in a long video finds it.
    if (inUse(info)) hit.timer = setTimeout(over, KEEP);
    else drop(fileId, info);
  };
  hit.timer = setTimeout(over, KEEP);
  known.set(fileId, hit);
}

/** Stops keeping `info` (its time is up, or it no longer works), unless something newer is kept for its file already. */
function drop(fileId, info) {
  letGo(info);
  var hit = known.get(fileId);
  if (hit && hit.info === info) {
    clearTimeout(hit.timer);
    known.delete(fileId);
  }
}

/** Everything the windows said about files is asked for anew from here on (a file was replaced, say). */
function forgetKnown() {
  known.forEach(function (hit, fileId) {
    drop(fileId, hit.info);
  });
}

/** Whether anything is reading the file of `info` right now. */
function inUse(info) {
  var found = false;
  live.forEach(function (run) {
    if (run.info === info) found = true;
  });
  return found;
}

function nothing() {}

// ---------------------------------------------------------------------------
// What's kept of a video or sound that's playing (see FIRST)
// ---------------------------------------------------------------------------
/** What's kept of the file of `info`: { from (the first chunk of its end), chunks, coming, carry, timer, asked }. */
function endsOf(info) {
  if (!info.ends) {
    // Enough of the end for its index, however long it is: it grows with the video.
    var bytes = Math.min(4 * 1024 * 1024, Math.max(256 * 1024, info.entry.size / 200));
    info.ends = {
      from: Math.max(1, Math.floor((info.entry.size - bytes) / info.plan.chunk)),
      chunks: new Map(), // chunk number -> its content, decrypted
      recent: [], // the numbers of those from neither its start nor its end, the last one at the end
      coming: new Map(), // chunk number -> resolves once it's there (or it failed)
      waiting: [], // requests waiting to be carried on: { source, timer }
      asked: false,
    };
  }
  playing = playing.filter(function (other) {
    return other !== info;
  });
  playing.push(info);
  if (playing.length > PLAYED) letGo(playing[0]);
  return info.ends;
}

/** Lets go of what's kept of a file's content; `wipe`: Secure Box locked. */
function letGo(info, wipe) {
  var ends = info.ends;
  if (!ends) return;
  info.ends = null;
  playing = playing.filter(function (other) {
    return other !== info;
  });
  if (wipe) {
    ends.chunks.forEach(function (chunk) {
      chunk.fill(0);
    });
  }
  ends.chunks.clear();
  ends.waiting.splice(0).forEach(function (waiting) {
    clearTimeout(waiting.timer);
    waiting.source.stop(!wipe);
  });
}

/** Keeps chunk `i` of a file that's playing: one from its start or end for good, another until RECENT newer ones came. */
function keep(ends, i, plain) {
  ends.chunks.set(i, plain);
  if (i < FIRST || i >= ends.from) return;
  ends.recent = ends.recent.filter(function (other) {
    return other !== i;
  });
  ends.recent.push(i);
  if (ends.recent.length > RECENT) ends.chunks.delete(ends.recent.shift());
}

/** Whether a player that dropped this request may ask for the same again: it had just begun (the one for the start, maybe not even that). */
function maybeAgain(source) {
  return source.at <= source.last && source.at <= source.first + FIRST && (!source.first || source.at > source.first);
}

/** The request `source` (chunksFrom), which a player dropped, waits a moment to be carried on. */
function leaveWaiting(ends, source) {
  var waiting = { source: source, timer: 0 };
  waiting.over = function () {
    clearTimeout(waiting.timer);
    ends.waiting.splice(ends.waiting.indexOf(waiting), 1);
    source.stop(true);
  };
  waiting.timer = setTimeout(waiting.over, CARRY_ON);
  source.pause(true);
  ends.waiting.push(waiting);
  if (ends.waiting.length > CARRIED) ends.waiting[0].over();
}

/** The request waiting where chunk `i` comes next, to be carried on; null if there's none. */
function carriedOn(ends, i) {
  var waiting = ends.waiting.find(function (other) {
    return other.source.at === i;
  });
  if (!waiting) return null;
  clearTimeout(waiting.timer);
  ends.waiting.splice(ends.waiting.indexOf(waiting), 1);
  ends.waiting.forEach(function (other) {
    clearTimeout(other.timer);
    other.timer = setTimeout(other.over, SOON);
  });
  waiting.source.pause(false);
  return waiting.source;
}

// ---------------------------------------------------------------------------
// Downloads under way (single files and ZIPs, not playback), each for its session: the demo's
// don't keep Secure Box unlocked, nor the other way round. One that moved no data for two
// minutes (paused, or stuck) no longer counts, so it can't keep Secure Box unlocked forever.
// ---------------------------------------------------------------------------
var downloads = new Set(); // { session, at }

function downloadsRunning(session) {
  var now = Date.now();
  var running = 0;
  downloads.forEach(function (d) {
    if (d.session === session && now - d.at < 120000) running += 1;
  });
  return running;
}

/**
 * Tells every Secure Box window how many downloads are under way. A window being closed can't
 * stop to ask, so each keeps this count, and asks before closing while it isn't 0: a download
 * needs a window for its keys (and, from a vault on this device, for its bytes).
 */
function announceDownloads() {
  boxWindows().then(function (clients) {
    clients.forEach(function (client) {
      var session = sessionOf(client.url);
      var running = 0;
      downloads.forEach(function (d) {
        if (d.session === session) running += 1;
      });
      client.postMessage({ type: 'unibox-downloads', running: running });
    });
  });
}

/**
 * Tells the windows of `session` why what they asked for at `url` broke off, or can't be read from
 * where a player jumped to: of a download the browser only says that it failed, and a player
 * doesn't know why it can't read on.
 */
function tellStopped(session, url, err) {
  return boxWindows().then(function (clients) {
    clients.forEach(function (client) {
      if (sessionOf(client.url) === session) client.postMessage({ type: 'unibox-stopped', url: url.href, why: String((err && err.message) || ''), status: (err && err.status) || 0 });
    });
  });
}

/**
 * A download of `session` is asked for. It counts from here on, not from its first bytes, which a
 * cloud can take seconds for: Lock would stop it unasked meanwhile. `over()`: it ended or failed.
 */
function downloadBegins(session) {
  var record = {
    session: session,
    at: Date.now(),
    over: function () {
      if (downloads.delete(record)) announceDownloads();
    },
  };
  downloads.add(record);
  announceDownloads();
  return record;
}

/** `stream` as what the browser saves: the download `record` counts for as long as it runs. */
function counted(stream, record) {
  var reader = stream.getReader();
  record.at = Date.now();
  return new ReadableStream(
    {
      pull: async function (controller) {
        try {
          var next = await reader.read();
          record.at = Date.now();
          if (next.done) {
            record.over();
            controller.close();
          } else controller.enqueue(next.value);
        } catch (err) {
          record.over();
          controller.error(err);
        }
      },
      cancel: function (reason) {
        record.over();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 2 },
  );
}

self.addEventListener('fetch', function (event) {
  var url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  var handler = url.pathname.indexOf(PREFIX) === 0 ? serve : url.pathname.indexOf(ZIP_PREFIX) === 0 ? serveZip : null;
  if (!handler) return;
  event.respondWith(
    handler(event, url).catch(function (err) {
      var status = err && err.status ? err.status : 500;
      return new Response(String((err && err.message) || err), { status: status, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
    }),
  );
});

function httpError(status, message) {
  var err = new Error(message);
  err.status = status;
  return err;
}

async function ask(message, clientId, options) {
  var answer = await askWindows(message, clientId, options);
  return answer && answer.data;
}

/**
 * Asks the Secure Box windows in turn; resolves with { data, clientId, url } of the first that knows.
 * options: { wait: ms for each window (4 s), errors: an array that collects the windows' error replies ({ error, status }) }.
 */
async function askWindows(message, clientId, options) {
  var wait = (options && options.wait) || 4000;
  var clients = await boxWindows();
  // The asking page first, then focused and visible windows: a frozen background tab answers
  // slowly, and downloads (frame navigations) carry no client id of their own.
  var rank = function (c) {
    return (c.id === clientId ? 4 : 0) + (c.focused ? 2 : 0) + (c.visibilityState === 'visible' ? 1 : 0);
  };
  clients.sort(function (a, b) {
    return rank(b) - rank(a);
  });
  for (var i = 0; i < clients.length; i++) {
    var reply = await new Promise(function (resolve) {
      var channel = new MessageChannel();
      var done = function (data) {
        clearTimeout(timer);
        channel.port1.onmessage = null;
        channel.port1.close();
        resolve(data);
      };
      var timer = setTimeout(function () {
        done(null);
      }, wait);
      channel.port1.onmessage = function (e) {
        done(e.data);
      };
      clients[i].postMessage(message, [channel.port2]);
    });
    if (reply && !reply.error) return { data: reply, clientId: clients[i].id, url: clients[i].url };
    if (reply && reply.error && options && options.errors) options.errors.push(reply);
  }
  return null;
}

/**
 * Why no window could help, from their `errors`: what the first that has the file said (its encrypted
 * copy is missing, say). The one asked first is the one that has it; others may have another vault open.
 */
function whyNot(errors) {
  var why = errors.filter(function (e) {
    return e.error !== 'locked';
  })[0];
  return why ? httpError(why.status || 502, why.error) : httpError(403, 'Secure Box is locked.');
}

async function describe(fileId, clientId) {
  var hit = known.get(fileId);
  if (hit) return hit.info;
  var errors = [];
  var before = { app: locks.app, demo: locks.demo };
  var answer = await askWindows({ type: 'unibox-describe', fileId: fileId }, clientId, { errors: errors });
  if (!answer) {
    throw whyNot(errors);
  }
  var info = answer.data;
  info.session = sessionOf(answer.url);
  info.plan = S.plan(info.entry);
  // Good until that window's session locks, even if it locked while the key was being made ready.
  info.lock = before[info.session];
  info.key = await S.importKey(info.entry);
  held(info);
  // Later questions about this file go to the window that knew it (the demo keeps its sample
  // files per window, and downloads arrive without a window of their own).
  info.clientId = answer.clientId;
  remember(fileId, info);
  return info;
}

/**
 * A stream of encrypted bytes [start, end] of the file (from a cloud, just its getReader(): see
 * contentOf). `abort`: ends it. `plays`: a player reads it, in jumps.
 */
async function encrypted(info, start, end, abort, plays) {
  var signal = abort && abort.signal;
  var fileId = held(info).entry.id;
  if (info.source === 'link') return plays ? inPieces(info, start, end, abort) : linkBytes(info, start, end, signal);
  if (info.source === 'page') return pageBytes(info, start, end);
  var started = Date.now();
  var refreshed = false;
  var silent = false; // no answer came once already
  for (var attempt = 0; ; attempt++) {
    var res = null;
    var problem;
    var token = held(info).token;
    try {
      res = await send('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(info.id) + '?alt=media', {
        headers: { Authorization: 'Bearer ' + token, Range: 'bytes=' + start + '-' + end },
        cache: 'no-store',
        credentials: 'omit',
        signal: signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      problem = self.navigator.onLine === false
        ? { status: 503, text: 'You’re offline. Connect to the internet, then try again.' }
        : err && err.silent
          ? { status: 504, again: !silent, text: 'Google Drive didn’t answer in time. Try again.' }
          : { status: 503, again: true, text: 'Secure Box couldn’t reach Google Drive. Check your connection and try again.' };
      silent = silent || problem.status === 504;
    }
    if (res && res.ok) return contentOf(res, start, end);
    if (res) problem = await driveProblem(res);
    if (problem.short) throw S.cutShort(start);
    if (problem.expired && !refreshed) {
      // The access ran out while this file was open (a long video): Secure Box may have a new one.
      refreshed = true;
      var fresh = await ask({ type: 'unibox-describe', fileId: fileId, fresh: true }, info.clientId);
      if (fresh && fresh.token && fresh.token !== token) {
        held(info).token = fresh.token;
        continue;
      }
    }
    // Asked for again, it's looked for anew: a copy that's put back can be another file by its id.
    if (problem.expired || problem.status === 404) drop(fileId, info);
    // A passing failure is tried again for up to half a minute, waiting as long as Drive asks; and
    // at least once more, when it took that long to fail.
    var wait = problem.after ? Math.min(problem.after * 1000, 10000) : Math.min(8000, 1000 * Math.pow(2, attempt));
    if (!problem.again || (attempt && Date.now() - started + wait > 30000)) throw httpError(problem.status, problem.text);
    await new Promise(function (resolve) {
      setTimeout(resolve, wait);
    });
  }
}

/** What `promise` gives, unless it takes longer than SILENCE: it fails then, and `stop` ends what was waited for. */
function inTime(promise, stop) {
  return new Promise(function (resolve, reject) {
    var timer = setTimeout(function () {
      reject(Object.assign(new Error('No answer in time.'), { silent: true }));
      if (stop) stop();
    }, SILENCE);
    var settled = function (settle) {
      return function (value) {
        clearTimeout(timer);
        settle(value);
      };
    };
    promise.then(settled(resolve), settled(reject));
  });
}

/** fetch(), failing (`silent`) when no answer begins in time. */
function send(url, init) {
  var request = new AbortController();
  var stop = function () {
    request.abort();
  };
  if (init.signal && init.signal.aborted) stop();
  else if (init.signal) init.signal.addEventListener('abort', stop);
  return inTime(fetch(url, Object.assign({}, init, { signal: request.signal })), stop);
}

/**
 * Bytes [start, end] of a file out of a cloud's answer for them, to be read in time as well: a
 * stream, or as much of one as a reader needs. (Another stream around the answer would cost time.)
 */
function contentOf(res, start, end) {
  var content = {
    getReader: function () {
      var reader = res.body.getReader();
      return {
        read: function () {
          return inTime(reader.read());
        },
        cancel: function (reason) {
          return reader.cancel(reason);
        },
      };
    },
  };
  return res.status === 200 ? window_(content, start, end - start + 1) : content;
}

/**
 * What a failed answer from Google Drive means, in the words the app uses for it (core/google.js):
 * { status, text, again (worth trying again), after (seconds Drive asked to wait), expired }.
 */
async function driveProblem(res) {
  var body = '';
  try {
    body = await inTime(res.text());
  } catch (err) {
    /* no words came with it */
  }
  var said = '';
  var reason = '';
  try {
    var error = JSON.parse(body).error || {};
    said = error.message || '';
    reason = (error.errors && error.errors[0] && error.errors[0].reason) || '';
  } catch (err) {
    /* not JSON */
  }
  var after = Number(res.headers.get('Retry-After')) || 0;
  if (res.status === 401) return { status: 401, expired: true, text: 'Google Drive access has ended. Reconnect in Secure Box.' };
  if (res.status === 404) return { status: 404, text: 'This file’s encrypted copy is missing from your Google Drive.' };
  if (res.status === 416) return { short: true };
  if (reason === 'dailyLimitExceeded') return { status: 503, text: 'Google Drive has paused Secure Box for now. That’s a limit on Secure Box, not on your account. Try again later.' };
  if (res.status === 429 || /rateLimitExceeded/i.test(reason)) return { status: 503, again: true, after: after, text: 'Google Drive is limiting how often Secure Box can use it right now. Try again in a minute.' };
  if (reason === 'cannotDownloadAbusiveFile') return { status: 403, text: 'Google Drive won’t hand over this file: it flagged it as possibly harmful.' };
  if (res.status === 403 && /^(authError|insufficientPermissions)$/.test(reason)) return { status: 401, expired: true, text: 'Google Drive access has ended. Reconnect in Secure Box.' };
  if (/^insufficient(File|Parent)Permissions$/.test(reason)) return { status: 403, text: 'Google Drive refused Secure Box access to its folder. Check at drive.google.com that your account can still use it.' };
  if (res.status === 408) return { status: 504, again: true, text: 'Google Drive didn’t answer in time. Try again.' };
  if (res.status >= 500 && res.status !== 501) return { status: 503, again: true, after: after, text: 'Google Drive is having problems on its side. Try again in a few minutes.' };
  // Something Secure Box doesn't know of: Google's own words, quoted as theirs.
  return { status: 502, text: 'Google Drive answered with an error: “' + (String(said).trim().replace(/[.!]\s*$/, '') || res.status) + '”. Try again.' };
}

/**
 * Whether a cloud's refusal `res` says the file isn't there: OneDrive answers 404, Dropbox 409 with
 * the reason in its answer.
 */
async function saysMissing(res) {
  var said = '';
  if (res.status === 409) {
    said = await inTime(res.text()).catch(function () {
      return '';
    });
  } else if (res.body) res.body.cancel().catch(function () {});
  return res.status === 404 || /"error_summary":\s*"path\/not_found\b/.test(said);
}

/**
 * Encrypted bytes [start, end] fetched straight from OneDrive or Dropbox in one request, as with
 * Google Drive. info.links lists the addresses to try, best first: { url, token?, arg? (what
 * Dropbox is asked for, in a header: the address then is the same for every file), place? (OneDrive,
 * unless it says) }. One this browser can't reach, or the cloud refuses (an address or token that
 * ran out), is dropped for the next; when none is left the page is asked for new ones once, and
 * after that hands the bytes over itself. When no answer comes, it's asked once more in all.
 * `most`: from OneDrive's own address, no more than so many bytes are asked for; `upTo` of what's
 * returned is the last of them then.
 */
async function linkBytes(info, start, end, signal, most) {
  var refreshed = false;
  var silent = false; // no answer came once already
  for (;;) {
    held(info);
    var link = info.links && info.links[0];
    if (!refreshed && (!link || (link.whole && start))) {
      // New addresses: also when the only one left always sends the whole file, which takes long
      // for a part far into it. (The others run out: OneDrive's after about an hour.)
      refreshed = true;
      var fresh = await ask({ type: 'unibox-describe', fileId: info.entry.id, fresh: true }, info.clientId);
      if (fresh && fresh.source === 'link' && fresh.links && fresh.links.length) info.links = fresh.links;
      continue;
    }
    if (!link) {
      // None works: Secure Box's window reads the file, from now on if that does. If it doesn't
      // either, there's no connection, and the next request looks for addresses again.
      return pageBytes(info, start, end, function () {
        info.source = 'page';
      });
    }
    var piece = most && keepsToParts(link);
    var last = piece ? Math.min(end, start + most - 1) : end;
    var headers = { Range: 'bytes=' + start + '-' + last };
    if (link.token) headers.Authorization = 'Bearer ' + link.token;
    if (link.arg) headers['Dropbox-API-Arg'] = link.arg;
    var res;
    try {
      res = await begin(link, { method: link.arg ? 'POST' : 'GET', headers: headers, cache: 'no-store', credentials: 'omit', signal: signal });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      if (err && err.silent) {
        if (silent) throw httpError(504, (link.place || 'OneDrive') + ' didn’t answer in time. Try again.');
        silent = true;
      }
      dropLink(info, link);
      continue;
    }
    if (res.ok) {
      var content = contentOf(res, start, last);
      if (piece) content.upTo = last;
      return content;
    }
    if (res.status === 416) throw S.cutShort(start); // there's nothing from there on
    if (await saysMissing(res)) {
      drop(info.entry.id, info); // asked for again, it's looked for anew: a copy that's put back can be at another address
      throw httpError(404, 'This file’s encrypted copy is missing from your ' + (link.place || 'OneDrive') + '.');
    }
    dropLink(info, link);
  }
}

/** Whether `link` is OneDrive's own address of a file (the other one always sends the whole file). */
function keepsToParts(link) {
  return Boolean(link && !link.whole && !link.place);
}

/**
 * Encrypted bytes [start, end] of a file that's playing: from OneDrive in pieces (see PIECES), read
 * as they come, ahead of the player; from anywhere else as linkBytes gives them. `leave()` of it:
 * the player reads on elsewhere. It resolves once nothing more comes. `pause(true)`: nobody reads
 * for now, so no further piece is asked for until `pause(false)`.
 */
async function inPieces(info, start, end, abort) {
  var count = 0;
  var missing = 0; // how many bytes are still to come of the piece under way
  var piece = function (from) {
    var size = PIECES[Math.min(count++, PIECES.length - 1)];
    missing = Math.min(size, end - from + 1);
    return linkBytes(info, from, end, abort.signal, size);
  };
  var content = await piece(start);
  if (content.upTo === undefined) return content;
  var got = []; // what came and wasn't read yet
  var waiting = 0; // how many bytes that is
  var rest = null; // the reader of what comes from anywhere else, from where OneDrive's own address ended
  var over = false;
  var failed = null;
  var left = false; // nobody reads on
  var paused = false;
  var wake = nothing; // ends the reader's wait for more
  var room = nothing; // ends the wait until enough was read
  var coming = (async function () {
    for (;;) {
      var reader = content.getReader();
      for (;;) {
        var next = await reader.read();
        if (next.done) break;
        missing -= next.value.length;
        if (left) continue;
        got.push(next.value);
        waiting += next.value.length;
        wake();
      }
      if (missing) return; // it ended too early: whoever reads it finds that out (S.Reader)
      var from = content.upTo + 1;
      while (!left && from <= end && (paused || waiting > HELD)) {
        await new Promise(function (resolve) {
          room = resolve;
        });
      }
      if (left || from > end) return;
      content = await piece(from);
      if (content.upTo !== undefined) continue;
      rest = content.getReader();
      if (left) stopRest();
      return;
    }
  })()
    .catch(function (err) {
      failed = err;
    })
    .then(function () {
      over = true;
      wake();
    });
  var stopRest = function () {
    Promise.resolve(rest.cancel()).catch(nothing);
  };
  var leave = function () {
    left = true;
    got = [];
    waiting = 0;
    if (missing > HURRY) abort.abort();
    if (rest) stopRest();
    wake();
    room();
    return coming;
  };
  return {
    leave: leave,
    pause: function (on) {
      paused = on;
      if (!on) room();
    },
    getReader: function () {
      return {
        read: async function () {
          while (!got.length && !over && !left) {
            await new Promise(function (resolve) {
              wake = resolve;
            });
          }
          if (left) return { done: true };
          if (!got.length) {
            if (rest) return rest.read();
            if (failed) throw failed;
            return { done: true };
          }
          var value = got.shift();
          waiting -= value.length;
          if (waiting <= HELD) room();
          return { done: false, value: value };
        },
        cancel: leave,
      };
    },
  };
}

// Dropbox counts the downloads begun in a second, and answers one too many (a folder of photos, a
// ZIP) without the header a page needs to read that: it looks like a broken connection. So no more
// than BEGIN are begun at once, and one it refused all the same is asked for again soon after. With
// fewer than FEW under way that isn't the reason, and nothing waits.
var BEGIN = 16;
var FEW = 4;
var beginning = 0; // the ones asked for that weren't answered yet
var turns = []; // the ones waiting for that

/** Begins the download at `link`: resolves with the answer, its content still to come. */
async function begin(link, init) {
  if (!link.token || link.place !== 'Dropbox') return send(link.url, init);
  for (var attempt = 1; ; attempt++) {
    if (beginning < BEGIN) beginning++;
    else {
      await new Promise(function (resolve) {
        turns.push(resolve);
      });
    }
    try {
      return await send(link.url, init);
    } catch (err) {
      if ((err && (err.name === 'AbortError' || err.silent)) || attempt === 3 || beginning < FEW || self.navigator.onLine === false) throw err;
    } finally {
      if (turns.length) turns.shift()(); // its place goes to the next
      else beginning--;
    }
    await new Promise(function (resolve) {
      setTimeout(resolve, attempt * (600 + Math.random() * 400));
    });
  }
}

/** `link` doesn't work (any more). Another request for the same file may have found that out already. */
function dropLink(info, link) {
  if (info.links) {
    info.links = info.links.filter(function (other) {
      return other !== link;
    });
  }
}

/**
 * Asks the page for a quicker address of a file that's playing, for the jumps to come: getting one
 * takes a request of its own, so the first request doesn't wait for it.
 */
function askQuicker(info) {
  if (info.source !== 'link' || info.quicker || info.entry.size < 8 * info.plan.chunk) return;
  info.quicker = true;
  ask({ type: 'unibox-link', fileId: info.entry.id }, info.clientId, { wait: 30000 }).then(function (answer) {
    if (answer && answer.link && info.links && info.key) info.links = [answer.link].concat(info.links);
  }, nothing);
}

/**
 * Encrypted bytes [start, end], asked of the Secure Box window a piece at a time as they're read,
 * with up to two pieces fetched ahead. `works()`: the first of them came.
 */
function pageBytes(info, start, end, works) {
  var next = start;
  var stopped = false;
  return new ReadableStream(
    {
      pull: async function (controller) {
        var last = Math.min(end, next + PAGE_PIECE - 1);
        var errors = [];
        var reply = await ask({ type: 'unibox-read', name: held(info).entry.blob, start: next, end: last }, info.clientId, { wait: READ_WAIT, errors: errors });
        if (stopped) return;
        if (!reply || !reply.bytes) throw errors.length ? whyNot(errors) : httpError(503, 'The file couldn’t be read. Try again.');
        var got = reply.bytes.byteLength;
        if (works && next === start && got) works();
        if (got) controller.enqueue(new Uint8Array(reply.bytes));
        // Less than was asked for: the copy ends there (S.Reader says so).
        if (got <= last - next || last === end) controller.close();
        next = last + 1;
      },
      cancel: function () {
        stopped = true;
      },
    },
    { highWaterMark: 2 },
  );
}

/** If Drive ever ignores the Range header, cut the wanted window out of the full stream. */
function window_(stream, skip, length) {
  var reader = stream.getReader();
  return new ReadableStream({
    pull: async function (c) {
      for (;;) {
        var r = await reader.read();
        if (r.done) return c.close();
        var chunk = r.value;
        if (skip) {
          if (chunk.length <= skip) {
            skip -= chunk.length;
            continue;
          }
          chunk = chunk.subarray(skip);
          skip = 0;
        }
        if (chunk.length > length) chunk = chunk.subarray(0, length);
        length -= chunk.length;
        c.enqueue(chunk);
        if (!length) {
          reader.cancel();
          c.close();
        }
        return;
      }
    },
    cancel: function () {
      reader.cancel();
    },
  });
}

/**
 * The next `n` encrypted bytes off `reader`, whose request began at byte `start` of the copy. An
 * error when they don't come says whether asking again may help: `cut`: the connection broke off
 * (unless it's a refusal that says why: pageBytes), and `ended`: the byte where the answer ended.
 */
async function sealedBytes(reader, n, start) {
  try {
    return await reader.read(n);
  } catch (err) {
    err.cut = !err.status;
    if (err.ended !== undefined) err.ended += start;
    throw err;
  }
}

/** The file's header, read: `bytes`, which every chunk is checked against, and what its chunks' nonces start with. */
function takeHeader(info, bytes) {
  info.prefix = S.checkHeader(bytes, held(info).entry);
  info.header = bytes;
}

/** Reads the file's header, if it isn't known yet, and unless a request that brings it along is under way. */
async function header(info) {
  while (!info.prefix) {
    if (info.heading) {
      await info.heading.catch(nothing);
      continue;
    }
    var reading = readHeader(info);
    info.heading = reading;
    try {
      await reading;
    } finally {
      if (info.heading === reading) info.heading = null;
    }
  }
}

async function readHeader(info) {
  var reader = new S.Reader(await encrypted(info, 0, S.HEADER - 1));
  try {
    takeHeader(info, await sealedBytes(reader, S.HEADER, 0));
  } finally {
    reader.cancel();
  }
}

function headersFor(entry, extra) {
  var h = new Headers({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
  Object.keys(extra).forEach(function (k) {
    h.set(k, extra[k]);
  });
  return h;
}

function inlineType(type) {
  // Never let a stored file act as a web page of this site.
  if (/^(text\/html|application\/xhtml\+xml|application\/xml|text\/xml)/i.test(type)) return 'text/plain; charset=utf-8';
  return type || 'application/octet-stream';
}

async function serve(event, url) {
  var fileId = decodeURIComponent(url.pathname.slice(PREFIX.length));
  var info = await describe(fileId, event.clientId);
  var entry = info.entry;
  var p = info.plan;

  if (url.searchParams.get('part') === 'thumb') return thumbnail(info);

  var download = url.searchParams.has('download');
  var size = entry.size;
  var type = download ? entry.type || 'application/octet-stream' : inlineType(entry.type);
  var disposition = (download ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(entry.name);
  var base = { 'Content-Type': type, 'Content-Disposition': disposition, 'Accept-Ranges': 'bytes' };
  if (!download && entry.type !== 'application/pdf') base['Content-Security-Policy'] = "default-src 'none'; sandbox";
  if (size === 0) return new Response(new Uint8Array(0), { headers: headersFor(entry, Object.assign(base, { 'Content-Length': '0' })) });

  var from = 0;
  var to = size - 1;
  var status = 200;
  var range = /^bytes=(\d*)-(\d*)$/.exec((event.request.headers.get('range') || '').trim());
  if (range && (range[1] || range[2])) {
    if (range[1] === '') from = Math.max(0, size - Number(range[2]));
    else {
      from = Number(range[1]);
      if (range[2]) to = Math.min(Number(range[2]), size - 1);
    }
    if (from > to || from >= size) {
      return new Response(null, { status: 416, headers: headersFor(entry, { 'Content-Range': 'bytes */' + size }) });
    }
    status = 206;
    base['Content-Range'] = 'bytes ' + from + '-' + to + '/' + size;
  }
  base['Content-Length'] = String(to - from + 1);

  var played = !download && /^(video|audio)\//.test(entry.type);
  if (played) endsOf(info);
  var told = function (err) {
    tellStopped(info.session, url, err);
  };
  var stream = plainStream(info, from, to, told, played);
  if (played) {
    // The start is on its way: its end comes along, and a quicker address for the jumps after that.
    if (from < p.chunk) fetchEnd(info);
    askQuicker(info);
  }
  var saved = download ? downloadBegins(info.session) : null;
  var body;
  try {
    body = await primed(stream);
  } catch (err) {
    if (saved) saved.over();
    else await tellStopped(info.session, url, err); // first: a player fails as soon as it's answered
    throw err;
  }
  return new Response(saved ? counted(body, saved) : body, { status: status, headers: headersFor(entry, base) });
}

/**
 * The file's thumbnail (a small JPEG), decrypted whole. A lock stops it at once. It's handed over
 * as bytes, not as a Blob: a Blob would stay in the browser's blob storage until this worker
 * collects its garbage.
 */
async function thumbnail(info) {
  var p = info.plan;
  var entry = info.entry;
  if (!p.thumbChunks) throw httpError(404, 'No thumbnail.');
  var abort = new AbortController();
  var run = {
    session: info.session,
    info: info,
    stop: function () {
      forget(info);
      abort.abort();
    },
  };
  live.add(run);
  var reader = null;
  var parts = [];
  try {
    reader = new S.Reader(await encrypted(info, 0, p.contentStart - 1, abort));
    var head = await reader.read(S.HEADER);
    if (!info.prefix) takeHeader(info, head);
    for (var t = 0; t < p.thumbChunks; t++) {
      var len = Math.min(p.chunk, entry.thumbBytes - t * p.chunk);
      var sealed = await reader.read(len + S.TAG);
      parts.push(await S.decryptChunk(keyOf(info), info.prefix, t, t === p.thumbChunks - 1 ? 3 : 2, info.header, sealed));
    }
    var image = parts.length === 1 ? parts.pop() : joined(parts);
    return new Response(image, { headers: headersFor(entry, { 'Content-Type': 'image/jpeg' }) });
  } catch (err) {
    throw abort.signal.aborted ? httpError(403, 'Secure Box is locked.') : err;
  } finally {
    live.delete(run);
    if (reader) reader.cancel();
    parts.forEach(function (part) {
      part.fill(0);
    });
  }
}

/** `parts` in one array. */
function joined(parts) {
  var out = new Uint8Array(
    parts.reduce(function (n, part) {
      return n + part.length;
    }, 0),
  );
  var at = 0;
  parts.forEach(function (part) {
    out.set(part, at);
    at += part.length;
  });
  return out;
}

/**
 * Reads a stream's first piece before replying: a file that can't be read then gets an error
 * reply that says why, instead of a reply that breaks off.
 */
async function primed(stream) {
  var reader = stream.getReader();
  var first = await reader.read();
  return new ReadableStream(
    {
      start: function (controller) {
        if (first.done) controller.close();
        else controller.enqueue(first.value);
      },
      pull: async function (controller) {
        var next = await reader.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel: function (reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 2 },
  );
}

/**
 * Chunks `first` to `last` of a file's content on their way, in one request: { at: the one that
 * comes next, last, busy: the read under way, read(): that chunk, decrypted, stop(elsewhere): it
 * isn't needed any more, as the player reads on elsewhere }. The file's header comes along when it
 * isn't known yet and they start where the content does; else it's read at the same time.
 * `plays`: a player reads them.
 */
function chunksFrom(info, first, last, plays) {
  var p = info.plan;
  var abort = new AbortController();
  var pieces = plays && info.source === 'link' && info.links && keepsToParts(info.links[0]);
  var content = null;
  var along = !info.prefix && !info.heading && first === 0 && p.contentStart <= ALONG;
  var start = along ? 0 : p.contentStart + first * (p.chunk + S.TAG);
  var end = p.contentStart + last * (p.chunk + S.TAG) + S.chunkLength(p, last) - 1;
  var opened = (async function () {
    var heading = along ? null : header(info);
    if (heading) heading.catch(nothing); // it's waited for below
    content = await encrypted(info, start, end, abort, plays);
    var reader = new S.Reader(content);
    try {
      if (along) {
        takeHeader(info, await sealedBytes(reader, S.HEADER, start));
        if (p.contentStart > S.HEADER) await sealedBytes(reader, p.contentStart - S.HEADER, start);
      } else await heading;
    } catch (err) {
      reader.cancel();
      throw err;
    }
    return reader;
  })();
  if (along) info.heading = opened; // whoever needs the header meanwhile waits for this one
  var settled = function () {
    if (info.heading === opened) info.heading = null;
  };
  opened.then(settled, settled);
  var source = {
    first: first,
    at: first,
    last: last,
    busy: null,
    read: function () {
      var i = source.at;
      var reading = (async function () {
        var reader = await opened;
        var sealed = await sealedBytes(reader, S.chunkLength(p, i), start);
        var plain = await S.decryptChunk(keyOf(info), info.prefix, i, i === p.contentChunks - 1 ? 1 : 0, info.header, sealed);
        source.at = i + 1;
        if (i === last) reader.cancel();
        if (plays && info.ends) keep(info.ends, i, plain);
        return plain;
      })();
      var over = function () {
        if (source.busy === reading) source.busy = null;
      };
      source.busy = reading;
      reading.then(over, over);
      return reading;
    },
    stop: function (elsewhere) {
      if (elsewhere && pieces) finish();
      else abort.abort();
      opened.then(function (reader) {
        reader.cancel();
      }, nothing);
    },
  };
  /** Nobody reads it for now (`on`), or somebody does again. */
  source.pause = function (on) {
    opened.then(function () {
      if (content.pause) content.pause(on);
    }, nothing);
  };
  /** The piece under way comes to its end (see PIECES), unless Secure Box locks meanwhile. */
  var finish = function () {
    var run = {
      session: info.session,
      info: info,
      stop: function () {
        abort.abort();
      },
    };
    var over = function () {
      live.delete(run);
    };
    live.add(run);
    opened
      .then(function () {
        return content.leave && content.leave();
      })
      .then(over, over);
  };
  return source;
}

/** The kinds of video and sound whose index can come last. */
var INDEX_LAST = /^(video\/(mp4|quicktime|x-m4v|3gpp2?)|audio\/(mp4|x-m4a|m4a))$/;

/** Fetches the end of a file that's playing along with its start (see FIRST). */
function fetchEnd(info) {
  var ends = info.ends;
  var last = Math.floor((info.entry.size - 1) / info.plan.chunk);
  if (!ends || ends.asked || last < ends.from || !INDEX_LAST.test(info.entry.type)) return;
  ends.asked = true;
  var source = chunksFrom(info, ends.from, last, true);
  var run = {
    session: info.session,
    info: info,
    stop: function () {
      source.stop();
      forget(info);
    },
  };
  live.add(run);
  var line = Promise.resolve();
  var next = function (i) {
    line = line.then(source.read);
    var settled = function () {
      ends.coming.delete(i);
    };
    ends.coming.set(i, line);
    line.then(settled, settled);
  };
  for (var i = ends.from; i <= last; i++) next(i);
  var over = function () {
    live.delete(run);
  };
  line.then(over, over);
}

/**
 * Decrypted bytes [from, to] of a file, fetched and decrypted chunk by chunk as they're read. A
 * connection that breaks off midway is taken up again from there. Locking stops it at once (lockDown).
 * `broken(err)`: it failed after something of it was read. `plays`: a player reads it, in jumps.
 */
function plainStream(info, from, to, broken, plays) {
  var p = info.plan;
  var sp = S.span(p, from, to);
  var index = sp.first;
  var source = null; // the request under way (chunksFrom)
  var origin = info.source;
  var over = false;
  var wake = nothing; // ends a wait
  var run = { session: info.session, info: info, stop: null };
  var rest = function (ms) {
    return new Promise(function (resolve) {
      wake = resolve;
      setTimeout(resolve, ms);
    });
  };

  /** It ends: read to the end, failed, or `elsewhere`: a player reads on in another place, maybe back here soon. */
  var end = function (elsewhere) {
    if (over) return;
    over = true;
    live.delete(run);
    wake();
    if (source && elsewhere && plays && info.ends && maybeAgain(source)) leaveWaiting(info.ends, source);
    else if (source) source.stop(elsewhere);
    source = null;
  };

  /**
   * The request for what isn't here from chunk `i` on: one that waits there, carried on, or a new one
   * (null if all is here, or at the `start` if chunk `i` is: what comes after it can wait).
   */
  var request = function (i, start) {
    var ends = info.ends;
    var here = function (n) {
      return ends && (ends.chunks.has(n) || ends.coming.has(n));
    };
    var first = i;
    while (first <= sp.last && here(first)) first++;
    if (first > sp.last) return null;
    var carried = plays && ends && carriedOn(ends, first);
    if (carried) return carried;
    if (start && first > i) return null;
    var last = sp.last;
    while (last > first && here(last)) last--;
    return chunksFrom(info, first, last, plays);
  };

  /** Chunk `i`, decrypted: the next of the request under way, one that's kept, or the first of a new request. */
  var chunk = async function (i) {
    var waited = false;
    for (;;) {
      if (over) throw httpError(499, 'It stopped.');
      var ends = info.ends;
      if (source && source.at === i && i <= source.last) {
        if (!source.busy) return source.read();
        await source.busy.catch(nothing); // whoever had this request before is still reading: then it's kept
      } else if (ends && ends.chunks.has(i)) return ends.chunks.get(i);
      else if (ends && ends.coming.has(i)) await ends.coming.get(i).catch(nothing);
      else if (!source && i > sp.first && !waited) {
        waited = true;
        await rest(BRIEFLY);
      } else {
        if (source) source.stop();
        source = request(i);
      }
    }
  };

  /**
   * Chunk `i`, also when the connection breaks off, or fails for a while once something was read.
   * An answer that ends too early is asked for again too, but twice at the same place, it's the
   * copy that ends there.
   */
  var surely = async function (i) {
    var since = 0;
    var ended = -1;
    for (var attempt = 0; ; attempt++) {
      try {
        return await chunk(i);
      } catch (err) {
        if (over || !(err.cut || ((err.status === 503 || err.status === 504) && i > sp.first))) throw err;
        if (err.ended !== undefined && err.ended === ended) throw err;
        ended = err.ended;
        since = since || Date.now();
        var wait = Math.min(8000, 500 * Math.pow(2, attempt));
        if (Date.now() - since + wait > RESUME_FOR) throw err.cut ? httpError(503, 'The connection broke off while this file was being read. Check your connection and try again.') : err;
        if (source) source.stop();
        source = null;
        if (origin === 'link') {
          info.source = 'link'; // new addresses, once the connection is back
          info.links = null;
        }
        await rest(wait);
      }
    }
  };

  return new ReadableStream(
    {
      start: function (controller) {
        run.stop = function () {
          end();
          forget(info);
          try {
            controller.error(httpError(403, 'Secure Box is locked.'));
          } catch (err) {
            /* it had ended already */
          }
        };
        live.add(run);
        source = request(index, true);
      },
      pull: async function (controller) {
        try {
          var plain = await surely(index);
          if (over) return;
          var chunkStart = index * p.chunk;
          var a = Math.max(from, chunkStart) - chunkStart;
          var b = Math.min(to + 1, chunkStart + plain.length) - chunkStart;
          if (b > a) controller.enqueue(plain.subarray(a, b));
          index++;
          if (index > sp.last) {
            end();
            controller.close();
          }
        } catch (err) {
          if (over) return; // stopped by a lock, or nobody reads it any more
          end();
          controller.error(err);
          if (broken && index > sp.first) broken(err);
        }
      },
      cancel: function () {
        end(true);
      },
    },
    { highWaterMark: 2 },
  );
}

/**
 * <app>/__unibox/zip/<job>/<name>.zip: several files and folders as one ZIP, built while it
 * downloads. The page lists the paths and file ids (no keys); each file's key is then asked
 * for as usual, so a locked Secure Box stops the download.
 */
async function serveZip(event, url) {
  var jobId = decodeURIComponent(url.pathname.slice(ZIP_PREFIX.length).split('/')[0] || '');
  var answer = await askWindows({ type: 'unibox-zip', jobId: jobId }, event.clientId);
  var job = answer && answer.data;
  if (!job || !Array.isArray(job.entries) || typeof job.name !== 'string') throw httpError(410, 'This download has expired. Start it again in Secure Box.');
  job.entries.forEach(function (entry) {
    Z.checkPath(entry.path, entry.dir);
  });
  var layout = Z.plan(job.entries);
  // The window that started the download knows every file in it.
  var begun = { content: false };
  var parts = zipParts(layout, answer.clientId, begun);
  // It's made up to the first file's first bytes before replying: a ZIP that can't be made gets an
  // error reply that says why, instead of a reply that breaks off (as with a single file, primed() above).
  var first = job.entries.filter(function (entry) {
    return !entry.dir && entry.size > 0;
  })[0];
  var session = sessionOf(answer.url);
  var saved = downloadBegins(session);
  var ready = [];
  try {
    while (first && !begun.content) ready.push((await parts.next()).value);
  } catch (err) {
    saved.over();
    throw err;
  }
  var lock = locks[session];
  var over = false; // you stopped it
  var body = new ReadableStream(
    {
      pull: async function (controller) {
        try {
          if (ready.length) return controller.enqueue(ready.shift());
          var next = await parts.next();
          if (over) return;
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (err) {
          if (over) return;
          controller.error(err);
          if (locks[session] === lock) tellStopped(session, url, err);
        }
      },
      cancel: function () {
        over = true;
        parts.return();
      },
    },
    { highWaterMark: 2 },
  );
  return new Response(counted(body, saved), {
    headers: headersFor(null, {
      'Content-Type': 'application/zip',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(job.name),
      'Content-Length': String(layout.total),
    }),
  });
}

// A ZIP's small files are fetched several at a time, ahead of the one being written, so many small
// files don't each wait their turn on the network: a cloud takes up to a second to begin with each,
// however small. Big ones stream when their turn comes.
var AHEAD = 16; // files fetched ahead at once
var AHEAD_BYTES = 32 * 1024 * 1024; // the most they hold in memory between them
var AHEAD_SMALL = 8 * 1024 * 1024; // bigger files aren't fetched ahead

/** The ZIP, part by part. `begun.content` turns true once the first bytes of a file's content are there. */
async function* zipParts(layout, clientId, begun) {
  var items = layout.items;
  var stop = new AbortController(); // the download stopped: what's fetched ahead stops too
  var ahead = Z.fetchAhead(
    items.map(function (item) {
      return item.dir ? 0 : item.size;
    }),
    function (i) {
      return wholeFile(items[i], clientId, stop.signal);
    },
    { count: AHEAD, budget: AHEAD_BYTES, small: AHEAD_SMALL },
  );
  var crcs = [];
  var item;
  try {
    for (var i = 0; i < items.length; i++) {
      item = items[i];
      yield Z.localHeader(item);
      if (item.dir) {
        crcs.push(0);
        continue;
      }
      var crc = 0;
      if (item.size > 0) {
        var fetched = ahead.take(i);
        if (fetched) {
          var whole = await fetched;
          begun.content = true;
          for (var k = 0; k < whole.pieces.length; k++) yield whole.pieces[k];
          crc = whole.crc;
        } else crc = yield* streamed(item, clientId, begun);
      }
      crcs.push(crc);
      yield Z.dataDescriptor(item, crc);
    }
    yield Z.centralDirectory(layout, crcs);
  } catch (err) {
    var copy = 'Couldn’t make the ZIP: the encrypted copy of “' + (item ? item.path.split('/').pop() : '') + '” is ';
    if (err.status === 404) throw httpError(404, copy + 'missing.');
    if (err.damaged) throw httpError(500, copy + 'damaged. Leave that file out to download the rest.');
    throw err;
  } finally {
    stop.abort();
  }
}

/** A file's decrypted bytes for a ZIP, read while it's written; returns its CRC-32. */
async function* streamed(item, clientId, begun) {
  var info = await describe(item.fileId, clientId);
  if (info.entry.size !== item.size) throw httpError(409, 'A file changed while it was being zipped. Try again.');
  var reader = plainStream(info, 0, item.size - 1).getReader();
  var crc = 0;
  var sent = 0;
  try {
    for (;;) {
      var next = await reader.read();
      if (next.done) break;
      crc = Z.crc32(crc, next.value);
      sent += next.value.length;
      begun.content = true;
      yield next.value;
    }
  } finally {
    reader.cancel().catch(function () {});
  }
  if (sent !== item.size) throw httpError(502, 'A file ended early while it was being zipped.');
  return crc;
}

/** A small file's decrypted bytes for a ZIP, read whole ahead of its turn: { pieces, crc }. */
async function wholeFile(item, clientId, signal) {
  var info = await describe(item.fileId, clientId);
  if (info.entry.size !== item.size) throw httpError(409, 'A file changed while it was being zipped. Try again.');
  var reader = plainStream(info, 0, item.size - 1).getReader();
  var cancel = function () {
    reader.cancel().catch(function () {});
  };
  signal.addEventListener('abort', cancel);
  var pieces = [];
  var crc = 0;
  var got = 0;
  try {
    for (;;) {
      var next = await reader.read();
      if (next.done) break;
      crc = Z.crc32(crc, next.value);
      got += next.value.length;
      pieces.push(next.value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
  if (signal.aborted) throw httpError(499, 'The download stopped.');
  if (got !== item.size) throw httpError(502, 'A file ended early while it was being zipped.');
  return { pieces: pieces, crc: crc };
}
