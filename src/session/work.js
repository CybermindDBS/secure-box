/**
 * Work under way in this window that a lock would cut short, besides the work that keeps its own
 * state (uploads, a move, this device's backups, Encrypt & decrypt): files decrypted here for a
 * download (when the streaming worker isn't running), passwords being exported or imported, items
 * being saved or deleted, and files just chosen while the cloud is asked whether they fit.
 * Auto-lock waits for it, and Lock asks first (cloud.js workHere).
 *
 * Like a download in the streaming worker, work that has made no progress for two minutes (stuck,
 * or waiting for an answer) stops counting: nothing keeps Secure Box unlocked for ever. The time
 * is the page's own clock (performance.now), which a change of the computer's clock doesn't move.
 */
const STALLED = 120_000;
const under = new Set(); // { kind, n, what, at }

/**
 * Runs `job(moved)` counted as `n` of `kind` under way ('download', 'export', 'import', 'save',
 * 'delete' or 'add') until it's done; `moved()` notes that it made progress. `what` says which (workWhat).
 */
export async function doing(kind, job, n = 1, what = '') {
  const work = { kind, n, what, at: performance.now() };
  under.add(work);
  try {
    return await job(() => {
      work.at = performance.now();
    });
  } finally {
    under.delete(work);
  }
}

/** How many of `kind` are under way and making progress. */
export function workCount(kind) {
  const now = performance.now();
  let n = 0;
  for (const work of under) if (work.kind === kind && now - work.at < STALLED) n += work.n;
  return n;
}

/** Which of `kind` are under way and making progress: the `what` each was started with. */
export function workWhat(kind) {
  const now = performance.now();
  const found = [];
  for (const work of under) if (work.kind === kind && now - work.at < STALLED && work.what) found.push(work.what);
  return found;
}
