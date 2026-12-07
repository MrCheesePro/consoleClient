import { WebSocketServer } from 'ws';

/**
 * Tracks WebSocket connections grouped by site user and routes inbound control
 * messages to the BotManager. All messages are scoped to the authenticated user
 * derived from the session at upgrade time — clients cannot target other users.
 */
export default class Hub {
  constructor() {
    this.wss = new WebSocketServer({ noServer: true });
    this.byUser = new Map(); // userId -> Set<ws>
    this.botManager = null;
  }

  setBotManager(botManager) { this.botManager = botManager; }

  emitToUser(userId, message) {
    const set = this.byUser.get(userId);
    if (!set) return;
    const data = JSON.stringify(message);
    for (const ws of set) {
      if (ws.readyState === ws.OPEN) ws.send(data);
    }
  }

  handleUpgrade(req, socket, head) {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const userId = req.session?.userId;
      if (!userId) { ws.close(); return; }

      if (!this.byUser.has(userId)) this.byUser.set(userId, new Set());
      this.byUser.get(userId).add(ws);

      // Send current bot status so a (re)connecting client is in sync.
      ws.send(JSON.stringify({ type: 'statusSnapshot', statuses: this.botManager.statusSnapshot(userId) }));
      // Live numbers up front, so a fresh page load shows uptime and ping without waiting
      // for the next telemetry tick.
      ws.send(JSON.stringify({ type: 'telemetry', bots: this.botManager.telemetrySnapshot(userId) }));
      // And the latest stored leaderboard, if any.
      const lb = this.botManager.leaderboardSnapshot(userId);
      if (lb) ws.send(JSON.stringify({ type: 'leaderboard', entries: lb.entries, updatedAt: lb.updatedAt }));
      // Wall-bot state (active flags, totals, top checkers, roster).
      ws.send(JSON.stringify(this.botManager.wallSnapshot(userId)));
      // Things that otherwise only arrive on a change: the online counter and the rail feed.
      ws.send(JSON.stringify(this.botManager.onlineCount(userId)));
      ws.send(JSON.stringify({ type: 'activity', entries: this.botManager.activitySnapshot(userId) }));
      ws.send(JSON.stringify(this.botManager.factionWatchSnapshot(userId)));

      ws.on('message', (raw) => this._onMessage(userId, ws, raw));
      ws.on('close', () => {
        const set = this.byUser.get(userId);
        if (set) { set.delete(ws); if (set.size === 0) this.byUser.delete(userId); }
      });
    });
  }

  _onMessage(userId, ws, raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const bm = this.botManager;
    const target = msg.accountId || 'all';
    switch (msg.type) {
      case 'connect': bm.connect(userId, msg.accountIds || null); break;
      case 'disconnect': bm.disconnect(userId, msg.accountIds || null); break;
      case 'sendChat': bm.sendChat(userId, target, msg.message); break;
      case 'dropAll': bm.dropAll(userId, target); break;
      case 'equipArmor': bm.equipArmor(userId, target); break;
      case 'useItem': bm.useItem(userId, target); break;
      case 'refreshLeaderboard': bm.refreshLeaderboard(userId); break;
      case 'fwatchRefresh': bm.refreshFactionWatch(userId).catch(() => {}); break;
      // Echo for the client's own round-trip latency readout. Answers only the asking socket.
      case 'ping':
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'pong', t: msg.t }));
        break;
      case 'wallStart': bm.wallStart(userId); break;
      case 'wallEnd': bm.wallEnd(userId); break;
      case 'wallCheck': bm.manualCheck(userId, msg.player); break;
      case 'wallBoardPost': bm.postCheckBoard(userId, msg.sort); break;
      case 'raidStart': bm.raidStart(userId); break;
      case 'raidStop': bm.raidStop(userId); break;
      case 'raidOutpostSet': bm.setRaidOutpost(userId, msg.state); break;
      case 'taxStart': bm.taxStart(userId, msg); break;
      case 'taxSold': bm.taxSold(userId, msg.player); break;
      case 'taxEnd': bm.taxEnd(userId); break;
      case 'taxConfirm': bm.taxConfirm(userId, msg.player); break;
      case 'taxDeny': bm.taxDeny(userId, msg.player); break;
      default: break;
    }
  }
}
