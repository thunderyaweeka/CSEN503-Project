// test/receipts.js - the delivered / seen ticks and the unread positions, on both protocols.
//   run:  node test/receipts.js     (starts its own server on port 3994 with a throw-away database)
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = 3994;
const BASE = 'http://localhost:' + PORT;
const DB = path.join(os.tmpdir(), 'chat-receipts-' + Date.now() + '.db');
let server, passed = 0, failed = 0;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('  ok   ' + name); }
  else { failed++; console.log('  FAIL ' + name + ' ' + extra); }
}
async function startServer() {
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT, CHAT_DB: DB }, stdio: ['ignore', 'pipe', 'pipe'] });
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
async function register(name) { return (await (await post('/register', { name, password: 'secret1' })).json()); }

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
// An SSE client: stream down, POST /send up (with its stream id)
async function sseClient(token, sid) {
  const got = [];
  const res = await fetch(BASE + '/events?token=' + encodeURIComponent(token) + '&lastSeq=0&sid=' + sid);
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
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const m = block.split('\n').find(l => l.startsWith('data: '));
        if (m) got.push({ ...JSON.parse(m.slice(6)), _hasId: block.includes('id: ') });
      }
    }
  })();
  await sleep(150);
  const up = (body) => fetch(BASE + '/send', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, 'X-Stream-Id': sid }, body: JSON.stringify(body) });
  return { got, up, of: (t) => got.filter(m => m.type === t), close: () => reader.cancel() };
}
const receiptsFor = (c, user) => c.of('receipt').filter(m => m.user === user);

(async () => {
  await startServer();
  const ann = await register('Ann'), bob = await register('Bob'), cy = await register('Cy'), dee = await register('Dee');

  console.log('Join: the receipts snapshot');
  const A = await wsClient(ann.token), B = await wsClient(bob.token), C = await wsClient(cy.token), D = await wsClient(dee.token);
  const order = A.got.map(m => m.type);
  check('every join gets a receipts frame, and it comes BEFORE the history',
    order.includes('receipts') && order.indexOf('receipts') < order.indexOf('history'), order.join(','));
  check('a first-time join gets no flood of unread: General is marked as seen up to the newest line',
    B.of('receipts')[0].mine.general === Math.max(...B.of('history')[0].messages.filter(m => !m.to && !m.group).map(m => m.seq)));

  console.log('Private chat: delivered, then seen');
  A.send({ type: 'chat', id: 'p1', text: 'hi Bob', to: 'Bob' });
  await sleep(150);
  const s1 = A.of('ack').find(m => m.id === 'p1').seq;
  check('sending alone creates no tick: nothing is "delivered" until the receiver\'s app says so',
    receiptsFor(A, 'Bob').length === 0);
  B.send({ type: 'delivered', upTo: s1 });
  await sleep(150);
  check('after Bob\'s app confirms, Ann is told: delivered', receiptsFor(A, 'Bob').some(m => m.delivered === s1));
  check('Cy hears nothing about it', C.of('receipt').length === 0);
  B.send({ type: 'read', chat: 'Ann', upTo: s1 });
  await sleep(150);
  check('when Bob opens the chat, Ann is told: seen (chat = Bob, from Ann\'s side)',
    A.of('receipt').some(m => m.user === 'Bob' && m.chat === 'Bob' && m.read === s1));
  check('Bob\'s own devices learn his seen-position (read_cursor)', B.of('read_cursor').some(m => m.chat === 'Ann' && m.upTo === s1));
  check('Cy and Dee still hear nothing', C.of('receipt').length === 0 && D.of('receipt').length === 0);
  const before = A.got.length;
  B.send({ type: 'read', chat: 'Ann', upTo: 0 });
  B.send({ type: 'delivered', upTo: 1 });
  await sleep(150);
  check('a tick can never go backwards: older numbers are ignored', A.got.length === before);

  console.log('Bad input is ignored');
  B.send({ type: 'read', chat: 'Nobody', upTo: s1 });
  B.send({ type: 'read', chat: 'Bob', upTo: s1 });            // a chat with yourself
  B.send({ type: 'read', chat: 'group:g99', upTo: s1 });      // a group that does not exist
  B.send({ type: 'delivered', upTo: 'banana' });
  B.send({ type: 'delivered', upTo: -5 });
  B.send({ type: 'read', chat: { evil: 1 }, upTo: s1 });
  await sleep(150);
  check('unknown chats, self chat, unknown group, junk numbers: nothing happens, nothing crashes', A.got.length === before && B.ws.readyState === 1);
  B.send({ type: 'delivered', upTo: 999999 });
  await sleep(150);
  const newest = Math.max(...A.of('history')[0].messages.map(m => m.seq), ...A.of('chat').map(m => m.seq));
  const peek = await wsClient(ann.token);
  check('a huge number is clamped to the newest message, not stored as is', peek.of('receipts')[0].delivered.Bob <= newest + 5, JSON.stringify(peek.of('receipts')[0].delivered));
  peek.ws.close();

  console.log('Second device and fresh join');
  const B2 = await wsClient(bob.token);
  B.send({ type: 'read', chat: 'general', upTo: 999999 });
  await sleep(150);
  check('Bob\'s second device gets his General seen-position too', B2.of('read_cursor').some(m => m.chat === 'general'));
  check('General has no ticks for anyone else', A.of('receipt').every(m => m.chat !== 'general'));
  const A2 = await wsClient(ann.token);
  const snap = A2.of('receipts')[0];
  check('Ann on a fresh device sees Bob\'s delivered number', snap.delivered.Bob >= s1);
  check('...and how far Bob has read their chat', snap.read.some(r => r.user === 'Bob' && r.chat === 'Bob' && r.seq === s1));
  A2.ws.close();

  console.log('Offline receiver');
  C.ws.close();
  await sleep(150);
  A.send({ type: 'chat', id: 'p2', text: 'hi Cy', to: 'Cy' });
  await sleep(150);
  const s2 = A.of('ack').find(m => m.id === 'p2').seq;
  const C2 = await wsClient(cy.token);
  check('the message waits in Cy\'s history; Cy\'s unread position is before it', C2.of('history')[0].messages.some(m => m.id === 'p2') && !(C2.of('receipts')[0].mine.Ann >= s2));
  C2.send({ type: 'delivered', upTo: s2 });
  await sleep(150);
  check('once Cy\'s app connects and confirms, Ann (online) gets the delivered tick', receiptsFor(A, 'Cy').some(m => m.delivered >= s2));

  console.log('Group chat');
  A.send({ type: 'group_create', name: 'Team', members: ['Bob', 'Cy'] });
  await sleep(200);
  const gid = A.of('group_created')[0].group.id, gkey = 'group:' + gid;
  A.send({ type: 'chat', id: 'g1', text: 'team hi', group: gid });
  await sleep(150);
  const s3 = A.of('ack').find(m => m.id === 'g1').seq;
  B.send({ type: 'delivered', upTo: s3 });
  await sleep(150);
  check('group: Bob\'s delivery is reported to the sender', receiptsFor(A, 'Bob').some(m => m.delivered >= s3));
  B.send({ type: 'read', chat: gkey, upTo: s3 });
  await sleep(150);
  check('group: Bob\'s seen-position is reported with the group key', A.of('receipt').some(m => m.user === 'Bob' && m.chat === gkey && m.read === s3));
  D.send({ type: 'read', chat: gkey, upTo: s3 });
  D.send({ type: 'delivered', upTo: s3 });
  await sleep(150);
  check('a non-member cannot mark a group as seen (nothing reaches the group)', !A.of('receipt').some(m => m.user === 'Dee'));
  const A3 = await wsClient(ann.token);
  check('a fresh join gets each member\'s position in my groups, and not Dee\'s',
    A3.of('receipts')[0].read.some(r => r.chat === gkey && r.user === 'Bob') && !A3.of('receipts')[0].read.some(r => r.user === 'Dee'));
  check('Dee never gets a seen-position for a group she is not in', !D.of('read_cursor').some(m => m.chat === gkey));
  A3.ws.close();

  console.log('Unread positions survive a missed message');
  const eve = await register('Eve');
  const E = await wsClient(eve.token);
  const eveGeneral = E.of('receipts')[0].mine.general;
  E.ws.close();
  await sleep(150);
  A.send({ type: 'chat', id: 'gen1', text: 'hello Eve-less room' });
  await sleep(150);
  const sGen = A.of('ack').find(m => m.id === 'gen1').seq;
  const E2 = await wsClient(eve.token);
  check('on her second join Eve is NOT baselined again: the new message stays unread',
    E2.of('receipts')[0].mine.general === eveGeneral && E2.of('history')[0].messages.some(m => m.seq === sGen) && eveGeneral < sGen);
  E2.ws.close();

  console.log('Protocol 2 (HTTP + SSE)');
  const S = await sseClient(dee.token, 'sid-dee');
  check('the SSE stream gets the receipts frame, and it has no resume id (only chat lines do)', S.of('receipts').length === 1 && !S.of('receipts')[0]._hasId);
  A.send({ type: 'chat', id: 'p3', text: 'hi Dee', to: 'Dee' });
  await sleep(200);
  const s4 = A.of('ack').find(m => m.id === 'p3').seq;
  let r = await S.up({ type: 'delivered', upTo: s4 });
  check('POST delivered is answered 200 ok', r.status === 200 && (await r.json()).type === 'ok');
  r = await S.up({ type: 'read', chat: 'Ann', upTo: s4 });
  await sleep(150);
  check('POST read is answered 200 ok', r.status === 200);
  check('...and Ann (on WebSocket) gets both ticks from an SSE reader',
    receiptsFor(A, 'Dee').some(m => m.delivered === s4) && A.of('receipt').some(m => m.user === 'Dee' && m.chat === 'Dee' && m.read === s4));
  check('...and Dee\'s stream gets her read_cursor, without a resume id', S.of('read_cursor').some(m => m.chat === 'Ann' && !m._hasId));
  r = await S.up({ type: 'bogus' });
  check('unknown POST types are still refused (400)', r.status === 400);
  S.close();

  console.log('Not joined yet');
  const raw = new WebSocket('ws://localhost:' + PORT);
  await new Promise(res => raw.on('open', res));
  raw.send(JSON.stringify({ type: 'delivered', upTo: 5 }));
  raw.send(JSON.stringify({ type: 'read', chat: 'general', upTo: 5 }));
  await sleep(150);
  check('a connection that has not joined cannot send receipts (ignored, no crash)', raw.readyState === 1);
  raw.close();

  console.log('Restart the server: ticks and positions are stored');
  [A, B, B2, C2, D].forEach(c => c.ws.close());
  await stopServer();
  await startServer();
  const bobAgain = await (await post('/login', { name: 'Bob', password: 'secret1' })).json();
  const annAgain = await (await post('/login', { name: 'Ann', password: 'secret1' })).json();
  const Bn = await wsClient(bobAgain.token, 0);
  check('Bob\'s seen-positions survived (private chat + General)', Bn.of('receipts')[0].mine.Ann === s1 && Bn.of('receipts')[0].mine.general > 0);
  const An = await wsClient(annAgain.token, 0);
  check('Ann still sees Bob\'s ticks', An.of('receipts')[0].delivered.Bob >= s1 && An.of('receipts')[0].read.some(r => r.user === 'Bob' && r.chat === 'Bob' && r.seq === s1));
  Bn.ws.close(); An.ws.close();
  await stopServer();
  for (const ext of ['', '-wal', '-shm']) try { fs.unlinkSync(DB + ext); } catch {}
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async (e) => { console.error('Test crashed:', e); try { await stopServer(); } catch {} process.exit(1); });
