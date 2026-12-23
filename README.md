# Color Guess Game

Read a hex code and pick its colour: from four swatches, from six close
shades, or at Expert on a full colour wheel. Play alone or with up to seven
friends on other devices. Every game has a seed that can be copied and played
again, ends with an instant replay that can be shared, and can go on a
leaderboard.

Live at <https://colorguessr.uwuapps.org>. A PWA: once opened, it plays
offline.

## What runs where

| Part | Runs on |
| --- | --- |
| `main-site/`, the PWA and its API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `colorguessr_*` tables | The shared uwuapps Supabase project |
| Multiplayer | Browser to browser over WebRTC. PeerJS's public broker introduces the devices. When they cannot reach each other directly, the guest retries through Cloudflare's TURN relay, with short-lived credentials from `main-site/api/turn.js` |
| Relay credentials | Cloudflare Realtime TURN, key `CF_TURN_KEY_ID` |

There is nothing on the VPS.

**Privacy.** PeerJS's broker sees both devices' IP addresses while it pairs
them. When the relay is used, Cloudflare also sees both IP addresses and how
much traffic passes, never the game: the data channel is DTLS encrypted end
to end.

## Layout

```text
README.md
docs/            the specs this is built to
migrations/      SQL to run in the Supabase SQL editor, in number order
scripts/         pre-deploy checks and the game tests
main-site/       the site Vercel deploys, including api/
```

`docs/` holds the specs this is built to: `uwuapps-theme.md`,
`uwuapps-retrofit-time-mode.md`, `update-bar-spec.md`, `STUN-p2p-spec.md` and
`CFTURN-p2p-spec.md`, the relay fallback on top of the STUN one, and
`liquid-glass-spec.md`, how the liquid glass works.
`main-site/README.md` covers the app itself.

## Migrations

SQL for the shared uwuapps Supabase project. Paste each file into the SQL
editor and run it once, in number order. Each is safe to run again.

**Never edit a file once it has been run.** Every change is a new file with
the next number.

| File | What it does |
| --- | --- |
| `001_colorguessr_schema.sql` | The `colorguessr_` tables (games, tickets, leaderboard, replays, rate limits), the best and total leaderboard views, and the start, join, finish, submit, save replay and prune functions. |
| `002_uwugames_matchmaking.sql` | The matchmaking queue shared by every uwugames app (`uwugames_matchmaking` and its functions). Shared and safe to run again; already applied if another app ran it. |
| `003_colorguessr_match_skill.sql` | `colorguessr_match_skill(client_key)`, the percentile used to pair players by skill. Without it, everyone is unrated. |

Every table has row level security on with no policies. Only the service role
key, used by the Vercel functions, can read or write.

## First setup

1. Run `migrations/001_colorguessr_schema.sql` in the Supabase SQL editor of
   the shared uwuapps project.
2. On the Vercel project (root directory `main-site`), set the variables in
   `main-site/.env.example`: `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`, and
   for the relay `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` (a key made under
   **Realtime > TURN Server** in the Cloudflare dashboard; best as team-level
   shared variables linked to each project).
3. Add the relay's rate limit: in the Vercel project, **Firewall > Configure >
   New rule**. If Request Path equals `/api/turn`, then Rate Limit, keyed by
   IP, 30 requests per 60 seconds, action Deny (429). This is the relay's cost
   guard, and is set by hand: it is not in `vercel.json`.
4. Add the domain `colorguessr.uwuapps.org` to the Vercel project.
5. Deploy.

Without the Supabase variables the site still works in full; the API answers
`not_configured`, every game says it is not scored, and shared replays use
the long links that need no server. Without the Cloudflare ones, `/api/turn`
answers 503 and multiplayer stays STUN only, exactly as before the relay.

## The relay: cost and emergency stop

Cloudflare bills relayed data sent to clients: the first 1,000 GB a month is
free, then $0.05 per GB. Only games whose direct path failed use it, at about
80 MB per relayed guest-hour (a game can have up to seven relayed guests).
Watch usage under **Realtime** in the Cloudflare dashboard. To switch the
relay off, fastest first:

1. Delete or regenerate the TURN key in the Cloudflare dashboard. Immediate.
   To turn it back on, make a new key, update `CF_TURN_KEY_ID` and
   `CF_TURN_API_TOKEN` in Vercel, and redeploy.
2. Set `TURN_DISABLED` to any value in Vercel and redeploy. Keeps the key.
   Remove it and redeploy to turn the relay back on.

Either way games fall back to STUN only. Credentials already handed out keep
working until their 4 hour TTL ends, unless the key is deleted.

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks, from the repo root, with Node 20 or later and nothing to
   install:

```text
node scripts/check-sw.mjs          # the worker only activates when asked
node scripts/check-precache.mjs    # everything the app loads works offline
node scripts/check-theme.mjs       # pre-paint script matches js/theme.js
node scripts/check-turn.mjs        # no TURN URL or credential in the site
node scripts/test-game.mjs         # seeds, questions, scoring, links, API checks
node scripts/test-match.mjs        # /api/match input checks
node scripts/test-chat.mjs         # chat filter, rate limit, relay, removal list
node scripts/test-resume.mjs       # reopening an online match after a reload
```

**If you change `js/seed.js`, `js/color.js`, `js/quiz.js`, `js/score.js` or
`js/record.js`,** seeds, scores and replay links from the old build stop
meaning the same thing: the API rebuilds every game with the code it has now,
and a kept replay would play back differently. Change them only when that is
acceptable.

## Live chat

Every network game (hosted parties and online matches, in the lobby and while
playing) has a chat button. It is peer to peer only: lines travel over the
game's own connection, relayed by the host, and are never sent to or stored on
a server. They are gone when the game ends. Text is up to 140 characters,
cleaned by the host with the GFTV word filter (`js/chat-core.js`, the same file
in every uwugames app), with one-tap quick reactions. The host allows 3
messages per 5 seconds per player. Each player can mute another on their own
device, and turn chat off for the whole device in Settings (the host still
relays for the others). The host can remove a player (a confirm first): the
player is told, their seat is freed and they are refused by peer id and by
their seat key until the session ends. Kicks also use a hidden random
per-browser id so a reload doesn't get round them; the id isn't the
leaderboard key and never leaves the game connection. `js/chat.js` is the panel,
`js/chat-relay.js` the host's relay logic.

## Online matches

"Find a match" on the multiplayer screen pairs a player with strangers who are
searching too, then plays over the usual peer to peer pairing (STUN, then the
Cloudflare relay). The player picks a match size from 2 to 8; only players who
picked the same size are matched. `/api/match` keeps one queue shared by every
uwugames app (migration 002), polled about every two seconds.

- **Skill.** Each search carries a percentile from 0 to 1 worked out on the
  server by `colorguessr_match_skill` (migration 003): the mean of this
  browser's best three leaderboard scores, ranked among every browser's, found
  through the ticket that each leaderboard row came from. No history is
  unrated and counts as 0.5. The browser never sends a skill.
- **Widening.** Matches start within 0.1 of a player's skill and widen until,
  after 30 seconds, anyone matches.
- **Host.** The longest waiting player hosts, under the code the server gave
  out, and their options (difficulty, questions) apply; the others see them on
  the "Online match" screen. The game starts when the match is full, or after
  30 seconds with at least two players. Games are ranked as usual.
- **Migrations.** Run `002_uwugames_matchmaking.sql` and
  `003_colorguessr_match_skill.sql`, in order.
- **Rate limit (manual).** Add a Vercel Firewall rule for `/api/match`, keyed
  by IP, 120 requests per 60 seconds, action Deny.

**Reload.** The match (role, code, size, host settings) is kept in `sessionStorage`
(`colorguessr.onlineMatch`) for 15 minutes or until the player leaves. After a reload
the host reopens the same code as an ordinary party (started by hand, personal host
code untouched) and guests rejoin it with the same 2 second retry. No new search.
