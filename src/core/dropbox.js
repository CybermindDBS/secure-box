/**
 * Dropbox sign-in and every Dropbox call Secure Box makes. No Dropbox JavaScript is loaded.
 *
 * Sign-in is OAuth 2.0's authorization code flow with PKCE, which Dropbox recommends for apps
 * that run in a browser. The code comes back to this page (a full-page redirect, or a pop-up when
 * reconnecting) and is exchanged here for an access token, which lasts a few hours. Nothing that
 * lasts longer is asked for (token_access_type=online): after that, one more sign-in.
 *
 * Secure Box is an "App folder" app: it can see its own folder in Dropbox ("Apps/Secure Box Vault",
 * clouds.js) and nothing else. Files are named by their path in that folder.
 *
 * Unlike the other clouds, Dropbox
 *   - takes one change to an account at a time, so changes wait for each other here (turn), and
 *     uploads that finish meanwhile are put in their place together (place);
 *   - says it's full only once a whole file was sent, so the free space is asked first (createRoom);
 *   - doesn't count deleted files toward the storage.
 */
import { randomBytes, toBase64Url, utf8 } from './crypto.js';
import { browserOffline, cloudWords, isOffline, registrationWords, worded } from './failure.js';
import { formatBytes } from './filetypes.js';
import { redirectUri } from './google.js';
import { watchPopup } from './popup.js';
import { MAX_PIECE_ATTEMPTS, RETRY_FOR, SMALL_REQUEST, backoff, fetchWithin, retrying, timeFor, transient, wait, waitForConnection } from './retry.js';

const AUTHORIZE = 'https://www.dropbox.com/oauth2/authorize';
const TOKEN = 'https://api.dropboxapi.com/oauth2/token';
const API = 'https://api.dropboxapi.com/2/';
const CONTENT = 'https://content.dropboxapi.com/2/'; // requests that carry a file's bytes
const FILE_SCOPES = ['files.metadata.read', 'files.content.read', 'files.content.write'];
const SCOPES = ['account_info.read', ...FILE_SCOPES]; // account_info.read: who signed in, and the free space
const PENDING_KEY = 'unibox.dbauth';
const STATE_PREFIX = 'db.';
const POPUP_PREFIX = 'popup.'; // the pop-up relay in google.js passes these on
const CHANNEL = 'unibox-auth';
/** Upload pieces: multiples of 4 MiB, as Dropbox asks; 8 MiB keeps requests few and memory low. */
export const DROPBOX_PIECE = 8 * 1024 * 1024;
const BATCH = 1000; // the most uploads finished, or files deleted, in one request

export class DropboxError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'DropboxError';
    this.code = code;
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------
const challengeFor = async (verifier) => toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(verifier))));

/**
 * What the app's sign-in prompts are at Dropbox. It has no account chooser, and can't be told
 * which account to use: for another one, it's asked to sign in anew.
 */
const PROMPTS = { select_account: 'login', consent: 'consent' };

function authorizeUrl({ clientId, state, challenge, prompt }) {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri(),
    scope: SCOPES.join(' '),
    state,
    code_challenge: challenge, // so the code, which comes back in the address, is no use to anyone else
    code_challenge_method: 'S256',
    token_access_type: 'online',
  });
  if (PROMPTS[prompt]) params.set('prompt', PROMPTS[prompt]);
  return `${AUTHORIZE}?${params}`;
}

/**
 * Full-page redirect to Dropbox; `prompt` may be '', 'select_account' or 'consent'. `silent`:
 * Secure Box goes there by itself. Someone signed in to Dropbox in this browser, who allowed Secure
 * Box before, comes straight back (to an https address; for localhost, Dropbox asks every time).
 * Anyone else gets a page of Dropbox's own, to sign in or to allow Secure Box. It can't be told not
 * to show one, as the other clouds can: asked for that (prompt=none), it shows its sign-in page all
 * the same, or an "Error (500)" where it would have to ask. `loginHint` is then the account it must
 * be, as Dropbox answers for whichever one is signed in to it.
 */
export async function beginDropboxSignIn({ clientId, loginHint = '', prompt = '', silent = false }) {
  const state = `${STATE_PREFIX}${toBase64Url(randomBytes(16))}`;
  const verifier = toBase64Url(randomBytes(32));
  sessionStorage.setItem(PENDING_KEY, JSON.stringify({ state, verifier, silent, email: loginHint, chosen: prompt === 'select_account' }));
  location.assign(authorizeUrl({ clientId, state, challenge: await challengeFor(verifier), prompt }));
}

function pendingSignIn() {
  try {
    return JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null');
  } catch {
    return null;
  }
}

/**
 * Whether this tab left for Dropbox and never got an answer: you came Back from a page of its
 * own. A background sign-in isn't tried again then, or Back would lead nowhere.
 */
export const dropboxUnanswered = () => Boolean(pendingSignIn());

const OAUTH_ERRORS = {
  access_denied: 'Sign-in was cancelled.',
  interaction_required: 'Dropbox needs you to confirm the sign-in. Please try again.',
  login_required: 'Please sign in to your Dropbox account.',
  consent_required: 'Please allow the requested permissions to continue.',
  invalid_grant: 'The Dropbox sign-in expired. Please sign in again.',
  server_error: 'Dropbox couldn’t sign you in just now. Try again in a few minutes.',
  temporarily_unavailable: 'Dropbox couldn’t sign you in just now. Try again in a few minutes.',
};

/** Sign-in failures on Secure Box's side, its registration at Dropbox: vaults.js offers to report them. */
const REGISTRATION_ERRORS = new Set(['unauthorized_client', 'invalid_client', 'invalid_request', 'unsupported_response_type', 'unsupported_grant_type', 'invalid_scope']);

/** A Dropbox sign-in failure `error` (Dropbox may say more after the code: "invalid_client: Invalid client_id"). */
function signInError(error, status = 0) {
  const code = String(error || '').split(':')[0].trim();
  if (REGISTRATION_ERRORS.has(code)) {
    const { title, why } = registrationWords('Dropbox');
    console.warn(`Dropbox sign-in failed: ${code}.`);
    return Object.assign(worded(new DropboxError('registration', '', status), `${title}. ${why}`), { title, body: `${why}.`, detail: code });
  }
  return new DropboxError(code || 'token', OAUTH_ERRORS[code] || `Dropbox sign-in failed (${code || status}).`, status);
}

/** Exchanges the sign-in's `code` for an access token. The code works once, so this isn't tried again. */
async function tokenRequest(clientId, code, verifier) {
  const res = await fetchWithin(
    TOKEN,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: verifier }),
      cache: 'no-store',
      credentials: 'omit',
    },
    { fail: (kind) => dropboxFailure(kind) },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw res.status >= 500 ? dropboxFailure('busy', res.status) : signInError(data.error, res.status);
  if (!data.access_token || typeof data.account_id !== 'string') throw new DropboxError('incomplete', 'Dropbox did not return the expected tokens.');
  return data;
}

/**
 * What an account is called, on screen and in what this browser remembers: its email address, and
 * the team's name if it's a team's. One address can have several accounts (Dropbox calls them
 * workspaces: your own, and one for each team you're in), each with its own files, so its own vault.
 */
const accountName = ({ email, team }) => [email, team?.name].filter(Boolean).join(' · ');

/**
 * Secure Box's sign-in record, from the `code` Dropbox sent back. `expectedSub`: the account it
 * must be ('wrong-account' otherwise). An account is known by its id: at Dropbox an email address
 * can change, and move to another account. Its name is only shown. `chosen`: Dropbox was told to
 * ask which account, so it's no surprise (vaults.js unusualAccount).
 */
async function finishSignIn(clientId, { code, verifier, expectedSub = '', chosen = false }) {
  if (!code) throw new DropboxError('incomplete', 'Dropbox did not return a sign-in code.');
  const data = await tokenRequest(clientId, code, verifier);
  const dropbox = new Dropbox(() => data.access_token);
  if (expectedSub && data.account_id !== expectedSub) {
    const name = await dropbox.account().then(accountName, () => '');
    throw new DropboxError('wrong-account', `That was a different Dropbox account${name ? ` (${name})` : ''}.`);
  }
  const account = await dropbox.account();
  const granted = typeof data.scope === 'string' ? new Set(data.scope.split(/\s+/)) : null;
  return {
    provider: 'dropbox',
    accessToken: data.access_token,
    refreshToken: '',
    expiresAt: Date.now() + (Number(data.expires_in) || 4 * 3600) * 1000,
    identity: { sub: data.account_id, email: accountName(account) },
    driveGranted: !granted || FILE_SCOPES.every((scope) => granted.has(scope)),
    chosen,
  };
}

const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

/** After Dropbox's redirect: the sign-in, or null when this page load isn't one. */
export async function takeDropboxRedirect(clientId) {
  const query = new URLSearchParams(location.search); // where Dropbox answers
  const fragment = new URLSearchParams(location.hash.slice(1));
  const params = [query, fragment].find((p) => (p.get('state') || '').startsWith(STATE_PREFIX));
  if (!params) return null;
  history.replaceState(null, '', `${location.pathname}${query.has('demo') ? '?demo' : ''}`);
  const pending = pendingSignIn();
  sessionStorage.removeItem(PENDING_KEY);
  try {
    if (!clientId) throw new DropboxError('setup', 'This copy of Secure Box isn’t set up for Dropbox.');
    if (!pending || params.get('state') !== pending.state) throw new DropboxError('state', 'The sign-in response did not match this browser tab. Please try again.');
    if (params.get('error')) throw signInError(params.get('error'));
    const auth = await finishSignIn(clientId, { code: params.get('code'), verifier: pending.verifier, chosen: Boolean(pending.chosen) });
    // In the background Dropbox answers for the account signed in to it here: only the one used
    // last is taken without asking.
    if (pending.silent && pending.email && !sameName(auth.identity.email, pending.email)) {
      throw new DropboxError('other-account', `You’re signed in to Dropbox as ${auth.identity.email}, but this browser last used ${pending.email} there.`);
    }
    return auth;
  } catch (err) {
    // One Secure Box made by itself isn't an error to show: nobody asked for it.
    if (pending?.silent && err instanceof DropboxError) err.silent = true;
    throw err;
  }
}

/** The last pop-up came back as another account: the next one asks Dropbox to sign in anew. */
let cameAsAnother = false;

/** Must be called straight from a click (pop-up blockers). Resolves with a fresh sign-in, for the account `expectedSub`. */
export function reconnectDropboxWithPopup({ clientId, expectedSub = '', prompt = '', signal, onAnswer }) {
  // Opened first and pointed at Dropbox afterwards, so the click still counts.
  const popup = window.open('', 'unibox-dropbox', 'popup=yes,width=600,height=740');
  if (!popup) return Promise.reject(new DropboxError('popup-blocked', 'Your browser blocked the Dropbox window. Allow pop-ups for this site and try again.'));
  const state = `${POPUP_PREFIX}${STATE_PREFIX}${toBase64Url(randomBytes(16))}`;
  const verifier = toBase64Url(randomBytes(32));
  const asks = prompt || (cameAsAnother ? 'select_account' : '');
  return new Promise((resolve, reject) => {
    const channel = new BroadcastChannel(CHANNEL);
    const timer = setTimeout(() => finish(reject, new DropboxError('timeout', 'Dropbox sign-in timed out.')), 5 * 60_000);
    // Closed without signing in: say so, instead of waiting for nothing.
    const stopWatching = watchPopup(popup, () => finish(reject, new DropboxError('popup-closed', 'The Dropbox window was closed before you signed in.')));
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
      finish(reject, new DropboxError('cancelled', 'Cancelled.'));
    };
    signal?.addEventListener('abort', onAbort);
    channel.onmessage = async (event) => {
      const params = new URLSearchParams(event.data?.fragment || '');
      if (params.get('state') !== state) return;
      stopWaiting(); // the pop-up closes now, and taking its answer needs seconds more
      onAnswer?.();
      try {
        if (params.get('error')) throw signInError(params.get('error'));
        const auth = await finishSignIn(clientId, { code: params.get('code'), verifier, expectedSub, chosen: asks === 'select_account' });
        cameAsAnother = false;
        finish(resolve, auth);
      } catch (err) {
        cameAsAnother = err.code === 'wrong-account';
        finish(reject, cameAsAnother ? new DropboxError('wrong-account', `${err.message} Try again: Dropbox then asks you to sign in, so you can use the account you unlocked Secure Box with.`) : err);
      }
    };
    challengeFor(verifier).then(
      (challenge) => {
        popup.location.href = authorizeUrl({ clientId, state, challenge, prompt: asks });
      },
      (err) => finish(reject, err),
    );
  });
}

// ---------------------------------------------------------------------------
// What Dropbox's answers mean
// ---------------------------------------------------------------------------
/** A DropboxError of kind `code`, in the words failure.js has for it, or in `why` and `advice`. */
export function dropboxFailure(code, status = 0, why = '', advice = '') {
  const [said, todo] = (!why && cloudWords(code, 'Dropbox')) || [why, advice];
  const err = worded(new DropboxError(code, '', status), said, todo);
  if (code === 'network') err.offline = browserOffline();
  return err;
}

/** The words for a full Dropbox. */
export const DROPBOX_FULL = 'Your Dropbox is full';

/**
 * The tags of a Dropbox error, from the outside in, which say what went wrong:
 * { '.tag': 'path', path: { '.tag': 'not_found' } } is ['path', 'not_found'].
 */
export function tagsOf(error) {
  const tags = [];
  for (let e = error; e?.['.tag'] && tags.length < 8; e = e[e['.tag']] ?? e.reason) tags.push(e['.tag']);
  return tags;
}

/**
 * The failure Dropbox's `tags` name, in words: for a whole request, or for one of the files in
 * it. The tags stay on it (`tags`), for the calls where one means something of its own.
 */
function failureOf(tags, { status = 409, retryAfter = 0, said = '' } = {}) {
  const has = (...names) => names.some((name) => tags.includes(name));
  const failure = () => {
    if (status === 401) {
      if (has('missing_scope')) return new DropboxError('drive-scope', 'Secure Box needs permission to use its folder in your Dropbox.', 401);
      if (has('user_suspended')) return dropboxFailure('refused', 401, 'Dropbox has suspended this account. Sign in at dropbox.com to see why');
      return new DropboxError('expired', 'Your Dropbox access has ended. Reconnect to continue.', 401);
    }
    if (has('insufficient_space')) return dropboxFailure('quota', status, DROPBOX_FULL, 'free up space, then try again');
    if (has('member_folder_insufficient_space', 'team_folder_insufficient_space')) return dropboxFailure('quota', status, 'Your Dropbox has reached the storage limit your team set', 'free up space, then try again');
    if (has('upload_traffic_limit_reached')) return dropboxFailure('upload-limit', status, 'Your Dropbox account has reached its upload limit for this month');
    if (status === 429 || has('too_many_write_operations', 'too_many_requests')) return Object.assign(dropboxFailure('throttled', status), { retryAfter });
    if (has('not_found')) return dropboxFailure('not-found', 404, 'Dropbox couldn’t find a file Secure Box needs. It may have been deleted a moment ago', 'try again');
    if (has('conflict')) return new DropboxError('exists', 'A file with that name already exists in Dropbox.', 409);
    if (has('restricted_content')) return dropboxFailure('harmful', status, 'Dropbox won’t hand over this file: it restricted it');
    if (has('locked')) return dropboxFailure('busy', status, 'Dropbox is keeping this file locked for now', 'try again in a few minutes');
    if (status === 408) return dropboxFailure('timeout', status);
    if (status >= 500) return dropboxFailure('busy', status);
    if (status === 403 || has('no_write_permission', 'access_restricted', 'operation_suppressed')) {
      return dropboxFailure('refused', 403, said ? `Dropbox refused Secure Box access: “${said}”` : 'Dropbox refused Secure Box access to its folder. If this is a team account, its admin may not allow it');
    }
    // Something Secure Box doesn't know of: Dropbox's own words, quoted as theirs.
    const words = said || tags.join('/');
    return dropboxFailure('drive', status, words ? `Dropbox answered with an error: “${words}”` : `Dropbox answered with an error (${status})`, 'try again');
  };
  return Object.assign(failure(), { tags });
}

/**
 * Dropbox's answer to a request that failed (`route`: which one), as a DropboxError; or null when
 * it only says there's nothing at the path, and that's fine (`absent`).
 */
async function dropboxError(res, route, absent = false) {
  const text = await res.text().catch(() => '');
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* plain text: a request Dropbox couldn't make sense of (400), or an answer from in between */
  }
  const error = body?.error;
  const tags = tagsOf(error?.['.tag'] ? error : error?.reason); // too many requests: its tag is the reason
  const { status } = res;
  if (absent && status === 409 && tags.at(-1) === 'not_found') return null;
  const said = String(body?.user_message?.text || (status === 400 && !body ? text : '')).trim().replace(/[.!]\s*$/, '').slice(0, 200);
  console.warn(`Dropbox: ${route} failed (${status}${tags.length ? ` ${tags.join('/')}` : ''}).`, status === 400 ? text.slice(0, 200) : '');
  // Its Retry-After header can't be read here (CORS): the same number is in the answer.
  const err = failureOf(tags, { status, retryAfter: Number(error?.retry_after) || 0, said });
  if (tags.includes('incorrect_offset')) err.correctOffset = Number((error.incorrect_offset || error.lookup_failed || error).correct_offset);
  return err;
}

/** When a request is tried again after a passing failure. */
const RETRY = {
  // A read, or a change that's the same however often it's made.
  safe: transient,
  // Dropbox asked to slow down, or was taking another change: it didn't take this one.
  unprocessed: (err) => err.code === 'throttled',
  never: () => false,
};

/** `value` as JSON a request header can carry: anything but plain ASCII is escaped, as Dropbox asks. */
export const headerJson = (value) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const stopped = () => new DOMException('Stopped.', 'AbortError');

// ---------------------------------------------------------------------------
// Dropbox, inside the app's own folder
// ---------------------------------------------------------------------------
export class Dropbox {
  /**
   * `onRefused(token, takenBack)`: Dropbox doesn't take the access token any more. It ran out, or was
   * taken back: Dropbox does that when the app's folder is deleted, or the app is disconnected in
   * the account's settings. The next sign-in then makes a new, empty folder, and "Deleted files" no
   * longer lists the deleted one: it has to be restored before that (session/explain.js says so).
   */
  constructor(getToken, onRefused = () => {}) {
    this.getToken = getToken;
    this.onRefused = onRefused;
    this.refused = ''; // the token it last refused
    this.line = Promise.resolve(); // the changes, one after another (turn)
    this.sent = []; // uploads sent in full, waiting to be put in their place (place)
    this.placing = null; // ...in the next turn, already asked for
  }

  /**
   * One Dropbox request, tried again after a passing failure as `retry` allows ('safe',
   * 'unprocessed' or 'never'), within time limits: `timeout` for the answer to start. `arg` is
   * what's asked; with `content` it goes in a header, as the request carries a file's bytes: ones
   * sent (`body`), or asked for (all of them, or `range`). `absent`: when there's nothing at the
   * path, this resolves null instead of failing. The answer is read before this resolves, unless
   * `stream` (then its body is read as it arrives).
   */
  async call(route, arg, { retry = 'never', signal, ...options } = {}) {
    return retrying(() => this.send(route, arg, { signal, ...options }), { again: RETRY[retry], signal });
  }

  /** One Dropbox request, once. */
  async send(route, arg, { content = false, body = null, range = '', absent = false, timeout = SMALL_REQUEST, stream = false, signal } = {}) {
    const token = this.getToken();
    const headers = { Authorization: `Bearer ${token}` };
    if (content) {
      headers['Dropbox-API-Arg'] = headerJson(arg);
      if (body !== null) headers['Content-Type'] = 'application/octet-stream';
      if (range) headers.Range = range;
    } else if (arg !== undefined) headers['Content-Type'] = 'application/json'; // without an argument, there's no body at all
    const res = await fetchWithin(
      `${content ? CONTENT : API}${route}`,
      { method: 'POST', headers, body: content ? body : arg === undefined ? null : JSON.stringify(arg), signal, cache: 'no-store', credentials: 'omit' },
      {
        timeout,
        stream,
        fail: (kind, err) => {
          console.warn(`Dropbox: ${route} ${kind === 'timeout' ? 'got no answer in time' : 'could not be sent'}.`, err?.message || '');
          return dropboxFailure(kind);
        },
      },
    );
    if (res.ok) return res;
    const failure = await dropboxError(res, route, absent);
    if (!failure) return null;
    if (failure.code === 'expired') {
      this.refused = token;
      this.onRefused(token, failure.tags.includes('invalid_access_token')); // one that ran out is "expired_access_token"
    }
    throw failure;
  }

  /** A request's answer, or null when there's nothing at the path (`absent`). */
  async json(route, arg, options) {
    return (await this.call(route, arg, options))?.json() ?? null;
  }

  /**
   * Runs `run`, a change to this Dropbox, once the ones before it are done: Dropbox takes one
   * change to an account at a time, and refuses the ones that cross ("too many write operations").
   */
  turn(run) {
    const next = this.line.then(run);
    this.line = next.catch(() => {});
    return next;
  }

  /** Who signed in: { account_id, email, team: { name, ... } if it's a team's, ... }. */
  account() {
    return this.json('users/get_current_account', undefined, { retry: 'safe' });
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------
  /** A text file at `path`: { text, rev }, or null if there's none. Dropbox says which version it sent. */
  async readText(path) {
    return retrying(async () => {
      const res = await this.send('files/download', { path }, { content: true, absent: true });
      if (!res) return null;
      const { rev } = JSON.parse(res.headers.get('Dropbox-API-Result') || '{}');
      if (!rev) throw dropboxFailure('drive', 0, 'Dropbox didn’t say which version of the file it sent', 'try again');
      return { text: await res.text(), rev };
    });
  }

  /** Encrypted bytes [start, end] of the file at `path`, as a Response; read again after a passing failure. */
  async readRange(path, start, end) {
    const res = await this.call('files/download', { path }, { content: true, range: `bytes=${start}-${end}`, retry: 'safe', stream: true });
    // 200: the whole file, as if no range was asked for.
    return res.status === 206 ? res : new Response((await res.arrayBuffer()).slice(start, end + 1));
  }

  /**
   * Where the streaming worker can fetch the file at `path` itself, with byte ranges: its address,
   * asked with the access token. `place`: what the worker calls Dropbox when that fails.
   */
  streamSource(path) {
    return { url: `${CONTENT}files/download?arg=${encodeURIComponent(headerJson({ path }))}`, token: this.getToken(), place: 'Dropbox' };
  }

  /** The file at `path`: { id (its path), rev, size }, or null if there's none. */
  async fileAt(path) {
    const item = await this.json('files/get_metadata', { path }, { retry: 'safe', absent: true });
    return item?.['.tag'] === 'file' ? { id: path, rev: item.rev, size: Number(item.size) || 0 } : null;
  }

  /**
   * Whether "Deleted files" lists the file that was at `path`, so it can be restored there. One that
   * went with the app's whole folder isn't listed any more once the app was signed in to again.
   */
  async wasDeletedAt(path) {
    const item = await this.json('files/get_metadata', { path, include_deleted: true }, { retry: 'safe', absent: true });
    return item?.['.tag'] === 'deleted';
  }

  /** The files in the folder at `path`: a Map of name -> size, every page of them (empty if there's no folder). */
  async listFolder(path) {
    for (let again = 0; ; again++) {
      try {
        const files = new Map();
        let page = await this.json('files/list_folder', { path, limit: 2000 }, { retry: 'safe', absent: true });
        while (page) {
          for (const item of page.entries || []) {
            if (item['.tag'] === 'file') files.set(item.name, Number(item.size) || 0);
            else if (item['.tag'] === 'deleted') files.delete(item.name); // meanwhile, on a later page
          }
          page = page.has_more ? await this.json('files/list_folder/continue', { cursor: page.cursor }, { retry: 'safe' }) : null;
        }
        return files;
      } catch (err) {
        // Too much changed meanwhile: Dropbox wants it listed from the start.
        if (!err?.tags?.includes('reset') || again === 2) throw err;
      }
    }
  }

  /** Earlier versions of the file at `path`, newest first, without its current one: [{ id, at }]. */
  async versions(path) {
    const found = await this.json('files/list_revisions', { path, mode: 'path', limit: 100 }, { retry: 'safe', absent: true });
    // The first is the current one, unless the file is deleted.
    return (found?.entries || []).slice(found?.is_deleted ? 0 : 1).map((v) => ({ id: v.rev, at: Date.parse(v.server_modified) || 0 }));
  }

  /** What a file held at an earlier version. */
  async readVersion(rev) {
    return (await this.readText(`rev:${rev}`))?.text ?? null;
  }

  /**
   * This Dropbox's storage: { free, total } in bytes (null when unknown), and how far it's `over`
   * its limit (0 if it isn't). In a team, that's the team's space, or the member's own limit where
   * its admin set one that stops uploads, whichever has less left. `bin`: deleted files don't count.
   */
  async storage() {
    const { used = 0, allocation = {} } = (await this.json('users/get_space_usage', undefined, { retry: 'safe' })) || {};
    const limits = [];
    const limit = (total, taken) => Number.isFinite(total) && total > 0 && limits.push({ total, left: total - taken });
    if (allocation['.tag'] === 'team') {
      limit(allocation.allocated, allocation.used);
      if (allocation.user_within_team_space_limit_type?.['.tag'] === 'stop_sync') limit(allocation.user_within_team_space_allocated, Math.max(used, allocation.user_within_team_space_used_cached || 0));
    } else limit(allocation.allocated, used);
    const [tightest] = limits.sort((a, b) => a.left - b.left);
    if (!tightest) return { free: null, total: null, over: 0, bin: 0 };
    return { free: Math.max(0, tightest.left), total: tightest.total, over: Math.max(0, -tightest.left), bin: 0 };
  }

  // -------------------------------------------------------------------------
  // Changing
  // -------------------------------------------------------------------------
  /**
   * Writes the text file at `path`, without telling Dropbox's own apps about each save (`mute`).
   * Returns its new version. As new, unless `over`: 'any' version there, or only the one named
   * (DropboxError 'conflict' if it changed since, or was deleted). One written twice is the same
   * file, so an answer that got lost is asked for again; but not for a save over one version (the
   * vault): whoever saves it checks it first (commit() in cloud.js).
   */
  async writeText(path, text, { over = '' } = {}) {
    const one = over && over !== 'any';
    const arg = { path, mode: one ? { '.tag': 'update', update: over } : over ? 'overwrite' : 'add', autorename: false, mute: true, strict_conflict: Boolean(one) };
    try {
      const saved = await this.turn(() => this.json('files/upload', arg, { content: true, body: text, retry: one ? 'unprocessed' : 'safe', timeout: timeFor(text.length) }));
      return saved.rev;
    } catch (err) {
      throw one && err?.code === 'exists' ? new DropboxError('conflict', 'The file changed on another device.', 409) : err;
    }
  }

  /** Deletes the file or folder at `path`, to Dropbox's “Deleted files” (one that isn't there counts as deleted). */
  async remove(path) {
    await this.turn(() => this.call('files/delete_v2', { path }, { retry: 'safe', absent: true }));
  }

  /**
   * Deletes the folder at `path` with all that's in it: its files first, when they're more than
   * Dropbox deletes in one go.
   */
  async removeFolder(path) {
    try {
      await this.remove(path);
    } catch (err) {
      if (!err?.tags?.includes('too_many_files')) throw err;
      const [stayed] = await this.removeMany([...(await this.listFolder(path)).keys()].map((name) => `${path}/${name}`));
      if (stayed) throw stayed.err;
      await this.remove(path);
    }
  }

  /**
   * Deletes the files at `paths`, up to a thousand in each request. `onRemoved(path)` hears of
   * each one that went. Resolves with the ones that stayed: [{ path, err }].
   */
  async removeMany(paths, onRemoved = () => {}) {
    const stayed = [];
    for (let i = 0; i < paths.length; i += BATCH) {
      let some = paths.slice(i, i + BATCH);
      try {
        await retrying(async () => {
          const results = await this.removeBatch(some);
          const again = []; // ones Dropbox was too busy for
          let busy = null;
          some.forEach((path, n) => {
            const tags = tagsOf(results[n]?.failure);
            const err = results[n]?.['.tag'] === 'success' || tags.at(-1) === 'not_found' ? null : failureOf(tags);
            if (!err) onRemoved(path);
            else if (transient(err)) {
              again.push(path);
              busy = err;
            } else stayed.push({ path, err });
          });
          some = again;
          if (busy) throw busy;
        });
      } catch (err) {
        // Nothing gets through now: the rest would only fail the same way.
        stayed.push(...[...some, ...paths.slice(i + BATCH)].map((path) => ({ path, err })));
        break;
      }
    }
    return stayed;
  }

  /**
   * One request to delete `paths`: Dropbox works through them in its own time, and is asked until
   * it's done. Other changes don't wait for that: one it refuses meanwhile is tried again anyway.
   */
  async removeBatch(paths) {
    const started = Date.now();
    let answer = await this.turn(() => this.json('files/delete_batch', { entries: paths.map((path) => ({ path })) }, { retry: 'safe' }));
    const job = answer.async_job_id;
    for (let n = 0; ['async_job_id', 'in_progress'].includes(answer['.tag']); n++) {
      if (Date.now() - started > 3 * RETRY_FOR) throw dropboxFailure('timeout');
      await wait(Math.min(3000, 250 * 1.5 ** n));
      answer = await this.json('files/delete_batch/check', { async_job_id: job }, { retry: 'safe' });
    }
    if (answer['.tag'] !== 'complete') throw failureOf(tagsOf(answer.failed));
    return answer.entries;
  }

  /**
   * Starts an upload to `path`. Returns send(piece, offset, total) for the piece writer: null until
   * the last piece, then the new file's path. Nothing shows in Dropbox until then: one that stops
   * leaves nothing behind (what was sent runs out by itself, in a week). `onSent()`: all of it was
   * sent, and it only waits for its turn to be put in its place, so the next one can be sent
   * meanwhile. `onWait('signin')`, then `onWait(false)`: it waits for a fresh sign-in, as it does
   * for the connection.
   */
  startUpload({ path, signal, onWait, onSent }) {
    let session = '';
    /** The piece at `offset`, with `last` the one that ends the upload; sent again after a passing failure. */
    const sendPiece = async (piece, offset, last) => {
      const end = offset + piece.length;
      let from = offset;
      let asked = false; // sent before, with no answer that it arrived
      for (let attempt = 1; ; attempt++) {
        const options = { content: true, body: from === offset ? piece : piece.subarray(from - offset), timeout: timeFor(end - from), signal };
        try {
          if (session) await this.send('files/upload_session/append_v2', { cursor: { session_id: session, offset: from }, close: last }, options);
          else session = (await (await this.send('files/upload_session/start', { close: last }, options)).json()).session_id;
          return;
        } catch (err) {
          const [tag] = err?.tags || [];
          // An earlier try did arrive, and only its answer was lost: on from where Dropbox is.
          if (tag === 'closed' && last && asked) return;
          if (tag === 'incorrect_offset' && err.correctOffset >= offset && err.correctOffset <= end && attempt < MAX_PIECE_ATTEMPTS) {
            from = err.correctOffset;
            if (from === end && !last) return;
            continue;
          }
          // An upload Dropbox no longer knows (it ran out): that file starts over (files.js).
          if (['not_found', 'closed', 'incorrect_offset'].includes(tag)) throw dropboxFailure('session-gone', 0, 'Dropbox lost part of the upload', 'try uploading the file again');
          asked = true;
          if ((await this.waitForSignIn(err, signal, onWait)) || (await waitForConnection(err, signal, onWait))) attempt = 0;
          else if (!transient(err) || attempt >= MAX_PIECE_ATTEMPTS) throw err;
          else await wait(backoff(attempt - 1, err.retryAfter), signal);
        }
      }
    };
    const send = async (piece, offset, total) => {
      const last = offset + piece.length === total;
      await sendPiece(piece, offset, last);
      if (!last) return null;
      onSent?.();
      await this.place({ session, size: total, path }, { signal, onWait });
      return path;
    };
    send.pieceSize = DROPBOX_PIECE;
    send.abort = async () => {};
    return send;
  }

  /**
   * An upload's request failed because the sign-in ran out: waits for a fresh one (Reconnect &
   * resume), telling `onWait`, and resolves true. Without `onWait`, or for any other failure,
   * resolves false at once.
   */
  async waitForSignIn(err, signal, onWait) {
    if (!onWait || err?.code !== 'expired') return false;
    onWait('signin');
    try {
      while (this.getToken() === this.refused) await wait(500, signal);
    } finally {
      onWait(false);
    }
    return true;
  }

  /**
   * Puts an upload sent in full ({ session, size, path }) in its place. Uploads that finish while
   * another change is under way go together in the next request. Resolves once it's there.
   */
  async place(upload, { signal, onWait } = {}) {
    for (;;) {
      try {
        await this.queued(upload, signal);
        break;
      } catch (err) {
        if (!(await this.waitForSignIn(err, signal, onWait)) && !(await waitForConnection(err, signal, onWait))) throw err;
      }
    }
    if (!signal?.aborted) return;
    // Stopped while it was being put there: it goes again.
    this.remove(upload.path).catch(() => {});
    throw stopped();
  }

  queued(upload, signal) {
    return new Promise((resolve, reject) => {
      const stop = () => {
        const i = this.sent.indexOf(waiting);
        if (i < 0) return; // on its way there already: see place()
        this.sent.splice(i, 1);
        reject(stopped());
      };
      const over = (settle) => (value) => {
        signal?.removeEventListener('abort', stop);
        settle(value);
      };
      const waiting = { upload, resolve: over(resolve), reject: over(reject) };
      this.sent.push(waiting);
      if (signal?.aborted) return stop();
      signal?.addEventListener('abort', stop, { once: true });
      return this.placeSoon();
    });
  }

  /** The uploads waiting for their place get it in the next turn, as many as one request takes. */
  placeSoon() {
    this.placing ??= this.turn(async () => {
      this.placing = null; // ones that finish from here on wait for the turn after
      const now = this.sent.splice(0, BATCH);
      if (this.sent.length) this.placeSoon();
      await this.placeAll(now);
    });
  }

  /** Puts the uploads `waiting` in their places in one request, again after a passing failure for about a minute. */
  async placeAll(waiting) {
    const started = Date.now();
    for (let attempt = 0; waiting.length; attempt++) {
      let failure = null;
      let again = waiting;
      try {
        const { entries } = await this.json(
          'files/upload_session/finish_batch_v2',
          { entries: waiting.map(({ upload: { session, size, path } }) => ({ cursor: { session_id: session, offset: size }, commit: { path, mode: 'add', autorename: false, mute: true } })) },
          { timeout: timeFor(0) },
        );
        again = [];
        for (const [i, item] of waiting.entries()) {
          const tags = tagsOf(entries[i]?.failure);
          const err = entries[i]?.['.tag'] === 'success' ? null : failureOf(tags);
          if (!err) item.resolve();
          else if (err.code === 'throttled') {
            again.push(item);
            failure = err;
          } else if (tags[0] !== 'lookup_failed') item.reject(err);
          // Asked before, with the answer lost: Dropbox may have put it there then.
          else if (item.upload.asked && (await this.fileAt(item.upload.path).catch(() => null))?.size === item.upload.size) item.resolve();
          else item.reject(dropboxFailure('session-gone', 0, 'Dropbox lost part of the upload', 'try uploading the file again'));
        }
      } catch (err) {
        failure = err;
        for (const { upload } of waiting) upload.asked = true;
      }
      waiting = again;
      if (!waiting.length) return;
      const ms = backoff(attempt, failure.retryAfter);
      if (!transient(failure) || isOffline(failure) || Date.now() - started + ms > RETRY_FOR) {
        for (const item of waiting) item.reject(failure);
        return;
      }
      await wait(ms);
    }
  }
}

/**
 * Whether an upload fits. Dropbox says it's full only once a whole file was sent, so each upload
 * asks here first: against the free space Dropbox gave last (asked again after a minute, and
 * before saying it's full), without what the uploads under way take, and those done since.
 * take(size) resolves with done(stored), to be called once the upload is over; it throws 'quota'
 * when it doesn't fit. When the free space can't be told, it goes ahead.
 */
export function createRoom(storage) {
  let seen = null; // { free, at }: what Dropbox said last
  let since = 0; // bytes stored since then
  let going = 0; // bytes of the uploads under way
  let asking = null;
  const left = () => (seen?.free == null ? Infinity : seen.free - since - going);
  const ask = () => {
    asking ??= storage()
      .then(({ free }) => {
        seen = { free, at: Date.now() };
        since = 0;
      })
      .catch((err) => {
        seen = null;
        console.warn('Dropbox: the free space can’t be told.', err?.message || err);
      })
      .finally(() => {
        asking = null;
      });
    return asking;
  };
  return {
    async take(size) {
      if (!seen || Date.now() - seen.at > 60_000 || left() < size) await ask();
      const free = left();
      if (free < size) throw dropboxFailure('quota', 0, free > 0 ? `There isn’t enough space left in your Dropbox (${formatBytes(free)})` : DROPBOX_FULL, 'free up space, then try again');
      going += size;
      let over = false;
      return (stored) => {
        if (over) return;
        over = true;
        going -= size;
        if (stored) since += size;
        else seen = null;
      };
    },
  };
}
