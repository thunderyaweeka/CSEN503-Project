// test/perf.js - performance measurements for the report.
//   run:  node test/perf.js            (starts its own server on port 3998 with a throw-away database)
//   env:  CLIENTS=10 MSGS=200 node test/perf.js
//         TARGET=http://192.168.1.20:3000 node test/perf.js   (run the SAME test against the real server
//         over Wi-Fi from another machine: this gives the "distance" row of the report. It registers throw-away
//         accounts named perf-style names + a random suffix, so delete src/data afterwards or use a spare copy.)
//
// Three metrics, each measured for WebSocket (Protocol 1) and HTTP + SSE (Protocol 2):
//   1. End-to-end latency   : sender writes a message -> a second client receives it (ms, avg / p95 / max)
//   2. Bytes per message    : (a) application bytes the server received for one sent message (from /stats.json)
//                             (b) bytes on the wire for one message up + its ACK down (headers included, TCP/IP not)
//   3. Throughput           : messages per second the server accepted while N clients send at once
// Extra-feature comparison  : group chat fan-out latency (1 sender -> N members) vs General broadcast (1 -> N).
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const net = require('net');
const WebSocket = require('ws');

const TARGET = process.env.TARGET ? new URL(process.env.TARGET) : null;   // set = test a server that is already running
const HOST = TARGET ? TARGET.hostname : 'localhost';
const PORT = TARGET ? Number(TARGET.port || 80) : 3998;
const BASE = 'http://' + HOST + ':' + PORT;
const RUN = TARGET ? Math.random().toString(36).slice(2, 5) : '';   // keeps names unique on a server that keeps its accounts
const DB = path.join(os.tmpdir(), 'chat-perf-' + Date.now() + '.db');
const CLIENTS = Number(process.env.CLIENTS) || 10;
const MSGS = Number(process.env.MSGS) || 200;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let server;

async function startServer() {
  if (TARGET) return;
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT, CHAT_DB: DB }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', d => { if (String(d).includes('Server running')) resolve(); });
    server.on('exit', c => reject(new Error('server exited ' + c)));
    setTimeout(() => reject(new Error('server did not start')), 5000);
  });
}

const post = (url, body, token) => fetch(BASE + url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
  body: JSON.stringify(body),
});

async function register(name) {
  const r = await post('/register', { name: name + RUN, password: 'perf-pass' });
  return (await r.json()).token;
}

// A client that can send and report every chat message it receives, over either protocol.
// onChat(msg, receivedAtMs) is called for each live 'chat' message.
async function makeClient(kind, name, onChat) {
  const token = await register(name);
  const c = { kind, name, token };
  if (kind === 'ws') {
    const ws = new WebSocket('ws://' + HOST + ':' + PORT);
    ws.on('message', d => { const m = JSON.parse(d); if (m.type === 'chat') onChat(m, performance.now()); });
    await new Promise(r => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'join', token, lastSeq: 0 }));
    c.send = (o) => { ws.send(JSON.stringify({ type: 'chat', ...o })); return Promise.resolve(); };
    c.close = () => ws.close();
  } else {
    const res = await fetch(BASE + '/events?token=' + encodeURIComponent(token) + '&lastSeq=0');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    (async () => {
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ done: true }));
        if (done) return;
        buf += dec.decode(value);
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const line = buf.slice(0, i).split('\n').find(l => l.startsWith('data: '));
          buf = buf.slice(i + 2);
          if (!line) continue;
          const m = JSON.parse(line.slice(6));
          if (m.type === 'chat') onChat(m, performance.now());
        }
      }
    })();
    c.send = (o) => post('/send', { type: 'chat', ...o }, token).then(r => r.text());
    c.close = () => reader.cancel();
  }
  await sleep(100);
  return c;
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
function summarize(list) {
  const s = [...list].sort((a, b) => a - b);
  const avg = s.reduce((a, b) => a + b, 0) / s.length;
  return { n: s.length, avg: +avg.toFixed(2), p95: +pct(s, 0.95).toFixed(2), max: +s[s.length - 1].toFixed(2) };
}
async function stats() { return (await fetch(BASE + '/stats.json')).json(); }

// ---- Metric 1: end-to-end latency (one sender, one receiver, one message at a time) ----
async function latencyTest(kind) {
  const sent = new Map();   // text -> send time
  const lat = [];
  const tag = kind + 'L';
  const rx = await makeClient(kind, tag + 'rx', (m, t) => {
    if (m.from === tag + 'tx' + RUN && sent.has(m.text)) { lat.push(t - sent.get(m.text)); sent.delete(m.text); }
  });
  const tx = await makeClient(kind, tag + 'tx', () => {});
  for (let i = 0; i < MSGS; i++) {
    const text = 'lat-' + i;
    sent.set(text, performance.now());
    await tx.send({ id: tag + i, text });
    while (sent.has(text)) await sleep(0);   // wait until it arrives (one at a time = no queueing)
  }
  rx.close(); tx.close();
  await sleep(100);
  return summarize(lat);
}

// ---- Metric 2: bytes per message (server's own counters, delta over a fixed batch) ----
async function bytesTest(kind) {
  const tag = kind + 'B';
  const tx = await makeClient(kind, tag + 'tx', () => {});
  const before = (await stats()).byTransport[kind];
  const N = 100;
  for (let i = 0; i < N; i++) await tx.send({ id: tag + i, text: 'twenty chars here!!!' });   // 20-char text
  await sleep(300);
  const after = (await stats()).byTransport[kind];
  tx.close();
  await sleep(100);
  const msgs = after.messagesIn - before.messagesIn;
  return { msgs, bytesInPerMsg: +((after.bytesIn - before.bytesIn) / msgs).toFixed(1) };
}

// ---- Metric 2b: bytes on the wire for ONE message up + its ACK down, headers included ----
// Same 20-character message as bytesTest. TCP/IP headers are not counted for either protocol.
//   WebSocket: the real JSON lengths + the RFC 6455 frame headers: a client frame is 2 bytes + a 4-byte mask
//              (payload < 126 bytes), a server frame is 2 bytes. After the upgrade nothing else is sent.
//   HTTP + SSE: a real request on a raw TCP socket with typical mobile-browser headers; bytesWritten and
//              bytesRead of that socket are the request and the response exactly as they cross the wire.
const BROWSER_HEADERS = [
  'Host: 192.168.1.20:3000', 'Connection: keep-alive',
  'User-Agent: Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  'Content-Type: application/json', 'Accept: */*', 'Origin: http://192.168.1.20:3000', 'Referer: http://192.168.1.20:3000/',
  'Accept-Encoding: gzip, deflate', 'Accept-Language: en-US,en;q=0.9',
];
async function wireTest() {
  const text = 'twenty chars here!!!';
  // WebSocket
  const wsToken = await register('WireWs');
  const ws = new WebSocket('ws://' + HOST + ':' + PORT);
  let ackLen = 0;
  ws.on('message', d => { if (JSON.parse(d).type === 'ack') ackLen = Buffer.byteLength(d.toString()); });
  await new Promise(r => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'join', token: wsToken, lastSeq: 0 }));
  await sleep(100);
  const upJson = JSON.stringify({ type: 'chat', id: 'wire1', text });
  ws.send(upJson);
  await sleep(150);
  ws.close();
  const wsUp = Buffer.byteLength(upJson) + 2 + 4, wsDown = ackLen + 2;

  // HTTP + SSE: the sender needs an open stream, then one POST /send on a raw socket
  const sse = await makeClient('sse', 'WireSse', () => {});
  const body = JSON.stringify({ type: 'chat', id: 'wire1', text });
  const request = ['POST /send HTTP/1.1', ...BROWSER_HEADERS, 'Authorization: Bearer ' + sse.token,
    'Content-Length: ' + Buffer.byteLength(body), '', body].join('\r\n');
  const { up, down } = await new Promise((resolve, reject) => {
    const sock = net.connect(PORT, HOST, () => sock.write(request));
    let got = '';
    sock.on('data', d => {
      got += d.toString('latin1');
      const head = got.indexOf('\r\n\r\n');
      if (head < 0) return;
      const cl = /content-length: (\d+)/i.exec(got.slice(0, head));
      const done = cl ? got.length - head - 4 >= Number(cl[1]) : got.endsWith('0\r\n\r\n');
      if (done) { const r = { up: sock.bytesWritten, down: sock.bytesRead }; sock.destroy(); resolve(r); }
    });
    sock.on('error', reject);
    setTimeout(() => reject(new Error('no HTTP reply')), 3000);
  });
  sse.close();
  await sleep(100);
  return { ws: { up: wsUp, down: wsDown, total: wsUp + wsDown }, sse: { up, down, total: up + down } };
}

// ---- Metric 3: throughput (CLIENTS senders, each fires MSGS/CLIENTS... as fast as it can) ----
async function throughputTest(kind) {
  const tag = kind + 'T';
  let received = 0;
  const clients = [];
  for (let i = 0; i < CLIENTS; i++) clients.push(await makeClient(kind, tag + i, () => { received++; }));
  const per = Math.ceil((MSGS * 5) / CLIENTS);   // total = MSGS*5 messages, spread over all clients
  const t0 = performance.now();
  await Promise.all(clients.map(async (c, ci) => {
    for (let i = 0; i < per; i++) await c.send({ id: tag + ci + '-' + i, text: 'load ' + i });
  }));
  const sendMs = performance.now() - t0;
  const total = per * CLIENTS;
  // wait for the last deliveries (every client should receive every message)
  const want = total * CLIENTS;
  const deadline = Date.now() + 10000;
  while (received < want && Date.now() < deadline) await sleep(20);
  const allMs = performance.now() - t0;
  clients.forEach(c => c.close());
  await sleep(150);
  return {
    clients: CLIENTS, sent: total, msgPerSec: Math.round(total / (sendMs / 1000)),
    deliveredPct: +((received / want) * 100).toFixed(1), deliverySecs: +(allMs / 1000).toFixed(2),
  };
}

// ---- Extra feature: group chat fan-out vs General broadcast (WebSocket) ----
async function groupTest() {
  const lat = { general: [], group: [] };
  const sent = new Map();
  const members = [];
  const recvFor = (kind) => (m, t) => {
    if (sent.has(m.text) && m.text.startsWith(kind)) lat[kind].push(t - sent.get(m.text));
  };
  const tx = await makeClient('ws', 'GFtx', () => {});
  for (let i = 0; i < CLIENTS; i++) {
    members.push(await makeClient('ws', 'GFm' + i, (m, t) => {
      if (m.text.startsWith('general-')) recvFor('general')(m, t);
      else if (m.text.startsWith('group-')) recvFor('group')(m, t);
    }));
  }
  // create the group through the HTTP endpoint (group_create works on both protocols)
  await tx.send({ id: 'dummy', text: 'warm' });
  const gr = await (await post('/send', { type: 'group_create', name: 'perf', members: members.map(m => m.name + RUN) }, tx.token)).json();
  const gid = gr.group && gr.group.id;
  await sleep(200);
  for (let i = 0; i < MSGS / 2; i++) {
    for (const kind of ['general', 'group']) {
      const text = kind + '-' + i;
      sent.set(text, performance.now());
      await tx.send(kind === 'group' ? { id: kind + i, text, group: gid } : { id: kind + i, text });
      await sleep(5);
    }
  }
  await sleep(300);
  tx.close(); members.forEach(m => m.close());
  await sleep(100);
  // each message is received by CLIENTS members -> every sample is one delivery
  return { members: CLIENTS, general: summarize(lat.general), group: summarize(lat.group) };
}

// The three metrics as one Markdown table, so the README and the PDF always quote the same run
function markdown(o) {
  const L = o.latency, B = o.bytes, W = o.wire, T = o.throughput;
  const ratio = (a, b) => (a / b).toFixed(1) + 'x';
  return [
    '| Metric | WebSocket | HTTP + SSE | Reading |',
    '|---|---|---|---|',
    `| 1. End-to-end latency (${L.ws.n} msgs, avg / p95 / max) | ${L.ws.avg} / ${L.ws.p95} / ${L.ws.max} ms | ${L.sse.avg} / ${L.sse.p95} / ${L.sse.max} ms | SSE ${ratio(L.sse.avg, L.ws.avg)} slower: an extra HTTP request per message |`,
    `| 2a. Payload bytes per message received by the server | ${B.ws.bytesInPerMsg} B | ${B.sse.bytesInPerMsg} B | same JSON; the counter excludes headers |`,
    `| 2b. Bytes on the wire, one message up + ACK down | ${W.ws.up} + ${W.ws.down} = ${W.ws.total} B | ${W.sse.up} + ${W.sse.down} = ${W.sse.total} B | SSE ${ratio(W.sse.total, W.ws.total)} more per message: HTTP headers repeat every time |`,
    `| 3. Throughput: ${T.ws.sent} msgs from ${T.ws.clients} clients, each delivered to all | ${T.ws.deliverySecs} s = about ${Math.round(T.ws.sent / T.ws.deliverySecs)} msg/s | ${T.sse.deliverySecs} s = about ${Math.round(T.sse.sent / T.sse.deliverySecs)} msg/s | WebSocket ${ratio(T.sse.deliverySecs, T.ws.deliverySecs)} faster; ${T.ws.deliveredPct}% / ${T.sse.deliveredPct}% delivered |`,
  ].join('\n');
}

(async () => {
  await startServer();
  const out = { clients: CLIENTS, messagesPerTest: MSGS, setup: TARGET ? 'remote server ' + TARGET.host + ' (real network)' : 'local server on this machine (loopback)' };
  out.latency = { ws: await latencyTest('ws'), sse: await latencyTest('sse') };
  out.bytes = { ws: await bytesTest('ws'), sse: await bytesTest('sse') };
  out.wire = await wireTest();
  out.throughput = { ws: await throughputTest('ws'), sse: await throughputTest('sse') };
  out.groupVsGeneral = await groupTest();
  const s = await stats();
  out.serverProcessingMs = s.latency.processing;
  console.log(JSON.stringify(out, null, 2));
  console.log('\n--- Paste-ready table for the README / design report (rerun on the demo laptop, copy ONCE into both) ---');
  console.log(markdown(out));
  if (server) { server.removeAllListeners('exit'); server.kill(); }
  process.exit(0);
})().catch(e => { console.error('perf failed:', e); if (server) server.kill(); process.exit(1); });
