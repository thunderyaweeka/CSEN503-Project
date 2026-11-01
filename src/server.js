const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// 1) HTTP server: sends index.html to any browser that opens the link
const server = http.createServer((req, res) => {
  fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
    if (err) { res.writeHead(500); return res.end('Error loading page'); }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(data);
  });
});

// 2) WebSocket server: shares the same port as the HTTP server
const wss = new WebSocketServer({ server });

wss.on('connection', (socket, req) => {
  console.log('Client connected from', req.socket.remoteAddress);
  wss.clients.forEach(c => c.send('client connected'));
  socket.on('message', (msg) => {
    console.log('Received:', msg.toString());
    wss.clients.forEach(c => c.send(msg.toString()));
  });

  socket.on('close', () => {
    console.log('A client disconnected');
    wss.clients.forEach(c => c.send('A client disconnected'));
  });
});

server.listen(3000, () => console.log('Server running on port 3000'));