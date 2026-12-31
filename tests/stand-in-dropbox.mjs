// A stand-in for Dropbox, kept in memory: it answers the requests Secure Box makes the way
// Dropbox's API reference and specification say Dropbox does, awkward parts included. It takes one
// change to the account at a time and refuses any that crosses it, says it's full only once a file
// was sent whole, tells "nothing there" apart from every other refusal in the answer's words alone,
// and deletes many files in its own time. A request Dropbox couldn't make sense of is refused as
// Dropbox would (400, in plain text), so a wrong one fails a test instead of passing unnoticed.
import { createHash } from 'node:crypto';

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
/** JSON a header can carry, as Dropbox sends it. */
const inHeader = (value) => JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const summary = (error) => {
  const tags = [];
  for (let e = error; e?.['.tag']; e = e[e['.tag']] ?? e.reason) tags.push(e['.tag']);
  return `${tags.join('/')}/..`;
};
const NOT_FOUND = { '.tag': 'not_found' };
const FULL = { '.tag': 'insufficient_space' };
const CONFLICT = { '.tag': 'conflict', conflict: { '.tag': 'file' } };

export class StandInDropbox {
  constructor({ allocated = 2 * GB, others = 0, email = 'you@example.com', account = 'dbid:AAAyou' } = {}) {
    this.allocated = allocated; // the account's storage
    this.others = others; // what other things in the account take
    this.accounts = new Map([[account, email]]); // id -> its address, or { email, team: 'the team it belongs to' }
    this.tokens = new Map([['token', account]]); // access token -> account
    this.takenBack = new Set(); // access tokens Dropbox ended before their time
    this.deletedFolder = null; // the app's folder, deleted at dropbox.com: what was in it
    this.codes = new Map(); // sign-in code -> { challenge, account, client, redirect }
    this.scope = 'account_info.read files.metadata.read files.content.read files.content.write';
    this.files = new Map(); // lower-case path -> { path, rev, bytes, at }
    this.folders = new Map(); // lower-case path -> path
    this.history = new Map(); // lower-case path -> versions, newest first
    this.sessions = new Map(); // upload sessions: id -> { pieces, size, closed }
    this.links = new Map(); // temporary links: address -> lower-case path
    this.jobs = new Map(); // delete_batch jobs: id -> { polls, answer }
    this.calls = []; // every request: { route, arg, size (of the bytes sent), range }
    this.trouble = []; // what goes wrong next (see `next`)
    this.pageSize = 2000;
    this.polls = 1; // how often a delete_batch job is still under way when asked
    this.takes = 0; // how long a change takes, in ms: another one meanwhile crosses it
    this.lasts = 14400; // how long a sign-in lasts, in seconds
    this.changing = 0;
    this.crossed = 0; // changes refused because they crossed another
    this.made = 0;
  }

  /**
   * What goes wrong with the next request to `route`: 'unsent' (it never arrives), 'lost' (it's
   * carried out, but its answer never comes back), or an answer: { status, error, body, retryAfter },
   * where `error` is Dropbox's error value. `times`: how many of them, one after another.
   */
  next(route, trouble, times = 1) {
    for (let i = 0; i < times; i++) this.trouble.push({ route, trouble });
    return this;
  }

  used() {
    return this.others + [...this.files.values()].reduce((n, f) => n + f.bytes.length, 0);
  }

  /** What's at `path`, as text; undefined when there's nothing. */
  text(path) {
    const file = this.files.get(path.toLowerCase());
    return file && new TextDecoder().decode(file.bytes);
  }

  paths() {
    return [...this.files.values()].map((f) => f.path).sort();
  }

  routes(route = '') {
    return this.calls.filter((c) => !route || c.route === route);
  }

  /** Puts a file at `path`, as another device would. Returns its version. */
  put(path, content) {
    return this.write(path, typeof content === 'string' ? new TextEncoder().encode(content) : content, 'overwrite').rev;
  }

  // -------------------------------------------------------------------------
  // The account
  // -------------------------------------------------------------------------
  meta({ path, rev, bytes, at }) {
    return { name: path.split('/').pop(), path_display: path, path_lower: path.toLowerCase(), id: `id:${path.length}${rev}`, rev, size: bytes.length, server_modified: at, client_modified: at };
  }

  /** Writes a file, or returns Dropbox's WriteError. */
  write(path, bytes, mode, strict = false) {
    const key = path.toLowerCase();
    const there = this.files.get(key);
    const way = mode?.['.tag'] || mode;
    if (there && way !== 'overwrite') {
      if (way === 'add' || there.rev !== mode.update) {
        if (strict || !same(there.bytes, bytes)) return { error: CONFLICT };
        return there; // the same contents already: nothing to write, and no conflict
      }
    } else if (!there && way === 'update' && strict) return { error: CONFLICT };
    if (this.used() - (there?.bytes.length || 0) + bytes.length > this.allocated) return { error: FULL };
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (parent) this.folders.set(parent.toLowerCase(), parent);
    const n = ++this.made;
    const file = { path: there?.path || path, rev: `5f${n.toString(16).padStart(10, '0')}`, bytes: Uint8Array.from(bytes), at: new Date(1.79e12 + n * 60_000).toISOString().replace(/\.\d+/, '') };
    this.files.set(key, file);
    this.history.set(key, [file, ...(this.history.get(key) || [])]);
    return file;
  }

  /** Deletes a file, or a folder with what's in it; or returns Dropbox's DeleteError. */
  delete(path) {
    const key = path.toLowerCase();
    if (this.files.delete(key)) return null;
    if (!this.folders.delete(key)) return { '.tag': 'path_lookup', path_lookup: NOT_FOUND };
    for (const file of [...this.files.keys()]) if (file.startsWith(`${key}/`)) this.files.delete(file);
    return null;
  }

  /**
   * The app's whole folder deleted at dropbox.com. As the real one does (2026-12-23): every access
   * ends at once, and "Deleted files" lists the folder until somebody signs in to the app again,
   * which makes a new, empty one.
   */
  deleteAppFolder() {
    for (const token of this.tokens.keys()) this.takenBack.add(token);
    this.tokens.clear();
    this.deletedFolder = { files: this.files, folders: this.folders, history: this.history };
    this.files = new Map();
    this.folders = new Map();
    this.history = new Map();
  }

  /** Restores that folder in "Deleted files": false when it isn't listed there (any more). */
  restoreAppFolder() {
    if (!this.deletedFolder) return false;
    Object.assign(this, this.deletedFolder, { deletedFolder: null });
    return true;
  }

  // -------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------
  /** A fetch() that goes to this Dropbox. */
  get fetch() {
    return async (url, init = {}) => {
      if (init.signal?.aborted) throw new DOMException('Stopped.', 'AbortError');
      const { status, headers, body } = await this.handle({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body ?? null });
      if (init.signal?.aborted) throw new DOMException('Stopped.', 'AbortError');
      return new Response(status === 204 ? null : body, { status, headers });
    };
  }

  /** One request: { status, headers, body }. Throws, as fetch() does, when it doesn't get through. */
  async handle({ url, method, headers: given, body }) {
    const { hostname, pathname, searchParams } = new URL(url);
    const headers = new Headers(given);
    const content = hostname === 'content.dropboxapi.com';
    if (pathname === '/oauth2/token' && hostname === 'api.dropboxapi.com') return this.token(new URLSearchParams(String(body)));
    if (hostname.endsWith('.dl.dropboxusercontent.com')) return this.linked(pathname, headers);
    if (!content && hostname !== 'api.dropboxapi.com') throw new Error(`Not Dropbox: ${url}`);
    const route = pathname.replace(/^\/2\//, '');
    const whole = body instanceof Blob ? await body.arrayBuffer() : body;
    const sent = whole === null || whole === undefined ? null : typeof whole === 'string' ? new TextEncoder().encode(whole) : new Uint8Array(whole.buffer ? whole.buffer.slice(whole.byteOffset, whole.byteOffset + whole.byteLength) : whole);
    const refuse = (why) => ({ status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: `Error in call to API function "${route}": ${why}` });

    let arg;
    if (content) {
      const text = headers.get('Dropbox-API-Arg') ?? searchParams.get('arg');
      if (method !== 'POST' && !(method === 'GET' && route === 'files/download')) return refuse(`Unsupported method ${method}`);
      if (!text) return refuse('Must provide HTTP header "Dropbox-API-Arg" or URL parameter "arg".');
      if (/[^\x20-\x7e]/.test(text)) return refuse('HTTP header "Dropbox-API-Arg": could not decode input as JSON');
      const type = headers.get('Content-Type');
      if (route !== 'files/download' && type !== 'application/octet-stream') return refuse(`Bad HTTP "Content-Type" header: "${type}".`);
      if (route === 'files/download' && (sent || type)) return refuse('Unexpected body.');
      arg = JSON.parse(text);
    } else {
      if (method !== 'POST') return refuse(`Unsupported method ${method}`);
      const type = headers.get('Content-Type');
      if (sent ? type !== 'application/json' : type) return refuse(`Bad HTTP "Content-Type" header: "${type}".`);
      if (!sent !== route.startsWith('users/')) return refuse('request body: could not decode input as JSON');
      arg = sent ? JSON.parse(new TextDecoder().decode(sent)) : undefined;
    }
    this.calls.push({ route, arg, size: content && sent ? sent.length : 0, range: headers.get('Range') || '' });

    const at = this.trouble.findIndex((t) => t.route === route);
    const [{ trouble } = {}] = at < 0 ? [] : this.trouble.splice(at, 1);
    if (trouble === 'unsent') throw new TypeError('Failed to fetch');
    if (trouble && trouble !== 'lost') return typeof trouble === 'function' ? trouble() : this.answer(trouble);

    const access = (headers.get('Authorization') || '').replace(/^Bearer /, '');
    if (!this.tokens.has(access)) return this.answer({ status: 401, error: { '.tag': this.takenBack.has(access) ? 'invalid_access_token' : 'expired_access_token' } });

    const run = ROUTES[route];
    if (!run) return refuse('Unknown API function');
    const changes = /^files\/(upload$|delete|upload_session\/finish)/.test(route) && !route.endsWith('/check');
    if (changes && this.changing) {
      this.crossed++;
      return this.answer({ status: 429, error: { reason: { '.tag': 'too_many_write_operations' }, retry_after: 0 } });
    }
    this.changing += changes ? 1 : 0;
    try {
      if (changes && this.takes) await new Promise((resolve) => setTimeout(resolve, this.takes));
      const result = run.call(this, arg, sent, headers);
      if (trouble === 'lost') throw new TypeError('Failed to fetch');
      return this.answer(result);
    } finally {
      this.changing -= changes ? 1 : 0;
    }
  }

  /** A temporary link's file, or the part of it asked for: no token needed, until the link runs out (410). */
  linked(link, headers) {
    const file = this.files.get(this.links.get(link));
    if (!file) return { status: 410, headers: { 'Content-Type': 'text/plain' }, body: 'Gone' };
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(headers.get('Range') || '') || [];
    if (from === undefined) return { status: 200, headers: {}, body: file.bytes };
    if (Number(from) >= file.bytes.length) return { status: 416, headers: { 'Content-Range': `bytes */${file.bytes.length}` }, body: '' };
    const end = to ? Math.min(Number(to), file.bytes.length - 1) : file.bytes.length - 1;
    return { status: 206, headers: { 'Content-Range': `bytes ${from}-${end}/${file.bytes.length}` }, body: file.bytes.slice(Number(from), end + 1) };
  }

  answer({ status = 200, error, body, headers = {}, bytes, retryAfter }) {
    if (error) {
      const said = error.reason && !error['.tag'] ? { ...error, ...(retryAfter === undefined ? {} : { retry_after: retryAfter }) } : error;
      return { status: status === 200 ? 409 : status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error_summary: summary(said['.tag'] ? said : said.reason), error: said, ...(body || {}) }) };
    }
    if (bytes) return { status, headers: { 'Content-Type': 'application/octet-stream', ...headers }, body: bytes };
    return { status, headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body ?? null) };
  }

  // -------------------------------------------------------------------------
  // Signing in
  // -------------------------------------------------------------------------
  /**
   * The page at `url` (www.dropbox.com/oauth2/authorize), for someone signed in there as `account`
   * who allows it: the address Dropbox sends the browser back to.
   */
  authorize(url, { account = [...this.accounts.keys()][0], error = '' } = {}) {
    const { origin, pathname, searchParams: asked } = new URL(url);
    if (`${origin}${pathname}` !== 'https://www.dropbox.com/oauth2/authorize') throw new Error(`Not Dropbox’s sign-in: ${url}`);
    if (asked.get('response_type') !== 'code' || asked.get('code_challenge_method') !== 'S256' || !asked.get('code_challenge')) throw new Error('Not the code flow with PKCE.');
    const back = new URL(asked.get('redirect_uri'));
    back.searchParams.set('state', asked.get('state'));
    if (error) {
      back.searchParams.set('error', error);
      return back.href;
    }
    const code = `code${this.codes.size + 1}`;
    this.codes.set(code, { challenge: asked.get('code_challenge'), account, client: asked.get('client_id'), redirect: asked.get('redirect_uri') });
    back.searchParams.set('code', code);
    return back.href;
  }

  token(form) {
    const fail = (error) => ({ status: 400, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error, error_description: error }) });
    const asked = this.codes.get(form.get('code'));
    this.codes.delete(form.get('code')); // it works once
    if (form.get('grant_type') !== 'authorization_code') return fail('unsupported_grant_type');
    if (!asked || asked.redirect !== form.get('redirect_uri')) return fail('invalid_grant');
    if (asked.client !== form.get('client_id')) return fail('invalid_client: Invalid client_id or client_secret');
    if (createHash('sha256').update(form.get('code_verifier') || '').digest('base64url') !== asked.challenge) return fail('invalid_grant');
    const token = `token${this.tokens.size + this.takenBack.size + 1}`;
    this.tokens.set(token, asked.account);
    this.deletedFolder = null; // its place is taken by a new, empty one, and it's listed nowhere any more
    return { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ access_token: token, token_type: 'bearer', expires_in: this.lasts, scope: this.scope, account_id: asked.account, uid: '1' }) };
  }
}

const ROUTES = {
  'users/get_current_account'(arg, body, headers) {
    const id = this.tokens.get(headers.get('Authorization').replace(/^Bearer /, ''));
    const who = this.accounts.get(id);
    const { email, team } = typeof who === 'string' ? { email: who } : who;
    return { body: { account_id: id, email, email_verified: true, ...(team ? { team: { id: `dbtid:${team}`, name: team } } : {}) } };
  },
  'users/get_space_usage'() {
    return { body: { used: this.used(), allocation: { '.tag': 'individual', allocated: this.allocated } } };
  },
  'files/get_metadata'({ path, include_deleted: deleted = false }) {
    const file = this.files.get(path.toLowerCase());
    if (file) return { body: { '.tag': 'file', ...this.meta(file) } };
    if (deleted && this.history.has(path.toLowerCase())) return { body: { '.tag': 'deleted', name: path.split('/').pop(), path_display: path } };
    const folder = this.folders.get(path.toLowerCase());
    return folder ? { body: { '.tag': 'folder', name: folder.split('/').pop(), path_display: folder } } : { error: { '.tag': 'path', path: NOT_FOUND } };
  },
  'files/list_folder'({ path, limit = 2000 }) {
    const key = path.toLowerCase();
    if (key && !this.folders.has(key)) return { error: { '.tag': 'path', path: NOT_FOUND } };
    const entries = [...this.files.values()].filter((f) => f.path.toLowerCase().slice(0, f.path.lastIndexOf('/')) === key).map((f) => ({ '.tag': 'file', ...this.meta(f) }));
    return this.pageOf(entries, Math.min(limit, this.pageSize));
  },
  'files/list_folder/continue'({ cursor }) {
    const { entries, size } = this.jobs.get(cursor);
    return this.pageOf(entries, size);
  },
  'files/list_revisions'({ path, mode, limit = 10 }) {
    if (mode !== 'path') throw new Error('Only by path.');
    const versions = this.history.get(path.toLowerCase());
    if (!versions) return { error: { '.tag': 'path', path: NOT_FOUND } };
    return { body: { is_deleted: !this.files.has(path.toLowerCase()), entries: versions.slice(0, limit).map((v) => this.meta(v)), has_more: versions.length > limit } };
  },
  'files/download'({ path }, body, headers) {
    const version = path.startsWith('rev:') && [...this.history.values()].flat().find((v) => v.rev === path.slice(4));
    const file = version || this.files.get(path.toLowerCase());
    if (!file) return { error: { '.tag': 'path', path: NOT_FOUND } };
    const result = { 'Dropbox-API-Result': inHeader(this.meta(file)) };
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') || '') || [];
    if (from === undefined) return { bytes: file.bytes, headers: result };
    if (Number(from) >= file.bytes.length) return { status: 416, bytes: new Uint8Array(0), headers: { 'Content-Range': `bytes */${file.bytes.length}` } };
    const end = Math.min(Number(to), file.bytes.length - 1);
    return { status: 206, bytes: file.bytes.slice(Number(from), end + 1), headers: { ...result, 'Content-Range': `bytes ${from}-${end}/${file.bytes.length}` } };
  },
  'files/upload'({ path, mode = 'add', autorename = false, strict_conflict: strict = false }, body) {
    if (autorename) throw new Error('Never under another name.');
    const file = this.write(path, body, mode, strict);
    return file.error ? { error: { '.tag': 'path', reason: file.error, upload_session_id: 'S' } } : { body: this.meta(file) };
  },
  'files/upload_session/start'({ close = false }, body) {
    const id = `session${++this.made}`;
    this.sessions.set(id, { pieces: [body], size: body.length, closed: close });
    return { body: { session_id: id } };
  },
  'files/upload_session/append_v2'({ cursor, close = false }, body) {
    const error = this.append(cursor, close, body);
    return error ? { error } : { body: null };
  },
  'files/upload_session/start_batch'({ num_sessions: count }) {
    if (!(count >= 1 && count <= 1000)) throw new Error('Between 1 and 1000 sessions.');
    const ids = Array.from({ length: count }, () => `session${++this.made}`);
    for (const id of ids) this.sessions.set(id, { pieces: [], size: 0, closed: false });
    return { body: { session_ids: ids } };
  },
  'files/upload_session/append_batch'({ entries }, body) {
    if (entries.length > 500) throw new Error('At most 500 at once.');
    if (body.length !== entries.reduce((n, e) => n + e.length, 0)) return { error: { '.tag': 'length_mismatch' } };
    let at = 0;
    return {
      body: {
        entries: entries.map(({ cursor, length, close }) => {
          const failure = this.append(cursor, close, body.slice(at, (at += length)));
          return failure ? { '.tag': 'failure', failure } : { '.tag': 'success' };
        }),
      },
    };
  },
  'files/get_temporary_link'({ path }) {
    const file = this.files.get(path.toLowerCase());
    if (!file) return { error: { '.tag': 'path', path: NOT_FOUND } };
    const link = `/cd/0/get/${++this.made}/file`;
    this.links.set(link, path.toLowerCase());
    return { body: { metadata: this.meta(file), link: `https://uc123.dl.dropboxusercontent.com${link}` } };
  },
  'files/upload_session/finish_batch_v2'({ entries }) {
    if (entries.length > 1000) throw new Error('At most 1000 at once.');
    const lookup = (tag, more) => ({ '.tag': 'failure', failure: { '.tag': 'lookup_failed', lookup_failed: { '.tag': tag, ...more } } });
    return {
      body: {
        entries: entries.map(({ cursor, commit }) => {
          const session = this.sessions.get(cursor.session_id);
          if (!session) return lookup('not_found');
          if (!session.closed) return lookup('not_closed');
          if (session.size !== cursor.offset) return lookup('incorrect_offset', { correct_offset: session.size });
          const bytes = new Uint8Array(session.size);
          let at = 0;
          for (const piece of session.pieces) {
            bytes.set(piece, at);
            at += piece.length;
          }
          const file = this.write(commit.path, bytes, commit.mode, commit.strict_conflict);
          if (file.error) return { '.tag': 'failure', failure: { '.tag': 'path', path: file.error } };
          this.sessions.delete(cursor.session_id);
          return { '.tag': 'success', ...this.meta(file) };
        }),
      },
    };
  },
  'files/delete_v2'({ path }) {
    const error = this.delete(path);
    return error ? { error } : { body: { metadata: { '.tag': 'file', path_display: path } } };
  },
  'files/delete_batch'({ entries }) {
    if (entries.length > 1000) throw new Error('At most 1000 at once.');
    const answer = {
      '.tag': 'complete',
      entries: entries.map(({ path }) => {
        const busy = this.busyWith?.(path);
        const failure = busy ? { '.tag': 'too_many_write_operations' } : this.delete(path);
        return failure ? { '.tag': 'failure', failure } : { '.tag': 'success', metadata: { path_display: path } };
      }),
    };
    if (!this.polls) return { body: answer };
    const id = `job${++this.made}`;
    this.jobs.set(id, { polls: this.polls, answer });
    this.changing++; // the account takes no other change until the job is done
    return { body: { '.tag': 'async_job_id', async_job_id: id } };
  },
  'files/delete_batch/check'({ async_job_id: id }) {
    const job = this.jobs.get(id);
    if (--job.polls === 0) this.changing--;
    return { body: job.polls > 0 ? { '.tag': 'in_progress' } : job.answer };
  },
};

/** Adds bytes to an upload session, or says why not. */
StandInDropbox.prototype.append = function append(cursor, close, bytes) {
  const session = this.sessions.get(cursor.session_id);
  if (!session) return NOT_FOUND;
  if (session.closed) return { '.tag': 'closed' };
  if (session.size !== cursor.offset) return { '.tag': 'incorrect_offset', correct_offset: session.size };
  session.pieces.push(bytes);
  session.size += bytes.length;
  session.closed = close;
  return null;
};

/** One page of `entries`, with a cursor to the rest. */
StandInDropbox.prototype.pageOf = function pageOf(entries, size) {
  const cursor = `cursor${++this.made}`;
  this.jobs.set(cursor, { entries: entries.slice(size), size });
  return { body: { entries: entries.slice(0, size), cursor, has_more: entries.length > size } };
};

export { GB, MB };
