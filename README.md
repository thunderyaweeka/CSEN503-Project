# Yapp (CSEN503-Project)
Yapp is our real-time messaging app: a laptop runs the server, the team's phones are the clients (same Wi-Fi).

Design document (3 pages): [`docs/Yapp_Design_Report.pdf`](docs/Yapp_Design_Report.pdf), printed from [`docs/report.html`](docs/report.html) (edit the HTML, then print it to PDF; the command is at the top of the file)

## How to run

1. Install Node.js **22.13 or newer** (it has the built-in SQLite we use) from https://nodejs.org/en. With 22.5 to 22.12, start the server with `node --experimental-sqlite server.js` instead.
2. Clone this repository and open a terminal in the `src` folder:

    ```
    cd src
    node -v          # prints the Node version
    npm install      # installs the one library we use (ws)
    node server.js   # prints "Server running on port 3000"
    ```

    Run it from the terminal, not with the IDE's debugger.
3. Find the laptop's IPv4 address (`ipconfig` on Windows, `ip a` on Linux, System Settings on macOS), e.g. `192.168.1.20`. On every phone connected to the **same Wi-Fi / hotspot**, open `http://192.168.1.20:3000`. Allow Node through the laptop's firewall if asked.
4. The first time, tap **Register** and pick a username + password; afterwards just log in (any device, same account, same history).
5. Live server metrics: `http://192.168.1.20:3000/stats` (also linked in the chat's side panel).
6. Optional, from `src`: `node test/smoke.js` runs 75 end-to-end checks (~10 s); `node test/receipts.js` runs 32 checks of the ticks, typing, replies and reactions; `node test/perf.js` runs the performance test (WebSocket vs HTTP + SSE, group vs General; ~30 s).

The database is created on the first start as `src/data/chat.db` (ignored by git). To start completely fresh, stop the server and delete the `src/data` folder.

## Project structure

```
docs/                     the design document (PDF) and its source (report.html)
src/
  server.js               entry point: starts HTTP + WebSocket on port 3000 and routes requests
  package.json            dependencies (ws) and npm scripts
  server/                 everything that runs on the laptop
    config.js             every tunable number: port, heartbeat, size limits, login lock-out, metrics
    protocols/            the two application-layer protocols
      protocol.js         shared protocol core: join, chat, delivery, presence, groups
      ws.js               Protocol 1: JSON over WebSocket (+ server heartbeat)
      sse.js              Protocol 2: HTTP POST /send + Server-Sent Events GET /events
    accounts/             additional feature 1 (registration)
      auth.js             registration, login, tokens: POST /register, /login, /logout, GET /me
      users.js            accounts + who is online and on how many devices
    chat/
      messages.js         message log, duplicate detection, privacy rule (canSee)
      groups.js           additional feature 2: named groups and their members
    storage/
      db.js               SQLite: schema + every SQL statement (accounts, sessions, messages, groups)
    metrics/
      stats.js            live metrics counters, rates, latency; served as GET /stats.json
    http/
      static.js           serves only the files in client/
      httpjson.js         two helpers for JSON-over-HTTP endpoints (reply, readJson)
  client/                 everything the browser (phone) downloads
    index.html            the chat page
    stats.html            the metrics page (/stats), with js/stats.js and css/stats.css
    img/                  the Yapp logo (yapp-logo.svg) and the phone home-screen icon (PNG)
    css/style.css         themes and layout (light, dark, Minecraft)
    js/state.js           shared client state
    js/connection.js      both protocols on the client, reconnect, heartbeat, outbox + ACK
    js/chat.js            conversations, message rendering, ticks, unread bar, day separators
    js/extras.js          typing indicator, reactions, replies, message menu, new-message alerts
    js/panel.js           side drawer, people list
    js/main.js            theme, login, sending, startup (must load last)
  test/
    smoke.js              end-to-end self-test (accounts, both protocols, groups, metrics, restart)
    receipts.js           self-test for delivered/seen ticks, typing, replies and reactions
    perf.js               performance test: latency, bytes per message, throughput, group vs General
  data/                   created at runtime: chat.db (not in git)
```

## Protocol 1: custom JSON over WebSocket (`server/protocols/ws.js`)

Every frame is one JSON text object with a `type` field. The server dispatches on `type`;
malformed JSON, non-object JSON and unknown types are ignored, and frames over 16 KB are rejected.
Messages are stored with a global sequence number `seq`, which is what makes reconnect-sync possible.

### Client -> server

| type   | fields                            | meaning |
|--------|-----------------------------------|---------|
| `join` | `token`, `lastSeq`                | First frame on every connection. The login `token` (from `/login`) says who we are, the last `seq` we have says what we missed. The server answers with the messages we missed, or with `auth_error` and closes the socket if the token is not valid. |
| `chat` | `id`, `text`, `to` / `group`, `replyTo`? | Send a message. `id` is unique per sender (used for ACK and duplicate detection). General: `to` and `group` empty. Private chat: `to` = username. Group chat: `group` = group id. `replyTo` = `seq` of the message being answered (must be in the same chat). Text is kept exactly as typed (spaces, tabs and blank lines included; an all-blank message is refused) and cut at 2000 characters. |
| `group_create` | `name`, `members[]`       | Create a group. The creator is added automatically; every member must be a known user. |
| `group_add` | `group`, `members[]`         | Creator only: add people to a group. They see its messages from that moment on, not the older ones. |
| `group_remove` | `group`, `member`         | Creator only: remove someone (not the creator). They lose the group and its messages. |
| `delivered` | `upTo`                       | "My app holds every message up to this `seq`" (the senders get the 2nd tick). |
| `read` | `chat`, `upTo`                    | "I have looked at this chat up to this `seq`" (the senders' ticks turn blue). `chat` = `general`, a username or `group:<id>`. |
| `typing` | `chat`, `on`                    | I started / stopped typing in this chat. Relayed to the people in that chat, never stored; at most about one per second per user. |
| `react` | `seq`, `emoji`                   | React to a message I can see. One of 👍 ❤️ 😂 😮 😢 🙏; the same emoji again removes it, another replaces it. |
| `ping` | -                                 | Application-level heartbeat (every 4 s). |

### Server -> client

| type      | fields                                      | meaning |
|-----------|---------------------------------------------|---------|
| `history` | `messages[]`                                | Messages with `seq > lastSeq` that this user may see. Sent once, right after `join`. |
| `chat`    | `seq`, `id`, `from`, `to`, `group`, `text`, `ts`, `reply`? | A chat message. `from` is set by the server from the connection, never by the client. Group messages carry `group` and have `to: null`. A reply carries `reply: {seq, from, text}` (the quoted text cut at 140 characters). |
| `receipts` | `delivered{}`, `read[]`, `mine{}`          | Snapshot sent on join, before `history`: how far each person's app has received, how far the others have read my chats, and how far I have read each chat. |
| `receipt` | `user`, `delivered` or `chat` + `read`      | One person's app received messages / read a chat (updates my ticks). |
| `read_cursor` | `chat`, `upTo`                          | I read this chat on another device: clear its unread badge here too. |
| `reactions` | `list[]` (`seq`, `user`, `emoji`)        | Snapshot sent on join, before `history`: the reactions on messages I can see. |
| `reaction` | `seq`, `user`, `emoji` (or `null`)        | Someone added, changed or removed a reaction. |
| `typing`  | `user`, `chat`, `on`                        | Someone is (not) typing in a chat I am in. |
| `system`  | `seq`, `group`?, `text`, `ts`               | "X joined" / "X left" notices (General), or "X created the group" / "X added Y" / "X removed Y" (inside that group's log, with `group`). |
| `users`   | `users[]` (`name`, `online`, `devices`, `lastSeen`) | Presence list, sent whenever someone connects or disconnects. |
| `groups`  | `groups[]` (`id`, `name`, `createdBy`, `members[]`, `joined`) | The groups **this user** belongs to (never anyone else's). Sent on join, before `history`, and whenever a group they are or were in is created or changed. `joined` = the `seq` from which a later-added member sees the group (so they do not hold back the ticks of older messages). |
| `group_created` | `group`                               | Reply to the creator of a group. |
| `group_updated` | `group`                               | Reply to the creator after `group_add` / `group_remove`. |
| `group_error`   | `reason`                              | A group could not be created or changed (no name, unknown member, not the creator, ...). |
| `auth_error` | `reason`                                 | The `join` token was not valid. The client forgets its saved login and shows the login screen. |
| `ack`     | `id`, `seq`                                 | The message with this `id` is stored; the client removes it from its outbox. Re-sent if the same `id` arrives again. |
| `nack`    | `id`, `reason`                              | The message was refused for good (empty, unknown recipient, not joined); the client must not retry it. |
| `pong`    | -                                           | Reply to `ping`. |

### Reliability rules
1. **No loss:** the client keeps every sent message in an outbox until it receives its `ack` (or its own message echoed back). After a reconnect it sends `join`, then resends the outbox.
2. **No duplicates:** the database has a unique index on (sender, `id`), so each message is stored once and repeats are only re-acked; the client ignores any `seq` it already has.
3. **Sync after offline:** `join.lastSeq` lets the server send exactly the missed messages (only those the user may see) before any live message (`synced` flag).
4. **Dead links:** the server pings every 5 s and closes clients that did not answer the previous ping (so a phone that vanished, e.g. airplane mode, is dropped within 5-10 s); the client pings every 4 s and closes the connection if the server is silent for 12 s. Both sides then reconnect/clean up. When the phone's network comes back (the browser's `online` event), the client reconnects at once instead of waiting for the timeout.

### Privacy
`canSee(msg, name)` on the server (and the same rule written as SQL in `db.missedFor` for the history): General messages go to everyone; private messages only to the sender and the recipient (all their devices); group messages only to the group's members (`groups.isMember`), and to someone added later only from the moment they were added. It is applied to live delivery and to the history sent on reconnect, so people only ever see groups they belong to. A client cannot post into a group it is not in: the server answers `nack: not a member of that group`.

### Group chat
- A group has an id (`g1`, `g2`, ...), a name (max 30 characters), a creator and a member list (max 30).
- Only the creator can add or remove members (the group header's members button; the server checks the creator rule itself). Someone added sees the group's messages from that moment on, not the older ones (each member row stores a `joined_seq`); someone removed loses the group and its whole log at once, on every device. The creator cannot be removed.
- Group messages use a separate `group` field instead of reusing `to`, so a group id can never be confused with a username.
- Each group has its own chat log: the client files messages under the key `group:<id>`, with its own unread counter, header and "New group" dialog.
- Offline members receive the group's messages through the normal `lastSeq` history when they reconnect.
- Both protocols can create and change groups and send group messages (see Protocol 2: `POST /send` carries `group_create`, `group_add`, `group_remove`).

### Where it sits in the stack
Application: our JSON messages -> WebSocket frames (after an HTTP `Upgrade` handshake on port 3000) -> TCP -> IP -> Wi-Fi.

## Protocol 2: HTTP POST + Server-Sent Events (`server/protocols/sse.js`)

Plain HTTP on the same port 3000. The JSON message bodies are exactly the same as in Protocol 1,
so the shared core (`server/protocols/protocol.js`) handles privacy, sequence numbers, duplicates and presence for both.
The user switches protocol with the dropdown in the header (WebSocket / HTTP + SSE); the choice is remembered.

| Direction | Request | What it does |
|-----------|---------|--------------|
| server -> client | `GET /events?token=<login token>&lastSeq=12` | Long-lived response, `Content-Type: text/event-stream`. Opening it is the **join** (an invalid token gets a plain `401` and no stream; `EventSource` cannot set headers, so the token travels in the URL). The first event is `history` (messages after `lastSeq`), then live `chat`, `system`, `users`, `receipt`, `typing`, `reaction` ... events (the same server -> client types as Protocol 1). Each chat event is `id: <seq>` + `data: <json>`. A `ping` event every 5 s keeps the link alive. The URL also carries `sid`, a random id for this stream. |
| client -> server | `POST /send` header `Authorization: Bearer <token>`, header `X-Stream-Id: <sid>`, body `{type, id, text, to, group, replyTo}` | One HTTP request per message (`type` is `chat`, the default, or `group_create` / `group_add` / `group_remove`; also `ping`, `delivered`, `read`, `typing`, `react` with the same fields as in Protocol 1, answered `200 {type:'ok'}` or `pong`). The sender is the owner of the token; a `user` field in the body is ignored, so nobody can post as someone else. `401` = not logged in. The **response is the ACK**: `200 {type:'ack', id, seq}`, or `422 {type:'nack', id, reason}` for a message that is refused for good, or `503` when the sender has no open stream (the client keeps the message in its outbox and retries). |

Reconnect, outbox, duplicate detection (`sender` + `id`) and the 2 s retry work exactly as in Protocol 1.
Switching protocols keeps the old connection open until the new one has received its history, so
no "left/joined" notice appears and no message is missed (`lastSeq` carries over).

### WebSocket vs HTTP + SSE

| | WebSocket | HTTP + SSE |
|---|---|---|
| Channels | one two-way connection | two: a stream down, a separate HTTP request per message up |
| Upstream cost | one small frame | a full HTTP request + response (headers) per message |
| ACK | separate `ack` frame on the same connection | the HTTP response |
| Dead-link detection | server ping/pong + client ping | server keep-alive events down; the client POSTs `{type:'ping'}` every 4 s and the server closes a stream silent for 9 s; client treats 12 s of silence as dead |
| Reconnect | our code (2 s) | our code (2 s); EventSource could also resume with `Last-Event-ID`, which the server honours |
| Data | text or binary | text only (downstream) |
| Works through | needs the `Upgrade` handshake | ordinary HTTP, friendlier to proxies |

These differences are the basis for the performance comparison (latency per message, bytes per message).


## Additional feature 1: registration + persistent database (`server/storage/db.js`, `server/accounts/auth.js`)

**What it does:** every person has an account (username + password). Their identity is the account, not a name typed into a box, and all messages, groups and logins are stored in a SQLite file, so history survives a server restart and a new phone logging in sees the full history ("retrieval of full message history across devices").

### Design
- **Storage:** SQLite through Node's built-in `node:sqlite` (no extra install). One file, `src/data/chat.db`, WAL mode. `db.js` is the only file that contains SQL; everything else calls its functions.
- **Tables:** `users` (name, salt, hash, last_seen), `sessions` (token hash, user), `messages` (`seq` AUTOINCREMENT, type, from, to, group, text, ts, client id), `groups` (with `created_by`), `group_members` (with `joined_seq`).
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

**What it does:** any user can create a named group and pick its members, and the creator can add or remove members later; the group has its own chat log, unread counter and header. Details are in the "Group chat" section above (separate `group` field, membership checked by the server in `canSee` and in the history query, offline members get group messages through `lastSeq`). Groups and members are stored in the database and survive restarts.

## Server real-time metrics (`server/metrics/stats.js`, page `/stats`)

**What it does:** a live page (`http://<laptop>:3000/stats`, refreshes every second) that shows what the server is doing, for monitoring and debugging. The browser polls `GET /stats.json`; there are no extra libraries.

| Metric | How it is measured |
|---|---|
| Active connections (total, per protocol, list of who is connected) | `addClient` / `removeClient` in `protocol.js` call `stats.connectionOpened/Closed` |
| Messages per second, peak, total accepted / refused / delivered | counters; once a second `stats.js` stores how much was added in that second and averages the last 5 seconds |
| Bytes in / out per second and total, per protocol | every outgoing frame passes through one function (`deliver` in `protocol.js`); incoming bytes are counted in `ws.js` (frame size) and `sse.js` (POST body size) |
| Average bytes per message sent (WebSocket vs SSE) | bytes in / messages in, per protocol: the basis for the protocol comparison |
| Server processing time (avg, p95, max) | `process.hrtime` around "validate, store in the database, deliver" for each message; last 500 messages |
| WebSocket round-trip time | the heartbeat ping every 5 s is timestamped; the client's pong gives the real network RTT of that phone |
| Graphs | the last 60 seconds of messages/s and bytes/s as inline SVG |

**Honest limits:** bytes are application payload (JSON, or SSE `data:` frames), not TCP/IP/HTTP headers. "Processing time" is measured on the server only; end-to-end latency between two phones still needs the test script (client timestamps). `/stats` is open to anyone on the network (fine for a demo).

## Additional features: summary for the report

| # | Feature | Where | Why it matters (networking / design point) |
|---|---|---|---|
| 1 | Registration + persistent SQLite database | `server/storage/db.js`, `server/accounts/auth.js` | identity decoupled from connections, a restart no longer loses data, token-based authentication over both protocols |
| 2 | Group chat | `server/chat/groups.js`, `server/protocols/protocol.js`, `server/storage/db.js` | server-side access control (`canSee`), own log per group, history filtered by membership |
| - | Server metrics page (core requirement) | `server/metrics/stats.js`, `client/stats.html` | observe connections, throughput and latency live |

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
