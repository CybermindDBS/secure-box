/**
 * PDF.js, set up for this page's rules: its worker starts through the Trusted Types policy, it
 * never evaluates code, and its fonts, character maps and image decoders come from Secure Box's
 * own address.
 * Browsers with every built-in its newest build calls get that build; older ones get its legacy
 * build, with stand-ins (pdf-support.js).
 */
import newestWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { loadPart } from '../../core/parts.js';
import { allowScript, trustedScriptUrl } from '../../core/trusted.js';
import legacyWorkerUrl from '../../workers/pdf-legacy.worker.js?worker&url';
import { addStandIns, runsNewestPdfJs } from './pdf-support.js';

// Decided once, before the stand-ins or the legacy build's own copies add anything to the page.
const newest = runsNewestPdfJs();
const workerUrl = newest ? newestWorkerUrl : legacyWorkerUrl;
allowScript(workerUrl);
let pdfjs = null;
let port = null;

// Locking: the worker stops at once, with the PDF it was reading.
window.addEventListener('secure-box:locking', () => {
  port?.terminate();
  port = null;
});

async function loadPdfJs() {
  if (newest) return loadPart(() => import('pdfjs-dist'));
  addStandIns();
  return loadPart(() => import('pdfjs-dist/legacy/build/pdf.mjs'));
}

export async function openPdf(bytes) {
  pdfjs ??= await loadPdfJs();
  port ??= new Worker(trustedScriptUrl(workerUrl), { type: 'module', name: 'pdf' });
  pdfjs.GlobalWorkerOptions.workerPort = port;
  const base = new URL('assets/pdfjs/', document.baseURI).href;
  return pdfjs.getDocument({
    data: new Uint8Array(bytes.slice(0)),
    isEvalSupported: false,
    enableXfa: false,
    useSystemFonts: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    // Decoders for JBIG2 and CCITT fax images (black-and-white scans) and JPEG 2000 ones, in their
    // JavaScript form: WebAssembly would need 'wasm-unsafe-eval' in the worker's CSP. With every
    // address given, PDF.js's worker fetches what it needs itself (its CSP allows connect-src 'self').
    wasmUrl: `${base}wasm/`,
    useWasm: false,
  }).promise;
}
