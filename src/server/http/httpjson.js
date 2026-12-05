// httpjson.js - two tiny helpers for the JSON-over-HTTP endpoints (auth.js and sse.js use them).

// Send a JSON reply
function reply(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// Read a request body, parse it as a JSON object and call done(data, byteLength).
// Answers 400 itself if the body is not a JSON object, and 413 if it is bigger than `limit` bytes.
function readJson(req, res, limit, done) {
  let body = '';
  let size = 0;
  let tooBig = false;
  // Decode as UTF-8 while reading: a multi-byte character (Arabic, emoji) that TCP happens to split
  // across two chunks is put back together instead of turning into "\uFFFD" garbage.
  req.setEncoding('utf8');
  req.on('error', () => {});   // an aborted upload (phone lost Wi-Fi) must not crash the server
  req.on('data', (chunk) => {
    if (tooBig) return;
    size += Buffer.byteLength(chunk);
    if (size > limit) {
      tooBig = true;
      body = '';
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Connection': 'close' });
      res.end(JSON.stringify({ error: 'body too large' }));
      res.on('finish', () => req.destroy());   // stop reading the rest, after the answer has gone out
      return;
    }
    body += chunk;
  });
  req.on('end', () => {
    if (tooBig) return;
    let data;
    try { data = JSON.parse(body); } catch { return reply(res, 400, { error: 'bad json' }); }
    if (!data || typeof data !== 'object') return reply(res, 400, { error: 'bad json' });
    done(data, size);
  });
}

module.exports = { reply, readJson };
