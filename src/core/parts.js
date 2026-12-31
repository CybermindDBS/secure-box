/**
 * A part of Secure Box loaded only when first needed. When that fails, the error says why, rather
 * than "failed to fetch": there's no connection, or Secure Box was updated since this page opened,
 * and that part's old file is gone from the site. Only then does reloading help: without a
 * connection there would be no page left. (A part that failed once can be loaded again.)
 */
import { browserOffline, cloudWords, worded } from './failure.js';

export function loadPart(importer) {
  return importer().catch(async (err) => {
    console.error(err);
    const site = browserOffline() ? null : await fetch(location.pathname, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (site?.ok) throw new Error('Secure Box was updated while this page was open. Reload the page, then try again.');
    throw worded(Object.assign(new Error(), { code: 'network', offline: browserOffline() }), ...cloudWords('network', `its own site, ${location.host}`));
  });
}
