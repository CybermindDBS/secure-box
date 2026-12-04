// PDF.js in every browser Secure Box runs in: which build each gets, the stand-ins the legacy build
// needs in browsers older than PDF.js's own, and both lists checked against the builds in
// node_modules (with the image decoders their workers import), so an upgrade of pdfjs-dist can't
// quietly break older browsers.
// Run with: npm test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { NEWEST_NEEDS, addStandIns, anySignal, runsNewestPdfJs, transferToFixedLength, withResolvers } from '../src/ui/viewer/pdf-support.js';

const pdfjs = (...files) => files.map((file) => readFileSync(new URL(`../node_modules/pdfjs-dist/${file}`, import.meta.url), 'utf8')).join('\n');
const lookUp = (scope, path) => path.split('.').reduce((at, key) => at?.[key], scope);

/** The image decoders (JBIG2 and CCITT fax, JPEG 2000) a worker imports by name, in the JavaScript form Secure Box ships. */
function decoders(worker) {
  const files = [...pdfjs(worker).matchAll(/_noWasmFilename = "([^"]+)"/g)].map(([, name]) => `wasm/${name}`);
  assert.ok(files.length > 0, `${worker} names no decoders`);
  return files;
}

/** PDF.js's own code, without the core-js copies the legacy build carries: those test for what they replace first. */
const ownCode = (code) => code.split(/^(?=;?\/\/ (?:MODULE: )?\.\/)/m).filter((part) => !/^;?\/\/ (?:MODULE: )?\.\/node_modules\//.test(part)).join('\n');

/** A page or worker that has exactly these built-ins. */
function scopeWith(paths) {
  const scope = {};
  for (const path of paths) {
    const keys = path.split('.');
    let at = scope;
    for (const key of keys.slice(0, -1)) at = at[key] ??= {};
    at[keys.at(-1)] = () => {};
  }
  return scope;
}

// Built-ins newer than Chrome 114 or Safari 17.0 that PDF.js may call: how a call looks in its code,
// the built-in, and the text that shows the legacy build carries its own copy (none: it doesn't).
const core = (name) => `core-js/modules/${name}.js`;
const NEWER = [
  ['Math.sumPrecise(', 'Math.sumPrecise', core('es.math.sum-precise')],
  ['.getOrInsertComputed(', 'Map.prototype.getOrInsertComputed', core('es.map.get-or-insert-computed')],
  ['.getOrInsert(', 'Map.prototype.getOrInsert', core('es.map.get-or-insert')],
  ['Promise.try(', 'Promise.try', core('es.promise.try')],
  ['Promise.withResolvers(', 'Promise.withResolvers', core('es.promise.with-resolvers')],
  ['URL.parse(', 'URL.parse', core('web.url.parse')],
  ['URL.canParse(', 'URL.canParse', core('web.url.can-parse')],
  ['Uint8Array.fromBase64(', 'Uint8Array.fromBase64', core('es.uint8-array.from-base64')],
  ['Uint8Array.fromHex(', 'Uint8Array.fromHex', core('es.uint8-array.from-hex')],
  ['.toBase64(', 'Uint8Array.prototype.toBase64', core('es.uint8-array.to-base64')],
  ['.toHex(', 'Uint8Array.prototype.toHex', core('es.uint8-array.to-hex')],
  ['.setFromBase64(', 'Uint8Array.prototype.setFromBase64', core('es.uint8-array.set-from-base64')],
  ['.setFromHex(', 'Uint8Array.prototype.setFromHex', core('es.uint8-array.set-from-hex')],
  ['.toArray()', 'Iterator.prototype.toArray', core('es.iterator.to-array')],
  ['Iterator.from(', 'Iterator.from', core('es.iterator.from')],
  ['Iterator.concat(', 'Iterator.concat', core('es.iterator.concat')],
  ['.union(', 'Set.prototype.union', core('es.set.union.v2')],
  ['.intersection(', 'Set.prototype.intersection', core('es.set.intersection.v2')],
  ['.difference(', 'Set.prototype.difference', core('es.set.difference.v2')],
  ['.symmetricDifference(', 'Set.prototype.symmetricDifference', core('es.set.symmetric-difference.v2')],
  ['.isSubsetOf(', 'Set.prototype.isSubsetOf', core('es.set.is-subset-of.v2')],
  ['.isSupersetOf(', 'Set.prototype.isSupersetOf', core('es.set.is-superset-of.v2')],
  ['.isDisjointFrom(', 'Set.prototype.isDisjointFrom', core('es.set.is-disjoint-from.v2')],
  ['Object.groupBy(', 'Object.groupBy', core('es.object.group-by')],
  ['Map.groupBy(', 'Map.groupBy', core('es.map.group-by')],
  ['Array.fromAsync(', 'Array.fromAsync', core('es.array.from-async')],
  ['.transferToFixedLength(', 'ArrayBuffer.prototype.transferToFixedLength', core('es.array-buffer.transfer-to-fixed-length')],
  ['.transfer(', 'ArrayBuffer.prototype.transfer', core('es.array-buffer.transfer')],
  ['RegExp.escape(', 'RegExp.escape', core('es.regexp.escape')],
  ['Error.isError(', 'Error.isError', core('es.error.is-error')],
  ['Math.f16round(', 'Math.f16round', core('es.math.f16round')],
  ['JSON.rawJSON(', 'JSON.rawJSON', core('es.json.raw-json')],
  ['DisposableStack', 'DisposableStack', core('es.disposable-stack.constructor')],
  ['AbortSignal.any(', 'AbortSignal.any', null],
  ['ReadableStream.from(', 'ReadableStream.from', null],
  ['.bytes()', 'Blob.prototype.bytes', 'Blob.prototype.bytes = async function'],
  ['.bytes()', 'Response.prototype.bytes', 'Response.prototype.bytes = async function'],
];

test('the newest PDF.js only where every built-in it needs is there', () => {
  assert.equal(runsNewestPdfJs(scopeWith(NEWEST_NEEDS)), true);
  for (const missing of NEWEST_NEEDS) assert.equal(runsNewestPdfJs(scopeWith(NEWEST_NEEDS.filter((path) => path !== missing))), false, missing);
  assert.equal(runsNewestPdfJs({}), false);
});

test('the check covers every newer built-in the newest build calls', () => {
  const code = ownCode(pdfjs('build/pdf.mjs', 'build/pdf.worker.mjs', ...decoders('build/pdf.worker.mjs')));
  assert.deepEqual(NEWER.filter(([call, path]) => code.includes(call) && !NEWEST_NEEDS.includes(path)).map(([, path]) => path), []);
});

test('the legacy build has the rest itself, or from the stand-ins', () => {
  const all = pdfjs('legacy/build/pdf.mjs', 'legacy/build/pdf.worker.mjs', ...decoders('legacy/build/pdf.worker.mjs'));
  const code = ownCode(all);
  const standIns = { Promise: function Promise() {}, AbortSignal: {}, ArrayBuffer: { prototype: {} } };
  addStandIns(standIns);
  const missing = NEWER.filter(([call, path, copy]) => code.includes(call) && !(copy && all.includes(copy)) && typeof lookUp(standIns, path) !== 'function');
  assert.deepEqual(missing.map(([, path]) => path), []);
});

test('Promise.withResolvers stand-in: a promise and the functions that settle it', async () => {
  const kept = withResolvers.call(Promise);
  kept.resolve('yes');
  assert.equal(await kept.promise, 'yes');
  const broken = withResolvers.call(Promise);
  broken.reject(new Error('no'));
  await assert.rejects(broken.promise, /no/);
  class Later extends Promise {}
  assert.ok(withResolvers.call(Later).promise instanceof Later);
});

test('AbortSignal.any stand-in: aborts with the first signal that does, as the real one', () => {
  for (const any of [anySignal, (signals) => AbortSignal.any(signals)]) {
    const first = new AbortController();
    const second = new AbortController();
    const either = any([first.signal, second.signal]);
    assert.equal(either.aborted, false);
    second.abort('second');
    assert.equal(either.aborted, true);
    assert.equal(either.reason, 'second');
    first.abort('first');
    assert.equal(either.reason, 'second');

    const already = any([new AbortController().signal, AbortSignal.abort('gone')]);
    assert.equal(already.aborted, true);
    assert.equal(already.reason, 'gone');

    const once = new AbortController();
    const fromIterator = any(new Set([once.signal]).values());
    once.abort('read once');
    assert.equal(fromIterator.reason, 'read once');
    assert.equal(any([]).aborted, false);
  }
});

test('ArrayBuffer transferToFixedLength stand-in: the bytes cut or padded, the old buffer emptied, as the real one', () => {
  const bytes = () => new Uint8Array([1, 2, 3, 4, 5]).buffer;
  for (const length of [undefined, 0, 3, 5, 8]) {
    const old = bytes();
    const moved = transferToFixedLength.call(old, length);
    assert.deepEqual([...new Uint8Array(moved)], [...new Uint8Array(bytes().transferToFixedLength(length))], `length ${length}`);
    assert.equal(old.byteLength, 0);
    assert.equal(old.detached, true);
    assert.equal(moved.resizable, false);
  }
  const growable = new ArrayBuffer(4, { maxByteLength: 16 });
  assert.equal(transferToFixedLength.call(growable).resizable, false);
  assert.throws(() => transferToFixedLength.call(bytes(), -1), RangeError);
});

test('stand-ins go only where a built-in is missing, not enumerable, as the real ones', () => {
  const ownAny = () => {};
  const scope = { Promise: function Promise() {}, AbortSignal: { any: ownAny }, ArrayBuffer: { prototype: {} } };
  addStandIns(scope);
  assert.equal(scope.Promise.withResolvers, withResolvers);
  assert.equal(scope.AbortSignal.any, ownAny);
  assert.equal(scope.ArrayBuffer.prototype.transferToFixedLength, transferToFixedLength);
  assert.deepEqual(Object.keys(scope.Promise), []);
  assert.deepEqual(Object.keys(scope.ArrayBuffer.prototype), []);

  const real = [Promise.withResolvers, AbortSignal.any, ArrayBuffer.prototype.transferToFixedLength];
  addStandIns();
  assert.deepEqual([Promise.withResolvers, AbortSignal.any, ArrayBuffer.prototype.transferToFixedLength], real);
});
