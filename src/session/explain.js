/**
 * What went wrong, in the words each part of the screen shows it: what happened, whose side it's
 * on, whether anything was lost, and what to do (the storage's own words for it come from
 * core/failure.js and the places' clients). One set of words, so the same failure always reads
 * the same.
 */
import { CLOUDS } from '../core/clouds.js';
import { adviceOf, shortWhy, whyOf } from '../core/failure.js';
import { toast } from './bridge.js';
import { providerName } from './places.js';
import { state } from './store.js';

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** Kinds where waiting is the way on ("It’s kept here: try again in a minute."). */
const WAITING = new Set(['network', 'timeout', 'busy', 'throttled', 'in-use', 'read-only', 'app-limit']);

/**
 * Whether trying again later can work for `err`: a kind above, or an HTTP status that says so
 * (the streaming worker answers 503 or 504 for those).
 */
export const waitsOut = (err) => WAITING.has(err?.code) || [408, 429, 502, 503, 504].includes(Number(err?.status));

/** Where each cloud's storage is seen and freed up. */
export const STORAGE_PAGES = Object.fromEntries(Object.entries(CLOUDS).map(([id, { storagePage }]) => [id, storagePage]));

/** The cloud's storage page, when it's the way on for `err` (the storage is full); else ''. */
export const storagePageFor = (err, provider = state.provider) => (err?.code === 'quota' ? STORAGE_PAGES[provider] || '' : '');

/** Opens a page of another site in a new tab. */
export function openPage(url) {
  if (url) window.open(url, '_blank', 'noopener,noreferrer');
}

/** Whether a change that failed this way saves by itself once the browser is back online. */
export const savesWhenOnline = (err) => err?.code === 'network' && Boolean(err.offline);

/**
 * What follows "Not saved." for a change that failed with `err`: what happened, what to do, and
 * that it's kept. `edit`: changes to something saved before (otherwise a new thing).
 */
export function notSavedText(err, { edit = false } = {}) {
  const kept = edit ? 'Your changes are kept here' : 'It’s kept here';
  if (err?.code === 'expired') return `${providerName()} access expired. ${kept} until you try again.`;
  if (err?.code === 'cancelled') return `${providerName()} is disconnected. ${kept} until you try again.`; // Reconnect was turned down (ensureDrive)
  if (savesWhenOnline(err)) return `You’re offline. ${kept} and ${edit ? 'save by themselves' : 'saves by itself'} when you’re back online.`;
  const why = whyOf(err);
  const advice = adviceOf(err);
  if (WAITING.has(err?.code) && advice) return `${why}. ${kept}: ${advice}.`;
  if (err?.unchanged) return `${why}. ${advice ? `${capital(advice)}. ` : ''}${kept}, and your vault on the disk wasn’t changed.`;
  if (advice) return `${why}. ${capital(advice)}. ${kept}.`;
  return `${why}. ${kept} until you try again.`;
}

/**
 * The words for something that failed with `err`, after what was being done: "Couldn’t
 * `action`", then why, what follows (`still`: "it’s still in your vault"), and what to do.
 * { title, detail, page }: `page` is the cloud's storage page when that's the way on.
 */
export function failedWords(action, err, still = '') {
  if (err?.code === 'cancelled') return { title: `Couldn’t ${action}`, detail: `${providerName()} is disconnected. Reconnect, then try again.`, page: '' };
  if (err?.code === 'expired') return { title: `Couldn’t ${action}`, detail: `${providerName()} access expired${still ? `, so ${still}` : ''}. Reconnect, then try again.`, page: '' };
  const advice = adviceOf(err);
  const detail = `${shortWhy(err)}${still ? `, so ${still}` : ''}.${advice ? ` ${capital(advice)}.` : ''}`;
  return { title: `Couldn’t ${action}`, detail, page: storagePageFor(err) };
}

/** A message for something that failed with `err` (see failedWords), with Manage storage when the storage is full. */
export function tellFailed(action, err, still = '') {
  const { title, detail, page } = failedWords(action, err, still);
  return toast(title, 'error', page ? { detail, button: 'Manage storage', href: page } : { detail });
}

/** One sentence for a dialog or a form: what happened and what to do (nothing was saved). */
export function failedSentence(err) {
  if (err?.code === 'cancelled') return `${providerName()} is disconnected. Reconnect, then try again.`;
  if (err?.code === 'expired') return `${providerName()} access expired, so nothing was saved. Reconnect, then try again.`;
  const advice = adviceOf(err);
  return `Not saved. ${whyOf(err)}. ${advice ? capital(advice) : 'Try again'}.`;
}
