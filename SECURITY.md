# Security

cha7 is an end-to-end encrypted messenger, so a security bug can expose
people's messages or keys. Please report it privately, not in an issue or a
discussion.

## How to report

Use GitHub's private report:
**[Report a vulnerability](https://github.com/t0ma5/cha7/security/advisories/new)**
(the repository's Security tab › Report a vulnerability). Only the maintainer
sees it.

Helpful to include:

- what an attacker can do, and who the attacker is (a member, a stranger,
  the server operator, someone with a stolen device…);
- the steps or code to reproduce it, and the commit or deployment you tested;
- whether you think it is being used.

Please give a reasonable time to fix it before you publish anything. There is
no bug bounty; reporters are credited in the fix's notes if they wish.

## What counts

The code in this repository: the web app (`web/`), the server
(`worker/`), the shared protocol (`shared/`) and the command line (`cli/`),
as on `main` and at https://cha7.pages.dev. Self-hosted instances run the
same code; only the newest version is supported.

Especially welcome: anything that lets someone read or change messages, files
or keys they shouldn't, pretend to be someone else, get around invites,
blocks or the app lock, or makes the server learn more than the
[white paper](WHITEPAPER.md) says it does.

## Known limits

These are documented and not vulnerabilities by themselves (but a way to make
them worse than described is):

- the server sees who writes to whom, when, sizes and IP addresses;
- forward secrecy per day (about 40 days), no recovery after a key theft,
  no deniability, no post-quantum key exchange;
- the app's code comes from the server (it is a web app);
- a [passkey backup](DOCS.md#limits-passkey-backup) (opt-in) is as strong as
  the Apple, Google or 1Password account that holds the passkey: whoever
  gets into it can restore the cha7 account. The server keeps only
  ciphertext but sees that a backup exists, its size and a restore's IP
  address; it can withhold it or hand out an older copy. Removing a
  passkey doesn't change the account key, so a wrap someone kept still
  opens with that passkey;
- a flood of requests can use up a free-plan instance's daily quota.

Details: [white paper § 8](WHITEPAPER.md#8-honest-limits) and
[DOCS › Known limits](DOCS.md#known-limits).
