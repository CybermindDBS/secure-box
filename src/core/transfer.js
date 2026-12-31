/**
 * Moving or copying a vault from one place to another: Google Drive, OneDrive, Dropbox, or this device.
 * A vault is the same in every place (vault.js): its key ring, its vault, and one encrypted copy
 * per file, named in the vault. So a transfer copies the encrypted copies exactly as they are, by
 * name (nothing is decrypted or encrypted again), then writes the vault and key ring, then reads
 * back what's there. The session (migrate.js) decides what's written, and changes nothing at the
 * old place until the vault is open from the new one.
 */
import { createPieceWriter, layout } from './fileformat.js';
import { parseKeyring } from './keyring.js';
import { MAX_PIECE_ATTEMPTS, transient, waitForConnection } from './retry.js';
import { movedNote, parseEnvelope } from './vault.js';
import './zip-core.js';

const { fetchAhead } = globalThis.UniboxZip;
// Small copies are read ahead of their turn, as a ZIP's are: a cloud takes up to a second to begin
// with each, however small. Those read and not yet sent hold at most `budget` bytes in memory.
const READ_AHEAD = { count: 12, budget: 32 * 1024 * 1024, small: 4 * 1024 * 1024 };

/** How big a file's encrypted copy is. */
export const encryptedSize = (file) => layout({ size: file.size, thumbBytes: file.thumbBytes, chunk: file.chunk }).total;

/** A vault that can't be opened. `reason` goes on a sentence: "… that Secure Box can’t open: its vault file is damaged". */
export const unreadable = (reason, code = '') => ({ kind: 'unreadable', code, reason });
const whyNot = ({ code }, file) =>
  code === 'newer-version' ? 'a newer version of Secure Box wrote it' : code === 'other-version' ? 'another version of Secure Box wrote it' : `its ${file} is damaged`;

/**
 * What's at a place (its backend's load()), for a vault arriving with master key id `kid`:
 *   empty       no vault: nothing at all, a note that a vault moved away (`note`), or encrypted
 *               copies left by a transfer that stopped (picked up again). `inBin`: Google Drive
 *               has one in its bin, which stays there.
 *   same        a vault with this master key (`doc`, `env`, `rev`): a copy of this one from before,
 *               or one set up with the same master password. Either can be missing its key ring
 *               or its vault file.
 *   other       a vault with a master key of its own (`doc`, `env`, `rev`)
 *   unreadable  something that can't be read (`reason`): another version, damaged, half there
 */
export function lookAt(loaded, kid) {
  if (loaded.vault && movedNote(loaded.vault.text)) return { kind: 'empty', note: movedNote(loaded.vault.text) };
  let doc = null;
  let env = null;
  try {
    doc = loaded.keyring ? parseKeyring(loaded.keyring) : null;
  } catch (err) {
    return unreadable(whyNot(err, 'key ring file'), err.code);
  }
  try {
    env = loaded.vault ? parseEnvelope(loaded.vault.text) : null;
  } catch (err) {
    return unreadable(whyNot(err, 'vault file'), err.code);
  }
  if (!doc && !env) return { kind: 'empty', inBin: Boolean(loaded.inBin) };
  if (doc && env && doc.kid !== env.kid) return unreadable('the key ring beside it is another vault’s');
  const rev = loaded.vault?.rev ?? null;
  if ((doc || env).kid === kid) return { kind: 'same', doc, env, rev };
  // A vault of another master key, without its key ring: nothing can open it.
  if (!doc) return unreadable('its key ring is missing, and it was made with another master key');
  return { kind: 'other', doc, env, rev };
}

const isMissing = (err) => err?.code === 'not-found' || err?.status === 404;

/** A small copy, read whole ahead of its turn: a stream of what was read, ending where it ended. */
async function readWhole(from, { file, size }, signal) {
  const reader = (await from.readRange(file.blob, 0, size - 1)).getReader();
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  const pieces = [];
  let read = 0;
  try {
    for (let next = await reader.read(); !next.done && read <= size; next = await reader.read()) {
      read += next.value.length;
      pieces.push(next.value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
  signal.throwIfAborted();
  return new ReadableStream({
    pull(controller) {
      if (pieces.length) controller.enqueue(pieces.shift());
      else controller.close();
    },
  });
}

/**
 * Reads the copy `name` at `from`, and reads on from where it was when the connection breaks off
 * (offline, it waits for it: `onWait`, as an upload does). `next()`: its next piece, or null at its
 * end. `ahead`: a promise of its stream, when it was read ahead of its turn.
 */
function readerOf(from, name, size, { signal, onWait, ahead }) {
  let reader = null;
  let read = 0;
  let broke = 0; // times in a row it broke off with nothing new
  const cancel = () => {
    reader?.cancel().catch(() => {});
    reader = null;
  };
  signal.addEventListener('abort', cancel);
  const next = async () => {
    for (;;) {
      signal.throwIfAborted();
      if (!reader && read >= size) return null; // it broke off after its last byte
      const again = Boolean(reader || ahead); // (opening it is tried for a while there: readRange)
      try {
        reader ||= (await (ahead || from.readRange(name, read, size - 1))).getReader();
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) return null;
        read += value.length;
        broke = 0;
        return value;
      } catch (err) {
        cancel();
        if (signal.aborted) throw err;
        if (await waitForConnection(err, signal, onWait)) broke = 0;
        else if (!again || !transient(err) || ++broke >= MAX_PIECE_ATTEMPTS) throw err;
      } finally {
        ahead = null;
      }
    }
  };
  const close = () => {
    signal.removeEventListener('abort', cancel);
    cancel();
  };
  return { next, close };
}

/**
 * Copies one encrypted copy from `from` to `to`, by name. Resolves true once it's there whole,
 * false if it isn't at `from` (or isn't whole there). `ahead`: a promise of its stream, when it was
 * read ahead of its turn. `onBegin()`: it's about to be sent, so it may be there from now on, though
 * nothing says so (`keep`: stopped on its way, it stays if it arrives, for the next try).
 * `onWait(waits)`: it waits for the connection, or goes on. `onBytes(n)`: bytes of it sent so far.
 * `onSent()`: all of it was sent, and the next one can go; `coming()`: whether others are about to
 * be sent (backend.js, openUpload for Dropbox).
 */
async function copyOne({ from, to }, file, size, signal, { ahead, broken, onBegin, onWait, onBytes, onSent, coming }) {
  const source = readerOf(from, file.blob, size, { signal, onWait, ahead });
  let send;
  let read = 0;
  try {
    let piece;
    try {
      piece = await source.next();
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
    if (broken) await to.trash(file.blob);
    onBegin?.();
    send = await to.openUpload({ name: file.blob, size, signal, onWait, onSent, coming, keep: true });
    const writer = createPieceWriter({ total: size, send, onProgress: (p) => onBytes(p * size) });
    while (piece) {
      read += piece.length;
      if (read > size) break;
      await writer.write(piece);
      if (writer.result) return true; // it's there, whole (stopped at that very moment too)
      piece = await source.next();
    }
  } catch (err) {
    await send?.abort?.();
    throw err;
  } finally {
    source.close();
  }
  // The copy there isn't whole (cut short, or longer than its record says): left out.
  await send.abort?.();
  return false;
}

/**
 * Copies the encrypted copies of `files` (vault file entries) from `from` to `to`, by name. One
 * already there with the right size is kept, so a transfer that stopped picks up where it was.
 * An item can give its copy's size as `bytes` instead ({ blob, name, bytes }: copies listed where
 * they are, when the vault isn't open to say what's in them).
 * `parallel` copies go at once: with many small files a copy is mostly waiting on the network,
 * so waits that overlap finish sooner (uploads do the same), and a cloud's small ones are read a
 * few ahead of their turn. `onProgress({ done, total, name, waiting })` counts bytes, and says while it
 * waits for the connection (then it goes on by itself). `onBegin(name)` hears of
 * each copy about to be sent, and `onCopied(name)` once it's there. Resolves with { copied, kept, missing }:
 * `missing` lists the files whose copy isn't at `from` (or isn't whole there): nothing can bring
 * those back, so they're left out rather than stopping everything. One copy failing stops the
 * others; this resolves or throws only once none is still going.
 */
export async function copyFiles({ from, to, files, signal, onProgress, onBegin, onCopied, parallel = 3 }) {
  const there = await to.listBlobs();
  const todo = [];
  let kept = 0;
  for (const file of files) {
    const size = file.bytes ?? encryptedSize(file);
    if (there.get(file.blob)?.size === size) kept++;
    else todo.push({ file, size, broken: there.has(file.blob) }); // (one there that isn't whole goes first)
  }
  let total = todo.reduce((sum, t) => sum + t.size, 0);
  const missing = [];
  const going = new Map(); // file -> bytes of it sent so far, while it's being copied
  let done = 0;
  let copied = 0;
  let waiting = 0; // copies waiting for the connection
  const report = () => {
    let sent = done;
    for (const n of going.values()) sent += n;
    const name = [...going.keys()].at(-1)?.name || '';
    onProgress?.({ done: sent, total, name, files: todo.length, copied, waiting: waiting > 0 });
  };
  report();
  signal?.throwIfAborted();
  // Stops every copy under way: when you stop, or when one of them fails.
  const stop = new AbortController();
  const stopped = stop.signal;
  const forward = () => stop.abort(signal.reason);
  signal?.addEventListener('abort', forward, { once: true });
  let failure = null;
  let next = 0;
  let sending = 0; // copies that aren't sent in full yet
  const coming = () => sending > 0 || next < todo.length;
  const sizes = from.kind === 'local' ? [] : todo.map((t) => t.size); // a folder's are read at once
  const reads = fetchAhead(sizes, (i) => readWhole(from, todo[i], stopped), READ_AHEAD);
  const copy = async ({ file, size, broken }, ahead, onSent) => {
    let sent = size;
    going.set(file, 0);
    report();
    try {
      const onBytes = (n) => {
        going.set(file, n);
        report();
      };
      const onWait = (waits) => {
        waiting += waits ? 1 : -1;
        report();
      };
      if (await copyOne({ from, to }, file, size, stopped, { ahead, broken, onBegin: () => onBegin?.(file.blob), onWait, onBytes, onSent, coming })) {
        copied++;
        onCopied?.(file.blob);
      } else {
        missing.push(file);
        total -= size; // it has nothing to copy
        sent = 0;
      }
    } catch (err) {
      failure ||= err;
      stop.abort(err);
      return;
    } finally {
      going.delete(file);
      done += sent;
    }
    report();
  };
  // Sends one after another. One that's sent may still have to be put in its place there.
  const copier = async () => {
    const underWay = new Set();
    while (next < todo.length && !stopped.aborted) {
      const ahead = reads.take(next);
      const item = todo[next++];
      sending++;
      await new Promise((resolve) => {
        let over = false;
        const sent = () => {
          if (!over) sending--;
          over = true;
          resolve();
        };
        const one = copy(item, ahead, sent)
          .then(() => underWay.delete(one))
          .finally(sent);
        underWay.add(one);
      });
    }
    await Promise.all(underWay);
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, todo.length)) }, copier));
  } finally {
    signal?.removeEventListener('abort', forward);
  }
  if (failure) throw failure;
  signal?.throwIfAborted();
  report();
  return { copied, kept, missing };
}

/**
 * Reads back what a transfer wrote to `backend`: the key ring of master key `kid`, a vault that
 * `cipher` opens, and every encrypted copy `files` need, whole (except `skip`, the ids of files
 * whose copy was missing anyway). Resolves with { doc, vault, rev }; throws what isn't right.
 */
export async function checkPlace({ backend, cipher, kid, files, skip = new Set() }) {
  const loaded = await backend.load();
  const doc = loaded.keyring ? parseKeyring(loaded.keyring) : null;
  if (!doc || doc.kid !== kid) throw new Error('The key ring there isn’t the one just written.');
  if (!loaded.vault) throw new Error('The vault there wasn’t written.');
  const vault = await cipher.open(parseEnvelope(loaded.vault.text));
  const ids = new Set(vault.files.map((f) => f.id));
  const blobs = await backend.listBlobs();
  for (const file of files) {
    if (skip.has(file.id)) continue;
    if (!ids.has(file.id)) throw new Error(`“${file.name}” is missing from the vault there.`);
    if (blobs.get(file.blob)?.size !== encryptedSize(file)) throw new Error(`“${file.name}” didn’t copy completely.`);
  }
  return { doc, vault, rev: loaded.vault.rev };
}
