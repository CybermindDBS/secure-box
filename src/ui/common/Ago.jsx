import { useSyncExternalStore } from 'react';
import { relativeTime } from '../../session/io.js';

const looking = new Set();
let timer = 0;

/** Calls `look` once a minute (one timer for every age on the screen). */
function everyMinute(look) {
  looking.add(look);
  timer ||= setInterval(() => looking.forEach((each) => each()), 60_000);
  return () => {
    looking.delete(look);
    if (looking.size) return;
    clearInterval(timer);
    timer = 0;
  };
}

/** How long ago `at` was ("5 minutes ago"). It goes on counting while the page stays open. */
export function Ago({ at }) {
  return useSyncExternalStore(everyMinute, () => relativeTime(at));
}
