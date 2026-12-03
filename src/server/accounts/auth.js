// auth.js - registration, login and "who is this request from?".
//   POST /register {name, password}  -> {name, token}     create an account and log in
//   POST /login    {name, password}  -> {name, token}     log in
//   GET  /me       (Authorization: Bearer <token>) -> {name}   is my saved login still valid?
//   POST /logout   (Authorization: Bearer <token>)          forget this login
// Passwords are never stored: only scrypt(password, random salt). A login hands out a random token that
// the browser keeps; every later request (WebSocket join, GET /events, POST /send) proves identity with it.
const crypto = require('crypto');
const cfg = require('../config');
const db = require('../storage/db');
const { reply, readJson } = require('../http/httpjson');

const NAME_RE = /^[\p{L}\p{N}_.-]{2,20}$/u;   // letters, digits, _ . -  (2-20 chars): no spaces or tricks

const scrypt = (password, salt) => new Promise((resolve, reject) =>
  crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key))));   // async: does not freeze the server
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// A new random token for a user; only its hash is stored
function newSession(name) {
  const token = crypto.randomBytes(32).toString('hex');
  db.addSession(sha256(token), name);
  return token;
}

// token -> username, or null if it is unknown or older than SESSION_DAYS
function userForToken(token) {
  if (typeof token !== 'string' || !token) return null;
  const s = db.getSession(sha256(token));
  if (!s) return null;
  if (Date.now() - s.created_at > cfg.SESSION_DAYS * 24 * 3600 * 1000) { db.deleteSession(sha256(token)); return null; }
  return s.user;
}

function tokenFromRequest(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}
function userForRequest(req) { return userForToken(tokenFromRequest(req)); }

// ---------- Brute-force protection: too many wrong passwords -> locked out for a minute ----------
const fails = new Map();   // "address|name" -> { count, until }
function lockedOut(key) {
  const f = fails.get(key);
  if (!f) return false;
  if (f.until && Date.now() > f.until) { fails.delete(key); return false; }
  return f.count >= cfg.LOGIN_MAX_FAILS;
}
function recordFail(key) {
  const f = fails.get(key) || { count: 0, until: 0 };
  f.count++;
  f.until = Date.now() + cfg.LOGIN_LOCK_MS;
  fails.set(key, f);
}

// ---------- Endpoints ----------
function handleRegister(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { error: 'use POST' });
  readJson(req, res, cfg.MAX_PAYLOAD, async (data) => {
    const name = String(data.name || '').trim();
    const password = String(data.password || '');
    if (!NAME_RE.test(name)) return reply(res, 422, { error: 'name must be 2-20 letters, digits, _ . or -' });
    if (password.length < cfg.MIN_PASSWORD) return reply(res, 422, { error: `password must be at least ${cfg.MIN_PASSWORD} characters` });
    if (password.length > cfg.MAX_PASSWORD) return reply(res, 422, { error: 'password is too long' });

    const salt = crypto.randomBytes(16).toString('hex');
    try {
      const hash = (await scrypt(password, salt)).toString('hex');
      db.addUser(name, salt, hash);
    } catch (err) {
      if (/UNIQUE|constraint/i.test(err.message)) return reply(res, 409, { error: 'that name is already taken' });
      console.log('Register error:', err.message);
      return reply(res, 500, { error: 'server error' });
    }
    console.log(`Account created: ${name}`);
    reply(res, 201, { name, token: newSession(name) });
  });
}

function handleLogin(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { error: 'use POST' });
  readJson(req, res, cfg.MAX_PAYLOAD, async (data) => {
    const typed = String(data.name || '').trim();
    const password = String(data.password || '');
    const key = req.socket.remoteAddress + '|' + typed.toLowerCase();
    if (lockedOut(key)) return reply(res, 429, { error: 'too many wrong passwords: wait a minute and try again' });

    const user = db.getUser(typed);
    // Same work and same message whether the name exists or not, so nobody can probe which names are taken
    const tried = password.length <= cfg.MAX_PASSWORD ? await scrypt(password, user ? user.salt : 'x') : Buffer.alloc(64);
    const ok = !!user && crypto.timingSafeEqual(tried, Buffer.from(user.hash, 'hex'));   // constant-time compare
    if (!ok) { recordFail(key); return reply(res, 401, { error: 'wrong name or password' }); }

    fails.delete(key);
    console.log(`Login: ${user.name}`);
    reply(res, 200, { name: user.name, token: newSession(user.name) });   // user.name = how it was registered ("sara" -> "Sara")
  });
}

function handleMe(req, res) {
  const name = userForRequest(req);
  if (!name) return reply(res, 401, { error: 'not logged in' });
  reply(res, 200, { name });
}

function handleLogout(req, res) {
  const token = tokenFromRequest(req);
  if (token) db.deleteSession(sha256(token));
  reply(res, 200, { ok: true });
}

module.exports = { handleRegister, handleLogin, handleMe, handleLogout, userForToken, userForRequest };
