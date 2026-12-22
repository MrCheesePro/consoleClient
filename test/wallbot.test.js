import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// db.js opens its database at import time, so point it at a throwaway file first.
const TMP_DB = path.join(os.tmpdir(), `wallbot-test-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = TMP_DB;

const db = await import('../server/db/db.js');
const {
  default: WallBot, parseChatLine, compileTriggers, isQuietHours, normalizePlayer,
  fillPlaceholders, formatDuration, formatClock,
  RAID_OUTPOST_CLAIMED_RE, RAID_OUTPOST_LOST_RE, formatCheckBoard, cleanUuid,
  parseMatchQuery, matchCommand, MINOR_RE, buildMatchProfile, owedFor, formatTaxBoard,
} = await import('../server/bots/WallBot.js');

const USER = 'local';

process.on('exit', () => {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TMP_DB + suffix); } catch { /* already gone */ }
  }
});

// ---- parseChatLine ----

test('the "chat" pattern handles common public chat formats', () => {
  const cases = [
    ['Notch: check', 'Notch', 'check'],
    ['[Member] Notch: check', 'Notch', 'check'],
    ['[F] [Officer] Steve: verify 123456', 'Steve', 'verify 123456'],
    ['Notch > hi there', 'Notch', 'hi there'],
    ['§7[Member] §fNotch§7: check', 'Notch', 'check'],
  ];
  for (const [line, player, message] of cases) {
    const out = parseChatLine(line, 'chat');
    assert.ok(out, `expected a match for: ${line}`);
    assert.equal(out.player, player);
    assert.equal(out.message, message);
  }
});

// ---- DM mode (the default) ----

test('the default pattern reads private messages sent to the bot', () => {
  const cases = [
    ['[captunnel] [alienplanet] [wzul -> me] walls', 'wzul', 'walls'],
    ['[wzul -> me] check', 'wzul', 'check'],
    ['[captunnel] [alienplanet] [wzul -> me] verify 123456', 'wzul', 'verify 123456'],
    ['[captunnel] [alienplanet] [Notch_99 -> me] walls', 'Notch_99', 'walls'],
    ['[captunnel] [alienplanet] [wzul -> You] walls', 'wzul', 'walls'],
  ];
  for (const [line, player, message] of cases) {
    const out = parseChatLine(line, '');
    assert.ok(out, `expected a match for: ${line}`);
    assert.equal(out.player, player);
    assert.equal(out.message, message);
  }
});

test('DM mode ignores public chat, so a stray word cannot fire a trigger', () => {
  assert.equal(parseChatLine('[captunnel] [alienplanet] [Member] wzul: walls', ''), null);
  assert.equal(parseChatLine('wzul: walls', ''), null);
  assert.equal(parseChatLine('wzul > walls', ''), null);
});

test('DM mode ignores the bot\'s own outgoing whispers', () => {
  // Our replies render as "[me -> player]", the mirror of what we listen for. If this matched,
  // the bot would answer itself in a loop.
  assert.equal(parseChatLine('[me -> wzul] Wall check!', ''), null);
  assert.equal(parseChatLine('[captunnel] [me -> wzul] Your verification code is 123456', ''), null);
});

test('parseChatLine ignores lines that are not player chat', () => {
  assert.equal(parseChatLine('Notch joined the game', ''), null);
  assert.equal(parseChatLine('', ''), null);
  assert.equal(parseChatLine(null, ''), null);
});

test('parseChatLine honors a custom pattern', () => {
  const out = parseChatLine('<Notch> check', '^<(\\w+)> (.*)$');
  assert.deepEqual(out, { player: 'Notch', message: 'check' });
});

test('parseChatLine falls back to the default pattern when the custom one is invalid', () => {
  // An unbalanced group would throw at compile time; it must not escape into the chat handler.
  const out = parseChatLine('[wzul -> me] check', '^(unclosed');
  assert.deepEqual(out, { player: 'wzul', message: 'check' });
});

// ---- compileTriggers / matchCommand ----
test('trigger and command settings take one variation per line', () => {
  const match = compileTriggers('walls\nchecked\n');
  assert.ok(match('checked'));
  assert.ok(match('ok walls'));
  assert.ok(!match('wallsss'));
  assert.equal(matchCommand('tax\ntaxes', 'Taxes 5m 24hr'), '5m 24hr');
  assert.equal(matchCommand('tax', 'tax'), '');
  assert.equal(matchCommand('tax', 'taxi'), null);
  assert.equal(matchCommand('', 'tax'), null);
  assert.equal(matchCommand('find me\nfind me a', 'find me a goth'), 'goth');
});


test('compileTriggers matches every word in a comma list', () => {
  const match = compileTriggers('check, checked, walls, wall');
  for (const message of ['check', 'checked', 'walls', 'wall', 'I checked the walls', 'CHECK']) {
    assert.equal(match(message), true, `expected a match for: ${message}`);
  }
});

test('compileTriggers does not fire on substrings', () => {
  const match = compileTriggers('check, wall');
  for (const message of ['checkers', 'rechecking', 'wallet', 'firewalls']) {
    assert.equal(match(message), false, `expected no match for: ${message}`);
  }
});

test('compileTriggers accepts a /regex/ literal', () => {
  const match = compileTriggers('/^\\s*wall\\w*\\b/');
  assert.equal(match('walls done'), true);
  assert.equal(match('the wall is fine'), false); // anchored, so mid-sentence does not count
});

test('compileTriggers falls back to the word list when the regex is broken', () => {
  const match = compileTriggers('/(unclosed/');
  // Read as a word list, the literal text still forms a usable (if odd) trigger word.
  assert.doesNotThrow(() => match('anything'));
  assert.equal(match('anything'), false);
});

test('compileTriggers with an empty setting matches nothing', () => {
  const match = compileTriggers('  ');
  assert.equal(match('check'), false);
});

// ---- isQuietHours ----

test('isQuietHours covers same-day and wrap-around windows', () => {
  const at = (h, m = 0) => new Date(2026, 0, 15, h, m);
  // Same-day window 00:00-14:00
  assert.equal(isQuietHours(at(3), '00:00', '14:00'), true);
  assert.equal(isQuietHours(at(15), '00:00', '14:00'), false);
  assert.equal(isQuietHours(at(14), '00:00', '14:00'), false); // end is exclusive
  // Wrap-around window 22:00-06:00
  assert.equal(isQuietHours(at(23), '22:00', '06:00'), true);
  assert.equal(isQuietHours(at(2), '22:00', '06:00'), true);
  assert.equal(isQuietHours(at(12), '22:00', '06:00'), false);
});

test('isQuietHours is disabled by a blank or malformed bound', () => {
  const noon = new Date(2026, 0, 15, 12);
  assert.equal(isQuietHours(noon, '', '14:00'), false);
  assert.equal(isQuietHours(noon, '00:00', ''), false);
  assert.equal(isQuietHours(noon, 'nonsense', '14:00'), false);
  assert.equal(isQuietHours(noon, '08:00', '08:00'), false); // empty window
});

// ---- authorization, cooldown, verification ----

function harness(overrides = {}) {
  db.updateSettings(USER, {
    wall_enabled: 1,
    wall_require_verified: 1,
    wall_trigger: 'check, checked, walls, wall',
    // These cases exercise the authorization / cooldown / verification logic, so they pin the
    // parser to "chat" and feed public-chat lines. DM mode gets its own end-to-end case below.
    wall_chat_pattern: 'chat',
    wall_verify_password: 'turtles',
    wall_to_minecraft: 0, // keep output on the console path so nothing is queued behind a timer
    wall_to_discord: 0,
    raid_enabled: 0,
    grace_period: 0,
    raid_outpost_faction: '',
    raid_outpost_trigger: 'raid',
    ...overrides,
  });
  const session = {
    account: { id: 'acc1', username: 'wallbot' },
    bot: { username: 'wallbot' },
    status: 'online',
    sendChat() {},
  };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  return { wb, session };
}

function clearWallTables() {
  db.resetWallStats(USER);
  // Outpost state is persisted too, and a live outpost would change every later reminder.
  db.upsertWallState.run({
    user_id: USER, total_checks: 0, last_check_at: 0,
    raid_outpost_state: 'IDLE', raid_outpost_holder: '', raid_outpost_claimed_at: 0, last_raid_check_at: 0,
  });
  for (const row of db.listWallPlayers.all(USER)) db.deleteWallPlayer.run(USER, row.player);
}

function clearTaxes() {
  db.default.exec(`DELETE FROM tax_dues; DELETE FROM taxes; DELETE FROM tax_presets; UPDATE wall_state SET tax_board_msg = ''`);
}

test('an unauthorized player\'s trigger writes nothing', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    wb.handleChat(USER, session, '[Member] Notch: check');
    assert.deepEqual(db.allWallCheckers.all(USER), []);
    assert.equal(db.getWallState.get(USER)?.total_checks || 0, 0);
  } finally { wb.stopAll(); }
});

test('the password issues a code but does not verify on its own', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    wb.handleChat(USER, session, 'Notch: verify turtles');
    const pending = wb.users.get(USER).pendingCodes.get('notch');
    assert.ok(pending, 'expected a pending code');
    assert.match(pending.code, /^\d{6}$/, 'code should be six digits');
    assert.equal(db.getWallPlayer.get(USER, 'notch'), undefined,
      'the password alone must not grant access');
  } finally { wb.stopAll(); }
});

test('the issued code completes verification', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    wb.handleChat(USER, session, 'Notch: verify turtles');
    const { code } = wb.users.get(USER).pendingCodes.get('notch');

    wb.handleChat(USER, session, `Notch: verify ${code}`);
    assert.equal(db.getWallPlayer.get(USER, 'notch').verified, 1);
    assert.equal(wb.users.get(USER).pendingCodes.has('notch'), false, 'code should be consumed');
  } finally { wb.stopAll(); }
});

test('the code expires after 15 minutes', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    wb.handleChat(USER, session, 'Notch: verify turtles');
    const pending = wb.users.get(USER).pendingCodes.get('notch');

    // Confirm the window really is 15 minutes, then age it past the edge.
    const ttlMinutes = Math.round((pending.expiresAt - Date.now()) / 60000);
    assert.equal(ttlMinutes, 15);
    pending.expiresAt = Date.now() - 1;

    wb.handleChat(USER, session, `Notch: verify ${pending.code}`);
    assert.equal(db.getWallPlayer.get(USER, 'notch'), undefined, 'an expired code must not work');
  } finally { wb.stopAll(); }
});

test('re-sending the password repeats the same code instead of minting a new one', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    wb.handleChat(USER, session, 'Notch: verify turtles');
    const first = wb.users.get(USER).pendingCodes.get('notch').code;
    wb.handleChat(USER, session, 'Notch: verify turtles');
    const second = wb.users.get(USER).pendingCodes.get('notch').code;
    assert.equal(second, first);
  } finally { wb.stopAll(); }
});

test('a code issued to one player cannot verify another', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    wb.handleChat(USER, session, 'Notch: verify turtles');
    const { code } = wb.users.get(USER).pendingCodes.get('notch');

    wb.handleChat(USER, session, `Steve: verify ${code}`);
    assert.equal(db.getWallPlayer.get(USER, 'steve'), undefined, 'steve must not be verified');
    assert.equal(db.getWallPlayer.get(USER, 'notch'), undefined, 'notch has not confirmed yet');
  } finally { wb.stopAll(); }
});

test('a wrong password issues no code and does not verify', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    wb.handleChat(USER, session, 'Notch: verify hunter2');
    assert.equal(db.getWallPlayer.get(USER, 'notch'), undefined);
    assert.equal(wb.users.get(USER).pendingCodes.has('notch'), false, 'no code for a bad password');
  } finally { wb.stopAll(); }
});

test('a wrong code does not verify', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    wb.handleChat(USER, session, 'Notch: verify turtles');
    const { code } = wb.users.get(USER).pendingCodes.get('notch');
    const wrong = code === '000000' ? '111111' : '000000';

    wb.handleChat(USER, session, `Notch: verify ${wrong}`);
    assert.equal(db.getWallPlayer.get(USER, 'notch'), undefined);
  } finally { wb.stopAll(); }
});

test('the password is case-sensitive and ignores surrounding whitespace', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    wb.handleChat(USER, session, 'Notch: verify TURTLES');
    assert.equal(wb.users.get(USER).pendingCodes.has('notch'), false, 'wrong case must not pass');

    wb.handleChat(USER, session, 'Steve: verify   turtles  ');
    assert.ok(wb.users.get(USER).pendingCodes.has('steve'), 'padding should be trimmed');
  } finally { wb.stopAll(); }
});

test('an all-digit password is not mistaken for a code', () => {
  clearWallTables();
  const { wb, session } = harness({ wall_verify_password: '123456' });
  try {
    wb.handleChat(USER, session, 'Notch: verify 123456');
    const pending = wb.users.get(USER).pendingCodes.get('notch');
    assert.ok(pending, 'a six-digit password should still issue a code');
    assert.equal(db.getWallPlayer.get(USER, 'notch'), undefined, 'and must not verify outright');

    wb.handleChat(USER, session, `Notch: verify ${pending.code}`);
    assert.equal(db.getWallPlayer.get(USER, 'notch').verified, 1);
  } finally { wb.stopAll(); }
});

test('with no password set, self-verification fails shut', () => {
  clearWallTables();
  const { wb, session } = harness({ wall_verify_password: '' });
  try {
    wb.handleChat(USER, session, 'Notch: verify');
    wb.handleChat(USER, session, 'Notch: verify anything');
    assert.equal(db.getWallPlayer.get(USER, 'notch'), undefined,
      'a blank password must close self-verification, not open it to everyone');
  } finally { wb.stopAll(); }
});

test('wrong guesses are rate limited', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    for (let i = 0; i < 10; i++) wb.handleChat(USER, session, `Notch: verify guess${i}`);
    const attempts = wb.users.get(USER).verifyAttempts.get('notch');
    assert.equal(attempts.length, 5, 'should stop recording after the hourly cap');

    // Locked out even with the correct password once the cap is hit — no code is issued.
    wb.handleChat(USER, session, 'Notch: verify turtles');
    assert.equal(wb.users.get(USER).pendingCodes.has('notch'), false);
    assert.equal(db.getWallPlayer.get(USER, 'notch'), undefined);
  } finally { wb.stopAll(); }
});

test('a successful verification clears the attempt counter', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    for (let i = 0; i < 3; i++) wb.handleChat(USER, session, `Notch: verify guess${i}`);
    wb.handleChat(USER, session, 'Notch: verify turtles');
    const { code } = wb.users.get(USER).pendingCodes.get('notch');
    wb.handleChat(USER, session, `Notch: verify ${code}`);

    assert.equal(db.getWallPlayer.get(USER, 'notch').verified, 1);
    assert.equal(wb.users.get(USER).verifyAttempts.has('notch'), false,
      'earlier fumbles should not count against them afterwards');
  } finally { wb.stopAll(); }
});

test('asking how to verify does not spend an attempt', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    for (let i = 0; i < 5; i++) wb.handleChat(USER, session, 'Notch: verify');
    assert.equal(wb.users.get(USER).verifyAttempts.get('notch'), undefined,
      'a bare "verify" is a help request, not a guess');

    wb.handleChat(USER, session, 'Notch: verify turtles');
    const { code } = wb.users.get(USER).pendingCodes.get('notch');
    wb.handleChat(USER, session, `Notch: verify ${code}`);
    assert.ok(db.getWallPlayer.get(USER, 'notch')?.verified);
  } finally { wb.stopAll(); }
});

test('a verified player is counted once, then blocked by the cooldown', () => {
  clearWallTables();
  const { wb, session } = harness();
  try {
    db.upsertWallPlayer.run({ user_id: USER, player: 'notch', verified: 1, label: '', added_at: Date.now() });

    wb.handleChat(USER, session, '[Member] Notch: check');
    assert.equal(db.getWallPlayer.get(USER, 'notch').verified, 1);
    assert.equal(db.allWallCheckers.all(USER).find((r) => r.player === 'notch').checks, 1);

    wb.handleChat(USER, session, '[Member] Notch: walls');
    assert.equal(db.allWallCheckers.all(USER).find((r) => r.player === 'notch').checks, 1,
      'a second check inside the cooldown must not count');
  } finally { wb.stopAll(); }
});

test('with verification off, any player counts', () => {
  clearWallTables();
  const { wb, session } = harness({ wall_require_verified: 0 });
  try {
    wb.handleChat(USER, session, 'Randomguy: check');
    assert.equal(db.allWallCheckers.all(USER).find((r) => r.player === 'randomguy').checks, 1);
  } finally { wb.stopAll(); }
});

test('DM mode end to end: verify by whisper, then log a check by whisper', () => {
  clearWallTables();
  const { wb, session } = harness({ wall_chat_pattern: '' }); // '' = DM, the shipping default
  try {
    // A public-chat trigger must be ignored entirely in DM mode.
    wb.handleChat(USER, session, '[captunnel] [alienplanet] [Member] wzul: walls');
    assert.deepEqual(db.allWallCheckers.all(USER), [], 'public chat must not count in DM mode');

    // Verify over whisper: password first, then the code it hands back.
    wb.handleChat(USER, session, '[captunnel] [alienplanet] [wzul -> me] verify turtles');
    const { code } = wb.users.get(USER).pendingCodes.get('wzul');
    assert.equal(db.getWallPlayer.get(USER, 'wzul'), undefined, 'password alone is not enough');

    wb.handleChat(USER, session, `[captunnel] [alienplanet] [wzul -> me] verify ${code}`);
    assert.equal(db.getWallPlayer.get(USER, 'wzul').verified, 1);

    // Now a whispered trigger counts.
    wb.handleChat(USER, session, '[captunnel] [alienplanet] [wzul -> me] walls');
    assert.equal(db.allWallCheckers.all(USER).find((r) => r.player === 'wzul').checks, 1);
  } finally { wb.stopAll(); }
});

test('the whisper command is configurable', () => {
  clearWallTables();
  const sent = [];
  db.updateSettings(USER, {
    wall_enabled: 1, wall_require_verified: 1, wall_chat_pattern: '',
    wall_to_minecraft: 1, wall_to_discord: 0, wall_msg_command: '/w',
  });
  const session = {
    account: { id: 'acc1', username: 'wallbot' },
    bot: { username: 'wallbot' },
    status: 'online',
    sendChat: (m) => sent.push(m),
  };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  try {
    wb._whisper(USER, 'wzul', 'hello');
    // _enqueue spaces sends behind a timer; read the queued line directly.
    const queued = wb.users.get(USER).queue.concat(sent);
    assert.ok(queued.some((l) => l.startsWith('/w wzul ')), `expected /w, got: ${JSON.stringify(queued)}`);
  } finally { wb.stopAll(); }
});

test('the bot ignores its own chat', () => {
  clearWallTables();
  const { wb, session } = harness({ wall_require_verified: 0 });
  try {
    wb.handleChat(USER, session, 'wallbot: check');
    assert.deepEqual(db.allWallCheckers.all(USER), []);
  } finally { wb.stopAll(); }
});

// ---- reset ----

test('resetWallStats zeroes the scoreboard but keeps the roster', () => {
  clearWallTables();
  db.upsertWallPlayer.run({ user_id: USER, player: 'notch', verified: 1, label: 'YK', added_at: Date.now() });
  db.incWallCheck.run({ user_id: USER, player: 'notch', last_check: Date.now() });
  db.upsertWallState.run({
    user_id: USER, total_checks: 1, last_check_at: Date.now(),
    raid_outpost_state: 'IDLE', raid_outpost_holder: '', raid_outpost_claimed_at: 0, last_raid_check_at: 0,
  });

  db.resetWallStats(USER);

  assert.deepEqual(db.allWallCheckers.all(USER), []);
  assert.equal(db.getWallState.get(USER).total_checks, 0);
  assert.equal(db.listWallPlayers.all(USER).length, 1, 'the roster must survive a reset');
  assert.equal(db.getWallPlayer.get(USER, 'notch').verified, 1);
});

// ---- reminder templates ----

test('fillPlaceholders substitutes known keys and leaves unknown ones alone', () => {
  const out = fillPlaceholders(
    'WALLS : {minutes}m since check, {total} total, last {player}, keep {mystery}',
    { minutes: 12, total: 40, player: 'wzul' },
  );
  assert.equal(out, 'WALLS : 12m since check, 40 total, last wzul, keep {mystery}');
});

test('fillPlaceholders handles a repeated key and a template with none', () => {
  assert.equal(fillPlaceholders('{minutes}/{minutes}', { minutes: 5 }), '5/5');
  assert.equal(fillPlaceholders('Check Walls', { minutes: 5 }), 'Check Walls');
  assert.equal(fillPlaceholders(null, { minutes: 5 }), '');
});

test('a multi-line reminder sends one chat message per line, with minutes filled in', () => {
  clearWallTables();
  const sent = [];
  db.updateSettings(USER, {
    wall_enabled: 1,
    wall_to_minecraft: 1,
    wall_to_discord: 0,
    wall_interval_ms: 30000,
    wall_quiet_start: '',
    wall_quiet_end: '',
    wall_reminder_message: 'Check Walls\n/msg captunnel WALLS : Minutes since last checked: {minutes}',
  });
  const session = {
    account: { id: 'acc1', username: 'wallbot' },
    bot: { username: 'wallbot' },
    status: 'online',
    sendChat: (m) => sent.push(m),
  };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    state.lastCheckAt = Date.now() - 12 * 60 * 1000; // 12 minutes ago

    wb._tick();

    // _enqueue spaces sends behind a timer, so read the queue plus anything already flushed.
    const lines = wb.users.get(USER).queue.concat(sent);
    assert.deepEqual(lines, [
      'Check Walls',
      '/msg captunnel WALLS : Minutes since last checked: 12',
    ]);
  } finally { wb.stopAll(); }
});

test('a one-line reminder fills in both {minutes} and {player}', () => {
  clearWallTables();
  const sent = [];
  db.updateSettings(USER, {
    wall_enabled: 1, wall_to_minecraft: 1, wall_to_discord: 0,
    wall_interval_ms: 30000, wall_quiet_start: '', wall_quiet_end: '',
    wall_reminder_message: 'Check Walls /msg captunnel WALLS : Minutes since last checked: {minutes} by {player}',
  });
  // Someone checked, so {player} has a real answer.
  db.incWallCheck.run({ user_id: USER, player: 'wzul', last_check: Date.now() });

  const session = {
    account: { id: 'acc1', username: 'wallbot' },
    bot: { username: 'wallbot' },
    status: 'online',
    sendChat: (m) => sent.push(m),
  };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    state.lastCheckAt = Date.now() - 7 * 60 * 1000;

    wb._tick();
    const lines = wb.users.get(USER).queue.concat(sent);
    assert.deepEqual(lines, [
      'Check Walls /msg captunnel WALLS : Minutes since last checked: 7 by wzul',
    ]);
  } finally { wb.stopAll(); }
});

test('{player} survives a restart, and reads "nobody" before any check', () => {
  clearWallTables();
  // Nothing recorded yet.
  assert.equal(db.lastWallChecker.get(USER), undefined);

  db.incWallCheck.run({ user_id: USER, player: 'steve', last_check: Date.now() - 5000 });
  db.incWallCheck.run({ user_id: USER, player: 'wzul', last_check: Date.now() });
  // Most recent wins, and it comes from the table rather than process memory.
  assert.equal(db.lastWallChecker.get(USER).player, 'wzul');
});

test('the reminder no longer has an elapsed-time suffix appended behind the template', () => {
  clearWallTables();
  const sent = [];
  db.updateSettings(USER, {
    wall_enabled: 1, wall_to_minecraft: 1, wall_to_discord: 0,
    wall_interval_ms: 30000, wall_quiet_start: '', wall_quiet_end: '',
    wall_reminder_message: 'Check Walls',
  });
  const session = {
    account: { id: 'acc1', username: 'wallbot' },
    bot: { username: 'wallbot' },
    status: 'online',
    sendChat: (m) => sent.push(m),
  };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    state.lastCheckAt = Date.now() - 9 * 60 * 1000;

    wb._tick();
    const lines = wb.users.get(USER).queue.concat(sent);
    assert.deepEqual(lines, ['Check Walls'], 'the template is sent verbatim');
  } finally { wb.stopAll(); }
});

// ---- reminder cadence vs. elapsed time ----

function tickHarness(overrides = {}) {
  const sent = [];
  db.updateSettings(USER, {
    wall_enabled: 1, wall_to_minecraft: 1, wall_to_discord: 0,
    wall_interval_ms: 30000, wall_quiet_start: '', wall_quiet_end: '',
    wall_reminder_message: '{minutes}',
    ...overrides,
  });
  const session = {
    account: { id: 'acc1', username: 'wallbot' },
    bot: { username: 'wallbot' },
    status: 'online',
    sendChat: (m) => sent.push(m),
  };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  const drain = () => {
    const out = wb.users.get(USER).queue.concat(sent);
    wb.users.get(USER).queue.length = 0;
    sent.length = 0;
    return out;
  };
  return { wb, drain };
}

test('minutes unchecked keeps climbing across repeated reminders', () => {
  clearWallTables();
  const { wb, drain } = tickHarness();
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    state.lastCheckAt = Date.now() - 60 * 60 * 1000; // an hour since anyone checked

    wb._tick();
    assert.deepEqual(drain(), ['60'], 'first reminder reports the real elapsed time');

    // Let the repeat interval lapse and fire again. The elapsed figure must not reset.
    state.lastReminderAt = Date.now() - 31000;
    wb._tick();
    assert.deepEqual(drain(), ['60'], 'second reminder still measures from the last real check');
  } finally { wb.stopAll(); }
});

test('a reminder does not overwrite the stored last-check time', () => {
  clearWallTables();
  const { wb } = tickHarness();
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    const checkedAt = Date.now() - 45 * 60 * 1000;
    state.lastCheckAt = checkedAt;

    wb._tick();
    assert.equal(state.lastCheckAt, checkedAt, 'the last-check clock must not move when we speak');
    assert.ok(state.lastReminderAt > 0, 'the reminder clock is what advances');
  } finally { wb.stopAll(); }
});

test('reminders repeat no faster than the interval', () => {
  clearWallTables();
  const { wb, drain } = tickHarness();
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    state.lastCheckAt = Date.now() - 60 * 60 * 1000;

    wb._tick();
    assert.equal(drain().length, 1);
    wb._tick(); // immediately again — inside the interval
    assert.equal(drain().length, 0, 'must not repeat until the interval lapses');
  } finally { wb.stopAll(); }
});

test('a real check restarts the reminder cycle', () => {
  clearWallTables();
  const { wb } = tickHarness({ wall_require_verified: 0, wall_chat_pattern: 'chat' });
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    state.lastCheckAt = Date.now() - 60 * 60 * 1000;
    wb._tick();
    assert.ok(state.lastReminderAt > 0);

    // Must be the same object handleChat will resolve — it compares session identity.
    wb.handleChat(USER, wb.resolveSession(USER), 'Notch: check');
    assert.equal(state.lastReminderAt, 0, 'the cycle resets so the next reminder is a fresh one');
  } finally { wb.stopAll(); }
});

// ---- check confirmation ----

test('the check confirmation follows its own template', () => {
  clearWallTables();
  const { wb, drain } = tickHarness({
    wall_require_verified: 0,
    wall_chat_pattern: 'chat',
    wall_check_message: 'Walls checked by {player} [{checks}]',
  });
  try {
    const session = wb.resolveSession(USER);
    wb.handleChat(USER, session, 'AceSoft: check');
    assert.deepEqual(drain(), ['Walls checked by AceSoft [1]']);

    // A second check by the same player reports their running count.
    wb.users.get(USER).cooldowns.clear();
    wb.handleChat(USER, session, 'AceSoft: check');
    assert.deepEqual(drain(), ['Walls checked by AceSoft [2]']);
  } finally { wb.stopAll(); }
});

// ---- Discord routing ----

function discordHarness(overrides) {
  db.updateSettings(USER, {
    wall_enabled: 1, raid_enabled: 1,
    wall_to_minecraft: 0,
    wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
    raid_delay_ms: 3000,
    raid_message: 'RAID ALERT',
    ...overrides,
  });
  const session = {
    account: { id: 'acc1', username: 'wallbot' },
    bot: { username: 'wallbot' },
    status: 'online',
    sendChat() {},
  };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  const posts = [];
  wb._postDiscord = (userId, webhook, text) => { posts.push({ webhook, text }); };
  return { wb, posts };
}

test('raid alerts go to their own webhook when one is configured', () => {
  const { wb, posts } = discordHarness({
    raid_to_discord: 1, raid_discord_webhook: 'https://discord.test/raid',
  });
  try {
    wb._send(USER, 'routine wall reminder');
    wb._beginRaid(USER, db.getSettings.get(USER), null);

    assert.equal(posts[0].webhook, 'https://discord.test/wall', 'wall traffic uses the wall hook');
    assert.equal(posts[1].webhook, 'https://discord.test/raid', 'the raid uses the raid hook');
    assert.equal(posts[1].text, 'RAID ALERT');
  } finally { wb.stopAll(); }
});

test('a raid falls back to the wall webhook when its own URL is blank', () => {
  const { wb, posts } = discordHarness({
    raid_to_discord: 1, raid_discord_webhook: '',
  });
  try {
    wb._beginRaid(USER, db.getSettings.get(USER), null);
    assert.equal(posts.length, 1, 'the alert must not vanish');
    assert.equal(posts[0].webhook, 'https://discord.test/wall');
  } finally { wb.stopAll(); }
});

test('with the raid toggle off, raids follow the wall Discord settings', () => {
  const { wb, posts } = discordHarness({
    raid_to_discord: 0, raid_discord_webhook: 'https://discord.test/raid',
  });
  try {
    wb._beginRaid(USER, db.getSettings.get(USER), null);
    assert.equal(posts[0].webhook, 'https://discord.test/wall',
      'an unconfirmed raid hook must not be used');
  } finally { wb.stopAll(); }
});

test('a raid still reaches Discord when wall Discord output is switched off', () => {
  const { wb, posts } = discordHarness({
    wall_to_discord: 0,
    raid_to_discord: 1, raid_discord_webhook: 'https://discord.test/raid',
  });
  try {
    wb._send(USER, 'routine wall reminder');
    assert.equal(posts.length, 0, 'wall traffic stays off');

    wb._beginRaid(USER, db.getSettings.get(USER), null);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].webhook, 'https://discord.test/raid');
  } finally { wb.stopAll(); }
});

// ---- Discord embed payload ----
// These stub global fetch rather than _postDiscord, so the JSON actually sent is what's asserted.

async function capturePost(configure) {
  const posts = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    posts.push({ url: String(url), method: opts.method, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({ id: 'msg1' }) };
  };
  try {
    await configure();
    // _postDiscord is async and not awaited by _send; let the microtasks settle.
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    globalThis.fetch = realFetch;
  }
  return posts;
}

test('a reminder posts a Discord embed with title, colour, body and timestamp', async () => {
  clearWallTables();
  db.updateSettings(USER, {
    wall_enabled: 1, wall_to_minecraft: 0,
    wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
    wall_interval_ms: 30000, wall_quiet_start: '', wall_quiet_end: '',
    wall_reminder_message: 'Check Walls',
    wall_discord_message: 'Minutes Unchecked: **{minutes}**\nLast Checker: **{player}** (Total Checks: {checks})',
  });
  db.incWallCheck.run({ user_id: USER, player: 'acesoft', last_check: Date.now() });
  db.incWallCheck.run({ user_id: USER, player: 'acesoft', last_check: Date.now() });

  const session = { account: { id: 'a', username: 'wallbot' }, bot: { username: 'wallbot' }, status: 'online', sendChat() {} };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  try {
    const posts = await capturePost(async () => {
      const state = wb._stateFor(USER);
      state.wallActive = true;
      state.lastCheckAt = Date.now() - 255 * 60 * 1000;
      wb._tick();
    });

    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, 'https://discord.test/wall');
    const embed = posts[0].body.embeds[0];
    assert.equal(embed.title, 'Wall Check Alert!');
    assert.equal(embed.color, 0xED4245);
    assert.equal(embed.description,
      'Minutes Unchecked: **255**\nLast Checker: **acesoft** (Total Checks: 2)');
    assert.ok(!Number.isNaN(Date.parse(embed.timestamp)), 'timestamp must be ISO-8601');
    assert.equal(posts[0].body.content, undefined, 'an embed post carries no plain content');
  } finally { wb.stopAll(); }
});

test('a check posts a log embed to the logs channel', async () => {
  clearWallTables();
  db.updateSettings(USER, {
    wall_enabled: 1, wall_to_minecraft: 0, wall_require_verified: 0, wall_chat_pattern: 'chat',
    wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
    check_to_discord: 1, check_discord_webhook: 'https://discord.test/logs',
  });
  const session = { account: { id: 'a', username: 'noobtech' }, bot: { username: 'noobtech' }, status: 'online', sendChat() {} };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  try {
    // Give them some history and a gap since the previous check.
    db.incWallCheck.run({ user_id: USER, player: 'zghostx', last_check: Date.now() });
    const state = wb._stateFor(USER);
    state.lastCheckAt = Date.now() - ((6 * 3600) + (59 * 60) + 26) * 1000;

    const posts = await capturePost(async () => {
      wb.handleChat(USER, session, 'zGhostx: check');
    });

    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, 'https://discord.test/logs', 'goes to the logs channel, not wall');

    const embed = posts[0].body.embeds[0];
    assert.equal(embed.color, 0x22D3EE);
    assert.equal(embed.author.name, 'zGhostx recorded a WALL CHECK.');
    assert.match(embed.author.icon_url, /mc-heads\.net\/avatar\/zghostx/);
    assert.equal(embed.footer.text, 'noobtech');
    assert.ok(!Number.isNaN(Date.parse(embed.timestamp)));
    assert.equal(embed.description, undefined, 'fields say it all; no duplicate body line');

    const byName = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
    assert.match(byName['Clear at'], /^`\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}`$/);
    assert.equal(byName['Time since last check'], '`6h 59m 26s`');
    assert.equal(byName['Raid Checks'], '`0`');
    assert.equal(byName['Wall Checks'], '`2`');
  } finally { wb.stopAll(); }
});

test('checks fall back to the wall webhook when no logs channel is set', async () => {
  clearWallTables();
  db.updateSettings(USER, {
    wall_enabled: 1, wall_to_minecraft: 0, wall_require_verified: 0, wall_chat_pattern: 'chat',
    wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
    check_to_discord: 0, check_discord_webhook: '',
  });
  const session = { account: { id: 'a', username: 'noobtech' }, bot: { username: 'noobtech' }, status: 'online', sendChat() {} };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  try {
    const posts = await capturePost(async () => {
      wb.handleChat(USER, session, 'zGhostx: check');
    });
    assert.equal(posts.length, 1, 'the log must not vanish');
    assert.equal(posts[0].url, 'https://discord.test/wall');
  } finally { wb.stopAll(); }
});

// ---- factions leaderboard ----

const { parseLeaderboard } = await import('../server/bots/BotManager.js');

test('parseLeaderboard reads a tagged "Base Points" board', () => {
  // Verbatim from a real /f base reply, tags and all — this exact shape used to parse as nothing.
  const entries = parseLeaderboard([
    '[captunnel] Top Base Factions (1/5)',
    '[captunnel] 1. TurtleGang - 100,898 Base Points',
    '[captunnel] 2. RastaMouse - 73,376 Base Points',
    '[captunnel] 3. Zomboid - 56,144 Base Points',
    '[captunnel] 4. Dominion - 35,796 Base Points',
    '[captunnel] 5. EzBuckets - 11,867 Base Points',
    '[captunnel] 6. Thanos - 10,732 Base Points',
    '[captunnel] 7. RaidEvent - 9,000 Base Points',
    '[captunnel] 8. Certi - 7,225 Base Points',
    '[captunnel] 9. Tectonic - 6,894 Base Points',
    '[captunnel] 10. TBS - 6,286 Base Points',
    '[captunnel]',
  ]);

  assert.equal(entries.length, 10);
  assert.deepEqual(entries[0], { rank: 1, name: 'TurtleGang', points: 100898, gain: null });
  assert.deepEqual(entries[9], { rank: 10, name: 'TBS', points: 6286, gain: null });
});

test('parseLeaderboard still reads the untagged "Faction Points" board with gains', () => {
  const entries = parseLeaderboard([
    'Top Factions (1/5)',
    '1. TurtleGang - 189,101 Faction Points (+24,221)',
    '2. RastaMouse - 73,376 Faction Points (-1,004)',
  ]);
  assert.deepEqual(entries, [
    { rank: 1, name: 'TurtleGang', points: 189101, gain: 24221 },
    { rank: 2, name: 'RastaMouse', points: 73376, gain: -1004 },
  ]);
});

test('parseLeaderboard tolerates colour codes and bare "Points"', () => {
  const entries = parseLeaderboard([
    '§7[captunnel] §61. §fTurtleGang §7- §e100,898 Points',
  ]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'TurtleGang');
  assert.equal(entries[0].points, 100898);
});

test('parseLeaderboard ignores chatter and caps at ten', () => {
  assert.deepEqual(parseLeaderboard(['[captunnel] Top Base Factions (1/5)', 'hello', '']), []);
  const many = Array.from({ length: 15 }, (_, i) => `${i + 1}. F${i + 1} - ${i + 1} Base Points`);
  assert.equal(parseLeaderboard(many).length, 10);
});

test('the leaderboard posts a Discord embed and never echoes into Minecraft', async () => {
  clearWallTables();
  const sent = [];
  db.updateSettings(USER, {
    wall_enabled: 1, wall_to_minecraft: 1,
    wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
    leaderboard_to_discord: 1, leaderboard_discord_webhook: 'https://discord.test/board',
  });
  const session = { account: { id: 'a', username: 'captunnel' }, bot: { username: 'captunnel' }, status: 'online', sendChat: (m) => sent.push(m) };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  db.upsertLeaderboard.run({ user_id: USER, updated_at: 1, entries: '[]' });
  db.setLeaderboardMsg.run('', USER);
  try {
    const board = [
      { rank: 1, name: 'TurtleGang', points: 100898, gain: null },
      { rank: 2, name: 'RastaMouse', points: 73376, gain: -1004 },
    ];
    const posts = await capturePost(async () => { await wb.postLeaderboard(USER, board); });

    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, 'https://discord.test/board?wait=true', 'uses its own channel');
    assert.equal(db.getLeaderboard.get(USER).msg_id, 'msg1', 'keeps the message id');

    // The next refresh edits that one message instead of posting another.
    const again = await capturePost(async () => { await wb.postLeaderboard(USER, board); });
    assert.deepEqual(again.map((p) => [p.method, p.url]), [['PATCH', 'https://discord.test/board/messages/msg1']]);

    const embed = posts[0].body.embeds[0];
    assert.equal(embed.title, 'Top Factions');
    assert.equal(embed.color, 0xF1C40F);
    assert.match(embed.description, /\*\*TurtleGang\*\* — 100,898/);
    assert.match(embed.description, /\*\*RastaMouse\*\* — 73,376 \(-1,004\)/);
    assert.equal(embed.footer.text, 'captunnel');

    // No outbound state is even created — the board never touches the Minecraft path.
    assert.deepEqual(sent.concat(wb.users.get(USER)?.queue ?? []), [],
      'ten lines of board must never be echoed into chat');
  } finally { wb.stopAll(); }
});

test('the leaderboard falls back to the wall webhook, and stays quiet with no entries', async () => {
  clearWallTables();
  db.updateSettings(USER, {
    wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
    leaderboard_to_discord: 0, leaderboard_discord_webhook: '',
  });
  const session = { account: { id: 'a', username: 'captunnel' }, bot: { username: 'captunnel' }, status: 'online', sendChat() {} };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  try {
    db.upsertLeaderboard.run({ user_id: USER, updated_at: 1, entries: '[]' });
    db.setLeaderboardMsg.run('', USER);
    let posts = await capturePost(async () => {
      await wb.postLeaderboard(USER, [{ rank: 1, name: 'TurtleGang', points: 1, gain: null }]);
    });
    assert.equal(posts[0].url, 'https://discord.test/wall?wait=true');

    posts = await capturePost(async () => { wb.postLeaderboard(USER, []); });
    assert.equal(posts.length, 0, 'an empty board is not worth a post');
  } finally { wb.stopAll(); }
});

// ---- quiet hours ----

// A window that definitely contains "now", and one that definitely doesn't, built from the
// current local hour so these don't depend on when the suite runs.
function quietWindows() {
  const h = new Date().getHours();
  const pad = (n) => String((n + 24) % 24).padStart(2, '0');
  return {
    inside: { start: `${pad(h - 1)}:00`, end: `${pad(h + 2)}:00` },
    outside: { start: `${pad(h + 3)}:00`, end: `${pad(h + 5)}:00` },
  };
}

test('an in-game check is refused during quiet hours', () => {
  clearWallTables();
  const { inside } = quietWindows();
  const { wb, session } = harness({
    wall_require_verified: 0,
    wall_quiet_start: inside.start, wall_quiet_end: inside.end,
  });
  try {
    wb.handleChat(USER, session, 'Notch: check');
    assert.deepEqual(db.allWallCheckers.all(USER), [], 'nothing may be banked during quiet hours');
  } finally { wb.stopAll(); }
});

test('the same check counts once quiet hours are over', () => {
  clearWallTables();
  const { outside } = quietWindows();
  const { wb, session } = harness({
    wall_require_verified: 0,
    wall_quiet_start: outside.start, wall_quiet_end: outside.end,
  });
  try {
    wb.handleChat(USER, session, 'Notch: check');
    assert.equal(db.allWallCheckers.all(USER).find((r) => r.player === 'notch').checks, 1);
  } finally { wb.stopAll(); }
});

test('the panel button overrides quiet hours', () => {
  clearWallTables();
  const { inside } = quietWindows();
  const { wb } = harness({
    wall_require_verified: 0,
    wall_quiet_start: inside.start, wall_quiet_end: inside.end,
  });
  try {
    wb.manualCheck(USER, 'panel');
    assert.equal(db.allWallCheckers.all(USER).find((r) => r.player === 'panel').checks, 1,
      'the operator can still record a check by hand');
  } finally { wb.stopAll(); }
});

test('the unchecked count restarts when quiet hours lift', () => {
  clearWallTables();
  const sent = [];
  const { inside, outside } = quietWindows();
  db.updateSettings(USER, {
    wall_enabled: 1, wall_to_minecraft: 1, wall_to_discord: 0,
    wall_interval_ms: 30000,
    wall_reminder_message: '{minutes}',
    wall_quiet_start: inside.start, wall_quiet_end: inside.end,
  });
  const session = { account: { id: 'a', username: 'bot' }, bot: { username: 'bot' }, status: 'online', sendChat: (m) => sent.push(m) };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  const drain = () => {
    const out = wb.users.get(USER).queue.concat(sent);
    wb.users.get(USER).queue.length = 0; sent.length = 0;
    return out;
  };
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    state.lastCheckAt = Date.now() - 17 * 60 * 60 * 1000; // unchecked overnight

    wb._tick();
    assert.deepEqual(drain(), [], 'silent inside the window');
    assert.equal(state.wasQuiet, true);

    // Quiet hours end.
    db.updateSettings(USER, { wall_quiet_start: outside.start, wall_quiet_end: outside.end });
    wb._tick();
    assert.deepEqual(drain(), [], 'the count restarts, so nothing is due yet');
    assert.ok(state.quietEndedAt > 0, 'the restart point is recorded');

    // A full interval later, the reminder measures from the end of quiet hours, not 17h ago.
    state.quietEndedAt = Date.now() - 31 * 1000;
    wb._tick();
    assert.deepEqual(drain(), ['1'], 'about a minute, not 1020');

    // And the real record of when someone last checked is untouched.
    assert.ok(Date.now() - state.lastCheckAt > 16 * 60 * 60 * 1000,
      'lastCheckAt still reflects the genuine last check');
  } finally { wb.stopAll(); }
});

// ---- raid alert embed ----

function raidHarness(overrides = {}) {
  db.updateSettings(USER, {
    wall_enabled: 1, raid_enabled: 1, wall_to_minecraft: 0,
    wall_to_discord: 0,
    raid_to_discord: 1, raid_discord_webhook: 'https://discord.test/raid',
    raid_message: 'RAID ALERT - DEFEND THE BASE',
    raid_discord_message: 'Check walls immediately and get online.',
    raid_delay_ms: 3000,
    ...overrides,
  });
  const session = { account: { id: 'a', username: 'captunnel' }, bot: { username: 'captunnel' }, status: 'online', sendChat() {} };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  return { wb, session };
}

test('a raid alert posts a TNT embed with the headline and elapsed time', async () => {
  clearWallTables();
  const { wb } = raidHarness();
  try {
    const posts = await capturePost(async () => {
      wb._beginRaid(USER, db.getSettings.get(USER), null);
    });

    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, 'https://discord.test/raid');

    const embed = posts[0].body.embeds[0];
    assert.equal(embed.author.name, 'WE ARE GETTING RAIDED!');
    assert.match(embed.author.icon_url, /MHF_TNT/, 'TNT block icon');
    assert.equal(embed.description, '**Check walls immediately and get online.**');
    assert.equal(embed.color, 0xED4245);
    assert.equal(embed.footer.text, 'captunnel');

    const byName = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
    assert.match(byName['Alert started'], /^`\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}`$/);
    assert.equal(byName['Time since alert'], '`0s`');
    assert.equal(byName['Time since last check'], undefined, 'that field belongs to check logs');
  } finally { wb.stopAll(); }
});

test('time since alert climbs on each repeat instead of freezing', async () => {
  clearWallTables();
  const { wb } = raidHarness();
  try {
    const posts = await capturePost(async () => {
      wb._beginRaid(USER, db.getSettings.get(USER), null);
      // Age the alert, then fire the repeat the interval would have fired.
      wb._stateFor(USER).raidStartedAt = Date.now() - 95 * 1000;
      wb._sendRaidAlert(USER);
    });

    const elapsed = posts.map((p) => Object.fromEntries(
      p.body.embeds[0].fields.map((f) => [f.name, f.value]),
    )['Time since alert']);
    assert.deepEqual(elapsed, ['`0s`', '`1m 35s`']);
  } finally { wb.stopAll(); }
});

test('clearing a raid reports how long it lasted', async () => {
  clearWallTables();
  const { wb } = raidHarness();
  try {
    wb._beginRaid(USER, db.getSettings.get(USER), null);
    wb._stateFor(USER).raidStartedAt = Date.now() - 42 * 1000;

    const posts = await capturePost(async () => { wb._endRaid(USER, null); });
    const embed = posts[0].body.embeds[0];
    assert.equal(embed.color, 0x99AAB5);
    const byName = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
    assert.equal(byName['Alert lasted'], '`42s`');
    assert.equal(wb._stateFor(USER).raidStartedAt, 0, 'the clock resets for the next raid');
  } finally { wb.stopAll(); }
});

test('wall reminders pause while a raid runs and resume once cleared', () => {
  clearWallTables();
  const sent = [];
  db.updateSettings(USER, {
    wall_enabled: 1, raid_enabled: 1,
    wall_to_minecraft: 1, wall_to_discord: 0, raid_to_discord: 0,
    wall_interval_ms: 30000, wall_quiet_start: '', wall_quiet_end: '',
    wall_reminder_message: 'REMINDER',
  });
  const session = { account: { id: 'a', username: 'captunnel' }, bot: { username: 'captunnel' }, status: 'online', sendChat: (m) => sent.push(m) };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  const drain = () => {
    const out = wb.users.get(USER).queue.concat(sent);
    wb.users.get(USER).queue.length = 0; sent.length = 0;
    return out.filter((l) => l === 'REMINDER');
  };
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    state.lastCheckAt = Date.now() - 60 * 60 * 1000;

    wb._beginRaid(USER, db.getSettings.get(USER), null);
    drain();
    wb._tick();
    assert.deepEqual(drain(), [], 'no wall reminder while the raid is up');

    wb._endRaid(USER, null);
    drain();
    wb._tick();
    assert.deepEqual(drain(), ['REMINDER'], 'reminders resume once the raid is cleared');
  } finally { wb.stopAll(); }
});

// ---- duration / clock formatting ----

test('formatDuration drops leading zero units', () => {
  assert.equal(formatDuration(((6 * 3600) + (59 * 60) + 26) * 1000), '6h 59m 26s');
  assert.equal(formatDuration((5 * 60 + 3) * 1000), '5m 3s');
  assert.equal(formatDuration(9000), '9s');
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(-500), '0s', 'a negative gap must not render as nonsense');
});

test('formatClock renders zero-padded local time', () => {
  assert.equal(formatClock(new Date(2026, 6, 14, 14, 45, 37)), '2026/07/14 14:45:37');
  assert.equal(formatClock(new Date(2026, 0, 5, 9, 8, 7)), '2026/01/05 09:08:07');
});

// ---- password redaction in the console ----

test('the verify password is redacted from console output', async () => {
  const { default: BotSession } = await import('../server/bots/BotSession.js');
  const mk = (password) => new BotSession({
    userId: USER,
    account: { id: 'a', username: 'wallbot', auth_type: 'offline' },
    settings: { wall_verify_password: password },
    emit() {},
  });

  const line = '[captunnel] [alienplanet] [wzul -> me] verify turtles';
  assert.equal(mk('turtles')._redact(line),
    '[captunnel] [alienplanet] [wzul -> me] verify ***');
  // Every occurrence, not just the first.
  assert.equal(mk('turtles')._redact('turtles and turtles'), '*** and ***');
  // No password configured: nothing to hide, line passes through untouched.
  assert.equal(mk('')._redact(line), line);
  // A password containing regex metacharacters must not blow up or mangle the line.
  assert.equal(mk('a.*b')._redact('say a.*b now'), 'say *** now');
  assert.equal(mk('a.*b')._redact('say aXXb now'), 'say aXXb now');
});

test('normalizePlayer folds casing so one player cannot occupy two rows', () => {
  assert.equal(normalizePlayer('  NoTcH '), 'notch');
  assert.equal(normalizePlayer(null), '');
});

// ---- Raid Outpost ----

function raidOutpostHarness(overrides = {}) {
  clearWallTables();
  const out = harness({
    wall_require_verified: 0, raid_outpost_faction: 'TurtleGang', wall_interval_ms: 60000,
    wall_quiet_start: '', wall_quiet_end: '', ...overrides,
  });
  out.lines = () => {
    // With wall_to_minecraft off every line lands on the console, prefixed `[wall] `.
    return out.consoleLines.splice(0);
  };
  out.consoleLines = [];
  out.wb.emitToUser = (_u, msg) => {
    if (msg.type === 'consoleLine') out.consoleLines.push(msg.text.replace(/^\[wall\] /, ''));
  };
  return out;
}

// Drive the outpost to live the way the server announces it.
function goLive(wb, session) {
  wb.handleChat(USER, session, '§c§l(!) §fTurtleGang have claimed the Raid Outpost!');
  wb.handleChat(USER, session, '§eThe raid outpost is now unavailable for 1 HOUR!');
  wb.handleChat(USER, session, '§4§lA RAID OUTPOST HAS STARTED!');
}

test('outpost broadcasts parse through color codes', () => {
  assert.equal(RAID_OUTPOST_CLAIMED_RE.exec('(!) TurtleGang have claimed the Raid Outpost!')[1], 'TurtleGang');
  assert.equal(
    RAID_OUTPOST_LOST_RE.exec('(!) TurtleGang have lost the Raid Outpost, as they have held control for 12 hours!')[1],
    'TurtleGang',
  );
});

test('our claim walks the outpost through grace, cooldown and live', () => {
  const { wb, session } = raidOutpostHarness();
  try {
    const state = wb._stateFor(USER);
    wb.handleChat(USER, session, '(!) turtlegang have claimed the Raid Outpost!');
    assert.equal(state.raidOutpostState, 'CLAIMED_GRACE');
    wb.handleChat(USER, session, 'The raid outpost is now unavailable for 1 HOUR!');
    assert.equal(state.raidOutpostState, 'COOLDOWN');
    wb.handleChat(USER, session, 'A RAID OUTPOST HAS STARTED!');
    assert.equal(state.raidOutpostState, 'ACTIVE_CHECKING');
    assert.ok(Date.now() - state.lastRaidCheckAt < 1000);
    assert.equal(db.getWallState.get(USER).raid_outpost_state, 'ACTIVE_CHECKING', 'persisted');
  } finally { wb.stopAll(); }
});

test('another faction claiming resets the outpost and ignores their cooldown and start', () => {
  const { wb, session } = raidOutpostHarness();
  try {
    const state = wb._stateFor(USER);
    goLive(wb, session);
    wb.handleChat(USER, session, '(!) Enemies have claimed the Raid Outpost!');
    assert.equal(state.raidOutpostState, 'IDLE');
    assert.equal(state.lastRaidCheckAt, 0);
    wb.handleChat(USER, session, 'The raid outpost is now unavailable for 1 HOUR!');
    wb.handleChat(USER, session, 'A RAID OUTPOST HAS STARTED!');
    assert.equal(state.raidOutpostState, 'IDLE');
  } finally { wb.stopAll(); }
});

test('a cooldown heard after a restart mid-grace still reaches live', () => {
  const first = raidOutpostHarness();
  first.wb.handleChat(USER, first.session, '(!) TurtleGang have claimed the Raid Outpost!');
  first.wb.stopAll();
  // A fresh WallBot reads the persisted state, as after a crash or redeploy.
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => first.session });
  try {
    assert.equal(wb._stateFor(USER).raidOutpostState, 'CLAIMED_GRACE');
    wb.handleChat(USER, first.session, 'The raid outpost is now unavailable for 1 HOUR!');
    wb.handleChat(USER, first.session, 'A RAID OUTPOST HAS STARTED!');
    assert.equal(wb._stateFor(USER).raidOutpostState, 'ACTIVE_CHECKING');
  } finally { wb.stopAll(); }
});

test('a cooldown with the claim missed entirely is assumed ours', () => {
  const { wb, session } = raidOutpostHarness();
  try {
    wb.handleChat(USER, session, 'The raid outpost is now unavailable for 1 HOUR!');
    assert.equal(wb._stateFor(USER).raidOutpostState, 'COOLDOWN');
  } finally { wb.stopAll(); }
});

test('no outpost faction set means the outpost is never tracked', () => {
  const { wb, session } = raidOutpostHarness({ raid_outpost_faction: '' });
  try {
    goLive(wb, session);
    assert.equal(wb._stateFor(USER).raidOutpostState, 'IDLE');
  } finally { wb.stopAll(); }
});

test('the 12-hour loss clears the outpost but never the wall loop', () => {
  const { wb, session } = raidOutpostHarness();
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    state.lastCheckAt = 12345;
    goLive(wb, session);
    wb.handleChat(USER, session, '(!) TurtleGang have lost the Raid Outpost, as they have held control for 12 hours!');
    assert.equal(state.raidOutpostState, 'IDLE');
    assert.equal(state.wallActive, true);
    assert.equal(state.lastCheckAt, 12345);
  } finally { wb.stopAll(); }
});

test('"raid" is refused while the outpost is not live', () => {
  const { wb, session } = raidOutpostHarness();
  try {
    wb.handleChat(USER, session, 'zghostx: raid');
    assert.equal(db.allWallCheckers.all(USER).length, 0);
  } finally { wb.stopAll(); }
});

test('"walls raid" counts both and moves both clocks; each kind moves only its own', () => {
  const { wb, session } = raidOutpostHarness();
  try {
    const state = wb._stateFor(USER);
    goLive(wb, session);
    state.lastCheckAt = 1;
    state.lastRaidCheckAt = 1;

    wb.handleChat(USER, session, 'zghostx: walls raid');
    let row = db.allWallCheckers.all(USER).find((r) => r.player === 'zghostx');
    assert.equal(row.checks, 1);
    assert.equal(row.raid_checks, 1);
    assert.ok(state.lastCheckAt > 1 && state.lastRaidCheckAt > 1);

    state.lastCheckAt = 1;
    wb.handleChat(USER, session, 'acesoft: raid');
    assert.equal(state.lastCheckAt, 1, 'a raid check leaves the wall clock alone');
    assert.equal(db.lastWallChecker.get(USER).player, 'zghostx', 'and the last wall checker');
    assert.equal(db.lastRaidChecker.get(USER).player, 'acesoft');
  } finally { wb.stopAll(); }
});

test('weewoo fires the raid alarm and raid does not', () => {
  const { wb, session } = raidOutpostHarness({ raid_enabled: 1, raid_trigger: 'weewoo' });
  try {
    wb.handleChat(USER, session, 'zghostx: raid');
    assert.equal(wb._stateFor(USER).raidActive, false);
    wb.handleChat(USER, session, 'zghostx: WeeWoo');
    assert.equal(wb._stateFor(USER).raidActive, true);
  } finally { wb.stopAll(); }
});

test('grace period refuses wall checks and silences wall reminders', () => {
  const { wb, session, lines } = raidOutpostHarness({ grace_period: 1 });
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    state.lastCheckAt = Date.now() - 30 * 60000;
    wb.handleChat(USER, session, 'zghostx: walls');
    assert.equal(db.allWallCheckers.all(USER).length, 0);
    lines();
    wb._tick();
    assert.deepEqual(lines(), []);
  } finally { wb.stopAll(); db.updateSettings(USER, { grace_period: 0 }); }
});

test('grace period with the outpost live sends only the raid line', async () => {
  const { wb, session, lines } = raidOutpostHarness({
    grace_period: 1, wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
  });
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    goLive(wb, session);
    wb.handleChat(USER, session, 'acesoft: raid');
    state.lastRaidCheckAt = Date.now() - 5 * 60000;
    state.lastCheckAt = Date.now() - 30 * 60000;
    lines();
    const posts = await capturePost(async () => wb._tick());
    assert.deepEqual(lines(), [
      'Check Raid Outpost /msg wallbot raid : Minutes since last checked: 5m [acesoft]',
    ]);
    assert.equal(posts[0].body.embeds[0].title, 'Raid Outpost Alert (Grace Period)!');
    assert.equal(posts[0].body.embeds[0].description,
      'Raid Minutes Unchecked: **5**\nLast Checker: **acesoft** (Total Raid Checks: 1)');
  } finally { wb.stopAll(); db.updateSettings(USER, { grace_period: 0, wall_to_discord: 0 }); }
});

test('quiet hours with the outpost live still send the raid line (Mode C)', () => {
  const now = new Date();
  const hh = (h) => `${String((h + 24) % 24).padStart(2, '0')}:00`;
  const { wb, session, lines } = raidOutpostHarness({
    wall_quiet_start: hh(now.getHours() - 1), wall_quiet_end: hh(now.getHours() + 1),
  });
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    goLive(wb, session);
    state.lastRaidCheckAt = Date.now() - 3 * 60000;
    lines();
    wb._tick();
    assert.deepEqual(lines(), [
      'Check Raid Outpost /msg wallbot raid : Minutes since last checked: 3m [nobody]',
    ]);
  } finally { wb.stopAll(); }
});

test('outpost live: either side overdue sends raid and wall lines separately, paced per side (Mode B)', () => {
  const { wb, session, lines } = raidOutpostHarness();
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    goLive(wb, session);
    state.lastCheckAt = Date.now() - 30000;          // walls fresh
    state.lastRaidCheckAt = Date.now() - 2 * 60000;  // raid overdue
    lines();
    wb._tick();
    assert.deepEqual(lines(), [
      'Check Raid Outpost /msg wallbot raid : Minutes since last checked: 2m [nobody]',
      'REMINDER',
    ]);
    // Walls fall due right after: the raid reminder just sent must not hold it back.
    state.lastCheckAt = Date.now() - 2 * 60000;
    wb._tick();
    assert.equal(lines().length, 2);
    // Both paced now — nothing more this tick.
    wb._tick();
    assert.deepEqual(lines(), []);
  } finally { wb.stopAll(); }
});

test('outpost ownership changes post to Discord only; going live posts nothing', async () => {
  const { wb, session } = raidOutpostHarness({
    wall_to_minecraft: 1, wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
  });
  const say = (line) => capturePost(async () => wb.handleChat(USER, session, line));
  const body = (posts) => posts.map((p) => p.body.embeds[0].description);
  try {
    assert.deepEqual(body(await say('(!) TurtleGang have claimed the Raid Outpost!')),
      ['**We claimed the Raid Outpost (TurtleGang).**']);
    assert.deepEqual(await say('The raid outpost is now unavailable for 1 HOUR!'), []);
    assert.deepEqual(await say('A RAID OUTPOST HAS STARTED!'), []);
    assert.deepEqual(body(await say('(!) Enemies have claimed the Raid Outpost!')),
      ['**Enemies took the Raid Outpost from us.**']);
    // Changing hands between other factions is not our news.
    assert.deepEqual(await say('(!) Others have claimed the Raid Outpost!'), []);

    await say('(!) TurtleGang have claimed the Raid Outpost!');
    assert.deepEqual(
      body(await say('(!) TurtleGang have lost the Raid Outpost, as they have held control for 12 hours!')),
      ['**We lost the Raid Outpost after holding it for 12 hours.**']);
    assert.deepEqual(wb._stateFor(USER).queue, [], 'nothing goes to game chat');
  } finally { wb.stopAll(); db.updateSettings(USER, { wall_to_minecraft: 0, wall_to_discord: 0 }); }
});

test('Raid Outpost messages use their own webhook, falling back to the wall one', async () => {
  const { wb, session } = raidOutpostHarness({
    wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
    raid_to_discord: 1, raid_discord_webhook: 'https://discord.test/raid',
    raid_outpost_discord_webhook: 'https://discord.test/outpost',
  });
  try {
    let posts = await capturePost(async () => {
      wb.handleChat(USER, session, '(!) TurtleGang have claimed the Raid Outpost!');
    });
    assert.deepEqual(posts.map((p) => p.url), ['https://discord.test/outpost'], 'not the weewoo channel');

    db.updateSettings(USER, { raid_outpost_discord_webhook: '' });
    posts = await capturePost(async () => {
      wb.handleChat(USER, session, '(!) Enemies have claimed the Raid Outpost!');
    });
    assert.deepEqual(posts.map((p) => p.url), ['https://discord.test/wall'], 'blank URL falls back');
  } finally {
    wb.stopAll();
    db.updateSettings(USER, { wall_to_discord: 0, raid_to_discord: 0, raid_outpost_discord_webhook: '' });
  }
});

test('Raid Outpost reminders go to the wall webhook even with an outpost webhook set', async () => {
  const { wb, session } = raidOutpostHarness({
    wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
    raid_outpost_discord_webhook: 'https://discord.test/outpost',
  });
  try {
    const state = wb._stateFor(USER);
    state.wallActive = true;
    goLive(wb, session);
    state.lastRaidCheckAt = Date.now() - 5 * 60000;
    const posts = await capturePost(async () => wb._tick());
    assert.deepEqual(posts.map((p) => p.url), ['https://discord.test/wall']);
  } finally {
    wb.stopAll();
    db.updateSettings(USER, { wall_to_discord: 0, raid_outpost_discord_webhook: '' });
  }
});

// ---- leaderboard runner ----

test('only the designated leaderboard account ever runs the command', async () => {
  const { default: BotManager } = await import('../server/bots/BotManager.js');
  const errors = [];
  const bm = new BotManager({ emitToUser: (_u, m) => { if (m.type === 'error') errors.push(m.message); } });
  const ran = [];
  const fake = (id, status = 'online') => ({
    status, account: { id, username: `bot${id}` },
    runCommandCapture: async () => { ran.push(id); return []; },
  });
  try {
    db.updateSettings(USER, { leaderboard_enabled: 1, leaderboard_account: '2' });
    bm.sessions.set(`${USER}:1`, fake(1));
    bm.sessions.set(`${USER}:2`, fake(2, 'offline'));

    // Designated account offline: no fallback to bot 1.
    await bm.refreshLeaderboard(USER);
    assert.deepEqual(ran, []);
    assert.match(errors.pop(), /leaderboard account is offline/);

    // A new account coming online doesn't schedule a run; the designated one does.
    bm.sessions.set(`${USER}:3`, fake(3));
    bm._maybeAutoRefreshLeaderboard(USER, 3);
    assert.equal(bm._lbAutoTimers.size, 0);
    bm.sessions.get(`${USER}:2`).status = 'online';
    bm._maybeAutoRefreshLeaderboard(USER, 2);
    assert.equal(bm._lbAutoTimers.size, 1);

    await bm.refreshLeaderboard(USER);
    assert.deepEqual(ran, [2]);
  } finally {
    for (const t of bm._lbAutoTimers.values()) clearTimeout(t);
    clearInterval(bm._leaderboardTimer);
    clearInterval(bm._telemetryTimer);
    clearInterval(bm._fwatchTimer);
    bm.wallBot.stopAll();
    db.updateSettings(USER, { leaderboard_enabled: 0, leaderboard_account: '' });
  }
});

test('a raid check posts its own log embed to the logs channel', async () => {
  const { wb, session } = raidOutpostHarness({
    wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
    check_to_discord: 1, check_discord_webhook: 'https://discord.test/logs',
  });
  try {
    goLive(wb, session);
    const posts = await capturePost(async () => wb.handleChat(USER, session, 'acesoft: raid'));
    const logs = posts.filter((p) => p.url === 'https://discord.test/logs');
    assert.equal(logs.length, 1);
    const embed = logs[0].body.embeds[0];
    assert.equal(embed.author.name, 'acesoft recorded a RAID OUTPOST CHECK.');
    assert.equal(embed.color, 0x9B59B6, 'purple, so it stands apart from the cyan wall log');
    const byName = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
    assert.equal(byName['Raid Checks'], '`1`');
    assert.equal(byName['Wall Checks'], '`0`');
  } finally {
    wb.stopAll();
    db.updateSettings(USER, { wall_to_discord: 0, check_to_discord: 0, check_discord_webhook: '' });
  }
});

// ---- role ping ----

const { parseRoleId } = await import('../server/bots/WallBot.js');

test('parseRoleId accepts a bare ID or a copied mention, and nothing else', () => {
  assert.equal(parseRoleId('123456789012345678'), '123456789012345678');
  assert.equal(parseRoleId(' <@&123456789012345678> '), '123456789012345678');
  assert.equal(parseRoleId('@raiders'), null);
  assert.equal(parseRoleId(''), null);
});

test('weewoo pings the role on its first post only, limited to that role', async () => {
  const { wb } = raidOutpostHarness({
    raid_enabled: 1, raid_delay_ms: 3000, wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
    discord_ping_role: '<@&111222333444555666>', ping_weewoo: 1,
  });
  try {
    let posts = await capturePost(async () => wb.raidStart(USER));
    assert.equal(posts[0].body.content, '<@&111222333444555666>');
    assert.deepEqual(posts[0].body.allowed_mentions, { roles: ['111222333444555666'] });
    posts = await capturePost(async () => wb._sendRaidAlert(USER));
    assert.equal(posts[0].body.content, undefined, 'repeats stay silent');
  } finally {
    wb.stopAll();
    db.updateSettings(USER, { raid_enabled: 0, wall_to_discord: 0, discord_ping_role: '' });
  }
});

test('Raid Outpost claimed pings when its toggle is on, and not when off', async () => {
  const { wb, session } = raidOutpostHarness({
    wall_to_discord: 1, wall_discord_webhook: 'https://discord.test/wall',
    discord_ping_role: '111222333444555666', ping_raid_outpost: 1,
  });
  try {
    let posts = await capturePost(async () => wb.handleChat(USER, session, '(!) TurtleGang have claimed the Raid Outpost!'));
    assert.equal(posts[0].body.content, '<@&111222333444555666>');
    db.updateSettings(USER, { ping_raid_outpost: 0 });
    posts = await capturePost(async () => wb.handleChat(USER, session, '(!) Enemies have claimed the Raid Outpost!'));
    assert.equal(posts[0].body.content, undefined);
    assert.equal(posts[0].body.allowed_mentions, undefined);
  } finally {
    wb.stopAll();
    db.updateSettings(USER, { wall_to_discord: 0, discord_ping_role: '', ping_raid_outpost: 1 });
  }
});

test('the panel can set the outpost state, and chat keeps driving it after', () => {
  const { wb, session } = raidOutpostHarness();
  try {
    const state = wb._stateFor(USER);
    wb.setRaidOutpost(USER, 'cooldown');
    assert.equal(state.raidOutpostState, 'COOLDOWN');
    assert.equal(state.raidOutpostHolder, 'turtlegang');
    wb.handleChat(USER, session, 'A RAID OUTPOST HAS STARTED!');
    assert.equal(state.raidOutpostState, 'ACTIVE_CHECKING');
    wb.setRaidOutpost(USER, 'idle');
    assert.equal(state.raidOutpostState, 'IDLE');
    assert.equal(db.getWallState.get(USER).raid_outpost_state, 'IDLE', 'persisted');
    wb.setRaidOutpost(USER, 'bogus');
    assert.equal(state.raidOutpostState, 'IDLE', 'unknown keys are ignored');
  } finally { wb.stopAll(); }
});

// ---- anonymous reports ----

test('report: one-time link files a numbered ticket; panel gets the sender, Discord does not', async () => {
  const { createReportRouter } = await import('../server/report.js');
  const express = (await import('express')).default;
  process.env.PUBLIC_URL = 'https://report.example.com/';
  const { wb, session } = harness({ reports_verified_only: 0, report_discord_webhook: 'https://discord.test/hook' });
  const consoleLines = [];
  wb.emitToUser = (_u, m) => { if (m.type === 'consoleLine') consoleLines.push(m.text); };

  wb.handleChat(USER, session, 'Snitch: report');
  const whisper = consoleLines.find((l) => l.includes('/r/'));
  assert.ok(whisper, 'link whispered');
  const token = /\/r\/([A-Za-z0-9_-]+)/.exec(whisper)[1];
  assert.match(whisper, /\(to snitch\) .*https:\/\/report\.example\.com\/r\//);
  // Minecraft caps chat at 100 characters, and the link goes out as `/msg <name> <text>`.
  const body = whisper.replace(/^.*\(to snitch\) /, '');
  assert.ok(`/msg ${'x'.repeat(16)} ${body}`.length <= 100, `whisper too long: ${body}`);

  const posts = [];
  const emitted = [];
  const app = express().use('/r', createReportRouter({
    post: async (hook, body) => posts.push({ hook, body }),
    emitToUser: (u, m) => emitted.push(m),
  }));
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/r/${token}`;
  // Read every body and close the socket each time, so no keep-alive handle outlives the test.
  const hit = async (url, opts = {}) => {
    const res = await fetch(url, { ...opts, keepalive: false, headers: { connection: 'close' } });
    await res.text();
    return res.status;
  };
  try {
    db.upsertWallPlayer.run({ user_id: USER, player: 'bob', verified: 1, label: '', added_at: Date.now() });
    db.upsertWallPlayer.run({ user_id: USER, player: 'unverified', verified: 0, label: '', added_at: Date.now() });
    const formHtml = await (await fetch(base, { headers: { connection: 'close' } })).text();
    assert.match(formHtml, /<option value="bob">/, 'verified players are offered');
    assert.ok(!formHtml.includes('value="unverified"'), 'unverified players are not');
    assert.ok(!formHtml.includes('value="snitch"'), 'the reporter is not offered themselves');
    assert.equal(await hit(base), 200);
    assert.match(token, /^[a-z0-9]{16}$/, 'lowercase token survives chat case mangling');
    assert.equal(await hit(base.replace(token, token.toUpperCase())), 200, 'case-insensitive');
    const form = () => ({ method: 'POST', body: new URLSearchParams({ text: 'they took the loot', about: 'bob' }) });
    assert.equal(await hit(base, form()), 200);
    const [saved] = db.listReports.all(USER);
    assert.equal(saved.player, 'snitch');
    assert.equal(saved.text, 'they took the loot');
    assert.deepEqual(posts, [{ hook: 'https://discord.test/hook', body: { id: saved.id, kind: 'report', text: 'they took the loot', about: 'bob' } }]);
    assert.equal(saved.anonymous, 1, 'anonymous by default');
    assert.equal(saved.kind, 'report', 'a report by default');
    assert.ok(!JSON.stringify(posts).toLowerCase().includes('snitch'), 'Discord never sees the sender');
    assert.equal(emitted[0].type, 'reportFiled');
    assert.equal(emitted[0].report.player, 'snitch');
    // Single use.
    assert.equal(await hit(base, form()), 410);
    assert.equal(await hit(`${base.slice(0, -3)}zzz`), 410);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }

  try {
  // Rate limit: 3 per hour, then refused.
  wb.handleChat(USER, session, 'Snitch: report');
  wb.handleChat(USER, session, 'Snitch: report');
  const before = consoleLines.filter((l) => l.includes('/r/')).length;
  wb.handleChat(USER, session, 'Snitch: report');
  assert.equal(consoleLines.filter((l) => l.includes('/r/')).length, before);
  assert.ok(consoleLines.some((l) => l.includes('Too many report links')));
  } finally { wb.stopAll(); delete process.env.PUBLIC_URL; }
});

test('report: panel toggle off refuses the link', () => {
  process.env.PUBLIC_URL = 'https://report.example.com';
  const { wb, session } = harness({ wall_require_verified: 0, report_discord_webhook: 'https://discord.test/hook', reports_enabled: 0 });
  const lines = [];
  wb.emitToUser = (_u, m) => { if (m.type === 'consoleLine') lines.push(m.text); };
  try {
    wb.handleChat(USER, session, 'Snitch: report');
    assert.ok(!lines.some((l) => l.includes('/r/')), 'no link handed out');
    assert.ok(lines.some((l) => l.includes('Reports are turned off')));
  } finally { wb.stopAll(); delete process.env.PUBLIC_URL; db.updateSettings(USER, { reports_enabled: 1 }); }
});

test('report: verified-only switch is independent of the wall bot', () => {
  process.env.PUBLIC_URL = 'https://report.example.com';
  const { wb, session } = harness({ wall_require_verified: 0, reports_verified_only: 1, report_discord_webhook: 'https://discord.test/hook' });
  const lines = [];
  wb.emitToUser = (_u, m) => { if (m.type === 'consoleLine') lines.push(m.text); };
  try {
    wb.handleChat(USER, session, 'Stranger: report');
    assert.ok(!lines.some((l) => l.includes('/r/')), 'unverified player refused');
    assert.ok(!lines.some((l) => l.includes('(to stranger)')), 'and gets no reply at all');
  } finally { wb.stopAll(); delete process.env.PUBLIC_URL; db.updateSettings(USER, { reports_verified_only: 1 }); }
});

test('report embed: named shows the sender, anonymous never does; kind sets colour', async () => {
  const { reportEmbed } = await import('../server/report.js');
  const named = reportEmbed({ id: 7, text: 'line one\nline two', about: 'griefer123', player: 'snitch' });
  assert.equal(named.title, '🚩 Report #7');
  assert.equal(named.author.name, 'Report from snitch');
  assert.equal(named.description, '> line one\n> line two');
  assert.match(named.thumbnail.url, /griefer123/);
  const anon = reportEmbed({ id: 8, kind: 'praise', text: 'x', about: 'not a name!' });
  assert.ok(!JSON.stringify(anon).includes('snitch'));
  assert.equal(anon.author.name, 'Anonymous shout-out');
  assert.equal(anon.color, 0x2ECC71);
  assert.equal(anon.thumbnail, undefined, 'no head for a non-username');
});

// ---- UUID identity + check board ----

test('linkPlayerUuid: a renamed player keeps their row; the name\'s old owner is parked', () => {
  clearWallTables();
  const A = 'a'.repeat(32), B = 'b'.repeat(32);
  db.incWallCheck.run({ user_id: USER, player: 'oldname', uuid: A, last_check: 1 });
  db.upsertWallPlayer.run({ user_id: USER, player: 'oldname', uuid: A, verified: 1, label: '', added_at: 1 });
  db.incWallCheck.run({ user_id: USER, player: 'newname', uuid: B, last_check: 1 }); // previous owner of the name

  assert.deepEqual(db.linkPlayerUuid(USER, A, 'newname'), ['oldname']);
  const stats = db.allWallCheckers.all(USER).map((r) => r.player).sort();
  assert.deepEqual(stats, ['newname', `~${B}`]);
  assert.deepEqual(db.listWallPlayers.all(USER).map((r) => r.player), ['newname']);

  // An untagged pre-UUID row is adopted rather than parked.
  db.incWallCheck.run({ user_id: USER, player: 'legacy', last_check: 1 });
  db.linkPlayerUuid(USER, 'c'.repeat(32), 'legacy');
  db.incWallCheck.run({ user_id: USER, player: 'legacy', last_check: 2 });
  assert.equal(db.allWallCheckers.all(USER).find((r) => r.player === 'legacy').checks, 2);
});

test('formatCheckBoard sorts by the chosen column', () => {
  const rows = [
    { player: 'walls', checks: 9, raid_checks: 0 },
    { player: 'raider', checks: 1, raid_checks: 5 },
    { player: 'both', checks: 5, raid_checks: 5 },
  ];
  const order = (sort) => formatCheckBoard(rows, sort).split('\n').slice(2, 5).map((l) => l.trim().split(/\s+/)[1]);
  assert.deepEqual(order('walls'), ['walls', 'both', 'raider']);
  assert.deepEqual(order('raid'), ['both', 'raider', 'walls']);
  assert.deepEqual(order('total'), ['both', 'walls', 'raider']);
  assert.match(formatCheckBoard(rows, 'total'), /Walls\s+Raid\s+Total/);
  assert.equal(formatCheckBoard([]), 'No checks recorded yet.');
});

test('on an online-mode server a check after a name change lands on the old row', () => {
  clearWallTables();
  const { wb, session } = harness({ wall_require_verified: 0, wall_chat_pattern: 'chat' });
  const uuid = '069a79f4-44e9-4726-a5be-fca90e38aaf5';
  session.bot.player = { uuid: '11111111-2222-4333-8444-555555555555' };
  session.bot.players = { Notch: { username: 'Notch', uuid } };
  try {
    db.incWallCheck.run({ user_id: USER, player: 'oldnotch', uuid: cleanUuid(uuid), last_check: 1 });
    wb.handleChat(USER, session, 'Notch: check');
    const rows = db.allWallCheckers.all(USER);
    assert.deepEqual(rows.map((r) => [r.player, r.checks]), [['notch', 2]]);
  } finally { wb.stopAll(); }
});

// ---- ban feed ----

test('parseBans reads the site bans table (verbatim markup)', async () => {
  const { parseBans, banEmbed } = await import('../server/bots/WallBot.js');
  const html = `<table><thead><tr><th>Date</th></tr></thead><tbody>
<tr>
<td>
<span data-utc="2026-11-23T08:48:22+00:00">Nov 23, 2026 8:48 AM</span>
<small class="d-block text-muted" data-utc-relative="2026-11-23T08:48:22+00:00">24 minutes ago</small>
</td>
<td>
<a href="/punishments/lookup?search=znapsoftly">
<img src="https://minotar.net/helm/znapsoftly/24.png" width="24" height="24" class="rounded-2 me-1">
znapsoftly												</a>
</td>
<td style="word-wrap: break-word; max-width: 250px">
<a href="/rules#section-2-1-a" target="_blank" rel="noopener noreferrer" class="badge text-white bg-secondary">2.1.a</a> Using modifications/cheats that provide an unfair advantage is prohibited. (Shiva)											</td>
<td>
30 days																							</td>
<td>
<span data-utc="2026-12-23T08:48:22+00:00">Dec 23, 2026 8:48 AM</span>
</td>
</tr>
<tr>
<td><span data-utc="2026-11-22T06:54:00+00:00">x</span></td>
<td><a href="#">Gaeey</a></td>
<td><a href="#">2.1.a</a><a href="#">2.4.a</a> Teaming &amp; cheating</td>
<td>Permanent</td>
<td>Never</td>
</tr>
</tbody></table>`;
  const bans = parseBans(html);
  assert.equal(bans.length, 2);
  assert.deepEqual(bans[0], {
    at: Date.parse('2026-11-23T08:48:22Z'), player: 'znapsoftly', rules: ['2.1.a'],
    reason: 'Using modifications/cheats that provide an unfair advantage is prohibited. (Shiva)',
    duration: '30 days', expiresAt: Date.parse('2026-12-23T08:48:22Z'), status: '',
  });
  assert.deepEqual(bans[1].rules, ['2.1.a', '2.4.a']);
  assert.equal(bans[1].reason, 'Teaming & cheating');
  assert.equal(banEmbed(bans[1]).fields.find((f) => f.name === 'Duration').value, 'Permanent');
  assert.equal(banEmbed(bans[0]).fields.find((f) => f.name === 'Duration').value,
    `30 Days · Ends <t:${Date.parse('2026-12-23T08:48:22Z') / 1000}:R>`);
  assert.equal(banEmbed(bans[1]).fields[0].value, '2.1.a, 2.4.a — Teaming & Cheating');
  const { titleCase } = await import('../server/bots/WallBot.js');
  assert.equal(titleCase("using mods/cheats (shiva) don't"), "Using Mods/Cheats (Shiva) Don't");
  const { SHIVA_RE } = await import('../server/bots/WallBot.js');
  assert.ok(SHIVA_RE.test('[SHIVA] A player was banned for blacklisted mod or client/hacking'));
  assert.ok(!SHIVA_RE.test('[Bob -> me] did shiva ban someone?'));
});

test('fetchBanPage: sends env cookie + UA, keeps CSRF-TOKEN fresh, reports Cloudflare challenges', async () => {
  const { fetchBanPage } = await import('../server/bots/WallBot.js');
  process.env.COSMIC_BANS_COOKIE = 'PHPSESSID=abc; CSRF-TOKEN=old; cf_clearance=cf';
  process.env.COSMIC_BANS_USER_AGENT = 'TestBrowser/1.0';
  const realFetch = globalThis.fetch;
  const sent = [];
  let reply;
  globalThis.fetch = async (url, opts) => { sent.push(opts.headers); return reply(); };
  try {
    reply = () => new Response('<tbody></tbody>', { status: 200, headers: [['set-cookie', 'CSRF-TOKEN=new; Path=/; Secure']] });
    assert.equal(await fetchBanPage('https://x/bans'), '<tbody></tbody>');
    assert.equal(sent[0].Cookie, 'PHPSESSID=abc; CSRF-TOKEN=old; cf_clearance=cf');
    assert.equal(sent[0]['User-Agent'], 'TestBrowser/1.0');
    await fetchBanPage('https://x/bans');
    assert.equal(sent[1].Cookie, 'PHPSESSID=abc; CSRF-TOKEN=new; cf_clearance=cf');

    reply = () => new Response('<title>Just a moment...</title>', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    await assert.rejects(fetchBanPage('https://x/bans'), (e) => e.code === 'challenge' && /cf_clearance/.test(e.message));
    reply = () => new Response('<html><title>Just a moment...</title></html>', { status: 200 });
    await assert.rejects(fetchBanPage('https://x/bans'), { code: 'challenge' });
    reply = () => new Response('nope', { status: 502 });
    await assert.rejects(fetchBanPage('https://x/bans'), { code: 'http', message: 'HTTP 502' });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('find me: parses the ask, refuses minors, keeps ages 21+', () => {
  assert.equal(parseMatchQuery('find me a goth mommy'), 'goth mommy');
  assert.equal(parseMatchQuery('Find me an abg!'), 'abg');
  assert.equal(parseMatchQuery('walls'), '');
  assert.equal(parseMatchQuery('get me a goth mommy', 'find me\nget me'), 'goth mommy');
  for (const q of ['teen goth', 'schoolgirl', '16 year old', 'young abg', 'loli']) assert.ok(MINOR_RE.test(q), q);
  for (const q of ['goth mommy', 'abg', 'tall guy', '25 year old e-girl']) assert.ok(!MINOR_RE.test(q), q);
  for (const r of [0, 0.5, 0.9999]) {
    const p = buildMatchProfile('goth mommy', () => r);
    assert.ok(p.age >= 21 && p.age <= 35, String(p.age));
  }
  assert.equal(buildMatchProfile('goth mommy', () => 0).name, 'Raven');
  assert.equal(buildMatchProfile('goth daddy', () => 0).name, 'Damien');
  assert.equal(buildMatchProfile('abg', () => 0).name, 'Vivian');
  assert.equal(buildMatchProfile('someone nice', () => 0).name, 'Emma');
  assert.equal(buildMatchProfile('abb', () => 0).name, 'Kevin');
  assert.equal(buildMatchProfile('egirl', () => 0).name, 'Kenzie');
  assert.equal(buildMatchProfile('tomboy', () => 0).name, 'Sam');
  assert.equal(buildMatchProfile('hood baddie', () => 0).name, 'Destiny', 'baddie is checked before hood');
  assert.equal(buildMatchProfile('hood girl', () => 0).name, 'Aaliyah');
  const prompts = buildMatchProfile('goth mommy', () => 0).prompts;
  assert.equal(prompts.length, 3);
  assert.equal(new Set(prompts.map(([q]) => q)).size, 3, 'prompts are distinct');
  // Spicy answers sit at the end of the pool, so rand ~1 reaches them only with nsfw on.
  const last = () => 0.9999;
  for (let i = 0; i < 200; i++) {
    const qs = buildMatchProfile('goth mommy', Math.random, true).prompts.map(([q]) => q);
    assert.equal(new Set(qs).size, 3, `repeated prompt: ${qs}`);
  }
  const regular = new Set();
  for (let i = 0; i < 2000; i++) buildMatchProfile('tomboy').prompts.forEach(([, a]) => regular.add(a));
  for (let i = 0; i < 200; i++) {
    assert.ok(!regular.has(buildMatchProfile('tomboy', Math.random, true).prompts[0][1]), 'nsfw card leads with a spicy answer');
  }
  assert.notEqual(buildMatchProfile('goth', last).prompts[0][1], buildMatchProfile('goth', last, true).prompts[0][1]);
});

// ---- tax ----

test('tax: amount and duration parsing', async () => {
  const { parseTaxAmount, parseTaxDuration, formatMoney } = await import('../server/bots/WallBot.js');
  assert.equal(parseTaxAmount('5m'), 5_000_000);
  assert.equal(parseTaxAmount('500k'), 500_000);
  assert.equal(parseTaxAmount('1.5b'), 1_500_000_000);
  assert.equal(parseTaxAmount('$5,000,000'), 5_000_000);
  for (const bad of ['', 'five', '0', '5x', '-5m']) assert.equal(parseTaxAmount(bad), null, bad);
  assert.equal(parseTaxDuration('24hr'), 24 * 3600000);
  assert.equal(parseTaxDuration('12h'), 12 * 3600000);
  assert.equal(parseTaxDuration('2d'), 48 * 3600000);
  assert.equal(parseTaxDuration('90m'), 90 * 60000);
  assert.equal(parseTaxDuration('6'), 6 * 3600000, 'bare number is hours');
  for (const bad of ['', 'soon', '0h', '90d', '30s']) assert.equal(parseTaxDuration(bad), null, bad);
  assert.equal(formatMoney(5_000_000), '$5,000,000');
});

function taxFixture() {
  clearWallTables();
  clearTaxes();
  const add = (player, tags) => {
    db.upsertWallPlayer.run({ user_id: USER, player, verified: 1, label: '', added_at: Date.now() });
    db.updateWallPlayerTax.run({ user_id: USER, player, tax: 0, tax_admin: 0, discord_id: '', label: '', dm_channels: '', ...tags });
  };
  const session = { account: { id: 'a', username: 'wallbot' }, bot: { username: 'wallbot' }, status: 'online', sendChat() {} };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  const whispers = [];
  wb._whisper = (userId, player, text) => whispers.push([player, text]);
  const posts = [];
  wb._postDiscord = (userId, webhook, text, embed, role, users = []) => posts.push({ webhook, text, embed, users });
  const boards = [];
  wb._upsertDiscord = async (userId, webhook, embed, msgId) => { boards.push({ webhook, embed, msgId }); return msgId || `m${boards.length}`; };
  const dm = (from, msg) => wb.handleChat(USER, session, `[${from} -> me] ${msg}`);
  const status = (player) => {
    const tax = db.currentTax.get(USER) || db.lastTax.get(USER);
    return db.duesForTax.all(tax.id).find((d) => d.player === player)?.status;
  };
  const owed = (player, now = Date.now()) => owedFor(db.openDues.all(USER), now).get(player)?.owed || 0;
  return { add, wb, whispers, posts, boards, dm, status, owed };
}

// Push the running tax past its due time, as if `ago` ms have passed since then.
function expireTax(wb, ago = 0) {
  const tax = db.currentTax.get(USER);
  db.default.prepare('UPDATE taxes SET due_at = ? WHERE id = ?').run(Date.now() - ago, tax.id);
  wb._taxTick(USER);
  db.default.prepare('UPDATE taxes SET ended_at = ? WHERE id = ?').run(Date.now() - ago, tax.id);
}

test('tax: start, ongoing, paid claim, pending, confirm; no log posts, the board edits instead', async () => {
  const { add, wb, whispers, posts, boards, dm, status } = taxFixture();
  db.updateSettings(USER, {
    wall_enabled: 1, wall_require_verified: 1, wall_chat_pattern: 'dm', wall_to_minecraft: 1,
    tax_discord_webhook: 'https://discord.test/tax', tax_log_discord_webhook: 'https://discord.test/taxlog',
  });
  add('boss', { tax_admin: 1 });
  add('bob', { tax: 1, discord_id: '123456789012345678' });
  add('sam', { tax: 1 });
  const settle = () => wb._stateFor(USER).taxBoardChain;
  try {
    dm('Bob', 'tax 5m 24hr');
    assert.equal(db.currentTax.get(USER), undefined, 'non-admins cannot start a tax');

    dm('Boss', 'tax 5m 24hr 8m');
    assert.deepEqual(whispers.pop(), ['boss', 'Starting tax collection.']);
    const tax = db.currentTax.get(USER);
    assert.equal(tax.amount, 5_000_000);
    assert.equal(tax.late_amount, 8_000_000, 'the trailing amount is the late amount');
    assert.equal(posts[0].webhook, 'https://discord.test/tax');
    assert.deepEqual(posts[0].users, ['123456789012345678'], 'start pings taxed players with a Discord ID');
    await settle();
    assert.equal(boards.length, 1);
    assert.equal(boards[0].webhook, 'https://discord.test/taxlog', 'the board lives in the #tax log channel');
    assert.equal(boards[0].msgId, '', 'a new tax posts a new board');
    assert.match(boards[0].embed.title, /\$5,000,000 per player/, 'the board says the tax amount');
    assert.match(boards[0].embed.description, /\$8,000,000/, 'and the late amount');

    dm('Boss', 'tax 1m 1hr');
    assert.deepEqual(whispers.pop(), ['boss', 'Error: Ongoing Tax']);

    const before = posts.length;
    dm('Bob', 'paid');
    assert.equal(status('bob'), 'claimed');
    assert.deepEqual(whispers.shift(), ['bob', 'Got it (5m). waiting for the IRS to confirm.']);
    assert.deepEqual(whispers.shift(), ['boss', 'Bob paid 5m? confirm Bob / deny Bob'], 'names as the server spelled them');
    assert.equal(posts.length, before, 'no payment log post');
    await settle();
    assert.equal(boards.at(-1).msgId, 'm1', 'edits the same board');
    assert.match(boards.at(-1).embed.description, /Bob\s+pending 5m/);

    dm('Boss', 'pending');
    assert.match(whispers.pop()[1], /^Waiting \(1\): bob$/i);

    dm('Boss', 'confirm bob');
    assert.equal(status('bob'), 'paid');
    await settle();
    assert.match(boards.at(-1).embed.description, /Bob\s+confirmed/);

    // A second admin acting on the same claim finds nothing to do.
    add('boss2', { tax_admin: 1 });
    dm('Boss2', 'confirm bob');
    assert.deepEqual(whispers.pop(), ['boss2', 'Bob has nothing to confirm.']);
    dm('Boss2', 'deny bob');
    assert.equal(status('bob'), 'paid');

    dm('Boss', 'unpaid');
    assert.match(whispers.pop()[1], /^Unpaid \(1\): sam$/i);

    // Reminder pings only the unpaid.
    db.setTaxReminderAt.run(0, tax.id);
    wb._taxTick(USER);
    assert.deepEqual(posts.at(-1).users, [], 'sam has no Discord ID, bob already paid');
    assert.match(posts.at(-1).embed.fields[0].value, /sam/i);

    // Due: overdue post closes it.
    expireTax(wb);
    assert.equal(db.currentTax.get(USER), undefined);
    assert.equal(posts.at(-1).embed.title, '🚨 Tax overdue');
  } finally {
    wb.stopAll();
    clearTaxes();
  }
});

test('tax: paid <names> claims several, one confirm settles them', () => {
  const { add, wb, whispers, dm, status } = taxFixture();
  db.updateSettings(USER, { wall_enabled: 1, wall_chat_pattern: 'dm', wall_to_minecraft: 1, tax_discord_webhook: '', tax_log_discord_webhook: '', wall_discord_webhook: '' });
  add('boss', { tax_admin: 1 });
  add('sam', { tax: 1 });
  add('ann', { tax: 1 });
  try {
    dm('Boss', 'tax 5m 24hr');
    whispers.length = 0;
    dm('Sam', 'paid ann');
    assert.equal(status('sam'), 'claimed');
    assert.equal(status('ann'), 'claimed');
    assert.deepEqual(whispers.find(([p]) => p === 'boss'), ['boss', 'Sam paid 10m for Sam ann? confirm Sam ann']);
    dm('Sam', 'paid 5 for that'); // not a claim: "5", "for", "that" aren't taxed players
    dm('Boss', 'confirm sam ann');
    assert.equal(status('sam'), 'paid');
    assert.equal(status('ann'), 'paid');
    assert.deepEqual(whispers.pop(), ['boss', 'Confirmed Sam, ann.']);
  } finally {
    wb.stopAll();
    clearTaxes();
  }
});

test('tax debt: a missed tax carries over, 24h grace then the late amount, paid all, sold box', async () => {
  const { add, wb, whispers, boards, dm, status, owed } = taxFixture();
  db.updateSettings(USER, { wall_enabled: 1, wall_chat_pattern: 'dm', wall_to_minecraft: 1, tax_discord_webhook: '', tax_log_discord_webhook: 'https://discord.test/board', wall_discord_webhook: '' });
  add('boss', { tax_admin: 1 });
  add('bob', { tax: 1 });
  add('sam', { tax: 1 });
  const H = 3600e3;
  try {
    dm('Boss', 'tax 25m 24hr 40m');
    dm('Sam', 'paid');
    dm('Boss', 'confirm sam');
    dm('Bob', 'paid');               // claimed, never confirmed: still owes
    expireTax(wb);
    assert.equal(owed('sam'), 0);
    assert.equal(owed('bob'), 25e6, 'in the 24h grace it is still the base amount');
    assert.equal(owed('bob', Date.now() + 25 * H), 40e6, 'after the grace, the late amount');

    // Early end owes nothing.
    dm('Boss', 'tax 10m 24hr');
    dm('Boss', 'tax end');
    assert.equal(owed('sam'), 0, 'an ended-early tax is never debt');

    // Grace runs out: the board is redrawn once with the late amount.
    db.default.prepare('UPDATE taxes SET ended_at = ? WHERE ended_early = 0').run(Date.now() - 25 * H);
    db.default.prepare('UPDATE tax_dues SET status = ? WHERE player = ?').run('', 'bob'); // admin denied it
    await wb._stateFor(USER).taxBoardChain;
    boards.length = 0;
    wb._taxTick(USER);
    await wb._stateFor(USER).taxBoardChain;
    assert.equal(boards.length, 1);
    assert.match(boards[0].embed.description, /Bob\s+-\s+40m/, 'not on the last tax, owes 40m');
    wb._taxTick(USER);
    await wb._stateFor(USER).taxBoardChain;
    assert.equal(boards.length, 1, 'only once');

    // Second tax: plain `paid` covers only it, so the old debt stays.
    dm('Boss', 'tax 50m 24hr');
    dm('Bob', 'paid');
    dm('Boss', 'confirm bob');
    assert.equal(status('bob'), 'paid');
    assert.equal(owed('bob'), 40e6, 'paid the new tax, still owes the old one');

    // `paid all` covers the back tax; one confirm clears it.
    whispers.length = 0;
    dm('Bob', 'paid all');
    assert.deepEqual(whispers.shift(), ['bob', 'Got it (40m). waiting for the IRS to confirm.']);
    dm('Boss', 'confirm bob');
    assert.equal(owed('bob'), 0);

    // Sam misses this one; the admin sells his box instead.
    dm('Boss', 'tax end');
    dm('Boss', 'tax 5m 24hr');
    expireTax(wb);
    assert.equal(owed('sam'), 5e6);
    dm('Boss', 'sold sam');
    assert.equal(owed('sam'), 0);
    assert.deepEqual(whispers.pop(), ['boss', 'Cleared back tax for Sam.']);
    dm('Boss', 'sold sam');
    assert.deepEqual(whispers.pop(), ['boss', 'Sam owes no back tax.']);
  } finally {
    wb.stopAll();
    clearTaxes();
  }
});

test('tax: presets start by name; the board table and owedFor', () => {
  const { add, wb, dm } = taxFixture();
  db.updateSettings(USER, { wall_enabled: 1, wall_chat_pattern: 'dm', wall_to_minecraft: 1, tax_discord_webhook: '', tax_log_discord_webhook: '', wall_discord_webhook: '' });
  add('boss', { tax_admin: 1 });
  add('bob', { tax: 1 });
  try {
    db.insertTaxPreset.run({ user_id: USER, name: 'Weekly Spawners', amount: 20e6, late_amount: 30e6, duration_ms: 48 * 3600e3 });
    dm('Boss', 'tax weekly spawners');
    const tax = db.currentTax.get(USER);
    assert.deepEqual([tax.name, tax.amount, tax.late_amount], ['Weekly Spawners', 20e6, 30e6]);
    assert.match(wb.taxBoardEmbed(USER).title, /\$20,000,000 per player \(Weekly Spawners\)/);
  } finally {
    wb.stopAll();
    clearTaxes();
  }

  const table = formatTaxBoard([
    { name: 'zed', status: 'paid', claimed: 0, owed: 0, grace: false },
    { name: 'amy', status: '', claimed: 0, owed: 25e6, grace: true },
    { name: 'bob', status: '', claimed: 65e6, owed: 40e6, grace: false },
    { name: 'old', status: null, claimed: 0, owed: 1.5e6, grace: false },
  ]);
  const lines = table.split('\n').slice(1, -1);
  assert.match(lines[0], /^Name\s+Status\s+Owed$/);
  assert.deepEqual(lines.slice(1).map((l) => l.split(/\s{2,}/)), [
    ['bob', 'pending 65m', '40m'], ['amy', 'unpaid', '25m*'], ['zed', 'confirmed', '0'], ['old', '-', '1.5m'],
  ]);

  const T = 1e12;
  const due = (o) => ({ player: 'p', status: '', amount: 10, late_amount: 15, ended_at: T, ended_early: 0, ...o });
  assert.deepEqual(owedFor([due({})], T + 1).get('p'), { owed: 10, grace: true, claimed: 0 });
  assert.deepEqual(owedFor([due({})], T + 25 * 3600e3).get('p'), { owed: 15, grace: false, claimed: 0 });
  assert.equal(owedFor([due({ ended_early: 1 })], T).get('p'), undefined);
  assert.deepEqual(owedFor([due({ ended_at: 0, status: 'claimed' })], T).get('p'), { owed: 0, grace: false, claimed: 10 }, 'running tax: claimed, not debt');
});

test('tax: pending lists nicknames packed into one message; everything else uses the IGN', () => {
  clearWallTables();
  clearTaxes();
  db.updateSettings(USER, { wall_enabled: 1, wall_chat_pattern: 'dm', wall_to_minecraft: 1, wall_msg_command: '/msg', tax_discord_webhook: '', tax_log_discord_webhook: '', wall_discord_webhook: '' });
  const add = (ign, label, tags = {}) => {
    const player = ign.toLowerCase();
    db.upsertWallPlayer.run({ user_id: USER, player, verified: 1, label: '', added_at: Date.now() });
    db.updateWallPlayerTax.run({ user_id: USER, player, tax: 1, tax_admin: 0, discord_id: '', label, dm_channels: '', ...tags });
    db.setDisplayName(ign, USER, player);
  };
  add('Boss', '', { tax: 0, tax_admin: 1 });
  const roster = [['PugDog', 'Pug'], ['Certifications', 'Cert'], ['xxuuaann1', 'Juan'], ['PvpUprise', 'Uprise'],
    ['Basescrum', 'Base'], ['Squeejiy', 'Squee'], ['Uloserawr', 'Uloser'], ['KingShipWrecked', 'King'],
    ['GlitchSword', 'Glitch'], ['FestiveColin', 'Colin'], ['RoseAkira', 'Rose'], ['Wolf', '']];
  for (const [ign, nick] of roster) add(ign, nick);
  const session = { account: { id: 'a', username: 'wallbot' }, bot: { username: 'wallbot' }, status: 'online', sendChat() {} };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  const whispers = [];
  wb._whisper = (userId, player, text) => whispers.push([player, text]);
  const dm = (from, msg) => wb.handleChat(USER, session, `[${from} -> me] ${msg}`);
  try {
    dm('Boss', 'tax 5m 24hr');
    whispers.length = 0;
    dm('PugDog', 'paid');
    assert.deepEqual(whispers.pop(), ['boss', 'PugDog paid 5m? confirm PugDog / deny PugDog'], 'the admin ping uses the IGN');
    const taxId = db.currentTax.get(USER).id;
    for (const r of db.listWallPlayers.all(USER)) if (r.tax) db.setDueStatus.run('claimed', taxId, r.player);
    whispers.length = 0;
    dm('Boss', 'pending');
    assert.equal(whispers.length, 1, `one message: ${whispers}`);
    const [, line] = whispers[0];
    assert.ok(`/msg Boss ${line}`.length <= 100, line);
    assert.match(line, /\bPug\b/);
    assert.match(line, /\bWolf\b/, 'no nickname = the IGN');
    assert.ok(!/PugDog/.test(line), 'pending shows the nickname, not the IGN');

    whispers.length = 0;
    dm('Boss', 'confirm Juan');
    assert.equal(db.duesForTax.all(taxId).find((d) => d.player === 'xxuuaann1').status, 'paid', 'confirm takes the nickname');
    assert.deepEqual(whispers.pop(), ['boss', 'Confirmed xxuuaann1.'], 'but answers with the IGN');
  } finally {
    wb.stopAll();
    clearTaxes();
  }
});

test('diffBans: fresh rows, vanished bans to look up, expired/old bans dropped', async () => {
  const { diffBans, unbanEmbed } = await import('../server/bots/WallBot.js');
  const now = Date.parse('2026-11-24T12:00:00Z');
  const ban = (player, at, expiresAt = 0) => ({ player, at, expiresAt, rules: ['2.1.a'], reason: '(Shiva)', duration: expiresAt ? '1 day' : 'Permanent' });
  const H = 3600e3;
  const ledger = [
    ban('Old', now - 9 * H, now + 9 * H),       // still on the page
    { ...ban('Seen', now - 99 * H), checkedAt: now - H }, // off the page, checked recently
    ban('Gone', now - 6 * H, now + 20 * H),     // off the page, never checked: looked up first
    ban('Ended', now - 7 * H, now - H),         // past its end: dropped silently
    ban('Ancient', now - 91 * 24 * H),          // older than the 90-day ledger: dropped silently
  ];
  const page = [ban('New2', now - 1000), ban('new1', now - 2000), ban('OLD', now - 9 * H, now + 9 * H)];
  const { fresh, vanished, ledger: next } = diffBans(ledger, page, now);
  assert.deepEqual(fresh.map((b) => b.player), ['new1', 'New2']); // oldest first; case-insensitive match on Old
  assert.deepEqual(vanished.map((b) => b.player), ['Gone', 'Seen']);
  assert.deepEqual(next.map((b) => b.player).sort(), ['Gone', 'New2', 'Old', 'Seen', 'new1']);
  assert.match(unbanEmbed(vanished[0], now).author.name, /Gone was unbanned/);
});

test('banStatus reads a lookup page: unbanned, expired, active, re-ban, missing', async () => {
  const { parseBans, banStatus } = await import('../server/bots/WallBot.js');
  // Trimmed from cosmicreborn.com/punishments/lookup?search=frozenatwarp: a 30-day ban raised to
  // Permanent keeps its own row, still active, so the re-ban must not read as an unban.
  const row = (at, exp, tail) => `<tr><td><span data-utc="${at}">x</span></td><td><img src="h.png"> frozenatwarp </td>
    <td><a href="/rules">2.1.a</a> Cheats </td><td> 30 days </td><td>${exp}${tail}</td></tr>`;
  const html = `<table><tbody>
    ${row('2026-11-26T08:18:22+00:00', '', ' Never ')}
    ${row('2026-11-26T08:04:54+00:00', '<span data-utc="2026-12-26T08:04:54+00:00">Dec 26</span>', '<small> in 29 days </small>')}
    ${row('2026-10-24T00:05:14+00:00', '<span data-utc="2026-11-07T00:05:14+00:00">Nov 7</span>', '<small> Unbanned <span data-utc-relative="2026-10-24T00:46:58+00:00">1 month ago</span></small>')}
    ${row('2026-08-18T11:09:43+00:00', '<span data-utc="2026-09-17T11:09:43+00:00">Sep 17</span>', '<small> Expired <span>2 months ago</span></small>')}
  </tbody></table>`;
  const rows = parseBans(html);
  const at = (iso) => ({ player: 'FrozenAtWarp', at: Date.parse(iso) });
  assert.equal(banStatus(rows, at('2026-11-26T08:04:54Z')), 'active');
  assert.equal(banStatus(rows, at('2026-10-24T00:05:14Z')), 'unbanned');
  assert.equal(banStatus(rows, at('2026-08-18T11:09:43Z')), 'expired');
  assert.equal(banStatus(rows, at('2026-01-01T00:00:00Z')), null);
});

test('ingestBans: browser-sent pages post new bans, ask for lookups, then post the unban', async () => {
  const { wb } = harness({ ban_discord_webhook: 'https://discord.test/bans' });
  const posts = [];
  wb._postDiscord = (userId, webhook, text, embed) => posts.push({ webhook, embed });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 404 }); // Mojang name lookup: miss
  const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', '+00:00');
  const now = Date.now();
  const row = (at, player, expires) => `<tr><td><span data-utc="${iso(at)}">x</span></td><td><a>${player}</a></td>`
    + `<td><a>2.1.a</a> Cheating (Shiva)</td><td>30 days</td><td>${expires}</td></tr>`;
  const oldAt = Math.floor((now - 3 * 24 * 3600e3) / 1000) * 1000;
  db.setPostedBans.run(USER, JSON.stringify([
    { at: oldAt, player: 'Gaeey', rules: ['2.1.a'], reason: 'Cheating (Shiva)', duration: '30 days', expiresAt: now + 20 * 24 * 3600e3 },
  ]));
  try {
    const page = `<tbody>${row(now - 60e3, 'znapsoftly', '<span data-utc="2027-01-01T00:00:00+00:00">x</span>')}</tbody>`;
    assert.deepEqual(await wb.ingestBans(USER, page), ['Gaeey']);
    assert.equal(posts.length, 1, 'the new ban is posted on the first pass');

    const lookup = `<tbody>${row(oldAt, 'Gaeey', 'Unbanned 1 hour ago')}</tbody>`;
    assert.deepEqual(await wb.ingestBans(USER, page, { gaeey: lookup }), []);
    assert.equal(posts.length, 2, 'second pass posts only the unban');
    assert.ok(!db.getWallState.get(USER).posted_bans.includes('Gaeey'));
  } finally {
    globalThis.fetch = realFetch;
    clearInterval(wb._tickTimer);
    db.updateSettings(USER, { ban_discord_webhook: '' });
  }
});

test('ingestBans: with more than 10 bans off the page, the lookups the browser sends are the ones used', async () => {
  // Regression: the first pass stamped checkedAt on the 10 it couldn't read yet, so the second pass
  // picked the *next* 10 and threw the sent pages away. No unban ever posted once the queue passed 10.
  const { wb } = harness({ ban_discord_webhook: 'https://discord.test/bans' });
  const posts = [];
  wb._postDiscord = (userId, webhook, text, embed) => posts.push(embed);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 404 });
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString().replace('.000Z', '+00:00');
  const row = (at, player, expires) => `<tr><td><span data-utc="${iso(at)}">x</span></td><td><a>${player}</a></td>`
    + `<td><a>2.1.a</a> Cheating (Shiva)</td><td>30 days</td><td>${expires}</td></tr>`;
  const bans = Array.from({ length: 15 }, (_, i) => ({
    at: Math.floor((now - (i + 2) * 3600e3) / 1000) * 1000, player: `Player${i}`, rules: ['2.1.a'],
    reason: 'Cheating (Shiva)', duration: '30 days', expiresAt: now + 20 * 24 * 3600e3,
  }));
  db.setPostedBans.run(USER, JSON.stringify(bans));
  try {
    const page = `<tbody>${row(Math.floor((now - 60e3) / 1000) * 1000, 'someoneelse', 'x')}</tbody>`;
    const want = await wb.ingestBans(USER, page);
    assert.equal(want.length, 10);
    const lookups = {};
    for (const p of want) {
      const b = bans.find((x) => x.player === p);
      lookups[p.toLowerCase()] = `<tbody>${row(b.at, p, p === want[9] ? 'Unbanned 1 hour ago' : '<span data-utc="2027-01-01T00:00:00+00:00">x</span>')}</tbody>`;
    }
    posts.length = 0;
    await wb.ingestBans(USER, page, lookups);
    assert.deepEqual(posts.map((e) => e.author.name), [`${want[9]} was unbanned`]);
  } finally {
    globalThis.fetch = realFetch;
    clearInterval(wb._tickTimer);
    db.updateSettings(USER, { ban_discord_webhook: '' });
  }
});

// ---- Faction watch (/f f) ----
// Trimmed from a real `/f f silence` capture: verbatim structure and hover strings.
const { parseFactionInfo, diffFaction, describeEvent, parseAgo } = await import('../server/bots/factionWatch.js');
const FF_SAMPLE = [
  { text: '___________________.[ Silence (#3) ].___________________', json: { extra: [{ text: '___________________.[ ' }, { text: 'Silence' }, { text: ' (#3)' }, { text: ' ].___________________' }], text: '' } },
  { text: 'Description: 10m tax due 11/26 EOD', json: { text: 'Description: 10m tax due 11/26 EOD' } },
  { text: 'Bounty Cooldown: 3h 7s', json: { extra: [{ hoverEvent: { action: 'show_text', value: '§bRequired Deaths: §d6\n§b1. §dNaature: §b3 hours 7 seconds' }, text: 'Bounty Cooldown: ' }], text: '' } },
  { text: 'Online (3/5): ***NuffGeezy Nuffingg , *LaterHoe , *afk Kamop ', json: { color: 'aqua', text: 'Online (', extra: [
    { text: '3' }, { text: '/' }, { text: '5' }, { text: '): ' },
    { clickEvent: { action: 'run_command', value: '/seen Nuffingg' }, hoverEvent: { action: 'show_text', value: '§bUsername: §dNuffingg\n§bBalance: §d$139,819,876\n§bLogged in: §d1h 38m 48s ago\n§bDiscord Linked: §a§l✔\n§bVoice Chat: §a§l✔' }, extra: [{ bold: true, text: 'NuffGeezy' }, ' Nuffingg '], text: '***' },
    { text: ', ' },
    { hoverEvent: { action: 'show_text', value: '§bUsername: §dLaterHoe\n§bBalance: §d$380,622,782\n§bLogged in: §d1h 4m 50s ago\n§bDiscord Linked: §a§l✔\n§bVoice Chat: §a§l✔' }, text: '*LaterHoe ' },
    { text: ', ' },
    { hoverEvent: { action: 'show_text', value: '§bUsername: §dKamop\n§bBalance: §d$20,598,086\n§bLogged in: §d14h 43m 18s ago\n§bDiscord Linked: §a§l✔\n§bVoice Chat: §c§l✘§7 (Requires the Reborn Launcher)' }, extra: [' Kamop '], text: '*afk' },
  ] } },
  { text: '<Someone> Online (99/99): noise', json: { text: '<Someone> Online (99/99): noise' } },
  { text: 'Offline (2/5): *Lawyer King_Cobra , *Johnnysaurus ', json: { text: 'Offline (', extra: [
    { hoverEvent: { action: 'show_text', value: '§bUsername: §dKing_Cobra\n§bBalance: §d$3,844,489\n§bLogged out: §d2m 32s ago' }, extra: [' King_Cobra '], text: '*' },
    { hoverEvent: { action: 'show_text', value: '§bUsername: §dJohnnysaurus\n§bBalance: §d$281,728,151\n§bLogged out: §d17h 31m 53s ago' }, text: '*Johnnysaurus ' },
  ] } },
  { text: 'Claims: 2043/3500 ', json: { extra: [{ text: 'Claims: ' }, { text: '2043/3500 ' }], text: '' } },
];

test('parseFactionInfo reads members, client and login times from the /f f hover data', () => {
  const now = 10_000_000_000;
  const f = parseFactionInfo(FF_SAMPLE, now);
  assert.equal(f.name, 'Silence');
  assert.deepEqual(f.online.map((m) => m.name), ['Nuffingg', 'LaterHoe', 'Kamop']);
  assert.deepEqual(f.online.map((m) => m.client), [true, true, false]);
  assert.equal(f.online[0].at, now - parseAgo('1h 38m 48s'));
  assert.deepEqual(f.offline.map((m) => m.name), ['King_Cobra', 'Johnnysaurus']);
  assert.equal(f.offline[0].at, now - (2 * 60 + 32) * 1000);
  assert.equal(f.claims, 2043);
  assert.equal(f.maxClaims, 3500);
  assert.equal(parseFactionInfo([{ text: 'Unknown faction', json: {} }]), null);
});

test('diffFaction: first poll is silent, then joins, leaves, relogs and claim changes', () => {
  const t0 = 10_000_000_000;
  const first = diffFaction(null, parseFactionInfo(FF_SAMPLE, t0), t0);
  assert.deepEqual(first.events, []);

  // Five minutes later: same reply re-read (login times drift a few seconds) → nothing.
  const t1 = t0 + 5 * 60 * 1000;
  const same = parseFactionInfo(FF_SAMPLE, t1);
  for (const m of same.online) m.at -= 5 * 60 * 1000 - 3000;
  assert.deepEqual(diffFaction(first.state, same, t1).events, []);

  // Kamop logs off (1 min ago), King_Cobra logs on, LaterHoe relogged, claims +12.
  const cur = {
    name: 'Silence', claims: 2055, maxClaims: 3500,
    online: [
      { name: 'Nuffingg', at: first.state.online.nuffingg.since, client: true },
      { name: 'LaterHoe', at: t1 - 60_000, client: true },
      { name: 'King_Cobra', at: t1 - 30_000, client: false },
    ],
    offline: [{ name: 'Kamop', at: t1 - 60_000, client: null }],
  };
  const { events } = diffFaction(first.state, cur, t1);
  const lines = events.map((e) => describeEvent('Silence', e));
  assert.ok(lines.includes('King_Cobra logged on (no Cosmic Client)'));
  assert.ok(lines.includes('LaterHoe logged on (Cosmic Client)'));
  assert.ok(lines.some((l) => /^LaterHoe logged off after 1h 8m/.test(l)), lines.join(' | '));
  assert.ok(lines.some((l) => /^Kamop logged off after 14h 47m/.test(l)), lines.join(' | '));
  assert.ok(lines.includes('Silence claimed 12 claims (2,043 → 2,055)'));
  assert.equal(describeEvent('Silence', { kind: 'claims', from: 10, to: 9 }), 'Silence lost 1 claim (10 → 9)');
});

test('factionListEmbed: live list with recent activity; factionEmbeds: one pinging embed per claim change', async () => {
  const { factionEmbeds, factionListEmbed, recentActivity, factionPreview } = await import('../server/bots/factionWatch.js');
  const now = 1_000_000_000;
  const info = {
    online: [{ name: 'Kamop', at: now - 134 * 60000, client: true }, { name: 'Bob', at: null, client: null }],
    offline: [{ name: 'King_Cobra' }],
    claims: 2055,
    maxClaims: 3500,
  };
  const events = [
    { kind: 'join', player: 'Kamop', client: true },
    { kind: 'leave', player: 'King_Cobra', played: 134 * 60000 },
    { kind: 'claims', from: 2043, to: 2055 },
  ];
  const recent = recentActivity([{ kind: 'join', player: 'Old', client: null, at: 1000 }], events, now);
  assert.deepEqual(recent.map((e) => e.player), ['King_Cobra', 'Kamop', 'Old']);
  assert.equal(recentActivity([], Array.from({ length: 30 }, () => events[0]), now).length, 10);

  const list = factionListEmbed('Silence', info, recent, now);
  assert.deepEqual(list.fields.map((f) => f.name), ['Online (2)', 'Offline (1)', 'Recent activity']);
  assert.match(list.fields[0].value, /Kamop\*\* · 2h 14m 0s · Cosmic Client/);
  assert.equal(list.fields[1].value, 'King_Cobra');
  assert.match(list.fields[2].value, /^🔴 King_Cobra logged off after 2h 14m 0s · <t:1000000:R>/);
  assert.match(list.fields[2].value, /🟢 Kamop logged on \(Cosmic Client\)/);
  assert.deepEqual(factionListEmbed('Silence', info, [], now).fields.length, 2);

  const out = factionEmbeds('Silence', events, info);
  assert.deepEqual(out.map((o) => o.ping), [true]);
  assert.equal(out[0].embed.title, 'Silence claimed 12 claims');
  assert.equal(out[0].embed.fields[2].value, '+12');
  assert.deepEqual(factionEmbeds('Silence', events.slice(0, 2), info), []);
  // A huge roster stays under Discord's 1024-char field cap.
  const many = { ...info, online: Array.from({ length: 80 }, (_, i) => ({ name: `Player_${i}_longname`, at: now, client: true })) };
  assert.ok(factionListEmbed('X', many, [], now).fields[0].value.length <= 1024);
  assert.equal(factionPreview('Silence').length, 3);
});

test('discord DMs: tax start DMs only taxed players who opted in, other posts only to opted-in channels', () => {
  clearWallTables();
  clearTaxes();
  db.updateSettings(USER, { wall_enabled: 1, wall_require_verified: 1, wall_chat_pattern: 'dm', wall_to_minecraft: 1, tax_discord_webhook: '' , wall_discord_webhook: '' });
  const add = (player, tags) => {
    db.upsertWallPlayer.run({ user_id: USER, player, verified: 1, label: '', added_at: Date.now() });
    db.updateWallPlayerTax.run({ user_id: USER, player, tax: 0, tax_admin: 0, discord_id: '', label: '', dm_channels: '', ...tags });
  };
  add('boss', { tax_admin: 1, discord_id: '111111111111111111', dm_channels: 'raid,bans' });
  add('bob', { tax: 1, discord_id: '222222222222222222', dm_channels: 'tax' });
  add('al', { tax: 1, discord_id: '333333333333333333' }); // linked but tax DMs off
  add('sam', { tax: 1 });
  const session = { account: { id: 'a', username: 'wallbot' }, bot: { username: 'wallbot' }, status: 'online', sendChat() {} };
  const wb = new WallBot({ emitToUser() {}, resolveSession: () => session });
  wb._whisper = () => {};
  wb._postDiscord = () => {};
  const dms = [];
  wb._dm = (userId, id, text, embed) => dms.push({ id, text, embed });
  const prev = process.env.DISCORD_BOT_TOKEN;
  process.env.DISCORD_BOT_TOKEN = 'test';
  try {
    wb.handleChat(USER, session, '[Boss -> me] tax 5m 24hr');
    assert.deepEqual(dms.map((d) => d.id), ['222222222222222222'], 'only taxed players who ticked tax DMs, even with no webhook');
    assert.match(dms[0].embed.description, /\$5,000,000/);

    dms.length = 0;
    wb.dmSubscribers(USER, 'raid', 'weewoo');
    wb.dmSubscribers(USER, 'wall', 'reminder');
    assert.deepEqual(dms.map((d) => [d.id, d.text]), [['111111111111111111', 'weewoo']]);
  } finally {
    if (prev === undefined) delete process.env.DISCORD_BOT_TOKEN; else process.env.DISCORD_BOT_TOKEN = prev;
    wb.stopAll();
    clearTaxes();
  }
});

test('planDeletes: filters, skips pins, splits bulk vs old', async () => {
  const { planDeletes } = await import('../server/discordPurge.js');
  const now = Date.now();
  const sf = (ms) => String(BigInt(ms - 1420070400000) << 22n);
  const msgs = [
    { id: sf(now - 1000), author: { id: 'a' } },
    { id: sf(now - 2000), author: { id: 'b', bot: true }, webhook_id: 'w' },
    { id: sf(now - 3000), author: { id: 'a' }, pinned: true },
    { id: sf(now - 20 * 86400000), author: { id: 'a' } },
  ];
  assert.deepEqual(planDeletes(msgs, { count: 10, now }), { bulk: [msgs[0].id, msgs[1].id], single: [msgs[3].id] });
  assert.deepEqual(planDeletes(msgs, { count: 1, userId: 'a', now }), { bulk: [msgs[0].id], single: [] });
  assert.deepEqual(planDeletes(msgs, { count: 10, botPosts: true, now }), { bulk: [msgs[1].id], single: [] });
});

test('fishing bubbles: PvE needs x >= 169 AND z >= 116, and the Location line parses', async () => {
  const { inPveZone, BUBBLE_RE, BUBBLE_LOC_RE } = await import('../server/bots/WallBot.js');
  assert.ok(inPveZone(169, 116));
  assert.ok(inPveZone(441, 369));
  assert.ok(!inPveZone(32, -75));
  assert.ok(!inPveZone(168, 200));
  assert.ok(!inPveZone(300, 115));
  assert.equal(BUBBLE_RE.exec('˚∘˙○˚ A Fishing Bubble has formed in /ruins! ˚○˙∘˚')[1], '/ruins');
  assert.deepEqual(BUBBLE_LOC_RE.exec('Location: 32x 40y -75z - pops in 30m').slice(1), ['32', '40', '-75', '30']);
});

test('fishing bubbles: only a PvE bubble right after its "formed" line posts', () => {
  const wb = new WallBot({});
  const posts = [];
  wb._postDiscord = (u, hook, text, embed) => posts.push(embed);
  const s = { fishing_discord_webhook: 'https://x' };
  wb._handleFishing(USER, s, 'Location: 250x 40y 300z - pops in 30m', 0); // no bubble line first
  wb._handleFishing(USER, s, 'A Fishing Bubble has formed in /ruins!', 0);
  wb._handleFishing(USER, s, 'Location: 32x 40y -75z - pops in 30m', 1000); // PvP
  wb._handleFishing(USER, s, 'A Fishing Bubble has formed in /ruins!', 2000);
  wb._handleFishing(USER, s, 'Location: 250x 40y 300z - pops in 30m', 3000); // PvE
  wb.stopAll();
  assert.equal(posts.length, 1);
  assert.match(posts[0].description, /\/ruins/);
});

test('faction watch by player: /f f <player> watches their faction, removing them wipes it', async () => {
  const { default: BotManager } = await import('../server/bots/BotManager.js');
  const errors = [];
  const bm = new BotManager({ emitToUser: (_u, m) => { if (m.type === 'error') errors.push(m.message); } });
  bm._postFactionEvents = async () => null;
  const ran = [];
  bm.sessions.set(`${USER}:1`, {
    status: 'online', account: { id: 1, username: 'bot1' },
    runCommandCaptureRich: async (cmd) => { ran.push(cmd); return FF_SAMPLE; },
  });
  try {
    db.updateSettings(USER, { leaderboard_account: '', fwatch_factions: '', fwatch_players: 'Ghost, kamop' });
    await bm.refreshFactionWatch(USER);
    assert.deepEqual(ran, ['/f f Ghost', '/f f kamop']);
    assert.match(errors.join('\n'), /didn't list Ghost/, 'a player not on the reply is skipped');
    let snap = bm.factionWatchSnapshot(USER);
    assert.deepEqual(snap.factions.map((f) => [f.faction, f.via]), [['silence', 'kamop']]);

    db.updateSettings(USER, { fwatch_players: '' });
    bm.pruneFactionWatch(USER);
    snap = bm.factionWatchSnapshot(USER);
    assert.equal(snap.factions.length, 0);
    assert.equal(db.getFactionWatch.get(USER, 'silence'), undefined, 'reading wiped, not just hidden');
  } finally {
    clearInterval(bm._leaderboardTimer);
    clearInterval(bm._telemetryTimer);
    clearInterval(bm._fwatchTimer);
    bm.wallBot.stopAll();
    db.updateSettings(USER, { fwatch_players: '' });
  }
});
