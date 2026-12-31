/**
 * The clouds a vault can live in, and what each is called. Every screen, message and failure
 * takes its words from here, so a cloud goes by the same names everywhere.
 *
 *   name         the place
 *   company      who you sign in with
 *   storage      what fills up ("Your … is full")
 *   storagePage  where its storage is seen and freed up
 *   ownFolder    what the folder of its own is called that Secure Box has there, in Apps; false where
 *                its files can be anywhere in the drive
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
    ownFolder: 'Secure Box',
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
    // No two Dropbox apps can have a folder of the same name, and “Secure Box” was taken. Set in
    // the Dropbox app itself (Settings → App folder name): the two have to match.
    ownFolder: 'Secure Box Vault',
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

const folders = new Map();
/** Notes what the app's own folder is really called in the account signed in to (microsoft.js). */
export const noteFolder = (provider, name) => void (name && folders.set(provider, name));
/**
 * What that folder is called: OneDrive adds a number where there's one of its name already
 * ("Secure Box 1"), as a folder of an earlier app of ours.
 */
export const folderOf = (provider) => folders.get(provider) || cloud(provider).ownFolder;
