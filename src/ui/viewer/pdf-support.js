/*
 * Which PDF.js build a browser can run, and the stand-ins its legacy build needs.
 *
 * PDF.js comes in two builds of the same version. The newest build calls the newest built-ins
 * without checking for them first (Map's getOrInsertComputed came in Chrome 145, Math.sumPrecise
 * in Chrome 147). The legacy build brings its own copies of most of these, but only back to the
 * browsers PDF.js itself supports (Chrome 125, Safari 18), while Secure Box runs from Chrome 114
 * and Safari 17. So browsers with everything get the newest build. Others get the legacy build,
 * plus the three built-ins below where the browser lacks them.
 *
 * After upgrading pdfjs-dist, run the tests: tests/pdf-support.test.mjs checks both lists against
 * the new builds.
 */

// Built-ins the newest build calls that Chrome 114 or Safari 17.0 doesn't have.
export const NEWEST_NEEDS = [
  'Math.sumPrecise',
  'Map.prototype.getOrInsert',
  'Map.prototype.getOrInsertComputed',
  'WeakMap.prototype.getOrInsertComputed',
  'Promise.try',
  'Promise.withResolvers',
  'URL.parse',
  'Uint8Array.fromBase64',
  'Uint8Array.prototype.toBase64',
  'Uint8Array.prototype.toHex',
  'Iterator.prototype.toArray',
  'Set.prototype.intersection',
  'AbortSignal.any',
  'Blob.prototype.bytes',
  'Response.prototype.bytes',
  'ArrayBuffer.prototype.transferToFixedLength',
];

/** Whether this page or worker has every built-in the newest build of PDF.js calls. */
export function runsNewestPdfJs(scope = globalThis) {
  return NEWEST_NEEDS.every((path) => typeof path.split('.').reduce((at, key) => at?.[key], scope) === 'function');
}

/** Promise.withResolvers (Chrome 119, Safari 17.4): a new promise and the functions that settle it. */
export function withResolvers() {
  let resolve;
  let reject;
  const promise = new this((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** AbortSignal.any (Chrome 116, Safari 17.4): a signal that aborts when the first of these does, for the same reason. */
export function anySignal(signals) {
  const list = [...signals];
  const controller = new AbortController();
  const aborted = list.find((signal) => signal.aborted);
  if (aborted) {
    controller.abort(aborted.reason);
    return controller.signal;
  }
  // The combined signal's own abort removes every listener, so none outlives it.
  for (const signal of list) signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true, signal: controller.signal });
  return controller.signal;
}

/**
 * ArrayBuffer.prototype.transferToFixedLength (Chrome 114, Safari 17.4): this buffer's bytes in a
 * new buffer of the given length, cut short or padded with zeros. This buffer is left empty
 * (detached), as the real method leaves it.
 */
export function transferToFixedLength(newLength = this.byteLength) {
  const length = Math.trunc(Number(newLength)) || 0;
  if (length < 0 || length > Number.MAX_SAFE_INTEGER) throw new RangeError('Invalid array buffer length');
  const buffer = new ArrayBuffer(length);
  new Uint8Array(buffer).set(new Uint8Array(this, 0, Math.min(length, this.byteLength)));
  structuredClone(this, { transfer: [this] });
  return buffer;
}

/** Adds the stand-ins this page or worker lacks, as the real ones are: not enumerable. */
export function addStandIns(scope = globalThis) {
  const add = (target, name, value) => {
    if (target && typeof target[name] !== 'function') Object.defineProperty(target, name, { value, writable: true, configurable: true });
  };
  add(scope.Promise, 'withResolvers', withResolvers);
  add(scope.AbortSignal, 'any', anySignal);
  add(scope.ArrayBuffer?.prototype, 'transferToFixedLength', transferToFixedLength);
}
