// main.js - theme picker, username, sending, startup (loaded LAST)
// (classic script: shares globals with the other files in client/js; load order is set in index.html)

// ---------- Full-screen sizing ----------
// The page is exactly as tall as the VISIBLE area: on a phone that shrinks when the keyboard opens,
// so the message box stays above the keyboard instead of hiding behind it (needed on iPhones).
if (window.visualViewport) {
  const fit = () => document.documentElement.style.setProperty('--app-h', window.visualViewport.height + 'px');
  window.visualViewport.addEventListener('resize', fit);
  window.visualViewport.addEventListener('scroll', fit);
  fit();
}

// ---------- Theme picker ----------
const themeSelect = document.getElementById('themeSelect');
themeSelect.value = document.documentElement.dataset.theme;
themeSelect.addEventListener('change', () => {
  document.documentElement.dataset.theme = themeSelect.value;
  try { localStorage.setItem('theme', themeSelect.value); } catch {}
});

// ---------- Protocol picker: WebSocket <-> HTTP + SSE ----------
const transportSelect = document.getElementById('transportSelect');
transportSelect.value = transport;
transportSelect.addEventListener('change', () => {
  transport = transportSelect.value;
  try { localStorage.setItem('transport', transport); } catch {}
  if (username) switchTransport();   // before login there is no connection yet
});

// ---------- Login / register: the account is the identity; the token is remembered in this browser ----------
try { username = localStorage.getItem('username'); token = localStorage.getItem('token'); } catch {}

const authForm = document.getElementById('authForm');
const authName = document.getElementById('authName');
const authPass = document.getElementById('authPass');
const authError = document.getElementById('authError');
const authSubmit = document.getElementById('authSubmit');
let authMode = 'login';   // 'login' or 'register' (also the name of the server endpoint)

function setAuthMode(mode) {
  authMode = mode;
  const login = mode === 'login';
  document.getElementById('authTitle').textContent = login ? 'Welcome 👋' : 'Create an account';
  document.getElementById('authHint').textContent = login
    ? 'Log in to see your messages on any device.'
    : 'Pick a username (2-20 letters, digits, _ . -) and a password (6+ characters).';
  authSubmit.textContent = login ? 'Log in' : 'Register';
  document.getElementById('authToggle').textContent = login ? 'No account yet? Register' : 'Already registered? Log in';
  authPass.autocomplete = login ? 'current-password' : 'new-password';
  authError.textContent = '';
}
document.getElementById('authToggle').addEventListener('click', () => setAuthMode(authMode === 'login' ? 'register' : 'login'));

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  authError.textContent = '';
  authSubmit.disabled = true;
  try {
    const res = await fetch('/' + authMode, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: authName.value.trim(), password: authPass.value }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { authError.textContent = body.error || 'Something went wrong'; return; }
    try { localStorage.setItem('username', body.name); localStorage.setItem('token', body.token); } catch {}
    token = body.token;
    start(body.name);
  } catch {
    authError.textContent = 'Could not reach the server';
  } finally {
    authSubmit.disabled = false;
  }
});

function start(name) {
  username = name;
  document.getElementById('me').textContent = name;
  document.getElementById('authOverlay').classList.add('hidden');
  authPass.value = '';
  openChat(GENERAL, { stay: true });   // on a phone the chat list is the first screen, like any messaging app
  renderUsers();
  connect();
}

function logout() {
  fetch('/logout', { method: 'POST', headers: authHeaders() }).catch(() => {}).finally(() => {
    try { localStorage.removeItem('token'); localStorage.removeItem('username'); } catch {}
    location.reload();
  });
}

// ---------- Sending ----------
document.getElementById('composer').addEventListener('submit', (e) => {
  e.preventDefault();   // stop the form from reloading the page
  const input = document.getElementById('text');
  const text = input.value.trim();
  if (!text) return;
  // Queue it first (so it survives a dropped connection), then try to send it now.
  // to = the other person's name (private chat) or group = the group id; both null for General
  const item = { id: newId(), text, ...targetFor(activeChat), ts: Date.now() };
  outbox.push(item);
  appendPending(item);
  transmit(item);
  input.value = '';
  fitComposer();
  input.focus();
});

// The message box grows with its text (up to about 6 lines, then it scrolls)
const composerInput = document.getElementById('text');
function fitComposer() {
  composerInput.style.height = 'auto';
  composerInput.style.height = composerInput.scrollHeight + 'px';
}
composerInput.addEventListener('input', fitComposer);

// Enter: on a computer Enter sends and Shift+Enter starts a new line;
// on a phone (touch screen) Enter starts a new line and the send button sends.
composerInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !touchScreen && !e.isComposing) {
    e.preventDefault();
    document.getElementById('composer').requestSubmit();
  }
});

// ---------- Startup: runs last, after every const above (menu, jump button etc.) exists ----------
if (username && token) {
  start(username);
} else {
  // e.g. "Your login expired" after forceLogout() reloaded the page
  try { authError.textContent = sessionStorage.getItem('authNote') || ''; sessionStorage.removeItem('authNote'); } catch {}
  authName.focus();
}
