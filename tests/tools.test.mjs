// Encrypt & decrypt (session/tools.js): files and folders into .sbox files and back, in a folder
// chosen for them. Names the browser refuses there, a folder that's full or gone, and files that
// changed since they were chosen.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { beforeEach, mock, test } from 'node:test';
import { MemDir } from './stand-in-folder.mjs';

// Vite gives a worker's address for "?worker&url"; here nothing runs in one.
registerHooks({ resolve: (name, context, next) => (name.endsWith('?worker&url') ? { url: 'data:text/javascript,export default ""', shortCircuit: true } : next(name, context)) });

// The session's modules look at the page as they load.
globalThis.location = new URL('https://box.test/');
const stored = new Map();
globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.document = { addEventListener() {}, hasFocus: () => true, visibilityState: 'visible', querySelector: () => null, querySelectorAll: () => [] };
globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), isSecureContext: true };
// What they leave running (a channel to other windows, a clock) would keep this process going.
const { BroadcastChannel, setInterval } = globalThis;
globalThis.BroadcastChannel = undefined;
globalThis.setInterval = (...args) => setInterval(...args).unref();
const { addDropped, addFiles, addFolder, chooseBackup, clearFiles, encryptJobs, openBoxes, toolsStore } = await import('../src/session/tools.js');
const { toasts } = await import('../src/session/bridge.js');
Object.assign(globalThis, { BroadcastChannel, setInterval });

const PASSWORD = 'umbrella quartz 7 harbor';
const both = { password: PASSWORD, confirm: PASSWORD, hideNames: false };
const said = () => toolsStore.get();
/** Everything in a stand-in folder: { path: text }. */
async function inside(dir, path = '') {
  const out = {};
  for await (const [name, entry] of dir.entries()) Object.assign(out, entry.kind === 'directory' ? await inside(entry, `${path}${name}/`) : { [path + name]: await (await entry.getFile()).text() });
  return out;
}
/** The folder the next result goes into. */
const into = (dir) => (window.showDirectoryPicker = async () => dir);
const boxesIn = async (dir) => Promise.all([...dir.children.values()].map((entry) => entry.getFile()));

// What Chrome says about names in a folder on the disk (seen with Chrome 159 on Windows).
const REFUSED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)|^thumbs\.db$|\.(lnk|url|scf|cfg|ini)$|^~|^[^.]{0,6}~\d|\p{Cf}/iu;
const likeChrome = (name) => {
  const dir = new MemDir(name);
  const refusing = (folder) => {
    for (const method of ['getFileHandle', 'getDirectoryHandle']) {
      const real = folder[method].bind(folder);
      folder[method] = async (child, options) => {
        if (REFUSED.test(child)) throw new TypeError(`Failed to execute '${method}' on 'FileSystemDirectoryHandle': Name is not allowed.`);
        const entry = await real(child, options);
        return entry.kind === 'directory' && !Object.hasOwn(entry, 'getFileHandle') ? refusing(entry) : entry;
      };
    }
    return folder;
  };
  return refusing(dir);
};

/** What a browser says was dropped: { name: text }, a folder holding more of them, and null for what it can't read. */
const droppedEntries = (tree) =>
  Object.entries(tree).map(([name, what]) => {
    const lost = (failed) => queueMicrotask(() => failed(new DOMException('A requested file or directory could not be found at the time an operation was processed.', 'NotFoundError')));
    if (what === null || typeof what === 'string') return { name, isFile: true, isDirectory: false, file: (done, failed) => (what === null ? lost(failed) : done(new File([what], name))) };
    let rest = what.lost ? null : droppedEntries(what);
    return { name, isFile: false, isDirectory: true, createReader: () => ({ readEntries: (done, failed) => (rest ? done(rest.splice(0, 2)) : lost(failed)) }) };
  });
const dropOf = (tree) => ({ items: droppedEntries(tree).map((entry) => ({ webkitGetAsEntry: () => entry })), files: [] });

beforeEach(() => {
  clearFiles();
  toasts.set([]);
  mock.restoreAll();
  mock.method(console, 'warn', () => {});
});

test('files and a folder, encrypted into a folder and opened again', async () => {
  const [out, back] = [new MemDir('Out'), new MemDir('Back')];
  into(out);
  await addFiles([new File(['one'], 'one.txt'), new File([], 'empty.txt'), new File(['ü'], 'Übersicht 🎉.txt')]);
  addFolder('Photos', [new File(['a'], 'a.jpg'), new File(['b'], 'b.txt')], ['Photos/2024/a.jpg', 'Photos/b.txt']);
  await encryptJobs(both);
  assert.equal(said().done?.text, 'Encrypted 4 items into “Out”.', said().error);
  assert.equal(said().done.names, '');
  assert.deepEqual([...out.children.keys()].sort(), ['Photos.sbox', 'empty.txt.sbox', 'one.txt.sbox', 'Übersicht 🎉.txt.sbox']);
  into(back);
  await addFiles(await boxesIn(out));
  await openBoxes({ password: PASSWORD });
  assert.equal(said().done?.text, 'Decrypted 4 files into “Back”.', said().error);
  assert.deepEqual(await inside(back), { 'Photos/2024/a.jpg': 'a', 'Photos/b.txt': 'b', 'empty.txt': '', 'one.txt': 'one', 'Übersicht 🎉.txt': 'ü' });
});

test('names the browser refuses in a folder get another one, and it says so', async () => {
  const [out, back] = [likeChrome('Out'), likeChrome('Back')];
  into(out);
  await addFiles([new File(['x'], 'Website.url')]);
  addFolder('con', [new File(['ini'], 'desktop.ini'), new File(['db'], 'Thumbs.db'), new File(['set'], 'game.cfg'), new File(['word'], '~$Letter.docx'), new File(['8.3'], 'a~1.txt'), new File(['us'], '👨‍👩‍👧.txt'), new File(['fine'], 'fine.txt')], ['con/desktop.ini', 'con/aux/Thumbs.db', 'con/aux/game.cfg', 'con/~$Letter.docx', 'con/a~1.txt', 'con/👨‍👩‍👧.txt', 'con/fine.txt']);
  await encryptJobs(both);
  assert.equal(said().done?.text, 'Encrypted 2 items into “Out”.', said().error);
  assert.equal(said().done.names, ' Your browser doesn’t allow the name “con.sbox” in a folder, so it’s saved as “_con.sbox”.');
  assert.deepEqual([...out.children.keys()].sort(), ['Website.url.sbox', '_con.sbox']);
  into(back);
  const boxes = await boxesIn(out);
  await addFiles(boxes.filter((f) => f.name.startsWith('W')));
  await openBoxes({ password: PASSWORD });
  assert.equal(said().done.names, ' Your browser doesn’t allow the name “Website.url” in a folder, so it’s saved as “Website.url_”.');
  await addFiles(boxes);
  await openBoxes({ password: PASSWORD });
  assert.equal(said().done?.text, 'Decrypted 2 files into “Back”.', said().error);
  assert.equal(said().done.names, ' Your browser doesn’t allow some of the names in a folder, so 9 are saved with another one: “Website.url” as “Website (2).url_”, for example.');
  assert.deepEqual(await inside(back), {
    'Website.url_': 'x',
    'Website (2).url_': 'x',
    '_con/desktop.ini_': 'ini',
    '_con/_aux/_Thumbs.db': 'db',
    '_con/_aux/game.cfg_': 'set',
    '_con/_$Letter.docx': 'word',
    '_con/a_1.txt': '8.3',
    '_con/👨👩👧.txt': 'us',
    '_con/fine.txt': 'fine',
  });
});

test('a browser that takes no spelling of a name in a folder: it says which', async () => {
  const strict = new MemDir('Strict');
  strict.getFileHandle = async () => Promise.reject(new TypeError('Failed to execute ‘getFileHandle’: Name is not allowed.'));
  into(strict);
  await addFiles([new File(['x'], 'Letter.txt')]);
  await encryptJobs(both);
  assert.equal(said().error, 'Your browser doesn’t allow a file named “Letter.txt.sbox” in a folder.');
  assert.equal(said().done, null);
});

test('a folder that’s full, refused or gone, and a file changed since it was chosen: said in words, with nothing half left', async () => {
  let says;
  const out = new MemDir('Out', { failWrite: () => says });
  into(out);
  for (const [name, words] of [
    ['QuotaExceededError', 'The drive with the folder “Out” is full. Free up space, or choose a folder on another drive.'],
    ['NotAllowedError', 'Your browser didn’t let Secure Box save into “Out”. Try again, and allow it when your browser asks.'],
    ['NotFoundError', 'The folder “Out” isn’t there any more. If it’s on a USB or network drive, connect it again, or choose another folder.'],
    ['NoModificationAllowedError', 'Another program on this computer is using a file in “Out”. Try again in a moment.'],
    ['UnknownError', 'The disk with “Out” answered with an error: “made up”. Try again, or choose another folder.'],
  ]) {
    clearFiles();
    says = new DOMException('made up.', name);
    await addFiles([new File(['one'], 'one.txt')]);
    await encryptJobs(both);
    assert.deepEqual([said().error, said().done, said().jobs.length, out.children.size], [words, null, 1, 0]);
  }
  says = null;
  clearFiles();
  /** A file someone chose that can't be read any more: from the start, or from its `after`th byte on. */
  const lost = (name, after = 0) => {
    const file = new File(['x'.repeat(3_000_000)], name);
    const slice = file.slice.bind(file);
    file.slice = (start, end) => (end > after ? { arrayBuffer: async () => { throw new DOMException('The requested file could not be read, typically due to permission problems.', 'NotReadableError'); } } : slice(start, end));
    file.text = async () => { throw new DOMException('A requested file or directory could not be found.', 'NotFoundError'); };
    return file;
  };
  const gone = (name) => `“${name}” can’t be read any more. If it was moved or changed, or is on a drive that was disconnected, choose it again.`;
  await addFiles([lost('gone.txt')]);
  assert.deepEqual([said().error, said().jobs.length, said().boxes.length], [gone('gone.txt'), 0, 0]);
  await addFiles([lost('halfway.bin', 2_000_000)]);
  await encryptJobs(both);
  assert.deepEqual([said().error, out.children.size], [gone('halfway.bin'), 0]);
  await chooseBackup(lost('Key Ring.json'));
  assert.equal(said().error, gone('Key Ring.json'));
});

test('dropped files and folders: what can’t be read is named, and a folder goes in whole or not at all', async () => {
  await addDropped(dropOf({ 'one.txt': 'one', 'gone.txt': null, Photos: { 'a.jpg': 'a', 2024: { 'b.jpg': 'b', 'c.jpg': 'c' } }, Letters: { 'kept.txt': 'k', Old: { 'lost.txt': null } }, Locked: { lost: true }, Nothing: {} }));
  assert.deepEqual(said().jobs.map((j) => [j.kind, j.name, j.count, j.items?.filter((i) => i.file).map((i) => i.path)]), [
    ['folder', 'Photos', 3, ['Photos/2024/b.jpg', 'Photos/2024/c.jpg', 'Photos/a.jpg']],
    ['file', 'one.txt', undefined, undefined],
  ]);
  assert.deepEqual(toasts.get().map((n) => [n.message, n.detail, n.button]), [
    ['The folder “Letters” wasn’t added', '“lost.txt” in it couldn’t be read. Check that everything in it opens, then add it again.', 'Got it'],
    ['“Nothing” is empty.', '', ''],
    ['2 items couldn’t be read, so they weren’t added', '“gone.txt” and “Locked”. Check that they open, then add them again.', 'Got it'],
  ]);
});
