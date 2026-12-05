import { createRoot } from 'react-dom/client';
import { isAuthPopupReturn, relayAuthPopupReturn } from './core/google.js';

// Clickjacking defence. Firebase also sends frame-ancestors and X-Frame-Options; the page refuses frames itself too.
if (window.top !== window.self) {
  document.documentElement.replaceChildren();
  throw new Error('Secure Box refuses to run inside a frame.');
}
// Too old a browser: public/assets/browser-check.js (run just before) shows how to update it instead.
if (document.documentElement.hasAttribute('data-too-old')) throw new Error('This browser is too old for Secure Box.');
// A sign-in pop-up lands here: hand the tokens to the Secure Box tab and close.
if (isAuthPopupReturn()) {
  relayAuthPopupReturn();
  throw new Error('Sign-in window: done.');
}

// The session runs on its own, outside React; the components only show it.
const [{ boot }, { default: App }] = await Promise.all([import('./session/vaults.js'), import('./ui/App.jsx')]);
const root = createRoot(document.getElementById('root'));
root.render(<App />);
// The page went into the back/forward cache with the vault open, and let go of it (cloud.js): the
// screen lets go too, at once, with everything it showed. The page reloads if it's shown again.
window.addEventListener('secure-box:left', () => root.unmount(), { once: true });
boot().catch((err) => {
  console.error(err);
  import('./session/vaults.js').then(({ showError }) =>
    showError({ title: 'Secure Box could not start', message: err.message || String(err), action: 'reload', actionLabel: 'Reload' }),
  );
});
