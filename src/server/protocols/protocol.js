// protocol.js - the protocol CORE, shared by both transports.
//   ws.js  = Protocol 1: JSON over WebSocket (one two-way connection)
//   sse.js = Protocol 2: HTTP POST /send (client -> server) + Server-Sent Events /events (server -> client)
// Both transports plug into the same functions below, so privacy, sequence numbers, duplicate
// detection, presence, the delivered/seen ticks, typing, replies and reactions behave identically
// whichever protocol a client chose.
//
// A "client" here is any object with: send(text), readyState, OPEN, username, synced.
// A WebSocket is one; sse.js builds a small object that looks like one.

const cfg = require('../config');
const messages = require('../chat/messages');
const users = require('../accounts/users');
const groups = require('../chat/groups');
const stats = require('../metrics/stats');
const db = require('../storage/db');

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

// Send a JSON object to every open device of ONE person (by account name)
function sendToUser(name, obj) {
  const text = JSON.stringify(obj);
  clients.forEach(c => {
    if (c.username === name && c.synced && c.readyState === c.OPEN) deliver(c, text);
  });
}

// Store a message, then deliver it ONLY to the synced clients allowed to see it.
// (Not-yet-synced clients get it later, inside their history.)
// `reply` = { seq, from, text } of the message being answered, or null.
function storeAndDeliver(type, text, from = null, to = null, id = null, group = null, reply = null) {
  const msg = messages.store(type, text, from, to, id, group);
  if (reply) {
    db.setReplyTo(msg.seq, reply.seq);   // remembered for the history of other devices
    msg.reply = reply;                   // and shown right now
  }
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

// ---------- delivered + seen receipts (the ticks) ----------
// "delivered" = the person's app CONFIRMED it holds every message up to a number   {type:'delivered', upTo}
// "seen"      = the person looked at one chat up to a number                       {type:'read', chat, upTo}
// Both are numbers that only go up, stored per person (db.js), so they survive restarts and work for people
// who are offline: the sender learns about a tick the moment the receiver's app reports it.
// General has no ticks (there is no single receiver), but a person's own seen-position in it is still stored
// so unread counts are right on every device.

// A chat as the browser names it:  'general' | 'Sara' (private chat) | 'group:g3'
// The same chat in the database:   'general' | 'user:Sara'          | 'group:g3'
// (the 'user:' prefix means a person called "g3" can never be confused with group g3)
function dbChat(me, clientChat) {
  const key = String(clientChat || '');
  if (key === 'general') return 'general';
  if (key.startsWith('group:')) {
    const id = key.slice(6);
    return groups.isMember(id, me) ? 'group:' + id : null;   // the server checks membership, not the client
  }
  const peer = users.canonical(key);
  return peer && peer !== me ? 'user:' + peer : null;
}
function clientChat(chat) { return chat.startsWith('user:') ? chat.slice(5) : chat; }
// Which chat does a stored message belong to, for the person `me`?
function chatOfMessage(msg, me) {
  if (msg.group) return 'group:' + msg.group;
  if (!msg.to) return 'general';
  return 'user:' + (msg.from === me ? msg.to : msg.from);
}
// A number from a client, made safe: a whole number between 0 and the newest message
function clampSeq(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.max(0, Math.min(n, db.maxSeq())) : 0;
}

// The first time someone connects, everything already in the log counts as seen (nobody wants
// "500 unread" on a brand-new account or right after this feature is switched on).
function baselineReads(name, missed) {
  const newest = new Map();
  missed.forEach(m => newest.set(chatOfMessage(m, name), m.seq));
  newest.forEach((seq, chat) => db.setRead(name, chat, seq));
  db.setDelivered(name, 0);   // creates the row, so this runs only once
}

// Everything the receipts need, in one frame: sent right after join, BEFORE the history
// (so the page already knows what is unread while it draws the messages).
function sendReceipts(client) {
  const me = client.username;
  const delivered = {};
  db.allDelivered().forEach(r => { delivered[r.user] = r.seq; });
  const mine = {};
  db.readsOf(me).forEach(r => { mine[clientChat(r.chat)] = r.seq; });        // where I have read up to
  const read = [];                                                          // how far the others have read my chats
  db.readsOnChat('user:' + me).forEach(r => read.push({ user: r.user, chat: r.user, seq: r.seq }));
  db.groupReadsFor(me).forEach(r => read.push({ user: r.user, chat: r.chat, seq: r.seq }));
  sendTo(client, { type: 'receipts', delivered, read, mine });
}

// `user`'s app says it now holds every message up to `upTo`
function markDelivered(user, upTo) {
  const n = clampSeq(upTo);
  const old = db.getDelivered(user);
  if (n <= old) return;
  db.setDelivered(user, n);
  // Only the people who sent those messages need to hear about it
  db.sendersTo(user, old, n).forEach(sender => sendToUser(sender, { type: 'receipt', user, delivered: n }));
}

// `user` has looked at `chat` up to `upTo`
function markRead(user, chat, upTo) {
  const key = dbChat(user, chat);
  if (!key) return;                                  // not a chat this person can be in
  const n = clampSeq(upTo);
  markDelivered(user, n);                            // having read it means it arrived
  if (n <= db.getRead(user, key)) return;
  db.setRead(user, key, n);
  sendToUser(user, { type: 'read_cursor', chat: clientChat(key), upTo: n });   // their other devices clear the unread badge
  if (key.startsWith('user:')) {
    sendToUser(key.slice(5), { type: 'receipt', user, chat: user, read: n });
  } else if (key.startsWith('group:')) {
    const group = groups.listFor(user).find(g => 'group:' + g.id === key);
    (group ? group.members : []).filter(m => m !== user)
      .forEach(m => sendToUser(m, { type: 'receipt', user, chat: key, read: n }));
  }
}

// Entry point for both transports: data = { type: 'delivered', upTo } or { type: 'read', chat, upTo }
function receipt(username, data) {
  if (!username) return;
  if (data.type === 'delivered') markDelivered(username, data.upTo);
  else if (data.type === 'read') markRead(username, data.chat, data.upTo);
}

// ---------- typing ("Bob is typing...") ----------
// Never stored: a short-lived signal relayed to the people who are in that chat, who show it for a few seconds.
// data = { chat, on } where chat is named the way the browser names it. The receivers are told the chat
// from THEIR point of view: a private chat is named after the typist, General and groups keep their key.
const typingAt = new Map();   // username -> when they last sent "typing", so a flood of frames is ignored
function typing(username, data) {
  if (!username) return;
  const on = data.on !== false;
  if (on) {
    if (Date.now() - (typingAt.get(username) || 0) < 800) return;   // at most about one frame per second per person
    typingAt.set(username, Date.now());
  } else {
    typingAt.delete(username);
  }
  const key = dbChat(username, data.chat);
  if (!key) return;                                   // not a chat this person is in
  const frame = JSON.stringify({ type: 'typing', user: username, chat: key.startsWith('user:') ? username : key, on });
  clients.forEach(c => {
    if (c.readyState !== c.OPEN || !c.synced || c.username === username) return;
    const here = key === 'general'
      || (key.startsWith('user:') && c.username === key.slice(5))
      || (key.startsWith('group:') && groups.isMember(key.slice(6), c.username));
    if (here) deliver(c, frame);
  });
}

// ---------- reactions ----------
// One emoji per person per message. Tapping the same emoji again removes it; tapping another replaces it.
// Only these emoji are accepted, so nobody can store arbitrary text through this door.
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

// The whole snapshot, sent right after join before the history, so every bubble is drawn with its reactions
function sendReactions(client) {
  sendTo(client, { type: 'reactions', list: db.reactionsFor(client.username) });
}

// data = { seq, emoji }. Everyone who can see that message gets {type:'reaction', seq, user, emoji|null}.
function react(username, data) {
  if (!username) return;
  const seq = Math.floor(Number(data.seq));
  if (!Number.isSafeInteger(seq) || seq < 1) return;
  if (typeof data.emoji !== 'string' || !REACTIONS.includes(data.emoji)) return;
  const msg = db.getMessage(seq);
  if (!msg || msg.type !== 'chat' || !messages.canSee(msg, username)) return;   // you can only react to what you can see
  let now = data.emoji;
  if (db.getReaction(seq, username) === data.emoji) { db.clearReaction(seq, username); now = null; }
  else db.setReaction(seq, username, data.emoji);
  const frame = JSON.stringify({ type: 'reaction', seq, user: username, emoji: now });
  clients.forEach(c => {
    if (c.readyState === c.OPEN && c.synced && messages.canSee(msg, c.username)) deliver(c, frame);
  });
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
  // Send everything this client missed (only messages this name may see).
  // lastSeq comes from the client: anything that is not a plain positive number counts as 0 (send everything)
  const last = Math.floor(Number(data.lastSeq));
  const missed = messages.missedFor(name, Number.isSafeInteger(last) && last > 0 ? last : 0);
  if (!db.hasDelivery(name)) baselineReads(name, missed);
  sendReceipts(client);   // before the history, so unread counts are known while the messages are drawn
  sendReactions(client);  // ...and so are the reactions, so each bubble is drawn complete
  sendTo(client, { type: 'history', messages: missed });
  client.synced = true;   // from now on live messages may be sent to this client
  console.log(`${name} joined (${client.kind || 'ws'}), sent ${missed.length} missed message(s)`);
  // Only announce when the person comes online, not for every extra device
  if (users.addDevice(name, client)) storeAndDeliver('system', `${name} joined`);
  broadcastUsers();
}

// Is `target` (a stored message) in the SAME conversation the new message is being sent to?
// A reply may only quote a message from its own chat: otherwise a quote would leak a private message.
function sameChat(target, me, to, group) {
  if (group) return target.group === group;
  if (target.group) return false;
  if (to) return target.to !== null && ((target.from === me && target.to === to) || (target.from === to && target.to === me));
  return target.to === null;   // General
}

// A chat message from `username`.
// data.group = 'g3' -> group chat; else data.to missing/null = General, data.to = 'Sara' = private chat.
// data.replyTo = the seq of the message being answered (optional).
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

  // Stored exactly as typed (leading/trailing spaces, tabs and blank lines included); only an all-blank message is refused
  const text = String(data.text || '').slice(0, cfg.MAX_TEXT);
  if (!text.trim()) return nack('empty message');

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

  // A reply: the quoted message must exist, be a real chat line, and belong to this same chat
  let reply = null;
  if (data.replyTo !== undefined && data.replyTo !== null && data.replyTo !== '') {
    const wanted = Math.floor(Number(data.replyTo));
    const target = Number.isSafeInteger(wanted) ? db.getMessage(wanted) : null;   // junk like "abc" or 1e999 finds nothing
    if (!target || target.type !== 'chat' || !sameChat(target, username, to, group)) return nack('cannot reply to that message');
    reply = { seq: target.seq, from: target.from, text: target.text.length > 140 ? target.text.slice(0, 140) + '…' : target.text };
  }

  const msg = storeAndDeliver('chat', text, username, to, id, group, reply);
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
  return { type: 'group_created', group: groups.get(group.id) };
}

// The group's creator adds or removes people:
//   { type: 'group_add',    group: 'g3', members: ['Cy', ...] }
//   { type: 'group_remove', group: 'g3', member: 'Bob' }
// Someone added sees the group's messages from that moment on (not the older ones); someone removed loses the
// group and its messages. Returns {type:'group_updated', group} or {type:'group_error', reason} for the creator.
function editGroup(username, data) {
  const error = (reason) => ({ type: 'group_error', reason });
  if (!username) return error('not joined');
  const group = groups.get(String(data.group || ''));
  // A non-member is told the same as for a group that does not exist: it does not learn which groups exist
  if (!group || !group.members.includes(username)) return error('no such group');
  if (group.createdBy !== username) return error('only the creator of the group can change its members');
  const before = group.members;
  // Everyone who was or is in the group gets their new group list (a removed person: without it)
  const sendLists = () => {
    const now = groups.get(group.id).members;
    clients.forEach(c => {
      if (c.readyState === c.OPEN && c.synced && (before.includes(c.username) || now.includes(c.username))) sendGroups(c);
    });
  };

  if (data.type === 'group_add') {
    const typed = [...new Set((Array.isArray(data.members) ? data.members : []).map(m => String(m).trim()))].filter(Boolean);
    const stranger = typed.find(m => !users.has(m));
    if (stranger) return error('unknown user: ' + stranger);
    const added = [...new Set(typed.map(m => users.canonical(m)))].filter(m => !before.includes(m));
    if (added.length === 0) return error('pick someone who is not in the group yet');
    if (before.length + added.length > groups.MAX_MEMBERS) return error('too many members');
    groups.addMembers(group.id, added);
    console.log(`${username} added ${added.join(', ')} to group ${group.id}`);
    sendLists();   // first, so the new members' apps know the group before its first message arrives
    // Stored AFTER the add, so the new members see this line: it is the first message of the group they get
    storeAndDeliver('system', `${username} added ${added.join(', ')}`, null, null, null, group.id);
  } else {
    const who = users.canonical(String(data.member || '').trim());
    if (!who || !before.includes(who)) return error('that person is not in the group');
    if (who === username) return error('the creator cannot be removed');
    // Stored BEFORE the removal, so the removed person's open app still shows why the group disappears
    storeAndDeliver('system', `${username} removed ${who}`, null, null, null, group.id);
    groups.removeMember(group.id, who);
    console.log(`${username} removed ${who} from group ${group.id}`);
    sendLists();
  }
  return { type: 'group_updated', group: groups.get(group.id) };
}

// A client went away
function removeClient(client) {
  if (clients.delete(client)) stats.connectionClosed(client.kind);
  const name = client.username;
  console.log(`${name || 'Unknown client'} disconnected (${client.kind || 'ws'})`);
  if (!name) return;
  // Only announce when the person's LAST device disconnects
  if (users.removeDevice(name, client)) {
    typingAt.delete(name);
    storeAndDeliver('system', `${name} left`);
  }
  broadcastUsers();
}

module.exports = { clients, sendTo, addClient, connectionList, join, chat, createGroup, editGroup, receipt, typing, react, removeClient };
