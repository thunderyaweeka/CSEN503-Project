// stats.js - real-time server metrics. Other files call the small functions below when something
// happens; the /stats page (client/stats.html) asks for snapshot() once a second via GET /stats.json.
// Everything is counted in memory, nothing here touches the database.
const cfg = require('../config');

const startedAt = Date.now();
const emptyKind = () => ({ active: 0, total: 0, msgsIn: 0, bytesIn: 0, bytesOut: 0 });
const kinds = { ws: emptyKind(), sse: emptyKind() };   // the two application protocols, counted separately
const totals = { accepted: 0, rejected: 0, delivered: 0 };

const timings = [];   // how long the server took per accepted message (ms), most recent N
const rtts = [];      // WebSocket ping -> pong round trips (ms), most recent N

// ---------- Counting (called from protocol.js, ws.js, sse.js) ----------
function connectionOpened(kind) { const k = kinds[kind]; if (k) { k.active++; k.total++; } }
function connectionClosed(kind) { const k = kinds[kind]; if (k && k.active > 0) k.active--; }
function bytesIn(kind, n)  { if (kinds[kind]) kinds[kind].bytesIn += n; }
function bytesOut(kind, n) { if (kinds[kind]) kinds[kind].bytesOut += n; }
function delivered() { totals.delivered++; }          // one message frame pushed to one client

function messageAccepted(kind, ms) {                  // stored and delivered; ms = time the server needed
  totals.accepted++;
  if (kinds[kind]) kinds[kind].msgsIn++;
  push(timings, ms);
}
function messageRejected() { totals.rejected++; }     // refused for good (nack)
function rtt(ms) { push(rtts, ms); }

function push(list, value) {
  list.push(value);
  if (list.length > cfg.STATS_LATENCY_SAMPLES) list.shift();
}

// ---------- Per-second history (for rates and the graphs) ----------
// Once a second we store how much was added during that second.
const history = [];   // { msgs, bytesIn, bytesOut, delivered } per second, oldest first
let last = { msgs: 0, bytesIn: 0, bytesOut: 0, delivered: 0 };
const bytesInAll = () => kinds.ws.bytesIn + kinds.sse.bytesIn;
const bytesOutAll = () => kinds.ws.bytesOut + kinds.sse.bytesOut;

setInterval(() => {
  const now = { msgs: totals.accepted, bytesIn: bytesInAll(), bytesOut: bytesOutAll(), delivered: totals.delivered };
  history.push({
    msgs: now.msgs - last.msgs, bytesIn: now.bytesIn - last.bytesIn,
    bytesOut: now.bytesOut - last.bytesOut, delivered: now.delivered - last.delivered,
  });
  if (history.length > cfg.STATS_HISTORY_S) history.shift();
  last = now;
}, 1000).unref();   // unref: this timer alone never keeps the process alive

// ---------- Reading ----------
const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

function latency(list) {
  if (list.length === 0) return { samples: 0, avgMs: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...list].sort((a, b) => a - b);
  return {
    samples: list.length,
    avgMs: round(avg(list), 3),
    p95Ms: round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))], 3),
    maxMs: round(sorted[sorted.length - 1], 3),
  };
}

// Average per second over the last `n` completed seconds
function rate(field, n = 5) {
  const recent = history.slice(-n);
  return recent.length ? recent.reduce((s, h) => s + h[field], 0) / recent.length : 0;
}

function snapshot() {
  const byTransport = {};
  for (const [name, k] of Object.entries(kinds)) {
    byTransport[name] = {
      activeConnections: k.active, totalConnections: k.total,
      messagesIn: k.msgsIn, bytesIn: k.bytesIn, bytesOut: k.bytesOut,
      avgBytesPerMessageIn: k.msgsIn ? round(k.bytesIn / k.msgsIn, 1) : 0,   // what ONE message costs on the way up
    };
  }
  const lastRtt = rtts.length ? rtts[rtts.length - 1] : 0;
  return {
    now: Date.now(),
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    activeConnections: kinds.ws.active + kinds.sse.active,
    totalConnections: kinds.ws.total + kinds.sse.total,
    messages: {
      accepted: totals.accepted, rejected: totals.rejected, delivered: totals.delivered,
      perSecond: round(rate('msgs'), 1),
      deliveredPerSecond: round(rate('delivered'), 1),
      peakPerSecond: history.reduce((m, h) => Math.max(m, h.msgs), 0),
    },
    bytes: {
      in: bytesInAll(), out: bytesOutAll(),
      inPerSecond: Math.round(rate('bytesIn')), outPerSecond: Math.round(rate('bytesOut')),
    },
    latency: {
      processing: latency(timings),                                   // receive -> stored + delivered, measured on the server
      websocketRtt: { ...latency(rtts), lastMs: round(lastRtt, 3) },  // server ping -> client pong over the real network
    },
    byTransport,
    history: history.map(h => ({ msgs: h.msgs, bytesIn: h.bytesIn, bytesOut: h.bytesOut })),
  };
}

module.exports = {
  connectionOpened, connectionClosed, bytesIn, bytesOut, delivered,
  messageAccepted, messageRejected, rtt, snapshot,
};
