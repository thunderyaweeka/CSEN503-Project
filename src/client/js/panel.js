// panel.js - the chat list (left side), settings menu, phone navigation, new-group dialog
// (classic script: shares globals with the other files in client/js; load order is set in index.html)

// ---------- Phone navigation: chat list <-> open chat ----------
// On a wide screen both are always visible (CSS ignores data-view). On a phone only one is:
// opening a chat slides it over the list, the ‹ button (or the phone's Back button) returns.
function showView(view) {
  if (view === 'chat' && narrowScreen() && appEl.dataset.view !== 'chat') {
    try { history.pushState({ view: 'chat' }, ''); } catch {}   // so the phone's Back button goes to the list
  }
  appEl.dataset.view = view;
}
document.getElementById('backBtn').addEventListener('click', () => {
  if (history.state && history.state.view === 'chat') history.back();   // popstate below shows the list
  else showView('list');
});
window.addEventListener('popstate', () => { appEl.dataset.view = 'list'; });
// Rotating the phone / resizing the window across the 800px line: make the open chat count as seen again
matchMedia('(max-width: 799px)').addEventListener('change', () => { markActiveRead(); });

// ---------- Settings menu (the ⋮ button) ----------
const menu = document.getElementById('menu');
const menuBtn = document.getElementById('menuBtn');
function toggleMenu(open) {
  menu.classList.toggle('hidden', !open);
  menuBtn.setAttribute('aria-expanded', String(open));
}
menuBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleMenu(menu.classList.contains('hidden')); });
document.addEventListener('click', (e) => { if (!menu.contains(e.target)) toggleMenu(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleMenu(false); });

// ---------- The chat list ----------
// One row. Chats show the last message, its time, the ticks (if it is mine) and the unread count;
// people you have not written to yet show their online state. While someone types, the preview says so.
function chatRow({ key, label, avatar, last, subtitle, offline }) {
  const li = document.createElement('li');
  const count = unread.get(key) || 0;
  li.className = 'chat-row' + (offline ? ' offline' : '') + (key === activeChat ? ' active' : '') + (count ? ' has-unread' : '');
  li.addEventListener('click', () => openChat(key));

  const av = document.createElement('div');
  av.className = 'avatar lg';
  setAvatar(av, avatar);

  const main = document.createElement('div');
  main.className = 'chat-main';
  const top = document.createElement('div');
  top.className = 'chat-top';
  const name = document.createElement('span');
  name.className = 'chat-name';
  name.textContent = label;
  top.appendChild(name);
  if (last) {
    const time = document.createElement('span');
    time.className = 'chat-time';
    time.textContent = formatListTime(last.ts);
    top.appendChild(time);
  }
  const bottom = document.createElement('div');
  bottom.className = 'chat-bottom';
  const preview = document.createElement('span');
  preview.className = 'chat-preview';
  const typing = typingLabel(key);
  if (typing) {
    const t = document.createElement('span');
    t.className = 'typing-text';
    t.textContent = typing;
    preview.appendChild(t);
  } else if (last) {
    if (last.type === 'chat' && last.from === username) {          // my message: show its ticks, like WhatsApp
      const ticks = document.createElement('span');
      ticks.className = 'ticks';
      const status = statusOf(last, key);
      setTicks(ticks, status, tickTitle(last, key, status));
      preview.appendChild(ticks);
    }
    const who = last.type === 'chat' && isGroupKey(key) && last.from !== username ? last.from + ': ' : '';
    preview.appendChild(document.createTextNode(who + last.text.replace(/\s+/g, ' ')));
  } else {
    preview.textContent = subtitle || '';
  }
  bottom.appendChild(preview);
  if (count) {
    const badge = document.createElement('span');
    badge.className = 'unread';
    badge.textContent = count > 99 ? '99+' : count;
    bottom.appendChild(badge);
  }
  main.append(top, bottom);
  li.append(av, main);
  return li;
}

// The newest message worth showing as a preview: a real chat line if there is one, else a notice
function lastOf(key) {
  const list = chats.get(key) || [];
  for (let i = list.length - 1; i >= 0; i--) if (list[i].type === 'chat') return list[i];
  return list.length ? list[list.length - 1] : null;
}

function renderUsers() {
  // Your own entry (in the settings menu): how many devices are using your name right now
  const me = users.find(u => u.name === username);
  const devices = me ? me.devices : 1;
  document.getElementById('meDevices').textContent = `Online on ${devices} device${devices === 1 ? '' : 's'}`;

  const byName = new Map(users.map(u => [u.name, u]));
  const rows = [];
  // General is always first; groups and private chats follow, newest activity on top
  rows.push({ key: GENERAL, label: 'General', avatar: { label: '💬', general: true }, last: lastOf(GENERAL), subtitle: 'Everyone', pin: true });
  groups.forEach(g => rows.push({
    key: GROUP_PREFIX + g.id, label: g.name, avatar: { label: '👥', color: colorFor(g.name) },
    last: lastOf(GROUP_PREFIX + g.id), subtitle: `${g.members.length} members`,
  }));
  const withChat = new Set();
  chats.forEach((list, key) => {
    if (key === GENERAL || isGroupKey(key) || key === username || !list.length) return;
    withChat.add(key);
    const u = byName.get(key);
    rows.push({
      key, label: key, last: lastOf(key),
      avatar: { label: key.charAt(0).toUpperCase(), color: colorFor(key), online: !!(u && u.online) },
    });
  });
  rows.sort((a, b) => (b.pin ? 1 : 0) - (a.pin ? 1 : 0) || ((b.last ? b.last.ts : 0) - (a.last ? a.last.ts : 0)));
  const list = document.getElementById('chatList');
  list.replaceChildren(...rows.map(chatRow));

  // People I have not written to yet: online first, then alphabetical
  const others = users
    .filter(u => u.name !== username && !withChat.has(u.name))
    .sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
  const peopleList = document.getElementById('userList');
  peopleList.replaceChildren(...others.map(u => chatRow({
    key: u.name, label: u.name, last: null,
    avatar: { label: u.name.charAt(0).toUpperCase(), color: colorFor(u.name), online: u.online },
    offline: !u.online,
    subtitle: u.online ? (u.devices > 1 ? `Online · ${u.devices} devices` : 'Online') : 'Offline · last seen ' + formatLastSeen(u.lastSeen),
  })));
  document.getElementById('peopleLabel').classList.toggle('hidden', others.length === 0);
  if (others.length === 0 && withChat.size === 0 && users.length <= 1) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Nobody else is here yet. Invite a friend and start yapping.';
    peopleList.appendChild(li);
    document.getElementById('peopleLabel').classList.remove('hidden');
  }

  // Unread totals: the ‹ button on a phone, and the browser tab title "(3) Yapp"
  const totalUnread = [...unread.entries()].reduce((a, [key, n]) => a + (key === activeChat && viewingChat() ? 0 : n), 0);
  const badge = document.getElementById('unreadBadge');
  badge.textContent = totalUnread > 99 ? '99+' : totalUnread;
  badge.classList.toggle('hidden', totalUnread === 0);
  document.title = totalUnread ? `(${totalUnread}) Yapp` : 'Yapp';
}

function formatLastSeen(ts) {
  if (!ts) return 'a while ago';
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? 'today at ' + time
    : d.toLocaleDateString() + ' ' + time;
}
// Time shown on a chat row: today = the clock time, yesterday = "Yesterday", older = the date
function formatListTime(ts) {
  const d = new Date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  return d.toDateString() === yesterday.toDateString() ? 'Yesterday' : d.toLocaleDateString();
}

// ---------- New group dialog ----------
const groupOverlay = document.getElementById('groupOverlay');
const groupNameInput = document.getElementById('groupNameInput');
const groupMembersBox = document.getElementById('groupMembers');
const groupError = document.getElementById('groupError');
const groupCreateBtn = document.getElementById('groupCreateBtn');

function openGroupDialog() {
  groupNameInput.value = '';
  groupError.textContent = '';
  groupCreateBtn.disabled = false;
  // Everyone the server knows, except me: online first, then alphabetical
  const others = users
    .filter(u => u.name !== username)
    .sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
  groupMembersBox.innerHTML = '';
  if (others.length === 0) {
    const div = document.createElement('div');
    div.className = 'none';
    div.textContent = 'Nobody else has joined yet';
    groupMembersBox.appendChild(div);
  }
  others.forEach(u => {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = u.name;
    label.append(box, document.createTextNode(u.name + (u.online ? '' : ' (offline)')));
    groupMembersBox.appendChild(label);
  });
  groupOverlay.classList.remove('hidden');
  groupNameInput.focus();
}
function closeGroupDialog() { groupOverlay.classList.add('hidden'); }
document.getElementById('newGroupBtn').addEventListener('click', openGroupDialog);
document.getElementById('groupCancelBtn').addEventListener('click', closeGroupDialog);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeGroupDialog(); });
document.getElementById('groupForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = groupNameInput.value.trim();
  const members = [...groupMembersBox.querySelectorAll('input:checked')].map(b => b.value);
  if (!name) { groupError.textContent = 'Give the group a name'; return; }
  if (members.length === 0) { groupError.textContent = 'Pick at least one other member'; return; }
  groupError.textContent = '';
  groupCreateBtn.disabled = true;   // wait for the server's answer
  requestGroup({ type: 'group_create', name, members });
});

// The server's answers (called from connection.js)
function onGroupCreated(group) {
  closeGroupDialog();
  if (!groups.some(g => g.id === group.id)) groups.push(group);   // the 'groups' event usually got here first
  openChat(GROUP_PREFIX + group.id);
}
function showGroupError(reason) {
  if (!membersOverlay.classList.contains('hidden')) {   // the answer to an add / remove
    membersError.textContent = 'Could not change the group: ' + reason;
    membersAddBtn.disabled = false;
    return;
  }
  groupError.textContent = 'Could not create the group: ' + reason;
  groupCreateBtn.disabled = false;
}

// A new list of my groups (sent when I join, and whenever a group I am or was in changes)
function onGroups(list) {
  groups = list;
  // A group I was removed from: its chat and messages go away, and if it was open, General opens instead
  [...chats.keys()].filter(k => isGroupKey(k) && !groupForKey(k)).forEach(k => { chats.delete(k); unread.delete(k); });
  if (isGroupKey(activeChat) && !groupForKey(activeChat)) {
    closeMembersDialog();
    openChat(GENERAL, { stay: true, force: true });
  }
  renderUsers();
  updateHeader();
  if (!membersOverlay.classList.contains('hidden')) fillMembersDialog();
}

// ---------- Group members dialog ----------
// Everyone sees who is in the group; only its creator gets the Remove buttons and the "Add people" list.
// The server checks the creator rule again: the buttons only being hidden would not be enough.
const membersOverlay = document.getElementById('membersOverlay');
const membersList = document.getElementById('membersList');
const membersAdd = document.getElementById('membersAdd');
const membersAddPart = document.getElementById('membersAddPart');
const membersError = document.getElementById('membersError');
const membersAddBtn = document.getElementById('membersAddBtn');

function fillMembersDialog() {
  const g = groupForKey(activeChat);
  if (!g) return closeMembersDialog();
  const mine = g.createdBy === username;
  document.getElementById('membersTitle').textContent = `${g.name} · ${g.members.length} members`;
  membersList.innerHTML = '';
  g.members.forEach(m => {
    const row = document.createElement('div');
    row.className = 'member-row';
    const who = document.createElement('span');
    who.textContent = m === username ? 'You' : m;            // textContent: a name is never treated as HTML
    row.appendChild(who);
    if (m === g.createdBy) {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = 'creator';
      row.appendChild(tag);
    } else if (mine) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link';
      btn.textContent = 'Remove';
      btn.addEventListener('click', () => {
        if (!confirm(`Remove ${m} from "${g.name}"?`)) return;
        membersError.textContent = '';
        requestGroup({ type: 'group_remove', group: g.id, member: m });
      });
      row.appendChild(btn);
    }
    membersList.appendChild(row);
  });
  membersAddPart.classList.toggle('hidden', !mine);
  membersAddBtn.classList.toggle('hidden', !mine);
  membersAddBtn.disabled = false;
  if (!mine) return;
  const ticked = new Set([...membersAdd.querySelectorAll('input:checked')].map(b => b.value));
  const others = users
    .filter(u => !g.members.includes(u.name))
    .sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
  membersAdd.innerHTML = '';
  if (others.length === 0) {
    const div = document.createElement('div');
    div.className = 'none';
    div.textContent = 'Everyone is already in this group';
    membersAdd.appendChild(div);
    membersAddBtn.classList.add('hidden');   // nobody left to add
  }
  others.forEach(u => {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = u.name;
    box.checked = ticked.has(u.name);
    label.append(box, document.createTextNode(u.name + (u.online ? '' : ' (offline)')));
    membersAdd.appendChild(label);
  });
}
function openMembersDialog() {
  if (!groupForKey(activeChat)) return;
  membersError.textContent = '';
  membersAdd.innerHTML = '';
  fillMembersDialog();
  membersOverlay.classList.remove('hidden');
}
function closeMembersDialog() { membersOverlay.classList.add('hidden'); }
document.getElementById('groupInfoBtn').addEventListener('click', openMembersDialog);
document.getElementById('membersCloseBtn').addEventListener('click', closeMembersDialog);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMembersDialog(); });
document.getElementById('membersForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const g = groupForKey(activeChat);
  const members = [...membersAdd.querySelectorAll('input:checked')].map(b => b.value);
  if (!g) return;
  if (members.length === 0) { membersError.textContent = 'Tick at least one person to add'; return; }
  membersError.textContent = '';
  membersAddBtn.disabled = true;   // wait for the server's answer
  requestGroup({ type: 'group_add', group: g.id, members });
});
// The server accepted an add / remove (the new 'groups' list has usually arrived already)
function onGroupUpdated(group) {
  const i = groups.findIndex(g => g.id === group.id);
  if (i >= 0) groups[i] = group; else groups.push(group);
  membersAdd.innerHTML = '';
  membersError.textContent = '';
  if (!membersOverlay.classList.contains('hidden')) fillMembersDialog();
  renderUsers();
  updateHeader();
}
