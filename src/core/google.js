/**
 * Google sign-in (OpenID Connect via top-level redirect, plus a pop-up "reconnect" when the
 * one-hour Drive token runs out) and every Google Drive call Secure Box makes.
 * No Google JavaScript is loaded into the page.
 */
import { randomBytes, toBase64Url, toHex, fromBase64Url, fromUtf8 } from './crypto.js';
import { browserOffline, cloudWords, registrationWords, worded } from './failure.js';
import { watchPopup } from './popup.js';
import { MAX_PIECE_ATTEMPTS, SMALL_REQUEST, backoff, clearLate, fetchWithin, nothingThere, retryAfterOf, retrying, timeFor, transient, wait, waitForConnection } from './retry.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER = 'application/vnd.google-apps.folder';
const SMALL_FILE = 4_900_000; // sent in one request with its details: Google takes 5 MB in one
/**
 * Secure Box tags what it keeps in Drive with private app properties, and finds it by them, so
 * renaming or moving things in Drive is harmless: { secureBox: 'root' | 'files' | 'keyring' |
 * 'vault' | 'blob' }, with the key id on the key ring and vault, and each encrypted copy's name
 * (the one the vault knows it by) on the copy.
 */
export const TAG = 'secureBox';
const PENDING_KEY = 'unibox.oauth';
const POPUP_PREFIX = 'popup.';
const CHANNEL = 'unibox-auth';

export class GoogleError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'GoogleError';
    this.code = code;
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------
export function redirectUri() {
  const path = location.pathname.endsWith('/') ? `${location.pathname}index.html` : location.pathname;
  return `${location.origin}${path}`;
}

function authUrl({ clientId, state, nonce, loginHint, prompt }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(),
    response_type: 'token id_token',
    scope: `openid email ${DRIVE_SCOPE}`,
    state,
    nonce,
  });
  if (prompt) params.set('prompt', prompt);
  if (loginHint && prompt !== 'select_account') params.set('login_hint', loginHint);
  return `${AUTH_URL}?${params}`;
}

/**
 * Full-page redirect to Google; `prompt` may be '', 'select_account' or 'consent'.
 * `silent` asks Google to answer without showing anything (prompt=none): it works when this
 * browser is already signed in to the hinted account and has approved Secure Box before.
 */
export function beginGoogleSignIn({ clientId, loginHint = '', prompt = '', silent = false }) {
  const state = toBase64Url(randomBytes(16));
  const nonce = toBase64Url(randomBytes(16));
  sessionStorage.setItem(PENDING_KEY, JSON.stringify({ state, nonce, silent }));
  location.assign(authUrl({ clientId, state, nonce, loginHint, prompt: silent ? 'none' : prompt }));
}

const OAUTH_ERRORS = {
  access_denied: 'Sign-in was cancelled.',
  interaction_required: 'Google needs you to confirm the sign-in. Please try again.',
  login_required: 'Please sign in to your Google account.',
  account_selection_required: 'Choose your Google account to continue.',
  consent_required: 'Please allow the requested permissions to continue.',
  // An admin of a work or school account blocks Secure Box (or apps like it).
  admin_policy_enforced: 'Your account’s admin doesn’t allow Secure Box. Ask them, or use a personal account.',
  org_internal: 'Your account’s admin doesn’t allow Secure Box. Ask them, or use a personal account.',
};

/** Sign-in failures on Secure Box's side, its registration at Google: vaults.js offers to report them. */
const REGISTRATION_ERRORS = new Set(['deleted_client', 'disabled_client', 'invalid_client', 'unauthorized_client', 'invalid_request', 'unsupported_response_type', 'invalid_scope']);

function registrationError(detail) {
  const { title, why } = registrationWords('Google');
  console.warn(`Google sign-in failed: ${detail}.`);
  return Object.assign(worded(new GoogleError('registration', ''), `${title}. ${why}`), { title, body: `${why}.`, detail });
}

/** Validates a token response (fragment parameters) against the pending state/nonce. */
function parseAuthResponse(params, { clientId, state, nonce }) {
  if (!state || params.get('state') !== state) {
    throw new GoogleError('state', 'This sign-in was already used, or was started in another tab. Please sign in again.');
  }
  const error = params.get('error');
  if (REGISTRATION_ERRORS.has(error)) throw registrationError(error);
  if (error) throw new GoogleError(error, OAUTH_ERRORS[error] || `Google sign-in failed (${error}).`);
  const accessToken = params.get('access_token');
  const idToken = params.get('id_token');
  if (!accessToken || !idToken) throw new GoogleError('incomplete', 'Google did not return the expected tokens.');
  let claims;
  try {
    claims = JSON.parse(fromUtf8(fromBase64Url(idToken.split('.')[1] || '')));
  } catch {
    throw new GoogleError('bad-token', 'Google returned a malformed ID token.');
  }
  const issuerOk = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
  const audienceOk = claims.aud === clientId || (Array.isArray(claims.aud) && claims.aud.includes(clientId));
  if (!issuerOk || !audienceOk || claims.nonce !== nonce || typeof claims.sub !== 'string') {
    throw new GoogleError('bad-token', 'The Google sign-in failed validation. Please try again.');
  }
  const granted = params.get('scope');
  const expiresIn = Number(params.get('expires_in')) || 3600;
  return {
    accessToken,
    identity: { sub: claims.sub, email: claims.email || '' },
    driveGranted: granted === null || granted.split(/\s+/).includes(DRIVE_SCOPE),
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

/** After Google's redirect: returns the verified result and scrubs tokens from the address bar. */
export function takeGoogleRedirect(clientId) {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const query = new URLSearchParams(location.search);
  const params = fragment.has('state') ? fragment : query.has('state') && query.has('error') ? query : null;
  if (!params) return null;
  history.replaceState(null, '', `${location.pathname}${query.has('demo') ? '?demo' : ''}`);
  let pending = null;
  try {
    pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null');
  } catch {
    pending = null;
  }
  sessionStorage.removeItem(PENDING_KEY);
  try {
    return parseAuthResponse(params, { clientId, state: pending?.state, nonce: pending?.nonce });
  } catch (err) {
    // A background (prompt=none) attempt that needs the person is not an error to show.
    if (pending?.silent && err instanceof GoogleError) err.silent = true;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Reconnect pop-up (Google's access tokens last one hour)
// ---------------------------------------------------------------------------
/** What a sign-in page sent back to this address: after the # (Google, Microsoft), or the ? (Dropbox). */
const sentBack = () => [location.hash, location.search].map((part) => part.slice(1)).find((part) => new URLSearchParams(part).has('state')) || '';

/** Whether this page load is a sign-in page's answer. */
export const isSignInReturn = () => Boolean(sentBack());

export const isAuthPopupReturn = () => (new URLSearchParams(sentBack()).get('state') || '').startsWith(POPUP_PREFIX);

/** Runs inside the pop-up after the sign-in page redirects back: hands what it sent to the app tab. */
export function relayAuthPopupReturn() {
  const fragment = sentBack();
  history.replaceState(null, '', location.pathname);
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage({ fragment });
  channel.close();
  setTimeout(() => window.close(), 50);
}

/** Must be called directly from a click (pop-up blockers). Resolves with fresh tokens. */
export function reconnectWithPopup({ clientId, loginHint, expectedSub, prompt = '', signal }) {
  const state = `${POPUP_PREFIX}${toBase64Url(randomBytes(16))}`;
  const nonce = toBase64Url(randomBytes(16));
  const popup = window.open(authUrl({ clientId, state, nonce, loginHint, prompt }), 'unibox-google', 'popup=yes,width=500,height=680');
  if (!popup) {
    return Promise.reject(new GoogleError('popup-blocked', 'Your browser blocked the Google window. Allow pop-ups for this site and try again.'));
  }
  return new Promise((resolve, reject) => {
    const channel = new BroadcastChannel(CHANNEL);
    const timer = setTimeout(() => finish(reject, new GoogleError('timeout', 'Google sign-in timed out.')), 5 * 60_000);
    // Closed without signing in: say so, instead of waiting for nothing.
    const stopWatching = watchPopup(popup, () => finish(reject, new GoogleError('popup-closed', 'The Google window was closed before you signed in.')));
    const finish = (fn, value) => {
      clearTimeout(timer);
      stopWatching();
      channel.close();
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      popup.close();
      finish(reject, new GoogleError('cancelled', 'Cancelled.'));
    };
    signal?.addEventListener('abort', onAbort);
    channel.onmessage = (event) => {
      const params = new URLSearchParams(event.data?.fragment || '');
      if (params.get('state') !== state) return;
      try {
        const result = parseAuthResponse(params, { clientId, state, nonce });
        if (expectedSub && result.identity.sub !== expectedSub) {
          throw new GoogleError('wrong-account', 'That was a different Google account. Reconnect with the account you unlocked Secure Box with.');
        }
        finish(resolve, result);
      } catch (err) {
        finish(reject, err);
      }
    };
  });
}

// ---------------------------------------------------------------------------
// Google Drive
// ---------------------------------------------------------------------------
/** A GoogleError of kind `code`, in the words failure.js has for it, or in `why` and `advice`. */
export function driveFailure(code, status = 0, why = '', advice = '') {
  const [said, todo] = (!why && cloudWords(code, 'Google Drive')) || [why, advice];
  const err = worded(new GoogleError(code, '', status), said, todo);
  if (code === 'network') err.offline = browserOffline();
  return err;
}

/** The words for a folder in Google Drive the account can't use as it did (the streaming worker says them too: sw.js). */
const GOOGLE_REFUSED = 'Google Drive refused Secure Box access to its folder. Check at drive.google.com that your account can still use it';

/** The words for Google storage that's full (saves and uploads say them). */
export const GOOGLE_FULL = 'Your Google storage is full. Gmail and Google Photos share it, and files in the Drive bin count until the bin is emptied';

/**
 * Google Drive's answer to a request that failed, as a GoogleError whose message says what
 * happened and what to do. Google's own words only for a failure Secure Box doesn't know of.
 */
async function driveError(res) {
  let message = '';
  let reasons = '';
  try {
    const { error } = await res.json();
    message = error?.message || '';
    reasons = [error?.status, ...(error?.errors || []).map((e) => e.reason), ...(error?.details || []).map((d) => d.reason)].filter(Boolean).join(' ');
  } catch {
    /* not JSON */
  }
  const { status } = res;
  const has = (pattern) => pattern.test(reasons);
  if (status === 401) return new GoogleError('expired', 'Your Google access has ended. Reconnect to continue.', 401);
  if (has(/accessNotConfigured|SERVICE_DISABLED/i) || /has not been used|is disabled/i.test(message)) {
    return new GoogleError('drive-disabled', 'The Google Drive API is turned off for this Google Cloud project. Enable it in the Cloud Console, wait a minute, then try again.', 403);
  }
  // The account's own rights to the folder, not what Secure Box was allowed: signing in again doesn't help.
  if (has(/insufficient(File|Parent)Permissions/i)) return driveFailure('refused', status, GOOGLE_REFUSED);
  if (status === 403 && /insufficient/i.test(`${reasons} ${message}`)) {
    return new GoogleError('drive-scope', 'Secure Box needs permission to use Google Drive.', 403);
  }
  if (has(/storageQuotaExceeded/i)) return driveFailure('quota', status, GOOGLE_FULL, 'free up space, then try again');
  // A limit on Secure Box (its Google Cloud project), not on the account.
  if (has(/dailyLimitExceeded/i)) return driveFailure('app-limit', status);
  if (status === 429 || has(/rateLimitExceeded/i)) return Object.assign(driveFailure('throttled', status), { retryAfter: retryAfterOf(res) });
  if (has(/numChildrenInNonRootLimitExceeded/i)) return driveFailure('folder-limit', status, 'Your vault’s folder in Google Drive has reached Google’s limit of 500,000 items');
  if (has(/domainPolicy/i)) return driveFailure('admin', status, 'The admin of your Google account doesn’t let apps like Secure Box use Google Drive');
  if (has(/cannotDownloadAbusiveFile/i)) return driveFailure('harmful', status, 'Google Drive won’t hand over this file: it flagged it as possibly harmful');
  if (status === 408) return driveFailure('timeout', status);
  if (status >= 500 && status !== 501) return Object.assign(driveFailure('busy', status), { retryAfter: retryAfterOf(res) });
  if (status === 404) return driveFailure('not-found', 404, 'Google Drive couldn’t find a file Secure Box needs. It may have been deleted a moment ago', 'try again');
  // Something Secure Box doesn't know of: Google's own words, quoted as theirs.
  const said = String(message).trim().replace(/[.!]\s*$/, '');
  return driveFailure('drive', status, said ? `Google Drive answered with an error: “${said}”` : `Google Drive answered with an error (${status})`, 'try again');
}

/** When a request is tried again after a passing failure. */
const RETRY = {
  // A read, or a change that's the same however often it's made (a name, the bin).
  safe: transient,
  // A request that makes something (a file, a folder): only when Google certainly didn't take it.
  unprocessed: (err) => err.code === 'throttled',
  never: () => false,
};

export class Drive {
  /** `onRefused(token)`: Google doesn't take the access token any more: it ran out, or was taken back. */
  constructor(getToken, onRefused = () => {}) {
    this.getToken = getToken;
    this.onRefused = onRefused;
    this.ids = []; // for new files, asked for beforehand (newId)
    this.askingIds = null;
    this.wholeFiles = true; // small files go in one request, until Google won't take one (startSmall)
  }

  /**
   * One Drive request, tried again after a passing failure as `retry` allows (by default: reads
   * are, changes aren't), within time limits: `timeout` for the answer to start. The answer is
   * read before this resolves, unless `stream` (then its body is read as it arrives).
   */
  async call(url, init = {}, { raw = false, retry = init.method && init.method !== 'GET' ? 'never' : 'safe', timeout = SMALL_REQUEST, stream = false } = {}) {
    return retrying(() => this.send(url, init, { raw, timeout, stream }), { again: RETRY[retry], signal: init.signal });
  }

  /** One Drive request, once. */
  async send(url, init, { raw = false, timeout = SMALL_REQUEST, stream = false } = {}) {
    const token = this.getToken();
    const res = await fetchWithin(
      url,
      { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) }, cache: 'no-store', credentials: 'omit' },
      { timeout, stream, fail: (kind) => driveFailure(kind) },
    );
    if (res.ok || (raw && res.status === 308)) return res;
    const failure = await driveError(res);
    if (failure.code === 'expired') this.onRefused(token);
    throw failure;
  }

  /** Everything Secure Box keeps in Drive, except the encrypted copies; with `trashed`, what of it is in the bin. */
  async findParts({ trashed = false } = {}) {
    const kinds = ['root', 'files', 'keyring', 'vault'];
    const q = `(${kinds.map((k) => `appProperties has { key='${TAG}' and value='${k}' }`).join(' or ')}) and trashed = ${trashed}`;
    const params = new URLSearchParams({
      q,
      spaces: 'drive',
      fields: 'files(id,name,parents,appProperties,headRevisionId,createdTime,modifiedTime)',
      orderBy: 'createdTime',
      pageSize: '100',
    });
    const { files = [] } = await (await this.call(`${API}/files?${params}`)).json();
    return files.map((f) => ({ ...f, kind: f.appProperties?.[TAG], kid: f.appProperties?.kid || '' }));
  }

  /**
   * Whether this Drive holds files an earlier version of Secure Box made (in the bin, with
   * `trashed`): ones without its current tag. Secure Box sees only the files it made itself
   * (drive.file), so anything else it sees is one of those: a vault this version can't open.
   */
  async hasEarlier({ trashed = false } = {}) {
    const params = new URLSearchParams({ q: `trashed = ${trashed}`, spaces: 'drive', fields: 'files(id,appProperties)', pageSize: '100' });
    const { files = [] } = await (await this.call(`${API}/files?${params}`)).json();
    return files.some((f) => !f.appProperties?.[TAG]);
  }

  /**
   * Every encrypted copy (not in the bin), wherever it is in Drive: name -> { id, size, folder };
   * `onPage` has them as they come ([[name, { id, size, folder }]]), newest first. If two share a
   * name, the newer one wins: an upload that was tried again keeps the one it finished.
   * `binnedWith`: instead, the ones Drive counts as in the bin because this folder is, or just was
   * (not the ones put there by themselves).
   */
  async findCopies(onPage = () => {}, { binnedWith = '' } = {}) {
    const found = new Map();
    let pageToken = '';
    do {
      const params = new URLSearchParams({
        q: `appProperties has { key='${TAG}' and value='blob' } and ${binnedWith ? `'${binnedWith}' in parents and trashed = true` : 'trashed = false'}`,
        spaces: 'drive',
        fields: 'nextPageToken,files(id,size,parents,explicitlyTrashed,appProperties)',
        orderBy: 'createdTime desc',
        pageSize: '1000',
      });
      if (pageToken) params.set('pageToken', pageToken);
      const page = await (await this.call(`${API}/files?${params}`)).json();
      const named = (page.files || []).filter((f) => f.appProperties?.blob && !f.explicitlyTrashed).map((f) => [f.appProperties.blob, { id: f.id, size: Number(f.size) || 0, folder: f.parents?.[0] || '' }]);
      for (const [name, at] of named) if (!found.has(name)) found.set(name, at);
      onPage(named);
      pageToken = page.nextPageToken || '';
    } while (pageToken);
    return found;
  }

  /** One encrypted copy by its name (a random id: nothing in it needs quoting): { id, size } or null. */
  async findCopy(name) {
    const params = new URLSearchParams({
      q: `appProperties has { key='blob' and value='${name}' } and trashed = false`,
      spaces: 'drive',
      fields: 'files(id,size)',
      orderBy: 'createdTime desc',
      pageSize: '1',
    });
    const [file] = (await (await this.call(`${API}/files?${params}`)).json()).files || [];
    return file ? { id: file.id, size: Number(file.size) || 0 } : null;
  }

  async createFolder(name, parentId, kind) {
    const body = { name, mimeType: FOLDER, appProperties: { [TAG]: kind }, ...(parentId ? { parents: [parentId] } : {}) };
    const res = await this.call(`${API}/files?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, { retry: 'unprocessed' });
    return (await res.json()).id;
  }

  async createText({ name, parentId, text, appProperties, description = '' }) {
    const boundary = `secure-box-${toHex(randomBytes(12))}`;
    const meta = { name, mimeType: 'application/json', description, appProperties, ...(parentId ? { parents: [parentId] } : {}) };
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
      `--${boundary}\r\nContent-Type: application/json\r\n\r\n${text}\r\n--${boundary}--`;
    const res = await this.call(
      `${UPLOAD}/files?uploadType=multipart&fields=id,headRevisionId`,
      { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body },
      { retry: 'unprocessed', timeout: timeFor(body.length) },
    );
    return res.json();
  }

  async readText(id) {
    return (await this.call(`${API}/files/${encodeURIComponent(id)}?alt=media`)).text();
  }

  async revision(id) {
    return (await (await this.call(`${API}/files/${encodeURIComponent(id)}?fields=headRevisionId`)).json()).headRevisionId;
  }

  /**
   * A file's revision and whether it's in the bin (a file in the bin can still be read and
   * written, so only asking tells). A file deleted for good is a GoogleError 'gone'.
   */
  async revisionState(id) {
    try {
      return await (await this.call(`${API}/files/${encodeURIComponent(id)}?fields=headRevisionId,trashed`)).json();
    } catch (err) {
      if (err.status === 404) throw new GoogleError('gone', 'Your vault was deleted from Google Drive.', 404);
      throw err;
    }
  }

  /** Whether a folder is in the bin, put there by itself or not, and the one it's in; null if there's none that Secure Box sees. */
  async folderState(id) {
    try {
      return await (await this.call(`${API}/files/${encodeURIComponent(id)}?fields=trashed,explicitlyTrashed,parents`)).json();
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  /** Gives a file or folder another name. */
  async rename(id, name) {
    await this.patch(id, { name });
  }

  /** Takes a file (or a folder, with what's in it) out of the bin. */
  async untrash(id) {
    await this.patch(id, { trashed: false });
  }

  /** Changes a file's details: the same however often it's done, so it's tried again freely. */
  async patch(id, details) {
    await this.call(
      `${API}/files/${encodeURIComponent(id)}?fields=id`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(details) },
      { retry: 'safe' },
    );
  }

  /**
   * The revision saved just before `revisionId` (Drive lists a file's revisions oldest first), or
   * null if it's the first one, or Drive doesn't list it yet.
   */
  async revisionBefore(fileId, revisionId) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const order = [];
      let pageToken = '';
      do {
        const params = new URLSearchParams({ fields: 'nextPageToken,revisions(id)', pageSize: '1000' });
        if (pageToken) params.set('pageToken', pageToken);
        const page = await (await this.call(`${API}/files/${encodeURIComponent(fileId)}/revisions?${params}`)).json();
        order.push(...(page.revisions || []).map((r) => r.id));
        pageToken = page.nextPageToken || '';
      } while (pageToken);
      const at = order.indexOf(revisionId);
      if (at >= 0) return at > 0 ? order[at - 1] : null;
      await wait(300); // not listed yet: once more, a moment later
    }
    return null;
  }

  /** Free space in this Google account, in bytes, or null when it has no limit. */
  async freeSpace() {
    return (await this.storage()).free;
  }

  /**
   * This Google account's storage: { free, total } in bytes (null when it has no limit), how far
   * it's `over` its limit (0 if it isn't), and what the Drive `bin` holds (null if not said).
   */
  async storage() {
    const { storageQuota: q = {} } = await (await this.call(`${API}/about?fields=storageQuota`)).json();
    const bin = q.usageInDriveTrash == null || !Number.isFinite(Number(q.usageInDriveTrash)) ? null : Number(q.usageInDriveTrash);
    if (!q.limit) return { free: null, total: null, over: 0, bin };
    const limit = Number(q.limit);
    const usage = Number(q.usage || 0);
    return { free: Math.max(0, limit - usage), total: limit, over: Math.max(0, usage - limit), bin };
  }

  /** A file's earlier revisions, newest first, without its current one: [{ id, at }]. */
  async revisions(fileId) {
    const all = [];
    let pageToken = '';
    do {
      const params = new URLSearchParams({ fields: 'nextPageToken,revisions(id,modifiedTime)', pageSize: '1000' });
      if (pageToken) params.set('pageToken', pageToken);
      const page = await (await this.call(`${API}/files/${encodeURIComponent(fileId)}/revisions?${params}`)).json();
      all.push(...(page.revisions || []));
      pageToken = page.nextPageToken || '';
    } while (pageToken);
    // Oldest first, the current one last.
    return all
      .slice(0, -1)
      .reverse()
      .map((r) => ({ id: r.id, at: Date.parse(r.modifiedTime) || 0 }));
  }

  /** What a file held at an earlier revision. */
  async readRevision(fileId, revisionId) {
    return (await this.call(`${API}/files/${encodeURIComponent(fileId)}/revisions/${encodeURIComponent(revisionId)}?alt=media`)).text();
  }

  /**
   * Replaces a text file. By default never tried again here: when the answer is lost, the save
   * may have gone through, so whoever saves checks first (commit() in cloud.js, by the vault's
   * revision). `retry`: 'safe' for a file that's the same however often it's written (the key ring).
   */
  async updateText(id, text, { retry = 'never' } = {}) {
    const res = await this.call(
      `${UPLOAD}/files/${encodeURIComponent(id)}?uploadType=media&fields=headRevisionId`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: text },
      { retry, timeout: timeFor(text.length) },
    );
    return (await res.json()).headRevisionId;
  }

  async trash(id) {
    await this.patch(id, { trashed: true });
  }

  /** Deletes a file for good, past the bin (one that's gone already counts as deleted). */
  async remove(id) {
    try {
      await this.discard(id);
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }

  /** The same; fails if there's none. */
  async discard(id) {
    await this.call(`${API}/files/${encodeURIComponent(id)}`, { method: 'DELETE' }, { retry: 'safe' });
  }

  /**
   * An id for a new file. Google gives them out beforehand (here a hundred at a time), so a file
   * sent again because its answer was lost isn't made twice.
   */
  async newId() {
    while (!this.ids.length) {
      this.askingIds ??= this.call(`${API}/files/generateIds?count=100&space=drive&fields=ids`)
        .then((res) => res.json())
        .then(({ ids = [] }) => {
          if (!ids.length) throw driveFailure('drive', 0, 'Google Drive gave no id for a new file', 'try again');
          this.ids.push(...ids);
        })
        .finally(() => {
          this.askingIds = null;
        });
      await this.askingIds;
    }
    return this.ids.shift();
  }

  /**
   * Starts an upload of `size` encrypted bytes; returns send(piece, offset, total) for the piece
   * writer: null until the last piece, then the new file's id. A small file goes in one request, with
   * its details; a bigger one in a resumable upload. Offline, it waits for the connection, telling
   * `onWait`, then goes on where it stopped (retry.js waitForConnection).
   */
  async startUpload(options) {
    return options.size <= SMALL_FILE && this.wholeFiles ? this.startSmall(options) : this.startResumable(options);
  }

  startSmall(options) {
    const { name, parentId, size, appProperties, signal, onWait, keep } = options;
    const boundary = `secure-box-${toHex(randomBytes(12))}`;
    let id = '';
    let maybe = false; // it may have arrived, though no answer said so
    let instead = null; // the resumable upload it goes as, if Google won't take it this way
    const send = async (bytes, offset, total) => {
      try {
        id ||= await this.newId();
      } catch (err) {
        if (err.code !== 'drive') throw err;
        instead = await this.asResumable(options, err);
        return instead(bytes, offset, total);
      }
      const details = { id, name, mimeType: 'application/octet-stream', parents: [parentId], appProperties };
      const body = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(details)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
        bytes,
        `\r\n--${boundary}--`,
      ]);
      for (let attempt = 1; ; attempt++) {
        try {
          const headers = { 'Content-Type': `multipart/related; boundary=${boundary}` };
          await this.send(`${UPLOAD}/files?uploadType=multipart&fields=id`, { method: 'POST', headers, body, signal }, { timeout: timeFor(size) });
          return id;
        } catch (err) {
          if (maybe && err.status === 409) return id; // it did arrive, and only the answer was lost
          maybe ||= transient(err) || Boolean(signal?.aborted);
          if (await waitForConnection(err, signal, onWait)) attempt = 0;
          else if (err.code === 'drive') {
            instead = await this.asResumable(options, err);
            return instead(bytes, offset, total);
          } else if (!transient(err) || attempt >= MAX_PIECE_ATTEMPTS) throw err;
          else await wait(backoff(attempt - 1, err.retryAfter), signal);
        }
      }
    };
    send.abort = async () => {
      if (instead) await instead.abort();
      else if (maybe && !keep) clearLate(() => this.discard(id));
    };
    return send;
  }

  /** Google wouldn't take a small file in one request, for a reason of its own: from now on they go as the others do. */
  asResumable(options, err) {
    console.warn('Google Drive: a small file goes as a resumable upload instead.', err.message);
    this.wholeFiles = false;
    return this.startResumable(options);
  }

  /**
   * Starting a resumable upload makes no file yet (the last piece does), so it's tried again freely.
   * One Google no longer knows (it ran out) is a GoogleError 'session-gone': that file starts over
   * (files.js).
   */
  async startResumable({ name, parentId, size, appProperties, signal, onWait, keep }) {
    const res = await this.call(
      `${UPLOAD}/files?uploadType=resumable&fields=id`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': 'application/octet-stream',
          'X-Upload-Content-Length': String(size),
        },
        body: JSON.stringify({ name, mimeType: 'application/octet-stream', parents: [parentId], appProperties }),
        signal,
      },
      { retry: 'safe' },
    );
    const session = res.headers.get('Location');
    if (!session) throw driveFailure('busy', 0, 'Google Drive didn’t start the upload', 'try again');
    const put = (headers, body) =>
      this.send(session, { method: 'PUT', headers, body, signal }, { raw: true, timeout: timeFor(body?.length) }).catch((err) => {
        if (err?.status === 404 || err?.status === 410) err.code = 'session-gone';
        throw err;
      });
    let ending = false; // its last piece is on its way: that makes the file, with or without an answer
    const send = async (piece, offset, total) => {
      ending = offset + piece.length >= total;
      let from = offset;
      let bytes = piece;
      for (let attempt = 1; ; attempt++) {
        try {
          const sent = await put({ 'Content-Range': `bytes ${from}-${from + bytes.length - 1}/${total}` }, bytes);
          return sent.status === 308 ? null : (await sent.json()).id;
        } catch (err) {
          // Offline, or Drive busy: wait, ask how far the upload got, and go on from there.
          if (await waitForConnection(err, signal, onWait)) attempt = 0;
          else if (!transient(err) || attempt >= MAX_PIECE_ATTEMPTS) throw err;
          else await wait(backoff(attempt - 1, err.retryAfter), signal);
          let status = null;
          try {
            status = await put({ 'Content-Range': `bytes */${total}` });
          } catch (statusErr) {
            if (!transient(statusErr)) throw statusErr;
            continue; // still unreachable: send the same bytes again after the next wait
          }
          if (status.status !== 308) return (await status.json()).id; // the last piece did arrive
          const range = /bytes=0-(\d+)/.exec(status.headers.get('Range') || '');
          if (!range) continue; // Drive didn't say (or got nothing yet): send the same bytes again
          const have = Number(range[1]) + 1;
          if (have >= offset + piece.length) return null; // this piece arrived; only the answer was lost
          if (have < offset) throw driveFailure('session-gone', 0, 'Google Drive lost part of the upload', 'try uploading the file again');
          from = have;
          bytes = piece.subarray(have - offset);
        }
      }
    };
    const abort = async () => {
      if (ending && !keep) clearLate(async () => this.discard((await this.findCopy(name)).id));
    };
    return Object.assign(send, { pieceSize: 8 * 1024 * 1024, pieceUnit: 256 * 1024, abort });
  }

  /** Encrypted bytes [start, end], as a stream that fails if they stop arriving for a while. */
  async readRange(id, start, end) {
    const res = await this.call(`${API}/files/${encodeURIComponent(id)}?alt=media`, { headers: { Range: `bytes=${start}-${end}` } }, { stream: true }).catch(nothingThere);
    return res.body;
  }
}
