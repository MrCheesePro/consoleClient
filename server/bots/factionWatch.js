// Faction watch: parse a `/f f <faction>` reply (with its hover JSON) and diff it against the
// last poll. Pure functions; BotManager runs the command, stores state and posts to Discord.
import { stripFormatting, formatDuration } from './WallBot.js';

/** "1h 38m 48s" / "2d 3h" → ms. Unknown text → null. */
export function parseAgo(text) {
  const units = { d: 86400000, h: 3600000, m: 60000, s: 1000 };
  let ms = 0;
  let hit = false;
  for (const [, n, u] of String(text || '').matchAll(/(\d+)\s*([dhms])/gi)) {
    ms += Number(n) * units[u.toLowerCase()];
    hit = true;
  }
  return hit ? ms : null;
}

// Hover text is a plain string on 1.8 servers (`value`) and a component on newer ones (`contents`).
function flatten(c) {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(flatten).join('');
  return (c.text || '') + flatten(c.extra);
}

function* components(c) {
  if (!c || typeof c !== 'object') return;
  yield c;
  if (Array.isArray(c.extra)) for (const e of c.extra) yield* components(e);
}

/**
 * Member hover, e.g. "Username: Kamop\nBalance: $20M\nLogged in: 14h 43m 18s ago\n
 * Voice Chat: ✘ (Requires the Reborn Launcher)". Voice chat only works on the server's own
 * launcher, so ✔ there is how we tell Cosmic Client from a plain client.
 */
function parseMember(hover, now) {
  const t = stripFormatting(hover);
  const name = /Username:\s*(\S+)/.exec(t)?.[1];
  if (!name) return null;
  const ago = parseAgo(/Logged (?:in|out):\s*(.+?)\s*ago/.exec(t)?.[1]);
  const vc = /Voice Chat:\s*(\S)/.exec(t)?.[1];
  return {
    name,
    at: ago === null ? null : now - ago, // login time if online, logout time if offline
    client: vc === undefined ? null : vc === '✔',
  };
}

/**
 * `lines` are `{ text, json }` from BotSession#runCommandCaptureRich. Returns
 * `{ name, online: [member], offline: [member], claims, maxClaims }` or null if no header.
 * Only lines after the header count, so stray chat inside the capture window can't leak in.
 */
export function parseFactionInfo(lines, now = Date.now()) {
  let info = null;
  for (const line of lines || []) {
    const text = stripFormatting(line.text || '').replace(/^(?:\[[^\]]*\]\s*)+/, '').trim();
    const head = /\.\[\s*(.+?)(?:\s*\(#\d+\))?\s*\]\./.exec(text);
    if (head) {
      if (info) break; // a second header = a second reply; stop at the first
      info = { name: head[1], online: [], offline: [], claims: null, maxClaims: null };
      continue;
    }
    if (!info) continue;
    const list = /^Online \(/.test(text) ? info.online : /^Offline \(/.test(text) ? info.offline : null;
    if (list) {
      for (const c of components(line.json)) {
        const h = c.hoverEvent;
        if (!h) continue;
        const m = parseMember(typeof h.value === 'string' ? h.value : flatten(h.contents ?? h.value), now);
        if (m && !list.some((x) => x.name === m.name)) list.push(m);
      }
      continue;
    }
    const claims = /^Claims:\s*([\d,]+)\s*\/\s*([\d,]+)/.exec(text);
    if (claims) {
      info.claims = Number(claims[1].replace(/,/g, ''));
      info.maxClaims = Number(claims[2].replace(/,/g, ''));
    }
  }
  return info;
}

// A login time read twice drifts by the capture delay; past this it's a real relog.
const RELOG_SLACK_MS = 2 * 60 * 1000;

/**
 * Compare a fresh parse with the stored state. State: `{ claims, online: { lcname: { name,
 * since, client } } }`. Returns `{ state, events }`; with no previous state (first poll) the
 * events are empty so turning the watch on doesn't post the whole roster.
 */
export function diffFaction(prev, cur, now = Date.now()) {
  const online = {};
  for (const m of cur.online) online[m.name.toLowerCase()] = { name: m.name, since: m.at ?? now, client: m.client };
  const state = { claims: cur.claims, online };
  if (!prev) return { state, events: [] };

  const events = [];
  const offline = new Map(cur.offline.map((m) => [m.name.toLowerCase(), m]));
  for (const [key, was] of Object.entries(prev.online || {})) {
    const is = online[key];
    if (is && Math.abs(is.since - was.since) <= RELOG_SLACK_MS) continue;
    // Gone, or back with a different login time (logged off and on between polls).
    const end = is ? is.since : offline.get(key)?.at ?? now;
    events.push({ kind: 'leave', player: was.name, played: Math.max(0, end - was.since) });
  }
  for (const [key, is] of Object.entries(online)) {
    const was = prev.online?.[key];
    if (was && Math.abs(is.since - was.since) <= RELOG_SLACK_MS) {
      is.since = was.since; // keep the first reading so drift never accumulates
      continue;
    }
    events.push({ kind: 'join', player: is.name, client: is.client, since: is.since });
  }
  if (prev.claims != null && cur.claims != null && prev.claims !== cur.claims) {
    events.push({ kind: 'claims', from: prev.claims, to: cur.claims });
  }
  return { state, events };
}

/** One line of text per event, shared by the panel log and Discord. */
export function describeEvent(faction, e) {
  if (e.kind === 'join') {
    const client = e.client === true ? ' (Cosmic Client)' : e.client === false ? ' (no Cosmic Client)' : '';
    return `${e.player} logged on${client}`;
  }
  if (e.kind === 'leave') return `${e.player} logged off after ${formatDuration(e.played)}`;
  const d = e.to - e.from;
  return `${faction} ${d > 0 ? 'claimed' : 'lost'} ${Math.abs(d).toLocaleString('en-US')} claim${Math.abs(d) === 1 ? '' : 's'} (${e.from.toLocaleString('en-US')} → ${e.to.toLocaleString('en-US')})`;
}

const COLOR_ACTIVITY = 0x5865F2; // blurple — logons/logoffs
const COLOR_CLAIMS_UP = 0x57F287;
const COLOR_CLAIMS_DOWN = 0xED4245;
const n = (x) => Number(x).toLocaleString('en-US');
// Discord caps a field value at 1024 chars; a mass logoff could pass it.
const field = (name, lines) => ({ name, value: lines.join('\n').slice(0, 1024) || '​', inline: false });

const RECENT_MAX = 10;

/** Newest-first log-on/log-off lines kept in the faction's state for the live embed. */
export function recentActivity(prev, events, now = Date.now()) {
  const fresh = events.filter((e) => e.kind !== 'claims').reverse().map((e) => ({ ...e, at: now }));
  return [...fresh, ...(prev || [])].slice(0, RECENT_MAX);
}

/**
 * The one live Discord message per faction, posted once and edited every poll: who's online, for
 * how long and on what client, who's offline, and the last log-ons/log-offs.
 */
export function factionListEmbed(name, info, recent = [], now = Date.now()) {
  const clientTag = (c) => (c === true ? ' · Cosmic Client' : c === false ? ' · no Cosmic Client' : '');
  const online = info.online.map((m) => `🟢 **${m.name}**${m.at != null ? ` · ${formatDuration(now - m.at)}` : ''}${clientTag(m.client)}`);
  const offline = info.offline.map((m) => m.name);
  const activity = recent.map((e) => `${e.kind === 'join' ? '🟢' : '🔴'} ${describeEvent(name, e)} · <t:${Math.floor(e.at / 1000)}:R>`);
  return {
    color: COLOR_ACTIVITY,
    title: name,
    fields: [
      field(`Online (${online.length})`, online),
      field(`Offline (${offline.length})`, [offline.join(', ')]),
      ...(activity.length ? [field('Recent activity', activity)] : []),
    ],
    footer: { text: `${n(info.claims ?? 0)}${info.maxClaims ? `/${n(info.maxClaims)}` : ''} claims · updated` },
    timestamp: new Date(now).toISOString(),
  };
}

/**
 * Claim-change embeds for one poll, one per change; the only kind that pings. Log-ons/log-offs
 * go in the live list (factionListEmbed) instead. The panel preview renders these same objects.
 */
export function factionEmbeds(name, events, info) {
  const footer = { text: `${info.online.length}/${info.online.length + info.offline.length} online · ${n(info.claims ?? 0)}${info.maxClaims ? `/${n(info.maxClaims)}` : ''} claims` };
  const out = [];
  for (const e of events.filter((x) => x.kind === 'claims')) {
    const d = e.to - e.from;
    out.push({
      ping: true,
      embed: {
        color: d > 0 ? COLOR_CLAIMS_UP : COLOR_CLAIMS_DOWN,
        title: `${name} ${d > 0 ? 'claimed' : 'lost'} ${n(Math.abs(d))} claim${Math.abs(d) === 1 ? '' : 's'}`,
        fields: [
          { name: 'Before', value: n(e.from), inline: true },
          { name: 'After', value: n(e.to), inline: true },
          { name: 'Change', value: `${d > 0 ? '+' : '-'}${n(Math.abs(d))}`, inline: true },
        ],
        footer,
      },
    });
  }
  return out;
}

/** Sample posts for the panel preview: a mixed activity poll, a claim gain and a claim loss. */
export function factionPreview(name = 'Silence') {
  const now = Date.now();
  const info = {
    online: [
      { name: 'Kamop', at: now - (14 * 60 + 43) * 60000, client: true },
      { name: 'MadForPig', at: now - 38 * 60000, client: false },
    ],
    offline: [{ name: 'King_Cobra' }, { name: 'Erez' }],
    claims: 2055,
    maxClaims: 3500,
  };
  const recent = [
    { kind: 'join', player: 'MadForPig', client: false, at: now - 38 * 60000 },
    { kind: 'leave', player: 'King_Cobra', played: (2 * 60 + 14) * 60000, at: now - 52 * 60000 },
  ];
  return [
    { ping: false, embed: factionListEmbed(name, info, recent, now) },
    ...factionEmbeds(name, [{ kind: 'claims', from: 2043, to: 2055 }], info),
    ...factionEmbeds(name, [{ kind: 'claims', from: 2055, to: 2050 }], { ...info, claims: 2050 }),
  ];
}
