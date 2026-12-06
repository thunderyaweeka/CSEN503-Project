// messages.js - the message log. Messages live in the SQLite database (db.js), so they survive a
// server restart and every device of an account can load the full history.
const db = require('../storage/db');
const groups = require('./groups');

// Who is allowed to see a message?
//   group = 'g3'   -> group chat: only the members of that group (someone added later: only messages from then on)
//   to = null      -> General chat: everyone
//   to = 'Sara'    -> private chat: only the sender and Sara (on all their devices)
// (used for LIVE delivery; db.missedFor applies the same rule in SQL for the history)
function canSee(msg, name) {
  if (msg.group) return groups.isMember(msg.group, name, msg.seq);
  return msg.to === null || msg.from === name || msg.to === name;
}

// Save a message; the database gives it its sequence number. (Delivery is protocol.js's job.)
function store(type, text, from = null, to = null, id = null, group = null) {
  const msg = { type, seq: 0, from, to, text, ts: Date.now() };
  if (group) msg.group = group;   // group chat: `to` stays null, `group` names the group
  if (id) msg.id = id;            // client-chosen id, lets the sender recognise its own message
  msg.seq = db.addMessage(msg);
  return msg;
}

// The message this sender already stored under this id, if any (used to ignore resends)
function findDuplicate(sender, id) {
  return db.findDuplicate(sender, id);
}

// Everything `name` may see that is newer than lastSeq (sent on join / reconnect)
function missedFor(name, lastSeq) {
  return db.missedFor(name, lastSeq);
}

module.exports = { canSee, store, findDuplicate, missedFor };
