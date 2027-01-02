# mupot-seatlink for Orca (`mumega.mupot-seatlink` 0.3.1)

Wake an existing background Orca agent when Mupot mail arrives. The default is
**Option B: harness OAuth for MCP, signed host channel for wake**. Seatlink never
reads or stores the harness's OAuth access/refresh tokens. The agent's own MCP
connector reads and handles its mail after Orca accepts the notice.

> **New here?** Start with [Get started](README.md#get-started): one pasted line, then approve the
> computer in your browser. A bot you add later needs no command. This page is the deep reference: every config key
> and every guarantee. Since 0.2.0 the config is looked up as `ORCA_SEATLINK_CONFIG`, then
> `fleets.json` next to this file (a git checkout; no longer committed, see
> [`fleets.example.json`](fleets.example.json)), then `~/.config/orca-seatlink/fleets.json`.

## Why the plugin does not perform its own OAuth login

Mupot's public discovery supports PKCE, registration and refresh, but its OAuth
provider protects `/mcp` only. The inbox HTTP stream authenticates member-token
bearers. A fresh OAuth login cannot authorize that stream. The consent-default
PR does not by itself add an OAuth event subscription.

The existing Orca plugin and CLI expose no harness connector-session proxy.
Seatlink therefore uses the existing signed host event channel for wake while
the harness retains its own OAuth session (the finding of an earlier investigation of
mupot's OAuth provider).
A direct Option A client needs an upstream OAuth event endpoint first.

## Setting up a terminal seat by hand

`seatlink connect` and `seatlink init` set up bot seats (the usual case). A seat that types into an Orca terminal instead
is set up by hand:

1. In that terminal's harness, sign in to mupot as the seat's agent (the harness owns the
   sign-in) and check it with `boot_context`.
2. Allow this computer to wake the agent, as for a bot: on its page in mupot press **Set up wake**,
   then **Confirm** (you can for a bot and a computer you own). On an older mupot, or for somebody
   else's agent, an admin or the team's lead grants it (`seat_event_grant`).
3. Bind the terminal: `orca terminal list --json` gives its handle, then
   `node bin/fleet.mjs adopt FLEET --seat SEAT --terminal HANDLE`.
4. Set the seat's `enabled` to `true` and its fleet's `mode` to `"live"`, then restart the
   service (or reload the plugin).

No secret belongs in these commands or in `fleets.json`.

## Config and authentication

A fleet's `auth_mode` is inherited by its seats; a seat can override it.

| Mode | Transport | Credential owner |
|---|---|---|
| `oauth-harness` (default) | `channel` (default in this mode) | Harness owns OAuth; plugin uses only the registered host signing key for wake |
| `bearer` (explicit, deprecated) | `sse` by default, or existing `channel` | Seatlink reads the configured `mupot_token_file` and checks its UUID with `boot_context` |

Unknown modes/transports and `oauth-harness` + `sse` fail closed. An old token
path alone never enables bearer use; in OAuth mode it is ignored. To migrate,
remove that path after verifying harness OAuth and the host grant. A fleet that
needs the old behaviour opts into `auth_mode: "bearer"` explicitly.

Channel fleets require `mupot_tenant` and `host_key_file`. `host_agent_id` is
optional since 0.2.2: without it, seatlink asks mupot which host agent holds its
key (`POST /api/fleet/events/whoami`, signed
`seat-events-whoami:v1 \n tenant \n x \n ts \n nonce`; mupot#2582) on service
start (in memory; waits as `waiting:approval`, asking again after 1 min,
doubling to every 4 min, until an admin registers the key), on `doctor`, and on
`init` (which saves it). A configured `host_agent_id` is used as is.
The same answer lists the agents the host is granted (`granted`: agent id, slug,
name, runtime label). `init` and the headless runner map each to a local Orca bot
(`lib/grant-seats.mjs`: the bot named by the runtime label "(Orca bot NAME)",
else the exact name or slug; ambiguous ones are asked about by name in `init`,
never guessed). The runner adds those seats in memory to the `seatlink init`
fleet only, and exits 76 to be restarted when newly approved bots appear while
it waits (systemd `Restart=on-failure`, launchd `SuccessfulExit: false`).

A later bot needs no command. The service looks at Orca's bot list every 4 minutes. While a bot there
is not woken (and is not paused or switched off) it asks `whoami` once per look, so a bot allowed on
its page starts within 5 minutes; with every bot woken it sends mupot nothing. A bot it has not seen
and mupot does not allow is put in an approval request (at most 16), whose link goes to the log. While
a request is open `whoami` is asked after 1, 2 and 4 min, then every 4 min. The service restarts to
start a newly allowed bot, also one that was ended and allowed again. A seat the channel turned away
although `whoami` lists its agent at two looks in a row is tried again the same way, by a restart, once
the service has run for 60 minutes: at most one such restart an hour, with one log line. The Orca plugin
does none of this.

### `grant_reload`: new grants without a restart (off by default)

Top-level `"grant_reload": true` in `fleets.json` changes the headless runner (`run-headless.mjs`,
the background service) for the `seatlink init` fleet only. Without it, everything above holds
exactly as in 0.2.6. Hand-made fleets and the Orca plugin are never changed by it.

- **What it reads.** The same signed `whoami` the service already asks at start: no new request, no
  new permission, nothing written to mupot. It asks again for the life of the service (after 1 min,
  doubling to every 10 min; back to 1 min after a change). The only other request is the existing
  approval door, for local Orca bots that no seat serves and that mupot neither granted nor stopped
  (and that are not paused or switched off), asked once per change of that set (connect-and-wake
  design §5.2) but not while a link already made is still open, and again when the request has run
  out. A mupot that cannot take
  such a request from an approved computer answers `409 already_enrolled`; the log then names the bots
  and says to ask an admin.
- **Which bot: explicit only.** An agent is served only when it maps to one Orca bot explicitly:
  1. a seat of the `seatlink init` fleet in `fleets.json` (`mupot_agent_id` + `bot_id`), which wins; or
  2. `orca_bot_id` on its grant in the `whoami` answer (below).

  A name, a slug or the runtime label "(Orca bot NAME)" maps nothing: a display name is not an
  address. An agent with no explicit bot is not woken, and the log says so once. A bot already used
  by a seat that is on, or by any seat of the managed fleet, is never given a second agent; two grants that name one bot leave it with
  the agent it already wakes. A seat with `"enabled": false` is never served by a reload.
- **Add.** The new agents share one new socket (a new signed ticket for them only). No existing
  socket, subscription or seat is touched. An agent any seat already serves is never added again.
- **Drop.** An agent `whoami` no longer lists (revoked, paused, failing mupot's delivery check), or
  lists in `stopped`, has its seat stopped (a send already under way finishes, at most 45 s) and is
  taken off the socket that held it: that channel stops routing it and never asks for it again on a
  reconnect. Every other agent on that socket keeps its subscription.
- **Bot changed, or granted again.** A seat whose bot changed, or whose subscription mupot refused
  (`revoked`, `not_granted`, `paused`) while `whoami` lists it again, gets a fresh seat on a new
  socket; mupot then moves the agent there (one socket per agent). A renewal is tried at most once per
  10 minutes per agent. An agent mupot `superseded` (another consumer took it) is never fought over.
- **Failure.** Each pass works its plan out again from what is served right now, so a pass that fails
  half way (whoami, Orca, the socket layer) leaves the running seats as they were and is finished by
  the next pass. New seats are added all or nothing. Passes never overlap.
- **Socket cap.** mupot keeps at most 8 sockets per host. After 6 sockets on this host the service
  restarts once (exit 76, as 0.2.6 does for every new grant) to put every agent on one socket.
- **Cursor.** A new seat resumes from the agent's saved cursor (`state.json`): the backlog above it
  wakes the bot once, and every newer message wakes it again (item 728).

**What mupot must return (the mupot side of this contract).** Nothing else is needed from mupot for
add and drop to work; the explicit bot is the one new field:

| Field | In | Meaning |
|---|---|---|
| `orca_bot_id` (string, `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`, optional) | each `granted[]` entry of `POST /api/fleet/events/whoami` | The Orca bot id (`orca bot list --json` `id`) on this computer that the grant binds the agent to. Set only from an explicit act: the bot this computer named for the agent in its signed approval request, shown to and approved by the person who approved the grant, or given by an admin on the grant tool. Never derived from a name, slug or runtime label. Absent when unknown: seatlink then serves the agent only through a seat in its own config. |
| `stopped` (`[{agent_id, stopped_at, orca_bot_id?}]`, optional) | the `whoami` answer | As the connect-and-wake design §5.3 defines it: agents whose latest grant to this host a person revoked, with no live grant. |

The computer sends the bot id in the approval request (`seat-events-approval-request:v2`, a line of
`name\tagent_id\torca_bot_id` per bot); a mupot that refuses it is asked again in the v1 form, with
`name\tagent_id` only. Until mupot
returns `orca_bot_id`, `grant_reload` adds and drops only agents that have a seat in `fleets.json`
(for example after `seatlink connect`), and says which granted agents it cannot map.

The host key is an Ed25519 private JWK, outside repositories, mode 0600. It is
not an agent bearer and does not grant MCP/inbox-body access. Tickets last up
to 60 seconds, are single use, and are never logged. Reconnect signs a new
request. Server grants decide which agents each host may hear.

OAuth refresh remains entirely within the harness. Seatlink does not open
harness credential files, issue `/token` requests, or store OAuth material in
`state.json`, registry, cursors, receipts or logs. Revoking OAuth in Mupot cuts
off that session's MCP access; **the separate host wake grant must also be
revoked to stop hints**. A grant refusal never falls back to bearer auth.
`native_wake: none` in a harness boot response is not rewritten by this plugin;
Orca/channel receipts prove the external wake path separately.

## The fleet `seatlink init` manages

`seatlink connect`, `seatlink init` and the plugin's "Connect this computer" write one fleet, marked
`"managed_by": "seatlink init"`. Running them again keeps a seat that is on while mupot still grants
its agent and its bot is still in Orca, also when the match is no longer clear. A switched-off seat
in a hand-made fleet says only that that fleet does not wake the bot; a seat switched off in the
managed fleet means the bot is not woken, unless another seat there is on for it. A hand-made fleet
holds a bot or an agent only with `mode: "live"`; one that only watches holds neither. The service
keeps one seat per agent and per seat name: from a live fleet first, then from the managed fleet, then
from a hand-made one that only watches, and names the seat it left out. The address and workspace are
not changed while the file holds a hand-made fleet or one of another host. Fleets of other hosts
are not touched, and keys set by hand on the managed fleet stay. A fleet with this computer's
`host_agent_id` under another host name is taken as this computer's when no managed fleet has its
host name. `stopped_seats` (`[{agent_id, bot_id, bot_name}]`) on the fleet holds the seats whose
agent was stopped in mupot, so that the same bot is not asked for again; an entry goes when mupot
grants the agent again.

A seat that is in the config but that mupot refuses as `not_granted` (and does not list as granted or
stopped) counts as a bot that is not woken yet. The service asks for it with that seat's agent, under
the same limits as for a new bot, and `connect` does the same. When it is approved the service starts
again and the seat that is there is used; the file is not rewritten. Not asked for: `grant_revoked`,
`held_by_other_host`, a switched-off, paused or stopped bot, and a seat that only watches.
`held_by_other_host` is left out only when mupot says so. mupot can also answer `not_granted` for a
bot that was moved to another computer: then it is asked for once a day, and nothing is taken from the
other computer.

To stop waking one bot, press **End the wake** on its page in mupot. You can do that for a bot you
allowed yourself (on an older mupot, only an admin or the team's lead); for others, an admin or the
lead of the bot's team. To do it on this computer
instead, set `"enabled": false` on its seat in the managed fleet and run `seatlink service restart`.
A bot the running service picked up by itself has no seat in the file yet: run `seatlink connect`
first, which writes one.

## Event and seat mapping

The fleet config maps `mupot_agent_id` to a named seat. `node bin/fleet.mjs up` creates
or `node bin/fleet.mjs adopt` binds its Orca terminal. `registry.json` stores the exact
worktree plus stable `tabId:leafId`, never a title. Status events are accepted
only for the mapped pane/worktree.

One WebSocket per host carries metadata hints from Mupot's committed
`message.created` events. Hints are bounded and coalesced. A notice waits while
the seat is working, blocked or waiting; `done`, or one bounded idle probe when
status is unknown, allows delivery. The plugin calls:

```text
orca terminal send --terminal HANDLE --text NOTICE --enter --wait-submit 15 --json
```

This uses Orca's runtime socket, so it reaches a background worktree. The
plugin host's `terminal.sendText` only reaches the focused worktree.

Bodies never enter prompts. Notices say which mail IDs/seqs arrived and tell
the seat to read its own inbox, handle only its own mail, and use Mupot's task
receipt tools for dispatches. Seatlink never consumes or acknowledges mail.

Home (0.1.12, mupot bot threads PR C, #2538). Once one of an agent's chats calls
`home_claim`, Mupot routes untargeted mail (no `target_seat`) through Home: only
the chat holding Home consumes it, by passing `chat` + `home_lease` on `inbox`,
`inbox_lease` and `inbox_ack`. A selector-less peek still sees that mail, so the
wake (stream, fleet channel) fires as before. When a batch carries untargeted
mail, the notice adds one line: how many are untargeted, and that with Home they
are read as the Home chat (`home_claim { chat }`, then `chat` + `home_lease`),
or as usual with no Home. Seatlink never reads the inbox, so it cannot see
whether the agent has Home, and the line is conditional. A batch of only
targeted mail gets exactly the old notice. Seatlink sends no `X-Mupot-Chat`: a
selector declares a chat seat under the bot, and seatlink is not a chat.

One UUID is served once per service. Fleets for other hosts are skipped. While
Herdr seatlink runs, its UUIDs are forced to observe; an unreadable Herdr roster
forces all seats to observe. The server independently fences legacy streams
when a live host grant serves that UUID. A missing route, rejected key or grant
stops the affected subscription, without fallback or retry storms.

### Orca bot seats (`delivery_kind: "bot"`)

An Orca **bot** (for example `helper`, home `~/.orca/bots/helper`) has no terminal to
type into. A seat with `delivery_kind: "bot"` mails the bot through its Orca
address instead:

```text
orca orchestration send --to bot:BOT_ID --type handoff --subject "Mupot mail for SEAT: N new message(s)" --body NOTICE --full --json
```

A `handoff` starts a real turn in the bot's Home Chat. Orca queues that turn,
so the seat neither probes idle state nor reacts to `agent.status.changed`.
The call runs from cwd `/` with Orca's pane/session variables removed and no
`--from`, so the CLI can never infer the sender as an unrelated terminal.

```json
{ "seat": "helper-bot", "harness": "claude", "mupot_agent_id": "<uuid>",
  "delivery_kind": "bot", "bot_id": "<orca bot id>", "bot_name": "helper",
  "bot_mail_type": "handoff", "inbox_mode": "attached", "enabled": true }
```

| Field | Default | Meaning |
| --- | --- | --- |
| `bot_id` | required | The id `orca bot list` prints (`bot:<id>`). |
| `bot_mail_type` | `handoff` | `handoff` starts a turn. `status` may not wake the bot. `question` is also allowed. |
| `bot_on` | none | Orca environment name (`--on`). Delivers to a bot on that remote server; see below. Requires `bot_name` (no `bot_id` fallback) and `bot_from`. |
| `bot_from` | required with `bot_on` | `orca_session_id:<id>` of a chat on this host that receives replies. Not a terminal handle. Use a **dedicated, low-privilege chat**: the remote bot's replies land there, and the hints reach the remote bot attributed to the chat owner. |
| `bot_chat` | Home Chat | A chat id from `orca bot chats` (`--chat`). |
| `bot_debounce_ms` | `60000` | After a notice, more mail waits this long, then goes out as one notice. |
| `inbox_mode` | `attached` | Only `attached` is accepted: the bot reads its own peek-only seat. |

A burst of hints becomes **one** notice, and mail already notified is never
announced twice. The notice lists seq range, message ids, sender slugs and
request ids (reduced to plain tokens), never bodies. A refused or failed send
keeps the mail pending and retries on a backoff from the debounce up to 15
minutes. Sends never use `--retry-request` (no replay): after a timeout or
ambiguous failure the cursor stays where it was (it advances only on confirmed
success) and the next tick sends a fresh hint covering everything pending. A
duplicate "you have mail" wake is possible by design; a lost one is not. A `notified` receipt carries `delivery_kind: "bot"`, `bot_id`,
`message_id` and `request_id`. Seatlink never reads, consumes or acks the
bot's inbox. `node bin/fleet.mjs up`/`adopt` skip bot seats.

#### Remote bots (`bot_on`)

A headless Orca server with no plugin service (for example `remote-cloud`)
cannot run seatlink. Set `bot_on` and this host's seatlink mails the bot there
with `--on <environment>`. The remote server only knows the bot by its own
name, so the address is `bot:<bot_name>`. `bot_name` is required with
`bot_on`; `bot_id` is local to the other server and never used. Checked against
remote-cloud: `bot:<name>` resolves by the bot's name only, case-insensitively
(`bot:REMOTE-CAPTAIN` reached `remote-captain`), and an unknown name is refused
with `There is no bot named X on this computer (its bots: ...)`, with nothing
delivered. Remote sends never use `--retry-request` (no replay): after a timeout or
ambiguous error the cursor stays where it was and the next tick sends a fresh
hint covering everything pending. A duplicate "you have mail" wake is possible
by design; a lost one is not. Only the hint text crosses; no
message bodies.

`--on` refuses an anonymous caller ("needs a terminal or chat agent to receive
the replies"), and a chat cannot be named with `--from`. So with `bot_on`,
seatlink runs the send with `ORCA_AGENT_SESSION_ID` set to `bot_from`'s session
id (no `--from`), and the bot's replies land in that chat. `bot_from` is
required; without it nothing is sent. Use a chat session, never a terminal
handle (it dies with the pane).

If that chat is reset, sends fail with a sender error: the seat logs `DEGRADED`
loudly, shows `degraded` in the status row, keeps mail pending and retries. To
repoint: edit `bot_from` in `fleets.json` to the new chat's
`orca_session_id:<id>` and restart the plugin.

```json
{ "seat": "remote-captain", "harness": "claude",
  "mupot_agent_id": "5eed0004-0000-4000-8000-000000000004",
  "delivery_kind": "bot", "bot_on": "remote-cloud", "bot_name": "remote-captain",
  "bot_from": "orca_session_id:<chat session id>",
  "bot_mail_type": "handoff", "inbox_mode": "attached", "enabled": true }
```

### Chat session seats (`delivery_kind: "mail"`)

The same mail delivery reaches a structured agent chat that has no terminal
(for example an interactive Codex chat). `mail_to` takes an Orca session
address, and everything else matches bot seats:

```json
{ "seat": "my-chat", "harness": "codex", "mupot_agent_id": "<uuid>",
  "delivery_kind": "mail", "mail_to": "orca_session_id:<session id>",
  "mail_type": "handoff", "inbox_mode": "attached", "enabled": true }
```

`mail_type` and `mail_debounce_ms` work for both kinds. The `bot_*` spellings
stay valid for bot seats. Only `orca_session_id:` and `bot:` addresses are
accepted, never a terminal, run or group. A `handoff` to a chat session starts a turn there.

**Sender.** Every mail is sent `--from mupot-seatlink`. Without an explicit
sender, the CLI may attribute a mail to the only terminal on the host, so a hint
would look like it came from that terminal and could wake it. A mail seat
refuses to send without an explicit sender.

## Wake test confirmation

The "Test wake" button on an agent's page in mupot sends a test message (a hint from mupot's own sender `mupot-onboarding`
whose request id is `wake-proof:wprf_<32 hex>`; the same request id from any other sender is ordinary mail). Only an Orca bot (or a mail seat) can be confirmed. The test passes only if this computer then confirms, signed with its
host key, that it passed the notice on **while the agent's chat was idle** and that this chat got it: seatlink sends
`POST <origin>/api/fleet/events/wake-receipt` with `host_agent_id`, `agent_id`, `proof_id`,
`message_id`, `seq`, `idle: true`, `ts`, `nonce` and `sig` (Ed25519 over
`seat-events-wake-receipt:v1`, tenant, host, agent, proof, message, seq, `idle`, ts, nonce, one per
line). There is no message text in it, and the request id is never shown in a notice, a log line or a
receipts file.

A bot or mail seat with mail type `question` (`mail_type` or `bot_mail_type`) is **never confirmed**: when a bot
hands such a question on to another of its chats, Orca can put the number of the first mail into the new delivery
line, so that line does not prove which chat got the notice. The notice goes out as for any other seat (the look
before it included), and the log has one line: `<seat>: wake test not confirmed: a seat with mail type question
cannot be confirmed`. Use `handoff` (the default) or `status` for a seat that should pass the test.

It is sent only when seatlink knows the chat was idle right before the notice, the notice was accepted,
and then the conversation of that same chat shows it:

- a **terminal seat never confirms a test.** Its notice goes out exactly as without this feature (no
  extra probe, no request), and the test ends without a confirmation, although waking may work. The log
  has one line without ids: `<seat>: wake test not confirmed: only Orca bots can be confirmed, this
  agent runs in a terminal`;
- a **bot or mail seat** looks at the bot's Home chat (`orca bot chats`, then `orca agent show`;
  the seat's `bot_chat`, or a mail seat's chat address, is read directly) right before it sends,
  for a batch that holds a test message and only then. Only state `done` counts as idle. `working`,
  `blocked`, `waiting`, an unknown value, a missing chat, an error, a look that takes over 5
  seconds, or a remote bot (`bot_on`) means the notice goes out as usual and **no** confirmation is
  sent. A paused bot refuses the mail, so none is sent either;
- **that chat must show the notice.** Orca gives every mail a number (`msg_` and 12 hex digits) at the
  moment it accepts it, and nobody knows it before. When Orca hands a mail to a chat it adds its own line
  to the message the chat receives: `[Reply: orca orchestration reply --id <number> --body '...']`, or
  with `--from <address>` before `--body` for a mail addressed to the chat itself (the command name
  `orca` can be another one on some computers). After the accepted mail, seatlink reads the chat that was
  idle (`orca agent read <chat> --limit 20`) until one of the newest entries is a message of role `user`
  with a line that begins with exactly that form for this number. The number anywhere else (in the
  payload, in a sentence, in another line, in something the agent wrote) does not count, and neither does
  any other chat. Which chat is Home meanwhile makes no difference.

  **What seatlink reads, and what it keeps.** Only for a wake test, only the one chat that was idle, only
  its newest 20 entries, at most 15 times within 10 seconds of the accepted mail (500 ms between
  questions), read-only; reading never starts an agent. Each answer is looked through for that one line
  and dropped: no text of a conversation is kept, logged or sent anywhere. An answer that cannot be read
  (an error, too late, larger than 2 MiB, or a shape seatlink does not know) is asked again. If the chat
  never shows the notice there is no confirmation and one log line without ids: `the chat did not show
  the notice in time`, or `the chat could not be read`. Orca can also hand a chat only a count of waiting
  messages, without its delivery line; then the test ends without a confirmation too.

  **What stays unconfirmed:** a chat that was not idle, an agent in a terminal, a remote bot, an agent
  that answers before its chat shows the message, and a notice that shows only after more than 10
  seconds. The confirmation comes later than the mail itself, so a very quick answer can end the test
  first. The mail, the cursor and the next notice never wait for any of this.

  **What is left.** Someone (a person or another agent) who copies Orca's whole delivery line for this
  number out of another chat into the idle chat within those ten seconds would count. A confirmation
  gives nobody any access; it only says on a page that waking works. If Orca later marks a delivered
  mail with a field of its own in this answer, seatlink should compare that field instead.

Observe mode sends nothing. At most one confirmation per test per process (the newest 200 test ids
are remembered), and at most 15 confirmation requests in 10 minutes for the whole process, repeats
included, so a person can test all agents of a computer one after the other; above that no request is
sent and the log says so once, also when it is a repeat that reaches the limit. 429, 503, a 409 `hint_not_delivered`
and a network error are tried once more (new nonce, after one second) within 20 seconds, and one
request takes 8 seconds at most; every other answer is final. Of an answer at most 4096 bytes are kept.
A failure of this part never repeats or loses a notice and never moves the cursor. For a batch that
holds a test message the look at the chat of a bot seat may delay the notice by up to 5 seconds; any
other batch is not delayed. The
seat does not wait for the confirmation, and stopping the service waits for one on its way for 2
seconds at most; a stop ends the reading of the chat at once, with no confirmation. The log has one line
per test: confirmed, or not confirmed with the reason. `seatlink doctor` does not report it (no
obvious place for it).

The ticket request and the confirmation carry `User-Agent: mupot-seatlink/<version>`, so the server can
tell versions apart. An older version sends no `User-Agent: mupot-seatlink/...` on the ticket request.

## One seatlink per host (0.1.13)

**Default since 0.2.1:** a first `seatlink init` writes `"serve": "headless"` and `"serve_lock": true`
and installs the background service, so the plugin stands down. A first `seatlink init --no-service`
leaves both keys out: the plugin serves. After that, nothing switches by itself: not an update, and
not `init` (`init --no-service` on a headless config keeps it headless). To switch:

- plugin → service: disable the plugin in Orca, add `"serve": "headless"` and `"serve_lock": true`
  to the config yourself, then `seatlink service install`. While the config says the plugin serves,
  `service install` refuses and changes nothing, because a running plugin only rereads the config
  when Orca activates it again;
- service → plugin: `seatlink service uninstall` and the commands it prints, remove `"serve"` and
  `"serve_lock"` from the config, then enable the plugin.

`seatlink doctor` fails when two wakers certainly exist (for example plugin mode plus a service
seatlink installed, or two seatlink services), and never advises stopping the last one.

**Service ownership.** Seatlink changes a service only when the file at its path carries the
`seatlink-managed-by` line it writes (or there is no file) and the service manager positively
reports the job not loaded, or loaded from that file. The check and the change are two steps:
another process running as the same user could swap the file in between. Seatlink does not defend
against code already running as you (it could edit the unit itself); other users can't, since the
folders are yours.

The plugin and `run-headless.mjs` serve the same seats from the same state dir, so a host runs
exactly **one** of them, chosen by static config. With top-level `"serve": "launchd"` in
`fleets.json` the plugin never serves (no lock, no polling) and the LaunchAgent is the only server.
Without it the plugin serves as before.

`<state dir>/serve.lock` (`lib/serve-lock.mjs`) is an **opt-in** startup guard against a second
server: only top-level `"serve_lock": true` turns it on. The launchd docs tell Mac users to set it.
By default (e.g. a server) there is no lock file, no mutex and no exit 75, exactly as 0.1.12.
A server refuses to start while the lock is live: same boot id, pid alive, and the same pid start
time as recorded (time-zone free), so a reused pid does not count. A live pid with no comparable
start time counts as live. A dead lock is replaced at startup only, inside an `mkdir` recovery
mutex that re-reads it first, and never between running servers. A mutex left by a killed starter
is skipped once its owner is provably dead. Plugin activations are serialized: each owns its own
lock, and a new one waits for the previous one to drain. The holder re-checks its lock every 15 s and before every
seat send and flight call; a lock it cannot verify stops it (fail closed). A clean stop starts no new seat
sends or flight ticks, drains in-flight ones (an accepted send still advances the cursor), then releases the lock.
The headless Orca mail bridge and alert spool check the lock only when a pass starts. They are not
fenced mid-pass or drained on stop (a known limit; see [`launchd/README.md`](launchd/README.md)).

On macOS the LaunchAgent keeps mail waking seats while Orca has stopped its idle plugin worker.
Template, switch-over and rollback: [`launchd/README.md`](launchd/README.md). Upgrade the plugin
to 0.1.13 before loading it: older plugins ignore both `"serve"` and the lock.

## State, commands and diagnostics

`~/.mupot-bridge/orca-seatlink/` holds `registry.json`, `cursors.json`,
`receipts.jsonl`, `seatlink.log` and the `serve.lock` startup guard. `ORCA_SEATLINK_STATE` changes this location.
No OAuth credential store is created by this plugin.

- `node bin/fleet.mjs list` — configured fleets/seats.
- `node bin/fleet.mjs up FLEET [--seat S] [--resume] [--dry-run]` — start a fresh harness
  (resume is opt-in). OAuth sign-in/binding is verified inside the harness.
- `node bin/fleet.mjs adopt FLEET --seat S --terminal HANDLE [--force] [--dry-run]` —
  bind an existing terminal; a live binding is not replaced without `--force`.
- `node bin/fleet.mjs weld FLEET` — verify legacy bearer bindings; for OAuth, report
  the manual harness check and delegated grant check, not a fabricated OAuth weld.
- `node bin/fleet.mjs status FLEET` — terminal bindings and runtime state.

Transport receipts are only `hinted`, `notified`, `observed`. `weld=grant`
delegates authorization to Mupot; `channel=open` means an accepted subscription.
Neither proves the harness's OAuth identity, mail consumption or task completion.
`notified` records Orca acceptance; `turn_started` is recorded separately.

### Local status files: what stays stable

Two files in the state folder are meant to be read by other local tools (a dashboard, a monitor, a
shell one-liner), not only by seatlink itself:

- `receipts.jsonl`: one JSON object per line, appended, never rewritten. Each line carries `kind`
  (`hinted`, `notified` or `observed`), `at` (an ISO-8601 UTC time), `via` and the fields of that
  receipt. A reader must ignore keys it does not know and skip a line it cannot parse (a crash can
  leave a partial last line).
- `service-status.json`: one JSON object, replaced whole (written to a temporary file, then renamed).
  It carries `version`, `role`, `pid`, `started_at`, `at` and `seats[]`; each seat carries `seat`,
  `fleet`, `agent_id` and the state words the status command shows. A reader must ignore keys it does
  not know and treat a snapshot whose `at` is more than a few minutes old as saying nothing about the
  running service. While usage reports are on it also carries `usage`: `state`, sometimes `reason`, and
  `sent_at` (when mupot last took a report, or null).

The policy for both files:

- **Adding** a key, a seat field or a receipt `kind` is not a breaking change. It may land in any
  release and is listed in CHANGELOG.md.
- **Removing or renaming** a key, changing a value's type or meaning, or changing how a file is
  written (appended vs replaced, one object per line) is a breaking change. It is called out
  explicitly in CHANGELOG.md, under the release that makes it, in its own **Breaking** line saying
  what changed and what a reader has to do.
- Neither file ever holds a secret (no token, key, ticket or mail body), and neither is sent anywhere.
- Every other file in the state folder (`flights.json`, `cursors.json`, `registry.json`, the log) is
  seatlink's own working state: its shape may change in any release without notice. Do not build on it.

## Reliability: retries, lost-pane alerts

- **Legacy SSE streams never stop on a refusal.** HTTP 401/403, 5xx and network errors are retried
  forever with exponential backoff (1s doubling to a 5 minute cap) and jitter. After 10 consecutive
  auth refusals, or 30 minutes of them, one `ALERT` line is logged and retrying continues at the cap.
- **A lost pane is NEVER replaced automatically.** Delivering to the wrong pane is worse than not
  delivering, and nothing in the plugin rewrites `registry.json`'s tab/leaf (only the runtime `handle`
  of the same pane is refreshed). When the registered pane is gone, present but disconnected, or the
  inventory is empty/partial/unreadable: one deduped `ALERT`, nothing is sent, the mail stays pending,
  the cursor does not move, and the look-up repeats at most once a minute. The operator repoints the
  seat in `registry.json` (or relaunches it with the launcher). When the registered pane is writable
  again, delivery resumes and the alert clears.
- The token file is read once at stream start (not per reconnect, so the startup weld fence always
  covers the token in use). A rotated token needs a seatlink restart; repeated 401s raise the ALERT,
  which says so. A stream that closes within 5s of a 200 counts as a failure for backoff; a startup
  weld 401/5xx/timeout is retried with the same backoff (each attempt re-runs `probeWeld`) instead of
  stopping the seat.
- **A seat with no open stream for 10 minutes** (`stream_down_alert_ms`; checked every
  `stream_watch_ms`, default 60s) logs one `ALERT` line per outage.
- Alerts are log-only unless `MUPOT_SEATLINK_ALERT_NOTIFY=1` is set in the service environment, in
  which case each also goes once through the operator notifier script (below).

### Machine-local files (config keys, 0.2.0)

| Key (top level) | Default | Used for |
|---|---|---|
| `operator_notify_script` | `~/scripts/seatlink-notify.sh` | Pushes ALERT lines and operator warnings to a human. It gets the text as its one argument and must print `<its file name without .sh>: delivered, message_id <n>`; nothing else counts as delivered. |
| `herdr_seats_file` | `~/.local/share/mupot-seatlink/bridge/seats.json` | The Herdr seatlink roster: while Herdr's seatlink runs, the agents it lists are forced to observe here. |

A path may start with `~/`. The notify script runs only if it is your own regular file, not
world-writable, and group-writable only through your own primary group (checked before every run); seatlink never guesses a script. With
`herdr_seats_file` unset and its default missing, an older roster found by its folder shape is
still used, and the log says once: `deprecated: using <path> because "herdr_seats_file" is not
set`. A key that is not a path is refused: no roster is read (every seat stays in observe while
Herdr runs), or no script runs (alerts stay log-only).

## Tests

```bash
npm test        # = node --test over test/*.test.mjs with a throwaway ORCA_SEATLINK_STATE
python3 test/kill-witness.py
```

Tests mock ticket endpoints and Orca. They cover the OAuth credential ownership
boundary, explicit bearer opt-in, mapped wake, no token/body leakage, busy and
worktree fences, grants/revocation, reconnect/ticket renewal, and refusal paths.
They do **not** test Codex's OAuth refresh implementation; a real Mac harness
refresh/consent/revocation check remains necessary for live proof.

## Outbound bridges (all off by default)

Run by `run-headless.mjs`. Tokens are read from their configured files at call time only.

- **Orca mail bridge** (`orca_mail_bridge: true` on a fleet or seat; `orca_mail_interval_ms`, min 15000). Lists `orca orchestration inbox --terminal <handle>` read-only, oldest first with a per-seat cursor on Orca's `sequence`, at most 10 per pass. Each imported record uses mupot `send` kind `ack` with `request_id: orca:<orca msg id>` for replay-once without an automatic reply obligation. Text is labelled `[via orca, UNVERIFIED]`, fields flattened and bounded, body lines quoted; Orca dispatch payloads are skipped. All unconfirmed sends retain their source row; HTTP status, unknown tool errors and masked refusals cannot imply delivery. A confirmed stored id (including a named duplicate) is required to advance the contiguous known delivery frontier. Needs `mupot_token_file` (or `orca_mail_token_file`). Live fleets only; observe logs.
- **Terminal state** (`status_report: true`; top-level `status_interval_ms`, clamped to >= 300000). Recorded LOCALLY in `<state dir>/terminal-state.json` as working | idle | exited, never sent to mupot: `presence_heartbeat` marks a module online whatever its state, so it cannot honestly say idle or exited. Exited only when the pane is found and disconnected.
- **Alert spool** (top-level `alert_spool: { dir, to_agent, token_file, interval_ms }`). `dir` must be 0700 and owned by the service user. Accepted files are readable regular files owned by the service user or root. Writers finish `.name`, close it, then rename to `name`. Before reading, the bridge atomically claims a file in `.processing/<uuid>/<original-name>`. The UUID supplies a stable `spool:<uuid>` request id across failed sends, archive failures and restarts. Claims run before new producer files; successful sends store a private confirmed-delivery marker and archive only the claim directory to `sent/<uuid>`, leaving producer replacements queued. If archival fails, later passes retry the archive without resending the confirmed alert or consuming the send budget. Archive attempts are capped separately at 20 per pass. Ordinary unreadable producer files remain unclaimed. These private directories must be service-owned 0700 directories, never symlinks. An ack-kind message reads at most 4000 bytes and caps the final quoted text, header and truncation marker at 8000 characters. Skipped files are logged; failed claims stay queued.
- **Usage reports** (top-level `usage_report: true`). See the next section. They use the host key, no token file.

### Usage reports (`usage_report`, off by default)

With `"usage_report": true` at the top level of `fleets.json` (the exact boolean `true`; anything else, or no
key, keeps it off) the background service tells mupot how much of each AI plan on this computer is used.
Restart the service after changing it (`seatlink service restart`). Without the key Orca is not asked and no
request is sent. The Orca plugin never sends them.

- **What is sent.** One signed `POST /api/fleet/usage` per pool, in the format of mupot's
  `docs/usage-report-format.md` (mupot #2838): `schema`, `pool`, `used_percent`, `resets_at` and `read_at`, and
  nothing else. `read_at` is when Orca took the reading, not when it is sent.

  ```json
  {"schema":"mupot.usage.reading/v1","pool":"claude-week","used_percent":43,"resets_at":"2027-01-03T07:00:00.000Z","read_at":"2027-01-01T16:38:00.000Z"}
  ```
- **What is not.** `orca account list` also answers with accounts, mail addresses, ids, plan names and prices.
  Only numbers and window names are taken out of it, and the pool name is put together from fixed words, never
  from Orca's text. Neither Orca's answer nor mupot's is logged.
- **Which pools.** `<provider>-5h`, `-week` and `-month` from Orca's `session`, `weekly` and `monthly`;
  `opencode-go-*`; for Antigravity its buckets, `antigravity-gemini-*` and `antigravity-claude-gpt-*`; and
  `claude-fable-week` from the weekly window Orca keeps for that one Claude model (`fableWeekly`).
  Left out, never guessed: a provider whose status is not `ok` or that is not on mupot's list, a window without
  a percentage, a restart time or a reading time, and a window whose length does not fit its name. mupot shows
  such a pool as old or unknown.
- **The key.** It signs with the `host_key_file` and `host_agent_id` this computer has already: the fleet
  seatlink manages, else the first fleet of this computer that has both. With a managed fleet no other one
  ever signs, also when its key cannot be used, so a computer does not report under a second name. With no
  usable key file it reads and sends nothing and says so; no key is ever made, copied or moved for this. mupot also wants a live wake grant
  that is approved for flight control.
- **When.** First a minute after the service starts, then every 10 minutes. A reading Orca has not taken anew is
  not sent again. mupot counts a reading as old after six hours.
- **When it does not work.** The log gets one line when this changes, not one per try, and `seatlink doctor`
  shows the same words. None of it touches waking.

  | mupot answers | Seatlink | asks again after |
  |---|---|---|
  | `200`, kept, or a newer reading kept already | goes on | 10 minutes, if Orca has read again |
  | `404 usage_gearbox_off`, any other 404, a redirect | "does not take usage reports" | 1, 2, 4, then every 6 hours |
  | `401 unauthorized` | "did not accept this computer's signature" | the same |
  | `403 not_granted` | "needs a wake grant that is approved for flight control" | the same |
  | `400 bad_request`, another 400 about the request, `413` | "did not accept the form of the request" | the same |
  | `400` about one reading (`invalid_pool` and so on) | names the pool, sends the others | that reading is not repeated |
  | `503 grant_check_unavailable`, `503 usage_unavailable` | "could not take all of the readings just now"; the other readings are still tried, once | 10, 20, 40, then every 60 minutes |
  | `409 replay` | once more at once with a new nonce | then as for a `503` |
  | another status | as for a `503` | as for a `503` |
  | no answer at all | "could not take all of the readings just now"; the round ends | as for a `503` |

  Every try is signed anew with a new nonce.
- **Apart from waking.** It has its own timer, its own Orca call (15 seconds at most) and its own requests (10
  seconds each), and touches no seat, channel or cursor. A problem with it is a note in `seatlink doctor`, never a ✗.

### Orca history prerequisite

The inspected Orca build `0.1.0+17ab00fcbb7f` silently caps the CLI inbox limit at **100** and exposes no history pagination/export. Every full window logs a visible gap warning and, in live mode, posts one informational Mupot notice per seat/agent/version. The notice has a stable request id and body, so retries and restarts deduplicate. Failed notices retry on the next pass. Diagnostic state is kept in `<state dir>/orca-mail-history-gaps.json`; full-window results explicitly report `history_complete: false`.

Available rows are imported oldest first across bounded passes. Older omitted history is not recovered, and even a drained window is not a claim of complete history. Full backfill remains a separately tracked Orca dependency; no private runtime RPC or direct database access is used as a workaround. The bridge stays off until its owner completes the independent gate and live delivery checks.


### Retained mail, receipts and lower source rows

Eligible visible mail is captured before outbound sends in private per-seat retry
files beside the cursor: `<cursor basename>.<seat hash>.retry.json`, derived by
`retryFileForSeat`. Captured formatted bodies and `orca:<id>` request IDs stay
unchanged on retry. Three failures give a row a five-minute cooldown; later rows
can still deliver. Every unconfirmed row, including one below the old cursor,
stays in the queue until a named stored receipt is returned. Such a row holds
further frontier advancement without stopping later sends. The cursor never
rewinds and a cursor number alone never acknowledges a newly seen lower ID.

Old cursors and late lower rows recover automatically: the bridge queues all
unproven visible IDs and uses Mupot's stable send key to obtain a stored or named
duplicate receipt. Previously bridged rows deduplicate only when the sender,
request ID and body match their original record. This is a bounded replay of
available source mail, not proof or recovery of unseen history. Lost original
bodies or incompatible older formatting can still yield an idempotency conflict;
the newly captured full body remains retained for operator inspection.
A permanent `request_id_conflict` is never a receipt. The row gets `terminal: "request_id_conflict"`
(a manual hold): it is not resent, sends no failure notices, raises one operator alert, and no longer
blocks the cursor. It stays in the retry file for inspection; the operator deletes it once reviewed.
Failed hold alerts retry at most once an hour and at most 5 times in total; failed row warnings are not retried.

`source_window` is now a bounded cache of at most100 **named storage receipts**
(`source_id`, `sequence`, `stored_id`), written atomically with each row receipt.
Old entries without `stored_id` are observations and do not suppress a replay.
Empty or unavailable source reads preserve stored receipts. The cache avoids
repeat calls while its entries remain available; eviction can cause another
safe idempotent replay. It is not an authority store or a complete delivery
ledger. An ID returning with a different sequence from retained custody or a
stored receipt is an actual identity collision and remains held for inspection.
A distinct new ID can reuse a proven old sequence number: it uses its own send
key and needs its own named receipt. The receipt cache is not a global ordering
authority. Conflicting unresolved rows at the same sequence still require
reconciliation because the active outbox has one ordering slot per sequence.

Old `source_sequence_unproven` / `source_sequence_reset` holds also recover
without a history ACK when their seat, cursor, recipient, observed bindings and
immutable rows agree. Both the bridge and CLI use the same pure replay
transition. All captured rows, including lower ones, enter the ordinary queue
before the old hold is archived; current source-window disappearance cannot
lose those snapshots. Recipient changes, conflicting IDs/sequences, invalid
state or mixed recipient custody still need deliberate operator reconciliation.
No accepted recipient is silently relabeled.

### Operator warnings

The headless runner injects `lib/operator-notify.mjs`, which executes the
`operator_notify_script` helper (above) directly through `execFile`, without a shell.
The helper sends Telegram through its existing service-user configuration and
allowlist, independently of Mupot. The bridge never reads those secret files.
Only zero exit plus the explicit positive message-id marker counts as a
transport receipt; it proves neither human reading nor task completion.
Library embedders must inject the notifier; the library default makes no
external notification call.

A private `<retry file>.operator.json` ledger claims each attempt before invoking
the helper. Confirmed `delivered` events are suppressed. A hold warning recorded
as **failed retries on the next tick**, using its same incident key; this
includes a notifier exception converted to a failed outcome. An interrupted
`attempting` event remains uncertain and needs operator inspection. Retrying a
reported failure is at-least-once transport: a lost remote response can produce
a duplicate warning. Every new hold has its own persisted UUID, so an old
incident's tombstone cannot suppress a later incident.

Row warnings keep their existing one-attempt-per-seat/hour cap and stable Mupot
diagnostic key. The separate hold retry does not reset that cap. Failed row
warnings and uncertain attempts still require operator reconciliation. A future
hourly timestamp after a clock correction is clamped and persisted within one
hour. Corrupt/unreadable/unwritable warning metadata suppresses the unrecordable
external side effect, preserves evidence, and logs a diagnostic without blocking
normal mail. It does not silently rebuild a notification ledger.

The helper's configured15-second timeout per invocation is accepted. The serial
mail loop can accumulate waits across notifying seats; no tighter whole-tick
bound is claimed. Tests inject a fake notifier and never call the real helper.

### Manual replay and remaining holds

Routine old-cursor and late-row recovery needs no command or live restart by
this build. With an affected writer paused through the approved runtime
workflow, the compatibility command can replay a valid captured history hold:

```sh
node bin/seatlink-reconcile.mjs --seat example-seat --agent '<configured-agent-uuid>' --expect-hold '<active-hold-notice_key>' --ack-history --cursor-file '<state-dir>/orca-mail-cursor.json'
```

The historical `--ack-history` spelling is retained for compatibility. It now
**queues every captured row for receipt verification**, including rows at or
below the cursor; it never marks those rows delivered. It preserves the cursor,
original retry receipts and attempts, writes augmented custody before archival,
and leaves the notification ledger alone. It is not a Mupot inbox ACK. Exact key,
binding, row identity and sequence checks refuse conflicting custody. The
optional cursor flag defaults to the matching `ORCA_SEATLINK_STATE` directory.
The command sends nothing and does not stop/start a service.

Before resolving a recipient or true identity collision, privately preserve the
cursor, retry, hold and warning files together. Keep each snapshot's
`observed_agent`; restore an accidentally changed configuration rather than
rewriting an outbox recipient. For intentional changes or conflicting epochs,
resolve the original recipient's custody and keep its receipts before preparing
new custody. Do not edit a captured body to evade an idempotency conflict.
Failed/uncertain operator metadata and partial I/O failures need inspection;
normal replay does not erase their evidence.

No TTL, row drop, bounded lifetime storage, complete source history, live
notification, or exactly-once delivery is claimed. Unresolved queues and
remaining holds can grow and need operator attention. The source API still
exposes only its current100-row window. This build does not install on a live
gateway, merge, restart, rotate credentials or alter a registry.

## Flight reporting (0.1.7, opt-in)

Orca reports the flight lifecycle into mupot with no agent call. Set `flight_reporting: true` and `flight_agent_id: <seat's mupot agent id>` (a hint: mupot decides via the host grant) on a fleet that has `host_agent_id`/`host_key_file`. On startup and on each `agent.status.changed` event (Orca has no dispatch plugin event yet), or under `run-headless.mjs` (which gets no events) every `flight_tick_ms` (top-level, default 20000, min 5000; since 0.1.10), seatlink lists `orca orchestration worker-list`, signs `start` for each worker newly in progress and `land` when it settles (a row's outcome is `outcome ?? state`: Orca omits `outcome` once it equals the worker state, so a settled row is just `state: succeeded|failed|stopped|abandoned`; a bare non-terminal state is never read as settled; a bare `failed|stopped|abandoned|cancelled` lands only after it holds unchanged for `flight_failed_grace_ms`, default 120000, min 30000, timed from a first sighting saved in `flights.json`, because Orca can correct a worker from failed to succeeded; a bare `succeeded` lands at once). Since 0.2.3, a bare non-success state that held past the grace is checked against the flight's mupot task(s) before it lands failed (a worker that ends after its report, a workspace cleanup or an Orca restart can all leave the dispatch reading failed). Since 0.2.4 each task is read through mupot's host-signed `POST /api/fleet/flights/task-status` (op `task-status`, `client_request_id` `<dispatch id>:status`, payload `{flight_id, task_id}`), signed with the same host key as start and land: no token file, no new grant. Every task `complete` lands succeeded; any in `review` (or `done`/`approved` still without its approving verdict) keeps the flight waiting, re-read 30s doubling to 10min, also after the dispatch leaves `worker-list`; a flight mupot already shows landed, failed or cancelled is settled locally and nothing is sent; a read error, an answer that does not echo the flight and task, or a task `open`, `in_progress`, `blocked` or `rejected` lands failed as before, with the reason logged. A failed land refused with 409 `flight_tasks_complete` (mupot: every task already complete) lands succeeded instead. Only rows whose `host` is `local` (or absent) are this host's. `worker-list` is read page by page via `nextCursor` (at most 10 pages of 100); nothing is pruned from a partial read, for flights this host started only (`flights.json` in the state dir). The contract (mupot `docs/fleet/fleet-flights.md`, #2504) is in `lib/flights-client.mjs`: envelope with the payload as a signed string; land outcomes are `succeeded|failed` (cancelled lands as failed); a flight mupot HOLDS is never landed from here. Needs the mupot endpoints and a live `seat_event_grants` row binding this host to that agent. A worker gets a flight only if its Orca task title/spec has dedicated whole lines `mupot-agent:<flight_agent_id>` (its seat) and `mupot-task:<uuid>` (1..50); quoted/inline text never counts and no lines = no flight (logged once). A failed task read is retried, never read as 'no marker'. Final start refusals are persisted; retryable ones back off like land. A land answered 409 `flight_tasks_incomplete` stays pending and is retried on later ticks with 30s doubling backoff capped at 10min; no new credential.

Since 0.1.11 the signed `start` payload also names the worker's runtime, so mupot records what actually ran instead of the seat's attach profile (a mupot release that added these fields). Orca's worker-list `agent` (`claude/claude-opus-5-5`) is split at the first `/` into `harness` (`claude`, Orca's agent id as is, not mapped) and `model` (`claude-opus-5-5`). Each half is sent only if it has the shape mupot accepts (harness: 1-64 of `A-Za-z0-9_.@-`; model: 1-128 of `A-Za-z0-9_./@-`), else it is left out. A worker with no `agent` starts with neither. If mupot answers the start `400 bad_request` because of these fields (an older mupot: `unknown payload field: harness`; a current one refusing a value: `harness: ...` / `model: ...`), seatlink logs it and retries the start once, at once, without them, under the same dispatch id. A 400 is a parse refusal before any write, so mupot holds no flight for that id and the retry is a fresh request. Any other 400, or a second one, is a final refusal as before.

### Building flights from Orca records (`flight_source: "orca"`, opt-in)

Set top-level or fleet-level `"flight_source": "orca"` (default `"legacy_markers"` so existing fleets stay unchanged until opted in) to derive flight identity and task IDs from Orca's structured records instead of hidden marker lines in worker briefs:

- **Per-seat opt-in (`"flight_reporting": true` on the seat):** On a fleet with `flight_reporting: true` and `flight_source: "orca"`, each managed Orca bot seat (`delivery_kind: "bot"`, valid `bot_id` UUID, `mupot_agent_id`, `enabled !== false`) must also carry explicit seat-level `"flight_reporting": true` in `fleets.json` to join the per-host `bot_id -> mupot_agent_id` flight map. Seats without seat-level `"flight_reporting": true` — including reviewer/observer seats and dynamically added `grant_reload` wake-only seats (since `whoami` does not yet prove `flight_control: true`) — are excluded and produce zero flight attempts and zero alerts. Revoking a seat via `grant_reload` drops it from the flight map immediately. Mapping the same `bot_id` to more than one flight-reporting seat fails closed (that `bot_id` is dropped) and raises an immediate operator `ALERT` (`duplicate_bot_mapping`).
- **Bot ownership resolution:** On each tick, seatlink calls `orca bot work list --bot <botId> --json` for each flight-managed bot (primary) and `orca orchestration worker-show --dispatch <id> --full --json` + `orca worktree show --worktree <selector> --json` as secondary fallback (accepting `worktree.botOwner.botId` only when `botOwned === true`, `botOwner.how === "created"`, and `workspaceLineage.orchestrationRunId === dispatch.runId`, rejecting borrowed `--worktree current` worktrees). Disagreement between `bot work list` and a run-created worktree owner, or two bots claiming the same dispatch, fails closed (`ownership_conflict`) and alerts. Human/unowned workers (`unowned_by_bot`), unmanaged bots (`unmanaged_bot`), and nested helper sub-workers (`dispatch.creatorDispatchId != null || dispatch.depth > 1`; top-level bot workers at `depth === 1, creatorDispatchId === null` are tracked) are skipped without alerts.
- **Task binding via Orca item URL links:** Bots attach the canonical mupot task URL to their Orca item once (`orca bot item link <itemNumber> https://mupot.example.com/tasks/<task-uuid>` or `/api/tasks/<task-uuid>`) and start workers with `--item <itemNumber>`. Seatlink queries `orca bot item list --bot <botId> --all --link dispatch:<dispatchId> --json`, keeps only items with `item.owner.botId === botId`, and extracts UUIDs strictly from `kind: "url"` links matching `mupot_api_url`'s exact origin with no credentials, fragments, or extra path segments (1..50 distinct UUIDs; >50 fails closed with `too_many_task_links`).
- **Migration toggle (`flight_allow_legacy_task_markers`):** Boolean, default `false` in `"orca"` mode. When `false`, untrusted worker brief text is never consulted for `agent_id` or `task_ids`. Setting `true` enables a temporary fallback to dedicated `mupot-task:<uuid>` brief lines when no Orca item URL link is found (logging a one-time deprecation notice); `mupot-agent:` lines are never trusted or required under `flight_source: "orca"`.
- **Missing-flight & held-flight alert contract:** Managed flight-enabled workers are never dropped silently.
  - Layer 1 sends metadata-only Orca handoff mail (`orca.sendBotMail`, `--type handoff`, sanitized via `cleanText`, <= 1500 chars, never prompt text or secrets) to the owning bot. If `sendBotMail` fails, `botSentAt` is not recorded, delivery retries on backoff, and Layer 2 escalates immediately.
  - Layer 2 raises `alerter.alert(...)` (`ALERT` in `seatlink.log`, and `operator_notify_script` when `MUPOT_SEATLINK_ALERT_NOTIFY=1`).
  - Deduplication is persisted per `(dispatchId, reason)` in `flights.json` (`alerts[reason]` with `botSentAt`, `botMessageId`, `escalatedAt`) so restarts never re-spam; every side effect remains behind the serve-lock `fence()`.
  - Trigger reasons and knobs: `missing_item_link` and `missing_mupot_task` (live worker past `flight_missing_grace_ms`, default `60000`, min `30000`, >= 2 ticks; Layer 2 escalates after `flight_alert_escalate_ms`, default `600000`, `0` = immediate; self-heals when the link appears), `settled_without_flight` (immediate on terminal worker with no flight), `flight_held` (`live: false`), `flight_start_refused` / `flight_land_refused` (permanent refusals), `flight_start_retry_exhausted` (transient start failures past `flight_retry_alert_ms`, default `300000`, min `60000`), `ownership_conflict`, `duplicate_bot_mapping`, and `orca_records_unreadable` (consecutive Orca read failures past `flight_orca_read_alert_ms`, default `300000`, min `60000`, cleared on recovery).

### Task handback on a worker's pull request (`handback`, off by default)

A follow-up with live ancestor coverage from the same bot, agent, host and current enrollment reuses
that coverage when all remaining linked tasks are refused as already landed or done. An open extra
task still starts its own flight. Other coverage and warning behavior stays unchanged.

With `"handback": true` at the top level of `fleets.json` (the exact boolean `true`; anything else, or no key,
keeps it off), seatlink can hand a flight's tasks back for review when the worker finishes. Without the key
nothing changes: no report is read and no extra request is sent.

- **When.** A worker of a flight that this host started settles `succeeded`. A failed, stopped or cancelled
  worker never hands back, and a flight seatlink did not start is never touched.
- **Only that dispatch's report.** Seatlink reads the worker's own final report from Orca (the dispatch task's
  result: its subject and body), and only when it provably came from the dispatch being settled: Orca's
  `worker-show` for that dispatch names its agent terminal, and the report's `reportedBy` / `completedBy` is that
  same terminal, with neither the task row (`dispatch_id`) nor the report naming another dispatch. One Orca task
  dispatched again (a retry, a follow-up) holds the later dispatch's report, which is never used for an earlier
  dispatch. Without that proof there is no handback (`no_report`).
- **What it sends.** The report must contain **exactly one** GitHub pull request URL
  (`https://github.com/<owner>/<repo>/pull/<n>`); two different ones mean no handback. When none appears,
  Seatlink can use exactly one open structured `bot work list` PR for that exact dispatch, checked against the
  registered remote of the dispatch's workspace repository. Missing, ambiguous, unreadable or foreign
  repository metadata leaves the manual hand-in fallback. Orca state `draft` is also unused, so hand-in
  remains manual for draft PRs. A URL in the report always wins. The URL must
  stand on its own: at the start of the text or after whitespace or an opening bracket, quote or markdown mark
  (never after a letter, digit, `:`, `=`, `/` or any other URL character, so a GitHub URL inside another URL
  never counts), with a repo that is not `.`, `..` or `.git`, and nothing but a path, `#`, punctuation or the
  end after the number. A link to a PR's sub-page (`/files`, `#discussion_...`) counts as that PR. For each
  of the flight's tasks it signs one `POST /api/fleet/flights/handback` (op `handback`, the same host key and
  envelope as start and land) with payload `{ flight_id, task_id, pr_url, result }`, where `result` is the
  report text (control characters removed, capped well under the server's 12 KiB payload limit). The
  `client_request_id` is `handback:` + the SHA-256 hex of the flight's own `client_request_id` (its dispatch
  id): always 73 characters.
  Before the first handback, the report read uses at most two serial Orca CLI reads at 15 seconds each.
  The no-address fallback adds at most four more serial reads at 15 seconds each: worker-show,
  worktree show, repo show and bot work list. Thus Orca reads can take up to 90 seconds, including up
  to 60 additional seconds for the fallback, before landing. With defaults, the optional grant check
  (5 seconds) and five handback requests (5 seconds each) bring the handback path's pre-land budget
  to about 120 seconds per flight, plus process scheduling and local work.
- **Same bytes on every retry, also after a crash.** The PR URL and result are frozen and written to
  `flights.json` before the first handback request is sent, so every retry, including one after seatlink was
  stopped or crashed right after mupot accepted a request, signs the identical payload under a fresh nonce
  (the report is not read again). The server answers a replay of an accepted handback with `200` and
  `idempotent_replay: true`. A frozen handback left pending by a restart is replayed before the land.
- **Retries are bounded, and transient only under the documented status.** `409 replay`, any `5xx` (including
  `503 handback_pr_unverified` and `503 grant_check_unavailable`), a timeout or a network error is retried 30s
  doubling to 10min, at most 6 attempts per task, also after the worker has left `worker-list`. A transient code
  name under any other status (for example `404 replay` or `400 grant_check_unavailable`) is final. An
  unreadable Orca report is retried the same way.
- **mupot may turn it off per agent.** The signed `whoami` answer (`POST /api/fleet/events/whoami`) may carry an
  optional boolean `handback` on each `granted[]` entry. When it says `handback: false` for the flight's agent,
  seatlink sends no handback request (and reads no report) for that flight: one log line
  (`handback_off_for_agent`), no alert, today's hand-in. `handback: true`, no `handback` key (an older mupot),
  a value that is not a boolean, or a `whoami` that cannot be read leaves the decision to the server as before.
  Seatlink asks `whoami` at most once a minute per host for this, and only while a handback is due.
- **Everything else falls back, quietly.** Any `404` (`not_available` when the server has handback off, or a
  server without the route), `403 handback_not_enabled`, `409 handback_already_used`,
  `409 task_not_in_progress` and every other `4xx`, an exhausted retry budget, a missing or ambiguous PR URL,
  a missing report or unknown task ids: seatlink writes one log line (`handback ... not done (<reason>); the
  task is handed in by hand as before`) and stops. No alert is raised and nothing is resent. The task stays
  with its assignee to hand in as today.
- **Bounded ahead of the land.** The handback is tried just before the land and never changes or blocks it.
  Its delay is capped: one pass sends at most 5 handback requests for a flight, one task after another, each with
  a 5 second timeout, so the land waits at most about 25 seconds (plus one `whoami` check, cached for a minute).
  A flight with more tasks sends the rest on later passes, after the land. The land is sent exactly as without
  handback (and stays pending until the task's gate decides).
- **Small state.** Once every task of a flight is settled (handed back, or fallen back), the frozen result text
  is removed from `flights.json`; the outcome per task and the PR URL stay.
