/**
 * Page side of streaming decryption. Registers sw.js and answers its questions
 * ("which key/token for file X?", and in demo mode "give me these encrypted bytes").
 */
import { trustedScriptUrl } from './trusted.js';
import { PASSING } from './failure.js';

let ready = false;
const zipJobs = new Map(); // id -> { job, expires }: what a ZIP download contains (paths and file ids, no keys)
let downloads = 0; // downloads the worker is serving for this session, as it last said (sw.js announceDownloads)

/** Downloads under way, from any window of this session: known right away, for asking before this page closes. */
export const downloadsUnderWay = () => downloads;

// Locking, or leaving the page with the vault open (cloud.js): a ZIP download not yet started
// isn't wanted any more, and the paths it lists go.
window.addEventListener('secure-box:locking', () => zipJobs.clear());

/**
 * `describe(fileId, { fresh })` -> { entry, source: 'drive'|'link'|'page', token?, id?, links? } or null when
 * locked; `fresh` asks for new addresses when the old ones stopped working.
 * `read(name, start, end)` -> ArrayBuffer: encrypted bytes of the copy stored under `name` (source 'page').
 */
export async function startStreaming({ describe, read }) {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return false;
  navigator.serviceWorker.addEventListener('message', async (event) => {
    const port = event.ports?.[0];
    const msg = event.data;
    if (msg?.type === 'unibox-downloads') {
      downloads = Math.max(0, Number(msg.running) || 0);
      return;
    }
    if (!port || !msg) return;
    try {
      if (msg.type === 'unibox-describe') {
        port.postMessage((await describe(msg.fileId, { fresh: Boolean(msg.fresh) })) || { error: 'locked' });
      } else if (msg.type === 'unibox-zip') {
        const hit = zipJobs.get(msg.jobId);
        port.postMessage(hit && hit.expires > Date.now() ? hit.job : { error: 'expired' });
      } else if (msg.type === 'unibox-read') {
        const bytes = await read(msg.name, msg.start, msg.end);
        port.postMessage({ bytes }, [bytes]);
      }
    } catch (err) {
      // The worker answers with this: 404 for an encrypted copy that's missing, 503 for a failure
      // that passes (the viewer offers Try again then).
      port.postMessage({ error: String(err?.message || err), status: err?.status || (err?.code === 'not-found' ? 404 : PASSING.has(err?.code) ? 503 : 0) });
    }
  });
  try {
    await navigator.serviceWorker.register(trustedScriptUrl('sw.js'), { scope: './' });
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
        setTimeout(resolve, 5000);
      });
    }
  } catch (err) {
    console.warn('Streaming service worker unavailable:', err);
  }
  ready = Boolean(navigator.serviceWorker.controller);
  return ready;
}

export const streamingReady = () => ready;

export function fileUrl(fileId, { thumb = false, download = false } = {}) {
  const query = thumb ? '?part=thumb' : download ? '?download=1' : '';
  return `__unibox/file/${encodeURIComponent(fileId)}${query}`;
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
 * What the streaming worker knows before a lock: how many downloads it's serving for this session
 * (from any of its windows), and how many other windows of this session are open. { downloads, windows }; windows is null
 * when the worker can't tell (none, or no answer within a second).
 */
export function streamsBusy() {
  const worker = navigator.serviceWorker?.controller;
  if (!worker) return Promise.resolve({ downloads: 0, windows: null });
  return new Promise((resolve) => {
    const reply = new MessageChannel();
    const done = (data) => {
      clearTimeout(timer);
      reply.port1.onmessage = null;
      reply.port1.close();
      resolve({ downloads: Number(data?.downloads) || 0, windows: Number.isInteger(data?.windows) ? data.windows : null });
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
