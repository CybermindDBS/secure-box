// Answers read as Chrome reads them. A Response made around a stream of the page's own: when that
// stream fails, Chrome fails with a TypeError "Failed to fetch" of its own, whatever the reason was.
// Node passes the reason on, so without this the tests wouldn't notice when the app relies on that.
for (const read of ['arrayBuffer', 'blob', 'json', 'text']) {
  const inNode = Response.prototype[read];
  Response.prototype[read] = async function () {
    try {
      return await inNode.call(this);
    } catch (err) {
      if (err instanceof SyntaxError) throw err; // read to its end, but not JSON
      throw new TypeError('Failed to fetch');
    }
  };
}
