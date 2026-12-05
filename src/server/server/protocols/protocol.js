// protocol.js - the protocol CORE, shared by both transports.
//   ws.js  = Protocol 1: JSON over WebSocket (one two-way connection)
//   sse.js = Protocol 2: HTTP POST /send (client -> server) + Server-Sent Events /events (server -> client)
// Both transports plug into the same functions below, so privacy, sequence numbers, duplicate
// detection and presence behave identically whichever protocol a client chose.
//
// A "client" here is any object with: send(text), readyState, OPEN, username, synced.
// A WebSocket is one; sse.js builds a small object that looks like one.
const cfg = require('../config');
const messages = require('../chat/messages');
const users = require('../accounts/users');
const groups = require('../chat/groups');
const stats = require('../metrics/stats');

const clients = new Set();   // every connected client, whatever transport it uses

// ---------- sending helpers ----------

// The ONE place every outgoing frame passes through, so the metrics (stats.js) count them all
function deliver(client, text) {
  client.send(text);
  stats.bytesOut(client.kind, Buffer.byteLength(text));
}

// Send one JSON object to one client (if it is still open)
function sendTo(client, obj) {
  if (client.readyState === client.OPEN) deliver(client, JSON.stringify(obj));
}

// Send a JSON object to every open client.
function broadcast(obj) {
  const text = JSON.stringify(obj);
  clients.forEach(c => { if (c.readyState === c.OPEN) deliver(c, text); });
}

// Store a message, then deliver it ONLY to the synced clients allowed to see it.
// (Not-yet-synced clients get it later, inside their history.)
function storeAndDeliver(type, text, from = null, to = null, id = null, group = null) {
  const msg = messages.store(type, text, from, to, id, group);
  const json = JSON.stringify(msg);
  clients.forEach(c => {
    if (c.readyState !== c.OPEN || !c.synced) return;
    if (messages.canSee(msg, c.username)) { deliver(c, json); stats.delivered(); }
  });
  return msg;
}

// Tell one client which groups it belongs to (each person only ever gets their own groups)
function sendGroups(client) {
  sendTo(client, { type: 'groups', groups: groups.listFor(client.username) });
}

// Tell every client the latest user list (sent whenever someone comes or goes)
function broadcastUsers() {
  broadcast({ type: 'users', users: users.list() });
}

// ---------- the protocol operations ----------

function addClient(client) {
  client.synced = false;    // true once this client has its history
  client.username = null;   // set by join()
  client.connectedAt = Date.now();
  clients.add(client);
  stats.connectionOpened(client.kind);
}

// Who is connected right now (for the /stats page)
function connectionList() {
  return [...clients].map(c => ({ name: c.username, transport: c.kind, since: c.connectedAt }));
}

// Who they are + the last message they have. Sends them everything they missed.
// data.name is an account name the transport has ALREADY verified (ws.js / sse.js check the login token).
function join(client, data) {
  if (client.username) return;   // already joined on this connection
  const name = String(data.name || '').trim().slice(0, 20) || 'Anonymous';
  client.username = name;

  sendGroups(client);   // before the history, so group names are known when group messages arrive

  // Send everything this client missed (only messages this name may see)
  const missed = messages.missedFor(name, data.lastSeq);
  sendTo(client, { type: 'history', messages: missed });
  client.synced = true;   // from now on live messages may be sent to this client
  console.log(`${name} joined (${client.kind || 'ws'}), sent ${missed.length} missed message(s)`);

  // Only announce when the person comes online, not for every extra device
  if (users.addDevice(name, client)) storeAndDeliver('system', `${name} joined`);
  broadcastUsers();
}

// A chat message from `username`.
// data.group = 'g3' -> group chat; else data.to missing/null = General, data.to = 'Sara' = private chat.
// Returns the reply for the sender: {type:'ack',id,seq} or {type:'nack',id,reason}, or null if the
// message had no id. The transport decides how to deliver the reply (WebSocket frame / HTTP response).
// `kind` ('ws' or 'sse') is only used for the metrics.
function chat(username, data, kind) {
  const id = typeof data.id === 'string' && data.id ? data.id.slice(0, 64) : null;
  // A nack tells the sender this message will never be accepted, so it stops resending it
  const nack = (reason) => { stats.messageRejected(); return id ? { type: 'nack', id, reason } : null; };

  if (!username) return nack('not joined');

  // Already stored (the client resent it after a reconnect)? Do not store it again, just re-ACK.
  const dup = id && messages.findDuplicate(username, id);
  if (dup) return { type: 'ack', id, seq: dup.seq };

  const text = String(data.text || '').trim().slice(0, cfg.MAX_TEXT);
  if (!text) return nack('empty message');

  const started = process.hrtime.bigint();   // for the latency metric: how long does the server need for this message?
  let to = null;
  let group = null;
  if (data.group) {
    group = String(data.group);
    // The server checks membership; the client's word is not enough
    if (!groups.isMember(group, username)) return nack('not a member of that group');
  } else if (data.to) {
    // Only allow private messages to people with an account, and not to yourself
    to = users.canonical(String(data.to).trim());
    if (!to || to === username) return nack('unknown recipient');
  }

  const msg = storeAndDeliver('chat', text, username, to, id, group);
  stats.messageAccepted(kind, Number(process.hrtime.bigint() - started) / 1e6);
  console.log(group ? 'Group message:' : to ? 'Private message:' : 'General message:', msg);
  return id ? { type: 'ack', id, seq: msg.seq } : null;   // "stored, you can forget it"
}

// Create a group: data = { name, members: [usernames] }. The creator is always a member.
// Returns {type:'group_created', group} or {type:'group_error', reason} for the creator.
function createGroup(username, data) {
  const error = (reason) => ({ type: 'group_error', reason });
  if (!username) return error('not joined');

  const name = String(data.name || '').trim().slice(0, groups.MAX_NAME);
  if (!name) return error('the group needs a name');

  const wanted = Array.isArray(data.members) ? data.members : [];
  // Turn each typed name into the account's real spelling; anything that is not an account is refused
  const typed = [...new Set(wanted.map(m => String(m).trim()))].filter(Boolean);
  const stranger = typed.find(m => !users.has(m));
  if (stranger) return error('unknown user: ' + stranger);
  const others = [...new Set(typed.map(m => users.canonical(m)))].filter(m => m !== username);
  if (others.length === 0) return error('pick at least one other member');
  if (others.length >= groups.MAX_MEMBERS) return error('too many members');

  const group = groups.create(name, username, others);
  console.log(`Group "${name}" (${group.id}) created by ${username}:`, group.members.join(', '));

  // Give every online member their updated group list
  clients.forEach(c => {
    if (c.readyState === c.OPEN && c.synced && group.members.includes(c.username)) sendGroups(c);
  });
  // A first line in the group's own chat log (offline members get it in their history)
  storeAndDeliver('system', `${username} created the group "${name}"`, null, null, null, group.id);

  return { type: 'group_created', group: { id: group.id, name: group.name, members: [...group.members] } };
}

// A client went away
function removeClient(client) {
  if (clients.delete(client)) stats.connectionClosed(client.kind);
  const name = client.username;
  console.log(`${name || 'Unknown client'} disconnected (${client.kind || 'ws'})`);
  if (!name) return;

  // Only announce when the person's LAST device disconnects
  if (users.removeDevice(name, client)) storeAndDeliver('system', `${name} left`);
  broadcastUsers();
}

module.exports = { clients, sendTo, addClient, connectionList, join, chat, createGroup, removeClient };
