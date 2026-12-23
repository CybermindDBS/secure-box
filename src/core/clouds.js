/**
 * The clouds a vault can live in, and what each is called. Every screen, message and failure
 * takes its words from here, so a cloud goes by the same names everywhere.
 *
 *   name         the place
 *   company      who you sign in with
 *   storage      what fills up ("Your … is full")
 *   storagePage  where its storage is seen and freed up
 *   ownFolder    Secure Box has a folder of its own there (Apps › Secure Box), rather than files
 *                anywhere in the drive
 *   theBin       where deleted things go
 *   yourBin      the same, in a sentence about you
 *   itsBin       the same, after "this account’s"
 *   binCounts    what's in there still counts toward the storage, until it's emptied
 */
export const CLOUDS = {
  google: {
    name: 'Google Drive',
    company: 'Google',
    storage: 'Google storage', // Gmail and Google Photos share it
    storagePage: 'https://drive.google.com/drive/quota',
    ownFolder: false,
    theBin: 'the Google Drive bin',
    yourBin: 'your Google Drive bin',
    itsBin: 'bin',
    binCounts: true,
  },
  microsoft: {
    name: 'OneDrive',
    company: 'Microsoft',
    storage: 'OneDrive',
    storagePage: 'https://onedrive.live.com/?v=managestorage',
    ownFolder: true,
    theBin: 'the OneDrive recycle bin',
    yourBin: 'your OneDrive recycle bin',
    itsBin: 'recycle bin',
    binCounts: true,
  },
  dropbox: {
    name: 'Dropbox',
    company: 'Dropbox',
    storage: 'Dropbox',
    storagePage: 'https://www.dropbox.com/account/plan',
    ownFolder: true,
    // What dropbox.com calls its bin. Dropbox doesn't count what's in it.
    theBin: '“Deleted files” in your Dropbox',
    yourBin: '“Deleted files” in your Dropbox',
    itsBin: '“Deleted files”',
    binCounts: false,
  },
};

/** The clouds, in the order they're shown. */
export const CLOUD_IDS = Object.keys(CLOUDS);

/** What `provider` is called; Google Drive's words for anything else (the demo's cloud is one like it). */
export const cloud = (provider) => CLOUDS[provider] || CLOUDS.google;
