// config.js - every tunable number in one place.
const path = require('path');

module.exports = {
  PORT: Number(process.env.PORT) || 3000,
  HEARTBEAT_MS: 5000,         // how often we ping every client (a dead phone is dropped within 5-10 s)
  MAX_TEXT: 2000,             // longest chat message we accept (characters)
  MAX_PAYLOAD: 16 * 1024,     // largest WebSocket frame / HTTP body we accept (bytes)

  // Database: one SQLite file (CHAT_DB lets the tests use a throw-away file)
  DB_FILE: process.env.CHAT_DB || path.join(__dirname, '..', 'data', 'chat.db'),

  // Accounts
  MIN_PASSWORD: 6,            // shortest password we accept (characters)
  MAX_PASSWORD: 100,          // longest (stops someone sending a 10 MB "password" to burn CPU)
  SESSION_DAYS: 30,           // how long a login token stays valid
  LOGIN_MAX_FAILS: 5,         // wrong passwords allowed per name + address ...
  LOGIN_LOCK_MS: 60 * 1000,   // ... before that name + address is locked out for this long

  // Metrics
  STATS_HISTORY_S: 60,        // seconds of per-second history kept for the /stats graphs
  STATS_LATENCY_SAMPLES: 500, // how many recent message timings the latency numbers use
};
