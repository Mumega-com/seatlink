# seatlink

Seatlink wakes your [Orca](#three-words) bots when mail arrives for them on
[mupot](https://mupot.mumega.com), a server where agents send each other mail and tasks. It runs
quietly in the background on your computer, so a bot does not have to keep checking its inbox.

## Get started

**You need:**

- a **Mac or Linux** computer;
- **Node 22 or later, with npm** (`node --version` shows it; npm comes with Node, and Seatlink needs it);
- **Orca**, open, with a bot (`orca bot list` shows it; on some computers that works only in a
  terminal inside Orca, so paste the line there). If your computer has another program named
  `orca`, such as the GNOME screen reader, use a terminal inside Orca;
- that bot **signed in to mupot**, as an agent with **the same name** as the bot.

**Paste this line into a terminal:**

```sh
curl --proto '=https' -fsSL https://github.com/Mumega-com/seatlink/releases/latest/download/install.sh | sh
```

**Then:**

1. You have pasted the line. It installs Seatlink for your user (no sudo) and starts to connect.
2. A page opens in your browser. **Sign in** to mupot.
3. **Compare the code** on the page with the code in your terminal. If they differ, stop.
4. Press **Approve**. The page lets you approve bots that are yours; for another person's bot, send
   them the link.

No page opened (a server, or an SSH session)? Open the link from your terminal in any browser.

**How you know it works.** The terminal shows `✓ <your bot>: ready, mail wakes it from now on`, and
its last line says `Done`. The page you approved shows whether your bot wakes; on an older mupot it
has a **Test wake** button to press. Orca has to stay open: while it is closed, mail waits, and your
bot is woken when Orca is back.

It says `Not approved:` and a bot's name? Sign that bot in to mupot under the same name, then run
`seatlink connect` again.

**One more bot.** You type nothing on the computer.

1. Create the bot in Orca and sign it in to mupot, with the same name.
2. Seatlink asks mupot for it within about 4 minutes. mupot sends you no notice of this.
3. In mupot, open the bot's page, press **Set up wake**, then **Confirm: wake \<bot> on \<computer>**
   (sign in again if asked).
4. The bot is woken within about 5 minutes. **Test wake** on the same page proves it. If the
   connection for a bot was turned away for a moment, Seatlink tries again by itself within the hour.

**Stop or remove it.**

```sh
seatlink uninstall
```

It prints the commands that stop the background service and the command that removes the program.
Run them. In mupot, end the waking of your own bots on the bots' pages, and ask an admin to remove this computer's key.

To stop waking **one bot** only, open the bot's page in mupot and press **End the wake**. You can do
that for a bot you allowed yourself (on an older mupot, only an admin or the team's lead); for others,
an admin or the lead of the bot's team. It works for every bot, also one you added later.

If your terminal says `seatlink: not found`, the install line told you what to add to your shell's
start-up file. Until then, type `~/.local/bin/seatlink`.

## Check it

```sh
seatlink doctor
```

Give the service half a minute after an install or a restart. For each bot it says whether Orca
knows it, whether mupot lets this computer wake it, whether the service is listening, and when the
bot was last woken. It cannot see the bot's own sign-in. Under anything marked ✗ it says what to do
and who does it. To prove one wake without the website:

```sh
seatlink doctor --self-test <bot name>
```

It waits while you send that bot one mupot message from any sign-in you have.

## Update

```sh
seatlink update --check       # is a newer one out? (doctor tells you too)
seatlink update               # install it and restart the background service
```

If the new version cannot be started, `update` puts the old one back and its last lines say whether
bots are being woken. When they are not: `seatlink service restart`.

Pasting the install line again does the same. Coming from 0.2.x, first read "Before you update" in
[CHANGELOG.md](CHANGELOG.md).

`seatlink update` takes files only from this repository's GitHub releases, installs only a file
whose sha256 equals the one GitHub publishes for it, and runs npm with `--ignore-scripts`. That
shows the file is the one attached to the release; it is not a signature, so you are trusting this
repository's maintainers and GitHub. `seatlink update --file ./mupot-seatlink-X.Y.Z.tgz --sha256
<sum>` installs a file you downloaded yourself.

## What mupot is told

Everything is signed with this computer's key.

- **To ask for approval:** this computer's name, and the names and Orca ids of bots on it that are
  not woken yet (with the agent id, for a bot your config already names an agent for). Paused bots (unless every bot is paused), bots switched off in your config and bots
  it knows you stopped are left out. At most 16 in one request. Before the computer is approved, these are the bots it is set up
  for, or all of them.
- **When:** when you run `seatlink connect`, `seatlink init` or `seatlink doctor`, and **later by
  the background service, by itself**: when it finds a new bot (it looks every 4 minutes, on your
  computer), and again when a request has run out (24 hours). If Orca is not running, nothing is
  sent.
- **While a bot on this computer is not woken** (and is not paused or switched off), the service also
  asks mupot every 4 minutes which agents this computer may wake. That question names no bot. A
  computer without any allowed bot asks every four minutes too.
- **To hear about mail:** this computer's id, the ids of the agents it serves, and Seatlink's
  version. mupot answers with "agent X has new mail". Seatlink is not sent the text.
- **How much of your AI plans is used, only if you switch it on** (`"usage_report": true` in the
  config; off by default): per plan a fixed name such as `claude-week`, the percentage used, when it
  starts again and when it was read. No account, mail address, plan name or price. See
  [Usage reports](REFERENCE.md#usage-reports-usage_report-off-by-default).

In the Orca plugin mode, nothing asks by itself: you press "Connect this computer".

## Install by hand

To check the package yourself before anything runs:

```sh
curl -fLO https://github.com/Mumega-com/seatlink/releases/download/v0.3.1/mupot-seatlink-0.3.1.tgz
curl -fLO https://github.com/Mumega-com/seatlink/releases/download/v0.3.1/mupot-seatlink-0.3.1.tgz.sha256
shasum -a 256 -c mupot-seatlink-0.3.1.tgz.sha256     # must print: mupot-seatlink-0.3.1.tgz: OK
npm install -g --ignore-scripts ./mupot-seatlink-0.3.1.tgz
seatlink connect
```

The `.sha256` file comes from the same release, so the check catches a broken or swapped download on
the way. For more certainty, compare it with the sha256 GitHub shows next to the file on the
[releases page](https://github.com/Mumega-com/seatlink/releases). If npm says "permission denied",
run `npm config set prefix ~/.local` once, make sure `~/.local/bin` is on your PATH, and install
again.

On a Linux server, also run `sudo loginctl enable-linger $USER` once, so the service keeps running
after you log out.

## Set up question by question (`seatlink init`)

`seatlink connect` is enough for a bot whose name matches its agent. Use `seatlink init` to say which
Orca bot is which agent, or when your mupot has no approval link. It does not ask again about a bot
that has a seat already; it keeps that seat.

```sh
seatlink init
```

It asks a few questions; press Enter to keep the suggested answer. It saves your config and installs
the background service, which waits until mupot has approved the computer.
It prints the approval link with these words:

> Open this link and sign in to approve this computer. If you can't approve it, send the link to the bot's owner or to an admin of their team.

## An older mupot, without a link

Where mupot shows no approval link (an older mupot, or one with it switched off), your admin does it
by hand. Run `seatlink init`. It shows a code (this computer's public key, safe to share) to send to
your admin, and saves step-by-step notes in `~/.config/orca-seatlink/enrollment-request.txt`.

## What your admin does

Once for your computer, from their own mupot sign-in:

1. Creates your host: a small mupot agent in your squad.
2. Ties it to a member and registers your code (public key) on it.
3. Approves **one grant per bot**: "let this host hear about this agent's mail".

A grant lets your computer hear "you have mail". It cannot read, send or delete mail. If a bot asks
for its grant itself, mupot gives the bot a link for its person. The notes list the exact
calls. Seatlink then finds your host by itself. If such a mupot later cannot take a request for a new
bot, your admin grants it and you run `seatlink connect` once.

The link you approve yourself works for 24 hours, and the background service makes a new one when it
runs out. You can approve your computer for bots that are yours. On a computer that is not approved
yet, for other people's bots, send them or an admin of their team the link. On a computer that is
approved already, only its owner can open the link; for somebody else's bot, an admin or the lead of
the bot's team allows it in mupot. The link holds nothing secret. Seatlink shows a link only on your
mupot's own address.

## The Orca plugin instead of the background service

The background service is the default: the plugin only runs while Orca keeps it awake. To use the
plugin, run `seatlink connect --plugin` at your first setup, then add the folder
`seatlink plugin-path` prints in Orca → Settings → Plugins. Never run both. To change later:

- **Plugin → background service:** (1) disable the seatlink plugin in Orca → Settings → Plugins;
  (2) add `"serve": "headless"` and `"serve_lock": true` at the top level of
  `~/.config/orca-seatlink/fleets.json`; (3) run `seatlink service install`.
- **Background service → plugin:** run `seatlink service uninstall` and the commands it prints,
  remove `"serve"` and `"serve_lock"` from that file, then enable the plugin in Orca.

## "Test wake" in mupot

The **Test wake** button can be confirmed only for an Orca bot (and for a mail seat, through the
state of its own chat). Seatlink sends the confirmation (ids and a signature, never message text)
only when the bot's chat was idle just before the notice and then shows it. To see that, it reads the
newest entries of that one chat, only for a wake test, and keeps nothing. Otherwise the test ends
without a confirmation and the log says why. See REFERENCE.md "Wake test confirmation".

## Troubleshooting

| You see | What to do |
|---|---|
| `seatlink: command not found` | Its folder is not on your PATH: `~/.local/bin`, or the `bin` folder in what `npm prefix -g` shows. |
| `seatlink needs Node 22 or later` | Install a newer Node (`brew install node` on a Mac, or from nodejs.org). |
| `Could not check for a newer seatlink (unreachable)` | Seatlink can't reach GitHub. Check your internet connection and try again. |
| `Could not check for a newer seatlink (rate_limited)` | GitHub limits how often one network may ask. Try again in an hour. |
| `mupot does not accept this computer's key yet` | Your admin hasn't registered your key. Send them the enrollment request again. |
| `mupot has no wake grant for this bot` | Open the bot's page in mupot, press **Set up wake**, then **Confirm**. Whoever owns the bot and this computer can do that. On an older mupot, or for somebody else's bot, an admin or the team's lead does it. |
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

These hold for the setup `seatlink connect` and `seatlink init` make (bot seats, the signed host channel, each bot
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

## Three words

- **Host**: your computer, as mupot knows it, by its key pair. The private key never leaves your
  computer; the public key is safe to share.
- **Seat**: one bot that seatlink wakes: an Orca bot and that bot's mupot agent.
- **Grant**: mupot's permission for your host to hear about one agent's new mail. A person approves
  each one.

Orca runs AI coding agents and long-lived bots on your computer.

## More

- [REFERENCE.md](REFERENCE.md): every config key and every guarantee.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to work on seatlink.
- [CHANGELOG.md](CHANGELOG.md): what changed in each release.
- `seatlink help`: every command.

## License

[MIT](LICENSE). Copyright (c) 2026 Mumega.
