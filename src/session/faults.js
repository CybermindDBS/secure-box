/**
 * Demo only: ?demo&faults=quota,expire,trash,save makes the demo's storage fail on purpose, to
 * rehearse what Secure Box does when things go wrong (#20):
 *   quota   uploads fail as if the storage were full: the queue stops once, with one message
 *   expire  uploads fail as if the sign-in ran out: they pause, ready for Reconnect & resume
 *   trash   deleting encrypted copies fails: they're remembered and tried again on a later sync
 *   save    the first vault save fails: the change isn't saved, and says so
 *   slow    a slow connection: each piece of an upload takes 1.5 s, and each read (a thumbnail,
 *           say) a third of a second, to rehearse adding files while others upload, or scrolling
 *   race    the first vault save crosses with another device's, which it replaces (Google Drive
 *           can't refuse it): Secure Box takes that save back and puts its change on top
 *   moved   once open, the vault is moved to another place from another device: the next save
 *           or sync finds the note it left, and says where it went
 *   away    opening finds only that note: the vault moved away (to a device) before
 *   older   opening finds only a vault an earlier version of Secure Box made (Google Drive)
 *   lost    one file's encrypted copy was deleted outside Secure Box: it's marked missing, and
 *           opening it says what to do
 *   newapp  Secure Box now connects as a new app, which sees nothing: the vault is with its
 *           previous connection, and Bring it over copies it across (vaults.js, bringover.js)
 *   oldgone likewise, but the previous connection is gone too: the cloud's download is the way back
 * and the vault deleted outside Secure Box (gone.js):
 *   bin     opening finds the vault's folder in the Google Drive bin, ready to take out
 *   deleted opening finds no vault, not even in the bin, where this browser saw one before
 *   trashed once open, the vault is put in the bin: the next save or sync asks what to do
 *   gone    once open, the vault is deleted for good: likewise
 * and the storage failing (with Google Drive's own words for each, core/google.js):
 *   busy        the first two saves fail (Drive failing on its side): tried again, then saved
 *   down        every save fails that way: after about a minute of trying, it says so
 *   throttled   every save is refused as too many requests: likewise
 *   dailylimit  every save meets a limit on Secure Box itself: said at once
 *   full        the storage is full (just over its limit): saves and uploads say so, with Manage
 *               storage; deleting a file offers to move it to the bin and finish once there's
 *               room (session/waiting.js), and the note's Open the bin empties the demo's bin
 *   offline     while the browser is offline, saves and uploads fail as they would
 *   damaged     once open, another device saves a vault file that can't be read
 *   damagedopen opening finds the vault file damaged: an earlier version is offered
 *   keyring     opening finds the key ring file damaged
 *   restart     the first upload's session runs out: that file starts over by itself
 *   folderlimit uploads meet Google's limit of items in one folder
 *   readbusy    reading files fails (Drive failing on its side): the viewer offers Try again
 *   harmful     reading files is refused (flagged as harmful)
 *   lowspace    the storage is almost full (180 MB left): a note when the vault opens
 *   nospace     100 MB free, for the check before uploading
 */
import { GOOGLE_FULL, GoogleError, driveFailure } from '../core/google.js';
import { movedNoteText } from '../core/vault.js';
import { pause } from './store.js';

export function injectFaults(backend, list) {
  const faults = new Set(String(list || '').split(',').map((f) => f.trim()).filter(Boolean));
  if (!faults.size) return;
  console.warn('Secure Box demo: injecting failures:', [...faults].join(', '));
  if (faults.has('quota')) backend.openUpload = async () => Promise.reject(new GoogleError('quota', 'Your Google Drive is full.', 403));
  if (faults.has('expire')) backend.openUpload = async () => Promise.reject(new GoogleError('expired', 'Your Google access has ended. Reconnect to continue.', 401));
  if (faults.has('trash')) backend.trash = async () => Promise.reject(new GoogleError('network', 'Could not reach Google Drive. Check your connection and try again.'));
  if (faults.has('bin')) {
    const load = backend.load.bind(backend);
    let binned = true;
    backend.load = async () => (binned ? { keyring: null, vault: null, inBin: true } : load());
    backend.restoreFromBin = async () => {
      binned = false;
    };
  }
  if (faults.has('deleted')) backend.load = async () => ({ keyring: null, vault: null });
  if (faults.has('lost')) {
    const load = backend.load.bind(backend);
    let lost = false;
    backend.load = async () => {
      const loaded = await load();
      if (!lost) {
        // The first file's encrypted copy, deleted by hand where the vault is.
        const [name] = (await backend.listBlobs()).keys();
        if (name) await backend.trash(name);
        lost = true;
      }
      return loaded;
    };
  }
  if (faults.has('trashed') || faults.has('gone')) {
    const code = faults.has('trashed') ? 'trashed' : 'gone';
    const fail = () => new GoogleError(code, code === 'trashed' ? 'Your vault was moved to the bin in Google Drive.' : 'Your vault was deleted from Google Drive.', code === 'gone' ? 404 : 0);
    let missing = true;
    const guard = (run) => async (...args) => {
      if (missing) throw fail();
      return run(...args);
    };
    backend.vaultRevision = guard(backend.vaultRevision.bind(backend));
    backend.readVault = guard(backend.readVault.bind(backend));
    backend.writeVault = guard(backend.writeVault.bind(backend));
    backend.findAgain = guard(async () => {});
    backend.restoreFromBin = async () => {
      missing = false;
    };
    backend.recreate = async ({ keyringText, vaultText }) => {
      missing = false;
      return backend.create({ keyringText, vaultText });
    };
  }
  if (faults.has('older')) backend.load = async () => ({ keyring: null, vault: null, otherVersion: 'here' });
  if (faults.has('away')) backend.load = async () => ({ keyring: null, vault: { text: movedNoteText('local', new Date()), rev: 'note' } });
  if (faults.has('moved')) {
    const read = backend.readVault.bind(backend);
    let open = 0;
    backend.load = ((load) => async () => {
      open++;
      return load();
    })(backend.load.bind(backend));
    // After unlocking, "another device" moves the vault away: a note takes its place.
    backend.vaultRevision = async () => (open ? 'moved' : '1');
    backend.readVault = async () => (open ? { text: movedNoteText('local', new Date()), rev: 'moved' } : read());
    backend.writeVault = async () => Promise.reject(new GoogleError('conflict', 'The vault changed on another device.'));
  }
  if (faults.has('race')) {
    const write = backend.writeVault.bind(backend);
    let crossed = false;
    backend.writeVault = async (text, rev) => {
      if (crossed) return write(text, rev);
      crossed = true;
      const theirs = await backend.saveFromAnotherDevice(); // lands just before this save...
      const ours = await write(text); // ...which replaces it, as Google Drive allows
      throw Object.assign(new GoogleError('overwrote', 'Another device saved the vault at the same moment.'), { overwrote: theirs, rev: ours });
    };
  }
  if (faults.has('slow')) {
    const open = backend.openUpload.bind(backend);
    backend.openUpload = async (...args) => {
      const send = await open(...args);
      const slowly = async (...piece) => {
        await pause(1500);
        return send(...piece);
      };
      return Object.assign(slowly, { pieceSize: send.pieceSize, pieceUnit: send.pieceUnit, abort: send.abort });
    };
    const readBytes = backend.readBytes.bind(backend);
    backend.readBytes = async (...args) => {
      await pause(330);
      return readBytes(...args);
    };
  }
  // The storage failing, in Google Drive's words (core/google.js).
  const failing = (make, { times = Infinity, when = () => true } = {}) => (run) => {
    let left = times;
    return async (...args) => {
      if (left > 0 && when()) {
        left--;
        throw make();
      }
      return run(...args);
    };
  };
  const busy = () => driveFailure('busy', 503);
  const full = () => driveFailure('quota', 403, GOOGLE_FULL, 'free up space, then try again');
  const offline = () => navigator.onLine === false;
  if (faults.has('busy')) backend.writeVault = failing(busy, { times: 2 })(backend.writeVault.bind(backend));
  if (faults.has('down')) backend.writeVault = failing(busy)(backend.writeVault.bind(backend));
  if (faults.has('throttled')) backend.writeVault = failing(() => Object.assign(driveFailure('throttled', 429), { retryAfter: 2 }))(backend.writeVault.bind(backend));
  if (faults.has('dailylimit')) backend.writeVault = failing(() => driveFailure('app-limit', 403))(backend.writeVault.bind(backend));
  if (faults.has('full')) {
    // 40 KB over a 15 GB limit, the rest taken by Gmail, Photos and the like: deleting a file and
    // emptying the bin makes room, unless the file is smaller than that.
    const limit = 15 * 1024 ** 3;
    let others = limit + 40 * 1024 - backend.bytesUsed();
    const usage = () => others + backend.bytesUsed() + backend.binBytes();
    backend.makeRoom = (bytes) => {
      others -= bytes; // as if Gmail or Photos were tidied
    };
    const over = () => usage() > limit;
    backend.storage = async () => ({ free: Math.max(0, limit - usage()), total: limit, over: Math.max(0, usage() - limit), bin: backend.binBytes() });
    backend.writeVault = failing(full, { when: over })(backend.writeVault.bind(backend));
    backend.openUpload = failing(full, { when: over })(backend.openUpload.bind(backend));
  }
  if (faults.has('offline')) {
    for (const name of ['writeVault', 'vaultRevision', 'readVault']) backend[name] = failing(() => driveFailure('network'), { when: offline })(backend[name].bind(backend));
    // An upload under way waits for the connection (as the clouds' uploads do), then goes on.
    const open = backend.openUpload.bind(backend);
    backend.openUpload = async (options) => {
      if (offline()) throw driveFailure('network');
      const send = await open(options);
      const piece = async (...args) => {
        if (offline()) {
          options.onWait?.(true);
          await new Promise((resolve) => window.addEventListener('online', resolve, { once: true }));
          options.onWait?.(false);
        }
        await pause(400);
        return send(...args);
      };
      return Object.assign(piece, { pieceSize: send.pieceSize, pieceUnit: send.pieceUnit, abort: send.abort });
    };
  }
  if (faults.has('damaged')) {
    const load = backend.load.bind(backend);
    let opened = false;
    backend.load = async () => {
      opened = true;
      return load();
    };
    // Once open, "another device" saves a vault file that can't be read: the next save or sync finds it.
    let damaged = false;
    const damaging = (run) => async (...args) => {
      if (opened && !damaged) {
        damaged = true;
        backend.damageVault();
      }
      return run(...args);
    };
    backend.vaultRevision = damaging(backend.vaultRevision.bind(backend));
    backend.readVault = damaging(backend.readVault.bind(backend));
    backend.writeVault = damaging(backend.writeVault.bind(backend));
  }
  if (faults.has('damagedopen')) {
    const load = backend.load.bind(backend);
    let done = false;
    backend.load = async () => {
      if (!done) {
        done = true;
        backend.damageVault();
      }
      return load();
    };
  }
  if (faults.has('keyring')) {
    const load = backend.load.bind(backend);
    backend.load = async () => ({ ...(await load()), keyring: '{"format": "secure-box-keyring", "kid": ' });
  }
  if (faults.has('restart')) {
    const open = backend.openUpload.bind(backend);
    let first = true;
    backend.openUpload = async (options) => {
      const send = await open(options);
      const piece = async (...args) => {
        if (first) {
          first = false;
          throw driveFailure('session-gone', 404, 'Google Drive lost part of the upload', 'try uploading the file again');
        }
        return send(...args);
      };
      return Object.assign(piece, { pieceSize: send.pieceSize, pieceUnit: send.pieceUnit, abort: send.abort });
    };
  }
  if (faults.has('folderlimit')) backend.openUpload = failing(() => driveFailure('folder-limit', 403, 'Your vault’s folder in Google Drive has reached Google’s limit of 500,000 items'))(backend.openUpload.bind(backend));
  if (faults.has('readbusy') || faults.has('harmful')) {
    const make = faults.has('harmful') ? () => driveFailure('harmful', 403, 'Google Drive won’t hand over this file: it flagged it as possibly harmful') : busy;
    backend.readRange = failing(make)(backend.readRange.bind(backend));
    backend.readBytes = failing(make)(backend.readBytes.bind(backend));
  }
  if (faults.has('lowspace')) backend.storage = async () => ({ free: 180 * 1024 ** 2, total: 15 * 1024 ** 3 });
  if (faults.has('nospace')) backend.storage = async () => ({ free: 100 * 1024 ** 2, total: 15 * 1024 ** 3 });
  if (faults.has('save')) {
    const write = backend.writeVault.bind(backend);
    let failed = false;
    backend.writeVault = async (...args) => {
      if (!failed) {
        failed = true;
        throw new GoogleError('network', 'Could not reach Google Drive. Check your connection and try again.');
      }
      return write(...args);
    };
  }
}
