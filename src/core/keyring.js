/**
 * The key ring protects an account's master key ("p1": 32 random bytes).
 *
 * p1 is stored (in each vault: Google Drive, OneDrive, Dropbox, this device) only in wrapped form, twice:
 *   password slot  AES-256-GCM key from the master password via PBKDF2-SHA-256 (600,000 rounds)
 *   recovery slot  AES-256-GCM key from the Emergency Kit's recovery key (256 random bits, HKDF)
 * Neither the master password nor the recovery key is ever stored anywhere.
 * Making a new Emergency Kit replaces the recovery slot, so an old kit stops working.
 *
 * All of a person's vaults share one master key, so each keeps a copy of the same key ring. Every
 * change (new password, new kit) bumps its revision, and the newest copy replaces older ones. The
 * revision is signed with the master key itself, so an old copy can't be passed off as newer.
 */
import { decryptAesGcm, deriveAesKey, encryptAesGcm, fromBase64, hmacSha256, importHkdfKey, importPasswordKey, randomBytes, toBase64, toBase64Url, toHex, utf8, wipe } from './crypto.js';

export const KEYRING_FILE_NAME = 'Secure Box Key Ring.json';
export const PBKDF2_ITERATIONS = 600_000;
export const MIN_PASSWORD_LENGTH = 12;
const FORMAT = 'secure-box-keyring';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export class KeyringError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'KeyringError';
    this.code = code;
  }
}

const aad = (kid, slot, extra = '') => utf8(`${FORMAT}:1:${kid}:${slot}${extra ? `:${extra}` : ''}`);

async function passwordKey(password, salt, iterations) {
  const base = await importPasswordKey(password);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** The key a recovery key's bytes make; the bytes are wiped once imported. */
async function recoveryKey(bytes, salt) {
  try {
    return deriveAesKey(await importHkdfKey(bytes), salt, 'secure-box/recovery-key/v1');
  } finally {
    wipe(bytes);
  }
}

async function seal(key, p1, additionalData) {
  const { iv, ciphertext } = await encryptAesGcm(key, p1, additionalData);
  return { iv: toBase64(iv), wrapped: toBase64(ciphertext) };
}

async function open(key, slot, additionalData) {
  try {
    const p1 = await decryptAesGcm(key, fromBase64(slot.iv), fromBase64(slot.wrapped), additionalData);
    if (p1.length === 32) return p1;
    wipe(p1);
    return null;
  } catch {
    return null;
  }
}

async function passwordSlot(master, password) {
  const salt = randomBytes(16);
  const key = await passwordKey(password, salt, PBKDF2_ITERATIONS);
  return { kdf: 'PBKDF2-SHA-256', iterations: PBKDF2_ITERATIONS, salt: toBase64(salt), ...(await seal(key, master.key, aad(master.kid, 'password'))) };
}

async function recoverySlot(master, recovery) {
  const salt = randomBytes(16);
  const key = await recoveryKey(recovery.bytes, salt);
  return { id: recovery.id, created: new Date().toISOString(), salt: toBase64(salt), ...(await seal(key, master.key, aad(master.kid, 'recovery', recovery.id))) };
}

// ---------------------------------------------------------------------------
// Recovery keys: 256 random bits written as 13 groups of 4 Crockford base-32 characters
// ---------------------------------------------------------------------------
export function encodeRecoveryKey(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out.match(/.{1,4}/g).join('-');
}

export function decodeRecoveryKey(text) {
  const clean = String(text).toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (clean.length !== 52 || /[^0-9A-HJKMNP-TV-Z]/.test(clean)) {
    throw new KeyringError('bad-recovery', 'That doesn’t look like a recovery key — check it against your Emergency Kit.');
  }
  const bytes = new Uint8Array(32);
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of clean) {
    value = (value << 5) | CROCKFORD.indexOf(char);
    bits += 5;
    if (bits >= 8 && index < 32) {
      bytes[index++] = (value >>> (bits - 8)) & 255;
      bits -= 8;
    }
  }
  return bytes;
}

export function newRecoveryKey() {
  const bytes = randomBytes(32);
  return { id: toHex(randomBytes(4)), bytes, text: encodeRecoveryKey(bytes) };
}

// ---------------------------------------------------------------------------
// Key ring lifecycle
// ---------------------------------------------------------------------------
/** `master` is only ever passed by the demo, which uses a fixed key so its windows can share it. */
export async function createKeyring(password, master = { kid: toHex(randomBytes(8)), key: randomBytes(32) }) {
  const recovery = newRecoveryKey();
  const doc = {
    format: FORMAT,
    version: 1,
    kid: master.kid,
    created: new Date().toISOString(),
    note: 'Secure Box key ring. Your master key is stored here only in encrypted form: it needs your master password or Emergency Kit. Do not edit or delete this file.',
    password: await passwordSlot(master, password),
    recovery: await recoverySlot(master, recovery),
  };
  return { doc: await signRevision(doc, master, 1), master, recovery };
}

export function parseKeyring(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new KeyringError('bad-keyring', 'The key ring file is damaged.');
  }
  const slotOk = (s) => s && typeof s.salt === 'string' && typeof s.iv === 'string' && typeof s.wrapped === 'string';
  if (typeof doc?.format === 'string' && doc.format !== FORMAT && doc.format.endsWith('-keyring')) {
    // Intact, but in a format this version doesn't read (Secure Box is still changing its formats).
    throw new KeyringError('other-version', `This key ring was made by another version of Secure Box (“${doc.format}”), so this one can’t open it.`);
  }
  // Intact, not damaged: asked before anything else, as a newer one may look different inside.
  if (doc?.format === FORMAT && doc.version > 1) throw new KeyringError('newer-version', 'This key ring was written by a newer version of Secure Box.');
  if (!doc || doc.format !== FORMAT || doc.version !== 1 || typeof doc.kid !== 'string' || !slotOk(doc.password) || !slotOk(doc.recovery)) {
    throw new KeyringError('bad-keyring', 'The key ring file is damaged.');
  }
  return doc;
}

export const serializeKeyring = (doc) => `${JSON.stringify(doc, null, 2)}\n`;

export async function unlockWithPassword(doc, password) {
  const iterations = Math.max(100_000, Number(doc.password.iterations) || PBKDF2_ITERATIONS);
  const key = await passwordKey(password, fromBase64(doc.password.salt), iterations);
  const p1 = await open(key, doc.password, aad(doc.kid, 'password'));
  if (!p1) throw new KeyringError('wrong-password', 'That master password is not correct.');
  return { kid: doc.kid, key: p1 };
}

export async function unlockWithRecovery(doc, recoveryText) {
  const key = await recoveryKey(decodeRecoveryKey(recoveryText), fromBase64(doc.recovery.salt));
  const p1 = await open(key, doc.recovery, aad(doc.kid, 'recovery', doc.recovery.id));
  if (!p1) {
    throw new KeyringError('wrong-recovery', 'This recovery key doesn’t open your vault. A newer Emergency Kit may have replaced it.');
  }
  return { kid: doc.kid, key: p1 };
}

/**
 * A change made on top of `doc`. Its revision goes past `doc`'s and past `after` (the newest this
 * browser has seen anywhere), so it never ties with a change it doesn't include.
 */
export async function withNewPassword(doc, master, password, { after = 0 } = {}) {
  return signRevision({ ...doc, password: await passwordSlot(master, password) }, master, Math.max(trustedRevision(doc), after) + 1);
}

export async function withNewRecovery(doc, master, { after = 0 } = {}) {
  const recovery = newRecoveryKey();
  return { doc: await signRevision({ ...doc, recovery: await recoverySlot(master, recovery) }, master, Math.max(trustedRevision(doc), after) + 1), recovery };
}

// ---------------------------------------------------------------------------
// Revisions: which copy of a key ring is the newest
// ---------------------------------------------------------------------------
async function revisionKey(master) {
  const base = await crypto.subtle.importKey('raw', master.key, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8('secure-box/keyring-revision/v1') }, base, 256));
}
// The time of the change is signed too: two copies changed apart can reach the same revision, and
// then the later change wins (isNewer).
const revisionData = (doc, revision, updated) => utf8(JSON.stringify([FORMAT, doc.kid, revision, updated, doc.password, doc.recovery]));

/** The HMAC of a revision; the signing key's bytes are wiped as soon as it's made. */
async function revisionMac(master, data) {
  const key = await revisionKey(master);
  try {
    return toBase64Url(await hmacSha256(key, data));
  } finally {
    wipe(key);
  }
}

/** Stamps `doc` with `revision` and the time, signed with the master key (HMAC over the key slots). */
export async function signRevision(doc, master, revision) {
  const updated = new Date().toISOString();
  const mac = await revisionMac(master, revisionData(doc, revision, updated));
  const signed = { ...doc, revision, updated, revisionMac: mac };
  checked.set(signed, revision);
  return signed;
}

const checked = new WeakMap(); // doc -> revision, once verified with the master key

/** Verifies a copy's revision with the master key; an unsigned or altered one counts as 0. */
export async function verifyRevision(doc, master) {
  let revision = 0;
  if (Number.isSafeInteger(doc.revision) && doc.revision > 0 && typeof doc.revisionMac === 'string' && typeof doc.updated === 'string' && doc.kid === master.kid) {
    const expected = await revisionMac(master, revisionData(doc, doc.revision, doc.updated));
    if (expected === doc.revisionMac) revision = doc.revision;
  }
  checked.set(doc, revision);
  return revision;
}

/** A copy's revision after verifyRevision() (0 before, or when it didn't check out). */
export const trustedRevision = (doc) => checked.get(doc) ?? 0;

/**
 * Whether verified copy `a` is newer than `b`: a higher revision, or the same revision reached
 * apart (changed in two places while out of touch) with the later change. Another vault's key ring
 * never is: put in the place of a vault's own, it would lock that vault for good.
 */
export function isNewer(a, b) {
  if (b && a.kid !== b.kid) return false;
  const ra = trustedRevision(a);
  const rb = b ? trustedRevision(b) : 0;
  if (ra !== rb) return ra > rb;
  return ra > 0 && a.revisionMac !== b.revisionMac && String(a.updated) > String(b.updated);
}

// ---------------------------------------------------------------------------
// Emergency Kit file and password strength
// ---------------------------------------------------------------------------
export function emergencyKitText({ email, recovery }) {
  const date = new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  return [
    'SECURE BOX EMERGENCY KIT',
    '========================',
    '',
    `Vault:            ${email || 'This device'}`,
    `Created:          ${date}`,
    `Recovery key ID:  ${recovery.id}`,
    '',
    'RECOVERY KEY',
    '',
    `    ${recovery.text}`,
    '',
    'What it is for',
    '  If you forget your Secure Box master password, this key lets you set a new one:',
    '  open Secure Box and your vault, choose "Forgot master password?" and load this file.',
    '',
    'Keep it safe',
    '  * Print it, or keep it on a USB stick, somewhere only you can reach.',
    '  * Never store it in your cloud drive (Google Drive, OneDrive, Dropbox) or send it by email:',
    '    together with access to your vaults it unlocks everything in them.',
    '  * It also works for the vaults you set up from this one. A vault that gave you an Emergency Kit',
    '    of its own needs that one, even if its master password is the same.',
    '  * Making a new Emergency Kit (Secure Box menu) cancels this one.',
    '',
  ].join('\r\n');
}

/** What a file the person picked is: 'kit' (an Emergency Kit), 'keyring' (a key ring backup) or 'other'. */
export function keyFileKind(text) {
  const value = String(text || '');
  try {
    const doc = JSON.parse(value);
    if (typeof doc?.format === 'string' && doc.format.endsWith('-keyring')) return 'keyring';
  } catch {
    if (/"format"\s*:\s*"[\w-]+-keyring"/.test(value)) return 'keyring'; // cut off, but plainly one
  }
  if (/SECURE BOX EMERGENCY KIT/.test(value) || /[0-9A-Z]{4}(?:-[0-9A-Z]{4}){12}/i.test(value)) return 'kit';
  return 'other';
}

/** Why the file `name`, chosen as a key ring backup, can't be used: parseKeyring refused its `text` with `err`. */
export function whyNotBackup(name, text, err) {
  if (err?.code === 'newer-version') return `“${name}” was saved by a newer version of Secure Box. Reload this page to get the newest Secure Box, then try again.`;
  if (err?.code === 'other-version') return err.message;
  const kind = keyFileKind(text);
  if (kind === 'keyring') return `“${name}” is a key ring backup, but it’s damaged, so it can’t be read. Choose another copy of it, if you have one.`;
  return `“${name}” ${kind === 'kit' ? 'is an Emergency Kit, not a key ring backup. A key ring backup is' : 'isn’t a Secure Box key ring backup. It’s'} the .json file saved with ⋯ → Key ring backup.`;
}

export function recoveryKeyFromKit(text) {
  const match = String(text).match(/[0-9A-Z]{4}(?:-[0-9A-Z]{4}){12}/i);
  if (!match) throw new KeyringError('bad-recovery', 'No recovery key found in that file. Choose your Secure Box Emergency Kit.');
  return match[0];
}

// What a guesser tries first: the words most used in passwords, and walks along the keys. However
// long, each is worth only a few characters, also with look-alikes in it ("p4ssw0rd").
const USUAL =
  /1q2w3e4r5t6y7u8i|1q2w3e4r5t6y|1qaz2wsx3edc4rfv|1qaz2wsx3edc|administrator|1q2w3e4r5t|qwertyuiop|asdfghjkl|1q2w3e4r|1qaz2wsx|qazwsxedc|microsoft|securebox|password|passwort|iloveyou|sunshine|princess|football|baseball|superman|starwars|whatever|computer|changeme|zxcvbnm|letmein|welcome|dropbox|asdfgh|qwertz|qwerty|azerty|qazwsx|zxcvbn|dragon|monkey|master|shadow|secret|summer|winter|spring|autumn|soccer|batman|google|hello|admin|login|vault/g;
const LOOK_ALIKE = { 0: 'o', 1: 'l', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' };
const YEAR = /(?:19|20)\d\d/g;
const FEW_BITS = 9;

/**
 * What's left of `password` without such words, years, and runs ("123", "dcba", "aaa"), and how
 * many of those there were.
 */
function beyondTheUsual(password) {
  const lower = password.toLowerCase();
  const chars = [...lower].length === lower.length ? [...lower] : null;
  if (!chars) return { rest: [...password], usual: 0 }; // emoji and the like: none of this in it
  const used = new Array(chars.length).fill(false);
  let usual = 0;
  const take = (from, to) => {
    if (used.slice(from, to).some(Boolean)) return;
    used.fill(true, from, to);
    usual++;
  };
  for (const text of [lower, chars.map((c) => LOOK_ALIKE[c] || c).join('')]) for (const found of text.matchAll(USUAL)) take(found.index, found.index + found[0].length);
  for (const found of lower.matchAll(YEAR)) take(found.index, found.index + 4);
  // Runs: the same step (up, down or none) from each character to the next. Three letters in
  // order are nothing unusual, though ("first", "hijack").
  for (let from = 0; from < chars.length - 2; ) {
    const step = lower.charCodeAt(from + 1) - lower.charCodeAt(from);
    let to = from + 1;
    while (to + 1 < chars.length && lower.charCodeAt(to + 1) - lower.charCodeAt(to) === step) to++;
    if (Math.abs(step) <= 1 && to - from + 1 >= (step && !/\d/.test(chars[from]) ? 4 : 3)) take(from, to + 1);
    from = to;
  }
  return { rest: [...password].filter((_, i) => !used[i]), usual };
}

/** Rough strength estimate: character pool × length, discounted for repetition and for what's guessed first. */
export function passwordStrength(password) {
  const pw = String(password || '');
  if (!pw) return { score: 0, label: '', bits: 0 };
  let pool = 0;
  if (/[a-z]/.test(pw)) pool += 26;
  if (/[A-Z]/.test(pw)) pool += 26;
  if (/[0-9]/.test(pw)) pool += 10;
  if (/[^A-Za-z0-9]/.test(pw)) pool += 33;
  const { rest, usual } = beyondTheUsual(pw);
  const variety = rest.length ? new Set(rest).size / rest.length : 0;
  const bits = Math.round(rest.length * Math.log2(Math.max(pool, 2)) * Math.min(1, 0.35 + variety)) + usual * FEW_BITS;
  const score = bits < 45 ? 1 : bits < 65 ? 2 : bits < 85 ? 3 : 4;
  return { score, bits, label: ['', 'Weak', 'Fair', 'Good', 'Strong'][score] };
}

export function passwordProblem(password, confirm) {
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters — a short sentence works well.`;
  if (passwordStrength(password).score < 2) return 'That password is too easy to guess. Add more words or characters.';
  if (confirm !== undefined && password !== confirm) return 'The two passwords don’t match.';
  return '';
}
