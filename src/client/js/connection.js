// connection.js - the two protocols on the client, reconnect, heartbeat, outbox + ACK, receipts, status text
// (classic script: shares globals with the other files in client/js; load order is set in index.html)
//
// Protocol 1 'ws':  one WebSocket carries everything (join, chat, ping, delivered, read, typing, react up;
//                   history, chat, ack... down).
// Protocol 2 'sse': EventSource GET /events carries everything DOWN (opening it is the join);
//                   every chat message goes UP as its own HTTP POST /send, and the HTTP response is the ACK.
// Everything after the wire (dedupe by seq, outbox, history, ticks, rendering) is shared.

const TRANSPORT_LABEL = { ws: 'WebSocket', sse: 'HTTP + SSE' };
let retiring = null;   // the old connection while we switch protocols (closed once the new one has joined)

// ---------- Connection ----------
function connect() {
  if (transport === 'sse') connectSSE(); else connectWS();
}

function connectWS() {
  const socket = new WebSocket('ws://' + location.host);
  conn = socket;
  socket.onopen = () => {
    onConnected();
    // Tell the server who we are and the last message we have
    socket.send(JSON.stringify({ type: 'join', token, lastSeq }));
    flushOutbox();            // resend anything the server never confirmed
    startHeartbeat(socket);
  };
  socket.onclose = () => handleClosed(socket);
  socket.onmessage = (e) => onServerData(e.data);
}

function connectSSE() {
  // Opening the stream IS the join: login token + last message we have go in the URL
  // (EventSource cannot set headers, so the token cannot travel in an Authorization header here).
  // sid = a random id for THIS stream: every POST /send names it (X-Stream-Id), so the server knows which
  // stream is alive and can close one that goes silent (airplane mode), see sse.js
  const sid = newId();
  const source = new EventSource('/events?token=' + encodeURIComponent(token) + '&lastSeq=' + lastSeq + '&sid=' + sid);
  source.streamId = sid;
  conn = source;
  source.onopen = () => {
    onConnected();
    flushOutbox();
    startHeartbeat(source);
  };
  // EventSource would retry by itself, but with the old lastSeq in the URL. We close it and
  // reconnect ourselves so both protocols share one reconnect path.
  source.onerror = () => handleClosed(source);
  source.onmessage = (e) => onServerData(e.data);
}

function onConnected() {
  setStatus('Connected · ' + TRANSPORT_LABEL[transport], 'online');
  sendBtn.disabled = false;
  lastRx = Date.now();
  ackedDelivered = 0;   // a new connection: report what we hold again once the history is in
}

// One server message, from either protocol (same JSON format)
function onServerData(raw) {
  lastRx = Date.now();
  let data;
  try { data = JSON.parse(raw); } catch { return; }

  if (data.type === 'history') {
    const first = !historyLoaded;
    alertBatch = [];                      // a reconnect can bring many messages: alert once, not once each
    data.messages.forEach(receive);
    const batch = alertBatch;
    alertBatch = null;
    historyLoaded = true;
    if (first) afterHistory();            // draw the open chat, with its "unread messages" bar
    else { updateTicks(); renderUsers(); }
    if (batch.length) notifyIncoming(batch);
    scheduleDeliveredAck();               // tell the senders their messages reached us
    // The new connection has joined, so the old one can go without the server seeing us leave
    if (retiring) { dropConnection(retiring); retiring = null; }
  }
  else if (data.type === 'receipts') applyReceiptsSnapshot(data);
  else if (data.type === 'receipt') applyReceipt(data);
  else if (data.type === 'read_cursor') applyReadCursor(data);
  else if (data.type === 'reactions') applyReactionsSnapshot(data.list);
  else if (data.type === 'reaction') applyReaction(data);
  else if (data.type === 'typing') applyTyping(data);
  else if (data.type === 'users') { users = data.users; renderUsers(); updateHeader(); }
  else if (data.type === 'groups') onGroups(data.groups);
  else if (data.type === 'group_created') onGroupCreated(data.group);
  else if (data.type === 'group_updated') onGroupUpdated(data.group);
  else if (data.type === 'group_error') showGroupError(data.reason);
  else if (data.type === 'ack')  confirmSent(data.id);
  else if (data.type === 'nack') failSent(data.id, data.reason);
  else if (data.type === 'auth_error') forceLogout('Your login is no longer valid. Please log in again.');
  else if (data.type === 'chat' || data.type === 'system') receive(data);
  // 'pong' / 'ping' are heartbeat only: lastRx is already updated
}

// Close a connection without triggering any of our handlers
function dropConnection(handle) {
  if (!handle) return;
  handle.onopen = handle.onmessage = handle.onclose = handle.onerror = null;
  try { handle.close(); } catch {}
}

// The connection is gone (closed, or declared dead by the heartbeat): reconnect in 2 s
function handleClosed(handle) {
  if (handle !== conn) return;   // an old connection, a newer one already replaced it
  clearInterval(hbTimer);
  dropConnection(handle);        // for SSE this also stops the browser's own retry
  clearAllTyping();              // nobody can be "typing" on a connection that is gone
  setStatus(outbox.length ? `Reconnecting... (${outbox.length} unsent)` : 'Reconnecting...', 'offline');
  checkSession();                // was it the server's "401 not logged in" that closed us?
  setTimeout(() => { if (handle === conn) connect(); }, 2000);
}

// The user picked the other protocol: connect with the new one FIRST and keep the old one open
// until the new one has received its history (see onServerData). The server then sees a second
// device appear and disappear, so nobody gets a "left" / "joined" notice, and lastSeq keeps history in sync.
function switchTransport() {
  if (retiring) dropConnection(retiring);   // switched twice quickly
  retiring = conn;
  clearInterval(hbTimer);
  connect();
}

// Network back (e.g. airplane mode turned off): the old connection is almost certainly dead,
// so reconnect right away; join + lastSeq then brings the missed messages without a refresh.
window.addEventListener('online', () => { if (conn) handleClosed(conn); });

// Every HEARTBEAT_MS check the link and prove we are alive:
//   WebSocket: send a ping, the server answers pong.   SSE: POST a ping, see pingSSE().
// If the server has said nothing for DEAD_AFTER_MS, the link is dead.
function startHeartbeat(handle) {
  clearInterval(hbTimer);
  hbTimer = setInterval(() => {
    if (handle !== conn) return;
    if (Date.now() - lastRx > DEAD_AFTER_MS) {
      handleClosed(handle);    // the browser may take minutes to notice a dead link itself
      return;
    }
    if (handle.readyState !== 1) return;   // 1 = OPEN for both WebSocket and EventSource
    if (handle.streamId) pingSSE(handle);
    else handle.send(JSON.stringify({ type: 'ping' }));
  }, HEARTBEAT_MS);
}

// Protocol 2 has no ping frame, so the "I am still here" goes up as a tiny POST. The server uses it to
// notice a phone that vanished (it closes streams that stay silent), and answers 503 if it already
// closed ours, which tells us to reconnect straight away instead of waiting for the silence timer.
function pingSSE(handle) {
  fetch('/send', { method: 'POST', headers: sendHeaders(handle), body: JSON.stringify({ type: 'ping' }) })
    .then(r => {
      if (handle !== conn) return;
      if (r.status === 503) handleClosed(handle);
      else if (r.status === 401) forceLogout('Your login expired. Please log in again.');
    })
    .catch(() => {});   // no network: nothing to do, the silence timer closes the link
}

// ---------- Login token ----------
// Headers for the HTTP requests that need to prove who we are (POST /send, GET /me, POST /logout)
function authHeaders() {
  return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token };
}

// Headers for POST /send on Protocol 2: who is sending (token) and over which open stream (stream id)
function sendHeaders(handle = conn) {
  const h = authHeaders();
  if (handle && handle.streamId) h['X-Stream-Id'] = handle.streamId;
  return h;
}

// An EventSource cannot see the HTTP status of a failed connection, so after any drop we ask /me:
// 401 means the token is no longer valid (expired, or the account's sessions were cleared) -> log in again.
function checkSession() {
  fetch('/me', { headers: authHeaders() })
    .then(r => { if (r.status === 401) forceLogout('Your login expired. Please log in again.'); })
    .catch(() => {});            // server unreachable: not a login problem, the normal reconnect continues
}

// Forget the saved login and go back to the login screen (the note is shown on it)
function forceLogout(note) {
  try { localStorage.removeItem('token'); localStorage.removeItem('username'); sessionStorage.setItem('authNote', note); } catch {}
  location.reload();
}

// ---------- Reliable sending: outbox + ACK ----------
function transmit(item) {
  if (!conn || conn.readyState !== 1) return;   // 1 = OPEN for both WebSocket and EventSource
  if (transport === 'ws') {
    conn.send(JSON.stringify({ type: 'chat', id: item.id, text: item.text, to: item.to, group: item.group, replyTo: item.replyTo }));
  } else {
    postChat(item);
  }
}

// Protocol 2 upstream: one HTTP request per message; the response body is the ACK / NACK
function postChat(item) {
  fetch('/send', {
    method: 'POST',
    headers: sendHeaders(),      // the token says who is sending: the body carries no username
    body: JSON.stringify({ id: item.id, text: item.text, to: item.to, group: item.group, replyTo: item.replyTo }),
  })
    .then(r => {
      if (r.status === 401) { forceLogout('Your login expired. Please log in again.'); return null; }
      return r.json().catch(() => null);
    })
    .then(body => {
      if (body && body.type === 'ack') confirmSent(body.id);
      else if (body && body.type === 'nack') failSent(body.id, body.reason);
      else retryLater(item);   // 503 / anything unexpected: keep it in the outbox and try again
    })
    .catch(() => retryLater(item));   // network error
}

function retryLater(item) {
  setTimeout(() => { if (outbox.includes(item)) transmit(item); }, 2000);
}

function flushOutbox() { outbox.forEach(transmit); }

// ---------- Small one-way messages: receipts, typing, reactions ----------
// {type:'delivered', upTo} = "my app holds every message up to this number"  -> the senders get a 2nd tick
// {type:'read', chat, upTo} = "I looked at this chat up to this number"      -> the senders' ticks turn blue
// {type:'typing', chat, on} = "I am (not) typing in this chat"              -> a short-lived signal, never stored
// {type:'react', seq, emoji} = "I react to this message"                    -> toggles my reaction
// Fire-and-forget: receipts are only numbers that grow, so a lost one is covered by the next.
// `quiet` = a message whose loss does not matter (typing): it must not disturb the delivered-receipt bookkeeping.
function sendControl(msg, quiet) {
  if (!conn || conn.readyState !== 1) return false;
  if (transport === 'ws') {
    conn.send(JSON.stringify(msg));
  } else {
    fetch('/send', { method: 'POST', headers: sendHeaders(), body: JSON.stringify(msg) })
      .then(r => { if (!r.ok && !quiet) ackedDelivered = 0; })   // e.g. 503: report again next time
      .catch(() => { if (!quiet) ackedDelivered = 0; });
  }
  return true;
}

// "Delivered" is confirmed shortly after messages arrive (a short pause groups a burst into one report)
let ackedDelivered = 0, ackTimer = null;
function scheduleDeliveredAck() {
  if (ackTimer || lastSeq <= ackedDelivered) return;
  ackTimer = setTimeout(() => {
    ackTimer = null;
    if (lastSeq > ackedDelivered && sendControl({ type: 'delivered', upTo: lastSeq })) ackedDelivered = lastSeq;
  }, 120);
}

// Ask the server to create a group, or (creator only) to add / remove members:
//   { type: 'group_create', name, members }  { type: 'group_add', group, members }  { type: 'group_remove', group, member }
// Not queued like chat messages: if we are offline the person is told.
// The answer ('group_created' / 'group_updated' / 'group_error') comes back through onServerData on either protocol.
function requestGroup(msg) {
  const fail = (reason) => onServerData(JSON.stringify({ type: 'group_error', reason }));
  if (!conn || conn.readyState !== 1) return fail('not connected: try again in a moment');
  if (transport === 'ws') { conn.send(JSON.stringify(msg)); return; }
  fetch('/send', {
    method: 'POST',
    headers: sendHeaders(),
    body: JSON.stringify(msg),
  })
    .then(r => r.json())
    .then(body => onServerData(JSON.stringify(body)))   // the HTTP response is the reply
    .catch(() => fail('could not reach the server'));
}

// Show a not-yet-confirmed message (greyed out, with a clock) in the open chat
function appendPending(item) {
  item.el = appendMessage({ type: 'chat', from: username, to: item.to, group: item.group, text: item.text, ts: item.ts, reply: item.reply });
  item.el.classList.add('pending');
}
function removeFromOutbox(id) {
  const i = outbox.findIndex(o => o.id === id);
  if (i === -1) return null;
  const item = outbox.splice(i, 1)[0];
  if (item.el) item.el.remove();
  return item;
}
function confirmSent(id) { removeFromOutbox(id); }          // server stored it
function failSent(id, reason) {                              // server refused it for good
  if (removeFromOutbox(id)) appendMessage({ type: 'system', text: 'Message not sent: ' + reason, ts: Date.now() });
}

function setStatus(text, state) {
  document.getElementById('status').textContent = text;
  document.getElementById('dot').className = 'dot ' + state;
  document.getElementById('netBar').textContent = text;
  appEl.classList.toggle('is-offline', state === 'offline');   // shows the "Reconnecting..." bar over the chat
}
