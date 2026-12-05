// stats.js (browser) - asks the server for /stats.json once a second and redraws the page.
const $ = (id) => document.getElementById(id);

// 1234567 -> "1.2 MB"
function bytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}
function duration(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + 'h ' : '') + (h || m ? m + 'm ' : '') + s + 's';
}
const ms = (x) => (x ? x.toFixed(x < 10 ? 2 : 1) + ' ms' : '-');

// Draw 1-2 lines (arrays of numbers) into an <svg viewBox="0 0 300 80">, scaled to the biggest value
function drawLines(svg, series) {
  const len = 60;                                  // seconds of history shown
  const max = Math.max(1, ...series.flatMap(s => s.values));
  svg.innerHTML = series.map(s => {
    const pad = Array(Math.max(0, len - s.values.length)).fill(0).concat(s.values.slice(-len));
    const pts = pad.map((v, i) => `${(i / (len - 1)) * 300},${78 - (v / max) * 74}`).join(' ');
    return `<polyline class="${s.cls}" style="stroke:${s.color}" points="${pts}"/>`;
  }).join('') + `<text x="3" y="10" font-size="9" fill="currentColor" opacity=".5">max ${max}</text>`;
}

// Replace a table body with rows built from arrays of cell texts (textContent: never HTML)
function fillTable(tbody, rows) {
  tbody.innerHTML = '';
  rows.forEach(cells => {
    const tr = document.createElement('tr');
    cells.forEach(c => { const td = document.createElement('td'); td.textContent = c; tr.appendChild(td); });
    tbody.appendChild(tr);
  });
}

function render(s) {
  $('active').textContent = s.activeConnections;
  $('activeSub').textContent = `${s.byTransport.ws.activeConnections} WebSocket · ${s.byTransport.sse.activeConnections} SSE`;
  $('mps').textContent = s.messages.perSecond;
  $('mpsSub').textContent = `peak ${s.messages.peakPerSecond}/s · ${s.messages.deliveredPerSecond}/s delivered`;
  $('bin').textContent = bytes(s.bytes.inPerSecond);
  $('binSub').textContent = 'total ' + bytes(s.bytes.in);
  $('bout').textContent = bytes(s.bytes.outPerSecond);
  $('boutSub').textContent = 'total ' + bytes(s.bytes.out);
  $('proc').textContent = ms(s.latency.processing.avgMs);
  $('procSub').textContent = s.latency.processing.samples
    ? `p95 ${ms(s.latency.processing.p95Ms)} · max ${ms(s.latency.processing.maxMs)}` : 'no messages yet';
  $('rtt').textContent = ms(s.latency.websocketRtt.avgMs);
  $('rttSub').textContent = s.latency.websocketRtt.samples
    ? `last ${ms(s.latency.websocketRtt.lastMs)} · ${s.latency.websocketRtt.samples} samples` : 'waiting for the first heartbeat';

  drawLines($('gMsgs'), [{ values: s.history.map(h => h.msgs), cls: 'l-in', color: 'var(--accent)' }]);
  drawLines($('gBytes'), [
    { values: s.history.map(h => h.bytesIn), cls: 'l-in', color: 'var(--accent)' },
    { values: s.history.map(h => h.bytesOut), cls: 'l-out', color: 'var(--accent2)' },
  ]);

  const names = { ws: 'WebSocket', sse: 'HTTP + SSE' };
  fillTable($('protoTable').tBodies[0], Object.entries(s.byTransport).map(([k, t]) => [
    names[k], t.activeConnections, t.totalConnections, t.messagesIn,
    bytes(t.bytesIn), bytes(t.bytesOut), t.messagesIn ? t.avgBytesPerMessageIn + ' B' : '-',
  ]));

  fillTable($('totalTable').tBodies[0], [
    ['Uptime', duration(s.uptimeSeconds)],
    ['Registered accounts', s.registeredUsers],
    ['Connections opened since start', s.totalConnections],
    ['Messages accepted', s.messages.accepted],
    ['Messages refused (nack)', s.messages.rejected],
    ['Message frames delivered', s.messages.delivered],
  ]);

  const clients = [...s.clients].sort((a, b) => a.since - b.since);
  fillTable($('clientTable').tBodies[0], clients.length
    ? clients.map(c => [c.name || '(not joined yet)', names[c.transport] || c.transport, duration((s.now - c.since) / 1000)])
    : [['Nobody is connected', '', '']]);
}

function setLive(ok, text) {
  $('dot').className = 'dot' + (ok ? ' on' : '');
  $('liveText').textContent = text;
}

async function tick() {
  try {
    const r = await fetch('/stats.json', { cache: 'no-store' });
    render(await r.json());
    setLive(true, 'Live · updates every second');
  } catch {
    setLive(false, 'Server not reachable: retrying...');
  }
}
tick();
setInterval(tick, 1000);
