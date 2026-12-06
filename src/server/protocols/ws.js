// ws.js - Protocol 1: custom JSON over WebSocket.
// One two-way connection per client. Frames: join, chat, group_create, group_add, group_remove, delivered, read, typing, react, ping
// (client -> server); history, receipts, reactions, receipt, read_cursor, typing, reaction, chat, system, users,
// groups, ack, nack, group_created, group_updated, group_error, auth_error, pong (server -> client).

const cfg = require('../config');
const core = require('./protocol');
const auth = require('../accounts/auth');
const stats = require('../metrics/stats');

function onMessage(socket, raw) {
  stats.bytesIn('ws', raw.length);
  let data;
  try {
    data = JSON.parse(raw.toString());
  } catch {
    console.log('Ignored invalid message:', raw.toString());
    return;
  }
  if (!data || typeof data !== 'object') return;   // e.g. the text "null" parses fine but has no fields

  if (data.type === 'ping') core.sendTo(socket, { type: 'pong' });   // lets the browser notice a dead server
  else if (data.type === 'join') {
    // The login token proves who this is; the name inside the frame is never trusted
    const name = auth.userForToken(data.token);
    if (!name) {
      core.sendTo(socket, { type: 'auth_error', reason: 'please log in again' });
      return socket.close();
    }
    core.join(socket, { name, lastSeq: data.lastSeq });
  }
  else if (data.type === 'chat') {
    const reply = core.chat(socket.username, data, 'ws');
    if (reply) core.sendTo(socket, reply);   // the ACK / NACK travels back on the same connection
  }
  else if (data.type === 'group_create') {
    core.sendTo(socket, core.createGroup(socket.username, data));
  }
  else if (data.type === 'group_add' || data.type === 'group_remove') {
    core.sendTo(socket, core.editGroup(socket.username, data));   // only the group's creator may do this
  }
  else if (data.type === 'delivered' || data.type === 'read') {
    core.receipt(socket.username, data);     // the ticks: no reply needed, the sender is told by the core
  }
  else if (data.type === 'typing') core.typing(socket.username, data);   // relayed, never stored
  else if (data.type === 'react') core.react(socket.username, data);    // everyone who can see the message hears it
}

function attach(wss) {
  wss.on('connection', (socket, req) => {
    console.log('Client connected from', req.socket.remoteAddress);
    socket.kind = 'ws';
    socket.isAlive = true;    // heartbeat: true whenever the client answered the last ping
    core.addClient(socket);
    socket.on('pong', () => {
      socket.isAlive = true;
      if (socket.pingAt) stats.rtt(Date.now() - socket.pingAt);   // round-trip time of our ping, for the metrics
    });
    socket.on('message', (raw) => onMessage(socket, raw));
    socket.on('close', () => core.removeClient(socket));
    // Without this, one client's error would crash the whole server
    socket.on('error', (err) => console.log('Socket error:', err.message));
  });

  // Heartbeat: ping everyone every 5 s (cfg.HEARTBEAT_MS); a client that never answered the previous ping is dead
  // (e.g. phone lost Wi-Fi silently), so close it now instead of waiting for TCP to notice.
  setInterval(() => {
    wss.clients.forEach(c => {
      if (!c.isAlive) return c.terminate();   // fires 'close', which updates presence
      c.isAlive = false;
      c.pingAt = Date.now();
      c.ping();
    });
  }, cfg.HEARTBEAT_MS);
}

module.exports = { attach };
