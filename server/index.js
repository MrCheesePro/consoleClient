import './env.js'; // must be first: loads .env into process.env before anything reads it
import express from 'express';
import session from 'express-session';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { router as authRouter, requireAuth } from './auth/siteAuth.js';
import { createApiRouter } from './api.js';
import { createReportRouter } from './report.js';
import { createDiscordRouter, registerPurgeCommand } from './discordPurge.js';
import BotManager from './bots/BotManager.js';
import Hub from './ws/hub.js';
import { DEFAULT_USER_ID } from './db/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
// Interface to bind. Default 0.0.0.0 (all) for local dev; set HOST=127.0.0.1 on a shared
// VPS so the panel is only reachable over an SSH tunnel, never on the public IP.
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const app = express();
app.set('trust proxy', 1);

// Ban feed via the operator's browser (scripts/cosmic-bans.user.js): Cloudflare won't serve the
// bans page to the server, so Chrome reads it and posts the HTML here. No panel login (a userscript
// can't hold one), so it needs `Authorization: Bearer <BAN_INGEST_TOKEN>`; unset = route off.
// Registered before the global JSON parser so its bigger body limit applies.
app.post('/ingest/bans', express.json({ limit: '5mb' }), async (req, res) => {
  const want = Buffer.from(process.env.BAN_INGEST_TOKEN || '');
  const got = Buffer.from(/^Bearer (.+)$/.exec(req.get('authorization') || '')?.[1] || '');
  if (!want.length || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.sendStatus(401);
  const { bans, lookups } = req.body || {};
  if (typeof bans !== 'string') return res.status(400).json({ error: 'bans must be the page HTML' });
  const lookup = await botManager.wallBot.ingestBans(DEFAULT_USER_ID, bans, lookups && typeof lookups === 'object' ? lookups : {});
  res.json({ lookup });
});
// Discord `/purge` slash command. Signed by Discord, not the panel login; needs the raw body to
// check the signature, so it sits before the JSON parser too.
app.use('/discord', createDiscordRouter());
app.use(express.json());

const sessionParser = session({
  name: 'mcafk.sid',
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 1000 * 60 * 60 * 24 * 7,
  },
});
app.use(sessionParser);

// ---- wiring ----
const hub = new Hub();
const botManager = new BotManager({ emitToUser: (userId, msg) => hub.emitToUser(userId, msg) });
hub.setBotManager(botManager);

// ---- routes ----
app.use('/auth', authRouter);
// Public on purpose: report links handed out by the wall bot. No panel password.
app.use('/r', createReportRouter({ emitToUser: (u, m) => hub.emitToUser(u, m) }));
app.use('/api', requireAuth, createApiRouter({ botManager, emitToUser: (u, m) => hub.emitToUser(u, m) }));
app.use(express.static(PUBLIC_DIR));
// SPA fallback for non-API GETs.
app.get('*', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

// ---- server + WS upgrade (shares the session cookie) ----
const server = http.createServer(app);
server.on('error', (e) => { console.error('SERVER ERROR:', e); });
server.on('upgrade', (req, socket, head) => {
  sessionParser(req, {}, () => {
    if (!req.session?.authed) { socket.destroy(); return; }
    req.session.userId = req.session.userId || 'local';
    hub.handleUpgrade(req, socket, head);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`MC AFK console client listening on ${HOST}:${PORT}`);
  registerPurgeCommand();
});
