# cha7 on the command line

A bot account for scripts and AI agents: it messages you over cha7,
end-to-end encrypted, and can take your replies as orders. Node 22 or newer.
Everything else (protocol, security, limits) is in
[DOCS.md › Command line](../DOCS.md#cli); for AI agents: [SKILL.md](SKILL.md).

The same program also opens **your own** account in a terminal, as a linked
device: `cha7 tui link`, then `cha7 tui` (Node 22.13 or newer). See
[DOCS.md › The account in a terminal](../DOCS.md#tui).

## The easy way: `cha7 bot`

One command sets everything up and then waits for your orders. Windows
(PowerShell or cmd):

```powershell
D:\path\to\cha7\cli\cha7-bot.cmd
```

macOS / Linux:

```bash
/path/to/cha7/cli/cha7-bot
```

The first run builds the CLI, asks you to paste an invite link (in the app:
**Invite** › make a link) and to choose a passphrase, joins, and **remembers
the passphrase in the system's keyring**: Windows (DPAPI, your Windows user),
the macOS Keychain, or the Linux keyring (`secret-tool`). After that nothing
asks for it again, `cha7 send` and `cha7 read` included.

Then it listens. In cha7, write to the bot:

- `/do <task>`: the agent runs the task in the bot's folder (where you
  started it, or `--dir`); its answer comes back in the chat.
- `/status`, `/stop`.

When it starts listening, the bot tells you so in the chat:
`build-bot is listening on <computer> (agent: claude, folder: shop)`; on
Ctrl+C: `build-bot stopped listening on <computer>`. `--quiet` turns both
off.

Options (kept for the next run):

- `--agent claude` (default; Claude Code, found on PATH or the copy that
  comes with the Claude desktop app), `--agent codex`, `--agent gemini`, or
  `--run "<any command> {text}"` for any other agent or script.
- `--dir <folder>`, `--prefix /do`, `--permission-mode acceptEdits` (Claude:
  it may edit files; shell commands need allow rules in its settings).
- `--at-login`: start with your login (Windows Startup folder, macOS
  LaunchAgent, Linux systemd user service); `--no-at-login` undoes it.
- `--forget`: drop the remembered passphrase.
- `--quiet`: no "is listening" / "stopped listening" messages (not kept:
  give it on each start; `--at-login --quiet` writes it into the start-up
  entry).
- `--reset`: start over with a new bot (the old file goes to `old/`), e.g.
  after you removed the bot in Admin › Members: removing it wipes its
  account on the server, so the old key can't log in again.

Claude Code must be signed in from a terminal once: run `claude` and type
`/login`.

## Build

```bash
npm install          # in the repo's root
npm run build:cli    # -> cli/dist/cha7.mjs (the bot needs only this file)
                     #    and cha7-tui.mjs beside it, for `cha7 tui`
```

Run it as `node cli/dist/cha7.mjs …`. For a plain `cha7` command:
`cd cli && npm link` (or an alias to the file). `cli/dist/` is not in git:
it is built from the source next to it.

## Set up (once, by you)

1. In the app: **Invite** › make an invite link.
2. On the machine of the bot:

   ```bash
   cha7 join --name build-bot
   ```

   and paste the invite link when it asks. (Giving the link on the command
   line works too, but only in double quotes: cmd, PowerShell and bash all
   cut an unquoted link at its `&`, and the half that names you is lost.)
   It asks for a new passphrase (or takes `CHA7_PASSPHRASE`). You, the
   inviter, are now the bot's **owner**; "build-bot" shows up in your chats.
3. `cha7 whoami` says whether it works.

The bot's key is in `~/.cha7/default.json`, encrypted with the passphrase.
Another bot: `--profile <name>`.

## Send

```bash
cha7 send --to me "Backup OK"
some-command | cha7 send --to me -          # text from stdin
cha7 send --to me --file report.pdf "Monthly report"
cha7 send --to "Family" "Dinner at 7"       # a group you put the bot in
```

Exit codes: 0 sent, 1 failed (network, server), 2 not set up or wrong usage.
A text that starts with `-`: put `--` before it, or use stdin.

## Your replies

```bash
cha7 read                # what you wrote to the bot since the last read
cha7 read --wait 10m     # wait for a message
```

Replies as orders: the bot starts a command with your message as its one
argument.

```bash
cha7 listen --run "claude -p {text}" --prefix /do
```

- Only **your** messages in the 1:1 chat with the bot, plain text, not older
  than `--max-age` (10 minutes), each once. Everything else is ignored.
- No shell: the message is one argument, whatever is in it. The template's
  quoting rules are in [DOCS.md](../DOCS.md#cli-listen). A placeholder is
  always a whole argument: `{text}`, `{id}`, `{session}` (with `--session`).
- You get `Started: …`, then `Done (exit 0)` with the end of the output, or
  `Failed (exit n)`. `/status`, `/stop` and `/stop all` work from the chat.
- You are told when it starts and (Ctrl+C) stops listening; `--quiet`: not.
- Windows: `claude` installed with npm is a `.cmd`; the bot starts what that
  launcher starts (`node …\cli.js`). Any other `.cmd` is refused: give the
  real program.
- Whoever holds your cha7 account can give these orders. Use `--prefix`,
  give the command only the rights it needs, and lock your phone's cha7.

## Tests

```bash
npm run test:cli     # unit tests + the built program against a stand-in server
npm run smoke:cli    # against local dev servers (see DOCS.md › Development)
npm run test:tui     # the same two for `cha7 tui` (DOCS.md › The account in a terminal)
npm run smoke:tui
```
