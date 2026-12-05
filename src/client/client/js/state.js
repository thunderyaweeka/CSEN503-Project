// state.js - shared client state and constants
// (classic script: shares globals with the other files in client/js; load order is set in index.html)

const log = document.getElementById('log');
const sendBtn = document.getElementById('sendBtn');

let conn = null;      // the live connection: a WebSocket or an EventSource (see connection.js)
// Which application protocol we use: 'ws' = JSON over WebSocket, 'sse' = HTTP POST + Server-Sent Events
let transport = 'ws';
try { if (localStorage.getItem('transport') === 'sse') transport = 'sse'; } catch {}
let lastSeq = 0;      // highest message number this client has received
let username = null;
let token = null;     // login token from /login or /register: proves who we are to the server
let users = [];       // latest user list from the server

// Outbox: messages we sent that the server has not ACKed yet. They are resent after a reconnect.
const outbox = [];    // items: { id, text, to, ts, el }
let lastRx = Date.now();   // when we last heard anything from the server
let hbTimer = null;
const HEARTBEAT_MS = 4000, DEAD_AFTER_MS = 12000;   // ping every 4 s; no word from the server for 12 s = dead link
// (crypto.randomUUID is not available over plain http://192.168.x.x, so build our own id)
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

// ---------- Conversations ----------
// Every message belongs to one conversation:
//   'general'      -> the General chat (to = null)
//   'Sara'         -> my private chat with Sara
const GENERAL = 'general';
const chats = new Map();     // conversation key -> list of messages
const unread = new Map();    // conversation key -> number of unread messages
let activeChat = GENERAL;
let historyLoaded = false;   // don't count old history as "unread" on first load

// Conversation keys: 'general', a username (private chat), or 'group:<id>' (group chat)
const GROUP_PREFIX = 'group:';
let groups = [];   // the groups I belong to, from the server: { id, name, members }

function isGroupKey(key) { return key.startsWith(GROUP_PREFIX); }
function groupForKey(key) { return groups.find(g => g.id === key.slice(GROUP_PREFIX.length)); }
// Which conversation key does this outgoing item belong to?
function keyOfItem(item) { return item.group ? GROUP_PREFIX + item.group : (item.to || GENERAL); }
// What a message sent from conversation `key` must carry: { to, group }
function targetFor(key) {
  if (key === GENERAL) return { to: null, group: null };
  if (isGroupKey(key)) return { to: null, group: key.slice(GROUP_PREFIX.length) };
  return { to: key, group: null };
}

function chatKeyFor(msg) {
  if (msg.group) return GROUP_PREFIX + msg.group;      // group chat (including its system lines)
  if (!msg.to) return GENERAL;                       // General / system messages
  return msg.from === username ? msg.to : msg.from;  // the OTHER person in a private chat
}
