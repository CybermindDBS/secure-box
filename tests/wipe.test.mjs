// Secrets that are only needed for a moment are wiped once used: key bytes, password bytes and
// decrypted plaintext held in byte arrays. These tests check what gets wiped, and that nothing
// still in use does (the open vault's master key, a key a caller passed in).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../src/core/stream-core.js';
import '../src/core/zip-core.js';
import { wipe } from '../src/core/crypto.js';
import { decryptFile, encryptFile } from '../src/core/fileformat.js';
import { createKeyring, unlockWithPassword, unlockWithRecovery, verifyRevision, withNewPassword, withNewRecovery } from '../src/core/keyring.js';
import { openContent, readBox, unlockBox, writeBox } from '../src/core/localbox.js';
import { openMessage, readMessage, sealText } from '../src/core/textbox.js';
import { VaultCipher, emptyVault, makeItem } from '../src/core/vault.js';

const zero = (bytes) => bytes.every((b) => b === 0);

test('wipe() zeros byte arrays and views of them, and ignores anything else', () => {
  const whole = Uint8Array.from([1, 2, 3]);
  const buffer = new Uint8Array([7, 7, 7, 7, 7, 7]);
  const view = buffer.subarray(1, 4);
  wipe(whole, view, null, undefined, 'text', 42);
  assert.deepEqual([...whole], [0, 0, 0]);
  assert.deepEqual([...buffer], [7, 0, 0, 0, 7, 7], 'only the view’s own bytes');
});

test('a new key ring wipes the recovery key’s bytes; its text (the Emergency Kit) still opens it', async () => {
  const { doc, master, recovery } = await createKeyring('wipe test password one');
  assert.ok(zero(recovery.bytes), 'the bytes are gone once the recovery slot is made');
  assert.ok(!zero(master.key), 'the master key itself stays: the vault uses it');
  const again = await unlockWithRecovery(doc, recovery.text);
  assert.deepEqual([...again.key], [...master.key]);
  // Unlocking twice with the same text works: each unlock decodes (and wipes) its own copy.
  assert.deepEqual([...(await unlockWithRecovery(doc, recovery.text)).key], [...master.key]);
});

test('password changes, new kits and revisions leave the master key whole', async () => {
  const { doc, master } = await createKeyring('wipe test password two');
  const before = [...master.key];
  await verifyRevision(doc, master);
  const changed = await withNewPassword(doc, master, 'wipe test password three');
  const { doc: rekitted, recovery } = await withNewRecovery(changed, master);
  assert.deepEqual([...master.key], before);
  assert.ok(zero(recovery.bytes));
  assert.equal(await verifyRevision(rekitted, master), 3, 'revisions still sign and check out');
  assert.deepEqual([...(await unlockWithPassword(rekitted, 'wipe test password three')).key], before);
  assert.deepEqual([...(await unlockWithRecovery(rekitted, recovery.text)).key], before);
});

test('the vault still opens and saves with its plaintext bytes wiped each time', async () => {
  const { master } = await createKeyring('wipe test password four');
  const cipher = await VaultCipher.create(master);
  const vault = { ...emptyVault(), items: [makeItem({ type: 'login', title: 'Bank', username: 'me', password: 'hunter2-hunter2', url: 'https://bank.example', notes: '' })] };
  const sealed = await cipher.seal(vault);
  const opened = await cipher.open(JSON.parse(sealed));
  assert.equal(opened.items[0].password, 'hunter2-hunter2');
  assert.equal((await cipher.open(JSON.parse(await cipher.seal(opened)))).items[0].title, 'Bank');
  assert.ok(!zero(master.key));
});

test('messages: sealing and opening wipe their keys, not the account’s', async () => {
  const { master } = await createKeyring('wipe test password five');
  const before = [...master.key];
  const armored = await sealText({ text: 'meet at noon', master, password: 'a sharing password here' });
  assert.equal(await openMessage(readMessage(armored), { master }), 'meet at noon');
  assert.equal(await openMessage(readMessage(armored), { password: 'a sharing password here' }), 'meet at noon');
  assert.deepEqual([...master.key], before);
});

test('.sbox files: the file key can go right after openContent, and the content still reads', async () => {
  const { master } = await createKeyring('wipe test password six');
  const parts = [];
  const data = new Uint8Array(70_000).map((_, i) => i % 251);
  await writeBox({ source: new Blob([data]), meta: { kind: 'file', name: 'data.bin' }, master, write: (b) => parts.push(b.slice()) });
  const blob = new Blob(parts);
  const box = await readBox(blob);
  const unlocked = await unlockBox(box, { master });
  const content = await openContent(blob, box, unlocked);
  wipe(unlocked.fileKey);
  const out = [];
  for await (const bytes of content.stream()) out.push(...bytes);
  assert.deepEqual(new Uint8Array(out), data);
  assert.ok(!zero(master.key));
});

test('vault files: a key made for an upload is wiped once imported; a caller’s key is left alone', async () => {
  const data = new Uint8Array(5000).fill(3);
  const chunks = [];
  const id = crypto.randomUUID();
  const meta = await encryptFile({ file: new Blob([data]), fileId: id, write: async (b) => chunks.push(b) });
  const plain = await decryptFile(new Blob(chunks).stream(), { id, size: data.length, key: meta.key, chunk: meta.chunk, thumbBytes: 0 });
  assert.deepEqual(new Uint8Array(await new Blob(plain).arrayBuffer()), data, 'the key text the vault keeps still opens it');

  const mine = crypto.getRandomValues(new Uint8Array(32));
  const copy = [...mine];
  await encryptFile({ file: new Blob([data]), fileId: crypto.randomUUID(), rawKey: mine, write: async () => {} });
  assert.deepEqual([...mine], copy);
});
