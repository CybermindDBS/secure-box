// An in-memory stand-in for the browser's folder handles (File System Access API).
export const fsError = (name, message) => Object.assign(new Error(message), { name });
// Like the browser's: once deleted, everything on a handle fails with NotFoundError.
const ensureThere = (entry) => {
  if (entry.removed) throw fsError('NotFoundError', `${entry.name} was deleted`);
};
const markRemoved = (entry) => {
  entry.removed = true;
  for (const child of entry.children?.values() || []) markRemoved(child);
};
/** `file` as a browser gives it: once `changed()`, reading it fails (its own words, and its name for it). */
function snapshot(file, changed) {
  const read = (method) => async () => {
    const name = changed();
    if (name) throw new DOMException('A requested file or directory could not be found at the time an operation was processed.', name);
    return Object.getPrototypeOf(file)[method].call(file);
  };
  return Object.assign(file, { text: read('text'), arrayBuffer: read('arrayBuffer'), slice: (...range) => snapshot(Blob.prototype.slice.apply(file, range), changed) });
}
export class MemFile {
  constructor(name, opts) {
    Object.assign(this, { kind: 'file', name, opts, data: new Uint8Array(0), at: Date.now() }); // `at`: when it was last written
  }
  async getFile() {
    ensureThere(this);
    const failure = this.opts.failRead?.(this.name); // what the disk says instead, if anything
    if (failure) throw failure;
    const { data } = this;
    const file = new File([data], this.name, { lastModified: this.opts.clock || this.at }); // `clock`: a disk that shows every file at one time
    this.opts.opened?.(this); // what happens to it right after it was opened
    return snapshot(file, () => (this.data !== data || this.removed) && (this.opts.replaced || 'NotFoundError')); // `replaced`: 'NotReadableError' on a real disk
  }
  async createWritable() {
    ensureThere(this);
    const refused = this.opts.failOpen?.(this.name); // what the disk says instead, if anything
    if (refused) throw refused;
    const parts = [];
    return {
      write: async (chunk) => {
        const failure = this.opts.failWrite?.(this.name); // true, or what the disk says
        if (failure) throw failure instanceof Error ? failure : new Error(`Disk full while writing ${this.name}`);
        parts.push(Buffer.from(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk));
      },
      close: async () => {
        this.data = new Uint8Array(Buffer.concat(parts));
        this.at = Date.now();
      },
      abort: async () => {},
    };
  }
  async isSameEntry(other) {
    return other === this;
  }
}
export class MemDir {
  constructor(name, opts = {}) {
    Object.assign(this, { kind: 'directory', name, opts, children: new Map() });
  }
  async getDirectoryHandle(name, { create = false } = {}) {
    ensureThere(this);
    if (!this.children.has(name) && create) this.children.set(name, new MemDir(name, this.opts));
    const entry = this.children.get(name);
    if (!entry) throw fsError('NotFoundError', `${name} not found`);
    if (entry.kind !== 'directory') throw fsError('TypeMismatchError', `${name} is a file`);
    return entry;
  }
  async getFileHandle(name, { create = false } = {}) {
    ensureThere(this);
    if (!this.children.has(name) && create) this.children.set(name, new MemFile(name, this.opts));
    const entry = this.children.get(name);
    if (!entry) throw fsError('NotFoundError', `${name} not found`);
    if (entry.kind !== 'file') throw fsError('TypeMismatchError', `${name} is a folder`);
    return entry;
  }
  async removeEntry(name, { recursive = false } = {}) {
    ensureThere(this);
    const entry = this.children.get(name);
    if (!entry) throw fsError('NotFoundError', `${name} not found`);
    const failure = this.opts.failRemove?.(name); // what the disk says instead, if anything
    if (failure) throw failure;
    if (entry.kind === 'directory' && entry.children.size && !recursive) throw fsError('InvalidModificationError', `${name} isn’t empty`);
    this.children.delete(name);
    markRemoved(entry);
  }
  async *entries() {
    ensureThere(this);
    yield* [...this.children.entries()];
  }
  async isSameEntry(other) {
    return other === this;
  }
  async resolve(other) {
    if (other === this) return [];
    for (const [name, entry] of this.children) {
      const below = entry.kind === 'directory' ? await entry.resolve(other) : null;
      if (below) return [name, ...below];
    }
    return null;
  }
}
