// server.js - entry point: one port, serves the page (HTTP), the accounts (HTTP), the metrics page,
// the chat over WebSocket (protocol 1) and the chat over HTTP POST + Server-Sent Events (protocol 2).
//   server/protocols/  protocol.js (shared core), ws.js (protocol 1), sse.js (protocol 2)
//   server/accounts/   auth.js (register / login / token), users.js (who is online)
//   server/chat/       messages.js (message log + privacy rule), groups.js (group chat)
//   server/storage/    db.js (SQLite)        server/metrics/  stats.js (live metrics, /stats)
//   server/http/       static.js (serves client/), httpjson.js     server/config.js  tunable numbers
const http = require('http');
const { WebSocketServer } = require('ws');
const cfg = require('./server/config');
const { serveStatic } = require('./server/http/static');
const { reply } = require('./server/http/httpjson');
const db = require('./server/storage/db');
const auth = require('./server/accounts/auth');
const stats = require('./server/metrics/stats');
const core = require('./server/protocols/protocol');
const ws = require('./server/protocols/ws');
const sse = require('./server/protocols/sse');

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
