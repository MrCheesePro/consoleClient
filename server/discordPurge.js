// `/purge` Discord slash command over HTTP interactions (no gateway, no discord.js).
// Discord POSTs each use to PUBLIC_URL/discord/interactions, signed with the app's ed25519 key.
// Allowed: members holding DISCORD_PURGE_ROLE, or anyone whose Discord ID is on a roster row
// tagged tax_admin (the panel's admins). Everyone else gets an ephemeral refusal.
import crypto from 'node:crypto';
import express from 'express';
import { DEFAULT_USER_ID, listWallPlayers } from './db/db.js';

const API = 'https://discord.com/api/v10';
const DAY = 86400000;
// Bulk delete refuses anything 14 days or older; keep a margin so a slow run can't cross it.
const BULK_MAX_AGE = 14 * DAY - 10 * 60000;
const MAX_COUNT = 1000;

const COMMAND = {
  name: 'purge',
  description: 'Delete recent messages in this channel',
  dm_permission: false,
  options: [
    { type: 4, name: 'count', description: `How many messages to delete (1-${MAX_COUNT})`, required: true, min_value: 1, max_value: MAX_COUNT },
    { type: 6, name: 'user', description: 'Only messages from this user' },
    { type: 5, name: 'bot_posts', description: 'Only webhook/bot posts (old reminders, alerts)' },
  ],
};

const botHeaders = () => ({ Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' });

/** Discord snowflake -> ms since epoch. */
const snowflakeTime = (id) => Number(BigInt(id) >> 22n) + 1420070400000;

/**
 * From a newest-first page list, pick up to `count` matching messages and split them into the
 * bulk-deletable (younger than 14 days) and the ones that must go one by one.
 */
export function planDeletes(messages, { count, userId = null, botPosts = false, now = Date.now() }) {
  const picked = messages.filter((m) => !m.pinned
    && (!userId || m.author?.id === userId)
    && (!botPosts || m.webhook_id || m.author?.bot)).slice(0, count);
  const bulk = [], single = [];
  for (const m of picked) (now - snowflakeTime(m.id) < BULK_MAX_AGE ? bulk : single).push(m.id);
  return { bulk, single };
}

async function discord(method, path, body) {
  for (;;) {
    const res = await fetch(API + path, { method, headers: botHeaders(), body: body && JSON.stringify(body) });
    if (res.status === 429) {
      const wait = (await res.json().catch(() => ({}))).retry_after ?? 1;
      await new Promise((r) => setTimeout(r, wait * 1000 + 100));
      continue;
    }
    if (!res.ok && res.status !== 404) { // 404 = already gone, fine
      const err = await res.json().catch(() => ({}));
      throw new Error(err.code === 50013 ? 'the bot needs Manage Messages + Read Message History here' : `HTTP ${res.status} ${err.message || ''}`.trim());
    }
    return res.status === 204 || res.status === 404 ? null : res.json();
  }
}

async function purge(channelId, opts) {
  // Read enough history to find `count` matches; filtered runs may need to look further back.
  const messages = [];
  let before = '';
  const scanLimit = opts.userId || opts.botPosts ? MAX_COUNT * 5 : opts.count;
  while (messages.length < scanLimit) {
    const page = await discord('GET', `/channels/${channelId}/messages?limit=100${before && `&before=${before}`}`);
    if (!page?.length) break;
    messages.push(...page);
    before = page[page.length - 1].id;
    const { bulk, single } = planDeletes(messages, opts);
    if (bulk.length + single.length >= opts.count) break;
  }
  const { bulk, single } = planDeletes(messages, opts);
  for (let i = 0; i < bulk.length; i += 100) {
    const chunk = bulk.slice(i, i + 100);
    if (chunk.length === 1) single.unshift(chunk[0]);
    else await discord('POST', `/channels/${channelId}/messages/bulk-delete`, { messages: chunk });
  }
  // ponytail: one DELETE per old message, Discord rate-limits these (~5/5s), so 14d+ history is slow.
  for (const id of single) await discord('DELETE', `/channels/${channelId}/messages/${id}`);
  return bulk.length + single.length;
}

function isAllowed(member) {
  const role = process.env.DISCORD_PURGE_ROLE;
  if (role && member?.roles?.includes(role)) return true;
  const id = member?.user?.id;
  return !!id && listWallPlayers.all(DEFAULT_USER_ID).some((p) => p.tax_admin && p.discord_id === id);
}

function verify(req) {
  const key = process.env.DISCORD_PUBLIC_KEY;
  const sig = req.get('x-signature-ed25519'), ts = req.get('x-signature-timestamp');
  if (!key || !sig || !ts || !Buffer.isBuffer(req.body)) return false;
  try {
    const pub = crypto.createPublicKey({ key: Buffer.from(`302a300506032b6570032100${key}`, 'hex'), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.concat([Buffer.from(ts), req.body]), pub, Buffer.from(sig, 'hex'));
  } catch { return false; }
}

export function createDiscordRouter() {
  const router = express.Router();
  router.post('/interactions', express.raw({ type: '*/*' }), (req, res) => {
    if (!verify(req)) return res.sendStatus(401);
    const ix = JSON.parse(req.body.toString('utf8'));
    if (ix.type === 1) return res.json({ type: 1 }); // PING from the dev portal
    if (ix.type !== 2 || ix.data?.name !== 'purge') return res.sendStatus(400);

    const reply = (content) => res.json({ type: 4, data: { content, flags: 64 } });
    if (!isAllowed(ix.member)) return reply('You need the purge role or to be a bot admin.');

    const opt = Object.fromEntries((ix.data.options || []).map((o) => [o.name, o.value]));
    const opts = { count: Math.min(MAX_COUNT, Math.max(1, opt.count | 0)), userId: opt.user || null, botPosts: !!opt.bot_posts };
    res.json({ type: 5, data: { flags: 64 } }); // "thinking…", only the caller sees it

    const edit = (content) => fetch(`${API}/webhooks/${ix.application_id}/${ix.token}/messages/@original`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }),
    }).catch(() => {});
    purge(ix.channel_id, opts)
      .then((n) => edit(`Deleted ${n} message${n === 1 ? '' : 's'}.`))
      .catch((e) => edit(`Purge failed: ${e.message}`));
  });
  return router;
}

/** Create/refresh the global /purge command. POST with an existing name overwrites it. */
export async function registerPurgeCommand() {
  if (!process.env.DISCORD_BOT_TOKEN || !process.env.DISCORD_PUBLIC_KEY) return;
  try {
    const app = await discord('GET', '/applications/@me');
    await discord('POST', `/applications/${app.id}/commands`, COMMAND);
  } catch (e) {
    console.error('Registering /purge failed:', e.message);
  }
}
