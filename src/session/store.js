/**
 * The session's state, shared by the session modules (which change it) and the React components
 * (which show it). Components subscribe and read; they never change it themselves.
 *
 * Fields are replaced, not changed in place, whenever the screen should notice (a new vault
 * object, a new Set of revealed fields…): components compare by identity.
 */
export const DEMO = new URLSearchParams(location.search).has('demo');

/** A tiny observable value: get(), set(next or patch), subscribe(listener). */
export function createStore(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    get: () => value,
    set(next) {
      value = typeof next === 'function' ? next(value) : next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const state = {
  // Where: the vault that's open, or the one being opened from the Vault tab.
  config: null,
  provider: null, // 'google' | 'microsoft' | 'dropbox' | 'local'
  backend: null,
  auth: null,
  identity: null,
  auths: {}, // cloud sign-ins of this session, by provider
  demoBackend: null, // the demo's stand-in for the clouds
  streaming: false,
  // Found before unlocking.
  loaded: null, // { keyring, vault } as read from the place
  keyringDoc: null,
  pendingApp: null,
  pendingKit: null,
  adoptDoc: null, // a key ring brought from another vault, for a new vault with the same master password
  devicePick: null, // this device's folder vault that needs the browser's permission first
  // The unlocked session.
  unlocked: false,
  unlockedAt: 0,
  locking: false, // locked, and the page is about to reload (cloud.js lock): nothing opens any more
  master: null,
  masters: new Map(), // every key ring unlocked this session: kid -> { master, keyringDoc }
  kids: {}, // the key id each vault turned out to use, by provider
  cipher: null,
  vault: null,
  rev: null,
  lastSync: 0,
  switching: null, // the vault opening instead, while it opens: { provider, step, since }
  visit: 0, // goes up as another vault opens: what's asked for in one isn't done in the next (cloud.js sameVault)
  moving: '', // 'move' | 'copy' while the open vault is being moved or copied to another place (migrate.js)
  movingWaits: false, // it waits for the connection
  // What the screen shows.
  section: 'vault', // locked: 'vault' | 'tools'; unlocked: 'passwords' | 'files' | 'tools'
  gate: { panel: 'loading' }, // the Vault tab's card while locked
  lockMessage: '', // why this window locked, shown once on the unlock card
  sync: 'idle', // 'idle' | 'saving' | 'syncing' | 'saved'
  // Why the open vault may not be the newest copy, until a check for changes works: '' |
  // 'offline' (the browser is) | 'stale' (a check failed). What isn't saved is in `drafts`.
  syncProblem: '',
  selectedId: null,
  query: '',
  chosen: new Set(), // item ids chosen to delete together (Passwords' checkboxes)
  chosenAnchor: null, // where a Shift-click range starts
  revealed: new Set(), // "itemId:field" shown in the clear
  pending: new Map(), // itemId -> what's happening to it ('saving', 'deleting')
  drafts: new Map(), // itemId -> an item saved here that the vault doesn't have yet: being saved, or not saved (passwords.js)
  // This device's vault: the bar under the tabs. doing: 'backup' | 'restore' | 'delete'; syncNoteOk: its note on folders that sync was closed.
  device: { busy: '', doing: '', strays: [], protection: '', syncNoteOk: false },
  arriving: 0, // when a vault last appeared (it rises in)
  returnTo: null, // 'tools': unlocking was asked for by the tools, so go back there
};

const listeners = new Set();
let version = 0;
let queued = false;

/** Tells every subscriber that the state changed. Several calls in one task cost one render. */
export function publish({ now = false } = {}) {
  version++;
  if (now) {
    queued = false;
    for (const listener of [...listeners]) listener();
    return;
  }
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    if (!queued) return;
    queued = false;
    for (const listener of [...listeners]) listener();
  });
}

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const getVersion = () => version;

/** Changes some fields and publishes. */
export function update(patch) {
  Object.assign(state, patch);
  publish();
}

/** Every master key unlocked this session (the open vault's first). */
export function sessionKeys() {
  if (!state.unlocked) return [];
  const keys = new Map();
  if (state.master) keys.set(state.master.kid, state.master);
  for (const { master } of state.masters.values()) if (!keys.has(master.kid)) keys.set(master.kid, master);
  return [...keys.values()];
}

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
