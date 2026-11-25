// httpjson.js - two tiny helpers for the JSON-over-HTTP endpoints (auth.js and sse.js use them).

// Send a JSON reply
function reply(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// Read a request body, parse it as a JSON object and call done(data, byteLength).
// Answers 400 itself if the body is not a JSON object; a body bigger than `limit` bytes is cut off.
function readJson(req, res, limit, done) {
  let body = '';
  let tooBig = false;
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > limit) { tooBig = true; req.destroy(); }
  });
  req.on('end', () => {
    if (tooBig) return;
    let data;
    try { data = JSON.parse(body); } catch { return reply(res, 400, { error: 'bad json' }); }
    if (!data || typeof data !== 'object') return reply(res, 400, { error: 'bad json' });
    done(data, Buffer.byteLength(body));
  });
}

module.exports = { reply, readJson };
