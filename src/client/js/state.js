// state.js - shared client state and constants
// (classic script: shares globals with the other files in client/js; load order is set in index.html)

const log = document.getElementById('log');
const sendBtn = document.getElementById('sendBtn');
const appEl = document.getElementById('app');
let conn = null;      // the live connection: a WebSocket or an EventSource (see connection.js)

// Which application protocol we use: 'ws' = JSON over WebSocket, 'sse' = HTTP POST + Server-Sent Events
let transport = 'ws';
try { if (localStorage.getItem('transport') === 'sse') transport = 'sse'; } catch {}

let lastSeq = 0;      // highest message number this client has received
let username = null;
let token = null;     // login token from /login or /register: proves who we are to the server
let users = [];       // latest user list from the server

// Outbox: messages we sent that the server has not ACKed yet. They are resent after a reconnect.
const outbox = [];    // items: { id, text, to, group, replyTo, reply, ts, el }

let lastRx = Date.now();   // when we last heard anything from the server
let hbTimer = null;
// ping every 4 s; no word from the server for 12 s = dead link
const HEARTBEAT_MS = 4000, DEAD_AFTER_MS = 12000;

// (crypto.randomUUID is not available over plain http://192.168.x.x, so build our own id)
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

// A touch screen (phone / tablet): Enter makes a new line there, and the keyboard must not pop up by itself
const touchScreen = matchMedia('(pointer: coarse)').matches;

// ---------- Conversations ----------
// Every message belongs to one conversation:
//   'general'      -> the General chat (to = null)
//   'Sara'         -> my private chat with Sara
//   'group:g3'     -> a group chat
const GENERAL = 'general';
const GROUP_PREFIX = 'group:';
const chats = new Map();     // conversation key -> list of messages
const unread = new Map();    // conversation key -> number of unread messages
let activeChat = GENERAL;
let historyLoaded = false;   // false until the first history has been drawn

let groups = [];   // the groups I belong to, from the server: { id, name, members }
function isGroupKey(key) { return key.startsWith(GROUP_PREFIX); }
function groupForKey(key) { return groups.find(g => g.id === key.slice(GROUP_PREFIX.length)); }
function kindOf(key) { return key === GENERAL ? 'general' : isGroupKey(key) ? 'group' : 'private'; }
function chatTitle(key) { return key === GENERAL ? 'General' : isGroupKey(key) ? (groupForKey(key) || { name: 'Group' }).name : key; }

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

// ---------- Receipts (the ticks) and read positions ----------
// All of these are "up to which message number" values; they only ever grow.
const readUpTo = new Map();        // chat -> the newest message I have looked at (my own position)
const peerDelivered = new Map();   // person -> the newest message their app has confirmed receiving
const peerRead = new Map();        // chat -> Map(person -> the newest message they have looked at)
function setPeerRead(chat, user, seq) {
  if (!peerRead.has(chat)) peerRead.set(chat, new Map());
  const m = peerRead.get(chat);
  if (seq > (m.get(user) || 0)) m.set(user, seq);
}

// ---------- Typing, reactions, replies, alerts ----------
const REACTION_SET = ['👍', '❤️', '😂', '😮', '😢', '🙏'];   // the same list the server accepts
const reactions = new Map();   // message seq -> Map(person -> emoji): one reaction per person per message
const typingNow = new Map();   // chat -> Map(person -> timer): who is typing right now (see extras.js)
let replyingTo = null;         // the message the next one will answer: { seq, from, text }
let alertBatch = null;         // while a reconnect's history is being processed: the new messages, alerted once
let soundOn = true;            // sound + vibration for new messages (menu switch)
try { if (localStorage.getItem('sound') === 'off') soundOn = false; } catch {}
