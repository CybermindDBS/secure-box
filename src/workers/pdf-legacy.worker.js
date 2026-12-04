// PDF.js's legacy worker, for browsers without the newest built-ins (see src/ui/viewer/pdf-support.js).
// A module's imports run in order, so the stand-ins are in place before PDF.js starts.
import './pdf-standins.js';
import 'pdfjs-dist/legacy/build/pdf.worker.min.mjs';
