/**
 * What went wrong with storage, in words. Each failure Secure Box knows of (Google Drive,
 * OneDrive, Dropbox, a folder on this device, the connection) carries:
 *   code    what kind of failure it is (below)
 *   why     what happened: a sentence without its full stop ("Google Drive is having problems on its side")
 *   advice  what to do: lower case, without a full stop ("try again in a few minutes"), or ''
 * Its message says both, so whatever shows only the message says it all.
 *
 * Kinds that pass by themselves, worth trying again after a wait (retry.js, transient):
 *   network       the connection failed (`offline`: the browser said it was offline)
 *   timeout       no answer in time
 *   busy          the cloud failing on its side (500, 502, 503, 504)
 *   throttled     the cloud asking Secure Box to slow down (429, rate limits)
 *   in-use        another program has the vault's file open (a folder on this device)
 * Kinds that need something done first:
 *   quota         the cloud storage is full
 *   disk-full     the drive with a folder vault is full
 *   read-only     OneDrive is read-only for a while (Microsoft maintenance)
 *   app-limit     a limit on Secure Box itself
 *   upload-limit  the Dropbox account's limit of uploads in a month
 *   folder-limit  Google's limit of items in one folder
 *   harmful       the cloud flagged the file as possibly harmful
 *   refused       the cloud refused access, though Secure Box has its permission
 *   admin         the account's admin doesn't allow Secure Box
 *   registration  Secure Box's own registration at Google, Microsoft or Dropbox doesn't work
 *   permission    the browser took back Secure Box's permission to use a folder
 *   editing-off   the browser's "File editing" setting is off, so it refuses every folder
 *   folder-window the browser's own folder window didn't open, for another reason
 *   unreadable    a file in a folder couldn't be read
 */
import { CLOUDS } from './clouds.js';

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** Gives `err` its words, what happened and what to do; its message says both. */
export function worded(err, why, advice = '') {
  err.why = why;
  err.advice = advice;
  err.message = advice ? `${why}. ${capital(advice)}.` : `${why}.`;
  return err;
}

/** Whether the browser says it's offline (it can only be sure of that, never of being online). */
export const browserOffline = () => globalThis.navigator?.onLine === false;

/** A connection failure while the browser says it's offline: it waits for the connection, not for a retry. */
export const isOffline = (err) => err?.code === 'network' && browserOffline();

/** What happened, for any error: its words, or its message without the full stop. */
export const whyOf = (err) => err?.why || String(err?.message || err || 'Something went wrong').replace(/[.!]\s*$/, '');

/** What to do about it, or ''. */
export const adviceOf = (err) => err?.advice || '';

/** The first sentence of what happened (for "…, so it’s still in your vault"). */
export const shortWhy = (err) => whyOf(err).split(/(?<=[^.]{3})\.\s/)[0];

/**
 * The words for a failure of the cloud `place` ('Google Drive', 'OneDrive', 'Dropbox') of kind `code`, as
 * [why, advice]; null for a kind with words of its own.
 */
export function cloudWords(code, place) {
  switch (code) {
    case 'network':
      return browserOffline() ? ['You’re offline', 'connect to the internet, then try again'] : [`Secure Box couldn’t reach ${place}`, 'check your connection and try again'];
    case 'timeout':
      return [`${place} didn’t answer in time`, 'try again'];
    case 'busy':
      return [`${place} is having problems on its side`, 'try again in a few minutes'];
    case 'throttled':
      return [`${place} is limiting how often Secure Box can use it right now`, 'try again in a minute'];
    case 'app-limit':
      return [`${place} has paused Secure Box for now. That’s a limit on Secure Box, not on your account`, 'try again later'];
    default:
      return null;
  }
}

/**
 * A sign-in that fails because of Secure Box's own registration at `company` ('Google',
 * 'Microsoft' or 'Dropbox'), not because of the account: a title, and what happened.
 */
export function registrationWords(company) {
  const place = Object.values(CLOUDS).find((cloud) => cloud.company === company).name;
  return {
    title: `Secure Box can’t sign in to ${company} right now`,
    why: `The problem is with Secure Box’s registration at ${company}, not with your account. Your vault is still in your ${place}: nothing is lost`,
  };
}

/** Kinds that pass by themselves: worth trying again after a wait. */
export const PASSING = new Set(['network', 'timeout', 'busy', 'throttled', 'in-use']);

/** Kinds where the storage is full, and freeing space is the way on. */
export const isFull = (err) => err?.code === 'quota' || err?.code === 'disk-full';
