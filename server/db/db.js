import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', '..', 'data', 'app.db');

// better-sqlite3 won't create the parent dir, and data/ is gitignored (so absent on a
// fresh clone) — create it up front so first boot works without a manual mkdir.
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Shipped wall-bot reminder template. A constant because the schema default, the migration
// default, and the stale-default refresh below all have to agree on the same string.
export const REMINDER_DEFAULT =
  'Check Walls /msg captunnel WALLS : Minutes since last checked: {minutes} by {player}';

// Sent in chat when someone logs a check.
export const CHECK_DEFAULT = 'Walls checked by {player} [{checks}]';

// Body of the Discord embed for a reminder. Discord renders markdown, so this can be richer
// than the in-game line, which has to stay a single sendable chat message.
export const DISCORD_REMINDER_DEFAULT =
  'Minutes Unchecked: **{minutes}**\nLast Checker: **{player}** (Total Checks: {checks})';

// Body of the Discord embed for a raid alert.
export const DISCORD_RAID_DEFAULT = 'Check walls immediately and get online.';

// Raid Outpost reminders. The single line covers grace period and quiet hours (raid only); the
// combined one is sent when walls and the outpost are both overdue at once.
export const RAID_OUTPOST_REMINDER_DEFAULT =
  'Check Raid Outpost /msg {bot} raid : Minutes since last checked: {raidMinutes}m [{raidPlayer}]';
export const RAID_OUTPOST_COMBINED_DEFAULT =
  'Check Raid Outpost | Walls /msg {bot} walls / raid : Minutes since last checked: '
  + 'Raid: {raidMinutes}m [{raidPlayer}] | Walls: {minutes}m [{player}]';
export const DISCORD_RAID_OUTPOST_DEFAULT =
  'Raid Minutes Unchecked: **{raidMinutes}**\nLast Checker: **{raidPlayer}** (Total Raid Checks: {raidChecks})';

export const WALL_TRIGGER_DEFAULT = 'walls, check';
// Words that start each whispered command, one variation per line (Commands view). Blank = off.
export const COMMAND_DEFAULTS = {
  cmd_verify: 'verify', cmd_report: 'report', cmd_match: 'find me',
  cmd_tax: 'tax', cmd_paid: 'paid', cmd_pending: 'pending', cmd_unpaid: 'unpaid',
  cmd_confirm: 'confirm', cmd_deny: 'deny', cmd_sold: 'sold',
};
export const RAID_TRIGGER_DEFAULT = 'weewoo';

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    email         TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS accounts (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label        TEXT NOT NULL,
    username     TEXT NOT NULL,
    auth_type    TEXT NOT NULL CHECK (auth_type IN ('offline','microsoft')),
    token_ref    TEXT,
    load_enabled INTEGER NOT NULL DEFAULT 1,
    created_at   INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    user_id             TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    server_ip           TEXT    NOT NULL DEFAULT '',
    login_message       TEXT    NOT NULL DEFAULT '',
    world_change_message TEXT   NOT NULL DEFAULT '',
    login_delay_ms      INTEGER NOT NULL DEFAULT 4000,
    server_version      TEXT    NOT NULL DEFAULT '1.8.9',
    show_chat           INTEGER NOT NULL DEFAULT 1,
    auto_reconnect      INTEGER NOT NULL DEFAULT 1,
    sneak               INTEGER NOT NULL DEFAULT 0,
    anti_afk            INTEGER NOT NULL DEFAULT 0,
    offline_mode        INTEGER NOT NULL DEFAULT 0,
    spam_message        TEXT    NOT NULL DEFAULT '',
    spam_delay_ms       INTEGER NOT NULL DEFAULT 5000,
    spam_enabled        INTEGER NOT NULL DEFAULT 0,
    proxy_pool          TEXT    NOT NULL DEFAULT '',
    leaderboard_enabled INTEGER NOT NULL DEFAULT 0,
    leaderboard_command TEXT    NOT NULL DEFAULT '/f top',
    leaderboard_account TEXT    NOT NULL DEFAULT '',
    leaderboard_to_discord INTEGER NOT NULL DEFAULT 0,
    leaderboard_discord_webhook TEXT NOT NULL DEFAULT '',
    wall_enabled          INTEGER NOT NULL DEFAULT 0,
    wall_account          TEXT    NOT NULL DEFAULT '',
    wall_interval_ms      INTEGER NOT NULL DEFAULT 600000,
    wall_trigger          TEXT    NOT NULL DEFAULT '${WALL_TRIGGER_DEFAULT}',
    wall_require_verified INTEGER NOT NULL DEFAULT 1,
    wall_reminder_message TEXT    NOT NULL DEFAULT '${REMINDER_DEFAULT}',
    wall_check_message    TEXT    NOT NULL DEFAULT '${CHECK_DEFAULT}',
    wall_discord_message  TEXT    NOT NULL DEFAULT '${DISCORD_REMINDER_DEFAULT}',
    wall_chat_pattern     TEXT    NOT NULL DEFAULT '',
    wall_msg_command      TEXT    NOT NULL DEFAULT '/msg',
    wall_verify_password  TEXT    NOT NULL DEFAULT '',
    wall_to_minecraft     INTEGER NOT NULL DEFAULT 1,
    wall_to_discord       INTEGER NOT NULL DEFAULT 0,
    wall_discord_webhook  TEXT    NOT NULL DEFAULT '',
    wall_quiet_start      TEXT    NOT NULL DEFAULT '',
    wall_quiet_end        TEXT    NOT NULL DEFAULT '',
    raid_enabled          INTEGER NOT NULL DEFAULT 0,
    raid_trigger          TEXT    NOT NULL DEFAULT '${RAID_TRIGGER_DEFAULT}',
    raid_off_trigger      TEXT    NOT NULL DEFAULT 'weeoff, raidoff',
    raid_message          TEXT    NOT NULL DEFAULT 'RAID ALERT - DEFEND THE BASE',
    raid_discord_message  TEXT    NOT NULL DEFAULT '${DISCORD_RAID_DEFAULT}',
    raid_delay_ms         INTEGER NOT NULL DEFAULT 15000,
    raid_to_discord       INTEGER NOT NULL DEFAULT 0,
    raid_discord_webhook  TEXT    NOT NULL DEFAULT '',
    check_to_discord      INTEGER NOT NULL DEFAULT 0,
    check_discord_webhook TEXT    NOT NULL DEFAULT '',
    grace_period          INTEGER NOT NULL DEFAULT 0,
    raid_outpost_faction       TEXT    NOT NULL DEFAULT '',
    raid_outpost_trigger       TEXT    NOT NULL DEFAULT 'raid',
    raid_outpost_reminder_message TEXT NOT NULL DEFAULT '${RAID_OUTPOST_REMINDER_DEFAULT}',
    raid_outpost_combined_message TEXT NOT NULL DEFAULT '${RAID_OUTPOST_COMBINED_DEFAULT}',
    raid_outpost_discord_webhook TEXT NOT NULL DEFAULT '',
    check_board_discord_webhook TEXT NOT NULL DEFAULT '',
    report_discord_webhook TEXT NOT NULL DEFAULT '',
    ban_discord_webhook   TEXT NOT NULL DEFAULT '',
    match_discord_webhook TEXT NOT NULL DEFAULT '',
    fishing_discord_webhook TEXT NOT NULL DEFAULT '',
    fishing_ping_role     TEXT    NOT NULL DEFAULT '',
    match_nsfw            INTEGER NOT NULL DEFAULT 0,
    reports_enabled       INTEGER NOT NULL DEFAULT 1,
    reports_verified_only INTEGER NOT NULL DEFAULT 1,
    discord_ping_role     TEXT    NOT NULL DEFAULT '',
    ping_weewoo           INTEGER NOT NULL DEFAULT 1,
    ping_raid_outpost     INTEGER NOT NULL DEFAULT 1,
    wall_board_sort       TEXT    NOT NULL DEFAULT 'total',
    tax_discord_webhook   TEXT    NOT NULL DEFAULT '',
    tax_log_discord_webhook TEXT  NOT NULL DEFAULT '',
    fwatch_enabled        INTEGER NOT NULL DEFAULT 0,
    fwatch_factions       TEXT    NOT NULL DEFAULT '',
    fwatch_players        TEXT    NOT NULL DEFAULT '',
    fwatch_interval_min   INTEGER NOT NULL DEFAULT 5,
    fwatch_discord_webhook TEXT   NOT NULL DEFAULT '',
    fwatch_claims_discord_webhook TEXT NOT NULL DEFAULT '',
    ping_fwatch_claims    INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS leaderboard (
    user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    updated_at INTEGER NOT NULL,
    entries    TEXT    NOT NULL DEFAULT '[]'
  );

  -- Wall bot: per-player check counts, the running total, and the authorized-player roster.
  -- The player column is always stored lowercased (Minecraft names are case-preserving but
  -- not case-sensitive) so lookups can't miss on casing alone.
  CREATE TABLE IF NOT EXISTS wall_stats (
    user_id     TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    player      TEXT    NOT NULL,
    checks      INTEGER NOT NULL DEFAULT 0,
    raid_checks INTEGER NOT NULL DEFAULT 0,
    last_check  INTEGER NOT NULL DEFAULT 0,
    last_raid_check INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, player)
  );

  CREATE TABLE IF NOT EXISTS wall_state (
    user_id       TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    total_checks  INTEGER NOT NULL DEFAULT 0,
    last_check_at INTEGER NOT NULL DEFAULT 0,
    raid_outpost_state TEXT    NOT NULL DEFAULT 'IDLE',
    raid_outpost_holder TEXT   NOT NULL DEFAULT '',
    raid_outpost_claimed_at INTEGER NOT NULL DEFAULT 0,
    last_raid_check_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS wall_players (
    user_id  TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    player   TEXT    NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    label    TEXT    NOT NULL DEFAULT '',
    added_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, player)
  );

  -- Report log. id is the ticket number shown in Discord and the panel.
  CREATE TABLE IF NOT EXISTS reports (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    player     TEXT    NOT NULL,
    about      TEXT    NOT NULL DEFAULT '',
    text       TEXT    NOT NULL,
    anonymous  INTEGER NOT NULL DEFAULT 1,
    kind       TEXT    NOT NULL DEFAULT 'report',
    created_at INTEGER NOT NULL
  );

  -- Every console line (chat, whispers, panel log), so the console has history across page
  -- loads and can be browsed by day or searched. Pruned to CHAT_KEEP_DAYS.
  CREATE TABLE IF NOT EXISTS chat_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    TEXT    NOT NULL,
    account_id TEXT,
    username   TEXT    NOT NULL DEFAULT '',
    kind       TEXT    NOT NULL DEFAULT 'system',
    text       TEXT    NOT NULL,
    ts         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS chat_log_user_ts ON chat_log(user_id, ts);

  -- Faction watch (/f f polling). state = JSON from diffFaction: last claims + who is online
  -- since when. faction is the lowercased key; name is how the server spells it.
  CREATE TABLE IF NOT EXISTS faction_watch (
    user_id    TEXT    NOT NULL,
    faction    TEXT    NOT NULL,
    name       TEXT    NOT NULL,
    state      TEXT    NOT NULL,
    online     TEXT    NOT NULL DEFAULT '[]',
    offline    TEXT    NOT NULL DEFAULT '[]',
    claims     INTEGER,
    max_claims INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, faction)
  );
  CREATE TABLE IF NOT EXISTS faction_watch_log (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT    NOT NULL,
    faction TEXT    NOT NULL,
    kind    TEXT    NOT NULL,
    text    TEXT    NOT NULL,
    at      INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS faction_watch_log_user_at ON faction_watch_log(user_id, at);
`);

// The reporter's choice: anonymous hides the sender from Discord (the panel always sees it).
{
  const cols = new Set(db.prepare(`PRAGMA table_info(reports)`).all().map((c) => c.name));
  if (!cols.has('anonymous')) db.exec(`ALTER TABLE reports ADD COLUMN anonymous INTEGER NOT NULL DEFAULT 1`);
  // 'report' (something bad) or 'praise' (a good message). Same ticket numbering for both.
  if (!cols.has('kind')) db.exec(`ALTER TABLE reports ADD COLUMN kind TEXT NOT NULL DEFAULT 'report'`);
}

// ---- Lightweight migrations. CREATE TABLE IF NOT EXISTS won't add new columns to an
// already-existing DB, so ALTER in any settings columns that are missing. ----
{
  const cols = new Set(db.prepare(`PRAGMA table_info(settings)`).all().map((c) => c.name));
  const addColumn = (name, ddl) => { if (!cols.has(name)) db.exec(`ALTER TABLE settings ADD COLUMN ${ddl}`); };
  addColumn('proxy_pool', `proxy_pool TEXT NOT NULL DEFAULT ''`);
  addColumn('leaderboard_enabled', `leaderboard_enabled INTEGER NOT NULL DEFAULT 0`);
  addColumn('leaderboard_command', `leaderboard_command TEXT NOT NULL DEFAULT '/f top'`);
  addColumn('leaderboard_account', `leaderboard_account TEXT NOT NULL DEFAULT ''`);
  addColumn('leaderboard_to_discord', `leaderboard_to_discord INTEGER NOT NULL DEFAULT 0`);
  addColumn('leaderboard_discord_webhook', `leaderboard_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('wall_enabled', `wall_enabled INTEGER NOT NULL DEFAULT 0`);
  addColumn('wall_account', `wall_account TEXT NOT NULL DEFAULT ''`);
  addColumn('wall_interval_ms', `wall_interval_ms INTEGER NOT NULL DEFAULT 600000`);
  addColumn('wall_trigger', `wall_trigger TEXT NOT NULL DEFAULT '${WALL_TRIGGER_DEFAULT}'`);
  addColumn('wall_require_verified', `wall_require_verified INTEGER NOT NULL DEFAULT 1`);
  addColumn('wall_reminder_message', `wall_reminder_message TEXT NOT NULL DEFAULT '${REMINDER_DEFAULT}'`);
  addColumn('wall_check_message', `wall_check_message TEXT NOT NULL DEFAULT '${CHECK_DEFAULT}'`);
  addColumn('wall_discord_message', `wall_discord_message TEXT NOT NULL DEFAULT '${DISCORD_REMINDER_DEFAULT}'`);
  addColumn('wall_chat_pattern', `wall_chat_pattern TEXT NOT NULL DEFAULT ''`);
  addColumn('wall_msg_command', `wall_msg_command TEXT NOT NULL DEFAULT '/msg'`);
  addColumn('wall_verify_password', `wall_verify_password TEXT NOT NULL DEFAULT ''`);
  addColumn('wall_to_minecraft', `wall_to_minecraft INTEGER NOT NULL DEFAULT 1`);
  addColumn('wall_to_discord', `wall_to_discord INTEGER NOT NULL DEFAULT 0`);
  addColumn('wall_discord_webhook', `wall_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('wall_quiet_start', `wall_quiet_start TEXT NOT NULL DEFAULT ''`);
  addColumn('wall_quiet_end', `wall_quiet_end TEXT NOT NULL DEFAULT ''`);
  addColumn('raid_enabled', `raid_enabled INTEGER NOT NULL DEFAULT 0`);
  addColumn('raid_trigger', `raid_trigger TEXT NOT NULL DEFAULT '${RAID_TRIGGER_DEFAULT}'`);
  addColumn('raid_off_trigger', `raid_off_trigger TEXT NOT NULL DEFAULT 'weeoff, raidoff'`);
  addColumn('raid_message', `raid_message TEXT NOT NULL DEFAULT 'RAID ALERT - DEFEND THE BASE'`);
  addColumn('raid_discord_message', `raid_discord_message TEXT NOT NULL DEFAULT '${DISCORD_RAID_DEFAULT}'`);
  addColumn('raid_delay_ms', `raid_delay_ms INTEGER NOT NULL DEFAULT 15000`);
  addColumn('raid_to_discord', `raid_to_discord INTEGER NOT NULL DEFAULT 0`);
  addColumn('raid_discord_webhook', `raid_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('check_to_discord', `check_to_discord INTEGER NOT NULL DEFAULT 0`);
  addColumn('check_discord_webhook', `check_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('grace_period', `grace_period INTEGER NOT NULL DEFAULT 0`);
  addColumn('raid_outpost_faction', `raid_outpost_faction TEXT NOT NULL DEFAULT ''`);
  addColumn('raid_outpost_trigger', `raid_outpost_trigger TEXT NOT NULL DEFAULT 'raid'`);
  addColumn('raid_outpost_reminder_message', `raid_outpost_reminder_message TEXT NOT NULL DEFAULT '${RAID_OUTPOST_REMINDER_DEFAULT}'`);
  addColumn('raid_outpost_discord_webhook', `raid_outpost_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('check_board_discord_webhook', `check_board_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('discord_ping_role', `discord_ping_role TEXT NOT NULL DEFAULT ''`);
  addColumn('ping_weewoo', `ping_weewoo INTEGER NOT NULL DEFAULT 1`);
  addColumn('ping_raid_outpost', `ping_raid_outpost INTEGER NOT NULL DEFAULT 1`);
  addColumn('wall_board_sort', `wall_board_sort TEXT NOT NULL DEFAULT 'total'`);
  addColumn('report_discord_webhook', `report_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('ban_discord_webhook', `ban_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('match_discord_webhook', `match_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('fishing_discord_webhook', `fishing_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('fishing_ping_role', `fishing_ping_role TEXT NOT NULL DEFAULT ''`);
  addColumn('match_nsfw', `match_nsfw INTEGER NOT NULL DEFAULT 0`);
  addColumn('reports_enabled', `reports_enabled INTEGER NOT NULL DEFAULT 1`);
  addColumn('reports_verified_only', `reports_verified_only INTEGER NOT NULL DEFAULT 1`);
  addColumn('tax_discord_webhook', `tax_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('tax_log_discord_webhook', `tax_log_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('fwatch_enabled', `fwatch_enabled INTEGER NOT NULL DEFAULT 0`);
  addColumn('fwatch_factions', `fwatch_factions TEXT NOT NULL DEFAULT ''`);
  addColumn('fwatch_players', `fwatch_players TEXT NOT NULL DEFAULT ''`);
  addColumn('fwatch_interval_min', `fwatch_interval_min INTEGER NOT NULL DEFAULT 5`);
  addColumn('fwatch_discord_webhook', `fwatch_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('fwatch_claims_discord_webhook', `fwatch_claims_discord_webhook TEXT NOT NULL DEFAULT ''`);
  addColumn('ping_fwatch_claims', `ping_fwatch_claims INTEGER NOT NULL DEFAULT 0`);
  if (!cols.has('cmd_verify')) {
    // First boot with the Commands view: show existing trigger lists one per line.
    for (const k of ['wall_trigger', 'raid_trigger', 'raid_off_trigger', 'raid_outpost_trigger']) {
      db.exec(`UPDATE settings SET ${k} = replace(replace(${k}, ', ', char(10)), ',', char(10)) WHERE ${k} NOT LIKE '/%'`);
    }
  }
  for (const [k, v] of Object.entries(COMMAND_DEFAULTS)) addColumn(k, `${k} TEXT NOT NULL DEFAULT '${v}'`);
  addColumn('raid_outpost_combined_message', `raid_outpost_combined_message TEXT NOT NULL DEFAULT '${RAID_OUTPOST_COMBINED_DEFAULT}'`);
}

// Raid Outpost state lives in wall_state so a restart mid-hold (the hold lasts 12h) remembers it.
{
  const cols = new Set(db.prepare(`PRAGMA table_info(wall_state)`).all().map((c) => c.name));
  const addColumn = (name, ddl) => { if (!cols.has(name)) db.exec(`ALTER TABLE wall_state ADD COLUMN ${ddl}`); };
  addColumn('raid_outpost_state', `raid_outpost_state TEXT NOT NULL DEFAULT 'IDLE'`);
  addColumn('raid_outpost_holder', `raid_outpost_holder TEXT NOT NULL DEFAULT ''`);
  addColumn('raid_outpost_claimed_at', `raid_outpost_claimed_at INTEGER NOT NULL DEFAULT 0`);
  addColumn('last_raid_check_at', `last_raid_check_at INTEGER NOT NULL DEFAULT 0`);
  // The running tax. tax_due_at = 0 means none; persisted so a 24h tax survives a restart.
  addColumn('tax_amount', `tax_amount INTEGER NOT NULL DEFAULT 0`);
  addColumn('tax_started_at', `tax_started_at INTEGER NOT NULL DEFAULT 0`);
  addColumn('tax_due_at', `tax_due_at INTEGER NOT NULL DEFAULT 0`);
  addColumn('tax_last_reminder_at', `tax_last_reminder_at INTEGER NOT NULL DEFAULT 0`);
  addColumn('tax_started_by', `tax_started_by TEXT NOT NULL DEFAULT ''`);
  // Bans already posted to Discord (JSON array of parseBans rows); '' = never synced, seed quietly.
  addColumn('posted_bans', `posted_bans TEXT NOT NULL DEFAULT ''`);
}

// Live Discord messages edited in place: the tax board (wall_state) and the /f top board.
{
  const has = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some((r) => r.name === c);
  if (!has('wall_state', 'tax_board_msg')) db.exec(`ALTER TABLE wall_state ADD COLUMN tax_board_msg TEXT NOT NULL DEFAULT ''`);
  if (!has('leaderboard', 'msg_id')) db.exec(`ALTER TABLE leaderboard ADD COLUMN msg_id TEXT NOT NULL DEFAULT ''`);
}

// Tax ledger. One `taxes` row per tax ever started (ended_at = 0 = the running one), one
// `tax_dues` row per taxed player per tax. Debt is never stored: it's every due on a tax that
// reached its due time (ended_early = 0) that isn't paid or sold (see owedFor in WallBot.js).
// tax_dues.status: '' unpaid | 'claimed' (said "paid", awaiting an admin) | 'paid' | 'sold'.
db.exec(`
  CREATE TABLE IF NOT EXISTS taxes (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id          TEXT    NOT NULL,
    name             TEXT    NOT NULL DEFAULT '',
    amount           INTEGER NOT NULL,
    late_amount      INTEGER NOT NULL,
    started_at       INTEGER NOT NULL,
    due_at           INTEGER NOT NULL,
    last_reminder_at INTEGER NOT NULL DEFAULT 0,
    started_by       TEXT    NOT NULL DEFAULT '',
    ended_at         INTEGER NOT NULL DEFAULT 0,
    ended_early      INTEGER NOT NULL DEFAULT 0,
    late_noted       INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS tax_dues (
    tax_id  INTEGER NOT NULL REFERENCES taxes(id) ON DELETE CASCADE,
    user_id TEXT    NOT NULL,
    player  TEXT    NOT NULL,
    status  TEXT    NOT NULL DEFAULT '',
    PRIMARY KEY (tax_id, player)
  );
  CREATE INDEX IF NOT EXISTS tax_dues_user_player ON tax_dues(user_id, player);
  CREATE TABLE IF NOT EXISTS tax_presets (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     TEXT    NOT NULL,
    name        TEXT    NOT NULL,
    amount      INTEGER NOT NULL,
    late_amount INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tax_upgrades (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT    NOT NULL,
    name    TEXT    NOT NULL,
    cost    INTEGER NOT NULL
  );
`);

// Tax tags live on the roster row, so a rename (linkPlayerUuid) carries them along.
// tax_status: '' unpaid | 'claimed' (said "paid", awaiting an admin) | 'paid' (confirmed).
{
  const cols = new Set(db.prepare(`PRAGMA table_info(wall_players)`).all().map((c) => c.name));
  const addColumn = (name, ddl) => { if (!cols.has(name)) db.exec(`ALTER TABLE wall_players ADD COLUMN ${ddl}`); };
  addColumn('tax', `tax INTEGER NOT NULL DEFAULT 0`);
  addColumn('tax_admin', `tax_admin INTEGER NOT NULL DEFAULT 0`);
  addColumn('discord_id', `discord_id TEXT NOT NULL DEFAULT ''`);
  addColumn('tax_status', `tax_status TEXT NOT NULL DEFAULT ''`);
  // Comma list of DM_CHANNELS keys (WallBot.js) this player also gets as a Discord DM.
  addColumn('dm_channels', `dm_channels TEXT NOT NULL DEFAULT ''`);
}

// Same problem one table over: CREATE TABLE IF NOT EXISTS won't add raid_checks to a wall_stats
// table that already exists.
{
  const cols = new Set(db.prepare(`PRAGMA table_info(wall_stats)`).all().map((c) => c.name));
  if (!cols.has('raid_checks')) {
    db.exec(`ALTER TABLE wall_stats ADD COLUMN raid_checks INTEGER NOT NULL DEFAULT 0`);
  }
  if (!cols.has('last_raid_check')) {
    db.exec(`ALTER TABLE wall_stats ADD COLUMN last_raid_check INTEGER NOT NULL DEFAULT 0`);
  }
}

// Mojang UUID (32 hex, no dashes) behind each name, so a player who changes IGN keeps their row.
// '' = not seen since this column existed; the first DM fills it in (linkPlayerUuid).
for (const table of ['wall_stats', 'wall_players']) {
  const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  if (!cols.has('uuid')) db.exec(`ALTER TABLE ${table} ADD COLUMN uuid TEXT NOT NULL DEFAULT ''`);
}
// The name as Mojang/the server spells it ("DSP_05"), for display only. `player` stays the
// lowercased key everything compares on. '' = not resolved yet.
for (const table of ['wall_stats', 'wall_players']) {
  if (!new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)).has('display_name')) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN display_name TEXT NOT NULL DEFAULT ''`);
  }
}

// Changing a column DEFAULT does not touch rows that already exist, so an install created before
// the template changed would keep the old wording forever. Refresh it — but only where the stored
// value is still verbatim one of the defaults we previously shipped, so a message someone actually
// wrote is never overwritten.
{
  const SUPERSEDED_DEFAULTS = [
    'Wall check! Say "check" when done.',
    'Wall check! Last checked {minutes}m ago.',
  ];
  const refresh = db.prepare(
    `UPDATE settings SET wall_reminder_message = ? WHERE wall_reminder_message = ?`
  );
  for (const old of SUPERSEDED_DEFAULTS) refresh.run(REMINDER_DEFAULT, old);


  // "raid" now means a Raid Outpost check, so the raid alarm can no longer listen for it, and the
  // wall trigger was trimmed to the two words players actually use.
  db.prepare(`UPDATE settings SET wall_trigger = ? WHERE wall_trigger = ?`)
    .run(WALL_TRIGGER_DEFAULT, 'check, checked, walls, wall');
  db.prepare(`UPDATE settings SET raid_trigger = ? WHERE raid_trigger = ?`)
    .run(RAID_TRIGGER_DEFAULT, 'weewoo, raid, raided');
}

const now = () => Date.now();

// ---- Users ----
export const createUser = db.prepare(
  `INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)`
);
export function insertUser(email, passwordHash) {
  const id = randomUUID();
  createUser.run(id, email, passwordHash, now());
  // Seed a default settings row for the new user.
  db.prepare(`INSERT INTO settings (user_id) VALUES (?)`).run(id);
  return id;
}
export const getUserByEmail = db.prepare(`SELECT * FROM users WHERE email = ?`);
export const getUserById = db.prepare(`SELECT * FROM users WHERE id = ?`);

// Single-user mode: everything belongs to one fixed local user.
export const DEFAULT_USER_ID = 'local';
export function ensureDefaultUser() {
  if (!getUserById.get(DEFAULT_USER_ID)) {
    createUser.run(DEFAULT_USER_ID, 'local', '', now());
  }
  db.prepare(`INSERT OR IGNORE INTO settings (user_id) VALUES (?)`).run(DEFAULT_USER_ID);
}
ensureDefaultUser();

// ---- Accounts ----
export function insertAccount(userId, { label, username, authType, tokenRef = null }) {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO accounts (id, user_id, label, username, auth_type, token_ref, load_enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
  ).run(id, userId, label, username, authType, tokenRef, now());
  return getAccountById.get(id, userId);
}
export const getAccountById = db.prepare(
  `SELECT * FROM accounts WHERE id = ? AND user_id = ?`
);
export const listAccounts = db.prepare(
  `SELECT * FROM accounts WHERE user_id = ? ORDER BY created_at ASC`
);
export const deleteAccount = db.prepare(
  `DELETE FROM accounts WHERE id = ? AND user_id = ?`
);
export const setAccountLoad = db.prepare(
  `UPDATE accounts SET load_enabled = ? WHERE id = ? AND user_id = ?`
);
export const setAllAccountsLoad = db.prepare(
  `UPDATE accounts SET load_enabled = ? WHERE user_id = ?`
);

// ---- Settings ----
export const getSettings = db.prepare(`SELECT * FROM settings WHERE user_id = ?`);

const SETTINGS_FIELDS = [
  'server_ip', 'login_message', 'world_change_message', 'login_delay_ms',
  'server_version', 'show_chat', 'auto_reconnect', 'sneak', 'anti_afk',
  'offline_mode', 'spam_message', 'spam_delay_ms', 'spam_enabled', 'proxy_pool',
  'leaderboard_enabled', 'leaderboard_command', 'leaderboard_account',
  'leaderboard_to_discord', 'leaderboard_discord_webhook',
  'wall_enabled', 'wall_account', 'wall_interval_ms', 'wall_trigger',
  'wall_require_verified', 'wall_reminder_message', 'wall_check_message', 'wall_discord_message',
  'wall_chat_pattern', 'wall_msg_command', 'wall_verify_password',
  'wall_to_minecraft', 'wall_to_discord', 'wall_discord_webhook',
  'wall_quiet_start', 'wall_quiet_end',
  'raid_enabled', 'raid_trigger', 'raid_off_trigger', 'raid_message', 'raid_discord_message',
  'raid_delay_ms',
  'raid_to_discord', 'raid_discord_webhook',
  'check_to_discord', 'check_discord_webhook',
  'grace_period', 'raid_outpost_faction', 'raid_outpost_trigger',
  'raid_outpost_reminder_message', 'raid_outpost_combined_message',
  'raid_outpost_discord_webhook', 'report_discord_webhook', 'reports_enabled', 'reports_verified_only',
  'discord_ping_role', 'ping_weewoo', 'ping_raid_outpost', 'wall_board_sort',
  'check_board_discord_webhook', 'ban_discord_webhook', 'match_discord_webhook', 'match_nsfw', 'fishing_discord_webhook', 'fishing_ping_role',
  'tax_discord_webhook', 'tax_log_discord_webhook',
  'fwatch_enabled', 'fwatch_factions', 'fwatch_players', 'fwatch_interval_min', 'fwatch_discord_webhook', 'fwatch_claims_discord_webhook', 'ping_fwatch_claims',
  ...Object.keys(COMMAND_DEFAULTS),
];

export function updateSettings(userId, patch) {
  const fields = Object.keys(patch).filter((k) => SETTINGS_FIELDS.includes(k));
  if (fields.length === 0) return getSettings.get(userId);
  const assignments = fields.map((f) => `${f} = @${f}`).join(', ');
  const values = { user_id: userId };
  for (const f of fields) values[f] = patch[f];
  db.prepare(`UPDATE settings SET ${assignments} WHERE user_id = @user_id`).run(values);
  return getSettings.get(userId);
}

// ---- Leaderboard (latest parsed `/f top` snapshot per user) ----
export const getLeaderboard = db.prepare(`SELECT * FROM leaderboard WHERE user_id = ?`);
export const upsertLeaderboard = db.prepare(`
  INSERT INTO leaderboard (user_id, updated_at, entries) VALUES (@user_id, @updated_at, @entries)
  ON CONFLICT(user_id) DO UPDATE SET updated_at = @updated_at, entries = @entries
`);
export const setLeaderboardMsg = db.prepare(`UPDATE leaderboard SET msg_id = ? WHERE user_id = ?`);

// ---- Faction watch ----
export const getFactionWatch = db.prepare(`SELECT * FROM faction_watch WHERE user_id = ? AND faction = ?`);
export const listFactionWatch = db.prepare(`SELECT * FROM faction_watch WHERE user_id = ? ORDER BY faction`);
export const upsertFactionWatch = db.prepare(`
  INSERT INTO faction_watch (user_id, faction, name, state, online, offline, claims, max_claims, updated_at)
  VALUES (@user_id, @faction, @name, @state, @online, @offline, @claims, @max_claims, @updated_at)
  ON CONFLICT(user_id, faction) DO UPDATE SET name = @name, state = @state, online = @online,
    offline = @offline, claims = @claims, max_claims = @max_claims, updated_at = @updated_at
`);
export const insertFactionLog = db.prepare(`
  INSERT INTO faction_watch_log (user_id, faction, kind, text, at) VALUES (@user_id, @faction, @kind, @text, @at)
`);
const deleteFactionWatchStmt = db.prepare(`DELETE FROM faction_watch WHERE user_id = ? AND faction = ?`);
const deleteFactionLogStmt = db.prepare(`DELETE FROM faction_watch_log WHERE user_id = ? AND faction = ?`);
/** Wipe one faction's saved reading and its whole activity log (it was removed from the watch). */
export const forgetFactionWatch = db.transaction((userId, faction) => {
  deleteFactionWatchStmt.run(userId, faction);
  deleteFactionLogStmt.run(userId, faction);
});
export const recentFactionLog = db.prepare(`
  SELECT faction, kind, text, at FROM faction_watch_log WHERE user_id = ? ORDER BY at DESC, id DESC LIMIT 150
`);

// ---- Wall bot ----
// uuid is optional on these writes: '' when the caller doesn't know it (panel adds, tests).
const withUuid = (stmt) => ({ run: (params) => stmt.run({ uuid: '', ...params }) });
// Every `player` argument here is expected to be lowercased by the caller (see normalizePlayer
// in WallBot.js) so that casing can never split one player across two rows.

export const getWallState = db.prepare(`SELECT * FROM wall_state WHERE user_id = ?`);
export const upsertWallState = db.prepare(`
  INSERT INTO wall_state (user_id, total_checks, last_check_at,
    raid_outpost_state, raid_outpost_holder, raid_outpost_claimed_at, last_raid_check_at)
  VALUES (@user_id, @total_checks, @last_check_at,
    @raid_outpost_state, @raid_outpost_holder, @raid_outpost_claimed_at, @last_raid_check_at)
  ON CONFLICT(user_id) DO UPDATE SET total_checks = @total_checks, last_check_at = @last_check_at,
    raid_outpost_state = @raid_outpost_state, raid_outpost_holder = @raid_outpost_holder,
    raid_outpost_claimed_at = @raid_outpost_claimed_at, last_raid_check_at = @last_raid_check_at
`);

export const incWallCheck = withUuid(db.prepare(`
  INSERT INTO wall_stats (user_id, player, uuid, checks, last_check)
  VALUES (@user_id, @player, @uuid, 1, @last_check)
  ON CONFLICT(user_id, player) DO UPDATE SET checks = checks + 1, last_check = @last_check,
    uuid = CASE WHEN uuid = '' THEN @uuid ELSE uuid END
`));

// A Raid Outpost check. It stamps its own column and leaves last_check alone, so lastWallChecker
// keeps meaning "who last checked walls".
export const incRaidCheck = withUuid(db.prepare(`
  INSERT INTO wall_stats (user_id, player, uuid, raid_checks, last_raid_check)
  VALUES (@user_id, @player, @uuid, 1, @last_check)
  ON CONFLICT(user_id, player) DO UPDATE SET raid_checks = raid_checks + 1, last_raid_check = @last_check,
    uuid = CASE WHEN uuid = '' THEN @uuid ELSE uuid END
`));

export const topWallCheckers = db.prepare(
  `SELECT player, display_name, checks, raid_checks, last_check FROM wall_stats WHERE user_id = ?
   ORDER BY checks DESC, player ASC LIMIT 10`
);
// Who checked most recently. Read from the table rather than tracked in memory so the {player}
// placeholder still resolves after a restart.
export const lastWallChecker = db.prepare(
  `SELECT player, display_name, checks, raid_checks FROM wall_stats WHERE user_id = ?
   ORDER BY last_check DESC LIMIT 1`
);
export const lastRaidChecker = db.prepare(
  `SELECT player, display_name, checks, raid_checks FROM wall_stats WHERE user_id = ? AND last_raid_check > 0
   ORDER BY last_raid_check DESC LIMIT 1`
);
export const allWallCheckers = db.prepare(
  `SELECT player, display_name, checks, raid_checks, last_check FROM wall_stats WHERE user_id = ?
   ORDER BY checks DESC, player ASC`
);

export const listWallPlayers = db.prepare(
  `SELECT player, display_name, verified, label, added_at, tax, tax_admin, discord_id, dm_channels
   FROM wall_players WHERE user_id = ? ORDER BY player ASC`
);
const _displayStmts = ['wall_stats', 'wall_players'].map((t) => db.prepare(
  `UPDATE ${t} SET display_name = @name WHERE user_id = @user_id AND player = @player AND display_name != @name`
));
/** Set the real-case name on both the stats and roster rows. Returns how many rows changed. */
export const setDisplayName = (name, user_id, player) =>
  _displayStmts.reduce((n, s) => n + s.run({ name, user_id, player }).changes, 0);
export const missingDisplayNames = db.prepare(`
  SELECT user_id, player, MAX(uuid) AS uuid FROM (
    SELECT user_id, player, uuid FROM wall_stats WHERE display_name = ''
    UNION ALL SELECT user_id, player, uuid FROM wall_players WHERE display_name = ''
  ) WHERE player NOT LIKE '~%' GROUP BY user_id, player
`);
export const getWallPlayer = db.prepare(
  `SELECT * FROM wall_players WHERE user_id = ? AND player = ?`
);
export const upsertWallPlayer = withUuid(db.prepare(`
  INSERT INTO wall_players (user_id, player, uuid, verified, label, added_at)
  VALUES (@user_id, @player, @uuid, @verified, @label, @added_at)
  ON CONFLICT(user_id, player) DO UPDATE SET verified = @verified,
    label = CASE WHEN @label = '' THEN label ELSE @label END,
    uuid = CASE WHEN uuid = '' THEN @uuid ELSE uuid END
`));
// ---- Tax ----
export const updateWallPlayerTax = db.prepare(
  `UPDATE wall_players SET tax = @tax, tax_admin = @tax_admin, discord_id = @discord_id, label = @label,
     dm_channels = @dm_channels
   WHERE user_id = @user_id AND player = @player`
);
export const setPostedBans = db.prepare(`
  INSERT INTO wall_state (user_id, posted_bans) VALUES (?, ?)
  ON CONFLICT(user_id) DO UPDATE SET posted_bans = excluded.posted_bans
`);
// ---- Tax ledger ----
export const currentTax = db.prepare(`SELECT * FROM taxes WHERE user_id = ? AND ended_at = 0 ORDER BY id DESC LIMIT 1`);
export const lastTax = db.prepare(`SELECT * FROM taxes WHERE user_id = ? ORDER BY id DESC LIMIT 1`);
const _insertTax = db.prepare(`
  INSERT INTO taxes (user_id, name, amount, late_amount, started_at, due_at, last_reminder_at, started_by)
  VALUES (@user_id, @name, @amount, @late_amount, @started_at, @due_at, @last_reminder_at, @started_by)
`);
const _insertDue = db.prepare(`INSERT OR IGNORE INTO tax_dues (tax_id, user_id, player, status) VALUES (?, ?, ?, ?)`);
/** A new tax plus one '' due per listed player, in one step. Returns the tax id. */
export const insertTax = db.transaction((tax, players) => {
  const id = Number(_insertTax.run(tax).lastInsertRowid);
  for (const p of players) _insertDue.run(id, tax.user_id, p, '');
  return id;
});
export const duesForTax = db.prepare(`SELECT player, status FROM tax_dues WHERE tax_id = ? ORDER BY player`);
/** Every unsettled due ('' or 'claimed') with its tax, the running one included. */
export const openDues = db.prepare(`
  SELECT d.tax_id, d.player, d.status, t.amount, t.late_amount, t.due_at, t.ended_at, t.ended_early
  FROM tax_dues d JOIN taxes t ON t.id = d.tax_id
  WHERE d.user_id = ? AND d.status IN ('', 'claimed') ORDER BY d.tax_id
`);
export const setDueStatus = db.prepare(`UPDATE tax_dues SET status = ? WHERE tax_id = ? AND player = ?`);
export const endTaxRow = db.prepare(`UPDATE taxes SET ended_at = ?, ended_early = ? WHERE id = ?`);
export const setTaxReminderAt = db.prepare(`UPDATE taxes SET last_reminder_at = ? WHERE id = ?`);
export const setTaxLateNoted = db.prepare(`UPDATE taxes SET late_noted = 1 WHERE id = ?`);
/** Ended-normally taxes whose 24h grace ran out but the board hasn't been redrawn for yet. */
export const taxesPastGrace = db.prepare(
  `SELECT id FROM taxes WHERE user_id = ? AND ended_at > 0 AND ended_early = 0 AND late_noted = 0 AND ended_at <= ?`
);
export const setTaxBoardMsg = db.prepare(`
  INSERT INTO wall_state (user_id, tax_board_msg) VALUES (?, ?)
  ON CONFLICT(user_id) DO UPDATE SET tax_board_msg = excluded.tax_board_msg
`);
export const listTaxPresets = db.prepare(`SELECT * FROM tax_presets WHERE user_id = ? ORDER BY name COLLATE NOCASE`);
export const getTaxPreset = db.prepare(`SELECT * FROM tax_presets WHERE user_id = ? AND id = ?`);
export const insertTaxPreset = db.prepare(`
  INSERT INTO tax_presets (user_id, name, amount, late_amount, duration_ms)
  VALUES (@user_id, @name, @amount, @late_amount, @duration_ms)
`);
export const deleteTaxPreset = db.prepare(`DELETE FROM tax_presets WHERE user_id = ? AND id = ?`);
export const listTaxUpgrades = db.prepare(`SELECT * FROM tax_upgrades WHERE user_id = ? ORDER BY name COLLATE NOCASE`);
export const insertTaxUpgrade = db.prepare(`INSERT INTO tax_upgrades (user_id, name, cost) VALUES (@user_id, @name, @cost)`);
export const deleteTaxUpgrade = db.prepare(`DELETE FROM tax_upgrades WHERE user_id = ? AND id = ?`);

// One-time move of a tax running under the old single-tax columns into the ledger.
{
  const old = db.prepare(`SELECT * FROM wall_state WHERE tax_due_at > 0`).all();
  for (const w of old) {
    if (currentTax.get(w.user_id)) continue;
    const players = db.prepare(`SELECT player, tax_status FROM wall_players WHERE user_id = ? AND tax = 1`).all(w.user_id);
    const id = insertTax({
      user_id: w.user_id, name: '', amount: w.tax_amount, late_amount: w.tax_amount, started_at: w.tax_started_at,
      due_at: w.tax_due_at, last_reminder_at: w.tax_last_reminder_at, started_by: w.tax_started_by,
    }, players.map((p) => p.player));
    for (const p of players) if (p.tax_status) setDueStatus.run(p.tax_status, id, p.player);
    db.prepare(`UPDATE wall_state SET tax_due_at = 0 WHERE user_id = ?`).run(w.user_id);
  }
}

export const insertReport = db.prepare(
  `INSERT INTO reports (user_id, player, about, text, anonymous, kind, created_at)
   VALUES (@user_id, @player, @about, @text, @anonymous, @kind, @created_at)`
);
export const listReports = db.prepare(
  `SELECT id, player, about, text, anonymous, kind, created_at FROM reports WHERE user_id = ? ORDER BY id DESC LIMIT 200`
);
export const deleteWallPlayer = db.prepare(
  `DELETE FROM wall_players WHERE user_id = ? AND player = ?`
);

// Identity is the UUID; `player` is just the name we last saw it under. Called on every DM, so a
// renamed player's stats and roster entry follow them to the new name. A row already sitting on
// the new name that belongs to someone else (the name's previous owner, or an untagged legacy row
// when we already have a tagged one) is parked under `~<uuid or old name>` so it can't absorb
// this player's checks; its owner gets it back the next time they message the bot.
const _linkStmts = Object.fromEntries(['wall_stats', 'wall_players'].map((t) => [t, {
  byUuid: db.prepare(`SELECT player FROM ${t} WHERE user_id = ? AND uuid = ?`),
  byName: db.prepare(`SELECT uuid FROM ${t} WHERE user_id = ? AND player = ?`),
  adopt: db.prepare(`UPDATE ${t} SET uuid = ? WHERE user_id = ? AND player = ?`),
  rename: db.prepare(`UPDATE ${t} SET player = ? WHERE user_id = ? AND player = ?`),
}]));
const _renameDues = db.prepare(`UPDATE tax_dues SET player = ? WHERE user_id = ? AND player = ?`);
export const linkPlayerUuid = db.transaction((userId, uuid, player) => {
  const renamed = [];
  for (const [table, q] of Object.entries(_linkStmts)) {
    const mine = q.byUuid.get(userId, uuid);
    if (mine?.player === player) continue;
    const other = q.byName.get(userId, player);
    if (other && !other.uuid && !mine) {
      q.adopt.run(uuid, userId, player); // pre-UUID row under this name: it's ours now
      continue;
    }
    if (other) {
      q.rename.run(`~${other.uuid || player}`, userId, player);
      if (table === 'wall_players') _renameDues.run(`~${other.uuid || player}`, userId, player);
    }
    if (mine) {
      q.rename.run(player, userId, mine.player);
      if (table === 'wall_players') {
        _renameDues.run(player, userId, mine.player); // tax debt follows the player, like the roster row
        renamed.push(mine.player);
      }
    }
  }
  return renamed; // old roster names, for the console
});

// Clear the scoreboard for one user in a single atomic step. Deliberately leaves wall_players
// alone: a map reset wipes scores, not who is authorized to log a check.
const _clearWallStats = db.prepare(`DELETE FROM wall_stats WHERE user_id = ?`);
const _zeroWallState = db.prepare(
  `UPDATE wall_state SET total_checks = 0, last_check_at = 0, last_raid_check_at = 0 WHERE user_id = ?`
);
export const resetWallStats = db.transaction((userId) => {
  _clearWallStats.run(userId);
  _zeroWallState.run(userId);
});

export default db;

// ---- Chat log ----
// Days are bucketed on the Node process's local clock (TZ in .env), like quiet hours.
export const CHAT_KEEP_DAYS = 30;
const CHAT_LIMIT = 5000;
const chatCols = `id, account_id AS accountId, username, kind, text, ts, date(ts / 1000, 'unixepoch', 'localtime') AS day`;
const insertChat = db.prepare(
  `INSERT INTO chat_log (user_id, account_id, username, kind, text, ts) VALUES (?, ?, ?, ?, ?, ?)`
);
export function logChatLine(userId, { accountId, username, kind, text, ts }) {
  insertChat.run(userId, accountId ?? null, username || '', kind || 'system', String(text), ts);
}
// ponytail: GROUP BY scans the whole log; fine at 30 days, add a day column if it gets slow.
export const listChatDays = db.prepare(`
  SELECT date(ts / 1000, 'unixepoch', 'localtime') AS day, COUNT(*) AS count
  FROM chat_log WHERE user_id = ? GROUP BY day ORDER BY day DESC
`);
const chatRange = db.prepare(
  `SELECT ${chatCols} FROM chat_log WHERE user_id = ? AND ts >= ? AND ts < ? ORDER BY id DESC LIMIT ${CHAT_LIMIT}`
);
/** Lines for one local day ('YYYY-MM-DD'), oldest first, capped to the newest CHAT_LIMIT. */
export function chatForDay(userId, day) {
  const start = new Date(`${day}T00:00:00`);
  if (Number.isNaN(start.getTime())) return [];
  const end = new Date(start); end.setDate(end.getDate() + 1);
  return chatRange.all(userId, start.getTime(), end.getTime()).reverse();
}
const chatSearch = db.prepare(
  `SELECT ${chatCols} FROM chat_log WHERE user_id = ? AND text LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 1000`
);
/** Case-insensitive substring search across every kept day, newest 1000 hits, oldest first. */
export function searchChat(userId, q) {
  const like = '%' + String(q).replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  return chatSearch.all(userId, like).reverse();
}
const pruneChatStmt = db.prepare(`DELETE FROM chat_log WHERE ts < ?`);
const pruneFactionLogStmt = db.prepare(`DELETE FROM faction_watch_log WHERE at < ?`);
export function pruneChat() {
  pruneChatStmt.run(Date.now() - CHAT_KEEP_DAYS * 24 * 60 * 60 * 1000);
  pruneFactionLogStmt.run(Date.now() - CHAT_KEEP_DAYS * 24 * 60 * 60 * 1000);
}
