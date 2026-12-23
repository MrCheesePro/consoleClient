# CLAUDE.md

Guidance for working in this repo. Keep it current when structure or conventions change.

## What this is

A single-page web control panel for running Minecraft AFK bots via
[mineflayer](https://github.com/PrismarineJS/mineflayer). Node/Express backend + a
vanilla-JS SPA. UI views: **Accounts · Wall Bot · Console · Reports · Matches · Factions · Commands · Settings**. State lives in a
local SQLite file; bot chat/status stream to the browser over one WebSocket.

## Commands

```bash
npm install
npm start      # node server/index.js  -> http://localhost:3000
npm run dev    # same, with --watch auto-restart
npm test       # node --test (test/wallbot.test.js: chat parsing, triggers, verification)
```

There is no build step or bundler — `public/` is served as static files.

## Runtime layout

```
server/
  index.js          Express + session + HTTP server; upgrades WS on the session cookie
  api.js            REST: /api/accounts, /api/settings, /api/wall/*, /api/reports, /api/match/preview (behind requireAuth)
  auth/
    siteAuth.js     Panel unlock (shared APP_PASSWORD) + requireAuth middleware
    mcAuth.js       Microsoft device-code flow (prismarine-auth), warms token cache
  bots/
    BotManager.js   Owns all live bots, keyed `${userId}:${accountId}`; fans events to WS
    BotSession.js   One mineflayer bot: connect, reconnect, AFK behaviors, inventory
    WallBot.js      Wall-check reminders, chat triggers, player verification, raid alerts
  report.js         Public /r/:token report form → reports table + report Discord webhook
  db/db.js          better-sqlite3: schema (users/accounts/settings) + prepared queries
  ws/hub.js         WebSocket registry per user; routes inbound control msgs to BotManager
public/
  index.html        Static markup for all three panels + MSA modal
  app.js            SPA logic: fetch REST, drive WS, render accounts/console/settings
  ui.js             Layout only: section index switching, and the view-header sentences and
                    engine lantern, built by mirroring the hidden tile/rail elements app.js writes
  styles.css
data/                SQLite db + per-user MS token caches (gitignored)
```

## How auth actually works (important)

Despite the user-scoped DB schema, this runs in **single-user mode**:

- The whole panel is gated by one shared password, `APP_PASSWORD` (default
  `turtlegang`) in `server/auth/siteAuth.js`. There is no per-user registration.
- On login, the session is pinned to `DEFAULT_USER_ID = 'local'` (`db.js`). Every
  account, setting, and bot belongs to that fixed user.
- `users.email`/`password_hash` columns and `insertUser`/`getUserByEmail` exist for a
  possible future multi-user mode but are **not used** by the running app. Don't assume
  they're wired up.

There are two *Minecraft-account* auth types (separate from panel auth), chosen by the
"Offline/cracked accounts" toggle: `offline` (by username) and `microsoft`
(device-code OAuth; no MC password stored, tokens cached under `data/tokens/<userId>/`).

## Data flow conventions

- **REST is for CRUD** (accounts, settings). **WebSocket is for actions and live data**
  (connect/disconnect bots, sendChat, inventory buttons, and all console/status output).
  New realtime features go through `ws/hub.js` → `BotManager`, not REST.
- The Microsoft add-account flow is async: `POST /api/accounts` returns `202` immediately,
  then the device code and final `accountAdded` arrive over WS.
- Settings are a single flat row per user. Bool settings are stored as `0/1`; the client
  sends raw values and `api.js#normalizeSettingsPatch` coerces them. When adding a
  setting you must touch **all four**: the `settings` table in `db.js`, `SETTINGS_FIELDS`
  in `db.js`, the `BOOL_KEYS`/`INT_KEYS` sets in `api.js`, and a `data-setting`-tagged
  input in `index.html` (the client auto-wires any `[data-setting]` element).
- Every bot event carries `accountId`; `'all'` targets all of the user's bots.
- `consoleLine` carries a `kind` (`chat` | `whisper` | `system` | `error`) so the console can
  tell real server chat from the panel's own log output. Whispers are matched by regex on the
  line (`WHISPER_RE` in `BotSession.js`) rather than mineflayer's `whisper` event, which
  rarely fires on servers with custom `/msg` formats.
- Live numbers (ping, position, health, uptime) arrive as a `telemetry` event every 5s from
  `BotManager`, plus one frame when a socket opens. `BotSession.telemetry()` is the only place
  that reads them off the mineflayer instance; uptime comes from `connectedAt` (stamped at the
  first spawn) rather than `statusSince`, which resets on every auto-reconnect.
- Several people can have the panel open at once (one shared login). Anything a fresh tab
  needs is replayed in `hub.handleUpgrade`: status, telemetry, leaderboard, `wallState`,
  `onlineCount`, and `activity` (last 12 `[wall]` lines, buffered in `BotManager`). Saves are
  pushed to every tab: `PUT /api/settings` emits `settings` (tabs keep their unsent edits on
  top and never rewrite the focused field), and any non-GET `/api/accounts*` emits `accountsChanged`.
- The client measures its own socket latency with a `ping`/`pong` pair handled in `hub.js`.
- **Wall bot** state (`wallState`) streams over WS like `leaderboard` does — `hub.handleUpgrade`
  replays a snapshot on (re)connect. Inbound control messages: `wallStart`, `wallEnd`,
  `wallCheck`, `raidStart`, `raidStop`, `raidOutpostSet` (panel override of the outpost state; chat broadcasts keep driving it afterward, no Discord notice). But the stats **export/reset** and the **roster CRUD**
  live on REST (`/api/wall/*`) because they're file- and CRUD-shaped, not live data.
- `BotSession` takes an optional `onChat` callback that fires for every incoming chat line
  regardless of the `show_chat` display setting — that's how `WallBot` observes chat without
  forcing the console on. `BotManager` wires it when it constructs each session.
- Wall-bot player names are stored **lowercased** in `wall_stats` / `wall_players`
  (`normalizePlayer` in `WallBot.js`); compare lowercased or one player splits across two rows.
  But `_whisper` must reply with the name **as the server spelled it** (`state.displayNames`):
  the network's `/msg` matches case-sensitively, echoes `[me -> name]`, and silently drops a
  lowercased target.
- `display_name` (on `wall_stats` and `wall_players`) is the real-case name, **display only**: roster,
  leaderboard, check board/log, reminder `{player}`, report dropdown and `about`. Filled by `backfillDisplayNames` at startup (Mojang, by UUID when known), on
  panel add, and from the server's spelling on every DM. Never compare on it; `player` is the key.
- **Identity is the UUID**, `player` is just the last name seen. On every DM `handleChat` resolves
  the sender's UUID (tab list, else Mojang API, cached 24h) and `linkPlayerUuid` (`db.js`) renames
  their `wall_stats`/`wall_players` rows to the current name, parking anyone else's row on that
  name as `~<uuid>`. Rows with `uuid = ''` (panel adds, pre-UUID data) are adopted on first DM.
  Skipped entirely when the bot's own UUID isn't v4 (offline-mode server: names are identity).
- `wall_board_sort` (`total`|`walls`|`raid`) orders the **Post to Discord** check board
  (`postCheckBoard`, WS `wallBoardPost`). Discord-only, monospace table, top 25. Webhook:
  `check_board_discord_webhook` whenever non-empty (no toggle), else the check log one when
  `check_to_discord` is on, else the wall webhook.
- `wall_chat_pattern` selects how chat is parsed: the names `dm` (default when blank) and `chat`
  resolve to `DM_CHAT_PATTERN` / `PUBLIC_CHAT_PATTERN` in `WallBot.js`, anything else is used as a
  regex. Group 1 must capture the player, group 2 the message. DM mode is the default so a trigger
  requires a deliberate whisper rather than any word said in public chat.
- **Commands view** lists every whisper the bot answers, one `textarea[data-setting]` per command, one
  variation per line (commas still work). Check/weewoo triggers (`wall_trigger`, `raid_outpost_trigger`,
  `raid_trigger`, `raid_off_trigger`) match a whole word anywhere via `compileTriggers`; the `cmd_*`
  settings (`COMMAND_DEFAULTS` in `db.js`: verify, report, find me, tax, paid, pending, unpaid, confirm,
  deny) must **start** the whisper via `matchCommand`, which returns the arguments. Blank = command off;
  a missing key (`undefined`) falls back to the default. Those settings are edited only there: a
  single-line `<input>` would strip the newlines.
- The bot's outgoing whispers render as `[me -> player]`, the mirror of the `[player -> me]` DM
  pattern, so they can't parse as inbound and loop. Don't "improve" that regex to match both
  directions.
- Self-verification is two steps: `verify <wall_verify_password>` issues a 6-digit code with a
  15-minute TTL (`CODE_TTL_MS`), then `verify <code>` confirms. `_handleVerify` checks the pending
  code **before** the password, so a password that happens to be six digits still can't be read as
  a code. Codes live in memory (`pendingCodes`), keyed by player, so a restart drops them.
- A **blank password closes** self-verification rather than opening it — `_handleVerify` fails shut
  on purpose, so don't "fix" the empty case by letting it through. Wrong guesses are rate-limited
  per player and never logged verbatim.
- Quiet hours (`isQuietHours`) read the **Node process's local clock** via `getHours()`. Set `TZ`
  in `.env` to control it; a VPS defaults to UTC. Don't hard-code a zone into the comparison.
- Quiet hours suppress reminders **and** refuse in-game check triggers. `manualCheck` (the panel
  button) is an intentional override, and raid triggers are intentionally never gated.
- Leaving the quiet window sets `quietEndedAt`, and `{minutes}` measures from
  `max(lastCheckAt, quietEndedAt)`. `lastCheckAt` is deliberately **not** reset — it is the real
  record the panel and rail display, so don't "simplify" this by overwriting it.
- **`lastCheckAt` and `lastReminderAt` are separate on purpose.** The first only moves when someone
  actually checks and is the basis for `{minutes}`; the second only paces how often the bot repeats
  itself. Collapsing them (as an earlier version did) makes every reminder report the interval
  instead of the real elapsed time, and corrupts the persisted last-check timestamp that the panel
  and rail display. Only `lastCheckAt` is persisted.
- `WallBot#_send` takes `{ channel: 'wall' | 'raid' | 'check', embed }`. Each channel prefers its
  own webhook and **falls back to the wall webhook** when its toggle is off or its URL is blank —
  a message must never vanish because a field was left empty. With an `embed` the post is
  `{embeds:[…]}`; the caller's object *is* the embed, so `author`/`fields`/`footer` pass straight
  through and only `timestamp` is forced. No `embed` means a plain `{content}` post, so the embed
  is never load-bearing.
- **Role pings** (`discord_ping_role`, `ping_weewoo`, `ping_raid_outpost`): embeds can't ping, so
  `_postDiscord` puts `<@&id>` in `content` with `allowed_mentions: { roles: [id] }` — that post can
  ping that role and nothing else. Only the *first* weewoo post pings, never the repeats.
  `parseRoleId` accepts a bare ID or a copied `<@&id>`; anything else means no ping.
- `parseLeaderboard` (`BotManager.js`) must stay tolerant: leading `[server]` tags are skipped and
  the score label is any word before `Points`, so `/f top` ("Faction Points") and `/f base`
  ("Base Points") both parse. Pinning it to one wording is what silently broke it before — the
  regression cases in `test/wallbot.test.js` carry verbatim server output.
- `WallBot#postLeaderboard` is **Discord-only** on purpose, and edits one live message (see Live Discord messages). Never route the board through `_send`;
  ten lines into Minecraft chat is a spam mute.
- `wall_stats` splits `checks` (wall) from `raid_checks` (**Raid Outpost** checks). A wall check
  moves only `checks`/`last_check`/`lastCheckAt`; a raid check moves only `raid_checks`/
  `last_raid_check`/`lastRaidCheckAt`; `walls raid` in one message moves both. `last_raid_check` is
  separate so `lastWallChecker` stays wall-only. The leaderboard and `{checks}` rank on `checks`.
  Trigger words: walls = `wall_trigger` (`walls, check`), outpost = `raid_outpost_trigger` (`raid`), the
  raid *alarm* = `raid_trigger` (`weewoo`) — keep "raid" out of the alarm or every outpost check
  sounds it. Raid output prefers `raid_discord_webhook`
  when `raid_to_discord` is on **and** the URL is non-empty, otherwise it falls back to the wall
  webhook — an alert should never silently go nowhere because a field was left blank.
- **Raid Outpost** state (`raidOutpostState`, persisted in `wall_state` so a 12h hold survives a
  restart) is driven by server broadcasts, matched in `_handleRaidOutpost` *before* `parseChatLine`:
  our faction's claim → `CLAIMED_GRACE`, "unavailable for 1 HOUR" → `COOLDOWN`, "A RAID OUTPOST HAS
  STARTED" → `ACTIVE_CHECKING`, our 12h loss or anyone else's claim → `IDLE`. A cooldown heard while
  `IDLE` with no known holder is assumed ours (the claim was missed while offline). Blank
  `raid_outpost_faction` keeps it all inert. It never touches the wall loop or wall counters. Only
  ownership changes (we claimed it, someone took it from us, our 12h hold ended) are announced, and
  only to Discord (`_raidOutpostNotice`). Those notices use the `raid_outpost` channel:
  `raid_outpost_discord_webhook` whenever it is non-empty (no toggle), else the wall webhook.
  Outpost *reminders* go to the wall channel with the wall reminders — the server already says them in game.
- Reminder modes in `_tick`: `grace_period` and quiet hours both pause walls (leaving either
  restarts the wall count via `quietEndedAt`). Outpost live + not paused → raid line then wall line, as two chat messages, whenever
  either side is due; paused + outpost live → raid line only (still sent in-game and to Discord);
  otherwise the plain wall reminder. Walls and outpost pace on separate clocks
  (`lastReminderAt` / `lastRaidReminderAt`) so one never suppresses the other.
- `WallBot#_send` splits its text on newlines and sends **one chat message per line** (spaced by
  the outbound queue). `wall_reminder_message` is a template run through `fillPlaceholders`
  (`{minutes}`, `{total}`, `{player}`); unknown placeholders are left as-is. Nothing is appended
  to the template — if you add a detail, add a placeholder rather than concatenating onto it.
- **Reports**: whispering `report` gets a one-time `PUBLIC_URL/r/<token>` link (30 min, 3 per
  player per hour). `/r` is mounted **outside** `requireAuth` on purpose. A submission is saved to the
  `reports` table first (its `id` is the ticket number, sender included) and streamed to the panel as
  `reportFiled`; the Discord post (`reportEmbed`, one embed; `kind` is `report` (brown) or `praise` (green)) carries the ticket number and the sender **only if the reporter picked
  "Show my name"** on the form (`reports.anonymous`, default 1; anything but `identity=named` stays
  anonymous) — keep that split.
  "Who is this about?" is a dropdown of **verified** `wall_players` (minus the reporter); the POST
  re-checks the pick against that list and blanks anything else.
  The panel lists them via `GET /api/reports` in its own **Reports** view (tickets are native
  `<details>`). `reports_enabled` (default on) is the panel off switch: off, the bot refuses `report`
  **and** `POST /r/:token` refuses links already handed out.
  `reports_verified_only` (default on) gates `report` on verification on its own, ignoring
  `wall_require_verified`. `report_discord_webhook` **does not fall back** to the
  wall webhook (unlike every other channel): blank means reports are off, because a complaint in the
  faction-wide channel is worse than none. Posts set `allowed_mentions: { parse: [] }`.
- **Ban feed**: any wall-bot chat line matching `SHIVA_RE` (`[SHIVA] A player was banned`) schedules
  `_syncBans` at 15s, retrying at 60s/180s until a new row shows up; `_tick` also syncs every 10 min
  (`BAN_POLL_MS`). The page (`BANS_URL`, cosmicreborn.com/punishments/bans) lists only the 20 newest
  bans (one row per player, so a re-ban replaces the old row) and drops lifted ones, so a row leaving
  the page proves nothing. `wall_state.posted_bans` is the **ledger** of bans known active: `diffBans`
  posts every page row not in it (oldest first), and ledger bans off the page are checked on the
  player's lookup page (`banStatus`, up to `BAN_LOOKUPS_PER_SYNC` per sync, longest-unchecked first):
  `Unbanned` posts an unban (green), `Expired` drops it, still active stays tracked. Bans past their
  end or older than 90 days leave the ledger silently. Never post an unban from the bans page alone. `posted_bans = ''` means never synced: the backlog is recorded quietly
  and only the last 10 min post. One embed per event to `ban_discord_webhook`. Blank webhook = off,
  no fallback. Every page read goes through `fetchBanPage`, which sends `COSMIC_BANS_COOKIE` (browser
  session incl. `cf_clearance`) and `COSMIC_BANS_USER_AGENT`, keeps `CSRF-TOKEN` current from `Set-Cookie`,
  and throws `code: 'challenge'` on Cloudflare (logged once per streak). Never add challenge solving or
  evasion, and never call `POST /punishments/reveal` automatically (the server logs reveals). Cloudflare
  rejects the server even with good cookies, so with `BAN_INGEST_TOKEN` set the server stops polling and
  the operator's Chrome feeds it instead: `scripts/cosmic-bans.user.js` (Tampermonkey, one tab via
  `navigator.locks`, every 5 min) POSTs the page to `POST /ingest/bans` (in `index.js`, outside
  `requireAuth`, Bearer token, 5mb body) → `WallBot#ingestBans`, which runs `_syncBans` on the given HTML.
  The reply's `lookup` lists players whose lookup page the sync still needs; the script fetches those and
  posts again with `lookups` (lowercased name → HTML). `GET /api/bans/cosmic-bans.user.js` (panel login)
  serves the script with `PANEL`, `TOKEN` and `@connect` filled in, so a new browser installs it from
  the panel; never commit a filled-in copy. The Shiva line can't trigger a fetch in this mode. Settings + static ban/unban previews live in the Wall Bot view's **Ban Panel** section (`data-section-panel="bans"`). Never returns early from `handleChat`. Duration shows `Permanent`, or the length plus
  a `<t:…:R>` countdown to the site's expiry time.
- **Fishing bubbles** (`_handleFishing`, Wall Bot view **Fishing** section): `BUBBLE_RE` ("A Fishing Bubble has
  formed in /x!") arms a 10s window; the next `BUBBLE_LOC_RE` line ("Location: 32x 40y -75z - pops in 30m") is
  posted (`fishingEmbed`, pinging `fishing_ping_role` when set) to `fishing_discord_webhook` only when `inPveZone`: **x >= 169 and z >= 116**, both.
  Anything else is PvP and stays quiet. Blank webhook = off, no fallback. Wall account only, like every broadcast.
- **Find me**: a whisper matching `MATCH_RE` (`find me a goth mommy`) posts a fictional profile card to
  `match_discord_webhook` (blank = off, no fallback). **Verified only, always** (ignores
  `wall_require_verified`); unverified or `MINOR_RE` hits get no reply. Verified gets `bet that broski`.
  `buildMatchProfile` makes up the name and age (21–35); the only image is the requester's head.
  `match_nsfw` (default off) adds each type's `spicy` prompt answers to the pool and
  forces one onto every card (always the first prompt).
  The **Matches** view holds both settings and a preview
  card from `GET /api/match/preview` (same `parseMatchQuery`/`MINOR_RE`/`buildMatchProfile` as the bot,
  never posts). Never scrape, link or picture real people — that was asked for and refused on purpose.
- **Tax**: roster players tagged `tax` (payers) / `tax_admin` (collectors), with `discord_id` for
  pings. The tags live on `wall_players`; the money lives in a ledger (`db.js`): one `taxes` row per
  tax ever started (`ended_at = 0` = the running one; `name`, `amount`, `late_amount`) and one
  `tax_dues` row per taxed player per tax (`status` `''` | `claimed` | `paid` | `sold`). Dues are
  snapshotted at start, so someone tagged mid-tax joins the next one. `linkPlayerUuid` renames
  `tax_dues.player` along with the roster row. **Debt is computed, never stored** (`owedFor` /
  `dueValue` in `WallBot.js`): every `''`/`claimed` due on a tax that reached its due time is back tax,
  at `amount` for `TAX_GRACE_MS` (24h) after `ended_at`, then `late_amount`. `tax end` sets
  `ended_early`, and an early-ended tax is never debt.
  Admins whisper `tax 25m 24hr [late amount]` or `tax <preset name>` (`Error: Ongoing Tax` if one runs),
  plus `pending`, `unpaid`, `confirm|deny|sold <names>` and `tax end`. The panel does the same over WS
  (`taxStart` with `amount/duration/lateAmount` or `presetId`, `taxEnd/Confirm/Deny/Sold`).
  The bot is an alt and **can't receive /pay**, so payment is claim + confirm. `paid` claims the running
  tax, or all back tax when none is running; `paid all` claims both; `paid <names>` also claims for
  those players. Every tax admin is whispered the amount. `confirm` pays all of a player's claims, or
  failing that the running tax, or failing that their back tax. `deny` sends claims back to `''`.
  `sold` (their box was sold) marks all back tax `sold`. Each returns 0 when there's nothing to do,
  so a second admin's confirm is a no-op.
  The roster nickname (`label`) shows **only** in the `pending` list, packed to the 100-char `/msg` limit;
  `PATCH /api/wall/players` keeps nicknames unique. Presets (`tax_presets`) and the split calculator's
  upgrade list (`tax_upgrades`) are REST CRUD (`/api/tax/presets`, `/api/tax/upgrades`). The calculator
  itself is client-side: ticked costs ÷ tax-tagged players, rounded up to 100k.
  **Discord**: no payment log. One **live board** (`taxBoardEmbed`, the table from `formatTaxBoard`:
  Name | Status | Owed, with the tax and late amounts in the header) goes to `tax_log_discord_webhook`,
  else the tax webhook, else the wall webhook. `startTax` posts a fresh one (`wall_state.tax_board_msg`),
  and every claim/confirm/deny/sold/end/due edits it. `_taxTick` also redraws it once when a grace period
  runs out (`taxes.late_noted`). `_taxBoard` chains updates per user so an edit can't race a post.
  Pings (`taxPingEmbed`/`_postTax`: start, every 12h to `''` players, overdue at due) go to
  `tax_discord_webhook`, else the wall webhook, and DM each pinged player. `_taxTick` runs on every tick
  **outside** the `wallActive` gate. All tax UI lives in the Wall Bot view's **Tax** section. Its Discord
  preview comes from `GET /api/tax/preview` (`WallBot#taxPreview`, the same builders): the real board
  while a tax runs, else the tax typed into the form. `wallState.roster` carries `tax_status` (null = not
  on the running tax), `owed`, `owed_grace` and `claimed` (`_taxRoster`).
- **Live Discord messages** (`WallBot#_upsertDiscord`): PATCH the stored message id, POST with
  `?wait=true` when there is none or the edit 404s (deleted / webhook changed), and keep the id on any
  other error so a hiccup doesn't duplicate. Used by faction watch (`state.msg`), `/f top`
  (`leaderboard.msg_id`, one message edited every refresh; preview `GET /api/leaderboard/preview` via
  `leaderboardEmbed`) and the tax board. **Every Discord post gets a panel preview built by the same
  builder the bot uses.**
- **Discord DMs** (`WallBot#_dm`): webhooks can't DM, so with `DISCORD_BOT_TOKEN` set the bot's REST API
  opens a DM channel (cached per Discord ID) and posts there. No gateway, no discord.js. A failed DM
  (`50007` = DMs closed, or no shared server) logs an error and changes nothing else; the channel posts
  still go out. Tax start/reminder/overdue DM a pinged player only when their
  `dm_channels` includes `tax` (opt-in like the rest), webhook or not. Other posts: `wall_players.dm_channels` (comma list of `DM_CHANNELS` keys, picked in the Tax
  roster's **DMs** menu) and `dmSubscribers(channel)`, called from `_send` (wall/check/raid/raid_outpost,
  ignoring the webhook toggles), the ban/unban posts and faction claim posts. Only the *first* weewoo
  DMs (`dm: first`); the repeats would flood. `DM_CHANNELS` is mirrored in `app.js`.
- **`/purge`** (`server/discordPurge.js`): Discord slash command over HTTP interactions at
  `POST /discord/interactions` (outside `requireAuth`, before the JSON parser: the ed25519 check against
  `DISCORD_PUBLIC_KEY` needs the raw body). Registered at startup when the bot token and key are set.
  Allowed: holders of `DISCORD_PURGE_ROLE`, or a Discord ID on a `tax_admin` roster row. Options: `count`
  (max 1000), `user`, `bot_posts` (webhook/bot only). Pins are never deleted. Under 14 days goes through
  bulk-delete, older one DELETE at a time. Replies are ephemeral (deferred, then edited).
- **Faction watch** (`server/bots/factionWatch.js`, Factions view): every `fwatch_interval_min`
  (min 2) the **leaderboard account** runs `/f f <name>` for each faction in `fwatch_factions`, 3s
  apart, via `runCommandCaptureRich` (keeps chat JSON; `messagestr` drops hovers). Members come
  from each name's **hover**, not the visible text: `Username:`, `Logged in/out: … ago`, and
  `Voice Chat: ✔` = Cosmic Client (voice needs the Reborn launcher). `diffFaction` keys online
  players by hover login time: gone = left (playtime from the logout hover), new = joined, login
  time moved >2 min = relog. First poll seeds silently. Events go to `faction_watch_log`, the panel
  (`factionWatch` WS, replayed on connect) and `fwatch_discord_webhook` (else wall webhook). Every
  faction has **one live message** (`factionListEmbed`: online + time + client, offline, last 10
  logons/logoffs) kept by `_upsertDiscord`; its id is `state.msg` in
  `faction_watch.state` (404 on edit = repost; other errors keep the id). Claim changes are
  separate posts from `factionEmbeds`, one per change, to `fwatch_claims_discord_webhook` (else
  the faction watch one, else wall), that pings `discord_ping_role` when `ping_fwatch_claims` is on. The panel's
  Discord preview fetches `GET /api/fwatch/preview` (same builder), so keep layout changes there. `fwatch_players` also runs `/f f <player>` (after the factions)
  and watches the faction in the reply: keyed by that faction, `state.via` = the player, skipped unless the player is
  on the member list (the late-reply guard) and when that faction was already read this round. A player who
  switches factions drops their old faction. Each faction in the panel list has a **Remove** button that edits
  `fwatch_factions` (or `fwatch_players` when found via a player); saving either runs `pruneFactionWatch`, which
  **deletes** the reading and log of every faction no longer watched, then re-sends the `factionWatch` snapshot. Test fixture in `test/wallbot.test.js` is trimmed from a real reply.
- `BotSession#_redact` strips the verify password out of console lines before they reach the
  panel. The `onChat` observer still gets the raw line, because `WallBot` has to compare against
  it — keep that asymmetry if you touch the `messagestr` handler.

## Conventions

- ESM everywhere (`"type": "module"`), Node ≥ 18, 2-space indent.
- No framework on the client — plain DOM. `$ = getElementById`; render functions rebuild
  their section from state (`accounts`, `settings`, `statuses`).
- DB access is only via the prepared statements / helpers exported from `db.js`. Don't
  build ad-hoc SQL elsewhere.
- Bot behavior belongs in `BotSession.js`; multi-bot orchestration in `BotManager.js`.

## Config (env vars)

`PORT` (3000) · `APP_PASSWORD` (`turtlegang` — change it) · `SESSION_SECRET` (random per
boot; set a stable value in prod) · `DB_PATH` (`data/app.db`) · `TOKENS_DIR`
(`data/tokens`) · `WALL_BACKUPS_DIR` (`data/wall-backups`) · `MAX_BOTS_PER_USER` (20) ·
`NODE_ENV` (`production` enables secure cookies) · `PUBLIC_URL` (base for report links; blank
disables `report`) · `COSMIC_BANS_COOKIE` / `COSMIC_BANS_USER_AGENT` (server-side bans fetch) ·
`BAN_INGEST_TOKEN` (browser-fed ban feed; set = server polling off) · `DISCORD_BOT_TOKEN` (Discord DMs;
blank = none) · `DISCORD_PUBLIC_KEY` / `DISCORD_PURGE_ROLE` (`/purge`).

## Gotchas

- Not a git repo yet; `data/`, `node_modules/`, `.env`, `*.log` are gitignored.
- `better-sqlite3` is a native module — a Node version change may require `npm rebuild`.
- Serve behind HTTPS in production (WS uses `wss` and cookies use `secure` only when
  `NODE_ENV=production`).
