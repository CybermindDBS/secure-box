/**
 * The Passwords tab: items (logins and secure notes), import and export (a CSV, or protected:
 * exportbox.js), and the account's key ring: master password, Emergency Kit and key ring backup.
 */
import { wipe } from '../core/crypto.js';
import { DEMO_PASSWORD } from '../core/demo.js';
import { MAX_CSV_BYTES, openExport, readExport, sealExport } from '../core/exportbox.js';
import { KeyringError, passwordProblem, serializeKeyring, trustedRevision, unlockWithPassword, withNewPassword, withNewRecovery } from '../core/keyring.js';
import { BOX_EXTENSION, boxAccess } from '../core/localbox.js';
import { applyChange, hostnameOf, itemsFromCsv, itemsToCsv, makeItem } from '../core/vault.js';
import { ask, confirmDialog, toast } from './bridge.js';
import { commit, describeSaveError, ensureDrive } from './cloud.js';
import { copyText, downloadFile, pickFile } from './io.js';
import * as memory from './memory.js';
import { pushNav } from './nav.js';
import { PROVIDERS, providerName } from './places.js';
import { DEMO, publish, sessionKeys, state } from './store.js';
import { channel } from './windows.js';
import { freshenOpenKeyring, spreadKeyring } from './vaults.js';
import { doing } from './work.js';

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const narrow = () => window.matchMedia('(max-width: 760px)').matches;

// ===========================================================================
// The list and the open item
// ===========================================================================
export function visibleItems(vault = state.vault, query = state.query) {
  if (!vault) return [];
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return vault.items
    .filter((it) => !terms.length || terms.every((t) => `${it.title}\n${it.username}\n${it.url}\n${it.notes}`.toLowerCase().includes(t)))
    .sort((a, b) => collator.compare(a.title, b.title));
}

export const subtitleOf = (item) => (item.type === 'note' ? 'Secure note' : item.username || hostnameOf(item.url) || 'Login');

export function selectItem(id, { push = true } = {}) {
  if (state.selectedId !== id) state.revealed = new Set();
  state.selectedId = id;
  publish();
  if (push && id && narrow()) pushNav(); // on phones the item fills the screen: Back closes it
}

export function moveSelection(step) {
  const items = visibleItems();
  if (!items.length) return;
  const index = items.findIndex((it) => it.id === state.selectedId);
  const next = index < 0 ? (step > 0 ? 0 : items.length - 1) : Math.min(items.length - 1, Math.max(0, index + step));
  selectItem(items[next].id);
}

/** The detail's back arrow on phones goes Back, so the browser's Back button stays in step. */
export function closeDetail() {
  if (history.state?.sb && history.state.item) history.back();
  else selectItem(null);
}

export function setQuery(query) {
  state.query = query;
  // Only what's still in the list stays chosen, so a delete never reaches anything out of sight.
  if (state.chosen.size) {
    const shown = new Set(visibleItems().map((it) => it.id));
    state.chosen = new Set([...state.chosen].filter((id) => shown.has(id)));
  }
  publish();
}

// ===========================================================================
// Choosing several items, to delete them together
// ===========================================================================
/** The chosen items the list shows, in its order (one deleted on another device drops out). */
export const chosenIds = (items = visibleItems()) => (state.chosen.size ? items.filter((it) => state.chosen.has(it.id)).map((it) => it.id) : []);

const setChosen = (ids, anchor = state.chosenAnchor) => {
  state.chosen = new Set(ids);
  state.chosenAnchor = anchor;
  publish();
};

export function toggleChosen(id) {
  const next = new Set(state.chosen);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  setChosen(next, id);
}

/** Shift-click: every item from the last one chosen (or the open one) to `id`, in the list's order. */
export function chooseRange(id) {
  const order = visibleItems().map((it) => it.id);
  const from = state.chosenAnchor ?? state.selectedId ?? id;
  const a = order.indexOf(from);
  const b = order.indexOf(id);
  if (a < 0 || b < 0) return setChosen([id], id);
  return setChosen(order.slice(Math.min(a, b), Math.max(a, b) + 1), from);
}

export const chooseAll = () => setChosen(visibleItems().map((it) => it.id));
export const chooseNothing = () => setChosen([], null);

/** Shows or hides one secret field ("itemId:field"). */
export function toggleReveal(key) {
  const next = new Set(state.revealed);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  state.revealed = next;
  publish();
}

export async function copyValue(value, label, sensitive) {
  try {
    await copyText(value, { sensitive });
    toast(sensitive ? `${label} copied · clears in 30s` : `${label} copied`);
  } catch {
    toast('The browser blocked clipboard access.', 'error');
  }
}

/** Marks one item, or several, as being saved or deleted (`what`), or as done (null). */
const setPending = (ids, what) => {
  const next = new Map(state.pending);
  for (const id of [].concat(ids)) {
    if (what) next.set(id, what);
    else next.delete(id);
  }
  state.pending = next;
  publish();
};

// ===========================================================================
// Saving and deleting items
// ===========================================================================
/** Saves the editor's values; resolves '' when saved, or what went wrong. */
export async function saveItem(values, previous = null) {
  const loginDetails = values.type === 'login' && (values.username.trim() || values.password || values.url.trim());
  if (!values.title.trim() && !values.notes.trim() && !loginDetails) return 'Add a title or some details first.';
  const item = makeItem(values, previous);
  // An edit sends only the fields that changed, so another device's edits to the rest stay.
  const fields = previous && Object.fromEntries(['type', 'title', 'username', 'password', 'url', 'notes'].filter((key) => item[key] !== previous[key]).map((key) => [key, item[key]]));
  setPending(item.id, 'saving');
  try {
    await ensureDrive();
    await commit(previous ? { op: 'item-update', item, fields } : { op: 'put', item });
    state.selectedId = item.id;
    state.revealed = new Set();
    publish();
    toast(previous ? 'Changes saved' : 'Saved to your vault');
    return '';
  } catch (err) {
    return describeSaveError(err);
  } finally {
    setPending(item.id, null);
  }
}

export async function deleteItem(item) {
  const ok = await confirmDialog({ title: `Delete “${item.title}”?`, message: 'It will be removed from your vault on every device.', confirmLabel: 'Delete', danger: true });
  if (!ok) return;
  setPending(item.id, 'deleting');
  try {
    await ensureDrive();
    await commit({ op: 'delete', id: item.id });
    if (state.selectedId === item.id) state.selectedId = null;
    if (state.chosen.has(item.id)) state.chosen = new Set([...state.chosen].filter((id) => id !== item.id));
    publish();
    toast('Item deleted');
  } catch (err) {
    toast(describeSaveError(err), 'error');
  } finally {
    setPending(item.id, null);
  }
}

/** Deletes the chosen items, after asking, in one save. */
export async function deleteChosen() {
  const ids = chosenIds();
  if (!ids.length || ids.some((id) => state.pending.get(id))) return;
  if (ids.length === 1) return deleteItem(state.vault.items.find((it) => it.id === ids[0]));
  const ok = await confirmDialog({ title: `Delete ${ids.length} items?`, message: 'They will be removed from your vault on every device.', confirmLabel: 'Delete', danger: true });
  if (!ok) return;
  setPending(ids, 'deleting');
  try {
    await ensureDrive();
    await commit({ op: 'batch', changes: ids.map((id) => ({ op: 'delete', id })) });
    const gone = new Set(ids);
    if (gone.has(state.selectedId)) state.selectedId = null;
    state.chosen = new Set([...state.chosen].filter((id) => !gone.has(id)));
    publish();
    toast(`${ids.length} items deleted`);
  } catch (err) {
    toast(describeSaveError(err), 'error');
  } finally {
    setPending(ids, null);
  }
}

// ===========================================================================
// Export and import
// ===========================================================================
// Today where you are (YYYY-MM-DD), not in UTC, which can still be yesterday or already tomorrow.
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** ⋯ → Export passwords…: the dialog asks how, and for the master password (exportPasswords). */
export function askExport() {
  const count = state.vault.items.length;
  if (!count) return toast('There’s nothing to export yet.');
  return ask('exportPasswords', { count, demoPassword: DEMO ? DEMO_PASSWORD : '' });
}

/** Whether `password` opens key ring `doc` to the open vault's own master key. */
async function opensToThisKey(doc, password) {
  let opened;
  try {
    opened = await unlockWithPassword(doc, password);
  } catch (err) {
    if (err instanceof KeyringError) return false;
    throw err;
  }
  try {
    return opened.key.length === state.master.key.length && opened.key.every((b, i) => b === state.master.key[i]);
  } finally {
    wipe(opened.key);
  }
}

/** Whether `password` is the open vault's master password. Changed on another device? Its newest key ring decides. */
async function isMasterPassword(password) {
  const doc = state.keyringDoc;
  if (doc && (await opensToThisKey(doc, password))) return true;
  const newest = await freshenOpenKeyring();
  return Boolean(newest) && newest !== doc && (await opensToThisKey(newest, password));
}

/**
 * The Export dialog's Export: every item, protected (an .sbox file this vault opens, and anything
 * with the master password typed here) or as a plain-text CSV. Resolves '' once saved, or what's
 * wrong. Counted as under way until then (Auto-lock waits for it; Lock asks first).
 */
export async function exportPasswords({ protect, password }) {
  if (!password) return 'Enter your master password.';
  return doing('export', () => sealPasswords({ protect, password }));
}

/** exportPasswords(), counted as under way. */
async function sealPasswords({ protect, password }) {
  try {
    if (!(await isMasterPassword(password))) return 'That master password is not correct.';
    const { items } = state.vault;
    const name = `secure-box-passwords-${today()}`;
    const what = `${items.length} item${items.length === 1 ? '' : 's'}`;
    if (protect) {
      downloadFile(`${name}${BOX_EXTENSION}`, await sealExport({ items, master: state.master, password, name }));
      toast(`Exported ${what}, protected with your master password`);
    } else {
      downloadFile(`${name}.csv`, itemsToCsv(items), 'text/csv;charset=utf-8');
      toast(`Exported ${what} as plain text. Delete the file once you’re done.`);
    }
    return '';
  } catch (err) {
    return err?.message || String(err);
  }
}

/**
 * ⋯ → Import passwords…: a CSV from another password manager, or passwords exported from Secure
 * Box (.sbox). Reading the file and saving its items count as under way (Auto-lock waits for
 * them; Lock asks first); the questions on the way don't, as they wait for you.
 */
export async function importPasswords() {
  // Any file: a filter can hide .sbox files on some phones, and what's chosen is read to tell.
  const file = await pickFile();
  if (!file) return;
  let items;
  let exported = false;
  try {
    const box = await exportIn(file);
    if (box) {
      exported = true;
      items = await itemsFromExport(file, box);
      if (!items) return; // the master password dialog was closed
    } else {
      if (file.size > MAX_CSV_BYTES) throw new Error('That file is too big to be a CSV of passwords.');
      items = await doing('import', async () => itemsFromCsv(await file.text()));
    }
  } catch (err) {
    toast(err.message, 'error');
    return;
  }
  const added = applyChange(state.vault, { op: 'import', items }).items.length - state.vault.items.length;
  if (!added) return toast('Everything in that file is already in your vault.');
  const plural = added === 1 ? '' : 's';
  const ok = await confirmDialog({
    title: `Import ${added} item${plural}?`,
    message: exported
      ? `From “${file.name}”. They will be added to your vault, encrypted.`
      : `From “${file.name}”. They will be encrypted and added to your vault. Delete the CSV afterwards — it is not encrypted.`,
    confirmLabel: 'Import',
  });
  if (!ok) return;
  try {
    await ensureDrive();
    await doing('import', () => commit({ op: 'import', items }));
    publish();
    toast(`Imported ${added} item${plural}`);
  } catch (err) {
    toast(describeSaveError(err), 'error');
  }
}

/** The exported passwords in `file`, or null when it's something else and no .sbox file (a CSV, say). */
async function exportIn(file) {
  try {
    return await readExport(file);
  } catch (err) {
    if (err?.code === 'not-box' && !file.name.toLowerCase().endsWith(BOX_EXTENSION)) return null;
    throw err;
  }
}

/**
 * The items in exported passwords. A vault open this session that exported them opens them at
 * once; otherwise a dialog asks for the master password they were exported with (null if closed).
 */
async function itemsFromExport(file, box) {
  const master = sessionKeys().find((key) => boxAccess(box, key).mine);
  if (master) return doing('import', () => openExport(file, box, { master }));
  if (!boxAccess(box, null).password) throw new Error('These passwords open only in the vault that exported them.');
  return ask('openExport', { name: file.name, file, box });
}

/** That dialog's Continue: the items, when `password` is the master password they were exported with (else it throws why). */
export const openExportWith = (file, box, password) => doing('import', () => openExport(file, box, { password }));

// ===========================================================================
// The key ring: master password, Emergency Kit, backup
// ===========================================================================
const joinNames = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/**
 * Which vaults a change to the open key ring reaches (#19): every vault that shares it, and a
 * word about the ones with a key ring of their own.
 */
export function keyringScope() {
  const kid = state.master?.kid;
  const shared = PROVIDERS.filter((p) => state.kids[p] === kid).map((p) => (p === 'local' ? 'this device’s' : providerName(p)));
  const own = PROVIDERS.filter((p) => state.kids[p] && state.kids[p] !== kid).map((p) => (p === 'local' ? 'This device’s' : providerName(p)));
  let text = `It changes for your ${joinNames(shared)} ${shared.length === 1 ? 'vault' : 'vaults'}`;
  const others = PROVIDERS.filter((p) => !state.kids[p] && (p === 'local' ? memory.deviceChoice() : memory.readHint(p))).map((p) => (p === 'local' ? 'this device’s' : providerName(p)));
  if (others.length) text += `, and your ${joinNames(others)} ${others.length === 1 ? 'vault gets' : 'vaults get'} it when you next open ${others.length === 1 ? 'it' : 'them'} here`;
  text += '.';
  if (own.length) text += ` ${joinNames(own)} ${own.length === 1 ? 'vault has' : 'vaults have'} a master password of its own and ${own.length === 1 ? 'isn’t' : 'aren’t'} changed.`;
  return text;
}

/** After a key ring change here: the other Secure Box windows read it too. */
const announceKeyring = (kid) => channel?.postMessage({ type: 'keyring-changed', kid });

/** The Change master password dialog: resolves '' when changed, or what went wrong. */
export async function changePassword({ current, next, confirm }) {
  const problem = passwordProblem(next, confirm);
  if (!current) return 'Enter your current master password.';
  if (problem) return problem;
  try {
    // On top of the newest copy, so it never undoes a change made in another window or device.
    const doc = await freshenOpenKeyring();
    try {
      wipe((await unlockWithPassword(doc, current)).key); // only a check: the open vault has the key
    } catch (err) {
      if (err instanceof KeyringError) return 'Your current master password is not correct.';
      throw err;
    }
    await ensureDrive();
    const changed = await withNewPassword(doc, state.master, next, { after: memory.keyringMemory(state.master.kid)?.revision || 0 });
    await state.backend.saveKeyring(serializeKeyring(changed));
    state.keyringDoc = changed;
    state.masters.set(state.master.kid, { master: state.master, keyringDoc: changed });
    memory.rememberKeyring(state.master.kid, trustedRevision(changed), { passwordChanged: true });
    announceKeyring(state.master.kid);
    await spreadKeyring(state.backend); // this device's vault and the clouds signed in now
    toast('Master password changed');
    return '';
  } catch (err) {
    return describeSaveError(err);
  }
}

/** A new Emergency Kit: the old one stops working. It's shown so it can be saved more than one way. */
export async function newEmergencyKit() {
  const ok = await confirmDialog({
    title: 'Make a new Emergency Kit?',
    message: `Your current Emergency Kit stops working. ${keyringScope()} Save the new one offline: never in your cloud drive or email.`,
    confirmLabel: 'Make new kit',
  });
  if (!ok) return;
  try {
    await ensureDrive();
    const doc = await freshenOpenKeyring();
    const { doc: changed, recovery } = await withNewRecovery(doc, state.master, { after: memory.keyringMemory(state.master.kid)?.revision || 0 });
    await state.backend.saveKeyring(serializeKeyring(changed));
    state.keyringDoc = changed;
    state.masters.set(state.master.kid, { master: state.master, keyringDoc: changed });
    memory.rememberKeyring(state.master.kid, trustedRevision(changed));
    announceKeyring(state.master.kid);
    await ask('kit', { recovery, email: state.identity?.email || '', fresh: true });
    spreadKeyring(state.backend).catch((err) => console.warn('Key ring update:', err));
    toast('New Emergency Kit ready: the old one no longer works');
  } catch (err) {
    toast(describeSaveError(err), 'error');
  }
}

/** A copy of the key ring: with the master password or the kit, it opens .sbox files and messages anywhere. */
export async function exportKeyring() {
  if (!state.unlocked || !state.keyringDoc) throw new Error('Unlock Secure Box first.');
  const ok = await confirmDialog({
    title: 'Export key ring backup?',
    message:
      'The key ring is your master key, locked with your master password and Emergency Kit. With this copy and your master password or Emergency Kit, you can open your .sbox files and messages on any device, and start a new vault with the same master password. Keep it private: it keeps opening with today’s master password and Emergency Kit, even after you change them.',
    confirmLabel: 'Export',
  });
  if (!ok) return;
  downloadFile(`Secure Box Key Ring backup (${state.keyringDoc.kid}).json`, serializeKeyring(state.keyringDoc), 'application/json');
  toast('Key ring backup downloaded');
}
