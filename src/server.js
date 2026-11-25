// server.js - entry point: one port, serves the page (HTTP), the accounts (HTTP), the metrics page,
// the chat over WebSocket (protocol 1) and the chat over HTTP POST + Server-Sent Events (protocol 2).
//   static.js   serves public/              protocol.js  shared protocol core (join, chat, delivery)
//   ws.js       protocol 1: WebSocket       sse.js       protocol 2: POST /send + GET /events
//   auth.js     register / login / token    db.js        SQLite: accounts, messages, groups
//   messages.js message log + privacy rule  users.js     who is online on which devices
//   stats.js    live metrics (/stats)       config.js    tunable numbers
const http = require('http');
const { WebSocketServer } = require('ws');
const cfg = require('./config');
const { serveStatic } = require('./static');
const { reply } = require('./httpjson');
const db = require('./db');
const auth = require('./auth');
const stats = require('./stats');
const core = require('./protocol');
const ws = require('./ws');
const sse = require('./sse');

// 1) HTTP server: the API endpoints, otherwise the client files
const server = http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (path === '/events') return sse.handleEvents(req, res);
  if (path === '/send') return sse.handleSend(req, res);
  if (path === '/register') return auth.handleRegister(req, res);
  if (path === '/login') return auth.handleLogin(req, res);
  if (path === '/logout') return auth.handleLogout(req, res);
  if (path === '/me') return auth.handleMe(req, res);
  if (path === '/stats.json') {   // what the /stats page polls once a second
    return reply(res, 200, { ...stats.snapshot(), registeredUsers: db.countUsers(), clients: core.connectionList() });
  }
  if (path === '/stats') req.url = '/stats.html';
  serveStatic(req, res);
});

// 2) WebSocket server: shares the same port as the HTTP server
const wss = new WebSocketServer({ server, maxPayload: cfg.MAX_PAYLOAD });
ws.attach(wss);

// A clear message instead of a stack trace when an old copy of the server is still running.
// (the ws library re-emits the HTTP server's errors on the WebSocket server, so listen on both)
function onListenError(err) {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${cfg.PORT} is already in use: close the other copy of the server first.`);
    process.exit(1);
  }
  throw err;
}
server.on('error', onListenError);
wss.on('error', onListenError);

server.listen(cfg.PORT, () => {
  console.log('Server running on port ' + cfg.PORT);
  console.log('Metrics page: http://localhost:' + cfg.PORT + '/stats');
});
