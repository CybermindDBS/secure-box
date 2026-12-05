/**
 * Exported passwords, protected (Passwords ⋯ → Export passwords…): every item as a CSV (vault.js
 * itemsToCsv, the format other password managers import too) inside an .sbox file (localbox.js)
 * of kind "passwords", with two locked copies of its key:
 *   account    the vault's master key: the vault that made it opens it without asking, even
 *              after its master password changes
 *   password   the master password typed for the export (PBKDF2-SHA-256, 600,000 rounds, as in
 *              the key ring): another vault opens it with that, and so does Encrypt & decrypt,
 *              which turns it back into the CSV
 */
import { fromUtf8, utf8, wipe } from './crypto.js';
import { BoxError, openContent, readBox, unlockBox, writeBox } from './localbox.js';
import { itemsFromCsv, itemsToCsv } from './vault.js';

export const EXPORT_KIND = 'passwords';
const CSV_TYPE = 'text/csv';
/** Far more than any vault's passwords and notes: a bigger file isn't a CSV of them. */
export const MAX_CSV_BYTES = 64 * 1024 * 1024;

/** `items` as an export: a Blob to save as `name`.sbox, holding `name`.csv. */
export async function sealExport({ items, master, password, name }) {
  if (!master || !password) throw new BoxError('no-key', 'An export needs the vault’s key and its master password.');
  const csv = utf8(itemsToCsv(items));
  const parts = [];
  try {
    const meta = { kind: EXPORT_KIND, name: `${name}.csv`, type: CSV_TYPE };
    await writeBox({ source: new Blob([csv], { type: CSV_TYPE }), meta, master, password, write: (bytes) => parts.push(bytes) });
  } finally {
    wipe(csv);
  }
  return new Blob(parts, { type: 'application/octet-stream' });
}

/** Reads an export's header (nothing secret needed). Throws unless `blob` holds exported passwords. */
export async function readExport(blob) {
  const box = await readBox(blob);
  if (box.header.kind !== EXPORT_KIND) {
    throw new BoxError('not-export', `That .sbox file holds ${box.header.kind === 'folder' ? 'a folder' : 'a file'}, not exported passwords. Open it in Encrypt & decrypt.`);
  }
  return box;
}

/**
 * The items in an export. `master` is the key of the vault that made it, `password` the master
 * password it was exported with: either opens it. The CSV's bytes are wiped once read.
 */
export async function openExport(blob, box, { master = null, password = '' } = {}) {
  const unlocked = await unlockBox(box, { master, password });
  let csv = null;
  try {
    if (unlocked.meta.size > MAX_CSV_BYTES) throw new BoxError('too-big', 'That .sbox file is too big to hold exported passwords.');
    const content = await openContent(blob, box, unlocked);
    wipe(unlocked.fileKey); // imported by openContent: the bytes aren't needed again
    csv = new Uint8Array(content.size);
    let at = 0;
    for await (const part of content.stream()) {
      csv.set(part, at);
      at += part.length;
      wipe(part);
    }
    return itemsFromCsv(fromUtf8(csv));
  } finally {
    wipe(unlocked.fileKey, csv);
  }
}
