const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// ---- Message storage (in memory) ----
const messages = [];   // every chat and system message, in order
let nextSeq = 1;       // sequence number for the next message

// 1) HTTP server: sends index.html to any browser that opens the link
const server = http.createServer((req, res) => {
  fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
    if (err) { res.writeHead(500); return res.end('Error loading page'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});

// 2) WebSocket server: shares the same port as the HTTP server
const wss = new WebSocketServer({ server });

// Send a JSON object to every open client.
// onlySynced = true skips clients that haven't received their history yet.
function broadcast(obj, onlySynced = false) {
  const text = JSON.stringify(obj);
  wss.clients.forEach(c => {
    if (c.readyState !== c.OPEN) return;
    if (onlySynced && !c.synced) return;
    c.send(text);
  });
}

// Give a message a sequence number, save it, and send it to synced clients
function storeAndBroadcast(type, text, from = null) {
  const msg = { type, seq: nextSeq++, from, text, ts: Date.now() };
  messages.push(msg);
  broadcast(msg, true);
  return msg;
}

wss.on('connection', (socket, req) => {
  console.log('Client connected from', req.socket.remoteAddress);
  socket.synced = false;    // true once this client has its history
  socket.username = null;   // set when the client sends 'join'

  socket.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      console.log('Ignored invalid message:', raw.toString());
      return;
    }

    // First message from every client: who they are + last message they have
    if (data.type === 'join') {
      const name = String(data.name || '').trim().slice(0, 20) || 'Anonymous';
      socket.username = name;

      // Send everything this client missed
      const missed = messages.filter(m => m.seq > (data.lastSeq || 0));
      socket.send(JSON.stringify({ type: 'history', messages: missed }));
      socket.synced = true;
      console.log(`${name} joined, sent ${missed.length} missed message(s)`);

      storeAndBroadcast('system', `${name} joined`);
    }

    // A chat message (only accepted after the client has joined)
    else if (data.type === 'chat') {
      if (!socket.username) return;
      const text = String(data.text || '').trim();
      if (!text) return;   // ignore empty messages
      const msg = storeAndBroadcast('chat', text, socket.username);
      console.log('Stored and broadcast:', msg);
    }
  });

  socket.on('close', () => {
    console.log(`${socket.username || 'Unknown client'} disconnected`);
    if (socket.username) storeAndBroadcast('system', `${socket.username} left`);
  });

  // Without this, one client's error would crash the whole server
  socket.on('error', (err) => console.log('Socket error:', err.message));
});

server.listen(3000, () => console.log('Server running on port 3000'));