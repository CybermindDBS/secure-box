/*
 * Secure Box service worker: a private, in-browser "server" for encrypted files.
 *
 * Requests to <app>/__unibox/file/<id> are answered by fetching the encrypted bytes (straight
 * from Google Drive, OneDrive or Dropbox with HTTP Range requests, or a piece at a time from the
 * Secure Box page for a vault on this device) and decrypting chunk by chunk as they stream in, so
 * videos can seek and nothing is downloaded in full. Responses are marked no-store and
 * nothing is ever written to Cache Storage, IndexedDB or disk by this worker.
 * File keys and the cloud's token are asked from the open Secure Box tab when needed and kept in
 * memory for a minute (or for as long as a file they're for is still being read). When Secure Box
 * locks they're dropped at once, and whatever is still being decrypted for it (playback, a
 * download, a thumbnail) stops.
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

self.addEventListener('install', function () {
  self.skipWaiting();
});
self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});
self.addEventListener('message', function (event) {
  var type = event.data && event.data.type;
  if (type === 'unibox-forget') known.clear();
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
 */
async function answerBusy(asker, port) {
  var session = sessionOf(asker && asker.url);
  var clients = await boxWindows();
  var windows = clients.filter(function (c) {
    return (!asker || c.id !== asker.id) && sessionOf(c.url) === session;
  }).length;
  port.postMessage({ downloads: downloadsRunning(session), windows: windows });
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

/** Lets go of what `info` holds: the file's key and entry (its name), the cloud's token and addresses. */
function forget(info) {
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
  if (old) clearTimeout(old.timer);
  var hit = { info: info, timer: 0 };
  hit.timer = setTimeout(function () {
    if (known.get(fileId) === hit) known.delete(fileId);
  }, KEEP);
  known.set(fileId, hit);
}

/** Stops keeping `info` (it no longer works), unless something newer is kept for its file already. */
function drop(fileId, info) {
  var hit = known.get(fileId);
  if (hit && hit.info === info) {
    clearTimeout(hit.timer);
    known.delete(fileId);
  }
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

/** `stream`, counted as a download of `session` for as long as it runs. */
function counted(stream, session) {
  var reader = stream.getReader();
  var record = { session: session, at: Date.now() };
  downloads.add(record);
  announceDownloads();
  var finish = function () {
    if (downloads.delete(record)) announceDownloads();
  };
  return new ReadableStream(
    {
      pull: async function (controller) {
        try {
          var next = await reader.read();
          record.at = Date.now();
          if (next.done) {
            finish();
            controller.close();
          } else controller.enqueue(next.value);
        } catch (err) {
          finish();
          controller.error(err);
        }
      },
      cancel: function (reason) {
        finish();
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

async function describe(fileId, clientId) {
  var hit = known.get(fileId);
  if (hit) return hit.info;
  var errors = [];
  var before = { app: locks.app, demo: locks.demo };
  var answer = await askWindows({ type: 'unibox-describe', fileId: fileId }, clientId, { errors: errors });
  if (!answer) {
    // A window that has the file but can't reach it says why (its encrypted copy is missing, say).
    var why = errors.filter(function (e) {
      return e.error !== 'locked';
    })[0];
    throw why ? httpError(why.status || 502, why.error) : httpError(403, 'Secure Box is locked.');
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

/** A stream of encrypted bytes [start, end] of the file. */
async function encrypted(info, start, end, signal) {
  var fileId = held(info).entry.id;
  if (info.source === 'link') return linkBytes(info, start, end, signal);
  if (info.source === 'page') return pageBytes(info, start, end);
  var started = Date.now();
  for (var attempt = 0; ; attempt++) {
    var res = null;
    var problem;
    try {
      res = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(info.id) + '?alt=media', {
        headers: { Authorization: 'Bearer ' + held(info).token, Range: 'bytes=' + start + '-' + end },
        cache: 'no-store',
        credentials: 'omit',
        signal: signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      problem = self.navigator.onLine === false
        ? { status: 503, text: 'You’re offline. Connect to the internet, then try again.' }
        : { status: 503, again: true, text: 'Secure Box couldn’t reach Google Drive. Check your connection and try again.' };
    }
    if (res && res.ok) return res.status === 200 ? window_(res.body, start, end - start + 1) : res.body;
    if (res) problem = await driveProblem(res);
    if (problem.expired) drop(fileId, info);
    // A passing failure is tried again for up to half a minute, waiting as long as Drive asks.
    var wait = problem.after ? Math.min(problem.after * 1000, 10000) : Math.min(8000, 1000 * Math.pow(2, attempt));
    if (!problem.again || Date.now() - started + wait > 30000) throw httpError(problem.status, problem.text);
    await new Promise(function (resolve) {
      setTimeout(resolve, wait);
    });
  }
}

/**
 * What a failed answer from Google Drive means, in the words the app uses for it (core/google.js):
 * { status, text, again (worth trying again), after (seconds Drive asked to wait), expired }.
 */
async function driveProblem(res) {
  var body = '';
  try {
    body = await res.text();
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
  if (reason === 'dailyLimitExceeded') return { status: 503, text: 'Google Drive has paused Secure Box for now. That’s a limit on Secure Box, not on your account. Try again later.' };
  if (res.status === 429 || /rateLimitExceeded/i.test(reason)) return { status: 503, again: true, after: after, text: 'Google Drive is limiting how often Secure Box can use it right now. Try again in a minute.' };
  if (reason === 'cannotDownloadAbusiveFile') return { status: 403, text: 'Google Drive won’t hand over this file: it flagged it as possibly harmful.' };
  if (res.status === 403 && /^(authError|insufficientPermissions)$/.test(reason)) return { status: 401, expired: true, text: 'Google Drive access has ended. Reconnect in Secure Box.' };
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
    said = await res.text().catch(function () {
      return '';
    });
  } else if (res.body) res.body.cancel().catch(function () {});
  return res.status === 404 || /"error_summary":\s*"path\/not_found\b/.test(said);
}

/**
 * Encrypted bytes [start, end] fetched straight from OneDrive or Dropbox in one request, as with
 * Google Drive. info.links lists the addresses to try, best first: { url, token?, place? (OneDrive,
 * unless it says) }. One this browser can't reach, or the cloud refuses (an address or token that
 * ran out), is dropped for the next; when none is left the page is asked for new ones once, and
 * after that hands the bytes over itself.
 */
async function linkBytes(info, start, end, signal) {
  var refreshed = false;
  for (;;) {
    held(info);
    if (!info.links || !info.links.length) {
      if (!refreshed) {
        refreshed = true;
        var fresh = await ask({ type: 'unibox-describe', fileId: info.entry.id, fresh: true }, info.clientId);
        if (fresh && fresh.source === 'link' && fresh.links && fresh.links.length) {
          info.links = fresh.links;
          continue;
        }
      }
      info.source = 'page';
      return pageBytes(info, start, end);
    }
    var link = info.links[0];
    var headers = { Range: 'bytes=' + start + '-' + end };
    if (link.token) headers.Authorization = 'Bearer ' + link.token;
    var res;
    try {
      res = await fetch(link.url, { headers: headers, cache: 'no-store', credentials: 'omit', signal: signal });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      info.links.shift();
      continue;
    }
    if (res.ok) return res.status === 200 ? window_(res.body, start, end - start + 1) : res.body;
    if (await saysMissing(res)) throw httpError(404, 'This file’s encrypted copy is missing from your ' + (link.place || 'OneDrive') + '.');
    info.links.shift();
  }
}

/**
 * Encrypted bytes [start, end], asked of the Secure Box window a piece at a time as they're read,
 * with up to two pieces fetched ahead.
 */
function pageBytes(info, start, end) {
  var next = start;
  var stopped = false;
  return new ReadableStream(
    {
      pull: async function (controller) {
        var last = Math.min(end, next + PAGE_PIECE - 1);
        var errors = [];
        var reply = await ask({ type: 'unibox-read', name: held(info).entry.blob, start: next, end: last }, info.clientId, { wait: READ_WAIT, errors: errors });
        if (stopped) return;
        if (!reply || !reply.bytes || reply.bytes.byteLength !== last - next + 1) {
          var why = errors.pop();
          throw httpError((why && why.status) || 502, (why && why.error) || 'Could not read the file.');
        }
        controller.enqueue(new Uint8Array(reply.bytes));
        next = last + 1;
        if (next > end) controller.close();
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

/** Reads the file's header, if it isn't known yet; with `anew`, in any case: can the file still be read? */
async function header(info, anew) {
  if (info.prefix && !anew) return;
  var reader = new S.Reader(await encrypted(info, 0, S.HEADER - 1));
  var bytes = await reader.read(S.HEADER);
  reader.cancel();
  info.prefix = S.checkHeader(bytes, held(info).entry);
  info.header = bytes;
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

  await header(info);
  var body = await primed(plainStream(info, from, to));
  return new Response(download ? counted(body, info.session) : body, { status: status, headers: headersFor(entry, base) });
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
    stop: function () {
      forget(info);
      abort.abort();
    },
  };
  live.add(run);
  var reader = null;
  var parts = [];
  try {
    reader = new S.Reader(await encrypted(info, 0, p.contentStart - 1, abort.signal));
    var head = await reader.read(S.HEADER);
    if (!info.prefix) {
      info.prefix = S.checkHeader(head, held(info).entry);
      info.header = head;
    }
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
 * Decrypted bytes [from, to] of a file, fetched and decrypted chunk by chunk as they're read.
 * Locking stops it at once (lockDown).
 */
function plainStream(info, from, to) {
  var p = info.plan;
  var sp = S.span(p, from, to);
  var abort = new AbortController();
  var reader = null;
  var index = sp.first;
  var run = { session: info.session, stop: null };
  var end = function () {
    live.delete(run);
    abort.abort();
    if (reader) reader.cancel();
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
      },
      pull: async function (controller) {
        try {
          if (!reader) reader = new S.Reader(await encrypted(info, sp.start, sp.end, abort.signal));
          var sealed = await reader.read(S.chunkLength(p, index));
          var plain = await S.decryptChunk(keyOf(info), info.prefix, index, index === p.contentChunks - 1 ? 1 : 0, info.header, sealed);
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
          end();
          try {
            controller.error(err);
          } catch (ended) {
            /* stopped by a lock already */
          }
        }
      },
      cancel: end,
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
  // The first file's header is read before replying: a ZIP that can't be made gets an error reply
  // that says why, instead of a reply that breaks off (as with a single file, primed() above).
  var first = job.entries.filter(function (entry) {
    return !entry.dir && entry.size > 0;
  })[0];
  if (first) {
    try {
      await header(await describe(first.fileId, answer.clientId), true);
    } catch (err) {
      if (err.status !== 404) throw err;
      throw httpError(404, 'Couldn’t make the ZIP: the encrypted copy of “' + first.path.split('/').pop() + '” is missing.');
    }
  }
  // The window that started the download knows every file in it.
  var parts = zipParts(layout, answer.clientId);
  var body = new ReadableStream(
    {
      pull: async function (controller) {
        try {
          var next = await parts.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (err) {
          controller.error(err);
        }
      },
      cancel: function () {
        parts.return();
      },
    },
    { highWaterMark: 2 },
  );
  return new Response(counted(body, sessionOf(answer.url)), {
    headers: headersFor(null, {
      'Content-Type': 'application/zip',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(job.name),
      'Content-Length': String(layout.total),
    }),
  });
}

// A ZIP's small files are fetched a few at a time, ahead of the one being written, so many small
// files don't each wait their turn on the network. Big ones stream when their turn comes.
var AHEAD = 4; // files fetched ahead at once
var AHEAD_BYTES = 32 * 1024 * 1024; // the most they hold in memory between them
var AHEAD_SMALL = 8 * 1024 * 1024; // bigger files aren't fetched ahead

async function* zipParts(layout, clientId) {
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
  try {
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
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
          for (var k = 0; k < whole.pieces.length; k++) yield whole.pieces[k];
          crc = whole.crc;
        } else crc = yield* streamed(item, clientId);
      }
      crcs.push(crc);
      yield Z.dataDescriptor(item, crc);
    }
    yield Z.centralDirectory(layout, crcs);
  } finally {
    stop.abort();
  }
}

/** A file's decrypted bytes for a ZIP, read while it's written; returns its CRC-32. */
async function* streamed(item, clientId) {
  var info = await describe(item.fileId, clientId);
  if (info.entry.size !== item.size) throw httpError(409, 'A file changed while it was being zipped. Try again.');
  await header(info);
  var reader = plainStream(info, 0, item.size - 1).getReader();
  var crc = 0;
  var sent = 0;
  try {
    for (;;) {
      var next = await reader.read();
      if (next.done) break;
      crc = Z.crc32(crc, next.value);
      sent += next.value.length;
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
  await header(info);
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
