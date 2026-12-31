/**
 * Trying again after a passing failure (offline for a moment, the cloud busy or failing on its
 * side, or asking to slow down), and not waiting for ever for an answer that doesn't come.
 */
import { PASSING, isOffline } from './failure.js';

/** Whether `err` is worth trying again: a network failure, no answer, "too many requests" or a server error. */
export function transient(err) {
  if (!err || err.name === 'AbortError') return false;
  if (PASSING.has(err.code)) return true;
  const status = Number(err.status) || 0;
  return status === 408 || status === 429 || (status >= 500 && status !== 501 && status !== 507);
}

/**
 * How long to wait before attempt `attempt + 1`: growing, with a little jitter, at most 30 s; or
 * as long as the cloud asked (Retry-After), within the same limit.
 */
export function backoff(attempt, retryAfterSeconds = 0) {
  if (retryAfterSeconds > 0) return Math.min(30_000, retryAfterSeconds * 1000);
  return Math.min(30_000, 1000 * 2 ** attempt + Math.random() * 400);
}

/** Retry-After of a response, in seconds (a number of seconds, or a date), or 0. */
export function retryAfterOf(res) {
  const value = res?.headers?.get?.('Retry-After');
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, (at - Date.now()) / 1000) : 0;
}

/** Waits `ms`, or rejects with an AbortError as soon as `signal` aborts. */
export function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Stopped.', 'AbortError'));
      return;
    }
    const stop = () => {
      clearTimeout(timer);
      reject(new DOMException('Stopped.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** How long trying again goes on after a passing failure: about a minute. */
export const RETRY_FOR = 60_000;
/** How long a request may go without an answer starting. */
export const SMALL_REQUEST = 30_000;
/** How long an answer may stop arriving part-way. */
export const IDLE_LIMIT = 30_000;
export const MAX_PIECE_ATTEMPTS = 6;

/** How long a request sending `bytes` may take: a minute, and more for a slow connection (16 KB/s). */
export const timeFor = (bytes = 0, base = 60_000) => base + Math.ceil((Number(bytes) || 0) / 16_000) * 1000;

/**
 * Runs `attempt()` again after a passing failure that `again(err)` accepts, waiting longer each
 * time (or as long as the cloud asked: err.retryAfter), for about a minute; and at least once
 * more, when the first try alone took that long to fail (no answer at all). Not while the browser
 * is offline: waiting a few seconds doesn't help then, and whoever asked waits for the connection
 * instead (a change is saved by itself when it's back, an upload goes on).
 */
export async function retrying(attempt, { again = transient, signal, budget = RETRY_FOR } = {}) {
  const started = Date.now();
  for (let n = 0; ; n++) {
    try {
      return await attempt(n);
    } catch (err) {
      if (signal?.aborted || !again(err) || isOffline(err)) throw err;
      const ms = backoff(n, err.retryAfter);
      if (n && Date.now() - started + ms > budget) throw err;
      await wait(ms, signal);
    }
  }
}

/**
 * All the bytes a stream brings. When it fails, what it failed with comes through: read by way of
 * `new Response(stream)`, or as a Response made around it, Chrome fails with a "Failed to fetch"
 * of its own instead, so nobody knows any more that it's worth trying again, or why it was stopped.
 */
export async function readAll(stream) {
  if (!stream) return new Uint8Array(0); // an answer with nothing in it
  const reader = stream.getReader();
  const parts = [];
  let length = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    parts.push(next.value);
    length += next.value.length;
  }
  const all = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

/**
 * A file that ends before the part of it that was asked for (416): it's read as one with nothing
 * there, so that whoever needs those bytes finds the file cut short, instead of a failed request.
 */
export function nothingThere(err) {
  if (err?.status !== 416) throw err;
  return new Response(new Uint8Array(0));
}

/** Statuses whose response can't have a body. */
const NO_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * A copy of `body` that fails with `fail('timeout')` when nothing arrives for `idle` ms (and
 * stops the request with `abort()`), and with `fail('network')` when the connection breaks.
 * `done()` once it's over, however it ends.
 */
function watched(body, { idle, fail, abort, done }) {
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      let timer = 0;
      let late = false;
      try {
        const next = reader.read();
        const result = await new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            late = true;
            abort();
            reject(fail('timeout'));
          }, idle);
          next.then(resolve, reject);
        });
        if (result.done) {
          done();
          controller.close();
        } else controller.enqueue(result.value);
      } catch (err) {
        done();
        controller.error(late || err?.name === 'AbortError' ? err : fail('network', err));
      } finally {
        clearTimeout(timer);
      }
    },
    cancel(reason) {
      done();
      return reader.cancel(reason);
    },
  });
}

/**
 * `res`, whose json() fails with `fail('network')` when it isn't JSON: the cloud's own answer always
 * is, so something in between gave this one (a Wi-Fi's sign-in page, a filter), or it isn't whole.
 */
const spoken = (res, fail) =>
  Object.assign(res, {
    json: async () => {
      try {
        return await Response.prototype.json.call(res);
      } catch (err) {
        throw err instanceof SyntaxError ? fail('network', err) : err;
      }
    },
  });

/**
 * fetch(), within time limits: the answer must start within `timeout` ms, and never stop arriving
 * for `idle` ms. Its body is read in full before it resolves, unless `stream` (then it's read
 * as it arrives, within the same limit). A request that can't be made, or breaks off, fails with
 * `fail('network', err)`; one with no answer in time with `fail('timeout')`. An abort of
 * `init.signal` is an AbortError, as with fetch().
 */
export async function fetchWithin(url, init = {}, { timeout = SMALL_REQUEST, idle = IDLE_LIMIT, stream = false, fail }) {
  const caller = init.signal;
  const controller = new AbortController();
  const stop = () => controller.abort(caller.reason);
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    controller.abort(new DOMException('No answer in time.', 'TimeoutError'));
  }, timeout);
  if (caller?.aborted) controller.abort(caller.reason);
  else caller?.addEventListener('abort', stop, { once: true });
  const done = () => caller?.removeEventListener('abort', stop);
  let res;
  try {
    res = await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    done();
    if (late) throw fail('timeout');
    if (err?.name === 'AbortError' || caller?.aborted) throw err;
    throw fail('network', err);
  } finally {
    clearTimeout(timer);
  }
  if (!res.body || NO_BODY.has(res.status) || typeof res.body.getReader !== 'function') {
    done();
    return spoken(res, fail);
  }
  const body = watched(res.body, { idle, fail, abort: () => controller.abort(), done });
  const copy = (content) => {
    const out = new Response(content, { status: res.status, statusText: res.statusText, headers: res.headers });
    Object.defineProperty(out, 'url', { value: res.url }); // where a redirect led
    return spoken(out, fail);
  };
  return copy(stream ? body : await readAll(body));
}

/** Resolves once the browser is online (at once if it is); rejects with an AbortError when `signal` aborts. */
export function untilOnline(signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Stopped.', 'AbortError'));
      return;
    }
    if (navigator.onLine !== false) {
      resolve();
      return;
    }
    const done = () => {
      window.removeEventListener('online', done);
      signal?.removeEventListener('abort', stop);
      resolve();
    };
    const stop = () => {
      window.removeEventListener('online', done);
      reject(new DOMException('Stopped.', 'AbortError'));
    };
    window.addEventListener('online', done);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/**
 * A piece of an upload failed because the browser is offline: waits for the connection, telling
 * `onWait` (true, then false: files.js shows the upload as waiting, and it doesn't keep the vault
 * unlocked meanwhile), and resolves true; the upload then goes on from where it stopped. Without
 * `onWait`, or for any other failure, resolves false at once.
 */
export async function waitForConnection(err, signal, onWait) {
  if (!onWait || !isOffline(err)) return false;
  onWait(true);
  try {
    await untilOnline(signal);
  } finally {
    onWait(false);
  }
  return true;
}

/**
 * An upload given up on its way can still arrive, and then nothing knows of it. `clear()` deletes
 * it, and fails while it isn't there: it's tried after each of `pauses` (ms), until it's done.
 */
export async function clearLate(clear, pauses = [0, 3000, 12_000]) {
  for (const pause of pauses) {
    if (pause) await new Promise((resolve) => setTimeout(resolve, pause)?.unref?.());
    if (await clear().then(() => true, () => false)) return;
  }
}
