/**
 * The places a vault can live (Google Drive, OneDrive, Dropbox, this device) and how the screens
 * name them: the same words on the Vault tab, in the vault switcher and in every message.
 */
import { createCloudBackend, createDropboxBackend, createOneDriveBackend } from '../core/backend.js';
import { CLOUD_IDS, cloud, folderOf } from '../core/clouds.js';
import { localSupport } from '../core/localstore.js';
import { BROWSER_VAULT } from '../experiments.js';
import { VaultCipher } from '../core/vault.js';
import { deviceChoice, hadAnyCloudVault, lastProvider, noteDropboxEnded, readHint } from './memory.js';
import { DEMO, state } from './store.js';

export const PROVIDERS = [...CLOUD_IDS, 'local'];

/**
 * Where config.json says who Secure Box is to each cloud: its client id there (Dropbox calls it an
 * App key), and the one before it.
 */
const CLIENT_ID = {
  google: ['googleClientId', 'previousGoogleClientId'],
  microsoft: ['microsoftClientId', 'previousMicrosoftClientId'],
  dropbox: ['dropboxAppKey', 'previousDropboxAppKey'],
};

/**
 * Whether this copy of Secure Box can use `provider`: Google Drive always, another cloud once it's
 * set up (config.json). The demo's stand-in is Google Drive's.
 */
export const cloudReady = (provider) => provider === 'google' || (!DEMO && Boolean(clientIdOf(provider)));
/** The clouds a vault can be kept in here, in the order they're shown. */
export const readyClouds = () => CLOUD_IDS.filter(cloudReady);
export const currentProvider = () => state.provider || lastProvider() || 'google';
export const providerName = (provider = currentProvider()) => (provider === 'local' ? 'This device' : cloud(provider).name);
export const companyName = (provider = currentProvider()) => cloud(provider).company;
/** You signed in to `provider`, but didn't allow Secure Box to use it: what to do. (Google has a box to tick for it.) */
export const notAllowed = (provider) =>
  `Secure Box needs access to ${providerName(provider)}. Try again, and ${provider === 'google' ? 'tick the Google Drive permission' : 'allow it'} when ${companyName(provider)} asks.`;
export const isDevice = () => state.backend?.kind === 'local';
/** Where what's deleted at `provider` can be restored from. */
export const binOf = (provider) => (provider === 'local' ? 'the Recycle Bin (the Trash on a Mac)' : cloud(provider).theBin);

/**
 * Why a vault can't be kept on this device here, or '' when it can: in the production app that
 * takes a folder you choose, which only some browsers can open (and the demo never uses one).
 */
export function deviceUnavailable() {
  const support = localSupport();
  if (support.browser || (support.folder && !DEMO)) return '';
  if (DEMO) return 'The demo doesn’t keep a vault on this device.';
  return 'This browser can’t open a folder for Secure Box, so it can’t keep a vault on this device. Use Chrome or Edge on a computer, or Chrome on Android.';
}

/**
 * The app Secure Box connects to a cloud as, which decides what it can see there: Google Drive
 * shows an app only the files its Google Cloud project made (the number a client id starts
 * with), OneDrive and Dropbox only the folder they gave the app (the client id itself).
 */
export const appOf = (provider, clientId) => (cloud(provider).ownFolder ? String(clientId || '') : String(clientId || '').split('-')[0]);
export const clientIdOf = (provider) => String(state.config?.[CLIENT_ID[provider]?.[0]] || '').trim();
export const cloudApp = (provider) => (DEMO ? 'demo' : appOf(provider, clientIdOf(provider)));

/**
 * Secure Box's previous connection to `provider` (config.json, while vaults are brought over
 * from it after a switch to a new Google project, Microsoft or Dropbox app), or '' when there's none.
 */
export function previousClientId(provider) {
  if (DEMO) return state.demoPrevious ? 'demo' : '';
  const id = String(state.config?.[CLIENT_ID[provider]?.[1]] || '').trim();
  return id && appOf(provider, id) !== cloudApp(provider) ? id : '';
}

/** A place as the screens name it: the demo's stand-in for the clouds is the "Demo vault". */
export const placeName = (provider = currentProvider()) => (DEMO && provider === 'google' ? 'Demo vault' : providerName(provider));

/** "Google Drive vault", "vault on this device", "demo vault". */
export const placeOfVault = (provider) => (provider === 'local' ? 'vault on this device' : DEMO && provider === 'google' ? 'demo vault' : `${providerName(provider)} vault`);

/** "your Google Drive vault", "your vault on this device". */
export const yourVault = (provider) => `your ${placeOfVault(provider)}`;

/**
 * How to clear away a vault in the cloud `provider` that can't be opened, to start over there;
 * `then`: what to do after that.
 */
export function startOverWords(provider, then) {
  const { name, ownFolder } = cloud(provider);
  return ownFolder ? `To start over, delete what’s in “Apps/${folderOf(provider)}” in your ${name}, then ${then}.` : `To start over, move the “Secure Box” folder in your ${name} to the bin, then ${then}.`;
}

const BACKENDS = { google: createCloudBackend, microsoft: createOneDriveBackend, dropbox: createDropboxBackend };
export const backendFor = (auth) => (BACKENDS[auth.provider] || createCloudBackend)(auth, { onTakenBack: noteDropboxEnded });
export const cipherFor = (master) => VaultCipher.create(master);

/**
 * Where a vault went, from the note left where it was (vault.js, movedNote), seen from `from`:
 * { where: 'OneDrive' | 'another Google account' | 'a device of yours', when: 'on 21 Nov 2026' }.
 */
export function movedWhere(note, from) {
  const where = note.to === from && from !== 'local' ? `another ${companyName(from)} account` : note.to === 'local' ? 'a device of yours' : providerName(note.to);
  const when = note.at ? `on ${new Date(note.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}` : '';
  return { where, when };
}

/** "moved to OneDrive on 21 Nov 2026". */
export function movedTo(note, from) {
  const { where, when } = movedWhere(note, from);
  return `moved to ${where}${when ? ` ${when}` : ''}`;
}

/**
 * Where a folder vault on this device is, as precisely as a browser allows: websites only ever
 * learn a folder's name, never its full path (#11).
 */
export const folderPath = (name) => `“${name}” › Secure Box`;

/** Who and where, beside the place: an email for a cloud, the folder for this device. */
export function placeDetail(provider = currentProvider()) {
  if (provider === 'local') {
    const backend = state.provider === 'local' ? state.backend : null;
    if (backend?.where === 'folder') return folderPath(backend.name);
    if (BROWSER_VAULT && backend?.where === 'browser') return 'In this browser';
    return '';
  }
  if (state.provider === provider && state.identity?.email) return state.identity.email;
  return state.auths[provider]?.identity?.email || '';
}

/** "Google Drive · you@example.com": the open (or opening) vault. */
export function vaultLabel() {
  const detail = placeDetail();
  return detail ? `${placeName()} · ${detail}` : placeName();
}

/** Other vaults this browser has seen: "Google Drive", "OneDrive", "Dropbox", "this device". */
export function knownVaultsElsewhere(here) {
  const known = readyClouds()
    .filter((provider) => provider !== here && readHint(provider))
    .map((provider) => providerName(provider));
  if (here !== 'local' && deviceChoice()) known.push('this device');
  return known;
}

/** Whether this browser has signed in to a cloud for Secure Box, or opened a vault, before. */
const beenHere = () => Boolean(deviceChoice() || hadAnyCloudVault() || readyClouds().some((provider) => readHint(provider)));

/**
 * What the Vault tab says about each place before you choose it: what this browser knows
 * (the account it signed in with, a vault here), or how you'd start. The place used last is
 * marked by `last` (not one whose very first sign-in was given up: nothing was used yet);
 * `account`: the cloud account this browser signed in with, if any.
 */
export function placeRows() {
  const last = beenHere() ? lastProvider() : null;
  const support = localSupport();
  const rows = [];
  if (DEMO) {
    rows.push({ provider: 'google', name: 'Demo vault', sub: 'Sample data that lives only in this tab', last: true, icon: 'cloud' });
    return rows;
  }
  const rowOf = (provider) => {
    const email = readHint(provider) || '';
    return {
      provider,
      name: providerName(provider),
      sub: email || `Sign in with ${companyName(provider)}`,
      account: email,
      last: last === provider,
      icon: 'cloud',
    };
  };
  rows.push(...readyClouds().map(rowOf));
  const device = deviceChoice();
  rows.push({
    provider: 'local',
    name: 'This device',
    sub: deviceUnavailable()
      ? 'Needs Chrome or Edge on a computer, or Chrome on Android'
      : device
        ? 'Your vault is here'
        : BROWSER_VAULT && support.browser && support.ios && !support.standalone
          ? 'In the Home Screen app'
          : 'No account · you back it up',
    last: last === 'local',
    icon: 'device',
    disabled: Boolean(deviceUnavailable()),
  });
  return rows;
}
