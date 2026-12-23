// A browser that won't let Secure Box use a folder: with "File editing" off in its site settings it
// refuses at once, with no window and no question, and only its console says so. Every button that
// needs a folder then says why and what to do (core/localstore.js, session/device.js, cloud.js),
// and no button on the Vault tab stays silent when its action fails (ui/hooks.js).
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

// Vite gives a worker's address for "?worker&url"; here nothing runs in one.
registerHooks({ resolve: (name, context, next) => (name.endsWith('?worker&url') ? { url: 'data:text/javascript,export default ""', shortCircuit: true } : next(name, context)) });

// The session's modules look at the page as they load.
globalThis.location = new URL('https://box.test/');
const stored = new Map();
globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.document = { addEventListener() {}, hasFocus: () => true, visibilityState: 'visible', querySelector: () => null, querySelectorAll: () => [] };
let openWindow = null; // what the browser's own folder window does
globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), isSecureContext: true, showDirectoryPicker: async () => openWindow() };
// What they leave running (a channel to other windows, a clock) would keep this process going.
const { BroadcastChannel, setInterval } = globalThis;
globalThis.BroadcastChannel = undefined;
globalThis.setInterval = (...args) => setInterval(...args).unref();
const { allowDeviceAgain, allowDeviceFolder, createDeviceVault, relocateDevice, showDeviceNew, showMissingDevice } = await import('../src/session/device.js');
const { answerAll, dialogs, toasts } = await import('../src/session/bridge.js');
const { allowFolder, folderWindowFailed, LocalError } = await import('../src/core/localstore.js');
const { allowFolderAgain } = await import('../src/session/cloud.js');
const { restoreKeyring } = await import('../src/session/damaged.js');
const { showError, showPanel, switchVault } = await import('../src/session/vaults.js');
const { rememberDeviceChoice } = await import('../src/session/memory.js');
const { createKeyring, serializeKeyring } = await import('../src/core/keyring.js');
const { worded } = await import('../src/core/failure.js');
const { useAction } = await import('../src/ui/hooks.js');
const { state } = await import('../src/session/store.js');
Object.assign(globalThis, { BroadcastChannel, setInterval });

/** What Chrome throws from its folder window. */
const said = (text, name = 'NotAllowedError') => new DOMException(`Failed to execute 'showDirectoryPicker' on 'Window': ${text}`, name);
const OFF = () => {
  throw said('The request is not allowed by the user agent or the platform in the current context.');
};
const CANCEL = () => {
  throw said('The user aborted a request.', 'AbortError');
};
const NO_FOLDER = 'Your browser has “File editing” turned off for this site, so Secure Box can’t use a folder. Turn it on in the browser’s site settings, then choose a folder.';
const NOT_THIS_ONE = 'Your browser has “File editing” turned off for this site, so Secure Box can’t open “Vaults”. Turn it on in the browser’s site settings, then close Secure Box and open it again.';
/** A folder Secure Box remembers, whose question about using it again is answered `answer`. */
const remembered = (answer) => ({ kind: 'directory', name: 'Vaults', queryPermission: async () => 'prompt', requestPermission: async () => (typeof answer === 'function' ? answer() : answer) });
const shown = () => toasts.get().map((t) => [t.message, t.detail, t.button]);
/** Waits for Secure Box's next question, and answers it. Resolves with its title. */
async function reply(value) {
  for (let turn = 0; !dialogs.get().length; turn++) {
    assert.ok(turn < 500, 'it asked nothing');
    await new Promise(setImmediate);
  }
  const { title } = dialogs.get().at(-1).props;
  answerAll(null, value);
  return title;
}
/** Waits until `action` is over: it must not be left asking something. */
async function over(action) {
  let done = false;
  action.finally(() => {
    done = true;
  });
  for (let turn = 0; !done; turn++) {
    assert.ok(turn < 500, `it still asks: ${dialogs.get().at(-1)?.props.title}`);
    await new Promise(setImmediate);
  }
  return action;
}

beforeEach(() => {
  stored.clear();
  mock.method(console, 'error', () => {}); // each of these goes to the console as well
  mock.timers.enable({ apis: ['setTimeout'] }); // messages go away by themselves
  toasts.set([]);
  Object.assign(state, { unlocked: false, backend: null, devicePick: null });
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

test('the setting is told apart from the other reasons a folder window doesn’t open', () => {
  const off = folderWindowFailed(said('The request is not allowed by the user agent or the platform in the current context.'));
  assert.equal(off.code, 'editing-off');
  assert.equal(off.message, NO_FOLDER);
  // Those say why themselves, so the browser's own words are given, and the setting isn't blamed.
  for (const [text, name] of [['File picker already active.'], ['File Picker for file system access APIs not allowed at this time.'], ['Must be handling a user gesture to show a file picker.', 'SecurityError']]) {
    const err = folderWindowFailed(said(text, name));
    assert.equal(err.code, 'folder-window');
    assert.equal(err.message, `Your browser couldn’t open its folder window: “${text.slice(0, -1)}”. Choose a folder again.`);
  }
});

test('a remembered folder: allowed, not allowed by you, or refused by the browser without asking', async () => {
  assert.equal(await allowFolder(remembered('granted')), true);
  assert.equal(await allowFolder(remembered('prompt')), false);
  await assert.rejects(allowFolder(remembered('denied')), { code: 'editing-off', message: NOT_THIS_ONE });
});

test('Continue and Find the folder… say it on their own card, until the folder window opens', async () => {
  for (const [show, panel, press] of [
    [() => showDeviceNew(), 'device-new', () => createDeviceVault('folder')],
    [() => showMissingDevice('Secure Box lost track of the folder.', 'folder'), 'vault-missing', relocateDevice],
    [() => showError({ title: 'No vault in that folder', message: 'Choose another.', action: 'device-relocate' }), 'problem', relocateDevice],
  ]) {
    show();
    const { panel: before } = state.gate;
    openWindow = OFF;
    await press();
    assert.equal(state.gate.panel, before, `${panel}: the card stays`);
    assert.equal(state.gate.error, NO_FOLDER, panel);
    assert.equal(state.backend, null, 'nothing was opened or made');
    openWindow = CANCEL;
    await press();
    assert.equal(state.gate.error, '', `${panel}: it opened this time, and was closed`);
  }
  assert.deepEqual(shown(), [], 'said once, on the card');
});

test('Open the folder says who refused: the browser’s setting, or you', async () => {
  for (const [answer, words] of [
    ['denied', NOT_THIS_ONE],
    ['prompt', 'Secure Box wasn’t allowed to open the folder.'],
    [() => Promise.reject(new DOMException('Something else.', 'SecurityError')), 'Secure Box wasn’t allowed to open the folder.'],
  ]) {
    state.devicePick = { kid: 'kid', where: 'folder', name: 'Vaults', handle: remembered(answer) };
    showPanel('device-allow', { name: 'Vaults' });
    await allowDeviceFolder();
    assert.equal(state.gate.panel, 'device-allow');
    assert.equal(state.gate.name, 'Vaults');
    assert.equal(state.gate.error, words);
  }
});

test('Allow it again, on the card: the same words', async () => {
  for (const [answer, words] of [['denied', NOT_THIS_ONE], ['prompt', 'The browser didn’t allow Secure Box to use “Vaults”. Choose Allow it again to be asked again.']]) {
    state.backend = { kind: 'local', where: 'folder', name: 'Vaults', allowAgain: () => allowFolder(remembered(answer)) };
    await allowDeviceAgain();
    assert.equal(state.gate.message, words);
    assert.equal(state.gate.action, 'device-allow-again');
  }
});

test('in an open vault, what isn’t saved is copied first: closing Secure Box would lose it', async () => {
  const lost = new LocalError('permission', 'The browser took back the permission.');
  const press = async (answer, options) => {
    Object.assign(state, { unlocked: true, backend: { kind: 'local', where: 'folder', name: 'Vaults', allowAgain: () => allowFolder(remembered(answer)) } });
    toasts.set([]);
    const allowed = allowFolderAgain(lost, options);
    await reply(true);
    return allowed;
  };
  const title = 'Secure Box still can’t use “Vaults”';
  const why = 'Your browser has “File editing” turned off for this site.';
  assert.equal(await press('denied'), false);
  assert.deepEqual(shown(), [[title, `${why} Copy what isn’t saved, turn “File editing” on in the browser’s site settings, then close Secure Box and open it again.`, 'Got it']]);
  assert.equal(await press('denied', { saving: false }), false);
  assert.deepEqual(shown(), [[title, `${why} Turn it on in the browser’s site settings, then close Secure Box and open it again.`, 'Got it']]);
  assert.equal(await press('prompt'), false);
  assert.deepEqual(shown(), [[title, 'The browser didn’t allow it. Try again to be asked again.', '']]);
  assert.equal(await press('granted'), true);
  assert.deepEqual(shown(), []);
});

test('from another vault, in the Vaults menu: the open one stays, and it says why', async () => {
  const open = { kind: 'cloud' };
  Object.assign(state, { unlocked: true, provider: 'google', backend: open, master: { kid: 'kid' }, kids: {} });
  const title = 'Couldn’t open this device';
  openWindow = OFF;
  let switched = switchVault('local');
  await reply(true); // choosing a folder, for a vault on this device
  await over(switched);
  assert.deepEqual(shown(), [[title, NO_FOLDER, 'Got it']]);
  assert.equal(state.backend, open);
  assert.equal(state.switching, null);

  // Its folder was moved: a folder without a vault is said, and the ways on are asked again; with
  // the setting off, none of them could work, so they aren't.
  rememberDeviceChoice({ kid: 'kid', where: 'folder' });
  const gone = 'Your vault on this device is gone';
  toasts.set([]);
  openWindow = () => ({ kind: 'directory', name: 'Holiday', getDirectoryHandle: () => Promise.reject(new DOMException('Not there.', 'NotFoundError')), getFileHandle: () => Promise.reject(new DOMException('Not there.', 'NotFoundError')) });
  switched = switchVault('local');
  assert.equal(await reply('find'), gone);
  assert.equal(await reply('find'), gone, 'asked again');
  assert.equal(await reply(null), gone, 'and again, until you leave it');
  await over(switched);
  const wrong = ['“Holiday” doesn’t hold a Secure Box vault. Choose the folder that does.', '', ''];
  assert.deepEqual(shown(), [wrong, wrong]);
  toasts.set([]);
  openWindow = OFF;
  switched = switchVault('local');
  assert.equal(await reply('find'), gone);
  await over(switched);
  assert.deepEqual(shown(), [[title, NO_FOLDER, 'Got it']]);
  assert.equal(state.backend, open);
});

test('a key ring that can’t be put back says why, instead of waiting for ever', async () => {
  const { doc } = await createKeyring('correct horse battery staple');
  const saves = [];
  state.backend = {
    kind: 'cloud',
    versions: async () => [{ id: 'v1', at: Date.now() - 60_000 }],
    readVersion: async () => serializeKeyring(doc),
    saveKeyring: async (text) => {
      saves.push(text);
      throw worded(new LocalError('disk-full', ''), 'The drive is full', 'free up space, then try again');
    },
  };
  const restored = restoreKeyring();
  await reply(true);
  await restored;
  assert.deepEqual(saves, [serializeKeyring(doc)]);
  assert.equal(state.gate.panel, 'problem');
  assert.equal(state.gate.title, 'Couldn’t restore your key ring');
  assert.equal(state.gate.message, 'The drive is full. Free up space, then try again.');
});

test('a button whose action fails says so, whatever it was, except when you cancelled', async () => {
  const press = async (action) => {
    let go;
    renderToString(
      createElement(() => {
        [go] = useAction(action);
        return null;
      }),
    );
    toasts.set([]);
    return go('with', 'these');
  };
  assert.equal(await press(async (...given) => given.join(' ')), 'with these');
  assert.deepEqual(shown(), []);
  await press(async () => {
    throw new Error('Something nobody expected.');
  });
  assert.deepEqual(shown(), [['Something nobody expected.', '', '']]);
  await press(() => {
    throw new Error('');
  });
  assert.deepEqual(shown(), [['Something went wrong.', '', '']]);
  await press(async () => {
    throw Object.assign(new Error('Cancelled.'), { code: 'cancelled' });
  });
  assert.deepEqual(shown(), []);
});
