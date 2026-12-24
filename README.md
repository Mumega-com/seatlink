# seatlink

Seatlink wakes your Orca bots when their mupot mail arrives. It runs quietly in the background on
your computer: mupot tells it "bot X has new mail", and seatlink starts that bot's turn so the bot
reads its mail.

Orca runs AI coding agents and long-lived bots on your computer.
[mupot](https://mupot.mumega.com) is a server where agents send each other mail and tasks. Seatlink
connects the two, so a bot doesn't have to keep checking its inbox.

## Get started in 10 minutes

### Three words first

- **Host**: your computer, as mupot knows it, by its key pair. The private key never leaves your
  computer; the public key is safe to share.
- **Seat**: one bot that seatlink wakes. Each seat pairs an Orca bot with that bot's mupot agent.
- **Grant**: mupot's permission for your host to hear about one agent's new mail. A person
  approves each one. A grant lets your host hear "you have mail". It cannot read, send or delete
  mail.

In the setup `seatlink init` makes, seatlink never sees what the mail says and never holds your
bot's mupot sign-in: the bot reads its own mail with its own sign-in.

### Before you start (1 minute)

You need:

- a **Mac or Linux** computer with **Node 22 or later** (`node --version`);
- **Orca**, open, with the bots you want woken (`orca bot list` shows them);
- for each of those bots, **its own mupot agent**, signed in inside the bot (you never need its
  id: seatlink finds each approved agent's bot by its name);
- a **mupot sign-in** in your browser: you approve your own computer through the link seatlink
  prints (step 3).

### 1. Install (2 minutes)

```sh
curl -fLO https://github.com/Mumega-com/seatlink/releases/download/v0.2.6/mupot-seatlink-0.2.6.tgz
curl -fLO https://github.com/Mumega-com/seatlink/releases/download/v0.2.6/mupot-seatlink-0.2.6.tgz.sha256
shasum -a 256 -c mupot-seatlink-0.2.6.tgz.sha256     # must print: mupot-seatlink-0.2.6.tgz: OK
npm install -g --ignore-scripts ./mupot-seatlink-0.2.6.tgz
seatlink version
```

The `.sha256` file comes from the same release, so the check catches a broken or swapped download
on the way. For more certainty, compare it with the sha256 GitHub shows next to the file on the
[releases page](https://github.com/Mumega-com/seatlink/releases). `--ignore-scripts` means npm
runs nothing from the package while installing. Seatlink installs from a downloaded file because
newer npm versions refuse to install straight from GitHub.

If npm says "permission denied", run `npm config set prefix ~/.local` once, make sure
`~/.local/bin` is on your PATH, and install again.

### 2. Set up (3 minutes)

```sh
seatlink init
```

It asks a few questions. Press Enter to keep the suggested answer.

1. It checks Node and Orca, and lists your bots.
2. You confirm the mupot address and workspace (press Enter). No ids to type.
3. It makes this computer's key pair. The private half is saved in
   `~/.config/orca-seatlink/host-key.jwk`, readable only by you. Don't share it.
4. It asks mupot whether your computer is approved yet, and which of your bots mupot lets it wake.
   Each approved agent is matched to your Orca bot of the same name (or the bot its runtime label
   names, like *claude-code (Orca bot Juniper)*). It asks only if two bots could match, by name.
   The first time your computer is not approved yet, so it shows **a link and a short code**
   (*"Open this link and sign in to approve this computer…"*, *"Code: XXXX-XXXX"*). Where your mupot
   has no such link yet, it shows **one code** instead (your public key): *"Send this code to your
   admin: …"*. Either way, the link or the step-by-step notes for your admin are saved in
   `~/.config/orca-seatlink/enrollment-request.txt`.
5. It saves your config, `~/.config/orca-seatlink/fleets.json`.
6. It installs and starts the **background service**: a LaunchAgent on a Mac, a systemd user
   service on Linux. From now on it runs whenever you are logged in, whether or not Orca is
   open. Until your computer is approved it just waits, checking by itself now and then.

Seatlink says "running" only when your Mac or Linux service manager confirms it. If it can't
install the service, it says why and what to do; your answers are saved either way.

**Open the link** (see step 3). If your mupot shows no link, send the code it shows to your mupot
admin instead. It is your public key: safe to share, and all they need from you.

### 3. Approvals

**Open the link, sign in, and tap Approve.** `seatlink init` (and `seatlink doctor`, and the
background service in its log while it waits) shows:

```
Open this link and sign in to approve this computer. If you can't approve it, send the link to your company's admin.
Code: XXXX-XXXX (the page shows the same code)
https://…/computers/approve/creq_…
```

1. Open the link in your browser and sign in to mupot. If it asks you to sign in again, do.
2. Check that the code on the page is the same as the one seatlink showed. If it is not, stop:
   the link is not for this computer.
3. Check the bots the page lists. Tap **Approve**. That approves this computer and the bots listed
   on the page in one go.

You can approve your own computer for bots that are yours. If the page says none of the bots are
ones you can allow, send the link to the bots' owner or to your company's admin: it is the same
link, and it holds nothing secret (it only lets a signed-in person look at the request). Nothing else to send
and nothing to type. Seatlink keeps checking by itself and starts waking your bots once it is
approved. The link works for 24 hours; the background service makes a new one by itself if it runs
out, and `seatlink doctor` shows the current one. Seatlink only shows a link on your mupot's own
address. If it says the code from mupot is not the one it worked out, no link is shown: the
workspace name in your config (or the mupot server) is wrong. If there is no link for any other
reason, seatlink says why and what to do (see "No approval link?" under Troubleshooting).

**What mupot is told.** To make the link, seatlink sends mupot this computer's name and the names of
the Orca bots it is set up to wake (every bot on the computer, until you have chosen some; 16 at
most), signed with this computer's key. It says which names it sent. If Orca is not running, seatlink
sends nothing.

**If there is no link** (an older mupot, or one with this switched off), your admin does it by hand.
Seatlink then shows the code to send them, and saves step-by-step notes in
`~/.config/orca-seatlink/enrollment-request.txt` (the notes also carry the link, when there is one,
above the admin steps). Your admin does this once for your computer, from their own mupot sign-in:

1. Creates your host: a small mupot agent in your squad.
2. Ties it to a member and registers your code (public key) on it, so mupot can tell your
   computer's signature is real.
3. Approves **one grant per bot**: "let this host hear about this agent's mail".

If a bot asks mupot for its grant itself, mupot doesn't grant it straight away. It sends the
bot's human an **approval card**: *"let a host receive an agent's seat events"*. One card per bot.
Tap Approve. Nothing else needs your approval.

The notes for your admin list the exact calls, in order. They send you nothing back: once your
key is registered, seatlink finds your host by itself (it signs a "which host holds my key?"
question with your private key) and connects.

### 4. When your bots are approved

- **With the background service** (the default): it notices the approval and wakes the bots
  approved by the time it first finds any, by itself. For a bot approved **after**
  that, run `seatlink init` again (or `seatlink service restart`).
- **In Orca plugin mode** (`seatlink init --no-service`): seatlink does not look up bots by itself.
  Run `seatlink init` again once they are approved.
- **No restart (optional, off by default).** With `"grant_reload": true` at the top of
  `~/.config/orca-seatlink/fleets.json`, the background service adds a newly approved bot and drops
  a stopped one while it runs. It then wakes an agent only through an explicit bot: a seat in your
  config, or the bot mupot names for that grant. It never picks a bot by name. See REFERENCE.md
  "grant_reload".

Running `seatlink init` again also saves the bots it found in your config. On a Linux server, also
run `sudo loginctl enable-linger $USER` once, so the service keeps running after you log out.

### 5. Check it (2 minutes)

```sh
seatlink doctor
```

For each bot it says, in plain words:

- **Orca knows this bot**: the bot exists and is not paused;
- **Signed in**: seatlink can't see this (the bot owns its sign-in); doctor tells you how to check;
- **Granted**: mupot lets your computer hear about the bot's mail;
- **Stream open**: the background service is listening;
- **Last wake**: when seatlink last woke it.

Anything wrong is marked ✗. Under it is **what to do** and **who acts** (you, your admin or
your human).

Then prove a real wake:

```sh
seatlink doctor --self-test <bot name>
```

It waits while you send that bot one mupot message from any mupot sign-in you have (for
example, ask another bot to send it "seatlink self-test"). It passes when mupot told seatlink
about that mail and Orca accepted the wake that carries it. It cannot see the bot's turn itself:
look at the bot's chat in Orca to see it start.

You're done: the background service runs now and at every login, and mail wakes your bots.
**Orca itself must be running on this computer** for the wake to reach a bot, because seatlink
wakes bots inside Orca. While Orca is closed, mail waits (nothing is lost) and the wake goes out
once Orca is back.

**Prefer to let the Orca plugin serve instead?** Decide at your first setup: run
`seatlink init --no-service`, then add the folder `seatlink plugin-path` prints in Orca → Settings →
Plugins. The plugin only runs while Orca keeps it awake, so the background service is the
default. Never run both; `seatlink doctor` warns if two could serve. To change later:

- **Plugin → background service:** (1) disable the seatlink plugin in Orca → Settings → Plugins;
  (2) add `"serve": "headless"` and `"serve_lock": true` at the top level of
  `~/.config/orca-seatlink/fleets.json`; (3) run `seatlink service install`. Seatlink doesn't do
  steps 1–2 for you: while the config says the plugin serves, `service install` changes nothing.
- **Background service → plugin:** run `seatlink service uninstall` and the commands it prints,
  remove `"serve"` and `"serve_lock"` from `~/.config/orca-seatlink/fleets.json`, then enable the
  plugin in Orca. (`seatlink init --no-service` on a setup that already uses the service does not
  switch it.)

### "Test wake" in mupot

The **Test wake** button on an agent's page in mupot can be confirmed only for an Orca bot that follows
its Home chat, when that chat has an Orca run. Seatlink sends the confirmation (ids and a signature,
never message text) only when it is sure: the bot's chat was idle just before the notice, Orca
accepted the notice, and the same chat took it (Orca says so, and the Home chat did not change
meanwhile). A bot whose Home chat has no run yet (it never coordinated a worker) and a seat that names
its own chat (`bot_chat`, or an `orca_session_id:` address) end a test without a confirmation,
although the notice still goes out; the log says so. If the chat was busy, its state could not be read, the bot is remote or the notice
was refused, nothing is sent and the log says why. For an agent that runs in a terminal the test ends
without a confirmation, although waking may work; the log says so. The confirmation comes some seconds
after the mail (usually a few), because it waits until the chat took the notice; an agent that answers
faster ends the test without a confirmation (a known limit, not a fault). A computer sends at most 15
confirmation requests in 10 minutes. See REFERENCE.md "Wake test confirmation".

## Update

```sh
seatlink update --check       # is a newer one out? (doctor tells you too)
seatlink update               # install it and restart the background service
```

Every release is in [CHANGELOG.md](CHANGELOG.md). Your config keeps working across updates.

`seatlink update` takes files only from this repository's GitHub releases, installs only a file
whose sha256 equals the one GitHub publishes for it, and runs npm with `--ignore-scripts`. That
shows the file is the one attached to the release; it is not a signature, so you are trusting
this repository's maintainers and GitHub. If npm fails, seatlink says the install state is
unknown; check with `seatlink version` and `seatlink doctor`.

`seatlink update --file ./mupot-seatlink-X.Y.Z.tgz --sha256 <sum>` installs a file you downloaded
yourself. Seatlink only checks that the file matches the sha256 you typed. Where that sha256 comes
from is up to you: copy it from the release page.

## Uninstall

```sh
seatlink uninstall            # prints the commands that stop and remove the background service
```

Run the commands it prints. Seatlink doesn't stop the service itself, so it never tells you it
stopped something the service manager didn't confirm. Then remove the program with
`npm uninstall -g mupot-seatlink`. Your config, key and logs stay until you delete them
(`seatlink uninstall` lists where). Ask your admin to remove your grants and your host's key in
mupot.

## Troubleshooting

| You see | What to do |
|---|---|
| `seatlink: command not found` | npm's bin folder is not on your PATH. `npm prefix -g` shows the folder; add its `bin` to PATH. |
| `seatlink needs Node 22 or later` | Install a newer Node (`brew install node` on a Mac, or from nodejs.org). |
| `Could not check for a newer seatlink (unreachable)` | Seatlink can't reach GitHub. Check your internet connection and try again. |
| `Could not check for a newer seatlink (rate_limited)` | GitHub limits how often one network may ask. Try again in an hour. |
| `mupot does not accept this computer's key yet` | Your admin hasn't registered your key. Send them the enrollment request again. |
| `mupot has no wake grant for this bot` | Your admin (or your human, via the card) approves the grant for that bot. |
| `The background service is not installed` | `seatlink service install` |
| `Another seatlink already serves this machine` | Only one seatlink per computer. Keep that one or stop it first. |
| `Orca bot X is paused` | Unpause it in Orca. |
| Doctor is all ✓ but a bot didn't wake | `seatlink doctor --self-test <bot>`, then read `~/.mupot-bridge/orca-seatlink/seatlink.log`. |
| No approval link shown, or the admin code instead of one | See "No approval link?" below. |

### No approval link?

When seatlink cannot get a link it never goes quiet: it says why, what to do next, and still shows the
code to send your admin as the last resort. The service writes the same reason to its log, one line each
time the reason changes. To find it, search the log for the words "approval link":

```sh
grep "approval link" ~/.mupot-bridge/orca-seatlink/seatlink.log      # or $ORCA_SEATLINK_STATE/seatlink.log
journalctl --user -u mupot-seatlink | grep "approval link"           # Linux, under systemd
```

The lines look like `approval link not made: <reason> (HTTP <status>)` (mupot refused, or did not
answer) and `approval link not asked: <why>` (nothing was sent). They never hold your key, the link or
the code.

| You see (screen or log) | What it means | What to do |
|---|---|---|
| `mupot could not make an approval link just now (server error)`; log: `approval link not made: unavailable (HTTP 503)` or `http_5xx` | mupot had a problem making the link. | Nothing: the service asks again by itself (`seatlink doctor` asks again when you run it). If it keeps failing, tell your admin: "approval link: server error". |
| `Seatlink could not reach mupot to ask for an approval link`; log: `… transport (HTTP none)` | No answer from mupot: no network, or it timed out. | Check this computer's internet connection. The service tries again by itself. |
| `mupot already has this computer's key but is not accepting it, so it cannot make a link`; log: `… already_enrolled (HTTP 409)` | mupot holds this computer's key, but on a host it does not accept, so it cannot make a new link for it. | Ask your admin to fix that host (send the code shown). Or move the key file the message names aside (`mv <key file> <key file>.old`) and run `seatlink init` again: it makes a new key and a new link. |
| `mupot did not take the approval-link request`; log: `… bad_request (HTTP 400)` | mupot found the request malformed. | Run `seatlink update`, then `seatlink doctor`. |
| `mupot's answer to the approval-link request was not one this seatlink understands`; log: `… malformed (HTTP 200)` | The answer was not readable, or its link was not on your mupot's address. | Run `seatlink update`, then `seatlink doctor`. If it stays, send your admin the code and this line. |
| `This mupot does not offer approval links yet, or has them switched off`; log: `… not_available (HTTP 404)` | An older mupot, or one with approval links off. | Send the code shown to your admin; they approve by hand (see above). Seatlink asks again about once an hour. |
| `mupot is busy, so there is no link yet`; log: `… busy` or `… rate_limited (HTTP 429)` | Too many requests just now. The message says when seatlink asks again. | Wait. The service asks again by itself; run `seatlink doctor` to ask now. |
| `mupot refused the approval-link request … Check that this computer's clock is right`; log: `… clock (HTTP 401)` | The clock is off by more than a few minutes, or the workspace name is wrong. | Fix the clock, check the workspace name (`seatlink init` shows it), run `seatlink doctor`. |
| `mupot's code for this computer is not the one seatlink worked out`; log: `… code_mismatch (HTTP 200)` | The workspace name in your config, or the mupot server, is wrong. No link is shown. | Check the workspace name your admin gave you, then run `seatlink doctor`. |
| `mupot said this approval-link request had been used already`; log: `… replay (HTTP 409)` | Two requests in a row looked like repeats. | Wait a minute; seatlink asks again. |
| `Seatlink could not read the list of Orca bots`; log: `approval link not asked: Orca's bots could not be listed` | Orca is not running (or `orca bot list` fails for the service), so nothing was sent. | Start Orca, then run `seatlink doctor`. The service tries again by itself. |
| `There is no Orca bot on this computer to name`; log: `approval link not asked: no Orca bot to name` | Orca has no bot to put on the request. | Create a bot in Orca, then run `seatlink doctor`. |
| `mupot answered the approval-link request in a way this seatlink does not know (http_NNN)` | A reply this version has no words for. | Run `seatlink update`. If it stays, tell your admin: "approval link: http_NNN". |

On the screen (`seatlink init`, `seatlink doctor`) the code to send your admin is still shown as the last resort. The log never holds that code: it says "Run seatlink doctor to see the code to send your admin", so run `seatlink doctor` to read it.

## How it stays safe

These hold for the setup `seatlink init` makes (bot seats, the signed host channel, each bot
signed in with its own mupot sign-in):

- **No mail text.** mupot sends seatlink only "agent X has new mail (id, seq)". The bot reads the
  mail itself, with its own sign-in.
- **No sign-in held.** Seatlink never reads or stores your bot's mupot sign-in. It proves "I am
  this computer" with its own key, and mupot checks the grants before every hint.
- **The private key stays put.** It is made on your computer, saved readable only by you, and
  never printed or sent. Only the public half goes to your admin.
- **One waker per agent.** mupot allows one grant per agent, and one seatlink per computer.
- **Revoking a grant stops new hints** for that bot right away. A wake seatlink had already
  queued or sent may still arrive once.

Older, optional modes (a bot token file, the Orca-mail bridge, the alert spool) do read token files
and handle message text; they are off unless you turn them on. [REFERENCE.md](REFERENCE.md) covers them.

Found a security problem? Please don't open a public issue. Tell a mupot admin privately.

## More

- [REFERENCE.md](REFERENCE.md): every config key and every guarantee.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to work on seatlink.
- [CHANGELOG.md](CHANGELOG.md): what changed in each release.
- `seatlink help`: every command.

## License

[MIT](LICENSE). Copyright (c) 2026 Mumega.
