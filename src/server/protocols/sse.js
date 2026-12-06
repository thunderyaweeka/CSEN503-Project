// sse.js - Protocol 2: plain HTTP.
//   GET  /events?token=...&lastSeq=12&sid=...  a long-lived response of Server-Sent Events: server -> client.
//                                      Opening it is the "join"; history arrives first. (The browser's
//                                      EventSource cannot set headers, so the login token goes in the URL.)
//                                      `sid` is a random id the browser picks for THIS stream (see below).
//   POST /send   {type,...}            client -> server: a chat message, a group_create / group_add / group_remove, a ping, a receipt
//                                      ("delivered" / "read"), "typing" or "react", as typed JSON.
//                                      Header `Authorization: Bearer <token>` says who is sending,
//                                      header `X-Stream-Id: <sid>` says which open stream it belongs to.
//                                      The HTTP response IS the reply (ACK / NACK / group_created / group_updated / pong / ok).
// Differences from the WebSocket protocol: two separate channels, strictly request/response upstream,
// text-only downstream, and the browser's EventSource has no way to send data on the stream.
//
// Dead-link detection. WebSocket has ping/pong built in; plain HTTP has nothing like it, and when a phone
// vanishes (airplane mode) the server's TCP stack can take minutes to notice. So the browser POSTs a tiny
// {"type":"ping"} every few seconds, and every POST /send counts as a sign of life too. A stream that has
// been silent for cfg.SSE_DEAD_MS is closed by the sweep below, which updates presence and the metrics
// exactly like a normal disconnect. The `sid` is what ties each POST to one particular stream, so a
// person with two devices cannot keep the other device's dead stream alive.

const cfg = require('../config');
const core = require('./protocol');
const users = require('../accounts/users');
const auth = require('../accounts/auth');
const stats = require('../metrics/stats');
const { reply, readJson } = require('../http/httpjson');

const streams = new Map();   // sid -> the client object of that open stream (only streams that sent a sid)

// Turn one JSON text into an SSE frame. `id:` = seq, so the browser could resume with Last-Event-ID.
// Only real chat lines carry a resume id: receipts, reactions and other control frames have none.
// A broadcast hands the SAME text to every SSE client one after the other, so remembering the last
// frame saves parsing the JSON again for each of them.
let lastText = null, lastFrame = '';
function frame(text) {
  if (text === lastText) return lastFrame;
  let id = '';
  try {
    const o = JSON.parse(text);
    if (o.seq && (o.type === 'chat' || o.type === 'system')) id = o.seq;
    else if (o.type === 'history' && o.messages.length) id = o.messages[o.messages.length - 1].seq;
  } catch { /* not JSON we know: send without an id */ }
  lastText = text;
  lastFrame = (id ? `id: ${id}\n` : '') + `data: ${text}\n\n`;
  return lastFrame;
}

// GET /events: keep the response open and push events into it
function handleEvents(req, res) {
  if (req.method !== 'GET') return reply(res, 405, { error: 'use GET' });
  const url = new URL(req.url, 'http://x');
  // Who is this? A bad token gets a plain 401 BEFORE any event stream is opened
  const name = auth.userForToken(url.searchParams.get('token'));
  if (!name) return reply(res, 401, { error: 'not logged in' });
  const lastSeq = Math.max(Number(url.searchParams.get('lastSeq')) || 0,
                           Number(req.headers['last-event-id']) || 0);
  const sid = String(url.searchParams.get('sid') || '').slice(0, 64) || null;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',   // if a proxy sits in front: do not hold events back
  });
  res.write('retry: 2000\n\n');   // reconnect delay, same 2 s as the WebSocket client

  // A tiny object that looks like a WebSocket to protocol.js
  const client = {
    kind: 'sse', OPEN: 1, readyState: 1, sid, lastRx: Date.now(),
    send(text) { if (!res.writableEnded && !res.destroyed) res.write(frame(text)); },
    drop() { res.destroy(); },   // fires res 'close' below, which does all the cleaning up
  };
  if (sid) streams.set(sid, client);
  core.addClient(client);
  core.join(client, { name, lastSeq });

  // Keep-alive: SSE has no ping/pong, so we push a small event; the page treats silence as a dead link
  const timer = setInterval(() => client.send(JSON.stringify({ type: 'ping' })), cfg.HEARTBEAT_MS);

  // (res, not req: 'close' on req fires as soon as the GET is read; res 'close' = connection gone)
  res.on('close', () => {
    clearInterval(timer);
    client.readyState = 3;
    if (sid && streams.get(sid) === client) streams.delete(sid);
    core.removeClient(client);
  });
}

// Close every stream that has been silent for too long (the phone went away without saying goodbye)
setInterval(() => {
  const now = Date.now();
  for (const c of streams.values()) {
    if (now - c.lastRx > cfg.SSE_DEAD_MS) {
      console.log(`${c.username || 'Unknown client'} (sse) silent for ${cfg.SSE_DEAD_MS / 1000}s: closing the stream`);
      c.drop();
    }
  }
}, cfg.SSE_SWEEP_MS).unref();

// POST /send: one chat message (or ping, group_create, group_add, group_remove, delivered, read, typing, react) per HTTP request
function handleSend(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { error: 'use POST' });
  const name = auth.userForRequest(req);   // identity comes from the token, never from the body
  if (!name) return reply(res, 401, { error: 'not logged in' });

  readJson(req, res, cfg.MAX_PAYLOAD, (data, bytes) => {
    stats.bytesIn('sse', bytes);

    // The sender must have an open stream: otherwise the echo / ACK path does not exist yet.
    // 503 = "try again / reconnect", so the client keeps the message in its outbox.
    const sid = String(req.headers['x-stream-id'] || '').slice(0, 64);
    if (sid) {
      const stream = streams.get(sid);
      if (!stream || stream.username !== name) return reply(res, 503, { error: 'stream not open' });
      stream.lastRx = Date.now();   // any request on this stream is a sign of life
    } else if (!users.isOnline(name)) {
      return reply(res, 503, { error: 'not connected' });   // older clients without a stream id
    }

    if (data.type === 'ping') return reply(res, 200, { type: 'pong' });

    // The ticks ("delivered" / "read"), typing and reactions: the people who must hear about it are told by
    // the core (through their own streams or sockets); this request just gets a short OK.
    if (data.type === 'delivered' || data.type === 'read') { core.receipt(name, data); return reply(res, 200, { type: 'ok' }); }
    if (data.type === 'typing') { core.typing(name, data); return reply(res, 200, { type: 'ok' }); }
    if (data.type === 'react') { core.react(name, data); return reply(res, 200, { type: 'ok' }); }

    // Same typed JSON as the WebSocket frames: 'chat' (default), 'group_create', 'group_add' or 'group_remove'
    let result;
    if (!data.type || data.type === 'chat') result = core.chat(name, data, 'sse');
    else if (data.type === 'group_create') result = core.createGroup(name, data);
    else if (data.type === 'group_add' || data.type === 'group_remove') result = core.editGroup(name, data);
    else return reply(res, 400, { error: 'unknown type' });

    if (!result) return reply(res, 200, { type: 'ignored' });
    reply(res, ['ack', 'group_created', 'group_updated'].includes(result.type) ? 200 : 422, result);
  });
}

module.exports = { handleEvents, handleSend };
