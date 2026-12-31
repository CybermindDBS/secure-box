/*
 * Random-access decryption of the Secure Box file format ("SECBOXF1", see fileformat.js),
 * for the service worker. Classic script (loaded with importScripts) that also works as an
 * ES module in Node for tests. Defines globalThis.UniboxStream.
 */
(function (global) {
  'use strict';
  var TAG = 16;
  var HEADER = 35;
  var MAGIC = 'SECBOXF1';

  function padme(length) {
    var L = Math.max(length, 256);
    var E = Math.floor(Math.log2(L));
    var S = Math.floor(Math.log2(E)) + 1;
    var step = Math.pow(2, E - S);
    return Math.ceil(L / step) * step;
  }

  function plan(entry) {
    var chunk = entry.chunk;
    var padded = padme(entry.size);
    var contentChunks = Math.max(1, Math.ceil(padded / chunk));
    var thumbChunks = entry.thumbBytes ? Math.max(1, Math.ceil(entry.thumbBytes / chunk)) : 0;
    var thumbEncrypted = entry.thumbBytes ? entry.thumbBytes + thumbChunks * TAG : 0;
    return {
      chunk: chunk,
      padded: padded,
      contentChunks: contentChunks,
      thumbChunks: thumbChunks,
      contentStart: HEADER + thumbEncrypted,
      total: HEADER + thumbEncrypted + padded + contentChunks * TAG,
    };
  }

  /** Encrypted byte span [start, end] (inclusive) holding plaintext bytes [from, to]. */
  function span(p, from, to) {
    var first = Math.floor(from / p.chunk);
    var last = Math.floor(to / p.chunk);
    var lastPlain = Math.min(p.chunk, p.padded - last * p.chunk);
    return {
      first: first,
      last: last,
      start: p.contentStart + first * (p.chunk + TAG),
      end: p.contentStart + last * (p.chunk + TAG) + lastPlain + TAG - 1,
    };
  }

  function chunkLength(p, index) {
    return Math.min(p.chunk, p.padded - index * p.chunk) + TAG;
  }

  function nonce(prefix, index, flag) {
    var n = new Uint8Array(12);
    n.set(prefix, 0);
    new DataView(n.buffer).setUint32(7, index);
    n[11] = flag;
    return n;
  }

  function uuidBytes(id) {
    var hex = String(id).replace(/-/g, '');
    var out = new Uint8Array(16);
    for (var i = 0; i < 16; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }

  var REPLACED = 'This file’s encrypted copy was replaced by something else, so it can’t be opened.';

  /** What's wrong with an encrypted copy itself: asking for it again doesn't help. */
  function damaged(text) {
    var err = new Error(text);
    err.damaged = true;
    return err;
  }

  /** A copy with nothing in it after `at` bytes, though its record says there's more (`ended`). */
  function cutShort(at) {
    var err = damaged('This file’s encrypted copy is incomplete: it was cut short.');
    err.ended = at;
    return err;
  }

  /** Checks the 35-byte header against the vault record and returns the nonce prefix. */
  function checkHeader(header, entry) {
    if (String.fromCharCode.apply(null, Array.prototype.slice.call(header, 0, 8)) !== MAGIC) throw damaged(REPLACED);
    if (new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(8) !== entry.chunk) throw damaged(REPLACED);
    var id = uuidBytes(entry.id);
    for (var j = 0; j < 16; j++) if (header[19 + j] !== id[j]) throw damaged(REPLACED);
    return header.slice(12, 19);
  }

  // base64url (RFC 4648 §5): each character's value, or -1.
  var BASE64URL = new Int8Array(128).fill(-1);
  for (var c = 0; c < 64; c++) BASE64URL['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.charCodeAt(c)] = c;

  /**
   * Decodes base64url (RFC 4648 §5; padding optional, encoding canonical) straight into bytes.
   * A key goes through no regular expression and no string copy: V8 keeps the last string a
   * regular expression matched (RegExp.input), and a string can't be wiped.
   */
  function base64UrlToBytes(text) {
    var length = text.length;
    while (length && text.charCodeAt(length - 1) === 61) length--; // '='
    if (length % 4 === 1 || text.length - length > 2) throw new Error('Not base64url.');
    var out = new Uint8Array((length * 3) >> 2);
    var bits = 0;
    var count = 0;
    var at = 0;
    for (var i = 0; i < length; i++) {
      var code = text.charCodeAt(i);
      var value = code < 128 ? BASE64URL[code] : -1;
      if (value < 0) throw new Error('Not base64url.');
      bits = ((bits << 6) | value) & 0xfff;
      count += 6;
      if (count >= 8) {
        count -= 8;
        out[at++] = (bits >> count) & 0xff;
      }
    }
    var stray = bits & ((1 << count) - 1); // bits past the last byte: 0 in a canonical encoding
    bits = 0;
    if (stray) {
      out.fill(0);
      throw new Error('Not base64url.');
    }
    return out;
  }

  function importKey(entry) {
    // WebCrypto copies the key when it's imported: the decoded bytes are wiped right after.
    var raw = base64UrlToBytes(entry.key);
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt']).finally(function () {
      raw.fill(0);
    });
  }

  function decryptChunk(key, prefix, index, flag, header, sealed) {
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce(prefix, index, flag), additionalData: header }, key, sealed).then(
      function (plain) {
        return new Uint8Array(plain);
      },
      function () {
        throw damaged('This file failed its integrity check: its encrypted copy is damaged or was tampered with.');
      },
    );
  }

  /** Pulls exact byte counts out of a ReadableStream. `total`: how many bytes came out of it so far. */
  function Reader(stream) {
    this.reader = stream.getReader();
    this.chunks = [];
    this.length = 0;
    this.total = 0;
  }
  Reader.prototype.read = async function (n) {
    while (this.length < n) {
      var r = await this.reader.read();
      if (r.done) throw cutShort(this.total);
      if (r.value && r.value.length) {
        this.chunks.push(r.value);
        this.length += r.value.length;
        this.total += r.value.length;
      }
    }
    var out = new Uint8Array(n);
    var offset = 0;
    while (offset < n) {
      var head = this.chunks[0];
      var take = Math.min(head.length, n - offset);
      out.set(head.subarray(0, take), offset);
      offset += take;
      if (take === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
    }
    this.length -= n;
    return out;
  };
  Reader.prototype.cancel = function () {
    try {
      var done = this.reader.cancel();
      if (done && done.catch) done.catch(function () {});
    } catch (e) {
      /* ignore */
    }
  };

  global.UniboxStream = {
    HEADER: HEADER,
    TAG: TAG,
    padme: padme,
    plan: plan,
    span: span,
    chunkLength: chunkLength,
    nonce: nonce,
    checkHeader: checkHeader,
    base64UrlToBytes: base64UrlToBytes,
    importKey: importKey,
    decryptChunk: decryptChunk,
    cutShort: cutShort,
    Reader: Reader,
  };
})(typeof self !== 'undefined' ? self : globalThis);
