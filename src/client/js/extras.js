// extras.js - the "nice to have" parts of a chat: typing indicator, emoji reactions, replies,
// the message menu (react / reply / copy), and alerts for new messages (banner, sound, vibration).
// (classic script: shares globals with the other files in client/js; load order is set in index.html)
// None of this changes how messages are delivered: it only adds small control frames
// ({type:'typing'}, {type:'react'}) and draws extra things around the bubbles.

// =====================================================================
// Typing ("Bob is typing...")
// =====================================================================
// Received:  {type:'typing', user, chat, on}. `chat` is already named from OUR point of view
//            (private chat = the typist's name, otherwise 'general' / 'group:g3').
// Sent:      {type:'typing', chat, on} while the person types; never stored on the server.
const TYPING_SHOW_MS = 6000;     // a "typing" we hear about is shown this long unless it is renewed
const TYPING_RESEND_MS = 2500;   // while we keep typing, tell the others again this often
const TYPING_IDLE_MS = 4000;     // no key pressed for this long = we stopped typing

function applyTyping(d) {
  if (!d || !d.user || !d.chat || d.user === username) return;
  if (d.on === false) { clearTyping(d.chat, d.user); return; }
  if (!typingNow.has(d.chat)) typingNow.set(d.chat, new Map());
  const people = typingNow.get(d.chat);
  clearTimeout(people.get(d.user));
  people.set(d.user, setTimeout(() => clearTyping(d.chat, d.user), TYPING_SHOW_MS));
  refreshTyping(d.chat);
}

function clearTyping(chat, user) {
  const people = typingNow.get(chat);
  if (!people || !people.has(user)) return;
  clearTimeout(people.get(user));
  people.delete(user);
  if (people.size === 0) typingNow.delete(chat);
  refreshTyping(chat);
}

function clearAllTyping() {
  const chatsTyping = [...typingNow.keys()];
  typingNow.forEach(people => people.forEach(timer => clearTimeout(timer)));
  typingNow.clear();
  chatsTyping.forEach(refreshTyping);
}

// Redraw the places that show "typing...": the chat header (if that chat is open) and the chat list
function refreshTyping(chat) {
  if (chat === activeChat) updateHeader();
  scheduleRender();
}

// The text to show for a chat, or '' when nobody is typing there
function typingLabel(key) {
  const people = typingNow.get(key);
  if (!people || people.size === 0) return '';
  if (key !== GENERAL && !isGroupKey(key)) return 'typing...';   // private chat: the header already names them
  const names = [...people.keys()];
  if (names.length === 1) return `${names[0]} is typing...`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing...`;
  return `${names.length} people are typing...`;
}

// Our own typing: called on every keystroke in the message box (main.js)
let typingChat = null, typingSentAt = 0, typingIdle = null;
function noteTyping() {
  const box = document.getElementById('text');
  if (!box.value.trim()) { stopTyping(); return; }
  if (typingChat && typingChat !== activeChat) stopTyping();   // switched chats while typing
  const now = Date.now();
  if (typingChat !== activeChat || now - typingSentAt > TYPING_RESEND_MS) {
    if (sendControl({ type: 'typing', chat: activeChat, on: true }, true)) {
      typingChat = activeChat;
      typingSentAt = now;
    }
  }
  clearTimeout(typingIdle);
  typingIdle = setTimeout(stopTyping, TYPING_IDLE_MS);
}

function stopTyping() {
  clearTimeout(typingIdle);
  typingIdle = null;
  if (!typingChat) return;
  sendControl({ type: 'typing', chat: typingChat, on: false }, true);
  typingChat = null;
  typingSentAt = 0;
}

// =====================================================================
// Reactions (one emoji per person per message)
// =====================================================================
// Received: {type:'reactions', list:[{seq,user,emoji}]} once per (re)connect, before the history,
//           then {type:'reaction', seq, user, emoji|null} for every change.
// Sent:     {type:'react', seq, emoji}: the same emoji again removes it, another one replaces it.

function applyReactionsSnapshot(list) {
  reactions.clear();
  (list || []).forEach(r => setReaction(r.seq, r.user, r.emoji));
  log.querySelectorAll('.row[data-seq]').forEach(renderReactions);
}

function applyReaction(d) {
  setReaction(d.seq, d.user, d.emoji);
  const row = log.querySelector(`.row[data-seq="${Number(d.seq)}"]`);
  if (row) renderReactions(row);
}

function setReaction(seq, user, emoji) {
  seq = Number(seq);
  if (!reactions.has(seq)) reactions.set(seq, new Map());
  const people = reactions.get(seq);
  if (emoji) people.set(user, emoji); else people.delete(user);
  if (people.size === 0) reactions.delete(seq);
}

function sendReact(seq, emoji) {
  sendControl({ type: 'react', seq: Number(seq), emoji }, true);   // the server echoes it back to everyone, us included
}

// Draw the little pills under one message: "👍 2", "❤️ 1" ... (mine highlighted; tap one to toggle it)
function renderReactions(row) {
  const box = row.querySelector('.reactions');
  if (!box) return;
  const people = reactions.get(Number(row.dataset.seq));
  box.replaceChildren();
  if (!people || people.size === 0) { box.classList.add('hidden'); return; }
  const byEmoji = new Map();
  people.forEach((emoji, user) => {
    if (!byEmoji.has(emoji)) byEmoji.set(emoji, []);
    byEmoji.get(emoji).push(user);
  });
  REACTION_SET.filter(e => byEmoji.has(e)).forEach(emoji => {
    const who = byEmoji.get(emoji);
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip' + (who.includes(username) ? ' me' : '');
    chip.textContent = who.length > 1 ? `${emoji} ${who.length}` : emoji;
    chip.title = who.map(u => (u === username ? 'You' : u)).join(', ');
    chip.addEventListener('click', (e) => { e.stopPropagation(); sendReact(row.dataset.seq, emoji); });
    box.appendChild(chip);
  });
  box.classList.remove('hidden');
}

// =====================================================================
// Replies
// =====================================================================
const replyBar = document.getElementById('replyBar');
const QUOTE_MAX = 140;   // same limit the server uses for the quoted text

// The quote shown inside a reply's bubble. Tapping it jumps to the original message.
function makeQuote(reply) {
  const q = document.createElement('div');
  q.className = 'quote';
  q.style.setProperty('--q', inkFor(reply.from || ''));
  const name = document.createElement('div');
  name.className = 'quote-name';
  name.textContent = reply.from === username ? 'You' : reply.from;
  name.style.color = inkFor(reply.from || '');
  const text = document.createElement('div');
  text.className = 'quote-text';
  text.textContent = reply.text;
  q.append(name, text);
  q.addEventListener('click', (e) => { e.stopPropagation(); flashMessage(reply.seq); });
  return q;
}

function flashMessage(seq) {
  const row = log.querySelector(`.row[data-seq="${Number(seq)}"]`);
  if (!row) return;
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  row.classList.remove('flash');
  void row.offsetWidth;            // restart the animation if it is tapped twice
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1400);
}

// Start answering a message: the "Replying to ..." bar appears above the message box
function startReply(msg) {
  const text = msg.text.length > QUOTE_MAX ? msg.text.slice(0, QUOTE_MAX) + '…' : msg.text;
  replyingTo = { seq: Number(msg.seq), from: msg.from, text };
  document.getElementById('replyName').textContent = 'Replying to ' + (msg.from === username ? 'yourself' : msg.from);
  document.getElementById('replyName').style.color = inkFor(msg.from);
  document.getElementById('replyText').textContent = text;
  replyBar.classList.remove('hidden');
  document.getElementById('text').focus();
}

function cancelReply() {
  replyingTo = null;
  replyBar.classList.add('hidden');
}
document.getElementById('replyCancel').addEventListener('click', cancelReply);

// =====================================================================
// One stored message: its menu button, right-click / long-press menu, swipe right to reply
// =====================================================================
const LONG_PRESS_MS = 450;
const SWIPE_MAX_PX = 70, SWIPE_READY_PX = 50;

// What the menu and replies need, read back from the row that appendMessage() drew
function rowMessage(row) {
  const text = row.querySelector('.msg-text');
  return { seq: Number(row.dataset.seq), from: row.dataset.from, text: text ? text.textContent : '' };
}

function decorateRow(row) {
  const bubble = row.querySelector('.bubble');
  if (!bubble) return;

  // Desktop: a small ⌄ button in the corner of the bubble (shown on hover)
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'msg-menu-btn';
  btn.setAttribute('aria-label', 'Message options');
  btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';   // fixed markup, no user text
  btn.addEventListener('click', (e) => { e.stopPropagation(); openMsgMenu(row, btn.getBoundingClientRect()); });
  bubble.appendChild(btn);

  // Right-click opens the same menu
  bubble.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openMsgMenu(row, { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY });
  });

  // Touch: long press = menu, swipe right = reply
  let pressTimer = null, startX = 0, startY = 0, dx = 0, swiping = false, pressed = false;
  const reset = () => {
    clearTimeout(pressTimer);
    pressTimer = null;
    row.style.transform = '';
    row.classList.remove('swiping', 'ready');
    swiping = false;
    dx = 0;
  };
  bubble.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    pressed = false;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    pressTimer = setTimeout(() => {
      pressTimer = null;
      pressed = true;
      if (soundOn) vibrate(15);
      openMsgMenu(row, bubble.getBoundingClientRect());
    }, LONG_PRESS_MS);
  }, { passive: true });
  bubble.addEventListener('touchmove', (e) => {
    const x = e.touches[0].clientX - startX, y = e.touches[0].clientY - startY;
    if (Math.abs(x) > 8 || Math.abs(y) > 8) { clearTimeout(pressTimer); pressTimer = null; }   // moving = not a long press
    if (!swiping && x > 12 && Math.abs(y) < x * 0.6) swiping = true;                             // mostly sideways = a swipe
    if (!swiping) return;
    dx = Math.max(0, Math.min(x, SWIPE_MAX_PX));
    row.style.transform = `translateX(${dx}px)`;
    row.classList.add('swiping');
    row.classList.toggle('ready', dx >= SWIPE_READY_PX);
  }, { passive: true });
  bubble.addEventListener('touchend', (e) => {
    const reply = swiping && dx >= SWIPE_READY_PX;
    reset();
    if (reply) startReply(rowMessage(row));
    if (pressed) e.preventDefault();   // the long press opened the menu: do not also "click"
  });
  bubble.addEventListener('touchcancel', reset);
}

// =====================================================================
// The message menu (#msgMenu): reactions on top, then Reply and Copy
// =====================================================================
const msgMenu = document.getElementById('msgMenu');

function openMsgMenu(row, anchor) {
  const msg = rowMessage(row);
  if (!msg.seq) return;
  const mineNow = (reactions.get(msg.seq) || new Map()).get(username);
  msgMenu.replaceChildren();

  const reacts = document.createElement('div');
  reacts.className = 'menu-reacts';
  REACTION_SET.forEach(emoji => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'react-btn' + (mineNow === emoji ? ' on' : '');
    b.textContent = emoji;
    b.setAttribute('aria-label', 'React ' + emoji);
    b.addEventListener('click', () => { sendReact(msg.seq, emoji); closeMsgMenu(); });
    reacts.appendChild(b);
  });
  msgMenu.appendChild(reacts);

  const action = (label, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'menu-action';
    b.textContent = label;
    b.addEventListener('click', () => { closeMsgMenu(); fn(); });
    msgMenu.appendChild(b);
  };
  action('↩  Reply', () => startReply(msg));
  action('📋  Copy', () => copyText(msg.text));

  // Place it next to the message, kept inside the screen
  msgMenu.classList.remove('hidden');
  const w = msgMenu.offsetWidth, h = msgMenu.offsetHeight, pad = 8;
  let left = Math.min(anchor.left, window.innerWidth - w - pad);
  let top = anchor.bottom + 6;
  if (top + h > window.innerHeight - pad) top = anchor.top - h - 6;   // no room below: open above
  msgMenu.style.left = Math.max(pad, left) + 'px';
  msgMenu.style.top = Math.max(pad, top) + 'px';
}

function closeMsgMenu() { msgMenu.classList.add('hidden'); }
document.addEventListener('click', (e) => { if (!msgMenu.contains(e.target)) closeMsgMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMsgMenu(); });
log.addEventListener('scroll', closeMsgMenu, { passive: true });
window.addEventListener('resize', closeMsgMenu);

// navigator.clipboard only exists on https:// or localhost, and the phones use http://192.168.x.x,
// so fall back to the old copy command there
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
  } else {
    legacyCopy(text);
  }
}
function legacyCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try { document.execCommand('copy'); } catch {}
  area.remove();
}

// =====================================================================
// Alerts for new messages: banner (toast), sound, vibration
// =====================================================================
// receive() collects the messages that are new to this person; a reconnect's history comes as one batch.
const toastEl = document.getElementById('toast');
let toastTimer = null;
const TOAST_MS = 4000;

function notifyIncoming(batch) {
  if (!batch || batch.length === 0) return;
  // Messages in the chat the person is looking at right now need no banner and no sound
  const elsewhere = batch.filter(m => !(chatKeyFor(m) === activeChat && viewingChat()));
  if (elsewhere.length === 0) return;
  if (soundOn) {
    playPing();
    vibrate([60, 40, 60]);
  }
  showToast(elsewhere);
}

function showToast(list) {
  const last = list[list.length - 1];
  const key = chatKeyFor(last);
  const chatsInvolved = new Set(list.map(chatKeyFor));

  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  const body = document.createElement('div');
  body.className = 'toast-body';
  const title = document.createElement('div');
  title.className = 'toast-title';
  const text = document.createElement('div');
  text.className = 'toast-text';

  if (chatsInvolved.size > 1) {
    avatar.textContent = '💬';
    title.textContent = `${list.length} new messages`;
    text.textContent = `in ${chatsInvolved.size} chats`;
  } else {
    const label = isGroupKey(key) ? '👥' : key === GENERAL ? '💬' : last.from.charAt(0).toUpperCase();
    avatar.textContent = label;
    avatar.style.background = key === GENERAL ? '' : colorFor(isGroupKey(key) ? chatTitle(key) : last.from);
    title.textContent = key === GENERAL || isGroupKey(key) ? `${last.from} · ${chatTitle(key)}` : last.from;
    text.textContent = (list.length > 1 ? `(${list.length}) ` : '') + last.text.replace(/\s+/g, ' ');
  }
  body.append(title, text);
  toastEl.replaceChildren(avatar, body);           // textContent only: message text can never become markup
  toastEl.onclick = () => { hideToast(); openChat(chatsInvolved.size > 1 ? GENERAL : key); };
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, TOAST_MS);
}
function hideToast() { clearTimeout(toastTimer); toastEl.classList.add('hidden'); }

// Vibration (phones). Browsers refuse it until the person has touched the page, so only try after that.
function vibrate(pattern) {
  const touched = !navigator.userActivation || navigator.userActivation.hasBeenActive;
  if (navigator.vibrate && touched) navigator.vibrate(pattern);
}

// A short two-note "ping", made with the Web Audio API (no sound file to download).
// Browsers only allow audio after the person has touched the page, so the context is created on the first tap.
let audioCtx = null;
function unlockAudio() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  if (!audioCtx) { try { audioCtx = new Ctx(); } catch { return; } }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
}
['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, unlockAudio, { passive: true }));

function playPing() {
  if (!audioCtx || audioCtx.state !== 'running') return;
  const now = audioCtx.currentTime;
  [[880, 0], [1320, 0.09]].forEach(([freq, at]) => {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, now + at);
    gain.gain.exponentialRampToValueAtTime(0.18, now + at + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.16);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(now + at);
    osc.stop(now + at + 0.18);
  });
}
