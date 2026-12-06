// chat.js - conversations: receiving, switching chats, drawing messages, ticks, the "unread messages" bar,
// day separators and message grouping
// (classic script: shares globals with the other files in client/js; load order is set in index.html)
// Typing, reactions, replies and alerts live in extras.js.

const jumpBtn = document.getElementById('jumpBtn');
const NEAR_BOTTOM_PX = 80;     // closer than this to the end of the log = "at the bottom"
const GROUP_MS = 5 * 60 * 1000;   // messages from one person less than 5 minutes apart stack together

let divider = null;            // the "N unread messages" bar inside the open chat (or null)
let unseenBelow = 0;           // new messages that arrived while you were scrolled up reading old ones

function nearBottom() { return log.scrollHeight - log.scrollTop - log.clientHeight < NEAR_BOTTOM_PX; }
function scrollToBottom() { log.scrollTop = log.scrollHeight; }
function narrowScreen() { return matchMedia('(max-width: 799px)').matches; }

// Is the open chat really in front of the person's eyes? (tab in front, and on a phone: not the chat list)
function viewingChat() {
  return document.visibilityState === 'visible' && (!narrowScreen() || appEl.dataset.view === 'chat');
}

// The side list is redrawn at most once per burst of messages
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  queueMicrotask(() => { renderQueued = false; renderUsers(); });
}

// ---------- Receiving: file each message into its conversation ----------
function receive(msg) {
  if (msg.seq <= lastSeq) return;   // already have it, so skip (no duplicates)
  lastSeq = msg.seq;
  if (msg.id && msg.from === username) removeFromOutbox(msg.id);   // our own message came back: confirmed

  const key = chatKeyFor(msg);
  if (!chats.has(key)) chats.set(key, []);
  chats.get(key).push(msg);
  scheduleDeliveredAck();           // our app now holds it: the sender's ticks can go to "delivered"

  const incoming = msg.type === 'chat' && msg.from !== username;
  if (incoming) clearTyping(key, msg.from);   // the message has landed, so "typing..." is over
  if (!historyLoaded) return;       // first load: afterHistory() draws everything and counts what is unread

  const fresh = incoming && msg.seq > (readUpTo.get(key) || 0);   // not already seen on another device
  if (key === activeChat) {
    const viewing = viewingChat();
    const stick = !incoming || (viewing && nearBottom());   // own messages always scroll; others only if you are at the bottom
    if (incoming && !viewing) {                              // looking elsewhere: the bar + the badge count it
      bumpDivider();
      unread.set(key, (unread.get(key) || 0) + 1);
    }
    appendMessage(msg, { stick });
    if (incoming && viewing) {
      if (stick) markRead(key);
      else { unseenBelow++; updateJump(); }                  // you are reading old messages: do not claim "seen" yet
    }
  } else if (fresh) {
    unread.set(key, (unread.get(key) || 0) + 1);
  }
  scheduleRender();
  if (fresh) { if (alertBatch) alertBatch.push(msg); else notifyIncoming([msg]); }   // sound, vibration, banner
}

// First history is in: count what is unread in every chat, then draw the open chat
function afterHistory() {
  chats.forEach((list, key) => {
    const cursor = readUpTo.get(key) || 0;
    const n = list.filter(m => m.type === 'chat' && m.from !== username && m.seq > cursor).length;
    if (n) unread.set(key, n); else unread.delete(key);
  });
  openChat(activeChat, { stay: true, force: true });
}

// ---------- Read positions ("seen") ----------
// Tell the server (and so the senders) that the open chat has been looked at up to its newest message
function markRead(key) {
  const list = chats.get(key) || [];
  const newest = list.length ? list[list.length - 1].seq : 0;
  if (newest > (readUpTo.get(key) || 0)) {
    readUpTo.set(key, newest);
    sendControl({ type: 'read', chat: key, upTo: newest });
  }
  if (key === activeChat && divider) divider.dataset.settled = '1';   // the bar now describes what WAS unread; later arrivals get a new bar
  if (unread.delete(key)) scheduleRender();
}
// The chat comes back in front of the eyes (tab shown again, scrolled to the end): now it counts as seen
function markActiveRead() {
  if (!historyLoaded || !viewingChat() || !nearBottom()) return;
  if (unseenBelow) { unseenBelow = 0; updateJump(); }
  markRead(activeChat);
}
document.addEventListener('visibilitychange', markActiveRead);
window.addEventListener('focus', markActiveRead);
log.addEventListener('scroll', () => { if (nearBottom()) markActiveRead(); }, { passive: true });
jumpBtn.addEventListener('click', () => { scrollToBottom(); markActiveRead(); });
function updateJump() {
  jumpBtn.classList.toggle('hidden', unseenBelow === 0);
  document.getElementById('jumpCount').textContent = unseenBelow > 99 ? '99+' : unseenBelow;
}

// A snapshot from the server on every (re)connect: how far everybody has got, and how far I have read
function applyReceiptsSnapshot(d) {
  Object.entries(d.delivered || {}).forEach(([user, seq]) => {
    if (seq > (peerDelivered.get(user) || 0)) peerDelivered.set(user, seq);
  });
  (d.read || []).forEach(r => setPeerRead(r.chat, r.user, r.seq));
  const mine = d.mine || {};
  Object.entries(mine).forEach(([chat, seq]) => {
    if (seq > (readUpTo.get(chat) || 0)) { readUpTo.set(chat, seq); if (historyLoaded) recountUnread(chat); }
  });
  // Anything I read while the connection was down: tell the server now
  readUpTo.forEach((seq, chat) => { if (seq > (mine[chat] || 0)) sendControl({ type: 'read', chat, upTo: seq }); });
  updateTicks();
  scheduleRender();
}
// Somebody's app confirmed a delivery, or they looked at a chat I am in
function applyReceipt(d) {
  if (d.delivered && d.delivered > (peerDelivered.get(d.user) || 0)) peerDelivered.set(d.user, d.delivered);
  if (d.read) setPeerRead(d.chat, d.user, d.read);
  updateTicks();
  scheduleRender();
}
// I read a chat on another device of mine: clear its unread badge here too
function applyReadCursor(d) {
  if (d.upTo > (readUpTo.get(d.chat) || 0)) {
    readUpTo.set(d.chat, d.upTo);
    recountUnread(d.chat);
  }
}
function recountUnread(key) {
  const cursor = readUpTo.get(key) || 0;
  const n = (chats.get(key) || []).filter(m => m.type === 'chat' && m.from !== username && m.seq > cursor).length;
  if (n) unread.set(key, n); else unread.delete(key);
  scheduleRender();
}

// ---------- The ticks ----------
// pending = not on the server yet (clock) | sent = on the server (1 tick) | delivered = on their phone (2 ticks)
// | read = they opened the chat (2 blue ticks). In a group "delivered" / "read" mean EVERY other member.
const TICK_SVG = {
  pending: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.6"/><path d="M8 4.9V8l2.2 1.3"/></svg>',
  sent: '<svg viewBox="0 0 16 16"><path d="M3 8.6l3.1 3.1 6.9-7"/></svg>',
  delivered: '<svg viewBox="0 0 20 16"><path d="M1.5 8L5 11.5 13.5 3"/><path d="M7.6 9L10 11.5 18.5 3"/></svg>',
};
TICK_SVG.read = TICK_SVG.delivered;

// The people a message in this chat was meant for. With a message: in a group, only the members who were
// already in when it was sent (someone added later never gets the older messages, so they must not hold back its ticks).
function othersIn(key, msg) {
  if (isGroupKey(key)) {
    const g = groupForKey(key);
    if (!g) return [];
    const joined = g.joined || {};
    return g.members.filter(m => m !== username && (!msg || !msg.seq || msg.seq >= (joined[m] || 0)));
  }
  return key === GENERAL ? [] : [key];
}
function statusOf(msg, key) {
  if (!msg.seq) return 'pending';
  const others = othersIn(key, msg);
  if (others.length === 0) return 'sent';                         // General has no single receiver
  const reads = peerRead.get(key);
  if (reads && others.every(u => (reads.get(u) || 0) >= msg.seq)) return 'read';
  if (others.every(u => (peerDelivered.get(u) || 0) >= msg.seq)) return 'delivered';
  return 'sent';
}
function tickTitle(msg, key, status) {
  const others = othersIn(key, msg);
  if (isGroupKey(key) && others.length) {
    const reads = peerRead.get(key);
    const seen = others.filter(u => reads && (reads.get(u) || 0) >= msg.seq).length;
    const got = others.filter(u => (peerDelivered.get(u) || 0) >= msg.seq).length;
    return `Seen by ${seen} of ${others.length} · Delivered to ${got} of ${others.length}`;
  }
  return { pending: 'Sending...', sent: 'Sent', delivered: 'Delivered', read: 'Seen' }[status];
}
function setTicks(el, status, title) {
  if (el.dataset.status === status) { el.title = title; return; }
  el.dataset.status = status;
  el.innerHTML = TICK_SVG[status];      // fixed strings above, never user text
  el.title = title;
}
// Re-evaluate every tick in the open chat (a receipt arrived)
function updateTicks() {
  log.querySelectorAll('.row.mine[data-seq]').forEach(row => {
    const el = row.querySelector('.ticks');
    if (!el) return;
    const msg = { seq: Number(row.dataset.seq) };
    const status = statusOf(msg, activeChat);
    setTicks(el, status, tickTitle(msg, activeChat, status));
  });
}

// ---------- Switching conversations ----------
// opts.stay  = do not slide to the chat view on a phone (used at start-up)
// opts.force = redraw even if this chat is already open
function openChat(key, opts = {}) {
  if (key === activeChat && historyLoaded && !opts.force) {   // same chat again: just bring it to the front
    showView('chat');
    // messages that came in while the chat was out of sight: take the person to the "unread" bar
    if (divider && (unread.get(key) || 0) > 0) log.scrollTop = Math.max(0, divider.offsetTop - 12);
    if (viewingChat()) markRead(key);
    if (!touchScreen) document.getElementById('text').focus();
    return;
  }
  stopTyping();                                // we may have been typing into the chat we are leaving
  if (key !== activeChat) cancelReply();       // a reply belongs to ONE chat
  activeChat = key;
  divider = null;
  unseenBelow = 0;
  updateJump();

  const cursor = readUpTo.get(key) || 0;
  const list = chats.get(key) || [];
  const pendingHere = outbox.filter(o => keyOfItem(o) === key);
  log.innerHTML = '';
  log.dataset.kind = kindOf(key);

  // Draw the history; the first message I have not seen yet gets the "N unread messages" bar above it
  let unseen = 0;
  list.forEach(m => {
    if (m.type === 'chat' && m.from !== username && m.seq > cursor) {
      if (!divider) { ensureDaySeparator(m.ts); divider = makeDivider(); log.appendChild(divider); }   // the day pill comes first
      unseen++;
    }
    appendMessage(m, { stick: false });
  });
  if (divider) setDividerCount(unseen);
  pendingHere.forEach(appendPending);

  if (list.length === 0 && pendingHere.length === 0) {
    const div = document.createElement('div');
    div.className = 'empty-chat';
    div.id = 'emptyChat';
    const title = document.createElement('div');
    title.className = 'empty-title';
    const sub = document.createElement('div');
    sub.className = 'empty-sub';
    if (key === GENERAL) {
      title.textContent = 'It\'s quiet in here.';
      sub.textContent = 'Say hi to everyone 👋';
    } else if (isGroupKey(key)) {
      title.textContent = 'A fresh group.';
      sub.textContent = 'Only its members can see these messages.';
    } else {
      title.textContent = `Just you and ${key}.`;
      sub.textContent = `🔒 Only the two of you can see these messages.`;
    }
    div.append(title, sub);          // textContent only: a name can never become markup
    log.appendChild(div);
  }

  const g = isGroupKey(key) ? groupForKey(key) : null;
  document.getElementById('text').placeholder =
    key === GENERAL ? 'Message everyone...'
    : isGroupKey(key) ? `Message ${g ? g.name : 'the group'}...`
    : `Message ${key} privately...`;

  updateHeader();
  if (!opts.stay) showView('chat');

  // Phones: the unread bar goes to the top of the screen (like WhatsApp); otherwise start at the newest message
  if (divider) log.scrollTop = Math.max(0, divider.offsetTop - 12); else scrollToBottom();
  if (viewingChat()) markRead(key);            // opening the chat = looking at it
  renderUsers();
  if (!touchScreen && !opts.stay) document.getElementById('text').focus();
}

function updateHeader() {
  const icon = document.getElementById('chatIcon');
  const title = document.getElementById('chatTitle');
  const sub = document.getElementById('chatSub');
  sub.classList.remove('is-online', 'is-typing');
  document.getElementById('groupInfoBtn').classList.toggle('hidden', !(isGroupKey(activeChat) && groupForKey(activeChat)));
  if (activeChat === GENERAL) {
    setAvatar(icon, { label: '💬', general: true });
    title.textContent = 'General';
    const online = users.filter(u => u.online).length;
    sub.textContent = online ? `Everyone · ${online} online` : 'Everyone';
  } else if (isGroupKey(activeChat)) {
    const g = groupForKey(activeChat);
    setAvatar(icon, { label: '👥', color: colorFor(g ? g.name : activeChat) });
    title.textContent = g ? g.name : 'Group';
    sub.textContent = g ? g.members.map(m => (m === username ? 'You' : m)).join(', ') : 'Group';
  } else {
    const u = users.find(x => x.name === activeChat);
    const online = !!(u && u.online);
    setAvatar(icon, { label: activeChat.charAt(0).toUpperCase(), color: colorFor(activeChat), online });
    title.textContent = activeChat;
    sub.textContent = online ? 'online' : (u ? 'last seen ' + formatLastSeen(u.lastSeen) : '');
    sub.classList.toggle('is-online', online);
  }
  const typing = typingLabel(activeChat);      // "typing..." replaces the subtitle while it lasts
  if (typing) { sub.textContent = typing; sub.classList.remove('is-online'); sub.classList.add('is-typing'); }
}

// An avatar circle: a letter / emoji on a colour, with the green "online" spot like WhatsApp / Instagram
function setAvatar(el, { label, color, online, general }) {
  el.textContent = label;
  el.style.background = color || '';
  el.classList.toggle('general-icon', !!general);
  if (online !== undefined) {
    const dot = document.createElement('span');
    dot.className = 'presence' + (online ? ' on' : '');
    el.appendChild(dot);
  }
}

// ---------- The "N unread messages" bar ----------
function makeDivider() {
  const d = document.createElement('div');
  d.className = 'unread-divider';
  d.appendChild(document.createElement('span'));
  return d;
}
function setDividerCount(n) {
  divider.dataset.count = n;
  divider.firstChild.textContent = n === 1 ? '1 unread message' : n + ' unread messages';
}
// A message arrives in the open chat while nobody is looking: the bar appears (or its number grows)
function bumpDivider() {
  if (divider && divider.dataset.settled) { divider.remove(); divider = null; }   // an old bar (already read): start a fresh one
  if (!divider) { divider = makeDivider(); log.appendChild(divider); divider.dataset.count = 0; }
  setDividerCount(Number(divider.dataset.count) + 1);
}

// ---------- Day separators ("Today", "Yesterday") ----------
function dayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
}
function dayLabel(ts) {
  const d = new Date(ts), now = new Date();
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return d.toLocaleDateString([], { weekday: 'long' });
  return d.toLocaleDateString([], d.getFullYear() === now.getFullYear()
    ? { day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' });
}
// Add a "Today" style pill if the newest thing in the log is from another day
function ensureDaySeparator(ts) {
  const key = dayKey(ts);
  for (let i = log.children.length - 1; i >= 0; i--) {
    const day = log.children[i].dataset.day;
    if (day) { if (day === key) return; break; }
  }
  const sep = document.createElement('div');
  sep.className = 'day-sep';
  sep.dataset.day = key;
  sep.textContent = dayLabel(ts);
  log.appendChild(sep);
}

// ---------- Displaying one message in the open chat ----------
// Returns the element it added. opts.stick = scroll down to it (default yes)
function appendMessage(msg, opts = {}) {
  const empty = document.getElementById('emptyChat');
  if (empty) empty.remove();
  const ts = msg.ts || Date.now();
  ensureDaySeparator(ts);
  let el;
  if (msg.type === 'system') {
    el = document.createElement('div');
    el.className = 'system';
    el.dataset.day = dayKey(ts);
    el.textContent = msg.text;
  } else {
    const mine = msg.from === username;
    el = document.createElement('div');
    el.className = 'row' + (mine ? ' mine' : '');
    el.dataset.from = msg.from;
    el.dataset.ts = ts;
    el.dataset.day = dayKey(ts);
    if (msg.seq) el.dataset.seq = msg.seq;
    // Several messages in a row from one person stack tightly; only the first shows the avatar and name
    const prev = log.lastElementChild;
    if (prev && prev.classList.contains('row') && prev.dataset.from === msg.from
        && prev.dataset.day === el.dataset.day && ts - Number(prev.dataset.ts) < GROUP_MS) el.classList.add('grouped');

    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.textContent = msg.from.charAt(0).toUpperCase();
    avatar.style.background = colorFor(msg.from);
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = msg.from;
    name.style.color = inkFor(msg.from);
    bubble.appendChild(name);
    if (msg.reply) bubble.appendChild(makeQuote(msg.reply));   // "Bob: see you at 5" above the text
    const text = document.createElement('div');
    text.className = 'msg-text';   // CSS keeps its line breaks, tabs and repeated spaces exactly as typed
    text.textContent = msg.text;
    bubble.appendChild(text);
    const chips = document.createElement('div');
    chips.className = 'reactions hidden';
    bubble.appendChild(chips);
    const meta = document.createElement('div');
    meta.className = 'meta';
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    meta.appendChild(time);
    if (mine) {
      const ticks = document.createElement('span');
      ticks.className = 'ticks';
      const status = statusOf(msg, activeChat);
      setTicks(ticks, status, tickTitle(msg, activeChat, status));
      meta.appendChild(ticks);
    }
    bubble.appendChild(meta);
    el.append(avatar, bubble);
    if (msg.seq) { decorateRow(el); renderReactions(el); }   // menu, swipe-to-reply, reaction chips: only for stored messages
  }
  log.appendChild(el);
  if (opts.stick !== false) scrollToBottom();   // keep the newest message in view
  return el;
}

// Same name always gets the same color. colorFor = for fills (avatars); inkFor = the same hue as TEXT,
// with a lightness that suits the theme (dark text on the light theme, light text on the dark one)
function hueFor(name) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) % 360;
  return hash;
}
function colorFor(name) { return `hsl(${hueFor(name)}, 60%, 55%)`; }
function inkFor(name) { return `hsl(${hueFor(name)}, 62%, var(--ink-l, 55%))`; }
