import { useEffect, useRef, useState } from 'react';
import { loadPart } from '../../core/parts.js';
import { Spinner } from '../common/Icon.jsx';

// What PDF.js's own errors mean, by their names.
const REASONS = {
  PasswordException: 'It’s protected with a password of its own. Download it to open it in another app.',
  InvalidPDFException: 'It’s damaged, or it isn’t a PDF.',
};

/**
 * PDFs where the browser can't show them inside a page (Chrome on Android; an iPhone shows only
 * the first page): drawn page by page with PDF.js, loaded only then (#5). Its worker is started
 * through the page's Trusted Types policy, and it never evaluates code. Only the pages near what's
 * on screen are kept drawn: each takes several megabytes, more than a phone has for a long PDF.
 * `onFailed(err)`: it can't be shown; its message says why.
 */
export function PdfView({ bytes, name, onFailed }) {
  const host = useRef(null);
  const [status, setStatus] = useState('Opening…');
  useEffect(() => {
    let cancelled = false;
    let doc = null;
    let observer = null;
    (async () => {
      const { openPdf } = await loadPart(() => import('./pdf.js'));
      if (cancelled) return;
      doc = await openPdf(bytes);
      if (cancelled) return void doc.destroy?.(); // closed while it was opening
      setStatus('');
      const width = () => Math.min(host.current.clientWidth - 24, 1100);
      // Pages are drawn as they come near, and let go again once they're far.
      const drawing = new Map(); // the page's element -> its drawing, under way or done
      observer = new IntersectionObserver(
        (entries) => {
          for (const { target, isIntersecting } of entries) {
            if (isIntersecting === drawing.has(target)) continue;
            if (isIntersecting) {
              const work = { stopped: false, stop: null };
              drawing.set(target, work);
              drawPage(Number(target.dataset.page), target, work).catch((err) => !work.stopped && console.warn('PDF page:', err));
            } else {
              const work = drawing.get(target);
              drawing.delete(target);
              work.stopped = true;
              work.stop?.();
              const canvas = target.firstElementChild;
              if (canvas) canvas.width = canvas.height = 0; // its memory goes now, not whenever the browser gets to it
              target.replaceChildren();
            }
          }
        },
        { root: host.current, rootMargin: '1200px 0px' },
      );
      const first = await doc.getPage(1);
      const base = first.getViewport({ scale: 1 });
      for (let n = 1; n <= doc.numPages; n++) {
        const page = document.createElement('div');
        page.className = 'pdf-page';
        page.dataset.page = String(n);
        page.style.aspectRatio = `${base.width} / ${base.height}`;
        page.style.width = `${width()}px`;
        host.current.append(page);
        observer.observe(page);
      }
      async function drawPage(n, holder, work) {
        const page = await doc.getPage(n);
        if (work.stopped) return;
        const viewport = page.getViewport({ scale: 1 });
        const scale = (width() / viewport.width) * Math.min(2, window.devicePixelRatio || 1);
        const scaled = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(scaled.width);
        canvas.height = Math.floor(scaled.height);
        canvas.setAttribute('aria-label', `Page ${n}`);
        holder.style.aspectRatio = `${viewport.width} / ${viewport.height}`;
        holder.replaceChildren(canvas);
        const render = page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport: scaled });
        work.stop = () => render.cancel();
        await render.promise;
        page.cleanup();
      }
    })().catch((err) => {
      if (cancelled) return;
      console.warn('PDF:', err);
      onFailed(REASONS[err?.name] ? new Error(REASONS[err.name]) : err);
    });
    return () => {
      cancelled = true;
      observer?.disconnect();
      doc?.destroy?.();
    };
  }, [bytes, onFailed]);
  return (
    <div className="pdf-view" ref={host} aria-label={name}>
      {status ? (
        <div className="viewer-loading">
          <Spinner />
          <span>{status}</span>
        </div>
      ) : null}
    </div>
  );
}
