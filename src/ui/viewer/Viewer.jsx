import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { canThumbnail, extOf, formatBytes, kindOf, typeLabel, viewerFor, TEXT_SNIFF_LIMIT } from '../../core/filetypes.js';
import { looksLikeText } from '../../core/readers.js';
import { askWorker, whenStopped, whyStopped } from '../../core/stream.js';
import { modalClosed, modalOpened, modals, toast } from '../../session/bridge.js';
import { connected, driveFresh, ensureDrive, reconnectAfterRefusal } from '../../session/cloud.js';
import { tellFailed, waitsOut } from '../../session/explain.js';
import { KIND_ICON, copyGone, deleteEntries, download, fetchBytes, fetchRange, fileForSharing, files, folderPath, isMissingCopy, missingCopyText, moveEntries, noteCopy, releaseUrls, renameEntry, sourceUrl } from '../../session/files.js';
import { formatDate } from '../../session/io.js';
import { companyName } from '../../session/places.js';
import { pref, setPref } from '../../session/prefs.js';
import { canEditText, textStyle } from '../../core/textfile.js';
import { closeViewer, dropFromViewer, leaveEditing, requestCloseViewer, requestStepViewer, startEditing, toggleViewerInfo, viewerStore } from '../../session/viewer.js';
import { runTask } from '../../workers/pool.js';
import { Icon, Spinner } from '../common/Icon.jsx';
import { Menu, MenuItem } from '../common/Menu.jsx';
import { useNarrow, useSession, useStore } from '../hooks.js';
import { run } from '../run.js';
import { DocumentView } from './DocumentView.jsx';
import { TextEditor } from './TextEditor.jsx';
import { PdfView } from './PdfView.jsx';

const SWIPE_DISTANCE = 60; // px a finger must travel sideways to change file
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// iPhones show only a PDF's first page inside a page, Android Chrome none: PDF.js there.
const nativePdf = () => navigator.pdfViewerEnabled !== false && !isIOS();
const canShareFiles = () => typeof navigator.share === 'function' && typeof navigator.canShare === 'function';

// ---------------------------------------------------------------------------
// Photos: fit, zoom, rotate, pan; on touch, pinch, double-tap and swipe
// ---------------------------------------------------------------------------
/** `onZoom('Fit' | '120%')`: what the photo is shown at now, for the figure in the bar. */
function ImageStage({ file, url, control, onZoom, onSwipe, onMissing, onFailed, onRetry }) {
  const wrapRef = useRef(null);
  const imgRef = useRef(null);
  const view = useRef({ zoom: 1, rotate: 0, fit: true, fitZoom: 1, touchZoomAt: -Infinity });

  const apply = useCallback(() => {
    const img = imgRef.current;
    const wrap = wrapRef.current;
    if (!img || !wrap) return;
    const v = view.current;
    const turned = v.rotate % 180 !== 0;
    wrap.classList.toggle('is-fit', v.fit);
    if (v.fit) {
      img.style.removeProperty('width');
      img.style.setProperty('--max-w', turned ? `${wrap.clientHeight - 32}px` : '100%');
      img.style.setProperty('--max-h', turned ? `${wrap.clientWidth - 32}px` : '100%');
      if (img.clientWidth && img.naturalWidth) v.fitZoom = img.clientWidth / img.naturalWidth;
    } else img.style.width = `${Math.round(img.naturalWidth * v.zoom)}px`;
    img.style.transform = `rotate(${v.rotate}deg)`;
    onZoom(v.fit ? 'Fit' : `${Math.round(v.zoom * 100)}%`);
  }, [onZoom]);

  const currentZoom = () => (view.current.fit ? imgRef.current.clientWidth / (imgRef.current.naturalWidth || 1) : view.current.zoom);
  const zoomAt = (zoom, x, y, anchor = null) => {
    const img = imgRef.current;
    const wrap = wrapRef.current;
    const before = img.getBoundingClientRect();
    const fx = anchor ? anchor.fx : (x - before.left) / (before.width || 1);
    const fy = anchor ? anchor.fy : (y - before.top) / (before.height || 1);
    view.current.fit = false;
    view.current.zoom = Math.min(8, Math.max(view.current.fitZoom * 0.5, zoom));
    apply();
    const after = img.getBoundingClientRect();
    wrap.scrollLeft += after.left + fx * after.width - x;
    wrap.scrollTop += after.top + fy * after.height - y;
  };
  const fit = () => {
    view.current.fit = true;
    view.current.zoom = 1;
    apply();
  };

  // The bar's zoom buttons and the keyboard drive this photo.
  useLayoutEffect(() => {
    control.current = {
      zoomBy(factor) {
        view.current.zoom = Math.min(8, Math.max(0.05, currentZoom() * factor));
        view.current.fit = false;
        apply();
      },
      toggleFit() {
        view.current.fit = !view.current.fit;
        view.current.zoom = 1;
        apply();
      },
      fit,
      rotate() {
        view.current.rotate = (view.current.rotate + 90) % 360;
        apply();
      },
    };
    return () => {
      control.current = null;
    };
  });

  useEffect(() => {
    const onResize = () => view.current.fit && apply();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [apply]);

  // Touch: pinch to zoom, double-tap to zoom in or back to fit, drag to pan a zoomed photo, swipe a
  // fitted photo left/right for the next/previous file. Mouse: drag to pan, Ctrl+wheel to zoom.
  useEffect(() => {
    const wrap = wrapRef.current;
    const points = new Map();
    let gesture = null;
    let lastTap = null;
    const drag = (id, x, y, t, touch) => ({ type: 'drag', id, x, y, t, touch, left: wrap.scrollLeft, top: wrap.scrollTop, moved: false, swipe: false, noSwipe: false });
    const pinchState = () => {
      const [a, b] = points.values();
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) || 1 };
    };
    const springBack = (img) => {
      img.style.transition = 'translate 0.2s ease-out, transform 0.2s';
      img.style.removeProperty('translate');
      setTimeout(() => img.style.removeProperty('transition'), 250);
    };
    const down = (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      try {
        wrap.setPointerCapture(event.pointerId);
      } catch {
        /* the pointer is already gone */
      }
      points.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (points.size === 2) {
        imgRef.current.style.removeProperty('translate');
        lastTap = null;
        const m = pinchState();
        const r = imgRef.current.getBoundingClientRect();
        gesture = { type: 'pinch', d: m.d, zoom: currentZoom(), fx: (m.x - r.left) / (r.width || 1), fy: (m.y - r.top) / (r.height || 1) };
      } else if (points.size === 1) gesture = drag(event.pointerId, event.clientX, event.clientY, event.timeStamp, event.pointerType !== 'mouse');
    };
    const move = (event) => {
      const point = points.get(event.pointerId);
      if (!point || !gesture) return;
      point.x = event.clientX;
      point.y = event.clientY;
      if (gesture.type === 'pinch') {
        if (points.size < 2) return;
        const m = pinchState();
        zoomAt(gesture.zoom * (m.d / gesture.d), m.x, m.y, gesture);
        return;
      }
      if (event.pointerId !== gesture.id) return;
      const dx = event.clientX - gesture.x;
      const dy = event.clientY - gesture.y;
      if (!gesture.moved && Math.hypot(dx, dy) > 8) gesture.moved = true;
      if (!view.current.fit) {
        wrap.scrollLeft = gesture.left - dx;
        wrap.scrollTop = gesture.top - dy;
      } else if (gesture.touch && gesture.moved && !gesture.noSwipe && (gesture.swipe || Math.abs(dx) > Math.abs(dy))) {
        gesture.swipe = true;
        imgRef.current.style.translate = `${dx}px 0`;
      }
    };
    const tapped = (event) => {
      if (lastTap && event.timeStamp - lastTap.t < 320 && Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < 30) {
        lastTap = null;
        view.current.touchZoomAt = performance.now();
        if (view.current.fit) zoomAt(view.current.fitZoom * 2.5, event.clientX, event.clientY);
        else fit();
      } else lastTap = { t: event.timeStamp, x: event.clientX, y: event.clientY };
    };
    const finish = (event) => {
      if (!points.delete(event.pointerId) || !gesture) return;
      if (gesture.type === 'pinch') {
        if (points.size === 1) {
          const [[id, p]] = points;
          gesture = { ...drag(id, p.x, p.y, event.timeStamp, true), moved: true, noSwipe: true };
        } else if (!points.size) gesture = null;
        if (!view.current.fit && view.current.zoom <= view.current.fitZoom * 1.02) fit();
        return;
      }
      if (event.pointerId !== gesture.id) return;
      const g = gesture;
      gesture = null;
      if (g.swipe) {
        const dx = event.clientX - g.x;
        const flick = Math.abs(dx) > 30 && Math.abs(dx) / Math.max(1, event.timeStamp - g.t) > 0.5;
        if (event.type === 'pointerup' && (Math.abs(dx) > SWIPE_DISTANCE || flick) && onSwipe(dx < 0 ? 1 : -1)) return;
        springBack(imgRef.current);
        return;
      }
      if (g.touch && !g.moved && event.type === 'pointerup') tapped(event);
    };
    const wheel = (event) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      control.current?.zoomBy(event.deltaY < 0 ? 1.15 : 1 / 1.15);
    };
    wrap.addEventListener('pointerdown', down);
    wrap.addEventListener('pointermove', move);
    wrap.addEventListener('pointerup', finish);
    wrap.addEventListener('pointercancel', finish);
    wrap.addEventListener('wheel', wheel, { passive: false });
    return () => {
      wrap.removeEventListener('pointerdown', down);
      wrap.removeEventListener('pointermove', move);
      wrap.removeEventListener('pointerup', finish);
      wrap.removeEventListener('pointercancel', finish);
      wrap.removeEventListener('wheel', wheel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  return (
    <div ref={wrapRef} className="viewer-image is-fit">
      <img
        ref={imgRef}
        src={url}
        alt={file.name}
        draggable="false"
        decoding="async"
        onLoad={apply}
        onError={async (e) => {
          // Not a broken picture: its encrypted copy went missing since the vault opened, it
          // couldn't be read (the cloud failing, say), or this browser can't show its kind.
          const { text, missing, status, again } = await readProblem(e.currentTarget.currentSrc || url);
          if (again) return onRetry();
          if (missing) return onMissing();
          const ext = extOf(file.name);
          const why = SHOWN.has(ext) ? 'It seems to be damaged. Download it to try another app.' : `This browser can’t show ${ext ? `.${ext}` : 'this kind of'} pictures. Download it to see it in another app.`;
          onFailed(Object.assign(new Error(text || why), { status: text ? status : 0 }));
        }}
        onDoubleClick={() => {
          // Touch double-taps are handled above; skip the dblclick some browsers add.
          if (performance.now() - view.current.touchZoomAt < 700) return;
          control.current?.toggleFit();
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// What the stage shows for each kind of file
// ---------------------------------------------------------------------------
function Message({ file, title, text, children }) {
  const kind = kindOf(file);
  return (
    <div className="viewer-message">
      <span className={`file-art kind-${kind} art-xl`}>
        <Icon name={KIND_ICON[kind]} size={44} />
      </span>
      <p className="empty-title">{title}</p>
      {text ? <p>{text}</p> : null}
      <div className="viewer-message-actions">{children}</div>
    </div>
  );
}

/**
 * The file's encrypted copy isn't where the vault is (deleted outside Secure Box, say): put it
 * back and try again, or take the file off the vault's list.
 */
function MissingCopy({ file, onRetry }) {
  return (
    <Message file={file} title="This file’s encrypted copy is missing" text={missingCopyText()}>
      <button type="button" className="btn btn-ghost btn-sm" onClick={onRetry}>
        <Icon name="refresh" size={16} />
        <span>Try again</span>
      </button>
      <button type="button" className="btn btn-danger btn-sm" onClick={() => run(() => deleteEntries([], [file.id]))}>
        <Icon name="trash" size={16} />
        <span>Remove from vault</span>
      </button>
    </Message>
  );
}

/** "Open in another app" on phones: the decrypted file, handed to an app that can play it (#5). */
function ShareButton({ file, primary = false }) {
  const [ready, setReady] = useState(null);
  const [busy, setBusy] = useState(false);
  if (!canShareFiles() || file.size > 300 * 1024 * 1024) return null;
  const share = async () => {
    if (ready) {
      await navigator.share({ files: [ready], title: file.name }).catch((err) => err.name === 'AbortError' || toast(`Couldn’t open “${file.name}” in another app`, 'error', { detail: 'Try again, or download it and open it there.' }));
      return;
    }
    setBusy(true);
    try {
      const prepared = await connected(() => fileForSharing(file));
      if (!navigator.canShare({ files: [prepared] })) throw new Error('This browser can’t hand this kind of file to another app.');
      // Decrypting took a moment: sharing needs a fresh tap.
      setReady(prepared);
    } catch (err) {
      if (err?.code !== 'cancelled') tellFailed(`open “${file.name}” in another app`, err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className={`btn ${primary ? 'btn-primary' : 'btn-ghost'} btn-sm${busy ? ' is-busy' : ''}`} disabled={busy} onClick={() => run(share)}>
      <span className="btn-spinner" aria-hidden="true" />
      <Icon name="openWith" size={16} />
      <span>{ready ? 'Ready: open in another app' : 'Open in another app'}</span>
    </button>
  );
}

const TryAgainButton = ({ onClick }) => (
  <button type="button" className="btn btn-primary btn-sm" onClick={onClick}>
    <Icon name="refresh" size={16} />
    <span>Try again</span>
  </button>
);

/** What a file is called in “Can’t show this … right now”. */
const nounOf = (file) => ({ image: 'photo', video: 'video', audio: 'audio file', pdf: 'PDF' })[viewerFor(file)] || 'file';

/** The access to the cloud is over (it ran out, or the cloud ended it), or Reconnect was turned down ("Not now"). */
const signedOut = (err) => err?.status === 401 || err?.code === 'expired' || err?.code === 'cancelled';

/**
 * Something couldn't be read or shown: `err` says why. A sign-in that ran out offers Reconnect,
 * and then reads the file again; a failure that passes (the cloud busy, no connection), Try again
 * first; anything else, Download.
 */
function Failed({ file, err, onRetry, title = '' }) {
  if (signedOut(err)) {
    return (
      <Message file={file} title={`Your ${companyName()} access has ended`} text="Reconnect to keep viewing your files.">
        <button type="button" className="btn btn-primary btn-sm" onClick={() => run(async () => reconnectAfterRefusal().then(onRetry))}>
          <Icon name="refresh" size={16} />
          <span>Reconnect</span>
        </button>
      </Message>
    );
  }
  const passing = waitsOut(err) || err?.code === 'permission'; // Try again asks for the folder again (ensureDrive)
  return (
    <Message file={file} title={title || `Can’t show this ${nounOf(file)}${passing ? ' right now' : ''}`} text={err?.message || 'Something went wrong while decrypting it.'}>
      {passing && onRetry ? <TryAgainButton onClick={onRetry} /> : null}
      <DownloadButton file={file} primary={!(passing && onRetry)} />
    </Message>
  );
}

const DownloadButton = ({ file, primary = true }) => (
  <button type="button" className={`btn ${primary ? 'btn-primary' : 'btn-ghost'} btn-sm`} onClick={() => run(download, file)}>
    <Icon name="download" size={16} />
    <span>Download</span>
  </button>
);

/**
 * Why the first byte of a streamed file can't be read: { text } ('' if it can), and `missing`
 * when its encrypted copy isn't where the vault is.
 */
async function readProblem(src) {
  if (!src || src.startsWith('blob:')) return { text: '' };
  try {
    let again = false; // the worker is back: it can be opened now
    const res = await askWorker(src, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' }, () => (again = true));
    const text = await res.text();
    if (!res.ok) return { text: text.slice(0, 300) || `The file couldn’t be read (${res.status}).`, missing: res.status === 404, status: res.status };
    const stop = await whyStopped(src); // its start can be read, but not all of it
    return stop ? { text: stop.why, missing: stop.status === 404, status: stop.status } : { text: '', again };
  } catch (err) {
    return { text: err?.message || 'The file couldn’t be read.', status: 503 };
  }
}

// Pictures every browser Secure Box runs in can show.
const SHOWN = new Set(['jpg', 'jpeg', 'jfif', 'png', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico']);

// Containers whose sound is often in a format browsers don't play (AC-3, DTS…).
const ODD_SOUND = new Set(['mkv', 'avi', 'mov', 'wmv', 'ts', 'm2ts', 'mpg', 'mpeg']);

/** `stoppedAt`: a ref with the second it stopped at when it couldn't be read any further: it goes on from there. */
function MediaStage({ file, url, tag, stoppedAt, onMissing, onFailed, onRetry }) {
  const ref = useRef(null);
  const [problem, setProblem] = useState(null); // { title, text }
  const [silent, setSilent] = useState(false);
  // It plays as soon as it can. With `autoplay` alone, a browser on a computer first waits until it
  // expects to get through without a pause: a big video then stays on its loading ring until you
  // press Play. Where it may only play after a click (Safari), its Play button is there.
  useEffect(() => {
    const media = ref.current;
    if (!media) return undefined;
    media.play().catch(() => {});
    return () => {
      media.pause();
      media.removeAttribute('src');
      media.load();
    };
  }, [url, tag]);
  // Apart from the above: a sync gives the same file a new record, and the video plays on.
  useEffect(() => {
    const media = ref.current;
    if (!media) return undefined;
    let timer = 0;
    const goOn = () => {
      if (stoppedAt.current > 1) media.currentTime = stoppedAt.current;
      stoppedAt.current = 0;
    };
    const onError = async () => {
      stoppedAt.current = media.currentTime;
      const broke = media.error?.code === 2; // MEDIA_ERR_NETWORK: it couldn't be read on, so it isn't its format
      const { text: read, missing, status, again } = await readProblem(media.currentSrc || media.src);
      if (again) return onRetry();
      if (missing) return onMissing();
      if (status === 401 || (!read && !driveFresh(30_000))) return onFailed(Object.assign(new Error(read), { status: 401 }));
      const ext = extOf(file.name);
      const passing = waitsOut({ status }) || (broke && !read);
      // Of a kind it plays, it may still not know the format inside (a phone's HEVC video, say).
      const why = media.canPlayType(file.type || '') ? 'It’s in a format this browser doesn’t play, or it’s damaged.' : `This browser doesn’t play ${ext ? `.${ext}` : 'this kind of'} ${tag} files.`;
      setProblem(
        read || broke
          ? { title: `Can’t play this file${passing ? ' right now' : ''}`, text: read || 'It couldn’t be read any further. Try again.', passing }
          : { title: `Can’t play this ${tag}`, text: `${why} Download it${canShareFiles() ? ', or open it in another app,' : ''} to play it there.` },
      );
    };
    // Plays, but no sound comes out: the sound may be in a format the browser can't play.
    const onPlaying = () => {
      clearTimeout(timer);
      if (tag !== 'video' || !ODD_SOUND.has(extOf(file.name))) return;
      timer = setTimeout(() => {
        if (!media.paused && media.webkitAudioDecodedByteCount === 0) setSilent(true);
      }, 3000);
    };
    if (media.readyState > 0) goOn();
    else media.addEventListener('loadedmetadata', goOn, { once: true });
    media.addEventListener('error', onError);
    media.addEventListener('playing', onPlaying);
    return () => {
      clearTimeout(timer);
      media.removeEventListener('loadedmetadata', goOn);
      media.removeEventListener('error', onError);
      media.removeEventListener('playing', onPlaying);
    };
  }, [file, url, tag]);
  if (problem) {
    return (
      <Message file={file} title={problem.title} text={problem.text}>
        {problem.passing && onRetry ? <TryAgainButton onClick={onRetry} /> : null}
        <DownloadButton file={file} primary={!(problem.passing && onRetry)} />
        <ShareButton file={file} />
      </Message>
    );
  }
  if (tag === 'audio') {
    return (
      <div className="viewer-audio">
        <span className="file-art kind-audio art-xl">
          <Icon name="audio" size={52} />
        </span>
        <p className="viewer-audio-name">{file.name}</p>
        {/* biome-ignore lint/a11y/useMediaCaption: the user's own recordings have no captions */}
        <audio ref={ref} src={url} controls autoPlay preload="metadata" />
      </div>
    );
  }
  return (
    <div className="viewer-video">
      {/* biome-ignore lint/a11y/useMediaCaption: the user's own videos have no captions */}
      <video ref={ref} src={url} controls autoPlay playsInline preload="metadata" />
      {silent ? (
        <p className="viewer-hint" role="status">
          No sound? This video’s sound may be in a format this browser doesn’t play. Download it{canShareFiles() ? ' or open it in another app' : ''} to hear it.
        </p>
      ) : null}
    </div>
  );
}

function DocStage({ file, kind, note, onMissing, onRetry }) {
  const [doc, setDoc] = useState(null);
  const [mono, setMono] = useState(pref('textMono') || kind === 'code');
  const textual = kind === 'text' || kind === 'code';
  const editable = textual && canEditText(file);
  const bytesHere = useRef(null); // the decrypted text, kept for Edit
  useEffect(() => {
    let alive = true;
    (async () => {
      const bytes = await fetchBytes(file);
      if (editable && alive) bytesHere.current = bytes;
      // Parsing a big document is work: it happens off the page, in a worker (#21).
      const parsed = await runTask('parseDocument', { kind, buffer: bytes, mono });
      if (alive) setDoc(parsed);
    })().catch((err) => alive && (isMissingCopy(err) ? onMissing() : setDoc({ error: err?.message || String(err), failure: err })));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, kind]);
  if (!doc) return <Decrypting />;
  if (doc.error) return <Failed file={file} err={doc.failure || { message: doc.error }} onRetry={onRetry} />;
  const office = ['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'rtf', 'epub'].includes(kind);
  return (
    <div className="viewer-doc">
      {textual ? (
        <div className="doc-toolbar">
          {note ? <span className="doc-toolbar-note">{note}</span> : null}
          {editable && bytesHere.current ? (
            <button type="button" className="btn btn-ghost btn-sm" title="Edit this text here: it stays encrypted, and nothing is saved to disk" onClick={() => startEditing(file, textStyle(bytesHere.current))}>
              <Icon name="edit" size={16} />
              <span>Edit</span>
            </button>
          ) : null}
          <label className="switch switch-sm" title="Fixed-width font">
            <input
              type="checkbox"
              checked={mono}
              onChange={(e) => {
                setMono(e.target.checked);
                setPref('textMono', e.target.checked);
              }}
            />
            <span className="switch-track" aria-hidden="true" />
            <span className="switch-label">Monospace</span>
          </label>
        </div>
      ) : null}
      <div className="viewer-doc-body">
        <DocumentView doc={doc} mono={mono} />
      </div>
      {office ? <p className="viewer-doc-note">Reader view — download for the original layout and images.</p> : null}
    </div>
  );
}

/** What a frame has to show by now: '' while nothing has come, else its type. */
function typeIn(frame) {
  try {
    const page = frame.contentDocument;
    if (page) return page.URL === 'about:blank' ? '' : page.contentType;
  } catch {
    /* as below */
  }
  return 'application/pdf'; // the browser's own viewer, where a page can't look into that
}

/**
 * A PDF in the browser's own viewer. A frame shows whatever comes, so what it can't say is said
 * here, as for any other file: that the file is on its way, and why it can't be read.
 */
function NativePdf({ file, url, onMissing, onFailed, onRetry }) {
  const frame = useRef(null);
  const [there, setThere] = useState(false);
  useEffect(() => {
    let over = false;
    const failed = (why, status) => {
      if (over) return;
      over = true;
      if (status === 404) onMissing();
      else onFailed(Object.assign(new Error(why), { status }));
    };
    const forget = whenStopped(url, failed);
    const timer = setInterval(async () => {
      const type = typeIn(frame.current);
      if (!type) return;
      clearInterval(timer);
      if (type === 'application/pdf') return setThere(true);
      // The worker's words, or a page of the site's host: this window had lost its worker, and has it back now.
      const { text, status, again } = await readProblem(url);
      if (!again || text) failed(text || 'The file couldn’t be read. Try again.', status || 503);
      else if (!over) onRetry();
    }, 100);
    return () => {
      over = true;
      forget();
      clearInterval(timer);
    };
  }, [url]);
  return (
    <>
      <iframe ref={frame} className={`viewer-pdf ${there ? '' : 'is-waiting'}`} title={file.name} src={url} />
      {there ? null : <Decrypting />}
    </>
  );
}

const Decrypting = () => (
  <div className="viewer-loading">
    <Spinner />
    <span>Decrypting…</span>
  </div>
);

function PdfStage({ file, url, onMissing, onFailed, onRetry }) {
  const [bytes, setBytes] = useState(null);
  const [error, setError] = useState(null);
  const native = nativePdf();
  useEffect(() => {
    if (native) return undefined;
    let alive = true;
    fetchBytes(file)
      .then((b) => alive && setBytes(b))
      .catch((err) => alive && (isMissingCopy(err) ? onMissing() : setError(err)));
    return () => {
      alive = false;
    };
  }, [file, native]);
  if (native) return <NativePdf file={file} url={url} onMissing={onMissing} onFailed={onFailed} onRetry={onRetry} />;
  if (error) return <Failed file={file} err={error} onRetry={onRetry} />;
  if (!bytes) return <Decrypting />;
  return <PdfView bytes={bytes} name={file.name} onFailed={setError} />;
}

/** Chooses what to show, after decrypting the start of the file if its type is unknown. */
function Stage({ file, control, onZoom, onSwipe }) {
  const [what, setWhat] = useState({ kind: 'loading' }); // `attempt`: the one it's from
  const [attempt, setAttempt] = useState(0); // Try again: the file is looked for anew
  const stoppedAt = useRef(0); // where a sound or video stopped when it couldn't be read any further
  // Its encrypted copy isn't where the vault is (deleted outside Secure Box, say).
  const onMissing = useCallback(() => {
    noteCopy(file, false);
    setWhat({ kind: 'missing' });
  }, [file]);
  const onRetry = useCallback(() => setAttempt((n) => n + 1), []);
  const onFailed = useCallback((error) => setWhat({ kind: 'failed', error }), []);
  useEffect(() => {
    let alive = true;
    setWhat({ kind: 'loading' });
    (async () => {
      await ensureDrive();
      if (await copyGone(file)) {
        if (alive) setWhat({ kind: 'missing' });
        return;
      }
      const kind = viewerFor(file);
      if (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf') {
        const url = await sourceUrl(file);
        // Try again: an address of its own, so the browser asks for it anew (the worker ignores `try`).
        const again = attempt && !url.startsWith('blob:') ? `${url}${url.includes('?') ? '&' : '?'}try=${attempt}` : url;
        if (alive) setWhat({ kind, url: again, attempt });
      } else if (kind) {
        if (alive) setWhat({ kind: 'doc', doc: kind, attempt });
      } else if (file.size <= TEXT_SNIFF_LIMIT && (file.size === 0 || looksLikeText(await fetchRange(file, 0, Math.min(file.size, 65536) - 1)))) {
        if (alive) setWhat({ kind: 'doc', doc: 'code', note: 'Unknown file type — shown as plain text.', attempt });
      } else if (alive) setWhat({ kind: 'none' });
    })().catch((err) => {
      if (!alive) return;
      if (isMissingCopy(err)) onMissing();
      else setWhat({ kind: 'failed', error: err });
    });
    return () => {
      alive = false;
      releaseUrls();
    };
  }, [file, attempt, onMissing]);
  // Each attempt gets a view of its own (the key): one that failed would go on saying so.
  switch (what.kind) {
    case 'loading':
      return <Decrypting />;
    case 'missing':
      return <MissingCopy file={file} onRetry={onRetry} />;
    case 'image':
      return <ImageStage key={what.attempt} file={file} url={what.url} control={control} onZoom={onZoom} onSwipe={onSwipe} onMissing={onMissing} onFailed={onFailed} onRetry={onRetry} />;
    case 'video':
    case 'audio':
      return <MediaStage key={what.attempt} file={file} url={what.url} tag={what.kind} stoppedAt={stoppedAt} onMissing={onMissing} onFailed={onFailed} onRetry={onRetry} />;
    case 'pdf':
      return <PdfStage key={what.attempt} file={file} url={what.url} onMissing={onMissing} onFailed={onFailed} onRetry={onRetry} />;
    case 'doc':
      return <DocStage key={what.attempt} file={file} kind={what.doc} note={what.note} onMissing={onMissing} onRetry={onRetry} />;
    case 'failed':
      return <Failed file={file} err={what.error} onRetry={onRetry} />;
    default:
      return (
        <Message file={file} title="No preview for this file type" text={`${typeLabel(file)} · ${formatBytes(file.size)}`}>
          <DownloadButton file={file} />
          <ShareButton file={file} />
        </Message>
      );
  }
}

function Info({ file }) {
  const row = (label, value) => (
    <div className="info-row">
      <span className="info-label">{label}</span>
      <span className="info-value">{value}</span>
    </div>
  );
  return (
    <aside className="viewer-info">
      <h3>Details</h3>
      {row('Name', file.name)}
      {row('Kind', typeLabel(file))}
      {row('Size', formatBytes(file.size))}
      {row('Location', folderPath(file))}
      {row('Added', formatDate(file.created))}
      {row('Modified', formatDate(file.updated))}
      <div className="info-secure">
        <Icon name="shield" size={16} />
        <p>
          Encrypted in this browser with its own AES-256-GCM key{canThumbnail(file) && file.thumbBytes ? ' (thumbnail included)' : ''}. Where it’s stored, it’s an unnamed encrypted blob; it’s decrypted while it streams and never saved
          to disk.
        </p>
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------------------
export function Viewer() {
  const { ids, index, info, editing } = useStore(viewerStore);
  const vault = useSession((s) => s.vault);
  const missing = useStore(files.store, (v) => v.missing);
  const narrow = useNarrow();
  const ref = useRef(null);
  const control = useRef(null);
  const [zoomLabel, setZoomLabel] = useState('Fit');
  const id = ids[index];
  const live = id ? vault?.files.find((f) => f.id === id) : null;
  // A text file being edited stays open even if it's deleted elsewhere meanwhile: saving then keeps the text.
  const editingThis = Boolean(editing && editing.id === id);
  const file = live || (editingThis ? editing.base : null);
  const open = index >= 0;

  useEffect(() => {
    const dialog = ref.current;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
    if (open) modalOpened(dialog); // toasts show in it meanwhile
    else modalClosed(dialog);
  }, [open]);
  useEffect(() => {
    const dialog = ref.current;
    return () => modalClosed(dialog);
  }, []);

  // Deleted or moved away in another window or device while open: on to the next, or close (#20).
  useEffect(() => {
    if (open && id && vault && !live && !editingThis) {
      toast('That file was deleted or moved.');
      dropFromViewer(id);
    }
  }, [open, id, vault, live, editingThis]);

  const go = useCallback(
    (step) => {
      const next = index + step;
      if (next < 0 || next >= ids.length) return false;
      requestStepViewer(step);
      return true;
    },
    [index, ids.length],
  );

  // Swipe left/right on documents and messages to change file (photos do their own).
  const swipe = useRef(null);
  // Keys are heard on the whole page: when the button that had the focus goes (a photo's zoom
  // buttons, once the next file is a text), the browser leaves the focus outside the viewer.
  const onKeyDown = (event) => {
    if (!open || event.defaultPrevented || modals.get().at(-1) !== ref.current || event.target.closest?.('input, textarea, select')) return;
    const c = control.current;
    if (event.key === 'ArrowLeft') go(-1);
    else if (event.key === 'ArrowRight') go(1);
    else if (c && (event.key === '+' || event.key === '=')) c.zoomBy(1.25);
    else if (c && event.key === '-') c.zoomBy(0.8);
    else if (c && event.key === '0') c.fit();
    else if (c && event.key.toLowerCase() === 'r') c.rotate();
    else return;
    event.preventDefault();
  };
  useEffect(() => {
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  });

  const act = (fn) => () => run(fn);
  const actions = file
    ? {
        download: act(() => download(file)),
        rename: act(() => renameEntry(file, false)),
        move: act(() => moveEntries([], [file.id])),
        remove: act(async () => {
          if (await leaveEditing()) await deleteEntries([], [file.id]);
        }),
      }
    : {};
  const kind = file ? kindOf(file) : 'other';
  // A file whose encrypted copy is missing has nothing to download or zoom into.
  const gone = Boolean(file && missing.has(file.blob));
  const isImage = file && viewerFor(file) === 'image' && !gone;

  return (
    <dialog
      ref={ref}
      className="viewer"
      aria-labelledby="viewer-name"
      onCancel={(event) => {
        event.preventDefault();
        // Esc while editing leaves the editor (asking first if there are unsaved changes); then it closes the viewer.
        if (viewerStore.get().editing) leaveEditing();
        else closeViewer();
      }}
    >
      {open && file ? (
        <>
          <header className="viewer-bar">
            <div className="viewer-title">
              <span className={`file-art kind-${kind} art-sm`}>
                <Icon name={KIND_ICON[kind]} size={16} />
              </span>
              <div className="viewer-heading">
                <h2 id="viewer-name" title={file.name}>
                  {file.name}
                </h2>
                <p>
                  {typeLabel(file)} · {formatBytes(file.size).replace(' ', '\u00a0')}
                  {ids.length > 1 ? ` · ${index + 1}\u00a0of\u00a0${ids.length}` : ''}
                </p>
              </div>
            </div>
            <div className="viewer-actions">
              {isImage && !narrow ? (
                <div className="viewer-zoom">
                  <button type="button" className="icon-btn" aria-label="Zoom out" title="Zoom out (−)" onClick={() => control.current?.zoomBy(0.8)}>
                    <Icon name="zoomOut" />
                  </button>
                  <button type="button" className="zoom-label" title="Fit / actual size (0)" onClick={() => control.current?.toggleFit()}>
                    {zoomLabel}
                  </button>
                  <button type="button" className="icon-btn" aria-label="Zoom in" title="Zoom in (+)" onClick={() => control.current?.zoomBy(1.25)}>
                    <Icon name="zoomIn" />
                  </button>
                  <button type="button" className="icon-btn" aria-label="Rotate" title="Rotate (R)" onClick={() => control.current?.rotate()}>
                    <Icon name="rotate" />
                  </button>
                </div>
              ) : null}
              {gone ? null : (
                <button type="button" className="icon-btn" aria-label="Download" title="Download" onClick={actions.download}>
                  <Icon name="download" />
                </button>
              )}
              {narrow ? (
                <>
                  <button type="button" className="icon-btn icon-btn-danger" aria-label="Delete" title="Delete" onClick={actions.remove}>
                    <Icon name="trash" />
                  </button>
                  <Menu
                    label="More"
                    className="viewer-more-menu"
                    button={(props) => (
                      <button {...props} type="button" className="icon-btn" aria-label="More" title="More">
                        <Icon name="more" />
                      </button>
                    )}
                  >
                    {isImage ? (
                      <MenuItem icon={<Icon name="rotate" />} onSelect={() => control.current?.rotate()}>
                        Rotate
                      </MenuItem>
                    ) : null}
                    <MenuItem icon={<Icon name="edit" />} onSelect={actions.rename}>
                      Rename
                    </MenuItem>
                    <MenuItem icon={<Icon name="move" />} onSelect={actions.move}>
                      Move
                    </MenuItem>
                    <MenuItem icon={<Icon name="info" />} onSelect={toggleViewerInfo}>
                      {info ? 'Hide details' : 'Details'}
                    </MenuItem>
                  </Menu>
                </>
              ) : (
                <>
                  <button type="button" className="icon-btn" aria-label="Rename" title="Rename" onClick={actions.rename}>
                    <Icon name="edit" />
                  </button>
                  <button type="button" className="icon-btn" aria-label="Move" title="Move" onClick={actions.move}>
                    <Icon name="move" />
                  </button>
                  <button type="button" className="icon-btn icon-btn-danger" aria-label="Delete" title="Delete" onClick={actions.remove}>
                    <Icon name="trash" />
                  </button>
                  <button type="button" className={`icon-btn${info ? ' is-on' : ''}`} aria-label="Details" aria-pressed={info} title="Details" onClick={toggleViewerInfo}>
                    <Icon name="info" />
                  </button>
                </>
              )}
              <button type="button" className="icon-btn viewer-close" aria-label="Close" title="Close (Esc)" onClick={() => requestCloseViewer()}>
                <Icon name="x" />
              </button>
            </div>
          </header>
          <div className="viewer-body">
            {index > 0 && !editingThis ? (
              <button type="button" className="viewer-nav viewer-prev" aria-label="Previous" title="Previous (←)" onClick={() => go(-1)}>
                <Icon name="chevronLeft" size={24} />
              </button>
            ) : null}
            <div
              className="viewer-stage"
              onPointerDown={(event) => {
                swipe.current = null;
                if (event.pointerType !== 'touch' || !event.isPrimary || (window.visualViewport?.scale ?? 1) > 1.01) return;
                if (event.target.closest('.viewer-image, video, audio, iframe, button, a, input, label, select, textarea, canvas')) return;
                swipe.current = { id: event.pointerId, x: event.clientX, y: event.clientY, t: event.timeStamp };
              }}
              onPointerUp={(event) => {
                const start = swipe.current;
                swipe.current = null;
                if (!start || event.pointerId !== start.id || event.timeStamp - start.t > 800) return;
                const dx = event.clientX - start.x;
                const dy = event.clientY - start.y;
                if (Math.abs(dx) < SWIPE_DISTANCE || Math.abs(dx) < Math.abs(dy) * 1.5) return;
                if (String(window.getSelection?.() || '').trim()) return; // they were selecting text
                go(dx < 0 ? 1 : -1);
              }}
            >
              {editingThis ? <TextEditor file={file} deleted={!live} /> : <Stage key={file.id} file={file} control={control} onZoom={setZoomLabel} onSwipe={go} />}
            </div>
            {index < ids.length - 1 && !editingThis ? (
              <button type="button" className="viewer-nav viewer-next" aria-label="Next" title="Next (→)" onClick={() => go(1)}>
                <Icon name="chevronRight" size={24} />
              </button>
            ) : null}
            {info ? <Info file={file} /> : null}
          </div>
        </>
      ) : null}
    </dialog>
  );
}

