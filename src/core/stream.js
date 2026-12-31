/**
 * Page side of streaming decryption. Registers sw.js and answers its questions
 * ("which key/token for file X?", and in demo mode "give me these encrypted bytes").
 */
import { trustedScriptUrl } from './trusted.js';
import { PASSING } from './failure.js';

let ready = false;
const zipJobs = new Map(); // id -> { job, expires }: what a ZIP download contains (paths and file ids, no keys)
let downloads = 0; // downloads the worker is serving for this session, as it last said (sw.js announceDownloads)
const stopped = new Map(); // a file's address -> what to do when it breaks off (whenStopped)
const RECENT = 15_000;
const stops = new Map(); // address -> { why, status, at }: files that broke off midway a moment ago, as the worker said

/** Downloads under way, from any window of this session: known right away, for asking before this page closes. */
export const downloadsUnderWay = () => downloads;

// Locking, or leaving the page with the vault open (cloud.js): a ZIP download not yet started
// isn't wanted any more, and the paths it lists go.
window.addEventListener('secure-box:locking', () => zipJobs.clear());

/**
 * `describe(fileId, { fresh })` -> { entry, source: 'drive'|'link'|'page', token?, id?, links? } or null when
 * locked; `fresh` asks for new addresses when the old ones stopped working.
 * `read(name, start, end)` -> ArrayBuffer: encrypted bytes of the copy stored under `name` (source 'page'), or null when locked.
 * `quicker(fileId)` -> { url, ... }: an address that answers sooner than those describe() gave, for a
 * file that's playing, or null where there's none (sw.js, askQuicker).
 */
export async function startStreaming({ describe, read, quicker }) {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return false;
  navigator.serviceWorker.addEventListener('message', async (event) => {
    const port = event.ports?.[0];
    const msg = event.data;
    if (msg?.type === 'unibox-downloads') {
      downloads = Math.max(0, Number(msg.running) || 0);
      return;
    }
    if (msg?.type === 'unibox-stopped') {
      const stop = { why: String(msg.why || ''), status: Number(msg.status) || 0, at: Date.now() };
      for (const [url, { at }] of stops) if (stop.at - at > RECENT) stops.delete(url);
      stops.set(msg.url, stop);
      stopped.get(msg.url)?.(stop.why, stop.status);
      return;
    }
    if (!port || !msg) return;
    try {
      if (msg.type === 'unibox-describe') {
        port.postMessage((await describe(msg.fileId, { fresh: Boolean(msg.fresh) })) || { error: 'locked' });
      } else if (msg.type === 'unibox-link') {
        port.postMessage({ link: await quicker(msg.fileId) });
      } else if (msg.type === 'unibox-zip') {
        const hit = zipJobs.get(msg.jobId);
        port.postMessage(hit && hit.expires > Date.now() ? hit.job : { error: 'expired' });
      } else if (msg.type === 'unibox-read') {
        const bytes = await read(msg.name, msg.start, msg.end);
        if (bytes) port.postMessage({ bytes }, [bytes]);
        else port.postMessage({ error: 'locked' });
      }
    } catch (err) {
      // The worker answers with this: 404 for an encrypted copy that's missing, 503 for a failure
      // that passes (the viewer offers Try again then).
      port.postMessage({ error: String(err?.message || err), status: err?.status || (err?.code === 'not-found' ? 404 : PASSING.has(err?.code) ? 503 : 0) });
    }
  });
  try {
    const registration = await navigator.serviceWorker.register(trustedScriptUrl('sw.js'), { scope: './' });
    handOver(registration);
    if (!navigator.serviceWorker.controller) {
      // The first visit, or a page opened past the worker (Shift+Reload): that one asks it to serve this page too.
      registration.active?.postMessage({ type: 'unibox-claim' });
      await new Promise((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
        setTimeout(resolve, 5000);
      });
    }
    // A new version took over: whether it answers this window too is found out before a file is opened.
    navigator.serviceWorker.addEventListener('controllerchange', () => reviving || askWorker(fileUrl('-')).catch(() => {}));
  } catch (err) {
    console.warn('Streaming service worker unavailable:', err);
  }
  ready = Boolean(navigator.serviceWorker.controller);
  return ready;
}

export const streamingReady = () => ready;

/**
 * A new version of the worker waits until the one in charge has nothing under way in any window,
 * then takes over. A browser would give that one five minutes, and cut off a video or a download
 * that takes longer; Chrome would leave the open windows without a worker after that.
 */
function handOver(registration) {
  let timer = 0;
  const ready = async () => {
    clearTimeout(timer);
    if (!registration.waiting) return;
    const { downloads: running, windows, streams } = await streamsBusy(registration.active);
    // An earlier version tells only of downloads: then it's once no other window is open, and nothing plays in this one.
    const idle = streams === null ? !running && windows === 0 && !document.querySelector('video, audio') : streams === 0;
    if (idle) registration.waiting?.postMessage({ type: 'unibox-take-over' });
    else timer = setTimeout(ready, 30_000);
  };
  registration.addEventListener('updatefound', () => {
    const worker = registration.installing;
    worker?.addEventListener('statechange', () => worker.state === 'installed' && ready());
  });
  ready();
}

export function fileUrl(fileId, { thumb = false, download = false } = {}) {
  const query = thumb ? '?part=thumb' : download ? '?download=1' : '';
  return `__unibox/file/${encodeURIComponent(fileId)}${query}`;
}

/** Whether the worker itself answered, rather than the site's host, which has nothing at such an address. */
const fromWorker = (res) => res.ok || /^text\/plain\b/.test(res.headers.get('Content-Type') || '');
let reviving = null;

/**
 * Asks the worker for `url` (fileUrl), like fetch(). Chrome can leave a window without its worker
 * (see handOver) and ask the site's host instead: then the worker is brought back, `revived()` is
 * called, and it's asked again.
 */
export async function askWorker(url, init, revived = () => {}) {
  let res = await fetch(url, init);
  if (!fromWorker(res)) {
    // One window at a time: the next one finds it back.
    reviving ??= (navigator.locks ? navigator.locks.request('secure-box-worker', revive) : revive()).finally(() => (reviving = null));
    await reviving;
    revived();
    res = await fetch(url, init);
  }
  if (!fromWorker(res)) throw new Error('This tab can’t read files any more. Reload the page, then try again.');
  return res;
}

/** Starts the worker anew, under another address: with the same one, the browser finds nothing to do. */
async function revive() {
  if (fromWorker(await fetch(fileUrl('-'), { cache: 'no-store' }))) return; // another window has had it brought back
  const { serviceWorker } = navigator;
  const taken = new Promise((resolve) => {
    serviceWorker.addEventListener('controllerchange', resolve, { once: true });
    setTimeout(resolve, 5000);
  });
  const now = (await serviceWorker.getRegistration())?.active?.scriptURL || '';
  await serviceWorker.register(trustedScriptUrl(now.endsWith('?again') ? 'sw.js?anew' : 'sw.js?again'), { scope: './' });
  await taken;
}

/**
 * A download URL for one ZIP of `job` = { name, entries: [{ path, dir?, size, mtime, fileId }] }.
 * The worker asks for the job when the download starts; it is forgotten after two minutes.
 */
export function zipUrl(job) {
  const now = Date.now();
  for (const [id, hit] of zipJobs) if (hit.expires <= now) zipJobs.delete(id);
  const id = crypto.randomUUID();
  zipJobs.set(id, { job, expires: now + 120_000 });
  return `__unibox/zip/${id}/${encodeURIComponent(job.name)}`;
}

/**
 * `run(why, status)` when what's read at `url` (fileUrl, zipUrl) breaks off midway, or can't be
 * read at all: of a download, or a file in the browser's own viewer, the browser doesn't say why.
 * Returns what ends that.
 */
export function whenStopped(url, run) {
  const { href } = new URL(url, document.baseURI);
  stopped.set(href, run);
  return () => {
    if (stopped.get(href) === run) stopped.delete(href);
  };
}

/**
 * Why the file at `url` broke off midway just now ({ why, status }), or null when nothing says it
 * did: a player or a picture only knows that it can't go on, often a moment before the worker's word comes.
 */
export async function whyStopped(url, wait = 500) {
  const { href } = new URL(url, document.baseURI);
  for (const from = Date.now(); ; ) {
    const stop = stops.get(href);
    if (stop && Date.now() - stop.at < RECENT) return stop;
    if (Date.now() - from >= wait) return null;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * What the streaming worker knows before a lock: how many downloads it's serving for this session
 * (from any of its windows), how many other windows of this session are open, and how much it's
 * reading for any window. { downloads, windows, streams }; those last two are null when it can't
 * tell (there's none, it's an earlier version, or it didn't answer within a second).
 */
export function streamsBusy(worker = navigator.serviceWorker?.controller) {
  if (!worker) return Promise.resolve({ downloads: 0, windows: null, streams: null });
  return new Promise((resolve) => {
    const reply = new MessageChannel();
    const done = (data) => {
      clearTimeout(timer);
      reply.port1.onmessage = null;
      reply.port1.close();
      const count = (n) => (Number.isInteger(n) ? n : null);
      resolve({ downloads: Number(data?.downloads) || 0, windows: count(data?.windows), streams: count(data?.streams) });
    };
    const timer = setTimeout(() => done(null), 1000);
    reply.port1.onmessage = (event) => done(event.data);
    worker.postMessage({ type: 'unibox-busy' }, [reply.port2]);
  });
}

/** Drops every key and token the service worker may still hold. */
export function forgetStreams() {
  zipJobs.clear();
  navigator.serviceWorker?.controller?.postMessage({ type: 'unibox-forget' });
}

/**
 * Locking: the service worker drops every key and token of this session at once, and stops what
 * it's decrypting for it (playback, downloads). Resolves once it's told.
 */
export async function lockStreams() {
  const message = { type: 'unibox-lock' };
  const worker = navigator.serviceWorker?.controller;
  if (worker) return worker.postMessage(message);
  // A page the worker doesn't control (opened with Shift+Reload, say) may still have answered it.
  try {
    (await navigator.serviceWorker?.getRegistration())?.active?.postMessage(message);
  } catch {
    /* no worker: nothing to tell */
  }
}
