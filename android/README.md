<div align="center">

<img src="../public/assets/icon-192.png" width="88" height="88" alt="">

# Secure Box for Android

**An encrypted vault for your files and passwords, in your own Google Drive, OneDrive or Dropbox, or only on your phone.<br>No sign-up, no ads, nothing collected.**

[**Get it on Google Play**](https://play.google.com/store/apps/details?id=io.github.cyberminddbs.securebox) · [Open the website](https://box-6sd93.web.app) · [How secure it is](#how-secure-it-is) · [Privacy](https://box-6sd93.web.app/privacy.html)

</div>

<p align="center">
  <img src="listing/en-US/images/phoneScreenshots/1.jpg" width="30%" alt="Your files, encrypted in your own cloud">
  <img src="listing/en-US/images/phoneScreenshots/2.jpg" width="30%" alt="Stream and view in your vault">
  <img src="listing/en-US/images/phoneScreenshots/3.jpg" width="30%" alt="Your passwords too">
</p>

The app is Secure Box, the website, in a window of its own: it opens from its own icon, full
screen, with no address bar. It runs the same open-source code as
[box-6sd93.web.app](https://box-6sd93.web.app), so it does everything the website does, and a vault
in your cloud is the same vault in both.

## What you can do

- **Keep your files,** from photos and videos to documents and whole folders, in your Google Drive,
  OneDrive or Dropbox, to have them on every device you use, or only on this phone, in a folder you
  choose.
- **Play and view them right in your vault.** Videos and music stream with seeking, decrypted as
  they play, and photos and documents (PDF, Word, Excel, PowerPoint and more) open inside the app.
- **Keep your passwords too:** logins and secure notes, a password generator, and copy buttons:
  once 30 seconds have passed, or Secure Box locks, a copied password leaves the clipboard at your
  next tap in Secure Box, or right away where your browser allows it. Secure Box never reads your
  clipboard.
- **Encrypt files, folders and text,** to keep or to share with a password. Whoever you send them
  to opens them in Secure Box, with no account.

## Getting started

You need Android 10 or newer, an up-to-date Chrome, and an internet connection: the app loads
from the website, even for a vault on your phone. A vault in your cloud uses your own Google,
Microsoft or Dropbox account; there's no Secure Box account to make.

1. Open the app and, on the **Vault** tab, choose **Google Drive**, **OneDrive**, **Dropbox** or
   **This device**.
2. **Create your master password.** Use 12 or more characters; a short sentence only you would
   think of works well.
3. **Save your Emergency Kit** and keep it offline: print it, or copy the recovery key somewhere
   safe. Without your master password *and* the kit, nobody can open your vault, not even you.

The [full guide](../README.md#get-started) covers the rest.

## How secure it is

- **Strong, standard encryption.** Everything is encrypted with AES-256-GCM, built into your
  phone's browser, and every file has a key of its own. Your master password is stretched with
  PBKDF2 at 600,000 rounds, as
  [OWASP recommends](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#pbkdf2),
  so every guess costs an attacker real work.
- **Tamper-evident.** A file or a vault that was changed behind your back is refused, never shown.
- **Nothing to break into.** There's no Secure Box server, so there's no account database to steal.
- **Locking clears everything.** Secure Box locks after 10 minutes without use, or when you tap
  **Lock**, and every key and everything it decrypted leave memory right away. It waits while an
  upload, a download or a move is under way, and **Lock** asks first.

There's more under [How secure it is](../README.md#how-secure-it-is) in the main README.

## Your privacy

- **Encrypted on your phone.** Your files and passwords are encrypted with your master password
  before they're stored, and the password never leaves your phone. Google, Microsoft and Dropbox
  only ever see encrypted files: no names, no contents.
- **No permissions.** The app doesn't ask for your storage, contacts, camera or location, not even
  for the internet: Chrome does the loading, and you pick each file you add. (The only permission
  in it is one Android's own libraries add, to keep the app's internal messages inside it.)
- **Nothing collected.** No analytics, no ads, no trackers. Its Data safety section on Google Play
  says the same: no data collected or shared.
- **Nothing left behind.** What you view or play isn't saved to your phone: a decrypted copy is
  saved only when you download a file or open it in another app.

## Good to know

- **Signing in** to Google, Microsoft or Dropbox opens their own sign-in page. When you're done,
  you're back in the app.
- **Links to the website open in your browser,** not in the app, so the website keeps working as
  usual there. Open the app from its icon.
- **It updates with the website,** so new features and fixes reach you without a Play Store
  update.
- **Light or dark,** as your phone is set.
- **Uninstalling** removes only the app. Your vaults stay where they are: in your Drive, OneDrive
  or Dropbox, or in the folder you chose.
- **It isn't a native app.** It doesn't fill passwords into other apps or unlock with your
  fingerprint: copy a password from your vault instead.
- **It runs in Chrome,** or another browser on your phone that can run it full screen. Without
  one, it opens as an ordinary browser tab, address bar and all.

## Is it the real Secure Box?

- **Get it from the Google Play link above.** The official app is
  `io.github.cyberminddbs.securebox`. Any other app calling itself Secure Box isn't from this
  project.
- **The website vouches for it.** Its
  [asset links](https://box-6sd93.web.app/.well-known/assetlinks.json) name this app and its
  signing certificate, and Chrome checks them before it opens the app full screen.
- **Got it from somewhere else?** Its signing certificate's SHA-256 fingerprint should be
  `E6:E2:28:4E:2A:FD:9E:9C:0A:88:DE:5E:C4:D2:FD:1D:94:42:10:1A:C3:4C:46:90:3D:4F:A9:BF:C5:C0:7D:79`
  (`apksigner verify --print-certs` shows an app's).
- **Open source.** The app is in this folder, like the rest of Secure Box.

## Problems or questions?

Bug reports and ideas are welcome as [issues](https://github.com/CybermindDBS/secure-box/issues).
Please report security problems privately, as [SECURITY.md](../SECURITY.md) explains. What Secure
Box can't protect you from is under [Honest caveats](../README.md#honest-caveats).
