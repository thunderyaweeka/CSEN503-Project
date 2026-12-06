// db.js - the SQLite database: accounts, login sessions, messages, groups, receipts, reactions.
// Uses Node's built-in `node:sqlite` module (Node 22.5 or newer), so there is nothing extra to install.
// Every other file talks to the database ONLY through the functions exported here.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const cfg = require('../config');

fs.mkdirSync(path.dirname(cfg.DB_FILE), { recursive: true });
const db = new DatabaseSync(cfg.DB_FILE);
db.exec('PRAGMA journal_mode = WAL');    // readers do not block the writer, and a crash cannot corrupt the file

// ---------- Schema (created on the first start, left alone afterwards) ----------
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    name       TEXT PRIMARY KEY COLLATE NOCASE,   -- "Sara" and "sara" are the same account
    salt       TEXT NOT NULL,                     -- random per user
    hash       TEXT NOT NULL,                     -- scrypt(password, salt): the password itself is never stored
    created_at INTEGER NOT NULL,
    last_seen  INTEGER                            -- when their last device disconnected
  );
  CREATE TABLE IF NOT EXISTS sessions (           -- one row per logged-in browser
    token_hash TEXT PRIMARY KEY,                  -- sha256 of the token: a stolen DB file holds no usable tokens
    user       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT, -- the global sequence number reconnect-sync relies on
    type       TEXT NOT NULL,                     -- 'chat' or 'system'
    from_user  TEXT,                              -- NULL for system lines
    to_user    TEXT,                              -- NULL = General (or a group, see group_id)
    group_id   TEXT,                              -- 'g3' for a group message, else NULL
    text       TEXT NOT NULL,
    ts         INTEGER NOT NULL,
    client_id  TEXT,                              -- id the sender chose: makes a resent message a no-op
    reply_to   INTEGER                            -- seq of the message this one answers (NULL = not a reply)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_dup ON messages(from_user, client_id) WHERE client_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_user);
  CREATE TABLE IF NOT EXISTS groups (
    num        INTEGER PRIMARY KEY AUTOINCREMENT, -- the group's id is 'g' + num
    name       TEXT NOT NULL,
    created_by TEXT NOT NULL,
    ts         INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS group_members (
    group_num  INTEGER NOT NULL,
    user       TEXT NOT NULL,
    joined_seq INTEGER NOT NULL DEFAULT 0,        -- sees the group's messages from this seq on (0 = from the start)
    PRIMARY KEY (group_num, user)
  );
  -- Receipts (the ticks): two numbers per person that only ever go up.
  CREATE TABLE IF NOT EXISTS deliveries (
    user TEXT PRIMARY KEY COLLATE NOCASE,
    seq  INTEGER NOT NULL                         -- the person's app has CONFIRMED it holds every message up to this seq
  );
  CREATE TABLE IF NOT EXISTS reads (
    user TEXT NOT NULL COLLATE NOCASE,
    chat TEXT NOT NULL,                           -- 'general', 'user:Sara' (private chat with Sara) or 'group:g3'
    seq  INTEGER NOT NULL,                        -- the person has SEEN that chat up to this seq
    PRIMARY KEY (user, chat)
  );
  -- Emoji reactions: at most ONE per person per message (tapping another emoji replaces it).
  CREATE TABLE IF NOT EXISTS reactions (
    seq   INTEGER NOT NULL,                       -- the message that was reacted to
    user  TEXT NOT NULL COLLATE NOCASE,
    emoji TEXT NOT NULL,
    PRIMARY KEY (seq, user)
  );
`);
// A database file from before replies existed has no reply_to column: add it once. Old messages keep NULL.
if (!db.prepare('PRAGMA table_info(messages)').all().some(c => c.name === 'reply_to')) {
  db.exec('ALTER TABLE messages ADD COLUMN reply_to INTEGER');
}
// Same for a file from before members could be added later: existing members keep 0 (they see everything).
if (!db.prepare('PRAGMA table_info(group_members)').all().some(c => c.name === 'joined_seq')) {
  db.exec('ALTER TABLE group_members ADD COLUMN joined_seq INTEGER NOT NULL DEFAULT 0');
}

// Prepared statements: the SQL is parsed once, and values are passed separately from the SQL text,
// which is what makes SQL injection impossible (a message containing "'; DROP TABLE" is just text).
// Who may see a message (the same rule as canSee() in messages.js, written as SQL): General and my private
// chats, plus the groups I am in, from the moment I was added. Used for history and for the reactions snapshot.
const IN_GROUP = (seq, me) => `EXISTS (SELECT 1 FROM group_members gm
          WHERE 'g' || gm.group_num = m.group_id AND gm.user = ${me} AND ${seq} >= gm.joined_seq)`;
const VISIBLE = `(
       (m.group_id IS NULL AND (m.to_user IS NULL OR m.from_user = @me OR m.to_user = @me))
    OR (m.group_id IS NOT NULL AND ${IN_GROUP('m.seq', '@me')})
)`;
const q = {
  addUser:      db.prepare('INSERT INTO users (name, salt, hash, created_at) VALUES (?, ?, ?, ?)'),
  getUser:      db.prepare('SELECT name, salt, hash FROM users WHERE name = ?'),
  allUsers:     db.prepare('SELECT name, last_seen FROM users ORDER BY name'),
  countUsers:   db.prepare('SELECT COUNT(*) AS n FROM users'),
  setLastSeen:  db.prepare('UPDATE users SET last_seen = ? WHERE name = ?'),
  addSession:   db.prepare('INSERT INTO sessions (token_hash, user, created_at) VALUES (?, ?, ?)'),
  getSession:   db.prepare('SELECT user, created_at FROM sessions WHERE token_hash = ?'),
  delSession:   db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  addMessage:   db.prepare('INSERT INTO messages (type, from_user, to_user, group_id, text, ts, client_id) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  setReplyTo:   db.prepare('UPDATE messages SET reply_to = ? WHERE seq = ?'),
  getDuplicate: db.prepare('SELECT seq FROM messages WHERE from_user = ? AND client_id = ?'),
  // The LEFT JOIN brings the quoted message along, so a reply can show "Bob: see you at 5" without a second query
  missed:       db.prepare(`
    SELECT m.*, r.from_user AS r_from, r.text AS r_text
      FROM messages m LEFT JOIN messages r ON r.seq = m.reply_to
     WHERE m.seq > @last AND ${VISIBLE}
     ORDER BY m.seq`),
  oneMessage:   db.prepare(`
    SELECT m.*, r.from_user AS r_from, r.text AS r_text
      FROM messages m LEFT JOIN messages r ON r.seq = m.reply_to
     WHERE m.seq = ?`),
  maxSeq:       db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM messages'),
  // Who sent the chat messages in (lo, hi] that `user` was meant to receive? (private to them, or in their groups)
  sendersTo:    db.prepare(`
    SELECT DISTINCT from_user FROM messages m
     WHERE type = 'chat' AND seq > @lo AND seq <= @hi AND from_user IS NOT NULL AND from_user != @me
       AND ( (group_id IS NULL AND to_user = @me)
          OR (group_id IS NOT NULL AND ${IN_GROUP('m.seq', '@me')}) )`),
  addGroup:     db.prepare('INSERT INTO groups (name, created_by, ts) VALUES (?, ?, ?)'),
  addMember:    db.prepare('INSERT INTO group_members (group_num, user, joined_seq) VALUES (?, ?, ?)'),
  delMember:    db.prepare('DELETE FROM group_members WHERE group_num = ? AND user = ?'),
  isMember:     db.prepare('SELECT joined_seq FROM group_members WHERE group_num = ? AND user = ?'),
  getGroup:     db.prepare('SELECT num, name, created_by FROM groups WHERE num = ?'),
  groupsOf:     db.prepare(`SELECT g.num, g.name, g.created_by FROM groups g JOIN group_members m ON m.group_num = g.num
                            WHERE m.user = ? ORDER BY g.num`),
  membersOf:    db.prepare('SELECT user, joined_seq FROM group_members WHERE group_num = ? ORDER BY rowid'),
  getDelivered: db.prepare('SELECT seq FROM deliveries WHERE user = ?'),
  setDelivered: db.prepare('INSERT INTO deliveries (user, seq) VALUES (?, ?) ON CONFLICT(user) DO UPDATE SET seq = MAX(seq, excluded.seq)'),
  allDelivered: db.prepare('SELECT user, seq FROM deliveries'),
  getRead:      db.prepare('SELECT seq FROM reads WHERE user = ? AND chat = ?'),
  setRead:      db.prepare('INSERT INTO reads (user, chat, seq) VALUES (?, ?, ?) ON CONFLICT(user, chat) DO UPDATE SET seq = MAX(seq, excluded.seq)'),
  readsOf:      db.prepare('SELECT chat, seq FROM reads WHERE user = ?'),
  readsOnChat:  db.prepare('SELECT user, seq FROM reads WHERE chat = ?'),
  groupReads:   db.prepare(`SELECT user, chat, seq FROM reads WHERE user != ?
                            AND chat IN (SELECT 'group:g' || group_num FROM group_members WHERE user = ?)`),
  getReaction:  db.prepare('SELECT emoji FROM reactions WHERE seq = ? AND user = ?'),
  setReaction:  db.prepare('INSERT INTO reactions (seq, user, emoji) VALUES (?, ?, ?) ON CONFLICT(seq, user) DO UPDATE SET emoji = excluded.emoji'),
  delReaction:  db.prepare('DELETE FROM reactions WHERE seq = ? AND user = ?'),
  reactionsFor: db.prepare(`SELECT r.seq, r.user, r.emoji FROM reactions r JOIN messages m ON m.seq = r.seq
                            WHERE ${VISIBLE} ORDER BY r.seq`),
};

// ---------- Accounts ----------
function addUser(name, salt, hash) { q.addUser.run(name, salt, hash, Date.now()); }   // throws if the name is taken
function getUser(name) { return q.getUser.get(name) || null; }
function canonicalName(name) { const u = q.getUser.get(String(name)); return u ? u.name : null; }  // "sara" -> "Sara"
function listUsers() { return q.allUsers.all(); }
function countUsers() { return q.countUsers.get().n; }
function setLastSeen(name, ts) { q.setLastSeen.run(ts, name); }

// ---------- Login sessions ----------
function addSession(tokenHash, user) { q.addSession.run(tokenHash, user, Date.now()); }
function getSession(tokenHash) { return q.getSession.get(tokenHash) || null; }
function deleteSession(tokenHash) { q.delSession.run(tokenHash); }

// ---------- Messages ----------
const QUOTE_CHARS = 140;   // a reply carries only the start of the message it quotes
const clip = (text) => (text.length > QUOTE_CHARS ? text.slice(0, QUOTE_CHARS) + '…' : text);

// Database row -> the message object the protocol sends (same shape as before the database existed)
function toMessage(r) {
  const msg = { type: r.type, seq: r.seq, from: r.from_user, to: r.to_user, text: r.text, ts: r.ts };
  if (r.group_id) msg.group = r.group_id;
  if (r.client_id) msg.id = r.client_id;
  if (r.reply_to && r.r_from) msg.reply = { seq: r.reply_to, from: r.r_from, text: clip(r.r_text) };
  return msg;
}
function addMessage(m) {
  const info = q.addMessage.run(m.type, m.from, m.to, m.group || null, m.text, m.ts, m.id || null);
  return Number(info.lastInsertRowid);   // the new row's seq
}
function setReplyTo(seq, target) { q.setReplyTo.run(target, seq); }
function getMessage(seq) { const r = q.oneMessage.get(seq); return r ? toMessage(r) : null; }
function findDuplicate(sender, clientId) { return q.getDuplicate.get(sender, clientId) || null; }
function missedFor(name, lastSeq) { return q.missed.all({ last: lastSeq || 0, me: name }).map(toMessage); }
function maxSeq() { return q.maxSeq.get().n; }

// ---------- Groups ----------
const groupNum = (id) => Number(String(id).slice(1)) || 0;   // 'g3' -> 3
function createGroup(name, creator, others) {
  const ts = Date.now();
  db.exec('BEGIN');    // the group and ALL its members are saved together, or not at all
  try {
    const num = Number(q.addGroup.run(name, creator, ts).lastInsertRowid);
    [creator, ...others].forEach(m => q.addMember.run(num, m, 0));
    db.exec('COMMIT');
    return { id: 'g' + num, name, members: [creator, ...others], createdBy: creator, ts };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
// Is `name` in the group? With a seq: may they see THAT message (were they already in when it was sent)?
function isGroupMember(id, name, seq) {
  const r = q.isMember.get(groupNum(id), name);
  return !!r && (seq === undefined || seq >= r.joined_seq);
}
// One group as the protocol sends it. `joined` = when each member was added (0 = from the start),
// which the app needs so a later member does not hold back the ticks of messages sent before they came.
function toGroup(g) {
  const rows = q.membersOf.all(g.num);
  const joined = {};
  rows.forEach(r => { if (r.joined_seq) joined[r.user] = r.joined_seq; });
  return { id: 'g' + g.num, name: g.name, createdBy: g.created_by, members: rows.map(r => r.user), joined };
}
function getGroup(id) { const g = q.getGroup.get(groupNum(id)); return g ? toGroup(g) : null; }
function groupsOf(name) { return q.groupsOf.all(name).map(toGroup); }
// Add people to an existing group: they see its messages from the NEXT seq on, not the older ones
function addMembers(id, names) {
  const from = maxSeq() + 1;
  db.exec('BEGIN');    // all of them, or none
  try {
    names.forEach(n => q.addMember.run(groupNum(id), n, from));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
function removeMember(id, name) { q.delMember.run(groupNum(id), name); }

// ---------- Receipts: delivered + seen ----------
// Both kinds only move forward (MAX in the SQL), so a late or repeated report can never undo a tick.
function hasDelivery(user) { return !!q.getDelivered.get(user); }          // has this person ever reported anything?
function getDelivered(user) { const r = q.getDelivered.get(user); return r ? r.seq : 0; }
function setDelivered(user, seq) { q.setDelivered.run(user, seq); }
function allDelivered() { return q.allDelivered.all(); }
function getRead(user, chat) { const r = q.getRead.get(user, chat); return r ? r.seq : 0; }
function setRead(user, chat, seq) { q.setRead.run(user, chat, seq); }
function readsOf(user) { return q.readsOf.all(user); }                      // [{ chat, seq }] my own seen-positions
function readsOnChat(chat) { return q.readsOnChat.all(chat); }              // [{ user, seq }] who has seen this chat, and how far
function groupReadsFor(user) { return q.groupReads.all(user, user); }       // [{ user, chat, seq }] the others' positions in my groups
function sendersTo(user, lo, hi) { return q.sendersTo.all({ lo, hi, me: user }).map(r => r.from_user); }

// ---------- Reactions ----------
function getReaction(seq, user) { const r = q.getReaction.get(seq, user); return r ? r.emoji : null; }
function setReaction(seq, user, emoji) { q.setReaction.run(seq, user, emoji); }
function clearReaction(seq, user) { q.delReaction.run(seq, user); }
function reactionsFor(user) { return q.reactionsFor.all({ me: user }); }    // [{ seq, user, emoji }] on every message this person may see

module.exports = {
  addUser, getUser, canonicalName, listUsers, countUsers, setLastSeen,
  addSession, getSession, deleteSession,
  addMessage, setReplyTo, getMessage, findDuplicate, missedFor, maxSeq,
  createGroup, isGroupMember, getGroup, groupsOf, addMembers, removeMember,
  hasDelivery, getDelivered, setDelivered, allDelivered, getRead, setRead, readsOf, readsOnChat, groupReadsFor, sendersTo,
  getReaction, setReaction, clearReaction, reactionsFor,
};
