// users.js - who has an account, and who is online right now on how many devices.
// The account (db.js) is the identity: every device logged in as the same name is the same person.
// Here we only track the live part: name -> the set of that person's open connections.
const db = require('../storage/db');

const online = new Map();   // name -> Set of open connections

// The account's real spelling ("sara" -> "Sara"), or null if there is no such account
function canonical(name) { return db.canonicalName(name); }
function has(name) { return canonical(name) !== null; }

// Is at least one device of this person connected right now?
function isOnline(name) {
  const set = online.get(name);
  return !!set && set.size > 0;
}

// Register a device. Returns true if the person was offline before (so we announce "joined").
function addDevice(name, socket) {
  if (!online.has(name)) online.set(name, new Set());
  const set = online.get(name);
  const wasOffline = set.size === 0;
  set.add(socket);
  return wasOffline;
}

// Remove a device. Returns true if that was the person's LAST device (so we announce "left").
function removeDevice(name, socket) {
  const set = online.get(name);
  if (!set) return false;
  set.delete(socket);
  if (set.size === 0) { db.setLastSeen(name, Date.now()); return true; }
  return false;
}

// Everyone with an account, with online/offline status
function list() {
  return db.listUsers().map(u => {
    const devices = online.has(u.name) ? online.get(u.name).size : 0;
    return { name: u.name, online: devices > 0, devices, lastSeen: u.last_seen };
  });
}

module.exports = { canonical, has, isOnline, addDevice, removeDevice, list };
