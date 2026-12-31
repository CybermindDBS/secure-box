// A stand-in for Google Drive, kept in memory: it answers the requests Secure Box makes as Drive's
// API reference says, and as the real one was seen to. Above all: a folder goes to the bin, or comes
// out of it, at once, but what's in it follows only some seconds later (`lag`). Until then that's
// listed, and says itself, as it was before; a file put there, or taken out, by itself changes at once.
import { randomUUID } from 'node:crypto';

const JSON_TYPE = { 'Content-Type': 'application/json; charset=UTF-8' };
const say = (status, body, headers = {}) => ({ status, headers: { ...JSON_TYPE, ...headers }, body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) });
const no = (status, reason, message = reason) => say(status, { error: { code: status, message, errors: [{ reason }] } });
const FOLDER = 'application/vnd.google-apps.folder';
const MY_DRIVE = '0AMyDriveMyDrivePVA'; // where a file without another folder is; an app that sees only its own files is told there's none
/** Of `body`, only what `fields` names: 'nextPageToken,files(id,name)'. */
const only = (body, fields) =>
  Array.isArray(body)
    ? body.map((one) => only(one, fields))
    : Object.fromEntries([...fields.matchAll(/(\w+)(?:\(([^()]*)\))?/g)].filter(([, name]) => name in body).map(([, name, inner]) => [name, inner ? only(body[name], inner) : body[name]]));

export class StandInDrive {
  /** `limit`: the account's storage, `others`: what other things in it take, in bytes. `lag`: in ms, or lag(file). `clock()`: the time. */
  constructor({ limit = 15 * 1024 ** 3, others = 0, email = 'me@gmail.example.com', sub = 'g-1', lag = 0, clock = Date.now } = {}) {
    Object.assign(this, { limit, others, lag, clock });
    this.accounts = new Map([[sub, email]]);
    this.tokens = new Map([['gtoken', sub]]); // access token -> account
    this.files = new Map(); // id -> { id, name, mimeType, parents, appProperties, trashed (put in the bin by itself), bytes, … }
    this.sessions = new Map(); // resumable uploads
    this.calls = []; // every request: "GET /files"
    this.at = Date.now(); // the time files are made and saved at: each one a second later
  }

  /** The page a sign-in comes back to: with access, or with `error`. */
  authorize(url, { account = [...this.accounts.keys()][0], error = '' } = {}) {
    const asked = new URL(url).searchParams;
    const back = new URL(asked.get('redirect_uri'));
    if (error) return `${back.href}#${new URLSearchParams({ state: asked.get('state'), error })}`;
    const token = `gtoken${this.tokens.size + 1}`;
    this.tokens.set(token, account);
    const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const idToken = `${part({ alg: 'none' })}.${part({ iss: 'https://accounts.google.com', aud: asked.get('client_id'), nonce: asked.get('nonce'), sub: account, email: this.accounts.get(account) })}.x`;
    return `${back.href}#${new URLSearchParams({ state: asked.get('state'), access_token: token, id_token: idToken, token_type: 'Bearer', expires_in: '3600', scope: asked.get('scope') })}`;
  }

  /** Whether `f` is in the bin, as Drive says it now: its folder's part in that is known only `lag` later. */
  trashed(f, when = this.clock()) {
    if (!f) return false;
    const { at = -Infinity, before = false } = f.turned || {};
    if (when < at ? before : f.trashed) return true;
    const seen = Math.max(when - (typeof this.lag === 'function' ? this.lag(f) : this.lag), f.settled ?? -Infinity);
    return f.parents.some((p) => this.trashed(this.files.get(p), Math.min(seen, when)));
  }

  /** Whether `f` is in the bin, once Drive has caught up. */
  inBin(f) {
    return this.trashed(f, Infinity);
  }

  /** Puts a file or folder in the bin, or takes it out. */
  bin(f, trashed = true) {
    const now = this.clock();
    if (f.trashed !== trashed) f.turned = { at: now, before: f.trashed };
    f.trashed = trashed;
    f.settled = now; // asked about itself, Drive looks at its folder, too
  }

  used() {
    return this.others + [...this.files.values()].reduce((n, f) => n + (f.bytes?.length || 0), 0);
  }

  make({ id = randomUUID().replace(/-/g, ''), name, mimeType, parents = [], appProperties = {} }, bytes) {
    const f = { id, name, mimeType, parents: parents.length ? parents : [MY_DRIVE], appProperties, trashed: false, settled: this.clock(), bytes, createdTime: new Date((this.at += 1000)).toISOString(), revisions: [] };
    this.files.set(f.id, f);
    if (bytes) this.write(f, bytes);
    return f;
  }

  write(f, bytes) {
    f.bytes = bytes;
    f.headRevisionId = randomUUID();
    f.revisions.push({ id: f.headRevisionId, modifiedTime: new Date((this.at += 1000)).toISOString(), bytes });
    return f;
  }

  view(f) {
    return {
      id: f.id, name: f.name, mimeType: f.mimeType, parents: f.parents, appProperties: f.appProperties, headRevisionId: f.headRevisionId, size: String(f.bytes?.length || 0),
      createdTime: f.createdTime, modifiedTime: f.revisions.at(-1)?.modifiedTime || f.createdTime, trashed: this.trashed(f), explicitlyTrashed: f.trashed,
    };
  }

  /** What's there: its kind and name, live or in the bin. */
  list() {
    return [...this.files.values()].map((f) => `${this.inBin(f) ? 'bin: ' : ''}${f.appProperties.secureBox}: ${f.name}`).sort();
  }

  fetch = async (url, init = {}) => {
    const body = init.body == null ? null : typeof init.body === 'string' ? Buffer.from(init.body) : Buffer.from(await new Response(init.body).arrayBuffer());
    const { status, headers, body: out } = await this.handle({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body });
    return new Response([204, 308].includes(status) ? null : out, { status: status === 308 ? 299 : status, headers });
  };

  /** One request's answer: { status, headers, body }, with only the `fields` it asked for, as Drive does. */
  async handle(request) {
    const answer = await this.answer(request);
    const asked = new URL(request.url).searchParams;
    if (answer.status !== 200 || !/^\{/.test(answer.body) || asked.get('alt') === 'media') return answer;
    return { ...answer, body: JSON.stringify(only(JSON.parse(answer.body), asked.get('fields') || 'id,name,mimeType,files(id,name,mimeType)')) };
  }

  async answer({ url, method, headers, body }) {
    const u = new URL(url);
    const h = new Headers(headers);
    this.calls.push(`${method} ${u.pathname.replace(/\/(upload\/)?drive\/v3/, (m) => (m.includes('upload') ? 'up' : ''))}`);
    const q = u.searchParams;
    if (q.has('upload_id')) return this.piece(q.get('upload_id'), h, body);
    if (!this.tokens.has((h.get('Authorization') || '').replace('Bearer ', ''))) return no(401, 'authError', 'Invalid Credentials');
    const json = () => JSON.parse(Buffer.from(body).toString());
    const [kind, id, sub, rev] = u.pathname.replace(/^\/(upload\/)?drive\/v3\//, '').split('/').map(decodeURIComponent);
    if (kind === 'about') {
      const inBin = [...this.files.values()].filter((f) => this.trashed(f)).reduce((n, f) => n + (f.bytes?.length || 0), 0);
      return say(200, { storageQuota: { limit: String(this.limit), usage: String(this.used()), usageInDriveTrash: String(inBin) } });
    }
    if (!id) return method === 'GET' ? this.search(q) : this.create(u, h, body, json);
    if (id === 'generateIds') return say(200, { ids: Array.from({ length: Number(q.get('count')) }, () => randomUUID().replace(/-/g, '')) });
    const f = this.files.get(id);
    if (!f) return no(404, 'notFound', 'File not found.');
    if (sub === 'revisions') {
      if (!rev) return say(200, { revisions: f.revisions.map(({ id: r, modifiedTime }) => ({ id: r, modifiedTime })) });
      return this.bytes(f.revisions.find((r) => r.id === rev).bytes, h);
    }
    if (method === 'DELETE') return this.files.delete(id), say(204, '');
    if (method === 'PATCH') {
      if (u.pathname.startsWith('/upload/')) {
        if (this.used() - f.bytes.length + body.length > this.limit) return no(403, 'storageQuotaExceeded', 'The user has exceeded their Drive storage quota');
        this.write(f, Buffer.from(body));
      } else {
        const { appProperties = {}, trashed, ...rest } = json(); // (tags not named stay)
        Object.assign(f, rest, { appProperties: { ...f.appProperties, ...appProperties } });
        if (trashed !== undefined) this.bin(f, trashed);
      }
      return say(200, this.view(f));
    }
    if (q.get('alt') === 'media') return this.bytes(f.bytes, h);
    return say(200, this.view(f));
  }

  search(q) {
    const query = q.get('q') || '';
    const wants = [...query.matchAll(/key='([^']+)' and value='([^']+)'/g)].map((m) => [m[1], m[2]]);
    const folder = /'([^']+)' in parents/.exec(query)?.[1];
    const bin = /trashed = true/.test(query);
    const found = [...this.files.values()].filter((f) => this.trashed(f) === bin && (!folder || f.parents.includes(folder)) && (!wants.length || wants.some(([k, v]) => f.appProperties[k] === v)));
    found.sort((a, b) => a.createdTime.localeCompare(b.createdTime));
    if (/desc/.test(q.get('orderBy') || '')) found.reverse();
    const from = Number(q.get('pageToken')) || 0;
    const size = Math.min(Number(q.get('pageSize')) || 100, 1000);
    const more = found.length > from + size && /nextPageToken/.test(q.get('fields') || '');
    return say(200, { ...(more ? { nextPageToken: String(from + size) } : {}), files: found.slice(from, from + size).map((f) => this.view(f)) });
  }

  create(u, h, body, json) {
    const type = u.searchParams.get('uploadType');
    if (type === 'resumable') {
      const upload = randomUUID();
      this.sessions.set(upload, { meta: json(), size: Number(h.get('X-Upload-Content-Length')), got: [] });
      return say(200, '', { Location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${upload}` });
    }
    if (type !== 'multipart') return say(200, this.view(this.make({ mimeType: FOLDER, ...json() })));
    const mark = Buffer.from(`--${/boundary=(.+)$/.exec(h.get('Content-Type'))[1]}`);
    const all = Buffer.from(body);
    const parts = [];
    for (let from = all.indexOf(mark); parts.length < 2; ) {
      const to = all.indexOf(mark, from + mark.length);
      const part = all.subarray(from, to);
      parts.push(part.subarray(part.indexOf('\r\n\r\n') + 4, -2));
      from = to;
    }
    const meta = JSON.parse(parts[0].toString());
    if (meta.id && this.files.has(meta.id)) return no(409, 'fileIdInUse', 'A file already exists with the provided ID.');
    if (this.used() + parts[1].length > this.limit) return no(403, 'storageQuotaExceeded', 'The user has exceeded their Drive storage quota');
    return say(200, this.view(this.make(meta, Buffer.from(parts[1]))));
  }

  bytes(all, h) {
    const range = /bytes=(\d+)-(\d+)/.exec(h.get('Range') || '');
    if (!range) return say(200, all, { 'Content-Type': 'application/octet-stream' });
    if (Number(range[1]) >= all.length) return no(416, 'requestedRangeNotSatisfiable', 'Request range not satisfiable');
    const [from, to] = [Number(range[1]), Math.min(Number(range[2]), all.length - 1)];
    return say(206, all.subarray(from, to + 1), { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes ${from}-${to}/${all.length}` });
  }

  piece(id, h, body) {
    const s = this.sessions.get(id);
    if (!s) return no(404, 'notFound');
    const have = () => s.got.reduce((n, b) => n + b.length, 0);
    const range = /bytes (\d+)-(\d+)\/(\d+)/.exec(h.get('Content-Range') || '');
    if (range && Number(range[1]) === have()) s.got.push(Buffer.from(body));
    if (have() === s.size) return this.sessions.delete(id), say(200, { id: this.make(s.meta, Buffer.concat(s.got)).id });
    return say(308, '', have() ? { Range: `bytes=0-${have() - 1}` } : {});
  }
}
