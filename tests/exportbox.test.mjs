// Exported passwords (exportbox.js): an .sbox of kind "passwords" holding the vault's items as a
// CSV. The vault that made it opens it without asking; anything else needs the master password it
// was exported with, which Encrypt & decrypt also takes to turn it back into the CSV.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../src/core/stream-core.js';
import '../src/core/zip-core.js';
import { EXPORT_KIND, openExport, readExport, sealExport } from '../src/core/exportbox.js';
import { createKeyring, unlockWithPassword, withNewPassword } from '../src/core/keyring.js';
import { boxAccess, openContent, readBox, unlockBox, writeBox } from '../src/core/localbox.js';
import { makeItem } from '../src/core/vault.js';

const vaultA = { kid: 'aaaaaaaaaaaaaaaa', key: crypto.getRandomValues(new Uint8Array(32)) };
const vaultB = { kid: 'bbbbbbbbbbbbbbbb', key: crypto.getRandomValues(new Uint8Array(32)) };
const PASSWORD = 'the master password of vault A';
const items = [
  makeItem({ type: 'login', title: 'Bank, main account', username: 'me@example.com', password: 'p@ss "quoted", with a comma', url: 'https://bank.example', notes: 'line one\nline two' }),
  makeItem({ type: 'note', title: 'Safe', notes: 'code 4711' }),
];
const fields = (list) => list.map(({ type, title, username, password, url, notes }) => ({ type, title, username, password, url, notes }));

async function textOf(blob, box, unlocked) {
  const parts = [];
  for await (const part of (await openContent(blob, box, unlocked)).stream()) parts.push(part);
  return new TextDecoder().decode(await new Blob(parts).arrayBuffer());
}

test('exported passwords: the vault that made them opens them without a password, and nothing in the file is readable', async () => {
  const blob = await sealExport({ items, master: vaultA, password: PASSWORD, name: 'secure-box-passwords-2026-12-05' });
  const box = await readExport(blob);
  assert.equal(box.header.kind, EXPORT_KIND);
  assert.deepEqual(boxAccess(box, vaultA), { mine: true, otherAccount: false, password: true });
  assert.deepEqual(fields(await openExport(blob, box, { master: vaultA })), fields(items));
  const raw = Buffer.from(await blob.arrayBuffer());
  for (const plain of ['Bank', 'me@example.com', 'quoted', 'secure-box-passwords', 'code 4711']) assert.ok(!raw.includes(plain), `“${plain}” isn’t in the file`);
});

test('another vault imports them with the master password they were exported with, and only that', async () => {
  const blob = await sealExport({ items, master: vaultA, password: PASSWORD, name: 'x' });
  const box = await readExport(blob);
  assert.deepEqual(boxAccess(box, vaultB), { mine: false, otherAccount: true, password: true });
  await assert.rejects(openExport(blob, box, { master: vaultB }), (e) => e.code === 'needs-password' && e.message === 'It opens with the master password it was exported with.');
  await assert.rejects(openExport(blob, box, { password: 'the master password of vault B' }), (e) => e.code === 'wrong-password' && e.message === 'That isn’t the master password it was exported with.');
  assert.deepEqual(fields(await openExport(blob, box, { master: vaultB, password: PASSWORD })), fields(items));
});

test('after a master password change, the vault still opens its export without asking; elsewhere it takes the old password', async () => {
  const { doc, master } = await createKeyring('the old master password');
  const blob = await sealExport({ items, master, password: 'the old master password', name: 'x' });
  const changed = await withNewPassword(doc, master, 'the new master password');
  const reopened = await unlockWithPassword(changed, 'the new master password'); // the same vault, another day
  const box = await readExport(blob);
  assert.equal((await openExport(blob, box, { master: reopened })).length, 2);
  await assert.rejects(openExport(blob, box, { password: 'the new master password' }), (e) => e.code === 'wrong-password');
  assert.equal((await openExport(blob, box, { password: 'the old master password' })).length, 2);
});

test('Encrypt & decrypt turns an export back into the CSV other password managers import', async () => {
  const blob = await sealExport({ items, master: vaultA, password: PASSWORD, name: 'secure-box-passwords-2026-12-05' });
  const box = await readBox(blob);
  const unlocked = await unlockBox(box, { password: PASSWORD });
  assert.deepEqual([unlocked.meta.kind, unlocked.meta.name, unlocked.meta.type], ['passwords', 'secure-box-passwords-2026-12-05.csv', 'text/csv']);
  const csv = await textOf(blob, box, unlocked);
  assert.match(csv, /^name,url,username,password,note\r\n/);
  assert.ok(csv.includes('"p@ss ""quoted"", with a comma"'));
  assert.ok(csv.includes('"line one\nline two"'));
});

test('other .sbox files aren’t taken for exported passwords, and an export can’t pass for another kind', async () => {
  const parts = [];
  await writeBox({ source: new Blob(['hello']), meta: { kind: 'file', name: 'hello.txt' }, master: vaultA, write: (bytes) => parts.push(bytes) });
  await assert.rejects(readExport(new Blob(parts)), (e) => e.code === 'not-export' && e.message === 'That .sbox file holds a file, not exported passwords. Open it in Encrypt & decrypt.');
  await assert.rejects(readExport(new Blob(['name,url,username,password,note\r\n'])), (e) => e.code === 'not-box');

  const blob = await sealExport({ items, master: vaultA, password: PASSWORD, name: 'x' });
  const box = await readBox(blob);
  await assert.rejects(unlockBox({ ...box, header: { ...box.header, kind: 'file' } }, { master: vaultA }), (e) => e.code === 'damaged', 'the kind is bound to the box');
  await assert.rejects(writeBox({ source: new Blob(['x']), meta: { kind: 'secrets', name: 'x' }, master: vaultA, write: () => {} }), (e) => e.code === 'bad-kind');
  await assert.rejects(sealExport({ items, master: vaultA, password: '', name: 'x' }), (e) => e.code === 'no-key', 'an export always has the password copy');
});
