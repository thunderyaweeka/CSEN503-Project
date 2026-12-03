// sse.js - Protocol 2: plain HTTP.
//   GET  /events?token=...&lastSeq=12  a long-lived response of Server-Sent Events: server -> client.
//                                      Opening it is the "join"; history arrives first. (The browser's
//                                      EventSource cannot set headers, so the login token goes in the URL.)
//   POST /send   {type,...}            client -> server: a chat message or a group_create, as typed JSON.
//                                      Header `Authorization: Bearer <token>` says who is sending.
//                                      The HTTP response IS the reply (ACK / NACK / group_created).
// Differences from the WebSocket protocol: two separate channels, strictly request/response upstream,
// text-only downstream, and the browser's EventSource has no way to send data on the stream.
const cfg = require('../config');
const core = require('./protocol');
const users = require('../accounts/users');
const auth = require('../accounts/auth');
const stats = require('../metrics/stats');
const { reply, readJson } = require('../http/httpjson');

// Turn one JSON text into an SSE frame. `id:` = seq, so the browser could resume with Last-Event-ID.
function frame(text) {
  let id = '';
  try {
    const o = JSON.parse(text);
    if (o.seq) id = o.seq;
    else if (o.type === 'history' && o.messages.length) id = o.messages[o.messages.length - 1].seq;
  } catch { /* not JSON we know: send without an id */ }
  return (id ? `id: ${id}\n` : '') + `data: ${text}\n\n`;
}

// GET /events: keep the response open and push events into it
function handleEvents(req, res) {
  const url = new URL(req.url, 'http://x');
  // Who is this? A bad token gets a plain 401 BEFORE any event stream is opened
  const name = auth.userForToken(url.searchParams.get('token'));
  if (!name) return reply(res, 401, { error: 'not logged in' });
  const lastSeq = Math.max(Number(url.searchParams.get('lastSeq')) || 0,
                           Number(req.headers['last-event-id']) || 0);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  res.write('retry: 2000\n\n');   // reconnect delay, same 2 s as the WebSocket client

  // A tiny object that looks like a WebSocket to protocol.js
  const client = {
    kind: 'sse', OPEN: 1, readyState: 1,
    send(text) { if (!res.writableEnded && !res.destroyed) res.write(frame(text)); },
  };
  core.addClient(client);
  core.join(client, { name, lastSeq });

  // Keep-alive: SSE has no ping/pong, so we push a small event; the page treats silence as a dead link
  const timer = setInterval(() => client.send(JSON.stringify({ type: 'ping' })), cfg.HEARTBEAT_MS);

  // (res, not req: 'close' on req fires as soon as the GET is read; res 'close' = connection gone)
  res.on('close', () => {
    clearInterval(timer);
    client.readyState = 3;
    core.removeClient(client);
  });
}

// POST /send: one chat message per HTTP request
function handleSend(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { error: 'use POST' });
  const name = auth.userForRequest(req);   // identity comes from the token, never from the body
  if (!name) return reply(res, 401, { error: 'not logged in' });

  readJson(req, res, cfg.MAX_PAYLOAD, (data, bytes) => {
    stats.bytesIn('sse', bytes);
    // The sender must have an open stream: otherwise the echo / ACK path does not exist yet.
    // 503 = "try again", so the client keeps the message in its outbox.
    if (!users.isOnline(name)) return reply(res, 503, { error: 'not connected' });

    // Same typed JSON as the WebSocket frames: 'chat' (default) or 'group_create'
    let result;
    if (!data.type || data.type === 'chat') result = core.chat(name, data, 'sse');
    else if (data.type === 'group_create') result = core.createGroup(name, data);
    else return reply(res, 400, { error: 'unknown type' });

    if (!result) return reply(res, 200, { type: 'ignored' });
    reply(res, result.type === 'ack' || result.type === 'group_created' ? 200 : 422, result);
  });
}

module.exports = { handleEvents, handleSend };
