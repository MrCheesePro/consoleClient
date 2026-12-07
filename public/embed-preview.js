// Discord embed previews for the Wall Bot's Walls, Raid Outpost and Weewoo parts. Renders, with sample values, what
// the bot's webhook posts look like, using the templates currently in the form, and which channel
// each would land in. Display only: it reads the settings inputs and never saves anything.
//
// The shapes mirror the embeds built in server/bots/WallBot.js (_tick, _countCheck,
// _sendRaidAlert, _raidOutpostNotice), the routing in WallBot#_send, and the report embed in
// server/report.js#postToDiscord. If those change, update
// this to match — the preview is a picture of them, not a second source of truth.

const COLORS = { report: '#E67E22', alert: '#ED4245', ok: '#57F287', log: '#22D3EE', raidLog: '#9B59B6', muted: '#99AAB5' };
const DISCORD_REMINDER_DEFAULT = 'Minutes Unchecked: **{minutes}**\nLast Checker: **{player}** (Total Checks: {checks})';
const DISCORD_RAID_OUTPOST_DEFAULT = 'Raid Minutes Unchecked: **{raidMinutes}**\nLast Checker: **{raidPlayer}** (Total Raid Checks: {raidChecks})';
const DISCORD_RAID_DEFAULT = 'Check walls immediately and get online.';
// In-game chat defaults (server/db/db.js), shown under each reminder as the line sent to Minecraft.
const REMINDER_DEFAULT = 'Check Walls /msg captunnel WALLS : Minutes since last checked: {minutes} by {player}';
const RAID_OUTPOST_REMINDER_DEFAULT = 'Check Raid Outpost /msg {bot} raid : Minutes since last checked: {raidMinutes}m [{raidPlayer}]';
const SAMPLE = { minutes: 12, player: 'zghostx', checks: 127, total: 342, raidMinutes: 5, raidPlayer: 'acesoft', raidChecks: 9, bot: 'WallBot' };

const value = (key) => document.querySelector(`[data-setting="${key}"]`)?.value?.trim() || '';
const on = (key) => document.querySelector(`.toggle[data-setting="${key}"]`)?.getAttribute('aria-pressed') === 'true';

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (whole, k) => (k in values ? String(values[k]) : whole));
}

// The small subset of Discord markdown the bot's messages use: **bold**, *italic*, `code`,
// `> ` quote lines, line breaks.
// Text is set through textContent first, so nothing from a template is ever parsed as HTML.
// Discord timestamps (<t:unix:F> / <t:unix:R>) as the reader would see them.
function timestamps(text) {
  return String(text).replace(/<t:(\d+):([A-Za-z])>/g, (_, sec, style) => {
    const at = new Date(Number(sec) * 1000);
    if (style !== 'R') return at.toLocaleString([], { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const mins = Math.round((at - Date.now()) / 60000);
    const abs = Math.abs(mins);
    const span = abs < 60 ? `${abs} minute${abs === 1 ? '' : 's'}` : abs < 2880 ? `${Math.round(abs / 60)} hours` : `${Math.round(abs / 1440)} days`;
    return mins >= 0 ? `in ${span}` : `${span} ago`;
  });
}

function markdown(text) {
  const frag = document.createDocumentFragment();
  // ```code blocks``` (the tax board's table) render as one monospace block.
  const parts = timestamps(text).split(/```\n?([\s\S]*?)```/);
  if (parts.length > 1) {
    parts.forEach((part, i) => {
      if (i % 2) frag.appendChild(el('pre', 'dp-codeblock', part.replace(/\n$/, '')));
      else if (part.trim()) frag.appendChild(markdown(part.replace(/^\n+|\n+$/g, '')));
    });
    return frag;
  }
  String(parts[0]).split('\n').forEach((line, i) => {
    if (i && !line.startsWith('> ')) frag.appendChild(document.createElement('br'));
    let target = frag;
    if (line.startsWith('> ')) {
      target = document.createElement('div');
      target.className = 'dp-quote';
      frag.appendChild(target);
      line = line.slice(2);
    }
    for (const part of line.split(/(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/)) {
      if (!part) continue;
      let el;
      if (part.startsWith('**') && part.endsWith('**')) { el = document.createElement('strong'); el.textContent = part.slice(2, -2); }
      else if (part.length > 2 && part.startsWith('*') && part.endsWith('*')) { el = document.createElement('em'); el.textContent = part.slice(1, -1); }
      else if (part.startsWith('`') && part.endsWith('`')) { el = document.createElement('code'); el.textContent = part.slice(1, -1); }
      else el = document.createTextNode(part);
      target.appendChild(el);
    }
  });
  return frag;
}

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

// Where WallBot#_send would post this channel: its own webhook when toggled on with a URL, else
// the wall webhook when "Send to Discord" is on, else nowhere.
function destination(channel) {
  // Matches and reports never fall back to the wall webhook.
  if (channel === 'match') {
    return value('match_discord_webhook') ? { text: '→ match webhook', sent: true } : { text: 'not sent: match webhook is blank', sent: false };
  }
  if (channel === 'report') {
    if (!on('reports_enabled')) return { text: 'not sent: reports are turned off', sent: false };
    return value('report_discord_webhook') ? { text: '→ reports webhook', sent: true } : { text: 'not sent: reports webhook is blank', sent: false };
  }
  if (channel === 'tax' || channel === 'tax_board') {
    if (channel === 'tax_board' && value('tax_log_discord_webhook')) return { text: '→ tax board webhook', sent: true };
    if (value('tax_discord_webhook')) return { text: '→ tax announcements webhook', sent: true };
    return value('wall_discord_webhook') ? { text: '→ wall webhook', sent: true } : { text: 'not sent: no webhook set', sent: false };
  }
  if (channel === 'leaderboard') {
    if (on('leaderboard_to_discord') && value('leaderboard_discord_webhook')) return { text: '→ leaderboard webhook', sent: true };
    if (on('wall_to_discord') && value('wall_discord_webhook')) return { text: '→ wall webhook', sent: true };
    return { text: 'not sent: no webhook is on for this', sent: false };
  }
  if (channel === 'fwatch_claims' && value('fwatch_claims_discord_webhook')) return { text: '→ claim log webhook', sent: true };
  if (channel === 'fwatch' || channel === 'fwatch_claims') {
    if (value('fwatch_discord_webhook')) return { text: '→ faction watch webhook', sent: true };
    return value('wall_discord_webhook') ? { text: '→ wall webhook', sent: true } : { text: 'not sent: no webhook set', sent: false };
  }
  const own = {
    check: on('check_to_discord') && value('check_discord_webhook') ? 'logs webhook' : null,
    raid: on('raid_to_discord') && value('raid_discord_webhook') ? 'weewoo webhook' : null,
    raid_outpost: value('raid_outpost_discord_webhook') ? 'Raid Outpost webhook' : null,
  }[channel];
  if (own) return { text: `→ ${own}`, sent: true };
  if (on('wall_to_discord') && value('wall_discord_webhook')) return { text: '→ wall webhook', sent: true };
  return { text: 'not sent: no webhook is on for this', sent: false };
}

// The role mention WallBot puts in a post's content, mirroring parseRoleId.
function pingLine(toggleKey) {
  if (!on(toggleKey)) return null;
  const m = /^\s*(?:<@&)?(\d{5,25})>?\s*$/.exec(value('discord_ping_role'));
  return m ? '@Role' : null;
}

function embed({ name, when, channel, color, author, authorIcon = true, thumb, title, description, fields, footer, chat, ping }) {
  const wrap = el('figure', 'dp-item');
  const where = destination(channel);
  const cap = el('figcaption', 'dp-caption');
  cap.append(el('span', 'dp-name', name), el('span', `dp-where${where.sent ? '' : ' off'}`, where.text));
  wrap.appendChild(cap);
  if (when) wrap.appendChild(el('p', 'dp-when', when));

  if (ping) wrap.appendChild(el('div', 'dp-ping', ping));
  const card = el('div', 'dp-embed');
  card.style.borderLeftColor = color;
  if (author) {
    const a = el('div', 'dp-author');
    if (authorIcon) a.appendChild(el('span', 'dp-avatar'));
    a.appendChild(el('span', '', author));
    card.appendChild(a);
  }
  // Discord floats the thumbnail top-right; a placeholder square stands in for the player head.
  if (thumb) card.prepend(el('span', 'dp-thumb'));
  if (title) card.appendChild(el('div', 'dp-title', title));
  if (description) { const d = el('div', 'dp-desc'); d.appendChild(markdown(description)); card.appendChild(d); }
  if (fields?.length) {
    const g = el('div', 'dp-fields');
    for (const f of fields) {
      const cell = el('div', `dp-field${f.inline ? '' : ' wide'}`);
      const v = el('div', 'dp-field-v'); v.appendChild(markdown(f.value));
      cell.append(el('div', 'dp-field-k', f.name), v);
      g.appendChild(cell);
    }
    card.appendChild(g);
  }
  card.appendChild(el('div', 'dp-footer', `${footer ? `${footer} • ` : ''}Today at 10:00 AM`));
  wrap.appendChild(card);
  if (chat) {
    // One chat message per line, the way WallBot#_send splits it.
    const game = el('div', 'dp-chat');
    game.appendChild(el('span', 'dp-chat-k', 'In game'));
    for (const line of chat.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) game.appendChild(el('div', 'dp-chat-line', line));
    wrap.appendChild(game);
  }
  return wrap;
}

// The report embed from server/report.js#reportEmbed, for both kinds and both identity choices.
const KIND_PREVIEW = {
  report: { color: '#8B5A2B', title: '🚩 Report', target: 'Reported player', footer: 'Turtle Council · Reports' },
  praise: { color: '#2ECC71', title: '🌟 Shout-out', target: 'Shout-out for', footer: 'Turtle Council · Shout-outs' },
};
const reportCard = ({ kind, named, id, text }) => {
  const k = KIND_PREVIEW[kind];
  const word = kind === 'praise' ? 'Shout-out' : 'Report';
  return embed({
    name: `${kind === 'praise' ? 'Good message' : 'Report'}, ${named ? 'named' : 'anonymous'}`,
    channel: 'report', color: k.color, thumb: true,
    author: named ? `${word} from zghostx` : `Anonymous ${word.toLowerCase()}`, authorIcon: named,
    title: `${k.title} #${id}`, description: text,
    fields: [
      { name: k.target, value: 'griefer123', inline: true },
      { name: 'Submitted by', value: named ? 'zghostx' : '🕶️ Anonymous', inline: true },
    ],
    footer: k.footer,
  });
};

function renderReport() {
  const root = document.getElementById('report-preview');
  if (!root) return;
  root.replaceChildren(
    reportCard({ kind: 'report', named: false, id: 42, text: '> Saw someone from another faction breaking into our east wall around 9pm.\n> They came in through the water gap.' }),
    reportCard({ kind: 'praise', named: true, id: 43, text: '> Stayed up all night checking walls during the raid. Legend.' }),
  );
}

function render() {
  renderReport();
  if (fwatchSamples) renderFactionWatch();
  renderTax();
  const wallRoot = document.getElementById('wall-preview');
  const outpostRoot = document.getElementById('outpost-preview');
  const weewooRoot = document.getElementById('weewoo-preview');
  if (!wallRoot) return;
  const bot = SAMPLE.bot;
  const faction = value('raid_outpost_faction') || 'TurtleGang';
  const wallBody = fill(value('wall_discord_message') || DISCORD_REMINDER_DEFAULT, SAMPLE);
  const raidBody = fill(DISCORD_RAID_OUTPOST_DEFAULT, SAMPLE);
  const grace = on('grace_period');
  // Check logs, from WallBot#_countCheck. One per check; "walls raid" sends both.
  const checkLog = ([kind, label, who, since]) => embed({
    name: kind === 'raid' ? 'Check log: Raid Outpost check' : 'Check log: wall check',
    channel: 'check', color: kind === 'raid' ? COLORS.raidLog : COLORS.log, author: `${who} recorded a ${label}.`,
    fields: [
      { name: 'Clear at', value: '`2026/10/20 10:00:00`', inline: false },
      { name: 'Time since last check', value: `\`${since}\``, inline: true },
      { name: 'Raid Checks', value: `\`${SAMPLE.raidChecks}\``, inline: true },
      { name: 'Wall Checks', value: `\`${SAMPLE.checks}\``, inline: true },
    ],
    footer: bot,
  });
  // The three reminder shapes from WallBot#_tick. Only one goes out per reminder.
  wallRoot.replaceChildren(
    embed({
      name: 'Wall reminder', channel: 'wall', color: COLORS.alert,
      when: "When the Raid Outpost isn't live.",
      title: 'Wall Check Alert!', description: wallBody,
      chat: fill(value('wall_reminder_message') || REMINDER_DEFAULT, SAMPLE),
    }),
    checkLog(['wall', 'WALL CHECK', SAMPLE.player, '12m 4s']),
  );
  outpostRoot.replaceChildren(
    embed({
      name: 'Walls + Raid Outpost, bundled', channel: 'wall', color: COLORS.alert,
      when: 'While the Raid Outpost is live (outside grace period and quiet hours): one post covering both.',
      title: 'Raid Outpost | Walls Alert!', description: `${raidBody}\n\n${wallBody}`,
      chat: fill(`${value('raid_outpost_reminder_message') || RAID_OUTPOST_REMINDER_DEFAULT}\n${value('wall_reminder_message') || REMINDER_DEFAULT}`, SAMPLE),
    }),
    embed({
      name: 'Raid Outpost only', channel: 'wall', color: COLORS.alert,
      when: 'While the outpost is live during grace period or quiet hours: walls stay silent.',
      title: grace ? 'Raid Outpost Alert (Grace Period)!' : 'Raid Outpost Alert!', description: raidBody,
      chat: fill(value('raid_outpost_reminder_message') || RAID_OUTPOST_REMINDER_DEFAULT, SAMPLE),
    }),
    checkLog(['raid', 'RAID OUTPOST CHECK', SAMPLE.raidPlayer, '5m 12s']),
    embed({
      name: 'Raid Outpost claimed', channel: 'raid_outpost', color: COLORS.ok,
      ping: pingLine('ping_raid_outpost'),
      description: `**We claimed the Raid Outpost (${faction}).**`,
    }),
  );
  weewooRoot.replaceChildren(
    embed({
      name: 'Weewoo alert', channel: 'raid', color: COLORS.alert, author: 'WE ARE GETTING RAIDED!',
      ping: pingLine('ping_weewoo'),
      description: `**${value('raid_discord_message') || DISCORD_RAID_DEFAULT}**`,
      fields: [
        { name: 'Alert started', value: '`2026/10/20 10:00:00`', inline: false },
        { name: 'Time since alert', value: '`45s`', inline: true },
      ],
      footer: bot,
    }),
  );
}

// The "find me" card from WallBot#_postMatch. The profile comes from the server (same builder the
// bot uses), so the preview can't drift from the real names and answers; only the layout lives here.
async function renderMatch() {
  const root = document.getElementById('match-preview');
  if (!root) return;
  const q = document.getElementById('match-preview-q').value;
  const res = await fetch(`/api/match/preview?q=${encodeURIComponent(q)}&nsfw=${on('match_nsfw') ? 1 : 0}`).catch(() => null);
  const data = res ? await res.json().catch(() => ({})) : { error: 'Could not reach the panel.' };
  if (!res?.ok) { root.replaceChildren(el('p', 'dp-when', data.error || 'Preview failed.')); return; }
  root.replaceChildren(embed({
    name: `find me a ${data.query}`, channel: 'match', color: '#FF5FA2', thumb: true,
    when: 'Whispered by a verified player. They get "bet that broski" in game.',
    author: `zghostx is looking for: ${data.query}`,
    title: `💘 ${data.name}, ${data.age}`,
    fields: [
      ...data.prompts.map(([name, v]) => ({ name, value: v })),
      { name: 'Compatibility', value: `${data.compat}%`, inline: true },
    ],
  }));
}
document.getElementById('match-preview-roll')?.addEventListener('click', renderMatch);
document.getElementById('match-preview-q')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') renderMatch(); });
document.querySelector('.toggle[data-setting="match_nsfw"]')?.addEventListener('click', () => setTimeout(renderMatch));
// Roll a fresh card each time the Matches view opens. Rendering at load would run before login.
const matchesView = document.getElementById('view-matches');
if (matchesView) {
  new MutationObserver(() => { if (!matchesView.classList.contains('hidden')) renderMatch(); })
    .observe(matchesView, { attributes: true, attributeFilter: ['class'] });
}

// Faction watch posts come from the server's own factionEmbeds, so the layout can't drift from
// what the poller sends. Named after the first watched faction.
const hex = (c) => `#${Number(c).toString(16).padStart(6, '0')}`;
let fwatchSamples = null;
let fwatchFor = null;
async function renderFactionWatch() {
  const root = document.getElementById('fwatch-preview');
  if (!root) return;
  const name = value('fwatch_factions').split(/[\s,]+/)[0] || 'Silence';
  if (fwatchFor !== name) {
    fwatchFor = name;
    const res = await fetch(`/api/fwatch/preview?name=${encodeURIComponent(name)}`).catch(() => null);
    fwatchSamples = res?.ok ? await res.json().catch(() => null) : null;
  }
  if (!fwatchSamples) { root.replaceChildren(el('p', 'dp-when', 'Preview failed.')); return; }
  const names = ['Live faction list (edited every poll)', 'Claims gained', 'Claims lost'];
  root.replaceChildren(...fwatchSamples.map(({ embed: e, ping }, i) => embed({
    name: names[i] || 'Post', channel: ping ? 'fwatch_claims' : 'fwatch', color: hex(e.color),
    ping: ping ? pingLine('ping_fwatch_claims') : null,
    title: e.title, fields: e.fields, footer: e.footer?.text,
  })));
}
// Tax posts come from the server's own builders (WallBot#taxPreview): the live board as it is now
// while a tax runs, else the tax typed into the start form, before it's started.
let taxKey = null;
let taxTimer = null;
function renderTax(force = false) {
  const root = document.getElementById('tax-preview');
  if (!root || document.getElementById('app')?.classList.contains('hidden')) return;
  const running = !document.getElementById('tax-running').hidden;
  const v = (id) => document.getElementById(id).value.trim();
  const q = running ? '' : new URLSearchParams({
    amount: v('tax-amount') + v('tax-amount-unit'),
    late: v('tax-late') ? v('tax-late') + v('tax-late-unit') : '',
    duration: v('tax-duration') + v('tax-duration-unit'),
  }).toString();
  if (!force && q === taxKey) return;
  taxKey = q;
  clearTimeout(taxTimer);
  taxTimer = setTimeout(async () => {
    const res = await fetch(`/api/tax/preview${q ? `?${q}` : ''}`).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : { error: 'Could not reach the panel.' };
    if (!res?.ok) { root.replaceChildren(el('p', 'dp-when', data.error || 'Preview failed.')); return; }
    const names = { start: 'Tax start', reminder: 'Every 12h', overdue: 'At the due time' };
    const where = { start: 'pings everyone taxed', reminder: 'pings only unpaid', overdue: 'pings everyone not confirmed, then ends the tax' };
    const card = (e, opts) => embed({ color: hex(e.color), title: e.title, description: e.description, fields: e.fields, footer: e.footer?.text, ...opts });
    root.replaceChildren(
      card(data.board, {
        name: data.draft ? 'Live tax board (once started)' : 'Live tax board (right now)', channel: 'tax_board',
        when: 'One message, edited as players claim and admins confirm, deny or sell a box. A new tax posts a new one.',
      }),
      ...data.pings.map((p) => card(p.embed, {
        name: names[p.kind], channel: 'tax', when: where[p.kind],
        ping: p.mentions.length ? p.mentions.map((n) => `@${n}`).join(' ') : null,
      })),
    );
  }, 250);
}
window.addEventListener('taxchange', () => renderTax(true));

// The /f top message from the last board read (same leaderboardEmbed the bot posts).
async function renderLeaderboardPreview() {
  const root = document.getElementById('leaderboard-preview');
  if (!root) return;
  const res = await fetch('/api/leaderboard/preview').catch(() => null);
  const data = res?.ok ? await res.json().catch(() => null) : null;
  if (!data) { root.replaceChildren(el('p', 'dp-when', 'Preview failed.')); return; }
  root.replaceChildren(embed({
    name: 'Top Factions (edited every refresh)', channel: 'leaderboard', color: hex(data.embed.color),
    when: data.updatedAt ? `Last read ${new Date(data.updatedAt).toLocaleString()}.` : 'No board read yet; it fills in after the first refresh.',
    title: data.embed.title, description: data.embed.description, footer: data.embed.footer?.text,
  }));
}
document.querySelector('#leaderboard-preview')?.closest('details')?.addEventListener('toggle', (e) => {
  if (e.target.open) renderLeaderboardPreview();
});

const factionsView = document.getElementById('view-factions');
if (factionsView) {
  new MutationObserver(() => { if (!factionsView.classList.contains('hidden')) renderFactionWatch(); })
    .observe(factionsView, { attributes: true, attributeFilter: ['class'] });
}

// Re-render as the form changes. app.js fills the inputs and sets each toggle's aria-pressed when
// settings arrive, so watching the toggles also catches the first load.
let queued = false;
const schedule = () => {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; render(); });
};
document.addEventListener('input', schedule);
document.addEventListener('change', schedule);
const watcher = new MutationObserver(schedule);
for (const t of document.querySelectorAll('.toggle[data-setting]')) {
  watcher.observe(t, { attributes: true, attributeFilter: ['aria-pressed'] });
}
render();
