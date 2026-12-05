// chat.js - conversations: receiving, switching chats, drawing messages
// (classic script: shares globals with the other files in client/js; load order is set in index.html)

// ---------- Receiving: file each message into its conversation ----------
function receive(msg) {
  if (msg.seq <= lastSeq) return;   // already have it, so skip (no duplicates)
  lastSeq = msg.seq;
  if (msg.id && msg.from === username) removeFromOutbox(msg.id);   // our own message came back: confirmed

  const key = chatKeyFor(msg);
  if (!chats.has(key)) chats.set(key, []);
  chats.get(key).push(msg);

  if (key === activeChat) {
    appendMessage(msg);
  } else if (historyLoaded && msg.type === 'chat' && msg.from !== username) {
    unread.set(key, (unread.get(key) || 0) + 1);
    renderUsers();
  }
}

// ---------- Switching conversations ----------
function openChat(key) {
  activeChat = key;
  unread.delete(key);

  log.innerHTML = '';
  const list = chats.get(key) || [];
  const pendingHere = outbox.filter(o => keyOfItem(o) === key);
  list.forEach(appendMessage);
  pendingHere.forEach(appendPending);
  if (list.length === 0 && pendingHere.length === 0) {
    const div = document.createElement('div');
    div.className = 'empty-chat';
    div.id = 'emptyChat';
    div.textContent = key === GENERAL
      ? 'No messages yet. Say hi to everyone!'
      : isGroupKey(key)
        ? 'No messages yet. Only the members of this group can see them.'
        : `🔒 This is a private chat with ${key}. Only you and ${key} can see these messages.`;
    log.appendChild(div);
  }

  const g = isGroupKey(key) ? groupForKey(key) : null;
  document.getElementById('text').placeholder =
    key === GENERAL ? 'Message everyone...'
    : isGroupKey(key) ? `Message ${g ? g.name : 'the group'}...`
    : `Message ${key} privately...`;
  updateHeader();
  renderUsers();
  toggleDrawer(false);
}

function updateHeader() {
  const icon = document.getElementById('chatIcon');
  const title = document.getElementById('chatTitle');
  const sub = document.getElementById('chatSub');

  if (activeChat === GENERAL) {
    icon.textContent = '💬';
    icon.style.background = '';
    title.textContent = 'General';
    sub.textContent = 'Everyone';
  } else if (isGroupKey(activeChat)) {
    const g = groupForKey(activeChat);
    icon.textContent = '👥';
    icon.style.background = colorFor(g ? g.name : activeChat);
    title.textContent = g ? g.name : 'Group';
    sub.textContent = g ? 'Group · ' + g.members.join(', ') : 'Group';
  } else {
    const u = users.find(x => x.name === activeChat);
    icon.textContent = activeChat.charAt(0).toUpperCase();
    icon.style.background = colorFor(activeChat);
    title.textContent = activeChat;
    sub.textContent = '🔒 Private · ' + (u && u.online ? 'online' : 'offline');
  }
}

// ---------- Displaying one message in the open chat ----------
function appendMessage(msg) {
  const empty = document.getElementById('emptyChat');
  if (empty) empty.remove();

  if (msg.type === 'system') {
    const div = document.createElement('div');
    div.className = 'system';
    div.textContent = msg.text;
    log.appendChild(div);
  } else {
    const mine = msg.from === username;

    const row = document.createElement('div');
    row.className = 'row' + (mine ? ' mine' : '');

    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.textContent = msg.from.charAt(0).toUpperCase();
    avatar.style.background = colorFor(msg.from);

    const bubble = document.createElement('div');
    bubble.className = 'bubble';

    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = msg.from;
    name.style.color = colorFor(msg.from);

    const text = document.createElement('div');
    text.className = 'msg-text';   // CSS keeps its line breaks, tabs and repeated spaces exactly as typed
    text.textContent = msg.text;

    const time = document.createElement('div');
    time.className = 'time';
    time.textContent = new Date(msg.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    bubble.append(name, text, time);
    row.append(avatar, bubble);
    log.appendChild(row);
  }

  log.scrollTop = log.scrollHeight;   // keep the newest message in view
}

// Same name always gets the same color
function colorFor(name) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${hash}, 60%, 55%)`;
}
