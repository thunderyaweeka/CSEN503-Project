// test/smoke.js - end-to-end check of accounts, database, both protocols and metrics.
//   run:  node test/smoke.js        (starts its own server on port 3999 with a throw-away database)
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
const WebSocket = require('ws');

const PORT = 3999;
const BASE = 'http://localhost:' + PORT;
const DB = path.join(os.tmpdir(), 'chat-smoke-' + Date.now() + '.db');
let server, passed = 0, failed = 0;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('  ok   ' + name); }
  else { failed++; console.log('  FAIL ' + name + ' ' + extra); }
}

async function startServer() {
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT, CHAT_DB: DB, SSE_DEAD_MS: 3000 }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', d => { if (String(d).includes('Server running')) resolve(); });
    server.on('exit', c => reject(new Error('server exited ' + c)));
    setTimeout(() => reject(new Error('server did not start')), 5000);
  });
}
async function stopServer() { server.removeAllListeners('exit'); server.kill(); await sleep(300); }

const post = (url, body, token) => fetch(BASE + url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
  body: JSON.stringify(body),
});

// A WebSocket client that records everything it receives
async function wsClient(token, lastSeq = 0) {
  const ws = new WebSocket('ws://localhost:' + PORT);
  const got = [];
  ws.on('message', d => got.push(JSON.parse(d)));
  await new Promise(r => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'join', token, lastSeq }));
  await sleep(150);
  return { ws, got, send: (o) => ws.send(JSON.stringify(o)), of: (t) => got.filter(m => m.type === t) };
}

// An SSE client (fetch + streaming body)
async function sseClient(token, sid = '') {
  const got = [];
  const res = await fetch(BASE + '/events?token=' + encodeURIComponent(token) + '&lastSeq=0' + (sid ? '&sid=' + sid : ''));
  if (!res.ok) return { status: res.status, got };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const client = { status: 200, got, ended: false, close: () => reader.cancel() };
  (async () => {
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ done: true }));
      if (done) { client.ended = true; return; }
      buf += dec.decode(value);
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const m = buf.slice(0, i).split('\n').find(l => l.startsWith('data: '));
        buf = buf.slice(i + 2);
        if (m) got.push(JSON.parse(m.slice(6)));
      }
    }
  })();
  await sleep(150);
  return client;
}

// POST /send on a given stream (X-Stream-Id), like the browser does
const postOn = (sid, body, token) => fetch(BASE + '/send', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, 'X-Stream-Id': sid },
  body: JSON.stringify(body),
});

// POST the body in two TCP pieces, cutting in the middle of a multi-byte character
function splitPost(token, obj, cutAfter) {
  return new Promise((resolve, reject) => {
    const buf = Buffer.from(JSON.stringify(obj));
    const cut = buf.indexOf(Buffer.from(cutAfter)) + 1;   // 1 byte into a 2-byte Arabic letter
    const req = http.request(BASE + '/send', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'Content-Length': buf.length, Authorization: 'Bearer ' + token } }, (res) => {
      let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    req.write(buf.subarray(0, cut));
    setTimeout(() => req.end(buf.subarray(cut)), 150);
  });
}

(async () => {
  await startServer();

  console.log('Accounts');
  let r = await post('/register', { name: 'Ann', password: 'secret1' });
  const ann = await r.json();
  check('register returns 201 + token', r.status === 201 && ann.token && ann.name === 'Ann');
  r = await post('/register', { name: 'ann', password: 'other-pass' });
  check('same name in other case is refused (409)', r.status === 409);
  r = await post('/register', { name: 'Bob', password: '123' });
  check('short password is refused (422)', r.status === 422);
  r = await post('/register', { name: 'a b!', password: 'secret1' });
  check('bad characters in name are refused (422)', r.status === 422);
  const bob = await (await post('/register', { name: 'Bob', password: 'secret2' })).json();
  const cy = await (await post('/register', { name: 'Cy', password: 'secret3' })).json();
  r = await post('/login', { name: 'ANN', password: 'secret1' });
  const again = await r.json();
  check('login works case-insensitively and returns the real spelling', r.status === 200 && again.name === 'Ann');
  r = await post('/login', { name: 'Ann', password: 'wrong' });
  check('wrong password is refused (401)', r.status === 401);
  r = await post('/login', { name: 'Nobody', password: 'wrong' });
  check('unknown name gives the same 401', r.status === 401 && (await r.json()).error === 'wrong name or password');
  r = await fetch(BASE + '/me', { headers: { Authorization: 'Bearer ' + ann.token } });
  check('/me with a valid token', r.status === 200 && (await r.json()).name === 'Ann');
  r = await fetch(BASE + '/me');
  check('/me without a token is 401', r.status === 401);

  console.log('WebSocket protocol');
  const bad = await wsClient('not-a-token');
  check('join with a bad token gets auth_error and is closed', bad.of('auth_error').length === 1 && bad.ws.readyState >= 2);
  const A = await wsClient(ann.token);
  const B = await wsClient(bob.token);
  const C = await wsClient(cy.token);
  check('join delivers history + user list with all 3 accounts', A.of('history').length === 1 && A.of('users')[0].users.length === 3);
  A.send({ type: 'chat', id: 'a1', text: 'hello all' });
  await sleep(150);
  check('General message reaches everyone', [A, B, C].every(c => c.of('chat').some(m => m.text === 'hello all')));
  check('sender gets an ack', A.of('ack').some(m => m.id === 'a1'));
  const seq1 = A.of('ack')[0].seq;
  A.send({ type: 'chat', id: 'a1', text: 'hello all' });   // resend of the same id
  await sleep(150);
  check('resending the same id is not stored twice (same seq re-acked)', A.of('ack').length === 2 && A.of('ack')[1].seq === seq1 && B.of('chat').filter(m => m.text === 'hello all').length === 1);
  A.send({ type: 'chat', id: 'a2', text: 'psst', to: 'bob' });
  await sleep(150);
  check('private message (name in other case) reaches Bob', B.of('chat').some(m => m.text === 'psst' && m.to === 'Bob'));
  check('private message is NOT seen by Cy', !C.of('chat').some(m => m.text === 'psst'));
  // The rubric's encapsulation test: Arabic, quotes, braces, pipe, backslash, a typed \n and \t, real tabs,
  // several lines and spaces at both ends must all arrive exactly as typed
  const tricky = '\t  مرحبا "quoted" {braces} | back\\slash \\n \\t literal\nline two\n\tindented\n\n  ';
  A.send({ type: 'chat', id: 'enc', text: tricky, to: 'Bob' });
  A.send({ type: 'chat', id: 'blank', text: ' \n\t ', to: 'Bob' });
  await sleep(150);
  check('special characters and surrounding whitespace arrive exactly as typed', B.of('chat').some(m => m.id === 'enc' && m.text === tricky));
  check('an all-blank message is refused (nack)', A.of('nack').some(m => m.id === 'blank'));
  A.send({ type: 'chat', id: 'a3', text: 'x', to: 'Ghost' });
  await sleep(100);
  check('private message to a non-account gets a nack', A.of('nack').some(m => m.id === 'a3'));

  console.log('Groups');
  A.send({ type: 'group_create', name: 'Team', members: ['bob'] });
  await sleep(200);
  const gc = A.of('group_created')[0];
  check('group created, members use real spelling', gc && gc.group.members.join() === 'Ann,Bob');
  check('Bob gets the group, Cy does not', B.of('groups').some(m => m.groups.length === 1) && !C.of('groups').some(m => m.groups.length));
  A.send({ type: 'chat', id: 'a4', text: 'group hi', group: gc.group.id });
  C.send({ type: 'chat', id: 'c1', text: 'let me in', group: gc.group.id });
  await sleep(150);
  check('group message reaches Bob only', B.of('chat').some(m => m.text === 'group hi') && !C.of('chat').some(m => m.text === 'group hi'));
  check('non-member cannot post to the group (nack)', C.of('nack').some(m => m.id === 'c1'));

  console.log('Offline sync');
  B.ws.close();
  await sleep(150);
  A.send({ type: 'chat', id: 'a5', text: 'while you were away' });
  A.send({ type: 'chat', id: 'a6', text: 'private while away', to: 'Bob' });
  await sleep(150);
  const lastSeenByBob = Math.max(...B.of('chat').map(m => m.seq));
  const B2 = await wsClient(bob.token, lastSeenByBob);
  const missed = B2.of('history')[0].messages.map(m => m.text);
  check('reconnect receives the missed messages, and nothing Bob already had',
    missed.includes('while you were away') && missed.includes('private while away') && !missed.includes('hello all') && !missed.includes('group hi'), JSON.stringify(missed));

  console.log('SSE protocol');
  const s = await sseClient(ann.token);
  check('SSE stream with a valid token opens + history arrives', s.status === 200 && s.got.some(m => m.type === 'history'));
  const noTok = await sseClient('garbage');
  check('SSE stream with a bad token is refused (401)', noTok.status === 401);
  r = await post('/send', { id: 's1', text: 'via http' });
  check('POST /send without a token is 401', r.status === 401);
  r = await post('/send', { id: 's1', text: 'via http', user: 'Bob' }, ann.token);
  const ack = await r.json();
  await sleep(150);
  check('POST /send is acked', r.status === 200 && ack.type === 'ack');
  check('SSE message reaches the WebSocket clients, from the TOKEN owner (spoofed user field ignored)',
    B2.of('chat').some(m => m.text === 'via http' && m.from === 'Ann'));
  check('SSE client receives WebSocket messages too', (A.send({ type: 'chat', id: 'a7', text: 'ws to sse' }), await sleep(150), s.got.some(m => m.text === 'ws to sse')));

  console.log('Metrics');
  const st = await (await fetch(BASE + '/stats.json')).json();
  check('active connections counted (3 ws + 1 sse + closed ones excluded)', st.byTransport.ws.activeConnections === 3 && st.byTransport.sse.activeConnections === 1, JSON.stringify(st.byTransport));
  check('messages accepted counted', st.messages.accepted === 8, st.messages.accepted)   // 8 = every send except the resent duplicate and the refused ones
  check('bytes in/out counted for both protocols', st.byTransport.ws.bytesIn > 0 && st.byTransport.sse.bytesIn > 0 && st.bytes.out > 0);
  check('processing latency measured', st.latency.processing.samples === 8 && st.latency.processing.avgMs > 0);
  check('registered accounts + client list present', st.registeredUsers === 3 && st.clients.length === 4);
  check('rejected (nack) counted', st.messages.rejected >= 2);
  await sleep(1200);
  const st2 = await (await fetch(BASE + '/stats.json')).json();
  check('per-second history is filling', st2.history.length >= 1);
  r = await fetch(BASE + '/stats');
  check('/stats serves the page', r.status === 200 && (await r.text()).includes('Server stats'));
  r = await fetch(BASE + '/stats.js'); check('server code is not served', r.status === 404);
  r = await fetch(BASE + '/data/chat.db'); check('database file is not served', r.status === 404);

  console.log('Persistence (restart the server)');
  [A, B2, C].forEach(c => c.ws.close()); s.close();
  await stopServer();
  await startServer();
  r = await post('/login', { name: 'Bob', password: 'secret2' });
  const bob2 = await r.json();
  check('password still works after a restart (hashes are in the database)', r.status === 200);
  r = await fetch(BASE + '/me', { headers: { Authorization: 'Bearer ' + ann.token } });
  check('old login token still valid after a restart', r.status === 200);
  const B3 = await wsClient(bob2.token, 0);   // a "new device": lastSeq 0 = give me everything
  const all = B3.of('history')[0].messages.map(m => m.text);
  check('full history for a fresh device: General + private + group', ['hello all', 'psst', 'group hi', 'while you were away', 'via http'].every(t => all.includes(t)), JSON.stringify(all));
  check('group membership survived', B3.of('groups')[0].groups[0].name === 'Team');
  const C3 = await wsClient(cy.token, 0);
  const cAll = C3.of('history')[0].messages.map(m => m.text);
  check('history still hides other people\'s private + group messages', !cAll.includes('psst') && !cAll.includes('group hi') && !cAll.includes('private while away') && cAll.includes('hello all'));
  check('seq numbers keep counting up after restart', await (async () => {
    B3.send({ type: 'chat', id: 'b9', text: 'after restart' }); await sleep(150);
    return B3.of('ack')[0].seq > Math.max(...B3.of('history')[0].messages.map(m => m.seq));
  })());

  console.log('Brute-force lock');
  for (let i = 0; i < 5; i++) await post('/login', { name: 'Cy', password: 'nope' + i });
  r = await post('/login', { name: 'Cy', password: 'secret3' });
  check('after 5 wrong passwords even the right one is locked (429)', r.status === 429);

  console.log('Protocol 2: heartbeat, dead streams, bodies');
  const alive = await sseClient(ann.token, 'sid-alive');
  const silent = await sseClient(ann.token, 'sid-silent');
  r = await postOn('sid-alive', { type: 'ping' }, ann.token);
  check('POST ping on an open stream is answered with pong', r.status === 200 && (await r.json()).type === 'pong');
  r = await postOn('no-such-stream', { type: 'ping' }, ann.token);
  check('POST on a stream that is not open gets 503 (client reconnects)', r.status === 503);
  r = await postOn('sid-alive', { type: 'ping' }, bob2.token);
  check('a stream id cannot be used by another account (503)', r.status === 503);
  for (let i = 0; i < 6; i++) { await sleep(1000); await postOn('sid-alive', { type: 'ping' }, ann.token); }   // 6 s > SSE_DEAD_MS (3 s)
  check('a stream that keeps pinging stays open', !alive.ended);
  check('a stream that went silent is closed by the server', silent.ended);
  r = await postOn('sid-silent', { type: 'ping' }, ann.token);
  check('the closed stream is refused afterwards (503)', r.status === 503);
  const st3 = await (await fetch(BASE + '/stats.json')).json();
  check('closed stream is gone from the active-connection count', st3.byTransport.sse.activeConnections === 1, JSON.stringify(st3.byTransport.sse));
  const watcher = await wsClient(bob2.token, 0);
  r = await splitPost(ann.token, { id: 'ar1', text: 'مرحبا يا عالم' }, 'م');
  await sleep(200);
  check('a multi-byte character split across TCP chunks arrives intact', r.status === 200 && watcher.of('chat').some(m => m.text === 'مرحبا يا عالم'), r.body);
  r = await post('/send', { id: 'big1', text: 'x'.repeat(20000) }, ann.token);
  check('a body over the limit gets 413', r.status === 413);
  r = await postOn('sid-alive', { id: 'ok1', text: 'still fine' }, ann.token);
  check('the server keeps working after the oversize body', r.status === 200);
  alive.close(); watcher.ws.close();

  console.log('Groups: the creator adds and removes members (both protocols)');
  const GA = await wsClient(ann.token, 0), GB = await wsClient(bob2.token, 0), GC = await wsClient(cy.token, 0);
  GA.send({ type: 'group_create', name: 'Crew', members: ['Bob'] });
  await sleep(200);
  const crew = GA.of('group_created').pop().group;
  check('a new group says who created it', crew.createdBy === 'Ann' && crew.members.join() === 'Ann,Bob');
  GA.send({ type: 'chat', id: 'crew1', text: 'before cy', group: crew.id });
  await sleep(150);
  GB.send({ type: 'group_add', group: crew.id, members: ['Cy'] });
  await sleep(150);
  check('a member who is not the creator cannot add people', GB.of('group_error').some(m => /only the creator/.test(m.reason)));
  GC.send({ type: 'group_remove', group: crew.id, member: 'Bob' });
  await sleep(150);
  check('a non-member is told the group does not exist', GC.of('group_error').some(m => m.reason === 'no such group'));
  GA.send({ type: 'group_add', group: crew.id, members: ['Ghost'] });
  await sleep(150);
  check('adding someone without an account is refused', GA.of('group_error').some(m => m.reason === 'unknown user: Ghost'));
  GA.send({ type: 'group_add', group: crew.id, members: ['cy'] });
  await sleep(200);
  const upd = GA.of('group_updated').pop();
  check('the creator adds Cy (any spelling) over WebSocket', upd && upd.group.members.join() === 'Ann,Bob,Cy' && upd.group.joined.Cy > 0);
  check('Cy receives the group in a new group list', GC.of('groups').some(m => m.groups.some(g => g.id === crew.id)));
  check('Cy sees the "added" line live', GC.of('system').some(m => m.text === 'Ann added Cy' && m.group === crew.id));
  GA.send({ type: 'chat', id: 'crew2', text: 'after cy', group: crew.id });
  await sleep(150);
  check('Cy gets new group messages live', GC.of('chat').some(m => m.text === 'after cy'));
  const cyNew = await wsClient(cy.token, 0);   // Cy on a fresh device: the full history Cy may see
  const cyHist = cyNew.of('history')[0].messages.filter(m => m.group === crew.id).map(m => m.text);
  check('an added member gets only the messages from when they joined', cyHist.includes('after cy') && cyHist.includes('Ann added Cy') && !cyHist.includes('before cy'), cyHist.join(' | '));
  const oldSeq = GA.of('ack').find(m => m.id === 'crew1').seq;
  GC.send({ type: 'react', seq: oldSeq, emoji: '👍' });
  await sleep(150);
  check('an added member cannot react to an older message', !GA.of('reaction').some(m => m.seq === oldSeq));
  GC.send({ type: 'chat', id: 'cy-crew', text: 'hi crew', group: crew.id });
  await sleep(150);
  check('an added member can post in the group', GC.of('ack').some(m => m.id === 'cy-crew') && GB.of('chat').some(m => m.text === 'hi crew'));
  r = await post('/send', { type: 'group_remove', group: crew.id, member: 'Ann' }, ann.token);
  check('the creator cannot be removed (422 over HTTP)', r.status === 422 && /creator cannot/.test((await r.json()).reason));
  r = await post('/send', { type: 'group_remove', group: crew.id, member: 'Ann' }, cy.token);
  check('a member who is not the creator cannot remove people (422)', r.status === 422 && /only the creator/.test((await r.json()).reason));
  r = await post('/send', { type: 'group_remove', group: crew.id, member: 'bob' }, ann.token);
  const removed = await r.json();
  check('the creator removes Bob over HTTP POST (200 + group_updated)', r.status === 200 && removed.type === 'group_updated' && removed.group.members.join() === 'Ann,Cy');
  await sleep(150);
  check('Bob is told live, then gets a group list without it', GB.of('system').some(m => m.text === 'Ann removed Bob')
    && !GB.of('groups').pop().groups.some(g => g.id === crew.id));
  GA.send({ type: 'chat', id: 'crew3', text: 'after bob', group: crew.id });
  GB.send({ type: 'chat', id: 'bob-crew', text: 'let me back', group: crew.id });
  await sleep(150);
  check('a removed member no longer receives the group', !GB.of('chat').some(m => m.text === 'after bob') && GC.of('chat').some(m => m.text === 'after bob'));
  check('a removed member cannot post to it (nack)', GB.of('nack').some(m => m.id === 'bob-crew'));
  const bobNew = await wsClient(bob2.token, 0);
  check('a removed member gets none of its history', !bobNew.of('history')[0].messages.some(m => m.group === crew.id)
    && !bobNew.of('groups')[0].groups.some(g => g.id === crew.id));
  GA.ws.close(); GB.ws.close(); GC.ws.close(); cyNew.ws.close(); bobNew.ws.close();

  B3.ws.close(); C3.ws.close();
  await stopServer();
  for (const ext of ['', '-wal', '-shm']) try { fs.unlinkSync(DB + ext); } catch {}
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async (e) => { console.error('Test crashed:', e); try { await stopServer(); } catch {} process.exit(1); });
