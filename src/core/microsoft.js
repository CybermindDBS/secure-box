/**
 * Microsoft sign-in and every OneDrive call Secure Box makes. No Microsoft JavaScript is loaded.
 *
 * Sign-in is OAuth 2.0's authorization code flow with PKCE, which Microsoft requires for apps
 * that run in a browser. The code comes back to this page (a full-page redirect, or a pop-up when
 * reconnecting) and is exchanged here for tokens. Access tokens last about an hour and are
 * renewed in the background with a refresh token, which Microsoft limits to 24 hours for browser
 * apps; after that, one more sign-in.
 *
 * The only permission asked for is Files.ReadWrite.AppFolder: Secure Box can see its own folder
 * in OneDrive ("Apps/Secure Box") and nothing else.
 */
import { fromBase64Url, fromUtf8, randomBytes, toBase64Url, utf8 } from './crypto.js';
import { browserOffline, cloudWords, registrationWords, worded } from './failure.js';
import { redirectUri } from './google.js';
import { watchPopup } from './popup.js';
import { MAX_PIECE_ATTEMPTS, SMALL_REQUEST, backoff, fetchWithin, retryAfterOf, retrying, timeFor, transient, wait, waitForConnection } from './retry.js';

const AUTHORITY = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const GRAPH_BETA = 'https://graph.microsoft.com/beta'; // contentStream is only in beta so far
const APP_ROOT = '/me/drive/special/approot';
// The ways to read a file's bytes, best first (see OneDrive.content).
const READ_WAYS = ['stream', 'link', 'redirect'];
const WHOLE_FILE_LIMIT = 256 * 1024 * 1024; // the most of one file kept in memory, when ranges don't work
export const ONEDRIVE_SCOPE = 'Files.ReadWrite.AppFolder';
const SCOPES = `openid profile email offline_access ${ONEDRIVE_SCOPE}`;
const PENDING_KEY = 'unibox.msoauth';
const STATE_PREFIX = 'ms.';
const POPUP_PREFIX = 'popup.'; // the pop-up relay in google.js passes these on
const CHANNEL = 'unibox-auth';
// Upload pieces must be multiples of 320 KiB; 10 MiB keeps requests few and memory low.
export const ONEDRIVE_PIECE = 32 * 320 * 1024;

export class MicrosoftError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'MicrosoftError';
    this.code = code;
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------
const challengeFor = async (verifier) => toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(verifier))));

function authorizeUrl({ clientId, state, nonce, challenge, loginHint, prompt }) {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    response_mode: 'fragment', // the code never reaches a server log
    redirect_uri: redirectUri(),
    scope: SCOPES,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  if (prompt) params.set('prompt', prompt);
  if (loginHint && prompt !== 'select_account') params.set('login_hint', loginHint);
  return `${AUTHORITY}/authorize?${params}`;
}

/**
 * Full-page redirect to Microsoft. `prompt` may be '', 'select_account' or 'consent'; `silent`
 * asks Microsoft to answer without showing anything, which works when this browser is still
 * signed in to that account and Secure Box was approved before.
 */
export async function beginMicrosoftSignIn({ clientId, loginHint = '', prompt = '', silent = false }) {
  const state = `${STATE_PREFIX}${toBase64Url(randomBytes(16))}`;
  const nonce = toBase64Url(randomBytes(16));
  const verifier = toBase64Url(randomBytes(32));
  sessionStorage.setItem(PENDING_KEY, JSON.stringify({ state, nonce, verifier, silent }));
  location.assign(authorizeUrl({ clientId, state, nonce, challenge: await challengeFor(verifier), loginHint, prompt: silent ? 'none' : prompt }));
}

const OAUTH_ERRORS = {
  access_denied: 'Sign-in was cancelled.',
  interaction_required: 'Microsoft needs you to confirm the sign-in. Please try again.',
  login_required: 'Please sign in to your Microsoft account.',
  consent_required: 'Please allow the requested permissions to continue.',
  invalid_grant: 'The Microsoft sign-in expired. Please sign in again.',
};

const ADMIN_BLOCKS = 'Your account’s admin doesn’t allow Secure Box. Ask them, or use a personal account.';
// Microsoft's numbered reasons (AADSTS…) for a sign-in failing on Secure Box's side, its app
// registration (not found, turned off, set up wrongly)...
const REGISTRATION_REASONS = new Set(['700016', '7000112', '50011', '9002326', '700054', '50194', '700025', '50020', '500011', '7000215']);
// ...and for an admin of a work or school account blocking it (consent, conditional access, assignment).
const ADMIN_REASONS = new Set(['90094', '90095', '53003', '53000', '53001', '53002', '50105', '65002']);
const REGISTRATION_ERRORS = new Set(['unauthorized_client', 'invalid_client', 'invalid_request', 'unsupported_response_type', 'invalid_scope']);

/** A Microsoft sign-in failure `error` (with Microsoft's `description`), in words that say whose side it's on. */
function signInError(error, description = '', status = 0) {
  const reason = /AADSTS(\d+)/.exec(description)?.[1] || '';
  if (REGISTRATION_REASONS.has(reason) || (REGISTRATION_ERRORS.has(error) && !ADMIN_REASONS.has(reason))) {
    const { title, why } = registrationWords('Microsoft');
    console.warn(`Microsoft sign-in failed: ${error}${reason ? ` (AADSTS${reason})` : ''}.`);
    return Object.assign(worded(new MicrosoftError('registration', '', status), `${title}. ${why}`), { title, body: `${why}.`, detail: reason || error });
  }
  if (ADMIN_REASONS.has(reason)) return new MicrosoftError('admin', ADMIN_BLOCKS, status);
  const first = String(description).split(/\r?\n/)[0];
  return new MicrosoftError(error || 'token', OAUTH_ERRORS[error] || first || `Microsoft sign-in failed (${error || status}).`, status);
}

const claimsOf = (idToken) => {
  try {
    return JSON.parse(fromUtf8(fromBase64Url(idToken.split('.')[1] || '')));
  } catch {
    throw new MicrosoftError('bad-token', 'Microsoft returned a malformed ID token.');
  }
};

/** Turns a token response into Secure Box's sign-in record, checking the ID token. */
function toAuth(clientId, data, { nonce = null, previous = null } = {}) {
  if (!data.access_token) throw new MicrosoftError('incomplete', 'Microsoft did not return the expected tokens.');
  let identity = previous?.identity || null;
  if (data.id_token) {
    const claims = claimsOf(data.id_token);
    const issuerOk = typeof claims.iss === 'string' && /^https:\/\/login\.microsoftonline\.com\/[0-9a-f-]{36}\/v2\.0$/.test(claims.iss);
    const subject = claims.oid || claims.sub;
    if (claims.aud !== clientId || !issuerOk || (nonce && claims.nonce !== nonce) || typeof subject !== 'string') {
      throw new MicrosoftError('bad-token', 'The Microsoft sign-in failed validation. Please try again.');
    }
    const next = { sub: `ms:${subject}`, email: claims.email || claims.preferred_username || '' };
    if (previous && previous.identity.sub !== next.sub) throw new MicrosoftError('wrong-account', 'That was a different Microsoft account.');
    identity = next;
  }
  if (!identity) throw new MicrosoftError('incomplete', 'Microsoft did not say who signed in.');
  return {
    provider: 'microsoft',
    accessToken: data.access_token,
    refreshToken: data.refresh_token || previous?.refreshToken || '',
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    identity,
    driveGranted: typeof data.scope !== 'string' || /files\.readwrite\.appfolder/i.test(data.scope),
  };
}

async function tokenRequest(clientId, fields) {
  const res = await fetchWithin(
    `${AUTHORITY}/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, scope: SCOPES, ...fields }),
      cache: 'no-store',
      credentials: 'omit',
    },
    {
      // Not reached, or no answer in time: the same thing to do.
      fail: () =>
        Object.assign(
          worded(new MicrosoftError('network', ''), ...(browserOffline() ? ['You’re offline', 'connect to the internet, then try again'] : ['Secure Box couldn’t reach Microsoft', 'check your connection and try again'])),
          { offline: browserOffline() },
        ),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw signInError(data.error, data.error_description, res.status);
  return data;
}

/** After Microsoft's redirect: the verified sign-in, or null when this page load isn't one. */
export async function takeMicrosoftRedirect(clientId) {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const query = new URLSearchParams(location.search);
  const ours = (p) => (p.get('state') || '').startsWith(STATE_PREFIX);
  const params = ours(fragment) ? fragment : ours(query) ? query : null;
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
    if (!clientId) throw new MicrosoftError('setup', 'This copy of Secure Box isn’t set up for Microsoft sign-in.');
    if (!pending || params.get('state') !== pending.state) throw new MicrosoftError('state', 'The sign-in response did not match this browser tab. Please try again.');
    const error = params.get('error');
    if (error) throw signInError(error, params.get('error_description') || '');
    const code = params.get('code');
    if (!code) throw new MicrosoftError('incomplete', 'Microsoft did not return a sign-in code.');
    const data = await tokenRequest(clientId, { grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: pending.verifier });
    return toAuth(clientId, data, { nonce: pending.nonce });
  } catch (err) {
    // A background (prompt=none) attempt that needs the person isn't an error to show.
    if (pending?.silent && err instanceof MicrosoftError) err.silent = true;
    throw err;
  }
}

/** Fresh tokens from the refresh token, without showing anything (it lasts 24 hours). */
export async function refreshMicrosoft(clientId, auth) {
  if (!auth?.refreshToken) throw new MicrosoftError('interaction_required', 'Please sign in to Microsoft again.');
  const data = await tokenRequest(clientId, { grant_type: 'refresh_token', refresh_token: auth.refreshToken });
  return toAuth(clientId, data, { previous: auth });
}

/** Must be called straight from a click (pop-up blockers). Resolves with fresh tokens. */
export function reconnectMicrosoftWithPopup({ clientId, loginHint, previous, prompt = '', signal, onAnswer }) {
  // Opened first and pointed at Microsoft afterwards, so the click still counts.
  const popup = window.open('', 'unibox-microsoft', 'popup=yes,width=500,height=680');
  if (!popup) return Promise.reject(new MicrosoftError('popup-blocked', 'Your browser blocked the Microsoft window. Allow pop-ups for this site and try again.'));
  const state = `${POPUP_PREFIX}${STATE_PREFIX}${toBase64Url(randomBytes(16))}`;
  const nonce = toBase64Url(randomBytes(16));
  const verifier = toBase64Url(randomBytes(32));
  return new Promise((resolve, reject) => {
    const channel = new BroadcastChannel(CHANNEL);
    const timer = setTimeout(() => finish(reject, new MicrosoftError('timeout', 'Microsoft sign-in timed out.')), 5 * 60_000);
    // Closed without signing in: say so, instead of waiting for nothing.
    const stopWatching = watchPopup(popup, () => finish(reject, new MicrosoftError('popup-closed', 'The Microsoft window was closed before you signed in.')));
    const stopWaiting = () => {
      clearTimeout(timer);
      stopWatching();
    };
    const finish = (fn, value) => {
      stopWaiting();
      channel.close();
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      popup.close();
      finish(reject, new MicrosoftError('cancelled', 'Cancelled.'));
    };
    signal?.addEventListener('abort', onAbort);
    channel.onmessage = async (event) => {
      const params = new URLSearchParams(event.data?.fragment || '');
      if (params.get('state') !== state) return;
      stopWaiting(); // the pop-up closes now, and taking its answer can need seconds more
      onAnswer?.();
      try {
        const error = params.get('error');
        if (error) throw signInError(error, params.get('error_description') || '');
        const data = await tokenRequest(clientId, { grant_type: 'authorization_code', code: params.get('code') || '', redirect_uri: redirectUri(), code_verifier: verifier });
        finish(resolve, toAuth(clientId, data, { nonce, previous }));
      } catch (err) {
        finish(reject, err.code === 'wrong-account' ? new MicrosoftError('wrong-account', 'That was a different Microsoft account. Reconnect with the account you unlocked Secure Box with.') : err);
      }
    };
    challengeFor(verifier).then(
      (challenge) => {
        popup.location.href = authorizeUrl({ clientId, state, nonce, challenge, loginHint, prompt });
      },
      (err) => finish(reject, err),
    );
  });
}

// ---------------------------------------------------------------------------
// OneDrive (Microsoft Graph), inside the app's own folder
// ---------------------------------------------------------------------------
/** A MicrosoftError of kind `code`, in the words failure.js has for it, or in `why` and `advice`. */
export function oneDriveFailure(code, status = 0, why = '', advice = '') {
  const [said, todo] = (!why && cloudWords(code, 'OneDrive')) || [why, advice];
  const err = worded(new MicrosoftError(code, '', status), said, todo);
  if (code === 'network') err.offline = browserOffline();
  return err;
}

/** The words for a full OneDrive. */
export const ONEDRIVE_FULL = 'Your OneDrive is full. Files in its recycle bin count until the bin is emptied';

/** When a request is tried again after a passing failure (see OneDrive.call). */
const RETRY = {
  safe: transient,
  // Microsoft asked to slow down: the request wasn't taken, whatever it was.
  unprocessed: (err) => err.code === 'throttled',
  never: () => false,
};

/** "POST createUploadSession": which request it was, without item ids or the keys in links. */
export function requestLabel(method, url) {
  const { hostname, pathname } = new URL(url);
  if (hostname !== 'graph.microsoft.com') return `${method} ${hostname}`; // an upload or download link
  const step = pathname.split(/[/:]/).filter(Boolean).pop();
  return `${method} ${/^(content|children|createUploadSession|contentStream|approot)$/.test(step) ? step : 'item'}`;
}

/**
 * OneDrive's answer to a request that failed, as a MicrosoftError whose message says what
 * happened and what to do (Microsoft's own messages aren't meant for people, it says). Its words
 * only for a failure Secure Box doesn't know of. `granted`: whether the sign-in has Secure Box's
 * permission, so a refusal isn't taken for a missing permission (signing in again wouldn't help).
 */
async function graphError(res, label, granted = true) {
  const codes = []; // Graph's error code, then any more precise inner ones
  let message = '';
  try {
    const { error } = await res.json();
    for (let e = error; e && codes.length < 4; e = e.innerError || e.innererror) if (e.code) codes.push(e.code);
    message = error?.message || '';
  } catch {
    /* not JSON */
  }
  const { status } = res;
  const detail = `${status}${codes.length ? ` ${codes.join('/')}` : ''}`;
  console.warn(`OneDrive: ${label} failed (${detail}).`, message);
  const has = (...names) => names.some((name) => codes.includes(name));
  const retryAfter = retryAfterOf(res);
  if (status === 401) return new MicrosoftError('expired', 'Your Microsoft access has ended. Reconnect to continue.', 401);
  if (status === 507 || has('quotaLimitReached', 'insufficientStorage')) return oneDriveFailure('quota', status, ONEDRIVE_FULL, 'free up space, then try again');
  if (has('malwareDetected', 'virusSuspicious')) return oneDriveFailure('harmful', status, 'OneDrive won’t hand over this file: it flagged it as possibly harmful');
  if (has('serviceReadOnly')) return oneDriveFailure('read-only', status, 'OneDrive is read-only for a while (Microsoft maintenance)', 'try again later');
  if (status === 429 || status === 509 || has('activityLimitReached') || (status === 503 && retryAfter > 0)) return Object.assign(oneDriveFailure('throttled', status), { retryAfter });
  if (status === 403) {
    if (!granted) return new MicrosoftError('drive-scope', 'Secure Box needs permission to use its folder in your OneDrive.', 403);
    // Its permission is there, yet OneDrive refuses: signing in again wouldn't change that.
    return oneDriveFailure('refused', 403, 'OneDrive refused Secure Box access to its folder. Sign in at onedrive.live.com to see why: a OneDrive that stays over its storage limit gets frozen');
  }
  if (status === 404) return oneDriveFailure('not-found', 404, 'OneDrive couldn’t find a file Secure Box needs. It may have been deleted a moment ago', 'try again');
  if (status === 409) return new MicrosoftError('exists', 'A file with that name already exists in OneDrive.', 409);
  if (status === 412) return new MicrosoftError('conflict', 'The file changed on another device.', 412);
  if (status === 423) return oneDriveFailure('busy', 423, 'OneDrive is keeping this file locked for now', 'try again in a few minutes');
  if (status === 408) return oneDriveFailure('timeout', status);
  if (status >= 500 && status !== 501) return Object.assign(oneDriveFailure('busy', status), { retryAfter });
  // Something Secure Box doesn't know of: Microsoft's own words, quoted as theirs.
  const said = String(message).trim().replace(/[.!]\s*$/, '');
  return oneDriveFailure('drive', status, said ? `OneDrive answered with an error: “${said}”` : `OneDrive answered with an error (${status})`, 'try again');
}

export class OneDrive {
  /**
   * `granted()`: whether the sign-in has Secure Box's permission to use its folder.
   * `onRefused(token)`: Microsoft doesn't take the access token any more: it ran out, or was taken back.
   */
  constructor(getToken, granted = () => true, onRefused = () => {}) {
    this.getToken = getToken;
    this.granted = granted;
    this.onRefused = onRefused;
    this.urls = new Map(); // item id -> { url, until }: OneDrive's short-lived download links
    this.way = null; // the way of reading files that last worked for this account
  }

  /**
   * One Graph call, tried again after a passing failure as `retry` allows: by default reads and
   * deletes are ('safe'), and anything else only when Microsoft asked to slow down, as it then
   * took nothing ('unprocessed'). Within time limits: `timeout` for the answer to start. The
   * answer is read before this resolves, unless `stream` (then its body is read as it arrives).
   */
  async call(path, init = {}, { auth = true, okStatuses = [], retry, timeout = SMALL_REQUEST, stream = false } = {}) {
    const url = path.startsWith('https://') ? path : `${GRAPH}${path}`;
    const method = init.method || 'GET';
    const way = retry || (['GET', 'HEAD', 'DELETE'].includes(method) ? 'safe' : 'unprocessed');
    return retrying(() => this.send(url, init, { auth, okStatuses, timeout, stream }), { again: RETRY[way], signal: init.signal });
  }

  /** One Graph call, once. */
  async send(url, init, { auth = true, okStatuses = [], timeout = SMALL_REQUEST, stream = false } = {}) {
    const label = requestLabel(init.method || 'GET', url);
    const token = auth ? this.getToken() : '';
    const res = await fetchWithin(
      url,
      { ...init, headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers || {}) }, cache: 'no-store', credentials: 'omit' },
      {
        timeout,
        stream,
        fail: (kind, err) => {
          console.warn(`OneDrive: ${label} ${kind === 'timeout' ? 'got no answer in time' : 'could not be sent'}.`, err?.message || '');
          return oneDriveFailure(kind);
        },
      },
    );
    if (res.ok || okStatuses.includes(res.status)) return res;
    const failure = await graphError(res, label, this.granted());
    if (auth && failure.code === 'expired') this.onRefused(token);
    throw failure;
  }

  async json(path, init, options) {
    return (await this.call(path, init, options)).json();
  }

  /** What's in Secure Box's folder (its top level). */
  async listRoot() {
    const items = [];
    for (let next = `${APP_ROOT}/children?$select=id,name,eTag,size,file,folder&$top=200`; next; ) {
      const page = await this.json(next);
      items.push(...(page.value || []));
      next = page['@odata.nextLink'] || '';
    }
    return items;
  }

  /**
   * A file's bytes, all of them or [start, end], as a Response: 206 for a range, or 200 with the
   * whole file if OneDrive ignores the range. Three ways, best first; the one that works is
   * remembered and tried first from then on:
   *   stream    Graph sends the bytes itself, to a request carrying the access token (contentStream).
   *   link      the file's short-lived download link, which needs no token. Microsoft is retiring
   *             these links, and asked for by name ($select) they're often left out already.
   *   redirect  /content, which redirects to that same link.
   */
  /**
   * Tried once each way here: whoever reads tries all of it again after a passing failure
   * (readText, readRange), so an outage isn't waited out once for each way.
   */
  async content(id, range) {
    const headers = range ? { Range: `bytes=${range[0]}-${range[1]}` } : {};
    const ways = this.way ? [this.way, ...READ_WAYS.filter((w) => w !== this.way)] : READ_WAYS;
    let failure;
    for (const way of ways) {
      try {
        const res = await this.readVia(way, id, headers);
        this.way = way;
        return res;
      } catch (err) {
        if (err?.name === 'AbortError' || err?.code === 'expired' || err?.code === 'harmful') throw err; // no other way does better
        console.warn(`OneDrive: reading a file via "${way}" failed (${err?.status || err?.code}).`, err?.message);
        failure ??= err;
      }
    }
    throw failure;
  }

  async readVia(way, id, headers) {
    const item = `/me/drive/items/${encodeURIComponent(id)}`;
    const once = { retry: 'never', stream: true };
    if (way === 'stream') return this.call(`${GRAPH_BETA}${item}/contentStream`, { headers }, once);
    if (way === 'redirect') return this.call(`${item}/content`, { headers }, once); // the browser follows it to the file
    // The download link is already authorized: no token goes with it.
    for (let attempt = 0; ; attempt++) {
      const url = await this.downloadUrl(id, { retry: 'never' }); // asks Graph (with the token) unless the link is fresh
      try {
        return await this.call(url, { headers }, { ...once, auth: false });
      } catch (err) {
        if (![401, 403].includes(err.status)) throw err;
        this.urls.delete(id); // the link ran out: ask for a new one, once
        // A refused link isn't the sign-in expiring: the next way gets its turn.
        if (attempt) throw new MicrosoftError('no-link', 'OneDrive refused its own download link.', err.status);
      }
    }
  }

  async downloadUrl(id, options = {}) {
    const hit = this.urls.get(id);
    if (hit && hit.until > Date.now()) return hit.url;
    // The whole item: asked for by name ($select), the link is often left out.
    const item = await this.json(`/me/drive/items/${encodeURIComponent(id)}`, {}, options);
    const url = item['@microsoft.graph.downloadUrl'] || item['@content.downloadUrl'];
    if (!url) throw new MicrosoftError('no-link', 'OneDrive didn’t offer a download link for that file.');
    this.urls.set(id, { url, until: Date.now() + 20 * 60_000 });
    return url;
  }

  /**
   * Where the streaming worker can fetch this file itself, with byte ranges, in one request (as
   * with Google Drive), best first: the file's download address, which needs no token (when
   * OneDrive doesn't list it, following /content finds it), then Graph's contentStream with the
   * access token.
   */
  async streamSources(id, { fresh = false } = {}) {
    if (fresh) this.urls.delete(id);
    const direct = await this.downloadUrl(id, { retry: 'never' })
      .catch(() => this.followContent(id))
      .catch(() => null);
    const stream = { url: `${GRAPH_BETA}/me/drive/items/${encodeURIComponent(id)}/contentStream`, token: this.getToken() };
    return direct ? [{ url: direct }, stream] : [stream];
  }

  /** The download address /content redirects to (asked for one byte), kept like a download link. */
  async followContent(id) {
    const res = await this.call(`/me/drive/items/${encodeURIComponent(id)}/content`, { headers: { Range: 'bytes=0-0' } }, { retry: 'never', stream: true });
    Promise.resolve(res.body?.cancel()).catch(() => {}); // the whole file, if the range was ignored
    if (!res.url || new URL(res.url).hostname === 'graph.microsoft.com') return null; // not a download address
    this.urls.set(id, { url: res.url, until: Date.now() + 20 * 60_000 });
    return res.url;
  }

  /** A file's earlier versions, newest first, without its current one: [{ id, at }]. */
  async versions(id) {
    const { value = [] } = await this.json(`/me/drive/items/${encodeURIComponent(id)}/versions`);
    return value
      .slice(1) // the first is the current one
      .map((v) => ({ id: v.id, at: Date.parse(v.lastModifiedDateTime) || 0 }))
      .sort((a, b) => b.at - a.at);
  }

  /** What a file held at an earlier version: its content (the browser follows OneDrive to it), or its download link. */
  async readVersion(id, versionId) {
    const path = `/me/drive/items/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}`;
    try {
      return await (await this.call(`${path}/content`, {}, { retry: 'never' })).text();
    } catch (err) {
      if (err?.name === 'AbortError' || err?.code === 'expired') throw err;
      const version = await this.json(path);
      const url = version['@microsoft.graph.downloadUrl'] || version['@content.downloadUrl'];
      if (!url) throw err;
      return (await this.call(url, {}, { auth: false })).text();
    }
  }

  /** A text file, read again after a passing failure. */
  async readText(id) {
    return retrying(async () => (await this.content(id)).text());
  }

  /** Encrypted bytes [start, end], as a Response; read again after a passing failure. */
  async readRange(id, start, end) {
    return retrying(() => this.readRangeOnce(id, start, end));
  }

  async readRangeOnce(id, start, end) {
    if (this.whole?.id === id) return new Response(this.whole.bytes.subarray(start, end + 1));
    if (!this.wholeOnly) {
      try {
        const res = await this.content(id, [start, end]);
        if (res.status === 206) return res;
        // 200: OneDrive ignored the range and sent the whole file. Keep it (if it isn't huge), so
        // the next pieces don't download all of it again.
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length <= WHOLE_FILE_LIMIT) this.whole = { id, bytes };
        return new Response(bytes.subarray(start, end + 1));
      } catch (err) {
        if (err.code !== 'network') throw err;
        // If a plain read works, this browser just can't ask for a range: read whole files from now on.
        const bytes = new Uint8Array(await (await this.content(id)).arrayBuffer());
        this.wholeOnly = true;
        this.whole = { id, bytes };
      }
    }
    if (this.whole?.id !== id) this.whole = { id, bytes: new Uint8Array(await (await this.content(id)).arrayBuffer()) };
    return new Response(this.whole.bytes.subarray(start, end + 1));
  }

  async revision(id) {
    return (await this.json(`/me/drive/items/${encodeURIComponent(id)}?$select=eTag`)).eTag;
  }

  /** A new text file in Secure Box's folder; fails if the name is taken. Returns { id, eTag }. */
  async createText(name, text) {
    const item = await this.json(
      `${APP_ROOT}:/${encodeURIComponent(name)}:/content?@microsoft.graph.conflictBehavior=fail`,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: text },
      { timeout: timeFor(text.length) },
    );
    return { id: item.id, eTag: item.eTag };
  }

  /**
   * Replaces a text file; with `ifMatch`, only if nobody else changed it since. Returns the new
   * eTag. `retry`: 'safe' for a file that's the same however often it's written (the key ring);
   * the vault is tried again by whoever saves it, who checks it first (commit() in cloud.js).
   */
  async updateText(id, text, ifMatch = '', { retry = 'unprocessed' } = {}) {
    const item = await this.json(
      `/me/drive/items/${encodeURIComponent(id)}/content`,
      { method: 'PUT', headers: { 'Content-Type': 'application/json', ...(ifMatch ? { 'If-Match': ifMatch } : {}) }, body: text },
      { retry, timeout: timeFor(text.length) },
    );
    this.urls.delete(id);
    if (this.whole?.id === id) this.whole = null;
    return item.eTag;
  }

  /** The id of Secure Box's own folder. Some OneDrives don't make anything inside it by its alias. */
  async rootId() {
    if (!this.root) this.root = (await this.json(APP_ROOT)).id;
    return this.root;
  }

  /** A folder at the top of Secure Box's folder (made if it isn't there yet): its id. */
  async folder(name) {
    const find = async () => (await this.listRoot()).find((i) => i.name === name && i.folder)?.id;
    const found = await find();
    if (found) return found;
    try {
      // No conflictBehavior: the default fails if the name is taken. Never 'replace', which
      // would throw away the files in the folder.
      const item = await this.json(
        `/me/drive/items/${encodeURIComponent(await this.rootId())}/children`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, folder: {} }) },
        { retry: 'safe' }, // made twice, the second fails as "exists", which is found below
      );
      return item.id;
    } catch (err) {
      if (err.code !== 'exists') throw err;
      const made = await find(); // another device made it a moment ago
      if (made) return made;
      throw err;
    }
  }

  async remove(id) {
    await this.call(`/me/drive/items/${encodeURIComponent(id)}`, { method: 'DELETE' }, { okStatuses: [404] }); // to OneDrive's recycle bin
    this.urls.delete(id);
  }

  /** Free space in this OneDrive, in bytes, or null when OneDrive doesn't say. */
  async freeSpace() {
    return (await this.storage()).free;
  }

  /**
   * This OneDrive's storage: { free, total } in bytes (null when unknown), `state`: OneDrive's own
   * word for it ('normal', 'nearing', 'critical', or 'exceeded': over its limit, read-only), how
   * far it's `over` its limit (0 if it isn't), and what its recycle `bin` holds (null if not said).
   */
  async storage() {
    const { quota = {} } = await this.json('/me/drive?$select=quota');
    const number = (n) => (Number.isFinite(n) ? n : null);
    const [remaining, total, used] = [number(quota.remaining), number(quota.total), number(quota.used)];
    const over = remaining !== null && remaining < 0 ? -remaining : used !== null && total !== null && used > total ? used - total : 0;
    return { free: remaining === null ? null : Math.max(0, remaining), total, state: quota.state || '', over, bin: number(quota.deleted) };
  }

  /** A file by its path inside Secure Box's folder ("Encrypted files/<name>"): { id, size }, or null if there's none. */
  async fileAt(path) {
    const res = await this.call(`${APP_ROOT}:/${path.split('/').map(encodeURIComponent).join('/')}?$select=id,size,file`, {}, { okStatuses: [404] });
    if (res.status === 404) return null;
    const item = await res.json();
    return item.file ? { id: item.id, size: Number(item.size) || 0 } : null;
  }

  /** The files in a folder (by its id): [{ id, name, size }], every page of them. */
  async listFolder(id) {
    const out = [];
    for (let next = `/me/drive/items/${encodeURIComponent(id)}/children?$select=id,name,size,file&$top=200`; next; ) {
      const page = await this.json(next);
      out.push(...(page.value || []).filter((i) => i.file).map((i) => ({ id: i.id, name: i.name, size: Number(i.size) || 0 })));
      next = page['@odata.nextLink'] || '';
    }
    return out;
  }

  /**
   * Starts a resumable upload into `parentId`. Returns send(piece, offset, total) for the piece
   * writer: null until the last piece, then the new file's id. Starting one makes no file yet, so
   * it's tried again freely. An upload OneDrive no longer knows (it ran out) is a MicrosoftError
   * 'session-gone': that file starts over (files.js).
   */
  async startUpload({ parentId, folderName, name, signal, onWait }) {
    // Into a folder by its id, or by its name inside Secure Box's folder (OneDrive makes it if needed).
    const where = parentId ? `/me/drive/items/${encodeURIComponent(parentId)}` : `${APP_ROOT}:/${encodeURIComponent(folderName)}/`;
    const session = await this.json(
      `${where}${parentId ? ':/' : ''}${encodeURIComponent(name)}:/createUploadSession`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'fail', name } }), // the name matches the path
        signal,
      },
      { retry: 'safe' },
    );
    const { uploadUrl } = session;
    if (!uploadUrl) throw oneDriveFailure('busy', 0, 'OneDrive didn’t start the upload', 'try again');
    // The upload link is already authorized: no token goes with it.
    const ask = (init, options) =>
      this.send(uploadUrl, { ...init, signal }, { auth: false, ...options }).catch((err) => {
        if (err?.status === 404 || err?.status === 410) err.code = 'session-gone';
        throw err;
      });
    const send = async (piece, offset, total) => {
      let from = offset;
      let bytes = piece;
      for (let attempt = 1; ; attempt++) {
        try {
          const res = await ask({ method: 'PUT', headers: { 'Content-Range': `bytes ${from}-${from + bytes.length - 1}/${total}` }, body: bytes }, { timeout: timeFor(bytes.length) });
          if (res.status === 202) return null;
          return (await res.json()).id;
        } catch (err) {
          // Offline, or OneDrive failing: wait, ask what it still expects, go on from there.
          if (await waitForConnection(err, signal, onWait)) attempt = 0;
          else if (!transient(err) || attempt >= MAX_PIECE_ATTEMPTS) throw err;
          else await wait(backoff(attempt - 1, err.retryAfter), signal);
          let expected;
          try {
            expected = (await (await ask({})).json()).nextExpectedRanges || [];
          } catch (statusErr) {
            if (!transient(statusErr)) throw statusErr;
            continue;
          }
          const next = Number(String(expected[0] ?? '').split('-')[0]);
          if (!expected.length) continue; // nothing reported: send the piece again
          if (next >= offset + piece.length) return null; // this piece arrived; only the answer was lost
          if (next < offset) throw oneDriveFailure('session-gone', 0, 'OneDrive lost part of the upload', 'try uploading the file again');
          from = next;
          bytes = piece.subarray(next - offset);
        }
      }
    };
    send.pieceSize = ONEDRIVE_PIECE;
    send.abort = () => this.call(uploadUrl, { method: 'DELETE' }, { auth: false, okStatuses: [404], retry: 'never' }).catch(() => {}); // it runs out by itself anyway
    return send;
  }
}
