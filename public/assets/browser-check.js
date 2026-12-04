/*
 * Secure Box in a browser too old for it: a plain "update your browser" card instead of a blank
 * page, an error or menus that don't open. A classic script in old syntax, so it runs even where
 * the app's code can't be parsed. It's deferred and comes before the app's module in index.html,
 * and the app doesn't start once it has marked the page with data-too-old (src/main.jsx).
 *
 * Secure Box needs Chrome (or Edge) 114 or newer: its menus are popovers. Chromium browsers are
 * judged by their Chrome version, other browsers (Firefox, Safari) by the features it needs.
 */
(function () {
  'use strict';

  var MIN_CHROME = 114;
  var ua = navigator.userAgent || '';
  var found = / Chrome\/(\d+)/.exec(ua); // not Chrome on iPhone and iPad (CriOS): that's Safari inside
  var chrome = found ? parseInt(found[1], 10) : 0;
  if (chrome ? chrome >= MIN_CHROME : capable()) return;

  document.documentElement.setAttribute('data-too-old', '');
  var text = describe();
  if (document.body) show();
  else document.addEventListener('DOMContentLoaded', show);

  // Firefox 125 and Safari 17 have all of these.
  function capable() {
    try {
      return (
        typeof HTMLElement.prototype.showPopover === 'function' &&
        typeof crypto.randomUUID === 'function' &&
        CSS.supports('color', 'color-mix(in srgb, red, red)') &&
        CSS.supports('selector(:has(*))')
      );
    } catch (e) {
      return false;
    }
  }

  function describe() {
    var android = /Android/.test(ua);
    var edge = /Edg(?:A)?\/(\d+)/.exec(ua);
    // Other browsers built on Chrome number their versions their own way, so name none.
    var other = /SamsungBrowser\/|OPR\/|OPT\/|YaBrowser\/|UCBrowser\/|Silk\/|; wv\)/.test(ua);
    if (!chrome || other) {
      return {
        title: 'Update this browser to use Secure Box',
        lead: 'This browser is too old for Secure Box. Update it, or open Secure Box in an up-to-date Chrome, Edge, Firefox or Safari.',
        how:
          /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
            ? 'Browsers on iPhone and iPad update with the system: open Settings, choose General, then Software Update.'
            : '',
      };
    }
    var name = edge ? 'Microsoft Edge' : 'Chrome';
    var result = {
      title: 'Update ' + name + ' to use Secure Box',
      lead: 'Secure Box needs ' + name + ' ' + MIN_CHROME + ' or newer. This is ' + name + ' ' + (edge ? parseInt(edge[1], 10) : chrome) + '.',
    };
    if (android) {
      result.button = 'Update ' + name;
      result.href = 'https://play.google.com/store/apps/details?id=' + (edge ? 'com.microsoft.emmx' : 'com.android.chrome');
    } else if (/Windows NT (5\.|6\.[0-3])/.test(ua)) {
      // Windows XP to 8.1: Chrome and Edge stopped updating there at version 109 or earlier.
      result.title = 'Secure Box can’t run in this ' + name;
      result.how = 'This version of Windows can’t run a newer ' + name + '. Open Secure Box on a computer with Windows 10 or newer, or on your phone.';
    } else if (/CrOS/.test(ua)) {
      result.how = 'Chrome updates with ChromeOS: open Settings, choose About ChromeOS, then Check for updates.';
    } else {
      result.how = edge
        ? 'In Edge’s menu …, choose Help and feedback, then About Microsoft Edge. Edge updates itself, then asks you to restart it.'
        : 'In Chrome’s menu ⋮, choose Help, then About Google Chrome. Chrome updates itself, then asks you to relaunch it.';
    }
    return result;
  }

  function make(tag, className, content) {
    var node = document.createElement(tag);
    node.className = className;
    if (content) node.textContent = content;
    return node;
  }

  function show() {
    var page = make('main', 'too-old');
    var card = make('div', 'home-card too-old-card');
    var logo = make('img', 'too-old-logo');
    logo.src = 'assets/favicon.svg';
    logo.alt = '';
    card.appendChild(logo);
    card.appendChild(make('h1', 'home-title', text.title));
    card.appendChild(make('p', 'home-lead', text.lead));
    if (text.href) {
      var link = make('a', 'btn btn-primary btn-block', text.button);
      link.href = text.href;
      card.appendChild(link);
    }
    if (text.how) card.appendChild(make('p', 'too-old-how', text.how));
    card.appendChild(make('p', 'home-note', 'Secure Box runs entirely in your browser, so it needs one that’s up to date.'));
    page.appendChild(card);
    document.body.appendChild(page);
  }
})();
