// groups.js - named groups with a member list, stored in the database (db.js).
// A group message carries `group: <id>` and is visible only to the group's members.
const db = require('../storage/db');

const MAX_NAME = 30;      // longest group name (characters)
const MAX_MEMBERS = 30;   // most people in one group

// `others` must already be valid account names (protocol.js checks that)
function create(name, creator, others) { return db.createGroup(name, creator, others); }
// With a seq: was `name` already in the group when that message was sent? (members added later do not see older ones)
function isMember(id, name, seq) { return db.isGroupMember(id, name, seq); }
function get(id) { return db.getGroup(id); }   // { id, name, createdBy, members, joined } or null
// The groups `name` belongs to (what that person is allowed to see)
function listFor(name) { return db.groupsOf(name); }
// Only the creator changes the member list (protocol.js checks that); `names` must be valid account names
function addMembers(id, names) { db.addMembers(id, names); }
function removeMember(id, name) { db.removeMember(id, name); }

module.exports = { MAX_NAME, MAX_MEMBERS, create, isMember, get, listFor, addMembers, removeMember };
