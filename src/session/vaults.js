/**
 * Opening a vault. The Vault tab's card while locked (choose a place, sign in, unlock, create a
 * master password, bring the one you have, Emergency Kit, recovery, problems), unlocking, and
 * switching between vaults without locking.
 *
 * Unlock: sign in (or open this device's vault) -> load the key ring and the encrypted vault ->
 * the master password (PBKDF2) unwraps the master key -> the vault is decrypted in this browser.
 */
import { wipe } from '../core/crypto.js';
import { cloud } from '../core/clouds.js';
import { DEMO_PASSWORD, createDemoBackend } from '../core/demo.js';
import { DropboxError, beginDropboxSignIn, dropboxUnanswered, reconnectDropboxWithPopup, takeDropboxRedirect } from '../core/dropbox.js';
import { GoogleError, beginGoogleSignIn, isSignInReturn, reconnectWithPopup, takeGoogleRedirect } from '../core/google.js';
import {
  KeyringError,
  createKeyring,
  emergencyKitText,
  isNewer,
  keyFileKind,
  parseKeyring,
  passwordProblem,
  recoveryKeyFromKit,
  serializeKeyring,
  trustedRevision,
  unlockWithPassword,
  unlockWithRecovery,
  verifyRevision,
  withNewPassword,
} from '../core/keyring.js';
import { LocalError, allowFolder, createLocalBackend, findLocalVaults } from '../core/localstore.js';
import { MicrosoftError, beginMicrosoftSignIn, reconnectMicrosoftWithPopup, takeMicrosoftRedirect } from '../core/microsoft.js';
import { forgetStreams, startStreaming } from '../core/stream.js';
import { VaultError, emptyVault, movedNote, parseEnvelope } from '../core/vault.js';
import { ask, confirmDialog, crossFade, loadPart, reducedMotion, toast } from './bridge.js';
import { VAULT_IN_BIN, missingVaultText, openPage, reconnectWords } from './explain.js';
import { driveFresh, ensureDrive, isDamage, listOf, lock, noteActivity, setSyncStatus, startAutoLock, stillInBin } from './cloud.js';
import { bringOver } from './bringover.js';
import { allowDeviceAgain, checkStrays, chooseDeviceWhere, deviceBackend, deviceBackendForSession, deviceVaultGone, openDeviceVault, refreshDeviceStatus, relocateDevice, restoreDamagedDevice, showMissingDevice } from './device.js';
import { files } from './files.js';
import { copyAndTell, downloadFile } from './io.js';
import * as memory from './memory.js';
import { replaceNav } from './nav.js';
import { leaveUnsavedItems } from './passwords.js';
import { PROVIDERS, backendFor, binOf, cipherFor, clientIdOf, cloudApp, cloudReady, companyName, currentProvider, folderPath, isDevice, knownVaultsElsewhere, movedTo, placeOfVault, previousClientId, providerName, readyClouds, startOverWords, yourVault } from './places.js';
import { pref } from './prefs.js';
import { noteStorage } from './storage.js';
import { waitingVaultChanged } from './waiting.js';
import { DEMO, pause, publish, state } from './store.js';
import { tools } from './tools.js';
import { leaveEditing } from './viewer.js';
import { channel, listenToOtherWindows, requestSession } from './windows.js';

const LOCK_MESSAGES = {
  idle: 'Locked after a period of inactivity.',
  expired: 'Your session ended. Unlock to continue.',
  other: 'Locked from another Secure Box window.',
  deleted: 'Your vault on this device was deleted.',
  moved: 'Your vault was moved in another window. Unlock to open it in its new place.',
  gone: 'Locked: your vault was deleted or moved while it was open.',
};

/** Why this window locked, for the unlock card: "idle", or "idle:2" when 2 unfinished uploads stopped with it. */
function lockMessageOf(reason) {
  const [kind, count] = String(reason || '').split(':');
  const n = Number(count) || 0;
  const message = LOCK_MESSAGES[kind] || '';
  if (!message || !n) return message;
  return `${message} ${n === 1 ? 'An upload that hadn’t finished was' : `${n} uploads that hadn’t finished were`} stopped: upload ${n === 1 ? 'it' : 'them'} again.`;
}

let streamingStarted = Promise.resolve();
export const streamingReady = () => streamingStarted;

// ===========================================================================
// Starting up
// ===========================================================================
let deferredSignIn = null; // a background sign-in that waits until the Vault tab is opened

// A sign-in leaves this page for Google's, Microsoft's or Dropbox's. Going Back from there brings
// this page back exactly as it was (the browser's back/forward cache), "Redirecting to Google…" and
// all, with nothing left to wait for. So the card you left from is noted, and Back returns to it.
let beforeSignIn = null;

function noteLeaving(provider) {
  beforeSignIn = { gate: state.gate, provider: state.provider, last: memory.lastProvider(), hint: memory.readHint(provider), hintOf: provider };
}

/** Back from a sign-in page: the card you left from, and the place and account it remembered. */
function backFromSignIn(event) {
  if (!event.persisted || !beforeSignIn) return;
  const { gate, provider, last, hint, hintOf } = beforeSignIn;
  beforeSignIn = null;
  memory.takeLockReason(); // kept for the round trip (state.lockMessage still has it), which didn't happen
  state.provider = provider;
  memory.rememberProvider(last);
  if (hint) memory.saveHint(hint, hintOf);
  if (gate.panel === 'working' || gate.panel === 'loading') return showWelcome({ message: state.lockMessage });
  state.gate = gate;
  publish();
  return undefined;
}

export async function boot() {
  const reason = memory.takeLockReason();
  state.lockMessage = lockMessageOf(reason);
  state.section = pref('lockedSection');
  publish();
  window.addEventListener('pageshow', backFromSignIn);
  streamingStarted = startStreaming({ describe: describeForStream, read: readForStream }).then((ok) => {
    state.streaming = ok;
  });

  if (DEMO) {
    showWorking('Preparing the demo vault…');
    const faults = new URLSearchParams(location.search).get('faults');
    // ?demo&faults=newapp: Secure Box connects to the demo's cloud as a new app, so it finds
    // nothing there; the sample vault is with its previous connection, to be brought over.
    // oldgone: likewise, but that previous connection is gone (the download is the way back).
    const newApp = /(^|,)\s*(newapp|oldgone)\s*(,|$)/.test(faults || '');
    // ?demo&files=N: a big vault, to see how Secure Box handles thousands of files.
    const photos = Math.min(20000, Math.max(0, Math.trunc(Number(new URLSearchParams(location.search).get('files')) || 0)));
    state.backend = await createDemoBackend({ empty: newApp, photos });
    if (newApp) state.demoPrevious = { backend: await createDemoBackend(), gone: /(^|,)\s*oldgone\s*(,|$)/.test(faults) };
    state.demoBackend = state.backend; // the demo's stand-in for the clouds
    if (faults) (await import('./faults.js')).injectFaults(state.backend, faults);
    state.identity = state.backend.identity;
    state.provider = 'google';
    state.config = { autoLockMinutes: 10, sessionHours: 8 };
    await streamingStarted;
    listenToOtherWindows();
    if (!reason && (await joinOtherWindow())) return;
    showWelcome({ message: state.lockMessage });
    return;
  }

  state.config = await loadConfig();
  if (!state.config) {
    showPanel('setup');
    return;
  }
  listenToOtherWindows();
  let auth;
  try {
    if (isSignInReturn()) {
      state.section = 'vault'; // back from signing in, which started on the Vault tab
      showWorking('Signing in…');
    }
    // Google's comes last: it takes any failure for its own.
    auth = (await takeDropboxRedirect(clientIdOf('dropbox'))) || (await takeMicrosoftRedirect(clientIdOf('microsoft'))) || takeGoogleRedirect(clientIdOf('google'));
  } catch (err) {
    // A background sign-in that needs the person (signed out, say) just shows the places. One that
    // came back for another account than the last says so: at Dropbox you may have just signed in to it.
    if (err?.code === 'registration') showRegistrationProblem(err);
    else showWelcome(err.silent ? { message: err.code === 'other-account' ? err.message : state.lockMessage } : { message: err.message, tone: 'error' });
    return;
  }
  // Another unlocked Secure Box window in this browser can hand over its session: no sign-in,
  // no password. Not right after a lock, which locks every window anyway.
  if (!reason && (await joinOtherWindow(auth))) return;
  if (!auth) {
    await streamingStarted;
    const last = memory.lastProvider();
    if (last === 'local' && (await openDeviceVault({ quiet: true }))) return;
    if (last && last !== 'local' && silentSignInAllowed()) {
      if (state.section === 'tools') {
        // Using the tools: the background sign-in (a quick trip to the cloud and back) waits
        // until you open the Vault tab, so nothing jumps away under you.
        deferredSignIn = () => silentSignIn(reason);
        showWelcome({ message: state.lockMessage });
        return;
      }
      silentSignIn(reason);
    } else showWelcome({ message: state.lockMessage });
    return;
  }
  state.section = 'vault';
  notTheUsual = unusualAccount(auth);
  useAuth(auth);
  if (!auth.driveGranted) {
    const { name, company, ownFolder } = cloud(auth.provider);
    showError({
      title: `${name} access is needed`,
      message: ownFolder
        ? `Secure Box keeps your encrypted vault and files in its own folder in your ${name}. Continue with ${company} again and allow access to that folder.`
        : `Secure Box stores your encrypted vault and files in your own ${name}. Continue with ${company} again and leave the Drive permission ticked.`,
      action: 'signin-consent',
      actionLabel: `Continue with ${company}`,
    });
    return;
  }
  state.backend = backendFor(auth);
  await streamingStarted;
  await openAccount();
}

/** The Vault tab was opened: a background sign-in that waited for it goes now. */
export function runDeferredSignIn() {
  const run = deferredSignIn;
  deferredSignIn = null;
  if (run && !state.unlocked && state.gate.panel === 'places') run();
}

async function loadConfig() {
  try {
    const res = await fetch('assets/config.json', { cache: 'no-store', credentials: 'omit' });
    if (!res.ok) return null;
    const config = await res.json();
    if (typeof config.googleClientId !== 'string' || !config.googleClientId.trim()) return null;
    return { autoLockMinutes: 10, sessionHours: 8, ...config };
  } catch {
    return null;
  }
}

// ===========================================================================
// Streaming: the service worker asks for a file's key and where to read it
// ===========================================================================
// Vaults left this session (newest first), so downloads that started in them finish after a
// switch: a ZIP asks for each file as it gets there. They're dropped on lock, like everything else.
const leftVaults = [];

function rememberLeftVault() {
  if (!state.backend || !state.vault) return;
  leftVaults.unshift({ backend: state.backend, vault: state.vault });
  leftVaults.length = Math.min(leftVaults.length, 4);
}

const streamSources = () => [{ backend: state.backend, vault: state.vault }, ...leftVaults];

// Locking: the vaults opened before this one go at once (their files stop streaming).
window.addEventListener('secure-box:locking', () => {
  leftVaults.length = 0;
});

async function describeForStream(fileId, options) {
  if (!state.unlocked) return null;
  for (const { backend, vault } of streamSources()) {
    const entry = vault?.files.find((f) => f.id === fileId);
    if (entry) return { entry, ...(await backend.describe(entry, options)) };
  }
  return null;
}

/** Encrypted bytes of a file being streamed (by its copy's name), from whichever vault it belongs to. */
function readForStream(name, start, end) {
  const source = streamSources().find(({ vault }) => vault?.files.some((f) => f.blob === name));
  return (source?.backend || state.backend).readBytes(name, start, end);
}

// ===========================================================================
// The Vault tab's card
// ===========================================================================
export function showPanel(panel, data = {}) {
  state.gate = { panel, ...data };
  publish();
}

/** Changes what the card shows without changing the step. */
export function patchGate(patch) {
  state.gate = { ...state.gate, ...patch };
  publish();
}

export const setGateError = (error, code = '') => patchGate({ error, errorCode: code });

export function showWorking(text) {
  showPanel('working', { text });
}

/** The first card: the places your vault can live. */
export function showWelcome({ message = '', tone = 'info' } = {}) {
  adoptAbort?.abort();
  showPanel('places', { message, tone });
}

/**
 * Something went wrong: what happened, the one thing to do, and always "Open another vault".
 * `deletable`: the vault on this device that couldn't be opened can be deleted from here;
 * `forgettable`: one that's gone can be forgotten.
 */
export function showError({ title, message, action = 'retry', actionLabel = 'Try again', deletable = false, forgettable = false }) {
  showPanel('problem', { title, message, action, actionLabel, deletable, forgettable });
}

/** The Vault tab's places: open the vault there. */
export function openPlace(provider) {
  if (DEMO) return openAccount();
  if (provider === 'local') return openDeviceVault();
  return signIn('', provider);
}

const SIGN_IN = { google: beginGoogleSignIn, microsoft: beginMicrosoftSignIn, dropbox: beginDropboxSignIn };
/** Leaves this page for the sign-in page of the cloud `provider`, asking for the account used last here. */
const goToSignIn = async (provider, options) => SIGN_IN[provider]({ clientId: clientIdOf(provider), loginHint: memory.readHint(provider), ...options });

/**
 * Dropbox can't be told which account to use: unless it's asked to let you choose, it signs in
 * whoever is signed in to it in this browser. When that isn't the account this browser used last
 * there: { email, last }, else null. (To be asked before the new account is remembered.)
 */
function unusualAccount(auth) {
  const last = memory.readHint(auth.provider);
  if (auth.provider !== 'dropbox' || auth.chosen || !last || last.toLowerCase() === auth.identity.email.toLowerCase()) return null;
  if (memory.cloudAccountId(auth.provider, last) === auth.identity.sub) return null; // the same one, under a new name
  return { email: auth.identity.email, last };
}
let notTheUsual = null; // the last sign-in here was one of those
const unusualHere = () => (state.provider === 'dropbox' && notTheUsual?.email === state.identity?.email ? notTheUsual : null);

/** What to know before going on in such an account, where Cancel is a way out ('' for any other). */
const unusualWords = (unusual) =>
  unusual ? `You’re signed in to Dropbox as ${unusual.email}, but this browser last used ${unusual.last} there. For that account’s vault, choose Cancel, then open Dropbox again.` : '';

/** Clouds whose next sign-in pop-up asks which account: the last one had no vault, or wasn't the one meant. */
const askWhich = new Set();

/**
 * Before signing in to Dropbox again after it ended Secure Box's access before its time: says that
 * a deleted folder has to be restored first, as the sign-in hides it. Resolves true to go on.
 */
const restoredFirst = (provider) => ask('signInAgain', { ...reconnectWords(provider, true, { open: false }), signIn: true }).then(Boolean);
const mayHaveToRestore = (provider) => provider === 'dropbox' && memory.dropboxEnded();

export async function signIn(prompt = '', provider = currentProvider()) {
  if (DEMO) return openAccount();
  if (provider === 'local') return openDeviceVault();
  if (mayHaveToRestore(provider) && !(await restoredFirst(provider))) return undefined;
  noteLeaving(provider);
  if (prompt === 'select_account') memory.clearHint(provider);
  memory.rememberProvider(provider);
  state.provider = provider;
  showWorking(`Redirecting to ${companyName(provider)}…`);
  return goToSignIn(provider, { prompt }).catch((err) => {
    beforeSignIn = null; // it never left
    showWelcome({ message: err.message, tone: 'error' });
  });
}

export function retry() {
  if (currentProvider() === 'local' && !DEMO) return openDeviceVault();
  if (DEMO || (state.auth && state.auth.expiresAt - Date.now() > 120_000)) return openAccount();
  return signIn('', currentProvider());
}

/** The main button of a problem card ('signin:dropbox': sign in to that cloud). */
export function problemAction(action) {
  if (action.startsWith('signin:')) return signIn('', action.slice('signin:'.length));
  const run = {
    retry: () => retry(),
    reload: () => location.reload(),
    'signin-consent': () => signIn('consent', currentProvider()),
    'device-relocate': () => relocateDevice(),
    'device-allow-again': () => allowDeviceAgain(),
    'show-welcome': () => showWelcome(),
    'bring-over': () => bringOver(),
    report: () => openPage(REPORT_PROBLEM),
    'device-restore-damaged': () => restoreDamagedDevice(),
    'keyring-restore': async () => (await loadPart(() => import('./damaged.js'))).restoreKeyringBackup(),
  }[action];
  return (run || retry)();
}

export function useAuth(auth) {
  auth.provider ||= 'google';
  state.auth = auth;
  state.auths = { ...state.auths, [auth.provider]: auth };
  state.provider = auth.provider;
  state.identity = auth.identity;
  memory.saveHint(auth.identity.email, auth.provider);
  memory.rememberProvider(auth.provider);
  if (auth.provider === 'dropbox' && auth.expiresAt) memory.dropboxSignedIn(); // (0: another window's, which is over)
  publish();
}

/**
 * A cloud sign-in in a pop-up, while Secure Box stays unlocked (or on the card). Must come from a
 * click. `chooseAccount`: the account chooser, for an account other than the one used before;
 * `loginHint`: the account to sign in again (by default the one used last here). `clientId`:
 * through another of Secure Box's connections to that cloud (its previous one, bringover.js);
 * `previous` ({ identity }): the Microsoft account it must be; `expectedSub`: the Google or
 * Dropbox account it must be. `onAnswer`: you're done in the pop-up (cloud.js, reconnectNow).
 */
export async function signInPopup(provider, { signal, chooseAccount = askWhich.has(provider), loginHint = memory.readHint(provider), expectedSub, clientId = clientIdOf(provider), previous, onAnswer } = {}) {
  if (mayHaveToRestore(provider) && !(await restoredFirst(provider))) throw new DropboxError('cancelled', 'Cancelled.');
  const prompt = chooseAccount ? 'select_account' : '';
  const asked = { clientId, loginHint: chooseAccount ? '' : loginHint, prompt, signal, onAnswer };
  const auth =
    provider === 'microsoft'
      ? await reconnectMicrosoftWithPopup({ ...asked, previous })
      : await (provider === 'dropbox' ? reconnectDropboxWithPopup : reconnectWithPopup)({ ...asked, expectedSub });
  askWhich.delete(provider);
  if (provider === 'dropbox') memory.dropboxSignedIn();
  return { ...auth, provider };
}

// ===========================================================================
// Unlock, create, recover
// ===========================================================================
export async function openAccount() {
  showWorking('Opening your Secure Box…');
  try {
    state.loaded = await state.backend.load();
    state.keyringDoc = state.loaded.keyring ? await readKeyring() : null;
    if (state.keyringDoc === DAMAGED) {
      state.keyringDoc = null;
      return await (await loadPart(() => import('./damaged.js'))).restoreKeyring();
    }
    const note = state.loaded.vault && movedNote(state.loaded.vault.text);
    // The vault moved away from here (from another device, say): where it went, and the way there.
    if (note) showPanel('vault-moved', { to: note.to, at: note.at, text: movedTo(note, state.provider) });
    else if (!state.keyringDoc && state.loaded.vault) showPanel('missing-keyring');
    // Nothing here, but the vault is in the Google Drive bin: it can come back as it was.
    else if (!state.keyringDoc && state.loaded.inBin) showPanel('vault-missing', { kind: 'bin' });
    // A vault an earlier version of Secure Box made (Google Drive finds it apart, by its old tags).
    else if (!state.keyringDoc && state.loaded.otherVersion === 'here') {
      showError({
        title: 'This vault is from another version',
        message: `Your ${providerName()} has a vault made by another version of Secure Box, so this one can’t open it. To start over, move the “Secure Box” folder in your Google Drive to the bin, then try again.`,
      });
    }
    // ...and that vault is in the bin now, put there to start over: a new vault can be made here.
    else if (!state.keyringDoc && state.loaded.otherVersion === 'bin') {
      memory.forgetCloudVault(state.provider, state.identity?.email);
      showStart();
    }
    // Nothing here while Secure Box moves over from its previous connection to this cloud (a new
    // Google project, Microsoft or Dropbox app sees nothing the old one made): the vault can be there.
    else if (!state.keyringDoc && previousClientId(state.provider)) showPanel('vault-missing', { kind: 'previous', had: memory.hadCloudVault(state.provider, state.identity?.email) });
    // Nothing here, and this browser last opened a vault here as another app: it's still there,
    // out of this app's sight, and the cloud's own download is the way back.
    else if (!state.keyringDoc && memory.hadCloudVault(state.provider, state.identity?.email) && ![cloudApp(state.provider), ''].includes(memory.cloudVaultApp(state.provider, state.identity?.email))) {
      showPanel('vault-missing', { kind: 'app' });
    }
    // Nothing here, but this account had a vault: it was deleted outside Secure Box.
    else if (!state.keyringDoc && memory.hadCloudVault(state.provider, state.identity?.email)) showPanel('vault-missing', { kind: 'cloud', inBin: await stillInBin(state.backend) });
    else if (!state.keyringDoc) showStart();
    else showUnlock();
  } catch (err) {
    handleError(err);
  }
}

const DAMAGED = Symbol('damaged');

/**
 * The key ring just loaded, read again up to twice when it can't be read (a download cut off
 * part-way, say); DAMAGED when it still can't be.
 */
async function readKeyring() {
  for (let attempt = 0; ; attempt++) {
    try {
      return parseKeyring(state.loaded.keyring);
    } catch (err) {
      if (err?.code !== 'bad-keyring') throw err;
      if (attempt >= 2) return DAMAGED;
      state.loaded = await state.backend.load();
      if (!state.loaded.keyring) return null;
    }
  }
}

/** Vault-missing card (Google Drive) → Restore it: takes the vault out of the bin, then opens it. */
export async function restoreFromBin() {
  showWorking('Taking your vault out of the bin…');
  try {
    await state.backend.restoreFromBin();
    await openAccount();
  } catch (err) {
    handleError(err, { title: 'Couldn’t take your vault out of the bin' });
  }
}

/** Vault-missing card (a cloud) → Start a new vault: Secure Box forgets the deleted one here. */
export function startOverInCloud() {
  memory.forgetCloudVault(state.provider, state.identity?.email);
  showStart();
}

export function showUnlock(error = '') {
  recoveryText = ''; // a recovery key read from a kit, if Forgot master password was left unused
  showPanel('unlock', { error, status: state.lockMessage, unusual: unusualHere(), demoPassword: DEMO ? DEMO_PASSWORD : '' });
  state.lockMessage = '';
}

/** Whether master key `master` is in use: the open vault's, a vault's opened this session, or one waiting for its vault. */
const masterInUse = (master) => state.master === master || state.pendingApp?.master === master || [...(state.masters?.values() || [])].some((entry) => entry.master === master);

/** Wipes the bytes of a master key unlocked for a moment that nothing open uses (any more). */
export function letGoOfMaster(master) {
  if (master?.key && !masterInUse(master)) wipe(master.key);
}

/** Why a master password didn't open the key ring, as helpfully as this browser can say. */
function wrongPasswordText(err, doc) {
  if (err.code !== 'wrong-password') return err.message;
  const known = memory.keyringMemory(doc?.kid);
  const claimed = Number(doc?.revision) || 0;
  if (known?.passwordRevision && claimed < known.passwordRevision) {
    // This copy missed a master password change made elsewhere (#19).
    const when = new Date(known.passwordChangedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    return `This vault still has your previous master password: you changed it on ${when} in another vault. Enter the previous one once, and this vault takes the new one.`;
  }
  return 'That master password is not correct.';
}

export async function unlock(password) {
  if (!state.keyringDoc) return showWelcome(); // nothing to unlock here (any more)
  if (!password) return setGateError('Enter your master password.');
  setGateError('');
  try {
    let master;
    try {
      master = await unlockWithPassword(state.keyringDoc, password);
    } catch (err) {
      // Changed the master password in another vault? This device may already have the new key ring.
      const newer = err instanceof KeyringError ? await newerKeyringHere(state.keyringDoc) : null;
      if (!newer) throw err;
      master = await unlockWithPassword(newer, password);
      state.keyringDoc = newer;
    }
    await openVault(master);
  } catch (err) {
    if (err instanceof KeyringError) setGateError(wrongPasswordText(err, state.keyringDoc), err.code);
    else handleError(err);
  }
}

export async function openVault(master, { unlockedAt } = {}) {
  const cipher = await cipherFor(master);
  if (!state.loaded.vault) {
    state.pendingApp = { master, cipher };
    showPanel('missing-vault');
    return;
  }
  let { text, rev } = state.loaded.vault;
  let vault = null;
  for (let attempt = 0; !vault; attempt++) {
    try {
      const envelope = parseEnvelope(text);
      if (envelope.kid !== master.kid) throw new VaultError('wrong-key', 'Your vault and key ring belong to different keys. Restore the matching files from the trash (recycle bin) where they’re stored.');
      vault = await cipher.open(envelope);
    } catch (err) {
      if (!isDamage(err)) throw err;
      if (attempt < 2) {
        // Read it again: a download cut off part-way, say.
        ({ text, rev } = await state.backend.readVault());
        continue;
      }
      // Still damaged: an earlier version, if one opens and it's wanted.
      const restored = await (await loadPart(() => import('./damaged.js'))).restoreVault({ cipher, rev });
      if (!restored) return;
      ({ vault, rev } = restored);
    }
  }
  enterApp({ master, cipher, vault, rev, unlockedAt });
}

export async function startNewVault() {
  const { master, cipher } = state.pendingApp;
  showWorking('Creating an empty vault…');
  try {
    const vault = emptyVault();
    const rev = await state.backend.createVault(await cipher.seal(vault), master.kid);
    enterApp({ master, cipher, vault, rev });
  } catch (err) {
    handleError(err, { title: 'Couldn’t create your vault' });
  }
}

export async function createAccount(password, confirm) {
  const problem = passwordProblem(password, confirm);
  if (problem) return setGateError(problem);
  setGateError('');
  try {
    const { doc, master, recovery } = await createKeyring(password);
    const cipher = await cipherFor(master);
    const vault = emptyVault();
    const rev = await state.backend.create({ keyringText: serializeKeyring(doc), vaultText: await cipher.seal(vault), kid: master.kid });
    state.keyringDoc = doc;
    memory.rememberKeyring(master.kid, trustedRevision(doc));
    state.pendingApp = { master, cipher, vault, rev };
    state.pendingKit = recovery;
    showPanel('kit', { id: recovery.id });
  } catch (err) {
    handleError(err, { title: 'Couldn’t create your vault' });
  }
}

// ---------------------------------------------------------------------------
// A place with no vault yet. First the question that decides everything: is this the first
// vault (create a master password), or one more for the master password you already have?
// ---------------------------------------------------------------------------
export function showStart() {
  const here = currentProvider();
  const known = knownVaultsElsewhere(here);
  showPanel('start', {
    title: here === 'local' ? 'No vault on this device yet' : `No vault in your ${providerName(here)} yet`,
    hint: known.length ? `You’ve used Secure Box with ${listOf(known)} in this browser. To keep that master password, choose “No, I already have one”.` : '',
    suggested: known.length > 0,
    unusual: unusualHere(),
  });
}

export const showCreate = () => showPanel('create');

// ---------------------------------------------------------------------------
// One more vault for the master password you already have, in two steps: bring the key ring of a
// vault you have (a cloud signs in, in a pop-up; this device's is read here; or a key ring backup
// file), then unlock it. When Secure Box is unlocked, switching vaults does all this.
// ---------------------------------------------------------------------------
let adoptAbort = null; // cancels a sign-in pop-up that's still open

export async function showAdopt() {
  state.adoptDoc = null;
  const here = currentProvider();
  const sources = DEMO ? [] : readyClouds().filter((p) => p !== here);
  showPanel('adopt', {
    step: 'source',
    intro: `Your new ${placeOfVault(here)} starts empty, and opens with the same master password and Emergency Kit as your other vaults.`,
    sources,
    local: '',
  });
  if (here !== 'local') {
    // This device's vault is offered once one is found.
    const vaults = await findLocalVaults({ demo: DEMO }).catch(() => []);
    const pick = vaults.find((v) => v.kid === memory.deviceChoice()?.kid) || vaults[0];
    if (pick && state.gate.panel === 'adopt') patchGate({ local: pick.where === 'folder' ? `Its vault in ${folderPath(pick.name)}` : 'Its vault in this browser' });
  }
}

const adoptWaiting = (waiting, cancellable = false) => patchGate({ waiting, cancellable });

/** What went wrong while bringing a key ring from `place`, and what to do instead. */
function adoptProblem(err, place) {
  if (err?.code === 'popup-closed') return `The ${place} sign-in window was closed before you signed in. Choose ${place} again when you’re ready.`;
  if (err?.code === 'network') return `Couldn’t reach ${place} just now. Check your connection and try again, or bring the key ring another way.`;
  if (err?.code === 'popup-blocked') return err.message;
  if (err?.code === 'other-version') return `${err.message} Go back and choose “Yes, it’s my first” to start afresh.`;
  if (err?.code === 'bad-keyring') return `The key ring in ${place} is damaged. Bring it another way, for example from a key ring backup.`;
  if (cloudOf(err)) return `${place} said: ${err.message}`;
  return err?.message || String(err);
}

/** Fetches the key ring of the vault in `from` (a cloud, or 'local'). */
export async function adoptFrom(from) {
  const place = from === 'local' ? 'this device' : providerName(from);
  setGateError('');
  adoptAbort = new AbortController();
  try {
    let text;
    let found;
    if (from === 'local') {
      adoptWaiting('Reading the key ring on this device…');
      const vaults = await findLocalVaults({ demo: DEMO });
      const pick = vaults.find((v) => v.kid === memory.deviceChoice()?.kid) || vaults[0];
      if (!pick) throw new Error('There’s no vault on this device any more.');
      if (pick.where === 'folder' && !pick.ready && !(await allowFolder(pick.handle))) throw new Error('Secure Box wasn’t allowed to open its folder.');
      text = (await createLocalBackend({ where: pick.where, handle: pick.handle || null, kid: pick.kid, demo: DEMO, existing: true }).load()).keyring;
      if (!text) throw new Error('The vault on this device has no key ring.');
      found = pick.where === 'folder' ? `The key ring of your vault in ${folderPath(pick.name)}` : 'The key ring of your vault in this browser';
    } else {
      adoptWaiting(`Sign in with ${companyName(from)} in the pop-up window…`, true);
      const auth = await signInPopup(from, { signal: adoptAbort.signal, onAnswer: () => adoptWaiting('Signing in…', true) });
      if (!auth.driveGranted) throw new Error(`Secure Box needs access to ${place}. Try again, and allow it when ${companyName(from)} asks.`);
      auth.provider = from;
      state.auths = { ...state.auths, [from]: auth }; // switching to that vault later needs no new sign-in
      memory.saveHint(auth.identity.email, from);
      adoptWaiting(`Fetching the key ring from ${place}…`);
      text = (await backendFor(auth).load()).keyring;
      if (!text) {
        askWhich.add(from);
        throw new Error(`There’s no Secure Box vault in ${place} for ${auth.identity.email}. If yours is in another ${companyName(from)} account, try again and sign in with that one.`);
      }
      found = `The key ring of your ${place} vault (${auth.identity.email})`;
    }
    state.adoptDoc = parseKeyring(text);
    patchGate({ step: 'unlock', found, waiting: '', error: '' });
  } catch (err) {
    state.adoptDoc = null;
    patchGate({ waiting: '', error: err?.code === 'cancelled' ? '' : adoptProblem(err, place) });
  } finally {
    adoptAbort = null;
  }
}

export const adoptStop = () => adoptAbort?.abort();

export function adoptChange() {
  state.adoptDoc = null;
  patchGate({ step: 'source', found: '', error: '' });
}

/** A key ring backup file, chosen on the card. */
export async function adoptKeyringFile(file) {
  if (!file) return;
  setGateError('');
  const text = await file.text();
  try {
    state.adoptDoc = parseKeyring(text);
    patchGate({ step: 'unlock', found: `The key ring backup “${file.name}”` });
  } catch (err) {
    state.adoptDoc = null;
    if (keyFileKind(text) === 'kit') return setGateError('That’s an Emergency Kit, not a key ring backup. A key ring backup is the .json file saved with ⋯ → Key ring backup.');
    setGateError(err?.code === 'other-version' ? adoptProblem(err) : 'That file isn’t a Secure Box key ring backup. It’s the .json file saved with ⋯ → Key ring backup.');
  }
}

export async function adoptKeyring(secret) {
  const doc = state.adoptDoc;
  if (!doc) return setGateError('First choose where one of your vaults is.');
  if (!secret) return setGateError('Enter your master password.');
  setGateError('');
  try {
    let master;
    try {
      master = await unlockWithPassword(doc, secret);
    } catch (err) {
      if (!(err instanceof KeyringError)) throw err;
      // An Emergency Kit recovery key opens it too.
      master = await unlockWithRecovery(doc, secret).catch(() => {
        throw new KeyringError('wrong-password', 'That master password (or recovery key) doesn’t open this key ring.');
      });
    }
    memory.rememberKeyring(master.kid, await verifyRevision(doc, master));
    const cipher = await cipherFor(master);
    const vault = emptyVault();
    const rev = await state.backend.create({ keyringText: serializeKeyring(doc), vaultText: await cipher.seal(vault), kid: master.kid });
    state.keyringDoc = doc;
    state.adoptDoc = null;
    enterApp({ master, cipher, vault, rev });
    toast(`${yourVault(state.provider).replace(/^y/, 'Y')} is ready, with the same master password`);
  } catch (err) {
    if (err instanceof KeyringError) setGateError(err.message, err.code);
    else handleError(err, { title: 'Couldn’t create your vault' });
  }
}

// ---------------------------------------------------------------------------
// Emergency Kit (right after creating a master password)
// ---------------------------------------------------------------------------
export function downloadKit(recovery = state.pendingKit) {
  downloadFile(`Secure Box Emergency Kit (${recovery.id}).txt`, emergencyKitText({ email: state.identity?.email, recovery }), 'text/plain;charset=utf-8');
}

/** Another way to keep it, where downloads don't land anywhere visible (#19). */
export const copyRecoveryKey = (recovery = state.pendingKit) => copyAndTell(recovery.text, { label: 'Recovery key' });

export const pendingRecoveryKey = () => state.pendingKit?.text || '';

export function finishKit() {
  state.pendingKit = null;
  enterApp(state.pendingApp);
  toast('Your vault is ready');
}

// ---------------------------------------------------------------------------
// Forgot the master password: the Emergency Kit sets a new one
// ---------------------------------------------------------------------------
let recoveryText = '';

export function showRecover() {
  recoveryText = '';
  showPanel('recover', { deletable: isDevice() }); // a cloud vault is deleted in the cloud, not from here
}

export async function recoverKitFile(file) {
  if (!file) return;
  const text = await file.text();
  if (keyFileKind(text) === 'keyring') return setGateError('That’s a key ring backup, not an Emergency Kit. Choose the “Secure Box Emergency Kit” .txt file.');
  try {
    recoveryText = recoveryKeyFromKit(text);
    patchGate({ fileName: file.name, error: '' });
  } catch (err) {
    setGateError(err.message);
  }
}

export async function recover({ key, password, confirm }) {
  const recovery = key.trim() || recoveryText;
  if (!recovery) return setGateError('Load your Emergency Kit file or type the recovery key from it.');
  const problem = passwordProblem(password, confirm);
  if (problem) return setGateError(problem);
  setGateError('');
  try {
    const master = await unlockWithRecovery(state.keyringDoc, recovery);
    await verifyRevision(state.keyringDoc, master);
    const doc = await withNewPassword(state.keyringDoc, master, password, { after: memory.keyringMemory(master.kid)?.revision || 0 });
    await state.backend.saveKeyring(serializeKeyring(doc));
    state.keyringDoc = doc;
    memory.rememberKeyring(master.kid, trustedRevision(doc), { passwordChanged: true });
    recoveryText = '';
    await openVault(master);
    toast('Master password changed — you’re in');
  } catch (err) {
    if (err instanceof KeyringError) setGateError(err.message, err.code);
    else handleError(err);
  }
}

// ---------------------------------------------------------------------------
// Problems: what happened and the way on
// ---------------------------------------------------------------------------
/** Where a problem with Secure Box itself is reported. */
const REPORT_PROBLEM = 'https://github.com/CybermindDBS/secure-box/issues/new';

/** The cloud a failure came from ('google', 'microsoft', 'dropbox'), or '' for anything else. */
const cloudOf = (err) => (err instanceof GoogleError ? 'google' : err instanceof MicrosoftError ? 'microsoft' : err instanceof DropboxError ? 'dropbox' : '');

/**
 * A sign-in that failed because of Secure Box's own registration at Google, Microsoft or Dropbox:
 * what happened, and Report the problem.
 */
export function showRegistrationProblem(err) {
  showError({ title: err.title, message: err.body, action: 'report', actionLabel: 'Report the problem' });
}

/**
 * What went wrong while `doing` something at the Vault tab (opening a vault, unless it says
 * otherwise), and the way on: the cause in words (core/failure.js), and that the vault is safe.
 */
export function handleError(err, { title = 'Can’t open your vault right now' } = {}) {
  console.error(err);
  const from = cloudOf(err);
  if (from) {
    const { name, company } = cloud(from);
    if (err.code === 'expired') return showError({ title: 'Please sign in again', message: err.message, action: `signin:${from}`, actionLabel: `Continue with ${company}` });
    // Its folder wasn't allowed when signing in: signing in again asks for it.
    if (err.code === 'drive-scope') return showError({ title: `${name} access is needed`, message: err.message, action: 'signin-consent', actionLabel: `Continue with ${company}` });
    if (err.code === 'registration') return showRegistrationProblem(err);
    if (err.code === 'drive-disabled') return showError({ title: 'Turn on the Google Drive API', message: err.message });
    // Whatever else: why, what to do (core/failure.js), and that nothing happened to the vault.
    return showError({ title, message: `${err.message} Your vault is safe where it is.` });
  }
  if (err instanceof LocalError && err.code === 'gone') return showMissingDevice(err.message);
  if (err instanceof LocalError && err.code === 'permission' && isDevice()) return showError({ title, message: err.message, action: 'device-allow-again', actionLabel: 'Allow it again' });
  if (err instanceof LocalError && err.why) return showError({ title, message: `${err.message}${err.unchanged ? ' Your vault on the disk wasn’t changed.' : ''}` });
  if ((err instanceof KeyringError || err instanceof VaultError) && err.code === 'other-version') {
    const startOver = isDevice() ? 'You can delete it below and start over.' : startOverWords(state.provider, 'reload this page');
    return showError({ title: 'This vault is from another version', message: `${err.message} ${startOver}`, deletable: isDevice() });
  }
  if ((err instanceof KeyringError || err instanceof VaultError) && err.code === 'newer-version') {
    return showError({ title: 'This vault is from a newer version', message: `${err.message} Reload this page to get the newest Secure Box, then try again.`, action: 'reload', actionLabel: 'Reload' });
  }
  if (err instanceof VaultError || err instanceof KeyringError) return showError({ title: 'Couldn’t open your vault', message: err.message, deletable: isDevice() });
  return showError({ title: 'Something went wrong', message: err?.message || String(err) });
}

// ===========================================================================
// Unlocked
// ===========================================================================
let arrivingTimer = 0;

/** A vault that has just appeared rises in, a few rows at a time. */
export function markArriving() {
  state.arriving = Date.now();
  clearTimeout(arrivingTimer);
  arrivingTimer = setTimeout(() => {
    state.arriving = 0;
    publish();
  }, 900);
}

export function enterApp({ master, cipher, vault, rev, unlockedAt = Date.now() }) {
  // A window that joined another keeps that window's unlock time, so the session limit still holds.
  Object.assign(state, { master, cipher, vault, rev, lastSync: Date.now(), unlocked: true, unlockedAt, pendingApp: null });
  recoveryText = '';
  noteActivity();
  channel?.postMessage({ type: 'unlocked', sub: state.identity?.sub });
  state.provider ||= state.backend?.provider || 'google';
  state.masters = new Map([[master.kid, { master, keyringDoc: state.keyringDoc }]]);
  state.kids = { ...state.kids, [state.provider]: master.kid };
  if (isDevice()) memory.rememberDeviceChoice({ kid: master.kid, where: state.backend.where });
  else memory.rememberCloudVault(state.provider, state.identity, master.kid, cloudApp(state.provider));
  memory.rememberProvider(state.provider);
  // The tab: back to the tools if they asked for the unlock (or you were there), else the
  // vault's tab you used last.
  const fromTools = state.returnTo === 'tools';
  const toTools = fromTools || state.section === 'tools';
  state.returnTo = null;
  state.section = toTools ? 'tools' : pref('section');
  state.gate = { panel: 'unlocked' };
  markArriving();
  replaceNav();
  setSyncStatus('idle');
  refreshDeviceStatus();
  if (isDevice()) checkStrays();
  startAutoLock();
  publish();
  if (fromTools) tools.afterUnlock(); // a message waiting to be read opens now
  files.vaultChanged(); // and encrypted copies still to delete from earlier get another try
  files.checkCopies(); // and ones deleted outside Secure Box are marked
  setTimeout(noteStorage, 2500); // almost full? Said once, after the vault has settled in
  // Every copy of the key ring this device can reach goes to the newest revision.
  verifyRevision(state.keyringDoc, master)
    .then((revision) => {
      memory.rememberKeyring(master.kid, revision);
      return spreadKeyring();
    })
    .catch((err) => console.warn('Key ring check:', err));
}

// ===========================================================================
// Switching vaults without locking. The open vault steps aside at once and a loader takes its
// place inside Passwords and Files; then the other vault rises in. If it doesn't open, the vault
// that was open comes back the same way.
// ===========================================================================
const SWITCH_MIN_MS = 650; // a loader that flashes for a frame reads as a glitch, not a step

export const switchTitle = (provider) => `Opening ${yourVault(provider)}`;

function switchStepText(provider, step) {
  return (
    {
      signin: `Sign in with ${companyName(provider)} in the pop-up window`,
      signedin: 'Signing in…',
      find: 'Looking for your vault on this device…',
      load: provider === 'local' ? 'Reading your encrypted vault…' : `Fetching your encrypted vault from ${providerName(provider)}…`,
      decrypt: 'Decrypting it with your master key…',
      own: 'This vault has its own master password…',
      create: 'Setting up your new vault…',
    }[step] || 'Just a moment…'
  );
}

function beginSwitching(provider) {
  state.switching = { provider, step: switchStepText(provider), since: performance.now() };
  crossFade(() => publish({ now: true })).catch((err) => console.warn('Switching:', err));
}

function setSwitchStep(step) {
  if (!state.switching) return;
  state.switching = { ...state.switching, step: switchStepText(state.switching.provider, step) };
  publish();
}

/** Keeps the loader up long enough to read as a step rather than a flicker. */
async function settleSwitching() {
  const left = SWITCH_MIN_MS - (performance.now() - (state.switching?.since ?? 0));
  if (left > 0) await pause(left);
}

/** The other vault didn't open (cancelled, declined or failed): the open one comes back. */
async function returnToOpenVault() {
  if (!state.switching) return;
  if (!state.unlocked) {
    state.switching = null; // locking: the page reloads
    return;
  }
  await crossFade(() => {
    state.switching = null;
    markArriving();
    publish({ now: true });
  }).catch((err) => console.warn('Switching back:', err));
}

/**
 * Switching to a place with no vault in it: whether to make a new, empty one there, once it's said
 * what became of the one that was there (as the cards at sign-in say it). `doc`: its key ring is
 * there without it; `note`: it moved away; `unusual`: signed in as someone else than usual.
 */
async function askForNewVault(provider, { backend, email, doc, note, unusual }) {
  const { name, company } = cloud(provider);
  const place = DEMO ? 'the demo vault' : providerName(provider);
  const isNew = `${DEMO ? 'demo' : place} vault starts empty and opens with your current master password and Emergency Kit.`;
  const about = unusualWords(unusual);
  const question = (title, message, choice) =>
    ask('choose', { title, message: message.filter(Boolean).join(' '), cancelLabel: unusual ? 'Cancel' : 'Not now', stack: true, choices: [{ id: 'new', label: 'Set up a new vault', ...choice }] }).then(Boolean);

  if (doc) {
    const from = provider === 'local' ? 'this device' : `your ${place}`;
    return question(
      'Vault file not found',
      [`Your key ring is fine, but Secure Box Vault.json is missing from ${from}. Restore it from ${binOf(provider)} and open it again — or start over with an empty vault.`, about],
      { label: 'Start a new, empty vault' },
    );
  }
  const known = !note && !DEMO && provider !== 'local' && memory.hadCloudVault(provider, email);
  // Secure Box connects to this cloud as another app than the one that made the vault (openAccount).
  if (!note && (previousClientId(provider) || (known && ![cloudApp(provider), ''].includes(memory.cloudVaultApp(provider, email))))) {
    return question(known ? `Secure Box can’t see your vault in ${name}` : 'Had a vault here before?', [
      `Secure Box now connects to ${name} as a new app, which doesn’t see what the old one made. ${known ? 'Your vault is still there' : `If you had a vault in this ${company} account, it’s still there`}: to bring it over, lock this vault, then open ${name}.`,
      about,
    ]);
  }
  if (known) {
    const listed = await stillInBin(backend);
    const canComeBack = listed && Boolean(cloud(provider).ownFolder);
    return question(`Your vault isn’t in your ${name} any more`, [missingVaultText(provider, listed, 'open it again'), about, `A new ${isNew}`], { primary: !canComeBack });
  }
  return confirmDialog({
    title: note ? `Your vault isn’t in ${place} any more` : `Set up ${providerName(provider)}?`,
    message: [
      note ? `It was ${movedTo(note, provider)}.` : '',
      about,
      provider === 'local'
        ? 'Your vault on this device starts empty and opens with your current master password and Emergency Kit. Nothing in it is uploaded.'
        : `${note ? 'A new' : 'Your new'} ${isNew}`,
    ].filter(Boolean).join(' '),
    confirmLabel: note ? 'Set up a new vault' : 'Set it up',
    cancelLabel: note && !unusual ? 'Not now' : undefined,
  });
}

/**
 * Another vault didn't open. When it's the browser that won't open a folder, there's more to read;
 * with "File editing" off, it stays until pressed, as the way on is in the browser's settings.
 */
function tellNotOpened(err) {
  if (err?.code === 'editing-off') return toast('Couldn’t open this device', 'error', { detail: err.message, button: 'Got it' });
  if (err?.code === 'folder-window') return toast('Couldn’t open this device', 'error', { detail: err.message });
  return toast(err?.message || 'Couldn’t open that vault.', 'error');
}

/**
 * Opens another vault without locking: the master key stays in memory, so a vault with the same
 * key opens without a password, and a place without a vault gets one, with the same password.
 */
export async function switchVault(provider) {
  if (!PROVIDERS.includes(provider) || provider === state.provider || !state.unlocked || state.switching) return;
  if (tools.busy()) return toast('Finish or cancel the encryption that’s running first.', 'error');
  if (!(await leaveEditing())) return; // a text file's unsaved changes: only once let go
  if (files.unfinished()) {
    // Unfinished uploads (paused ones too) belong to this vault: stop them before another one opens.
    const ok = await confirmDialog({
      title: 'Stop the uploads?',
      message:
        state.provider === 'local'
          ? 'Some files haven’t finished saving to your vault on this device. Stop them and switch? They won’t be saved.'
          : `Some files haven’t finished uploading to your ${providerName()} vault. Stop them and switch? They won’t be saved.`,
      confirmLabel: 'Stop and switch',
    });
    if (!ok) return;
    await files.stopAll();
  }
  beginSwitching(provider);
  let opened = false;
  let backend = null;
  let goneHere = null; // this device's vault turned out deleted or moved outside Secure Box
  try {
    // Items still being saved go into the open vault first; ones that weren't saved are let go
    // (once you say so), or the open vault stays.
    if (!(await leaveUnsavedItems())) return;
    let auth = null;
    let unusual = null; // Dropbox signed in another account than the one used here last
    const kidThere = state.kids[provider];
    // Not that account, then: the next sign-in asks which one.
    const leaveUnusual = () => {
      if (!unusual) return;
      memory.saveHint(unusual.last, provider);
      state.kids = { ...state.kids, [provider]: kidThere };
      askWhich.add(provider);
    };
    if (provider === 'local') {
      setSwitchStep('find');
      backend = await deviceBackendForSession();
      if (!backend) return;
    } else if (DEMO) {
      backend = state.demoBackend;
    } else {
      auth = state.auths[provider];
      if (!auth || auth.expiresAt - Date.now() < 2 * 60_000) {
        setSwitchStep('signin');
        auth = await signInPopup(provider, { onAnswer: () => setSwitchStep('signedin') });
        unusual = unusualAccount(auth);
      }
      if (!auth.driveGranted) throw new Error(`Secure Box needs access to ${providerName(provider)}. Try again and allow it.`);
      auth.provider = provider;
      memory.saveHint(auth.identity.email, provider);
      backend = backendFor(auth);
    }
    setSwitchStep('load');
    let loaded = await backend.load();
    if (loaded.inBin) {
      if (!(await ask('choose', { title: VAULT_IN_BIN.title, message: VAULT_IN_BIN.text, choices: [{ id: 'restore', label: 'Restore it', primary: true }] }))) return;
      await backend.restoreFromBin();
      loaded = await backend.load();
    }
    // The vault that was here moved away: a new one can take its place (backend.create clears the note).
    const note = loaded.vault && movedNote(loaded.vault.text);
    if (note) loaded = { keyring: null, vault: null };
    let doc = loaded.keyring ? parseKeyring(loaded.keyring) : null;
    if (!doc && loaded.vault) {
      // Every vault keeps its key ring beside it, so this one's was deleted.
      throw new Error(
        provider === 'local'
          ? 'The vault on this device is missing its key ring file (Secure Box Key Ring.json).'
          : `Your ${providerName(provider)} vault is missing its key ring file. Restore “Secure Box Key Ring.json” from ${cloud(provider).theBin}, then try again.`,
      );
    }
    if (!loaded.vault && !(await askForNewVault(provider, { backend, email: auth?.identity.email, doc, note, unusual }))) return leaveUnusual();
    // The key rings this session has open: the open vault's, and any other unlocked since.
    state.masters.set(state.master.kid, { master: state.master, keyringDoc: state.keyringDoc });
    let entry = state.masters.get(state.master.kid);
    if (doc) {
      state.kids = { ...state.kids, [provider]: doc.kid };
      if (doc.kid !== state.master.kid) {
        // A vault with its own key ring (its own master key, even if its password is the same).
        entry = state.masters.get(doc.kid);
        if (!entry) {
          setSwitchStep('own');
          const master = await askOwnPassword(doc, provider, unusualWords(unusual));
          if (!master) leaveUnusual();
          if (!master || !state.unlocked) return;
          await verifyRevision(doc, master);
          entry = { master, keyringDoc: doc };
          state.masters.set(doc.kid, entry);
        }
      }
    }
    const cipher = await cipherFor(entry.master);
    let vault;
    let rev;
    if (!doc) {
      // Nothing there: a vault with the same master password.
      setSwitchStep('create');
      await freshenOpenKeyring();
      vault = emptyVault();
      rev = await backend.create({ keyringText: serializeKeyring(state.keyringDoc), vaultText: await cipher.seal(vault), kid: state.master.kid });
      doc = state.keyringDoc;
    } else {
      doc = await syncKeyring(doc, backend, entry);
      if (loaded.vault) {
        setSwitchStep('decrypt');
        const env = parseEnvelope(loaded.vault.text);
        vault = await cipher.open(env);
        rev = loaded.vault.rev;
      } else {
        setSwitchStep('create');
        vault = emptyVault();
        rev = await backend.createVault(await cipher.seal(vault), entry.master.kid);
      }
    }
    await settleSwitching();
    if (!state.unlocked) return;
    await crossFade(() => {
      state.switching = null;
      enterVault({ provider, backend, auth, keyringDoc: doc, cipher, vault, rev, master: entry.master });
      markArriving();
      publish({ now: true });
    });
    opened = true;
    toast(`Opened ${yourVault(provider)}`);
  } catch (err) {
    console.error(err);
    if (provider === 'local' && err?.code === 'gone') goneHere = Object.assign(err, { kid: err.kid || backend?.kid || '', where: err.where || backend?.where || 'browser' });
    else if (err?.code === 'popup-closed') toast(`The ${companyName(provider)} sign-in window was closed. ${yourVault(state.provider).replace(/^y/, 'Y')} stays open.`);
    else if (err?.code === 'expired') toast(`${providerName(provider)} access has ended`, 'error', { detail: 'Open that vault again to sign in.' });
    else if (err?.code !== 'cancelled') tellNotOpened(err);
  } finally {
    if (!opened) await returnToOpenVault();
  }
  if (!goneHere) return;
  // Asked once the open vault is back in view: the ways on, then this device's vault opens. When the
  // way chosen fails (a folder without a vault, say), they're asked again, unless no folder can be used.
  const again = await deviceVaultGone(goneHere).catch((err) => {
    tellNotOpened(err);
    return err?.code !== 'editing-off';
  });
  if (again) await switchVault('local');
}

/** Makes another vault the open one, without a reload. `master` is its master key. */
export function enterVault({ provider, backend, auth, keyringDoc, cipher, vault, rev, master = state.master }) {
  if (state.backend !== backend) rememberLeftVault(); // its downloads keep going
  if (auth) {
    state.auths = { ...state.auths, [provider]: auth };
    state.auth = auth;
    state.identity = auth.identity;
  } else {
    state.auth = null;
    state.identity = backend.identity;
  }
  Object.assign(state, { provider, backend, keyringDoc, cipher, vault, rev, master, lastSync: Date.now(), selectedId: null, query: '', chosen: new Set(), chosenAnchor: null });
  state.masters.set(master.kid, { master, keyringDoc });
  state.kids = { ...state.kids, [provider]: master.kid };
  state.loaded = null;
  state.revealed = new Set();
  memory.rememberProvider(provider);
  if (provider === 'local') memory.rememberDeviceChoice({ kid: master.kid, where: backend.where });
  else memory.rememberCloudVault(provider, state.identity, master.kid, cloudApp(provider));
  forgetStreams();
  files.reset();
  files.clearTransfers();
  if (state.section === 'vault') state.section = pref('section');
  replaceNav();
  setSyncStatus('idle');
  refreshDeviceStatus();
  if (provider === 'local') checkStrays();
  files.checkCopies();
  waitingVaultChanged(); // deletes waiting for room in this vault's storage
}

/** A vault with its own key ring: its master password (or recovery key), asked in place. Null if cancelled. */
function askOwnPassword(doc, provider, note = '') {
  return ask('ownKey', {
    doc,
    note,
    text: `Your ${placeOfVault(provider)} has its own key ring, so the master password you unlocked with doesn’t open it, even if it’s the same words. Enter the master password you use for it.`,
  });
}

/** The own-key dialog's button: resolves with the master key, or throws when it doesn't open. */
export async function openOwnKeyring(doc, secret) {
  try {
    return await unlockWithPassword(doc, secret);
  } catch (err) {
    if (!(err instanceof KeyringError)) throw err;
    return unlockWithRecovery(doc, secret).catch(() => {
      throw new KeyringError('wrong-password', 'That isn’t the master password (or recovery key) of this vault.');
    });
  }
}

// ===========================================================================
// Key rings: every copy goes to the newest revision
// ===========================================================================
/**
 * Keeps every copy of a key ring at the newest revision. `doc` was just read from `backend`;
 * `entry` is what this session knows of that key ring ({ master, keyringDoc }), by default the
 * open vault's. Returns the newest copy.
 */
async function syncKeyring(doc, backend, entry = { master: state.master, keyringDoc: state.keyringDoc }) {
  await verifyRevision(doc, entry.master);
  if (isNewer(doc, entry.keyringDoc)) {
    entry.keyringDoc = doc;
    memory.rememberKeyring(doc.kid, trustedRevision(doc));
    // The other copies catch up now for the open key ring (another key ring's do when its vault is open).
    if (entry.master.kid === state.master.kid) {
      state.keyringDoc = doc;
      spreadKeyring(backend).catch((err) => console.warn('Key ring update:', err));
    }
    return doc;
  }
  if (isNewer(entry.keyringDoc, doc)) await backend.saveKeyring(serializeKeyring(entry.keyringDoc)).catch((err) => console.warn('Key ring update:', err));
  return entry.keyringDoc;
}

/**
 * Brings every vault Secure Box can reach right now up to the newest key ring: the open one, the
 * one on this device and the clouds signed in this session. The newest copy anywhere wins.
 */
export async function spreadKeyring(alreadyDone = null) {
  if (!state.master) return;
  const kid = state.master.kid;
  const reach = [];
  if (state.backend && state.backend !== alreadyDone) reach.push(state.backend);
  const here = (await findLocalVaults({ demo: DEMO }).catch(() => [])).find((v) => v.kid === kid && v.ready);
  if (here && !(isDevice() && state.backend.where === here.where)) reach.push(createLocalBackend({ where: here.where, handle: here.handle || null, kid, demo: DEMO, existing: true }));
  for (const [provider, auth] of Object.entries(state.auths)) {
    if (auth && provider !== state.provider && auth.expiresAt - Date.now() > 60_000) reach.push(backendFor(auth));
  }
  const copies = [];
  for (const backend of reach) {
    try {
      const { keyring } = await backend.load();
      const copy = keyring ? parseKeyring(keyring) : null;
      if (copy?.kid === kid) {
        await verifyRevision(copy, state.master);
        copies.push({ backend, copy });
      }
    } catch (err) {
      console.warn('Key ring check:', err);
    }
  }
  const newest = copies.reduce((best, c) => (isNewer(c.copy, best) ? c.copy : best), state.keyringDoc);
  state.keyringDoc = newest;
  state.masters.set(kid, { master: state.master, keyringDoc: newest });
  memory.rememberKeyring(kid, trustedRevision(newest));
  for (const { backend, copy } of copies) {
    if (copy !== newest && isNewer(newest, copy)) await backend.saveKeyring(serializeKeyring(newest)).catch((err) => console.warn('Key ring update:', err));
  }
}

/** The key ring kept by this device's vault for `kid`, if it's newer than `than`: a fallback at unlock. */
async function newerKeyringHere(than) {
  const here = (await findLocalVaults({ demo: DEMO }).catch(() => [])).find((v) => v.kid === than.kid && v.ready);
  if (!here || (isDevice() && state.backend.where === here.where)) return null;
  try {
    const { keyring } = await createLocalBackend({ where: here.where, handle: here.handle || null, kid: than.kid, demo: DEMO, existing: true }).load();
    const copy = keyring ? parseKeyring(keyring) : null;
    return copy && serializeKeyring(copy) !== serializeKeyring(than) ? copy : null;
  } catch {
    return null;
  }
}

/**
 * Before changing the open key ring (master password, Emergency Kit, a new vault with it): read
 * the copy where the open vault keeps it, in case another window or device changed it since.
 * A change is then made on top of the newest copy, so it never undoes one made elsewhere (#19).
 */
export async function freshenOpenKeyring() {
  if (!state.master || !state.backend) return state.keyringDoc;
  try {
    const { keyring } = await state.backend.load();
    const copy = keyring ? parseKeyring(keyring) : null;
    if (copy?.kid === state.master.kid) {
      await verifyRevision(copy, state.master);
      if (isNewer(copy, state.keyringDoc)) {
        state.keyringDoc = copy;
        state.masters.set(copy.kid, { master: state.master, keyringDoc: copy });
        memory.rememberKeyring(copy.kid, trustedRevision(copy));
      }
    }
  } catch (err) {
    console.warn('Key ring check:', err);
  }
  return state.keyringDoc;
}

/** Another window changed key ring `kid`: read the copy beside the open vault, if it's that one. */
export async function refreshKeyringFromElsewhere(kid) {
  if (state.master?.kid !== kid || state.switching) return;
  await freshenOpenKeyring();
}

// ===========================================================================
// Other windows: open with the session of one that's unlocked
// ===========================================================================
let joining = false;

/**
 * Opens this window with the session of an unlocked one, if there is one. `ownAuth` is this
 * window's own cloud sign-in, if it has one. Returns true when it took over the screen.
 */
export async function joinOtherWindow(ownAuth = null) {
  if (!channel || joining || state.unlocked) return false;
  joining = true;
  let shared = null;
  try {
    shared = await requestSession();
    if (!shared || state.unlocked) return false;
    if (shared.vault?.provider === 'local') {
      // The other window has this device's vault open: open the same one.
      if (ownAuth) return false;
      const here = (await findLocalVaults({ demo: DEMO })).find((v) => v.kid === shared.vault.kid && v.where === shared.vault.where && v.ready);
      if (!here) return false;
      state.auth = null;
      state.provider = 'local';
      state.backend = deviceBackend({ where: here.where, handle: here.handle || null, kid: here.kid, existing: true });
      state.identity = state.backend.identity;
    } else if (!DEMO) {
      // Someone who just chose another account (or cloud) doesn't want this one.
      if (ownAuth && ownAuth.identity.sub !== shared.auth.identity.sub) return false;
      let auth = ownAuth;
      if (!auth) {
        // Nearly expired token: fetch our own in the background first, then join again on return.
        if (shared.auth.expiresAt - Date.now() < 2 * 60_000 && silentSignInAllowed()) {
          silentSignIn('');
          return true;
        }
        auth = { ...shared.auth, identity: { ...shared.auth.identity } };
      }
      useAuth(auth);
      state.backend = backendFor(auth);
    }
    showWorking('Opening your Secure Box…');
    await streamingStarted;
    if (!driveFresh(60_000)) await ensureDrive();
    state.loaded = await state.backend.load();
    state.keyringDoc = state.loaded.keyring ? parseKeyring(state.loaded.keyring) : null;
    if (state.keyringDoc?.kid !== shared.master.kid) {
      await openAccount(); // the key ring changed meanwhile: unlock normally
      return true;
    }
    await openVault(shared.master, { unlockedAt: shared.unlockedAt });
    if (state.unlocked) toast('Unlocked from your other Secure Box window');
    return true;
  } catch (err) {
    handleError(err);
    return true;
  } finally {
    joining = false;
    letGoOfMaster(shared?.master); // the other window's key, when this one didn't open with it
  }
}

function silentSignInAllowed() {
  const provider = memory.lastProvider();
  if (DEMO || !provider || provider === 'local' || !memory.readHint(provider)) return false;
  if (!cloudReady(provider) || (provider === 'dropbox' && (dropboxUnanswered() || memory.dropboxNeedsYou()))) return false;
  return Date.now() - memory.lastSilentSignIn() > 20_000;
}

function silentSignIn(reason) {
  memory.noteSilentSignIn();
  if (reason) memory.setLockReason(reason); // still explain the lock after the round trip
  const provider = memory.lastProvider() || 'google';
  noteLeaving(provider);
  if (provider === 'dropbox') memory.noteAskedDropbox();
  state.provider = provider;
  showWorking(`Signing in with ${companyName(provider)}…`);
  goToSignIn(provider, { silent: true }).catch(() => {
    beforeSignIn = null; // it never left
    showWelcome();
  });
}

