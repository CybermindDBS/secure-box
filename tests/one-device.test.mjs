// A vault in a folder is for one device only, and says so once (session/device.js): when it was
// there already, until OK; when it's made here, on the card it's made from. It names the clouds
// that keep a vault on several devices, and only the ones Secure Box can use.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { beforeEach, test } from 'node:test';

// Vite gives a worker's address for "?worker&url"; here nothing runs in one.
registerHooks({ resolve: (name, context, next) => (name.endsWith('?worker&url') ? { url: 'data:text/javascript,export default ""', shortCircuit: true } : next(name, context)) });

// The session's modules look at the page as they load.
globalThis.location = new URL('https://box.test/');
const stored = new Map();
let blocked = false; // a browser that keeps nothing for this site
const kept = (use) => {
  if (blocked) throw new DOMException('The browser keeps nothing for this site.', 'SecurityError');
  return use();
};
globalThis.localStorage = { getItem: (k) => kept(() => stored.get(k) ?? null), setItem: (k, v) => kept(() => stored.set(k, String(v))), removeItem: (k) => kept(() => stored.delete(k)) };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.document = { addEventListener() {}, hasFocus: () => true, visibilityState: 'visible', querySelector: () => null, querySelectorAll: () => [] };
let picked = null; // the folder chosen in the browser's own folder window
globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), isSecureContext: true, showDirectoryPicker: async () => picked };
// What they leave running (a channel to other windows, a clock) would keep this process going.
const { BroadcastChannel, setInterval } = globalThis;
globalThis.BroadcastChannel = undefined;
globalThis.setInterval = (...args) => setInterval(...args).unref();
const { closeOneDeviceNote, createDeviceVault, oneDeviceNote, placesForSeveral } = await import('../src/session/device.js');
const { state } = await import('../src/session/store.js');
Object.assign(globalThis, { BroadcastChannel, setInterval });

/** Secure Box opened again in the same browser, with a vault that's kept at `where`. */
function visit(where, kind = 'local') {
  state.device = { busy: '', doing: '', strays: [], protection: '', oneDeviceOk: false };
  state.backend = { kind, where };
}

/** A folder as the browser hands it over, holding `files`: { path: text }. */
const folderWith = (files, name = 'Vaults', at = '') => ({
  kind: 'directory',
  name,
  queryPermission: async () => 'granted',
  async getDirectoryHandle(dir, { create = false } = {}) {
    if (!create && !Object.keys(files).some((path) => path.startsWith(`${at}${dir}/`))) throw new DOMException('Not there.', 'NotFoundError');
    return folderWith(files, dir, `${at}${dir}/`);
  },
  async getFileHandle(file) {
    if (!(at + file in files)) throw new DOMException('Not there.', 'NotFoundError');
    return { kind: 'file', name: file, getFile: async () => new File([files[at + file]], file) };
  },
  async *entries() {
    const inside = Object.keys(files).filter((path) => path.startsWith(at));
    for (const entry of new Set(inside.map((path) => path.slice(at.length).split('/')[0]))) yield [entry, {}];
  },
});

beforeEach(() => {
  stored.clear();
  blocked = false;
});

test('a vault in a folder says it’s for one device only, once, until OK', () => {
  visit('folder');
  assert.equal(oneDeviceNote(), true);
  visit('folder');
  assert.equal(oneDeviceNote(), true, 'it stays until OK');
  closeOneDeviceNote();
  assert.equal(oneDeviceNote(), false);
  visit('folder');
  assert.equal(oneDeviceNote(), false, 'nor on the next visit');
});

test('a vault no other app can sync doesn’t say it: in a cloud, or in the browser’s own storage', () => {
  visit(undefined, 'cloud');
  assert.equal(oneDeviceNote(), false);
  visit('browser');
  assert.equal(oneDeviceNote(), false);
});

test('OK holds for the visit in a browser that keeps nothing', () => {
  blocked = true;
  visit('folder');
  assert.equal(oneDeviceNote(), true);
  closeOneDeviceNote();
  assert.equal(oneDeviceNote(), false);
  visit('folder');
  assert.equal(oneDeviceNote(), true);
});

test('a new vault made on the card that says it doesn’t say it again; one that’s in the folder already does', async () => {
  // Another device's vault, in a folder an app keeps the same on both.
  picked = folderWith({ 'Secure Box/Secure Box Key Ring.json': JSON.stringify({ kid: 'another' }) });
  await createDeviceVault('folder');
  assert.equal(state.backend.where, 'folder');
  assert.equal(oneDeviceNote(), true);
  picked = folderWith({});
  await createDeviceVault('folder');
  assert.equal(state.gate.panel, 'start', 'a new vault can be made there');
  assert.equal(oneDeviceNote(), false);
});

test('no folder chosen: nothing was made, so nothing is noted', async () => {
  picked = null;
  globalThis.window.showDirectoryPicker = async () => {
    throw new DOMException('Cancelled.', 'AbortError');
  };
  await createDeviceVault('folder');
  visit('folder');
  assert.equal(oneDeviceNote(), true);
});

test('it names the clouds Secure Box can use here, and no other', () => {
  const was = state.config;
  state.config = { googleClientId: '1-g.apps.googleusercontent.com' };
  assert.equal(placesForSeveral(), 'Google Drive');
  state.config.microsoftClientId = 'm';
  assert.equal(placesForSeveral(), 'Google Drive or OneDrive');
  state.config.dropboxAppKey = 'd';
  assert.equal(placesForSeveral(), 'Google Drive, OneDrive or Dropbox');
  state.config = was;
});
