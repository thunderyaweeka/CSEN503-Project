// db.js - the SQLite database: accounts, login sessions, messages, groups.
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
    client_id  TEXT                               -- id the sender chose: makes a resent message a no-op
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
    PRIMARY KEY (group_num, user)
  );
`);

// Prepared statements: the SQL is parsed once, and values are passed separately from the SQL text,
// which is what makes SQL injection impossible (a message containing "'; DROP TABLE" is just text).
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
  getDuplicate: db.prepare('SELECT seq FROM messages WHERE from_user = ? AND client_id = ?'),
  missed:       db.prepare(`
    SELECT * FROM messages WHERE seq > ? AND (
         (group_id IS NULL AND (to_user IS NULL OR from_user = ? OR to_user = ?))            -- General + my private chats
      OR (group_id IS NOT NULL AND group_id IN (SELECT 'g' || group_num FROM group_members WHERE user = ?))  -- my groups
    ) ORDER BY seq`),

  addGroup:     db.prepare('INSERT INTO groups (name, created_by, ts) VALUES (?, ?, ?)'),
  addMember:    db.prepare('INSERT INTO group_members (group_num, user) VALUES (?, ?)'),
  isMember:     db.prepare('SELECT 1 AS yes FROM group_members WHERE group_num = ? AND user = ?'),
  groupsOf:     db.prepare(`SELECT g.num, g.name FROM groups g JOIN group_members m ON m.group_num = g.num
                            WHERE m.user = ? ORDER BY g.num`),
  membersOf:    db.prepare('SELECT user FROM group_members WHERE group_num = ? ORDER BY rowid'),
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
// Database row -> the message object the protocol sends (same shape as before the database existed)
function toMessage(r) {
  const msg = { type: r.type, seq: r.seq, from: r.from_user, to: r.to_user, text: r.text, ts: r.ts };
  if (r.group_id) msg.group = r.group_id;
  if (r.client_id) msg.id = r.client_id;
  return msg;
}
function addMessage(m) {
  const info = q.addMessage.run(m.type, m.from, m.to, m.group || null, m.text, m.ts, m.id || null);
  return Number(info.lastInsertRowid);   // the new row's seq
}
function findDuplicate(sender, clientId) { return q.getDuplicate.get(sender, clientId) || null; }
function missedFor(name, lastSeq) { return q.missed.all(lastSeq || 0, name, name, name).map(toMessage); }

// ---------- Groups ----------
const groupNum = (id) => Number(String(id).slice(1)) || 0;   // 'g3' -> 3

function createGroup(name, creator, others) {
  const ts = Date.now();
  db.exec('BEGIN');    // the group and ALL its members are saved together, or not at all
  try {
    const num = Number(q.addGroup.run(name, creator, ts).lastInsertRowid);
    [creator, ...others].forEach(m => q.addMember.run(num, m));
    db.exec('COMMIT');
    return { id: 'g' + num, name, members: [creator, ...others], createdBy: creator, ts };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
function isGroupMember(id, name) { return !!q.isMember.get(groupNum(id), name); }
function groupsOf(name) {
  return q.groupsOf.all(name).map(g => ({
    id: 'g' + g.num, name: g.name, members: q.membersOf.all(g.num).map(r => r.user),
  }));
}

module.exports = {
  addUser, getUser, canonicalName, listUsers, countUsers, setLastSeen,
  addSession, getSession, deleteSession,
  addMessage, findDuplicate, missedFor,
  createGroup, isGroupMember, groupsOf,
};
