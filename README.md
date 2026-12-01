# CSEN503-Project
Messaging App Project, using Laptop as Server and Phones as Clients

Steps to use current prototype so far:
1. install node js (version 22.5 or newer, needed for the built-in SQLite) from https://nodejs.org/en
2. clone the src folder on your device
3. open the folder in VS (or your preferred IDE)
4. run the following in the terminal to make sure node js is properly installed:

    node -v	///returns node version, otherwise would say not found
    
    npm -v  ///returns npm version, otherwise would say not found
    
    npm install	///installs libraries from package
    
5. run the server.js file, make sure you run it without debugging (you can run "node server.js" on terminal), should say server is running on port 3000
6. using your laptop's ipv4 address (suppose XXX.XXX.X) use a browser on the same device or any other device connected SAME WIFI NETWORK and type the following in the browser:
    http://XXX.XXX.X:3000
7. the first time, tap **Register** and pick a username + password; afterwards just log in (any device, same account, same history)
8. live server metrics: `http://XXX.XXX.X:3000/stats` (also linked inside the chat's side panel)
9. optional self-test of the whole system (starts its own server and database, ~10 s): `node test/smoke.js`
10. optional performance test (WebSocket vs HTTP + SSE, group vs General; ~30 s): `node test/perf.js`

The database is created on the first start as `src/data/chat.db` (ignored by git). To start completely fresh, stop the server and delete the `src/data` folder.

## Project structure

```
src/
  server.js        entry point: HTTP + WebSocket on port 3000
  config.js        port, heartbeat interval, size limits, login/lock-out numbers, metrics sizes
  static.js        HTTP side: serves only the files in public/
  httpjson.js      two helpers for JSON-over-HTTP endpoints (reply, readJson)
  db.js            SQLite database: schema + every SQL statement (accounts, sessions, messages, groups)
  auth.js          registration, login, tokens: POST /register, /login, /logout, GET /me
  protocol.js      protocol core shared by both protocols: join, chat, delivery, presence
  ws.js            Protocol 1: JSON over WebSocket (+ server heartbeat)
  sse.js           Protocol 2: HTTP POST /send + Server-Sent Events GET /events
  messages.js      message log (in the database), duplicate detection, privacy rule (canSee)
  groups.js        named groups and their members (in the database)
  users.js         accounts + who is online and on how many devices
  stats.js         live metrics counters, rates, latency; served as GET /stats.json
  test/smoke.js    end-to-end self-test (accounts, both protocols, groups, metrics, restart)
  test/perf.js     performance test: latency, bytes per message, throughput, group vs General
  public/          everything the browser downloads
    index.html     page markup
    stats.html     the metrics page (/stats), with js/stats.js and css/stats.css
    css/style.css  themes and layout (light, dark, Minecraft)
    js/state.js        shared client state
    js/connection.js   both protocols on the client, reconnect, heartbeat, outbox + ACK
    js/chat.js         conversations and message rendering
    js/panel.js        side drawer, people list
    js/main.js         theme, username, sending, startup (must load last)
```

## Protocol 1: custom JSON over WebSocket (`ws.js`)

Every frame is one JSON text object with a `type` field. The server dispatches on `type`;
malformed JSON, non-object JSON and unknown types are ignored, and frames over 16 KB are rejected.
Messages are stored with a global sequence number `seq`, which is what makes reconnect-sync possible.

### Client -> server

| type   | fields                            | meaning |
|--------|-----------------------------------|---------|
| `join` | `token`, `lastSeq`                | First frame on every connection. The login `token` (from `/login`) says who we are, the last `seq` we have says what we missed. The server answers with the messages we missed, or with `auth_error` and closes the socket if the token is not valid. |
| `chat` | `id`, `text`, `to` / `group`      | Send a message. `id` is unique per sender (used for ACK and duplicate detection). General: `to` and `group` empty. Private chat: `to` = username. Group chat: `group` = group id. Text is trimmed and cut at 2000 characters. |
| `group_create` | `name`, `members[]`       | Create a group. The creator is added automatically; every member must be a known user. |
| `ping` | -                                 | Application-level heartbeat (every 10 s). |

### Server -> client

| type      | fields                                      | meaning |
|-----------|---------------------------------------------|---------|
| `history` | `messages[]`                                | Messages with `seq > lastSeq` that this user may see. Sent once, right after `join`. |
| `chat`    | `seq`, `id`, `from`, `to`, `group`, `text`, `ts` | A chat message. `from` is set by the server from the connection, never by the client. Group messages carry `group` and have `to: null`. |
| `system`  | `seq`, `group`?, `text`, `ts`               | "X joined" / "X left" notices (General), or "X created the group" (inside that group's log, with `group`). |
| `users`   | `users[]` (`name`, `online`, `devices`, `lastSeen`) | Presence list, sent whenever someone connects or disconnects. |
| `groups`  | `groups[]` (`id`, `name`, `members[]`)      | The groups **this user** belongs to (never anyone else's). Sent on join, before `history`, and whenever a group is created. |
| `group_created` | `group`                               | Reply to the creator of a group. |
| `group_error`   | `reason`                              | A group could not be created (no name, unknown member, ...). |
| `auth_error` | `reason`                                 | The `join` token was not valid. The client forgets its saved login and shows the login screen. |
| `ack`     | `id`, `seq`                                 | The message with this `id` is stored; the client removes it from its outbox. Re-sent if the same `id` arrives again. |
| `nack`    | `id`, `reason`                              | The message was refused for good (empty, unknown recipient, not joined); the client must not retry it. |
| `pong`    | -                                           | Reply to `ping`. |

### Reliability rules
1. **No loss:** the client keeps every sent message in an outbox until it receives its `ack` (or its own message echoed back). After a reconnect it sends `join`, then resends the outbox.
2. **No duplicates:** the database has a unique index on (sender, `id`), so each message is stored once and repeats are only re-acked; the client ignores any `seq` it already has.
3. **Sync after offline:** `join.lastSeq` lets the server send exactly the missed messages (only those the user may see) before any live message (`synced` flag).
4. **Dead links:** the server pings every 10 s and closes clients that did not answer; the client closes the connection if the server is silent for 25 s. Both sides then reconnect/clean up.

### Privacy
`canSee(msg, name)` on the server (and the same rule written as SQL in `db.missedFor` for the history): General messages go to everyone; private messages only to the sender and the recipient (all their devices); group messages only to the group's members (`groups.isMember`). It is applied to live delivery and to the history sent on reconnect, so people only ever see groups they belong to. A client cannot post into a group it is not in: the server answers `nack: not a member of that group`.

### Group chat
- A group has an id (`g1`, `g2`, ...), a name (max 30 characters) and a member list (max 30). Members are fixed at creation.
- Group messages use a separate `group` field instead of reusing `to`, so a group id can never be confused with a username.
- Each group has its own chat log: the client files messages under the key `group:<id>`, with its own unread counter, header and "New group" dialog.
- Offline members receive the group's messages through the normal `lastSeq` history when they reconnect.
- Both protocols can create groups and send group messages (see Protocol 2: `POST /send` carries `group_create`).

### Where it sits in the stack
Application: our JSON messages -> WebSocket frames (after an HTTP `Upgrade` handshake on port 3000) -> TCP -> IP -> Wi-Fi.

## Protocol 2: HTTP POST + Server-Sent Events (`sse.js`)

Plain HTTP on the same port 3000. The JSON message bodies are exactly the same as in Protocol 1,
so the shared core (`protocol.js`) handles privacy, sequence numbers, duplicates and presence for both.
The user switches protocol with the dropdown in the header (WebSocket / HTTP + SSE); the choice is remembered.

| Direction | Request | What it does |
|-----------|---------|--------------|
| server -> client | `GET /events?token=<login token>&lastSeq=12` | Long-lived response, `Content-Type: text/event-stream`. Opening it is the **join** (an invalid token gets a plain `401` and no stream; `EventSource` cannot set headers, so the token travels in the URL). The first event is `history` (messages after `lastSeq`), then live `chat`, `system`, `users` events. Each event is `id: <seq>` + `data: <json>`. A `ping` event every 10 s keeps the link alive. |
| client -> server | `POST /send` header `Authorization: Bearer <token>`, body `{type, id, text, to, group}` | One HTTP request per message (`type` is `chat`, the default, or `group_create` with `name` + `members`). The sender is the owner of the token; a `user` field in the body is ignored, so nobody can post as someone else. `401` = not logged in. The **response is the ACK**: `200 {type:'ack', id, seq}`, or `422 {type:'nack', id, reason}` for a message that is refused for good, or `503` when the sender has no open stream (the client keeps the message in its outbox and retries). |

Reconnect, outbox, duplicate detection (`sender` + `id`) and the 2 s retry work exactly as in Protocol 1.
Switching protocols keeps the old connection open until the new one has received its history, so
no "left/joined" notice appears and no message is missed (`lastSeq` carries over).

### WebSocket vs HTTP + SSE

| | WebSocket | HTTP + SSE |
|---|---|---|
| Channels | one two-way connection | two: a stream down, a separate HTTP request per message up |
| Upstream cost | one small frame | a full HTTP request + response (headers) per message |
| ACK | separate `ack` frame on the same connection | the HTTP response |
| Dead-link detection | server ping/pong + client ping | server keep-alive events; client treats 25 s of silence as dead |
| Reconnect | our code (2 s) | our code (2 s); EventSource could also resume with `Last-Event-ID`, which the server honours |
| Data | text or binary | text only (downstream) |
| Works through | needs the `Upgrade` handshake | ordinary HTTP, friendlier to proxies |

These differences are the basis for the performance comparison (latency per message, bytes per message).


## Additional feature 1: registration + persistent database (`db.js`, `auth.js`)

**What it does:** every person has an account (username + password). Their identity is the account, not a name typed into a box, and all messages, groups and logins are stored in a SQLite file, so history survives a server restart and a new phone logging in sees the full history ("retrieval of full message history across devices").

### Design
- **Storage:** SQLite through Node's built-in `node:sqlite` (no extra install). One file, `src/data/chat.db`, WAL mode. `db.js` is the only file that contains SQL; everything else calls its functions.
- **Tables:** `users` (name, salt, hash, last_seen), `sessions` (token hash, user), `messages` (`seq` AUTOINCREMENT, type, from, to, group, text, ts, client id), `groups`, `group_members`.
- **Passwords:** never stored. We keep `scrypt(password, random 16-byte salt)`; login recomputes it and compares in constant time (`timingSafeEqual`). Same error text for "unknown name" and "wrong password".
- **Login flow:** `POST /register` or `POST /login` -> the server returns a random 256-bit **token** -> the browser keeps it in `localStorage`. Only `sha256(token)` is stored on the server, so a leaked database file contains no usable tokens. Tokens expire after 30 days; `POST /logout` deletes one.
- **Every connection proves who it is with the token:** WebSocket `join` frame, `GET /events?token=`, `POST /send` header. The server takes `from` from the token and ignores any name sent by the client.
- **Sequence numbers:** `messages.seq` is the global counter the reconnect-sync uses; it keeps counting after a restart. A browser that reloads or a new device starts with `lastSeq = 0` and receives its whole history in one `history` frame.
- **No duplicates in the database:** a unique index on (sender, client `id`) means a message resent after a reconnect cannot be stored twice, even after a restart.
- **Usernames:** 2-20 letters, digits, `_ . -`; unique ignoring case ("Sara" = "sara"); the server always uses the registered spelling.
- **Abuse limits:** 5 wrong passwords for the same address + name lock that pair out for a minute (`429`); password length 6-100; request bodies capped at 16 KB; all SQL uses prepared statements, so message text can never change a query.

### Limitations (say these before the TA does)
- Plain HTTP on a local network: passwords and tokens are not encrypted in transit. Real deployments need HTTPS/TLS.
- The token is in the `GET /events` URL for protocol 2 (EventSource cannot send headers).
- No "forgot password" and no username change.

## Additional feature 2: group chat

**What it does:** any user can create a named group and pick its members; the group has its own chat log, unread counter and header. Details are in the "Group chat" section above (separate `group` field, membership checked by the server in `canSee` and in the history query, offline members get group messages through `lastSeq`). Groups and members are stored in the database and survive restarts.

## Server real-time metrics (`stats.js`, page `/stats`)

**What it does:** a live page (`http://<laptop>:3000/stats`, refreshes every second) that shows what the server is doing, for monitoring and debugging. The browser polls `GET /stats.json`; there are no extra libraries.

| Metric | How it is measured |
|---|---|
| Active connections (total, per protocol, list of who is connected) | `addClient` / `removeClient` in `protocol.js` call `stats.connectionOpened/Closed` |
| Messages per second, peak, total accepted / refused / delivered | counters; once a second `stats.js` stores how much was added in that second and averages the last 5 seconds |
| Bytes in / out per second and total, per protocol | every outgoing frame passes through one function (`deliver` in `protocol.js`); incoming bytes are counted in `ws.js` (frame size) and `sse.js` (POST body size) |
| Average bytes per message sent (WebSocket vs SSE) | bytes in / messages in, per protocol: the basis for the protocol comparison |
| Server processing time (avg, p95, max) | `process.hrtime` around "validate, store in the database, deliver" for each message; last 500 messages |
| WebSocket round-trip time | the heartbeat ping every 10 s is timestamped; the client's pong gives the real network RTT of that phone |
| Graphs | the last 60 seconds of messages/s and bytes/s as inline SVG |

**Honest limits:** bytes are application payload (JSON, or SSE `data:` frames), not TCP/IP/HTTP headers. "Processing time" is measured on the server only; end-to-end latency between two phones still needs the test script (client timestamps). `/stats` is open to anyone on the network (fine for a demo).

## Additional features: summary for the report

| # | Feature | Where | Why it matters (networking / design point) |
|---|---|---|---|
| 1 | Registration + persistent SQLite database | `db.js`, `auth.js` | identity decoupled from connections, a restart no longer loses data, token-based authentication over both protocols |
| 2 | Group chat | `groups.js`, `protocol.js`, `db.js` | server-side access control (`canSee`), own log per group, history filtered by membership |
| - | Server metrics page (core requirement) | `stats.js`, `public/stats.html` | observe connections, throughput and latency live |

## Performance evaluation (`test/perf.js`)

`node test/perf.js` starts its own server and a throw-away database, opens 10 test clients and prints JSON.
Server and clients run on one laptop, so network delay is about 0: the numbers show protocol and server cost.
`CLIENTS=20 MSGS=400 node test/perf.js` changes the load.

| Metric | WebSocket | HTTP + SSE | Reading |
|---|---|---|---|
| 1. End-to-end latency, sender -> receiver (avg / p95 / max, 200 msgs) | 1.27 / 2.47 / 5.31 ms | 2.97 / 6.53 / 24.75 ms | SSE about 2.3x slower: an extra HTTP request, then the ACK response |
| 2a. Payload bytes per message received by the server (`/stats`) | 57.9 B | 58.9 B | same JSON; the counter excludes headers |
| 2b. Bytes on the wire, one message up + ACK down (measured request with browser-like headers) | about 67 B up + 40 B down (frame headers estimated) | 517 B request + 227 B response = 744 B | SSE about 7x more per message: HTTP headers repeat every time |
| 3. Throughput: 1000 messages from 10 clients, each delivered to all 10 | 1.07 s = about 935 msg/s | 3.04 s = about 329 msg/s | WebSocket about 2.8x higher; 100% delivered in both |

**Extra-feature comparison (group chat vs General, 10 receivers, WebSocket):** average delivery latency General 2.27 ms (p95 3.94) vs group 2.43 ms (p95 4.12). The membership check adds about 0.16 ms, so access control is almost free. Server processing per message: avg 2.29 ms, p95 4.72 ms.

Numbers will vary a little on every run and machine. On real phones, Wi-Fi delay adds a few ms to every figure; the ratios stay similar.
