# Federation card and server directory (plan, 15.12.26)

Parts 1 and 2 are built (15.12.26, with federation step 0; not deployed yet). Part 3 (the
Federation card) is built with federation step 1 (15.12.26, not deployed; DOCS.md, "Federation").
As built: "connected" comes from a signed `GET /api/peer` on add and on "Check now", not from
every opening of the card; "built N days before yours" is shown as the build day. Part 4 (the
public list) is not approved for building. No other server was called.

**Built, and where it differs from this plan:**
- Part 1 as planned: `/version.json` is `{"build","v","built"}` (`shared/src/version.ts`,
  `web/vite.config.ts`). The update check looks at `build` only. The landing page's file stays
  `{"build":"static-site"}`.
- Part 2, `GET /api/instance?n=<value>` (`worker/src/instance.ts`): answered by the Worker, no
  Durable Object, no rows. It returns `{ v, key, n, sig }`.
  - **`listed` is left out.** It is the switch of the opt-in public list (part 4): it needs an
    admin setting, so a Durable Object read on every call (or a copy kept somewhere), and
    nothing reads it before the list exists. It comes with part 4b. The signature therefore
    covers `cha7-instance-v1 | origin | key | v | n` (no `listed`); adding the field later is a
    new context string, not a silent change.
  - `n` may be empty (an empty value is signed): the monthly re-check of part 4 can do without.
- The key: Ed25519, seed = HKDF-SHA256(`CERT_KEY`, label `cha7-server-key-v1`), derived once
  per running instance and kept in memory. The CPU question at the end of this plan: one
  derivation is an HKDF and two key imports, done once; a request after that is one signature.
  Not measured on Cloudflare itself.
- Details: DOCS.md, "The server's key", "Membership certificate", "`GET /api/instance`".

- Code facts: read from the repo on 15.12.26 (`web/vite.config.ts` `versionFile`,
  `shared/src/protocol.ts` `PROTOCOL_VERSION = 5`, `worker/src/registry.ts` `checkSigned`,
  `scripts/update-cha7.yml`, `web/public/_headers`).
- Cloudflare and GitHub facts: from memory of their docs and from docs/plans/deploy-button.md.
  The ones this plan leans on are listed again under "To check before building".
- Counts for 10, 100 and 1,000 servers: arithmetic, not measured.

## Short answer

- **Do not build "all servers ping each other".** It costs the most, needs a list of all servers
  anyway, and tells every server about every other one.
- **Do not run a directory service on your Cloudflare account.** It is an open endpoint on the
  100,000 requests a day you share with cha7, vupis and the rest. One flood stops them all.
- **Build the card for the servers an admin has added** (the "trusted servers" of the Federation
  item, at most 10). Online, version, connected or not. Read from a static file, so it costs the
  other server nothing.
- **A public list is opt-in and lives on GitHub,** not on Cloudflare. A GitHub Action checks who
  is online. Cloudflare cost for everyone: about zero. Build it only when there are servers to
  list.
- **Adoption: read it from GitHub's clone numbers.** Every button copy clones `t0ma5/cha7` once a
  week (the "Update cha7" workflow). No new code, no instance says anything.
- New work now: about 1 to 1.5 hours. The rest rides on federation step 0 and step 1.

## Goal

The idea as given: all instances ping each other; Settings > Admin gets a Federation card with
the servers that are online and whether I am connected to each; a way to see adoption and
deployments.

What stays:
- the Federation card in Settings > Admin;
- online or not, version, connected or not, per server;
- a way for you to see how many servers exist.

What changed, and why:

| The idea | This plan | Why |
|---|---|---|
| All instances ping each other | No pings. A server is looked at only when an admin opens the card | All-to-all grows with N x N. At 1,000 servers and one ping an hour it is 24% of each server's daily requests and rows, for nothing a member sees |
| A ping is a call to the other server's code | The card reads the other server's static `/version.json` | Static files are free and do not count toward the 100,000. The other server's Worker never runs |
| The card lists all servers | The card lists my trusted servers first. Public servers are a second, optional part | Federation is for friends on their own server. Their admin tells me the address. A list of strangers' servers is of little use for that |
| Every instance is on the list | Nobody is on a list unless its admin turns it on. Default off | cha7 servers are private and invite-only. An address on a public list is a target: scanners, blockers, and floods against that owner's shared free plan |
| Servers find each other by themselves | A list file in a GitHub repo, added to by pull request | Finding needs one shared place. A place on your Cloudflare account costs your quota and can be flooded. GitHub costs nothing and has a human gate |
| Adoption seen in the app | Adoption read from GitHub (clones, stars) plus the size of the opt-in list | Counting inside the app means every instance reports to you. In a privacy app that is the wrong default, and opt-in reports undercount anyway |

Plainly: "see adoption" and "federate with friends" are two goals. The ping idea ties them
together and pays for both on every server, every day. Apart, each is nearly free.

## Options compared

Per server and day unless said. Fn = Workers requests (limit 100,000, shared per account).
W = Durable Object rows written (limit 100,000, shared). "In" = caused by others.

### A. All-to-all pings (the idea as given)
- Each server calls every other one. Needs the full address list first, so it needs B, C or D
  as well.
- To be "online" in a useful sense: at least once an hour. Last-seen stored per peer: 1 row each.
- A Worker makes at most 50 outgoing calls per run on Free. 999 peers = 20 timed runs per round.
- Something must start each round: a cron trigger (Free has few per account, shared by all your
  projects) or a Durable Object alarm (1 DO request and 1 row per run).

| Servers | Once a day: Fn in | W | Once an hour: Fn in | W | Calls a day, all servers together (hourly) |
|---|---|---|---|---|---|
| 10 | 9 | 9 | 216 | 216 | 2,160 |
| 100 | 99 | 99 | 2,376 | 2,376 | 237,600 |
| 1,000 | 999 | 999 | 23,976 | 23,976 | 23,976,000 |

- Plus the timed runs: 1, 2 or 20 per round, and 1 row each for the alarm.
- Pinging the static file instead takes "Fn in" to 0. The rows, the timed runs and the need for
  a full list stay.
- Privacy: every server learns every other server's address and when it is up.
- Abuse: a hostile server can call 1,000 others as often as it likes. Each call is 1 of the
  target's 100,000.
- Verdict: **no.**

### B. A central directory on the cha7 project's Cloudflare account
- Each server says hello once a day. The directory answers the list.

| Servers | Your account: Fn | DO requests | W | Each server: timed runs | W |
|---|---|---|---|---|---|
| 10 | 10 + reads | 10 | 10 | 1 | 1 |
| 100 | 100 + reads | 100 | 100 | 1 | 1 |
| 1,000 | 1,000 + reads | 1,000 | 1,000 | 1 | 1 |

- Reads: 1 Fn on your account each time any admin opens the card.
- Honest use is small: 1% of your limits at 1,000 servers.
- **The problem is not honest use.** It is an open POST endpoint, known to every copy of the
  code, on the account whose limit is shared by all your sites. A signature is checked after
  the request is counted. 100,000 junk calls and Functions stop on cha7, vupis and the rest
  until midnight UTC. The 04.12.26 flood did 17,802 in an hour without trying.
- A rate-limiting rule needs an own domain and only slows a loop (see the README, "Honest Free
  limits").
- You would hold a live record of when each private server was up. One more thing to be asked for.
- Every server gets a daily timed job that calls home. That is a phone-home.
- Verdict: **no.**

### C. Trusted servers only, looked at when the card opens
- No list of everybody. My server knows the at most 10 servers my admin added.
- Opening the card: my Worker reads `/version.json` of each (static, free for them).

| Servers in the world | My server, per card open | Each friend server | W |
|---|---|---|---|
| 10 | 1 Fn, 1 DO request, up to 10 outgoing calls | 0 Fn | 0 |
| 100 | the same | 0 | 0 |
| 1,000 | the same | 0 | 0 |

- Does not grow with N. Nothing runs when nobody looks.
- Shows no adoption. Does not help find a server I don't know.
- Verdict: **yes, this is the card.**

### D. A public list on GitHub, opt-in
- A small public repo (say `t0ma5/cha7-servers`): `servers.json` (who is listed) and
  `status.json` (who answered, which version).
- An admin who wants to be listed turns it on in the card and opens a pull request. You merge.
- A GitHub Action reads each listed server's static `/version.json` once a day and writes
  `status.json`.
- An admin's card reads the two files from GitHub through its own Worker.

| Servers listed | Each listed server: Fn a day | Your Cloudflare account | W anywhere | GitHub Action a day |
|---|---|---|---|---|
| 10 | 0, plus 1 a month (re-check) | 0 | 0 | seconds |
| 100 | the same | 0 | 0 | under a minute |
| 1,000 | the same | 0 | 0 | a few minutes, free on a public repo |

- Reader: the same 1 Fn as in C, with 2 more outgoing calls.
- Spam gate: a GitHub account, an automatic check, and your merge.
- The cost that is left is your time: one look per pull request.
- Privacy: only what a listed admin chose to publish. But git history keeps it for good.
- Verdict: **yes, later, and only opt-in.**

### E. A list file shipped inside cha7 itself
- `web/public/servers.json` in the main repo; every copy gets it with its weekly update.
- Zero requests. But every new listing is a commit to `main` and an update pull request in
  every copy, and "online" cannot be shipped that way.
- Verdict: no. D does the same without the noise.

### F. Gossip: trusted servers pass on the servers they trust
- No central place. But it publishes who trusts whom: the contact graph of servers.
- With "at most 10" it finds almost nobody anyway.
- Verdict: **no**, for the privacy reason alone.

### G. No directory, no card
- The README plan as it stands: add by address and fingerprint.
- Cost 0. An admin cannot see whether a friend server is up or behind.
- Verdict: C adds what is missing for a few hours.

### H. Cloudflare's own tools
- The button gives the author no numbers (to check, see the end).
- KV, D1 or Analytics Engine on your account are B with other storage: the same open endpoint.
- Verdict: nothing here.

### Adoption without any server talking

| Way | What it tells | Cost | Privacy |
|---|---|---|---|
| GitHub > Insights > Traffic > Clones | Each button copy clones `t0ma5/cha7` every Monday (`update-cha7.yml`). Clones in a week is about the number of copies whose workflow still runs, plus people cloning by hand | 0 h. GitHub keeps 14 days: note the number monthly, or a small Action saves it (1 to 1.5 h) | Nothing new. GitHub sees the clone already |
| Stars, forks | Interest, not servers. A button copy is a new private repo, not a fork | 0 | none |
| The opt-in list (D) | Servers whose admins want to be seen. A floor, not the total | part of D | chosen by each admin |
| A "who runs cha7" Discussion on GitHub | People saying hello in their own words | 0 | chosen |
| A hello from the deploy script to you | A count of deploys | 2 to 3 h, and an open endpoint on your account | **Bad.** A build that reports home, in a messenger sold on privacy. Default on is a breach of trust; default off counts almost nobody |

- Recommended: the first three. Not the last.
- You will not get an exact count. A private server that tells nobody is working as designed.

## Recommended design

Four parts. Each stands alone.

### 1. `/version.json` says which protocol the server speaks (static, free)
- Today: `{"build":"<hash>"}`, written by the build, `Cache-Control: no-store`.
- New: `{"build":"<hash>","v":5,"built":"2026-12-15"}`.
  - `v` = `PROTOCOL_VERSION` from `shared/src/protocol.ts`, read by the build, never typed twice.
  - `built` = the UTC day of the build. Day only.
- The app's update check reads only `build`. Nothing else changes for it.
- Why static and not `/api/instance`: a static file costs the server nothing, however often it
  is read, by whoever. A flood of it is free.
- It is not signed and does not need to be. It says nothing a visitor to the address could not
  already see by loading the app.
- One hosting mode means the app and the server go out in one deploy, so the file's `v` is the
  server's `v`. During the live move period this holds for Worker-mode servers only.

### 2. `/api/instance` (federation step 0), with two small additions
- Already planned: the server's public signing key (derived from `CERT_KEY`) and the protocol
  version.
- Answered by the Worker itself, not by a Durable Object: the key comes from `env.CERT_KEY`.
  Cost: 1 Fn, 0 DO requests, 0 rows. The same as any junk `/api/...` path costs today.
- Answer: `{ "v": 5, "key": "<public key>", "listed": false, "n": "<echo>", "sig": "<signature>" }`.
  - `GET /api/instance?n=<up to 32 characters>`: the caller's random value.
  - `sig` = the server key's signature over `cha7-instance | <the server's own origin> | key | v | listed | n`.
    It proves that whoever answers at this address holds the key, now. Without `n` an old
    answer could be replayed.
  - `listed` = the admin's "show this server on the public list" switch (part 4). Default false.
- Never in it: a name, the admin, member counts, activity, uptime, the trusted servers, or
  whether a given server is trusted. "Do you trust key X?" asked by anyone would publish the
  graph of servers.
- Who calls it: an admin's server once when a server is added (fingerprint check); the list's
  check on a pull request and once a month. Nobody on a timer inside cha7.

### 3. The Federation card (Settings > Admin), with federation step 1
- **This server:** address, fingerprint (to read out to another admin), protocol version, build
  day. "Copy address and fingerprint."
- **Trusted servers** (at most 10, from the README plan). Per row:
  - address and short fingerprint;
  - **online:** `/version.json` answered just now, or "no answer";
  - **version:** "same as yours", "protocol 4, yours is 5: they are 1 behind", or "protocol 6,
    yours is 5: you are 1 behind", and "built 12 days before yours";
  - **connection:** "added, not confirmed" / "connected" / "paused" / "they removed you" /
    "protocol differs, sends are held";
  - pause, remove, "check now".
- How it is filled:
  - opening the card sends one signed admin action (`federation`, through `checkSigned`, like
    `usage`). The registry gives the trusted list; the Worker reads each server's
    `/version.json` at the same time (at most 10 outgoing calls of the 50 allowed);
  - `https` only, that one path, no redirects followed, 3 seconds, at most 1 KB, strict parse;
  - the result goes to the admin's app and is kept there. **No row is written.** No timer, no
    alarm, no cron. Refresh at most once a minute (the button waits);
  - **"connected" is not asked on card open.** It is learned from real traffic: the signed
    server-to-server call when a server is added, "check now" (1 Fn and 1 DO request on the
    friend, by hand only), and every forward that the friend accepts or refuses. It changes
    only when it changes: a handful of rows a year.
- Only the admin sees the card. Members see nothing of it.

### 4. The public list (opt-in, on GitHub), only when there are servers to list
- **Listing my server:**
  1. Card > "Show this server on the public list". A warning first (below). One config row
     written, once. `/api/instance` then says `listed: true`.
  2. The card shows one line to copy: `{"a":"https://chat.example.org","key":"<public key>"}`.
  3. The admin adds it to `servers.json` in the list repo by pull request (a form does the edit).
  4. A check Action calls `/api/instance?n=<random>` once: the key matches, the signature
     holds, `listed` is true, the address is `https` and not already there. Green or red.
  5. You merge. One pull request, one server.
- **Nobody can list a server that did not ask:** the check needs `listed: true` from the server
  itself.
- **Leaving:** switch it off in the card. The monthly re-check sees `listed: false` and removes
  the entry; or a pull request does it at once. A server with no answer for 30 days is removed
  too. Git history still shows it was there.
- **Online and version:** a daily Action reads each listed `/version.json` (free for the
  server) and writes `status.json`: address, answered or not, `v`, `built`, day checked. It
  commits only when something changed.
- **In the card, "Public servers":** off until the admin presses "Show public servers". Then
  the same admin action also reads `servers.json` and `status.json` from the list repo's
  GitHub Pages address (a constant in the code). Per row: address, online as of the last
  check, version against mine, and "connected" / "not connected" (worked out on my side by
  comparing keys with my trusted list). "Add" opens the normal add flow.
  - My server never calls a listed server. Strangers' servers learn nothing about mine.
  - GitHub sees a Cloudflare address, not the admin's.
  - If GitHub does not answer, the card shows the trusted servers and one line saying so.
- **The cheap first version:** a link in the card to the list's page on GitHub. 0.5 h instead
  of 3 to 4. Enough until the list has more than about 10 entries.
- **Being listed gives no access.** Both admins must add each other and compare fingerprints.
  The list finds a server; it never vouches for it. The fingerprint in the list is not a
  reason to skip the comparison: that would make the list repo a root of trust.

### What each server reveals

| Server | To whom | What |
|---|---|---|
| Any cha7 server (today) | anyone who knows the address | that it is cha7, and the build hash |
| Any, after part 1 | the same | plus the protocol version and the build day |
| Any, after part 2 | the same | plus the server's public key and "listed: no" |
| A trusted pair | each other | that the other is up, and its version. No members, no counts. (Forwarding itself shows more: see the README, "my server learns which remote people my members write to") |
| A listed server | everyone, for good | address, key, version, build day, online once a day, the day it joined the list |
| Never, anywhere | | member names or keys, member counts, message counts, IP addresses, who trusts whom |

- No "number of members" field, not even optional or rounded. It is the number most wanted for
  adoption and the one a private server must not publish.

## Abuse and privacy

- **Fake servers on the list.** Each needs a real deployed Worker that answers with a valid
  signature, a GitHub account, and your merge. Cap the list at 500 entries; past that, rethink.
- **Listing someone else's server.** Refused by the check (`listed` must be true).
- **A hostile server flooding pings.** There is nothing to ping. `/version.json` is static and
  free. `/api/instance` costs the target 1 request and no Durable Object, like any `/api/` path
  already does. No new surface.
- **A hostile trusted server.** Covered by the README's limits per friend server. This plan
  adds no call it can make.
- **My Worker made to fetch things.** It fetches only addresses the admin typed, one fixed
  path, `https`, no redirects, 1 KB, 3 s. At most 12 outgoing calls per card open, behind an
  admin signature.
- **The warning before "Show this server on the public list":**
  - the address becomes public and stays in the list's history;
  - anyone can then send junk to it. On a `workers.dev` address nothing stops that; 100,000
    junk requests stop every Worker and Function on your Cloudflare account for the day;
  - recommended only with an own domain and a rate-limiting rule;
  - a listed address is easier to block by a network or a country.
- **Build day.** Shows when an admin last deployed. Small. Could be the week instead (open
  question).
- **GitHub as the one shared place.** It can take the list down. Then cards show trusted
  servers only and nothing else breaks. Federation never depends on the list.
- **The list is not vetted.** A listed server can run changed code. The card says so above the
  public rows.

## Cost table (the recommended design)

Per server and day. The number of servers in the world does not change any line.

| What | Fn | DO requests | Rows written | Rows read |
|---|---|---|---|---|
| Part 1, `/version.json` read by anyone | 0 | 0 | 0 | 0 |
| Part 2, `/api/instance` called once | 1 | 0 | 0 | 0 |
| Part 3, admin opens the card (mine) | 1 | 1 | 0 | about 12 |
| Part 3, a friend's card reads my static file | 0 | 0 | 0 | 0 |
| Part 3, "check now" (on the friend) | 1 | 1 | 0, or 1 if the state changed | a few |
| Part 4, listed: the daily status check | 0 | 0 | 0 | 0 |
| Part 4, listed: the monthly re-check | 1 a month | 0 | 0 | 0 |
| Part 4, switching "listed" on or off | 1 | 1 | 1 | a few |
| Your Cloudflare account, for the whole list | 0 | 0 | 0 | 0 |

A busy admin day (card opened 20 times, 3 "check now"): 23 Fn, 23 DO requests, 0 to 3 rows.
That is 0.02% of the daily limits.

Against the idea as given, at 1,000 servers:

| | All-to-all, hourly | This plan |
|---|---|---|
| Fn per server and day | 23,976 in, plus 480 timed runs | 0 to about 25, only when the admin looks |
| Rows written per server and day | about 24,000 | 0 |
| Grows with the number of servers | N x N | no |
| Your account | the same as any server | 0 |

## Effort (agent hours)

| Step | What | Hours |
|---|---|---|
| 1 | `v` and `built` in `/version.json`, a test, DOCS | 1 to 1.5 |
| 2 | In step 0's `/api/instance`: answered in the Worker, `n` and `sig`, `listed`; tests | 1 to 1.5 on top of step 0 |
| 3 | The card: this server, trusted rows with online, version and connection; the `federation` admin action; the fetch rules; tests; DOCS | 4 to 6 on top of step 1 (the trusted list and add/pause/remove are step 1's) |
| 4a | The list repo: `servers.json`, the pull request form, the check Action, the daily status Action, removal rules, its README | 4 to 6 |
| 4b | In cha7: the "listed" switch with the warning, the line to copy, a link to the list | 1.5 to 2 |
| 4c | "Public servers" rows inside the card | 3 to 4 |
| 5 | Adoption: look at GitHub's clone numbers by hand | 0 |
| 5b | An Action in `t0ma5/cha7` that saves the numbers monthly (needs a token that can read traffic) | 1 to 1.5 |
| | **Total** | **15.5 to 22.5**, of which 1 to 1.5 now |

## Order and dependencies

The README order: Deploy button (done), Update workflow (done), live move (done), step 0
(built 15.12.26, waits for its deploy), guest accounts, step 1 only when a real second admin
asks.

1. **Step 1** (`v` and `built`): built 15.12.26. Once deployed you can see any known server's
   version with one `curl.exe`, for free.
2. **Now: adoption by hand** (step 5). Nothing to build.
3. **Step 2** (`/api/instance` with `n` and `sig`): built 15.12.26 with federation step 0,
   without `listed` (see the top).
4. **With federation step 1: step 3.** Needs the trusted list, the signed server-to-server
   call and one hosting mode. No second admin, no card: there is nothing to show.
5. **Only when about 5 admins ask to be found: steps 4a and 4b.** Then 4c past about 10 entries.
   A directory of one or two servers is a page nobody opens.

Nothing here is needed for federation to work. If it is never built, federation loses nothing.

Versions and "no backwards compatibility":
- inside one server the rule holds: all clients update;
- between servers it cannot. `v` in `/version.json` is how each side sees the other is behind
  before a send fails, and the card says which admin has to update;
- the file's own shape may change with a protocol version. A reader that does not find `v` as a
  number says "unknown version", never an error.

## Open questions

For you:
- Is a public list wanted at all? This plan says: not until other admins ask. The card for
  trusted servers does not need it.
- Where does the list live: `t0ma5/cha7-servers` (recommended: listings stay out of cha7's
  history and out of every copy's update pull requests), or a folder in `t0ma5/cha7`?
- `built` as a day or as a week?
- "N versions behind" is exact for the protocol number. For builds there is no number, only the
  day. A release counter would give "3 releases behind", but someone has to raise it on every
  publish. Worth it?
- May a listed server carry a short name its admin types? This plan says no: one more thing to
  moderate.

To check before building:
- Requests for static files from another Worker's outgoing call are free for the target, as
  they are from browsers (deploy-button.md says static asset requests are free; check the
  Usage card after a test).
- A Worker fetching a `workers.dev` Worker on the same account (error 1042, already in the
  README). It matters for testing the card with two servers on one account.
- Whether a timed (cron) run counts toward the 100,000, and how many cron triggers Free allows
  per account. Only matters if someone argues for option A or B again.
- Whether GitHub counts each weekly clone from Actions in Traffic > Clones, and whether
  scheduled workflows in a private copy are switched off after 60 days without activity (they
  are in public repos). Both decide how good the clone number is.
- Whether Cloudflare shows the author of a Deploy button any count. Believed not.
- GitHub Pages or `raw.githubusercontent.com` for reading the list from a Worker: which one
  does not refuse Cloudflare's shared outgoing addresses.
- CPU time to derive the server's public key in the Worker on Free (10 ms a request). If it is
  close, keep the derived key in memory between requests.
