// panel.js - side drawer and the people / chats list
// (classic script: shares globals with the other files in public/js; load order is set in index.html)

// ---------- Side panel ----------
const drawer = document.getElementById('drawer');
const backdrop = document.getElementById('backdrop');

function toggleDrawer(open) {
  drawer.classList.toggle('open', open);
  backdrop.classList.toggle('open', open);
}
document.getElementById('usersBtn').addEventListener('click', () => toggleDrawer(true));
document.getElementById('closeDrawer').addEventListener('click', () => toggleDrawer(false));
backdrop.addEventListener('click', () => toggleDrawer(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleDrawer(false); });

// One clickable row in the panel
function chatRow({ key, label, icon, iconColor, subtitle, online, offline }) {
  const li = document.createElement('li');
  li.className = 'user' + (offline ? ' offline' : '') + (key === activeChat ? ' active' : '');
  li.addEventListener('click', () => openChat(key));

  const avatar = document.createElement('div');
  avatar.className = 'avatar' + (key === GENERAL ? ' general-icon' : '');
  avatar.textContent = icon;
  if (iconColor) avatar.style.background = iconColor;
  if (online !== undefined) {
    const dot = document.createElement('span');
    dot.className = 'presence' + (online ? ' on' : '');
    avatar.appendChild(dot);
  }

  const info = document.createElement('div');
  info.className = 'user-info';
  const name = document.createElement('div');
  name.className = 'user-name';
  name.textContent = label;
  const state = document.createElement('div');
  state.className = 'user-state';
  state.textContent = subtitle;
  info.append(name, state);

  li.append(avatar, info);

  const count = unread.get(key);
  if (count) {
    const badge = document.createElement('span');
    badge.className = 'unread';
    badge.textContent = count;
    li.appendChild(badge);
  }
  return li;
}

function renderUsers() {
  // Your own entry: how many devices are using your name right now
  const me = users.find(u => u.name === username);
  const devices = me ? me.devices : 1;
  document.getElementById('meDevices').textContent =
    `You (${username}) are online on ${devices} device${devices === 1 ? '' : 's'}`;

  // General chat row
  const general = document.getElementById('generalList');
  general.innerHTML = '';
  general.appendChild(chatRow({ key: GENERAL, label: 'General', icon: '💬', subtitle: 'Everyone' }));

  // My groups, in creation order
  const groupList = document.getElementById('groupList');
  groupList.innerHTML = '';
  groups.forEach(g => {
    groupList.appendChild(chatRow({
      key: GROUP_PREFIX + g.id,
      label: g.name,
      icon: '👥',
      iconColor: colorFor(g.name),
      subtitle: `${g.members.length} members`,
    }));
  });

  // Everyone else: online first, then alphabetical
  const others = users
    .filter(u => u.name !== username)
    .sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));

  const list = document.getElementById('userList');
  list.innerHTML = '';
  if (others.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Nobody else has joined yet';
    list.appendChild(li);
  }
  others.forEach(u => {
    list.appendChild(chatRow({
      key: u.name,
      label: u.name,
      icon: u.name.charAt(0).toUpperCase(),
      iconColor: colorFor(u.name),
      online: u.online,
      offline: !u.online,
      subtitle: u.online
        ? (u.devices > 1 ? `Online · ${u.devices} devices` : 'Online')
        : 'Offline · last seen ' + formatLastSeen(u.lastSeen),
    }));
  });

  // Header button badges: green = people online, red = unread messages elsewhere
  const onlineCount = others.filter(u => u.online).length;
  const onlineBadge = document.getElementById('onlineBadge');
  onlineBadge.textContent = onlineCount;
  onlineBadge.classList.toggle('hidden', onlineCount === 0);

  const totalUnread = [...unread.values()].reduce((a, b) => a + b, 0);
  const unreadBadge = document.getElementById('unreadBadge');
  unreadBadge.textContent = totalUnread;
  unreadBadge.classList.toggle('hidden', totalUnread === 0);
}

function formatLastSeen(ts) {
  if (!ts) return 'a while ago';
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? 'today at ' + time
    : d.toLocaleDateString() + ' ' + time;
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

  toggleDrawer(false);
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
  requestGroup(name, members);
});

// The server's answers (called from connection.js)
function onGroupCreated(group) {
  closeGroupDialog();
  if (!groups.some(g => g.id === group.id)) groups.push(group);   // the 'groups' event usually got here first
  openChat(GROUP_PREFIX + group.id);
}
function showGroupError(reason) {
  groupError.textContent = 'Could not create the group: ' + reason;
  groupCreateBtn.disabled = false;
}
