// groups.js - named groups with a member list, stored in the database (db.js).
// A group message carries `group: <id>` and is visible only to the group's members.
const db = require('../storage/db');

const MAX_NAME = 30;      // longest group name (characters)
const MAX_MEMBERS = 30;   // most people in one group

// `others` must already be valid account names (protocol.js checks that)
function create(name, creator, others) { return db.createGroup(name, creator, others); }
function isMember(id, name) { return db.isGroupMember(id, name); }
// The groups `name` belongs to (what that person is allowed to see)
function listFor(name) { return db.groupsOf(name); }

module.exports = { MAX_NAME, MAX_MEMBERS, create, isMember, listFor };
