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
import { commit, connected, describeSaveError, notSavedWords } from './cloud.js';
import { notSavedText, savesWhenOnline, storagePageFor, tellFailed } from './explain.js';
import { copyAndTell, downloadFile, pickFile } from './io.js';
import * as memory from './memory.js';
import { pushNav } from './nav.js';
import { PROVIDERS, cloudReady, providerName } from './places.js';
import { DEMO, publish, sessionKeys, state } from './store.js';
import { channel } from './windows.js';
import { freshenOpenKeyring, spreadKeyring } from './vaults.js';
import { doing } from './work.js';

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const narrow = () => window.matchMedia('(max-width: 760px)').matches;

// ===========================================================================
// The list and the open item
// ===========================================================================
/**
 * Every item as it's shown: the vault's, with the ones saved here that it doesn't have yet (being
 * saved, or not saved: state.drafts) in their place, and new ones after them.
 */
export function withDrafts(vault = state.vault, drafts = state.drafts) {
  if (!vault) return [];
  if (!drafts.size) return vault.items;
  const items = vault.items.map((it) => drafts.get(it.id)?.item || it);
  const there = new Set(vault.items.map((it) => it.id));
  for (const [id, draft] of drafts) if (!there.has(id)) items.push(draft.item);
  return items;
}

/** One item as it's shown (withDrafts), or null. */
export const itemById = (id) => (id && (state.drafts.get(id)?.item || state.vault?.items.find((it) => it.id === id))) || null;

export function visibleItems(vault = state.vault, query = state.query, drafts = state.drafts) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return withDrafts(vault, drafts)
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

export const copyValue = (value, label, sensitive) => copyAndTell(value, { label, sensitive });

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
// Saving doesn't keep the editor waiting: it closes at once, and the item shows in the list and
// opens, saying "Saving…", while it's saved in the background. Until the vault has it, its new
// version is a draft (state.drafts: { item, saved, change, error }; `saved` is the version the
// vault has, null for a new item), shown in its place (withDrafts). Saved, the draft goes; not
// saved, it stays, saying why, until it's saved (Try again, or Edit and Save) or discarded.
const FIELDS = ['type', 'title', 'username', 'password', 'url', 'notes'];
const running = new Set(); // saves and deletes under way, as promises that never reject

/** Keeps `promise` (a save or a delete) among the ones under way until it's settled. */
function track(promise) {
  const settled = promise.then(
    () => {},
    () => {},
  );
  running.add(settled);
  settled.then(() => running.delete(settled));
  return settled;
}

/** Puts `draft` in place as item `id`'s unsaved version, or (null) takes it away. */
function setDraft(id, draft) {
  const next = new Map(state.drafts);
  if (draft) next.set(id, draft);
  else next.delete(id);
  state.drafts = next;
  publish();
}

const isInVault = (id) => state.vault.items.some((it) => it.id === id);

/**
 * The editor's Save: with its values in order, the item is saved in the background (persist)
 * and opens at once. Returns what's wrong with them, or '' (the editor closes).
 */
export function saveItem(values, shown = null) {
  const loginDetails = values.type === 'login' && (values.username.trim() || values.password || values.url.trim());
  if (!values.title.trim() && !values.notes.trim() && !loginDetails) return 'Add a title or some details first.';
  const item = makeItem(values, shown);
  // Edited again before it was saved: it still goes over the version the vault has.
  const saved = shown && state.drafts.has(shown.id) ? state.drafts.get(shown.id).saved : shown;
  // An edit sends only the fields that changed, so another device's edits to the rest stay.
  const fields = saved && Object.fromEntries(FIELDS.filter((key) => item[key] !== saved[key]).map((key) => [key, item[key]]));
  setDraft(item.id, { item, saved, change: saved ? { op: 'item-update', item, fields } : { op: 'put', item }, error: '' });
  state.revealed = new Set();
  selectItem(item.id);
  persist(item.id);
  return '';
}

/**
 * Saves item `id`'s draft to the vault, after other saves on their way (commit). Asking to
 * Reconnect, if it's needed, comes first; then it counts as under way (Auto-lock waits for it,
 * Lock asks first: cloud.js workHere). Not saved: why stays with the draft, and a message says
 * so too, unless the item is open (its page says so).
 */
function persist(id) {
  const draft = state.drafts.get(id);
  if (!draft || state.pending.get(id)) return;
  const { item, change } = draft;
  const mine = () => state.drafts.get(id)?.item === item; // not edited again, discarded or let go (a lock) meanwhile
  if (draft.error) setDraft(id, { ...draft, error: '' });
  setPending(id, 'saving');
  track(
    (async () => {
      try {
        await connected(() => doing('save', () => commit(change), 1, id));
        if (mine()) setDraft(id, null);
      } catch (err) {
        if (!mine()) return;
        const why = notSavedText(err, { edit: Boolean(draft.saved) });
        // `page`: the cloud's storage page, when it's full; `whenOnline`: it goes again by itself then.
        setDraft(id, { ...state.drafts.get(id), error: why, page: storagePageFor(err), whenOnline: savesWhenOnline(err) });
        if (state.section !== 'passwords' || state.selectedId !== id) {
          const page = storagePageFor(err);
          toast(`${draft.saved ? `Your changes to “${item.title}” weren’t` : `“${item.title}” wasn’t`} saved`, 'error', page ? { detail: why, button: 'Manage storage', href: page } : { detail: why });
        }
      } finally {
        if (state.pending.get(id) === 'saving') setPending(id, null);
      }
    })(),
  );
}

/** "Not saved" → Try again. */
export const trySavingAgain = (id) => persist(id);

// Back online: what wasn't saved because the browser was offline is saved now, by itself.
window.addEventListener('secure-box:online', () => {
  for (const [id, draft] of state.drafts) if (draft.error && draft.whenOnline) persist(id);
});

/** "Not saved" → Discard: after asking, the item is as the vault has it again (a new one goes). */
export async function discardItem(id) {
  const draft = state.drafts.get(id);
  if (!draft || state.pending.get(id)) return;
  const ok = await confirmDialog(
    draft.saved
      ? { title: `Discard your changes to “${draft.item.title}”?`, message: 'They haven’t been saved. The item stays as your vault has it.', confirmLabel: 'Discard', danger: true }
      : { title: `Discard “${draft.item.title}”?`, message: 'It hasn’t been saved, so it will be gone.', confirmLabel: 'Discard', danger: true },
  );
  if (ok && state.drafts.get(id) === draft) forget(id);
}

/** Lets go of item `id`'s draft. A new item leaves the list (and closes, if it's open). */
function forget(id) {
  setDraft(id, null);
  if (!isInVault(id)) {
    if (state.chosen.has(id)) state.chosen = new Set([...state.chosen].filter((other) => other !== id));
    if (state.selectedId === id) closeDetail();
  }
  publish();
}

/**
 * Before another vault opens in this one's place (vaults.js switchVault): saves and deletes under
 * way here finish first, and what wasn't saved is let go, once you say so. Resolves false to stay.
 */
export async function leaveUnsavedItems() {
  while (running.size) await Promise.all(running);
  const drafts = [...state.drafts.values()];
  if (!drafts.length) return true;
  const titles = (list) => list.map((draft) => draft.item.title);
  const { text, one } = notSavedWords(titles(drafts.filter((draft) => !draft.saved)), titles(drafts.filter((draft) => draft.saved)));
  const ok = await confirmDialog({
    title: 'Discard what isn’t saved?',
    message: `${text} ${one ? 'isn’t' : 'aren’t'} saved, and switching to another vault discards ${one ? 'it' : 'them'}.`,
    confirmLabel: 'Discard and switch',
    danger: true,
  });
  if (!ok) return false;
  state.drafts = new Map();
  publish();
  return true;
}

export async function deleteItem(item) {
  // Never saved: the vault has nothing to delete, only the draft here to let go.
  if (!isInVault(item.id)) return discardItem(item.id);
  const ok = await confirmDialog({ title: `Delete “${item.title}”?`, message: 'It will be removed from your vault on every device.', confirmLabel: 'Delete', danger: true });
  if (!ok || state.pending.get(item.id)) return;
  setPending(item.id, 'deleting');
  await track(
    (async () => {
      try {
        await connected(() => doing('delete', () => commit({ op: 'delete', id: item.id }), 1, `“${item.title}”`));
        if (state.drafts.has(item.id)) setDraft(item.id, null); // changes that weren't saved go with it
        if (state.selectedId === item.id) state.selectedId = null;
        if (state.chosen.has(item.id)) state.chosen = new Set([...state.chosen].filter((id) => id !== item.id));
        publish();
        toast('Item deleted');
      } catch (err) {
        tellFailed(`delete “${item.title}”`, err, 'it’s still in your vault');
      } finally {
        setPending(item.id, null);
      }
    })(),
  );
}

/** Deletes the chosen items, after asking, in one save. */
export async function deleteChosen() {
  const ids = chosenIds();
  if (!ids.length || ids.some((id) => state.pending.get(id))) return;
  if (ids.length === 1) return deleteItem(itemById(ids[0]));
  const ok = await confirmDialog({ title: `Delete ${ids.length} items?`, message: 'They will be removed from your vault on every device.', confirmLabel: 'Delete', danger: true });
  if (!ok) return;
  // Ones never saved have nothing in the vault to delete: they're let go here.
  for (const id of ids) if (!isInVault(id)) forget(id);
  const saved = ids.filter(isInVault);
  if (!saved.length) return toast(`${ids.length} items deleted`);
  setPending(saved, 'deleting');
  await track(
    (async () => {
      try {
        const what = saved.length === 1 ? `“${itemById(saved[0]).title}”` : `${saved.length} items`;
        await connected(() => doing('delete', () => commit({ op: 'batch', changes: saved.map((id) => ({ op: 'delete', id })) }), 1, what));
        const gone = new Set(saved);
        for (const id of saved) if (state.drafts.has(id)) setDraft(id, null);
        if (gone.has(state.selectedId)) state.selectedId = null;
        state.chosen = new Set([...state.chosen].filter((id) => !gone.has(id)));
        publish();
        toast(`${ids.length} items deleted`);
      } catch (err) {
        tellFailed(`delete ${saved.length === 1 ? `“${itemById(saved[0])?.title}”` : `${saved.length} items`}`, err, saved.length === 1 ? 'it’s still in your vault' : 'they’re still in your vault');
      } finally {
        setPending(saved, null);
      }
    })(),
  );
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
    await connected(() => doing('import', () => commit({ op: 'import', items })));
    publish();
    toast(`Imported ${added} item${plural}`);
  } catch (err) {
    tellFailed(`import ${added === 1 ? 'the item' : `the ${added} items`}`, err, 'nothing was imported');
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
  const others = PROVIDERS.filter((p) => !state.kids[p] && (p === 'local' ? memory.deviceChoice() : cloudReady(p) && memory.readHint(p))).map((p) => (p === 'local' ? 'this device’s' : providerName(p)));
  if (others.length) text += `, and your ${joinNames(others)} ${others.length === 1 ? 'vault gets' : 'vaults get'} it when you next open ${others.length === 1 ? 'it' : 'them'} here`;
  text += '.';
  if (own.length) text += ` ${joinNames(own)} ${own.length === 1 ? 'vault has' : 'vaults have'} a master password of its own and ${own.length === 1 ? 'isn’t' : 'aren’t'} changed.`;
  return text;
}

/** After a key ring change here: the other Secure Box windows read it too. */
const announceKeyring = (kid) => channel?.postMessage({ type: 'keyring-changed', kid });

/**
 * Changes the open key ring where the vault is kept: `make(doc, options)` resolves with the change
 * ({ doc, … }), made on top of the newest copy, so it never undoes one made in another window or
 * device. Resolves with what `make` did.
 */
const changeKeyring = (make) =>
  connected(async () => {
    const made = await make(await freshenOpenKeyring(), { after: memory.keyringMemory(state.master.kid)?.revision || 0 });
    await state.backend.saveKeyring(serializeKeyring(made.doc));
    return made;
  });

/** The Change master password dialog: resolves '' when changed, or what went wrong. */
export async function changePassword({ current, next, confirm }) {
  const problem = passwordProblem(next, confirm);
  if (!current) return 'Enter your current master password.';
  if (problem) return problem;
  try {
    const { doc: changed } = await changeKeyring(async (doc, options) => {
      wipe((await unlockWithPassword(doc, current)).key); // only a check: the open vault has the key
      return { doc: await withNewPassword(doc, state.master, next, options) };
    });
    state.keyringDoc = changed;
    state.masters.set(state.master.kid, { master: state.master, keyringDoc: changed });
    memory.rememberKeyring(state.master.kid, trustedRevision(changed), { passwordChanged: true });
    announceKeyring(state.master.kid);
    await spreadKeyring(state.backend); // this device's vault and the clouds signed in now
    toast('Master password changed');
    return '';
  } catch (err) {
    if (err instanceof KeyringError) return 'Your current master password is not correct.';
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
    const { doc: changed, recovery } = await changeKeyring((doc, options) => withNewRecovery(doc, state.master, options));
    state.keyringDoc = changed;
    state.masters.set(state.master.kid, { master: state.master, keyringDoc: changed });
    memory.rememberKeyring(state.master.kid, trustedRevision(changed));
    announceKeyring(state.master.kid);
    await ask('kit', { recovery, email: state.identity?.email || '', fresh: true });
    spreadKeyring(state.backend).catch((err) => console.warn('Key ring update:', err));
    toast('New Emergency Kit ready: the old one no longer works');
  } catch (err) {
    tellFailed('make a new Emergency Kit', err, 'your current one still works');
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
