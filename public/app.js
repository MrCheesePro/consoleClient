// ===== State =====
let settings = {};
let accounts = [];
const statuses = {};      // accountId -> 'online' | 'connecting' | 'offline'
let selectedAccountId = 'all';  // console/inventory target, shared with the Accounts list
let leaderboard = { entries: [], updatedAt: 0 };
let wall = {
  active: false, raidActive: false, lastCheckAt: 0, totalChecks: 0,
  top: [], roster: [], accountOnline: false,
};
let ws = null;
// Live per-bot numbers from the server's `telemetry` event, keyed by account id. Kept apart
// from `statuses` so nothing that reads a status has to care about the richer shape.
const telemetry = {};
let wsLatency = null;
let kindFilter = 'all';   // all | chat | whisper | system | error

const $ = (id) => document.getElementById(id);
const api = (path, opts = {}) =>
  fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts })
    .then(async (r) => {
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
      return data;
    });

// ===== Boot =====
init();
async function init() {
  try {
    const status = await api('/auth/status');
    if (status.authed) return showApp();
  } catch { /* fall through to unlock screen */ }
  showAuth();
}

function showAuth() {
  $('auth-screen').classList.remove('hidden');
  $('app').classList.add('hidden');
  $('auth-password').focus();
}

async function showApp() {
  $('auth-screen').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('user-email').textContent = 'Local session';
  settings = await api('/api/settings');
  accounts = await api('/api/accounts');
  renderSettings();
  renderAccounts();
  renderLeaderboard();
  renderWallBot();
  renderActivity();
  reports = await api('/api/reports').catch(() => []);
  renderReports();
  loadTaxLists();
  updateAccountForm();
  routeFromHash();
  connectWs();
  loadConsole();
}

// ===== View routing =====
// Both views live in the same document; only their visibility changes, so one WebSocket and
// one copy of the render code serve both. The hash is the single source of truth for which
// view is active — tabs set it, and the hashchange handler does the switching.
const VIEWS = ['bots', 'wall', 'console', 'reports', 'matches', 'factions', 'commands', 'settings'];
const VIEW_TITLES = {
  bots: 'Accounts',
  wall: 'Wall Bot',
  console: 'Console',
  reports: 'Reports',
  matches: 'Matches',
  factions: 'Factions',
  commands: 'Commands',
  settings: 'Settings',
};
const VIEW_SUBS = {
  bots: 'Bot identities, load state, and connection control.',
  wall: 'Wall check tracking, player verification, Raid Outpost and weewoo alerts.',
  console: 'Multi-bot terminal and chat broadcast.',
  reports: 'Anonymous player reports and where they go.',
  matches: 'Fictional "find me" dating cards and where they go.',
  factions: 'Who is online in the factions you watch, and their claims.',
  commands: 'Every whisper the bot answers, and the words for each.',
  settings: 'Connection routing, login macros, and automation behavior.',
};
// Console and Settings want the full width; the status rail only belongs beside the other two.
const RAIL_VIEWS = new Set(['bots', 'wall']);

function showView(name) {
  const active = VIEWS.includes(name) ? name : 'bots';
  for (const view of VIEWS) $(`view-${view}`).classList.toggle('hidden', view !== active);
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.setAttribute('aria-selected', tab.dataset.view === active ? 'true' : 'false');
  });
  $('page-title').textContent = VIEW_TITLES[active];
  $('page-sub').textContent = VIEW_SUBS[active];
  $('main-body').classList.toggle('no-rail', !RAIL_VIEWS.has(active));
}

function routeFromHash() { showView(location.hash.replace(/^#/, '')); }

window.addEventListener('hashchange', routeFromHash);
document.querySelectorAll('.tab').forEach((tab) => {
  // Setting the hash fires hashchange, which switches the view — and makes the browser's
  // back button move between views for free. Both views get an explicit hash: assigning an
  // empty string doesn't reliably fire hashchange, so "#bots" is used rather than clearing it.
  tab.onclick = () => { location.hash = tab.dataset.view; };
});

// ===== Auth actions =====
$('auth-submit').onclick = unlock;
$('auth-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') unlock(); });
async function unlock() {
  $('auth-error').textContent = '';
  try {
    await api('/auth/login', { method: 'POST', body: JSON.stringify({ password: $('auth-password').value }) });
    $('auth-password').value = '';
    await showApp();
  } catch (e) {
    $('auth-error').textContent = e.message;
  }
}
$('logout-btn').onclick = async () => {
  await api('/auth/logout', { method: 'POST' });
  if (ws) ws.close();
  location.reload();
};

// ===== WebSocket =====
function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}`);
  setConn('connecting');
  ws.onopen = () => { setConn('connected'); sendLatencyPing(); };
  ws.onmessage = (ev) => handleWs(JSON.parse(ev.data));
  ws.onclose = () => {
    setConn('reconnecting');
    setTimeout(() => { if (!$('app').classList.contains('hidden')) connectWs(); }, 2000);
  };
}

// Sidebar dot + rail row. Reflects the real socket state — this is the one thing on the panel
// that tells you whether what you're looking at is still live.
function setConn(state) {
  const dot = $('conn-dot');
  const label = { connected: 'connected', connecting: 'connecting', reconnecting: 'reconnecting' }[state] || state;
  dot.className = 'dot' + (state === 'connected' ? ' live' : state === 'reconnecting' ? ' down' : ' warn');
  $('conn-text').textContent = label;
  if (state !== 'connected') wsLatency = null;
  const railConn = $('rail-conn');
  railConn.textContent = state === 'connected' && wsLatency != null ? `${wsLatency}ms` : label;
  railConn.className = 'stat-v' + (state === 'connected' ? ' good' : state === 'reconnecting' ? ' bad' : ' warn');
}
function wsSend(msg) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); }

// The socket has no application-level heartbeat, so the panel measures its own round trip:
// the server echoes `ping` straight back as `pong` with the same timestamp.
function sendLatencyPing() { wsSend({ type: 'ping', t: Date.now() }); }
setInterval(() => { if (ws && ws.readyState === WebSocket.OPEN) sendLatencyPing(); }, 5000);

function handleWs(msg) {
  switch (msg.type) {
    case 'statusSnapshot':
      Object.assign(statuses, msg.statuses);
      renderAccounts();
      break;
    case 'telemetry':
      // The frame is the whole truth: a bot that has gone away drops out of it.
      for (const key of Object.keys(telemetry)) delete telemetry[key];
      for (const bot of msg.bots || []) {
        telemetry[bot.accountId] = bot;
        statuses[bot.accountId] = bot.status;
      }
      renderAccounts();
      break;
    case 'pong':
      wsLatency = Date.now() - msg.t;
      setConn('connected');
      break;
    case 'botStatus':
      statuses[msg.accountId] = msg.status;
      renderAccounts();
      break;
    case 'onlineCount':
      $('online-count').textContent = `Online: ${msg.online}/${msg.total}`;
      break;
    case 'consoleLine':
      appendConsole(msg);
      // Wall bot lines are already tagged "[wall]" server-side; surface those in the rail feed
      // rather than inventing a second event stream for it.
      if (typeof msg.text === 'string' && msg.text.startsWith('[wall]')) {
        pushActivity(msg.text.slice(6).trim(), msg.ts);
      }
      break;
    case 'activity':
      // Server's recent list, sent on every (re)connect; it replaces whatever this tab had.
      activity.length = 0;
      activity.push(...(msg.entries || []));
      renderActivity();
      break;
    case 'settings':
      // Someone (maybe this tab) saved. Keep this tab's unsent edits on top.
      settings = { ...msg.settings, ...pendingPatch };
      renderSettings();
      updateAccountForm();
      break;
    case 'accountsChanged':
      refreshAccounts();
      break;
    case 'accountAdded':
      hideMsaModal();
      refreshAccounts();
      break;
    case 'msaCode':
      showMsaModal(msg.code);
      break;
    case 'leaderboard':
      leaderboard = { entries: msg.entries || [], updatedAt: msg.updatedAt || Date.now() };
      renderLeaderboard();
      break;
    case 'wallState':
      wall = {
        active: !!msg.active,
        raidActive: !!msg.raidActive,
        lastCheckAt: msg.lastCheckAt || 0,
        totalChecks: msg.totalChecks || 0,
        raidOutpostState: msg.raidOutpostState || 'IDLE',
        lastRaidCheckAt: msg.lastRaidCheckAt || 0,
        top: msg.top || [],
        roster: msg.roster || [],
        tax: msg.tax || null,
        accountOnline: !!msg.accountOnline,
      };
      renderWallBot();
      break;
    case 'factionWatch':
      fwatch = { factions: msg.factions || [], log: msg.log || [] };
      renderFactionWatch();
      break;
    case 'reportFiled':
      reports.unshift(msg.report);
      renderReports();
      appendConsole({ text: `Report #${msg.report.id} filed by ${msg.report.player}.` });
      break;
    case 'error':
      appendConsole({ text: msg.message, error: true });
      break;
  }
}

// ===== Accounts =====
async function refreshAccounts() {
  accounts = await api('/api/accounts');
  renderAccounts();
}

function statusInfo(acc) {
  const s = statuses[acc.id];
  if (s === 'online') return { cls: 'online', dot: 'online', text: 'online' };
  if (s === 'connecting') return { cls: 'connecting', dot: 'connecting', text: 'connecting' };
  if (acc.load_enabled) return { cls: '', dot: 'enabled', text: 'ready' };
  return { cls: '', dot: '', text: 'off' };
}

function renderAccounts() {
  const list = $('account-list');
  list.innerHTML = '';

  if (accounts.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'account-empty';
    empty.textContent = 'No accounts yet — add one above.';
    list.appendChild(empty);
  }

  for (const acc of accounts) {
    const info = statusInfo(acc);
    const row = document.createElement('div');
    row.className = 'account-row' + (selectedAccountId === acc.id ? ' selected' : '');
    row.onclick = () => setTarget(acc.id);

    const dot = document.createElement('span');
    dot.className = 'status-dot ' + info.dot;
    dot.title = acc.load_enabled ? 'Loaded — click to unload' : 'Not loaded — click to load';
    dot.onclick = (e) => { e.stopPropagation(); toggleLoad(acc); };

    const name = document.createElement('span');
    name.className = 'account-name';
    name.textContent = acc.label || acc.username;

    const tag = document.createElement('span');
    tag.className = 'account-tag';
    tag.textContent = acc.auth_type === 'microsoft' ? 'MS' : 'offline';

    const status = document.createElement('span');
    status.className = 'account-status ' + info.cls;
    status.textContent = info.text;

    // Uptime and latency, when the bot is actually connected and the server reports them.
    const tel = telemetry[acc.id] || {};
    const metrics = document.createElement('span');
    metrics.className = 'account-metrics';
    if (statuses[acc.id] === 'online') {
      const parts = [];
      if (tel.connectedAt) parts.push(formatUptime(tel.connectedAt));
      if (Number.isFinite(tel.ping)) parts.push(`${tel.ping}ms`);
      metrics.textContent = parts.join(' · ');
      if (Number.isFinite(tel.x)) metrics.title = `X ${tel.x} · Y ${tel.y} · Z ${tel.z}`;
    }

    // Per-account connect/disconnect (footer buttons still act on all).
    const live = statuses[acc.id] === 'online' || statuses[acc.id] === 'connecting';
    const power = document.createElement('button');
    power.className = 'account-power' + (live ? ' on' : '');
    power.textContent = live ? '⏻' : '▶';
    power.title = live ? 'Disconnect this account' : 'Connect this account';
    power.onclick = (e) => {
      e.stopPropagation();
      wsSend({ type: live ? 'disconnect' : 'connect', accountIds: [acc.id] });
    };

    const del = document.createElement('button');
    del.className = 'account-del';
    del.textContent = '×';
    del.title = 'Remove account';
    del.onclick = (e) => { e.stopPropagation(); deleteAccount(acc); };

    row.append(dot, name, tag, metrics, status, power, del);
    list.appendChild(row);
  }

  // Header: count + select-all state.
  $('account-count').textContent = `${accounts.length} account${accounts.length === 1 ? '' : 's'}`;
  const enabledCount = accounts.filter((a) => a.load_enabled).length;
  const cb = $('select-all');
  cb.checked = accounts.length > 0 && enabledCount === accounts.length;
  cb.indeterminate = enabledCount > 0 && enabledCount < accounts.length;

  renderConsoleTargets();
  renderLeaderboardAccountOptions();
  renderRail();
}

// Focus an account (or 'all') across the Accounts list + Console dropdown.
function setTarget(id) {
  selectedAccountId = id;
  renderAccounts();
  applyConsoleFilter();
}

$('select-all').onchange = async (e) => {
  accounts = await api('/api/accounts/load-all', {
    method: 'POST', body: JSON.stringify({ enabled: e.target.checked }),
  });
  renderAccounts();
};

async function toggleLoad(acc) {
  const updated = await api(`/api/accounts/${acc.id}/load`, {
    method: 'POST', body: JSON.stringify({ enabled: !acc.load_enabled }),
  });
  acc.load_enabled = updated.load_enabled;
  renderAccounts();
}

async function deleteAccount(acc) {
  await api(`/api/accounts/${acc.id}`, { method: 'DELETE' });
  accounts = accounts.filter((a) => a.id !== acc.id);
  delete statuses[acc.id];
  renderAccounts();
}

$('add-account').onclick = addAccount;
async function addAccount() {
  const offline = !!settings.offline_mode;
  try {
    if (offline) {
      const username = $('acc-input1').value.trim();
      const acc = await api('/api/accounts', {
        method: 'POST', body: JSON.stringify({ authType: 'offline', username }),
      });
      accounts.push(acc);
      $('acc-input1').value = '';
      renderAccounts();
    } else {
      $('acc-hint').textContent = 'Starting Microsoft sign-in…';
      await api('/api/accounts', {
        method: 'POST', body: JSON.stringify({ authType: 'microsoft' }),
      });
      // Completion arrives via WS (msaCode -> accountAdded).
    }
  } catch (e) {
    $('acc-hint').textContent = e.message;
  }
}

function updateAccountForm() {
  const offline = !!settings.offline_mode;
  if (offline) {
    $('acc-label1').textContent = 'Username';
    $('acc-input1').disabled = false;
    $('acc-input1').placeholder = 'Notch';
    $('acc-hint').textContent = 'Offline/cracked mode: add by username.';
  } else {
    $('acc-label1').textContent = 'Microsoft account';
    $('acc-input1').disabled = true;
    $('acc-input1').placeholder = '';
    $('acc-hint').textContent = 'Click ＋ to sign in with Microsoft.';
  }
}

// ===== Connect / Disconnect =====
$('connect-btn').onclick = () => wsSend({ type: 'connect' });
$('disconnect-btn').onclick = () => wsSend({ type: 'disconnect' });

// ===== Settings =====
function renderSettings() {
  document.querySelectorAll('[data-setting]').forEach((el) => {
    const key = el.dataset.setting;
    if (el.classList.contains('toggle')) {
      el.setAttribute('aria-pressed', settings[key] ? 'true' : 'false');
    } else if (el !== document.activeElement) {
      // Never rewrite the field being typed in: a save echo would jump the caret.
      const v = String(settings[key] ?? '');
      if (el.value !== v) el.value = v;
    }
  });
}

let saveTimer = null;
let pendingPatch = {};
function saveSettings(patch) {
  Object.assign(settings, patch);
  Object.assign(pendingPatch, patch);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const body = pendingPatch;
    pendingPatch = {};
    const saved = await api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });
    // Merge the server's canonical values, but keep any edits made while the
    // request was in flight (they live in the new pendingPatch / local settings).
    settings = { ...saved, ...pendingPatch };
  }, 250);
}

document.querySelectorAll('input[data-setting], textarea[data-setting], select[data-setting]').forEach((el) => {
  const save = () => saveSettings({ [el.dataset.setting]: el.value });
  el.addEventListener('input', save);
  el.addEventListener('change', save); // covers <select>
});

document.querySelectorAll('.toggle[data-setting]').forEach((el) => {
  el.addEventListener('click', () => {
    const key = el.dataset.setting;
    const next = el.getAttribute('aria-pressed') !== 'true';
    el.setAttribute('aria-pressed', next ? 'true' : 'false');
    saveSettings({ [key]: next });
    if (key === 'offline_mode') updateAccountForm();
  });
});

// ===== Inventory buttons =====
$('drop-btn').onclick = () => wsSend({ type: 'dropAll', accountId: currentTarget() });
$('equip-btn').onclick = () => wsSend({ type: 'equipArmor', accountId: currentTarget() });
$('use-btn').onclick = () => wsSend({ type: 'useItem', accountId: currentTarget() });

// ===== Leaderboard =====
$('lb-refresh').onclick = () => wsSend({ type: 'refreshLeaderboard' });

// Populate a "which account does this job" dropdown from the accounts list.
function fillAccountSelect(sel, value) {
  if (!sel) return;
  sel.innerHTML = '<option value="">Auto (first online)</option>';
  for (const acc of accounts) {
    const opt = document.createElement('option');
    opt.value = acc.id;
    opt.textContent = acc.label || acc.username;
    sel.appendChild(opt);
  }
  sel.value = value || '';
}

function renderLeaderboardAccountOptions() {
  fillAccountSelect($('set-leaderboard_account'), settings.leaderboard_account);
  fillAccountSelect($('set-wall_account'), settings.wall_account);
}

// Compact "how long has this bot been up", from the first spawn of the session.
function formatUptime(since) {
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${s}s`;
}

function formatAgo(ts) {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

function renderLeaderboard() {
  const list = $('leaderboard-list');
  list.innerHTML = '';
  if (!leaderboard.entries.length) {
    const empty = document.createElement('div');
    empty.className = 'leaderboard-empty';
    empty.textContent = settings.leaderboard_enabled
      ? 'No data yet — connect a bot and Refresh.'
      : 'Off — enable it in Settings.';
    list.appendChild(empty);
  } else {
    for (const e of leaderboard.entries) {
      const row = document.createElement('div');
      row.className = 'leaderboard-row';

      const rank = document.createElement('span');
      rank.className = 'leaderboard-rank';
      rank.textContent = `${e.rank}.`;

      const name = document.createElement('span');
      name.className = 'leaderboard-name';
      name.textContent = e.name;

      const points = document.createElement('span');
      points.className = 'leaderboard-points';
      points.textContent = Number(e.points).toLocaleString();

      row.append(rank, name, points);
      if (e.gain != null && e.gain !== 0) {
        const gain = document.createElement('span');
        gain.className = 'leaderboard-gain';
        gain.textContent = `${e.gain > 0 ? '+' : ''}${Number(e.gain).toLocaleString()}`;
        row.append(gain);
      }
      list.appendChild(row);
    }
  }
  $('leaderboard-updated').textContent = leaderboard.updatedAt ? `updated ${formatAgo(leaderboard.updatedAt)}` : '';
}

// Keep the "updated Xm ago" text fresh without a re-fetch.
setInterval(() => {
  if (leaderboard.updatedAt) $('leaderboard-updated').textContent = `updated ${formatAgo(leaderboard.updatedAt)}`;
}, 60 * 1000);

// ===== Faction watch =====
let fwatch = { factions: [], log: [] };
$('fwatch-refresh').onclick = () => wsSend({ type: 'fwatchRefresh' });

function formatSpan(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

function fwatchRow(cls, ...parts) {
  const row = document.createElement('div');
  row.className = `leaderboard-row ${cls}`;
  for (const [className, text] of parts) {
    const el = document.createElement('span');
    el.className = className;
    el.textContent = text;
    row.append(el);
  }
  return row;
}

// Drop one faction from the watch: from the players box when it was found through a player,
// else from the factions box. The server wipes its reading and log on save.
function removeWatchedFaction(f) {
  const key = f.via ? 'fwatch_players' : 'fwatch_factions';
  const drop = (f.via || f.name).toLowerCase();
  const rest = String(settings[key] || '').split(/[\s,]+/).filter((x) => x && x.toLowerCase() !== drop);
  saveSettings({ [key]: rest.join(', ') });
  fwatch.factions = fwatch.factions.filter((x) => x.faction !== f.faction);
  fwatch.log = fwatch.log.filter((e) => e.faction !== f.faction);
  renderSettings();
  renderFactionWatch();
}

function renderFactionWatch() {
  const list = $('fwatch-list');
  list.innerHTML = '';
  if (!fwatch.factions.length) {
    const empty = fwatchRow('', ['leaderboard-empty', settings.fwatch_enabled
      ? 'No reading yet. Connect the leaderboard account and Refresh.'
      : 'Off. Turn it on and list factions or players above.']);
    list.append(empty);
  }
  for (const f of fwatch.factions) {
    const claims = f.claims == null ? '' : `${Number(f.claims).toLocaleString()}${f.maxClaims ? ` / ${Number(f.maxClaims).toLocaleString()}` : ''} claims`;
    const head = fwatchRow('', ['leaderboard-name', `${f.name}${f.via ? ` (via ${f.via})` : ''} · ${f.online.length} online`], ['leaderboard-points', claims], ['label-sub', formatAgo(f.updatedAt)]);
    const remove = document.createElement('button');
    remove.className = 'link-btn danger';
    remove.textContent = 'Remove';
    remove.onclick = () => removeWatchedFaction(f);
    head.append(remove);
    list.append(head);
    for (const m of [...f.online].sort((a, b) => a.since - b.since)) {
      const badge = m.client === true ? 'Cosmic' : m.client === false ? 'no client' : '';
      const row = fwatchRow('', ['leaderboard-rank', '●'], ['leaderboard-name', m.name], ['leaderboard-points', `on ${formatSpan(Date.now() - m.since)}`]);
      if (badge) {
        const b = document.createElement('span');
        b.className = `roster-badge${m.client ? ' ok' : ''}`;
        b.textContent = badge;
        row.append(b);
      }
      list.append(row);
    }
    for (const m of f.offline) {
      list.append(fwatchRow('', ['leaderboard-rank', '○'], ['leaderboard-name', m.name], ['label-sub', m.since ? `off ${formatAgo(m.since)}` : 'offline']));
    }
  }
  const log = $('fwatch-log');
  log.innerHTML = '';
  if (!fwatch.log.length) log.append(fwatchRow('', ['leaderboard-empty', 'Nothing yet. The first reading is quiet; changes show from the second.']));
  for (const e of fwatch.log) {
    log.append(fwatchRow('', ['label-sub', new Date(e.at).toLocaleString()], ['leaderboard-name', e.text]));
  }
}

// ===== Wall bot =====
$('wall-start').onclick = () => wsSend({ type: 'wallStart' });
$('wall-end').onclick = () => wsSend({ type: 'wallEnd' });
$('wall-check').onclick = () => wsSend({ type: 'wallCheck', player: 'panel' });
$('raid-start').onclick = () => wsSend({ type: 'raidStart' });
$('raid-stop').onclick = () => wsSend({ type: 'raidStop' });
// Outpost chips double as a manual override; chat broadcasts keep moving it from there.
document.querySelector('[data-outpost-chips]').onclick = (e) => {
  const chip = e.target.closest('[data-chip]');
  if (chip) wsSend({ type: 'raidOutpostSet', state: chip.dataset.chip });
};

// The browser sandbox won't let us fetch-and-save, so hand the URL to the browser directly.
$('wall-export').onclick = () => { location.href = '/api/wall/export'; };
// Sort rides along with the click, so a just-changed dropdown wins even before its save lands.
$('wall-board-post').onclick = () => wsSend({ type: 'wallBoardPost', sort: $('set-wall_board_sort').value });

// Reset is destructive, so it takes two clicks. No window.confirm — a native modal blocks the
// whole page, which is the last thing you want when driving the panel remotely.
$('wall-reset').onclick = () => $('wall-reset-confirm').classList.remove('hidden');
$('wall-reset-no').onclick = () => $('wall-reset-confirm').classList.add('hidden');
$('wall-reset-yes').onclick = async () => {
  $('wall-reset-confirm').classList.add('hidden');
  const note = $('wall-reset-result');
  try {
    const out = await api('/api/wall/reset', { method: 'POST' });
    note.innerHTML = '';
    note.append(document.createTextNode(`Reset. Backup of ${out.totalChecks} checks: `));
    const a = document.createElement('a');
    a.href = `/api/wall/backups/${encodeURIComponent(out.backup)}`;
    a.textContent = out.backup;
    note.appendChild(a);
  } catch (e) {
    note.textContent = e.message;
  }
};

// ===== Status rail =====
const activity = [];
const ACTIVITY_MAX = 12;

function pushActivity(text, at = Date.now()) {
  activity.unshift({ text, at });
  while (activity.length > ACTIVITY_MAX) activity.pop();
  renderActivity();
}

function renderActivity() {
  const list = $('activity-list');
  list.innerHTML = '';
  if (!activity.length) {
    const empty = document.createElement('div');
    empty.className = 'activity-empty';
    empty.textContent = 'Nothing yet.';
    list.appendChild(empty);
    return;
  }
  for (const entry of activity) {
    const row = document.createElement('div');
    row.className = 'activity-row';

    const time = document.createElement('span');
    time.className = 'activity-time';
    time.textContent = new Date(entry.at).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit' });

    const text = document.createElement('span');
    text.className = 'activity-text';
    text.textContent = entry.text;

    row.append(time, text);
    list.appendChild(row);
  }
}

// Short tween so counters land on their value instead of snapping. Skipped for small jumps —
// animating 0 -> 1 is just noise.
function countUp(el, to) {
  const from = Number(el.dataset.value || 0);
  el.dataset.value = String(to);
  if (Math.abs(to - from) < 2) { el.textContent = String(to); return; }
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / 420);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = String(Math.round(from + (to - from) * eased));
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function renderRail() {
  const online = Object.values(statuses).filter((s) => s === 'online').length;
  $('rail-online').textContent = `${online}/${accounts.length}`;

  const state = $('rail-wall');
  state.textContent = wall.raidActive ? 'WEEWOO' : (wall.active ? 'running' : 'off');
  state.className = 'stat-v' + (wall.raidActive ? ' bad' : (wall.active ? ' good' : ''));

  $('rail-last').textContent = wall.lastCheckAt ? formatAgo(wall.lastCheckAt) : '—';
  countUp($('rail-total'), wall.totalChecks);
  $('rail-roster').textContent = String(wall.roster.length);

  renderTiles(online);
}

// Summary tiles for the Accounts and Wall Bot views. Same numbers as the rail — the tiles
// are the headline, the rail is the full readout — so both refresh from one place.
function renderTiles(online) {
  const loaded = accounts.filter((a) => a.load_enabled).length;

  $('tile-total').textContent = String(accounts.length);
  $('tile-total-f').textContent = accounts.length
    ? `${loaded} loaded · ${accounts.length - loaded} idle`
    : 'no accounts configured';

  $('tile-online').textContent = String(online);
  $('tile-online-bar').style.width = loaded ? `${Math.round((online / loaded) * 100)}%` : '0%';

  $('tile-standby').textContent = String(Math.max(0, accounts.length - online));
  $('tile-standby-f').textContent = loaded ? `${loaded} loaded and ready` : 'nothing loaded';

  const top = leaderboard.entries[0];
  $('tile-faction').textContent = top ? top.name : '—';
  $('tile-faction-f').textContent = top
    ? `${Number(top.points).toLocaleString()} pts · ${formatAgo(leaderboard.updatedAt)}`
    : 'run the leaderboard';

  const wstate = $('wtile-state');
  wstate.textContent = wall.raidActive ? 'WEEWOO' : (wall.active ? 'running' : 'off');
  wstate.className = 'tile-v sm' + (wall.raidActive ? ' bad' : (wall.active ? ' accent' : ''));
  const outpost = wall.raidOutpostState && wall.raidOutpostState !== 'IDLE'
    ? ` · outpost ${RAID_OUTPOST_LABELS[wall.raidOutpostState] || wall.raidOutpostState}` : '';
  $('wtile-state-f').textContent = (wall.raidActive ? 'weewoo alert active'
    : wall.active ? (wall.accountOnline ? 'account online' : 'no account online')
    : 'not running') + outpost;

  $('wtile-total').textContent = String(wall.totalChecks);
  $('wtile-last').textContent = wall.lastCheckAt ? formatAgo(wall.lastCheckAt) : '—';
  $('wtile-last-f').textContent = wall.lastCheckAt ? 'last recorded check' : 'no checks yet';
  $('wtile-roster').textContent = String(wall.roster.length);
}

const RAID_OUTPOST_LABELS = { CLAIMED_GRACE: 'claimed (grace)', COOLDOWN: 'on cooldown', ACTIVE_CHECKING: 'LIVE' };

function renderWallBot() {
  const state = $('wall-state');
  state.textContent = wall.raidActive ? 'WEEWOO' : (wall.active ? 'running' : 'off');
  state.className = 'wall-state' + (wall.raidActive ? ' raid' : (wall.active ? ' on' : ''));

  renderRail();

  renderRoster();
}

let reports = [];

function renderReports() {
  $('reports-count').textContent = String(reports.length);
  const list = $('reports-list');
  list.innerHTML = '';
  if (!reports.length) {
    const empty = document.createElement('div');
    empty.className = 'leaderboard-empty';
    empty.textContent = 'No reports yet.';
    list.appendChild(empty);
    return;
  }
  for (const r of reports) {
    // Native <details>: each ticket opens and closes on its own, no JS state to keep.
    const row = document.createElement('details');
    row.className = 'report-row';
    const head = document.createElement('summary');
    head.className = 'report-head';
    const when = new Date(r.created_at).toLocaleString([], { hour12: false, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    head.textContent = `${r.kind === 'praise' ? '🌟' : '🚩'} #${r.id} · from ${r.player}${r.anonymous ? ' (anonymous)' : ' (named)'}${r.about ? ` · about ${r.about}` : ''} · ${when}`;
    const body = document.createElement('div');
    body.className = 'report-text';
    body.textContent = r.text;
    row.append(head, body);
    list.appendChild(row);
  }
}

function renderRoster() {
  $('roster-count').textContent = `${wall.roster.length}`;
  const list = $('roster-list');
  list.innerHTML = '';
  if (!wall.roster.length) {
    const empty = document.createElement('div');
    empty.className = 'leaderboard-empty';
    empty.textContent = 'Nobody authorized yet.';
    list.appendChild(empty);
    return;
  }
  for (const entry of wall.roster) {
    const row = document.createElement('div');
    row.className = 'leaderboard-row roster-row';

    const name = document.createElement('span');
    name.className = 'leaderboard-name';
    name.textContent = entry.display_name || entry.player;

    const badge = document.createElement('span');
    badge.className = 'roster-badge' + (entry.verified ? ' ok' : '');
    badge.textContent = entry.verified ? 'verified' : 'pending';

    const del = document.createElement('button');
    del.className = 'link-btn danger';
    del.textContent = '✕';
    del.title = `Remove ${entry.player}`;
    del.onclick = () => removeRosterPlayer(entry.player);

    row.append(name, badge, del);
    list.appendChild(row);
  }
  renderTax();
}

async function patchRosterPlayer(player, patch) {
  try {
    wall.roster = await api(`/api/wall/players/${encodeURIComponent(player)}`, { method: 'PATCH', body: JSON.stringify(patch) });
    renderRoster();
  } catch (e) {
    appendConsole({ text: e.message, error: true });
    renderRoster();
  }
}

// Mirror of DM_CHANNELS in server/bots/WallBot.js (the server drops unknown keys).
const DM_CHANNELS = { wall: 'reminders', check: 'checks', raid: 'weewoo', raid_outpost: 'outpost', bans: 'bans', fwatch: 'faction claims', tax: 'tax' };
const TAX_STATUS = { '': 'not paid', claimed: 'claimed', paid: 'paid' };
/** "25m", "1.5m", "500k": mirror of shortMoney in server/bots/WallBot.js. */
const shortMoney = (n) => {
  for (const [v, s] of [[1e9, 'b'], [1e6, 'm'], [1e3, 'k']]) if (n >= v) return `${+(n / v).toFixed(2)}${s}`;
  return String(n);
};
const fmtDuration = (ms) => (ms % 86400000 === 0 ? `${ms / 86400000}d` : ms % 3600000 === 0 ? `${ms / 3600000}h` : `${Math.round(ms / 60000)}min`);
// The start form as the server parses it: '25' + 'm', '24' + 'h'. Late is '' when left blank.
const taxForm = () => ({
  amount: $('tax-amount').value.trim() + $('tax-amount-unit').value,
  lateAmount: $('tax-late').value.trim() ? $('tax-late').value.trim() + $('tax-late-unit').value : '',
  duration: $('tax-duration').value.trim() + $('tax-duration-unit').value,
});
let taxPresets = [];
let taxUpgrades = [];
const pickedUpgrades = new Set();

function renderTax() {
  const tax = wall.tax;
  $('tax-start-form').hidden = !!tax;
  $('tax-running').hidden = !tax;
  const payers = wall.roster.filter((r) => r.tax_status != null);
  const paid = payers.filter((r) => r.tax_status === 'paid').length;
  const owedTotal = wall.roster.reduce((n, r) => n + (r.owed || 0), 0);
  $('tax-meta').textContent = (tax ? `${paid}/${payers.length} paid` : 'none') + (owedTotal ? ` · ${shortMoney(owedTotal)} back tax owed` : '');
  if (tax) {
    const due = new Date(tax.dueAt).toLocaleString([], { hour12: false, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const hours = Math.max(0, Math.ceil((tax.dueAt - Date.now()) / 3600000));
    const late = tax.lateAmount !== tax.amount ? ` (late: $${tax.lateAmount.toLocaleString('en-US')})` : '';
    $('tax-summary').textContent = `${tax.name ? `${tax.name}: ` : ''}$${tax.amount.toLocaleString('en-US')}${late} · due ${due} (${hours}h)`;
  }
  renderTaxPresets();
  renderTaxSplit();
  window.dispatchEvent(new Event('taxchange')); // embed-preview.js redraws the Discord preview
  const list = $('tax-list');
  list.innerHTML = '';
  if (!wall.roster.length) {
    const empty = document.createElement('div');
    empty.className = 'leaderboard-empty';
    empty.textContent = 'Add players in Players first.';
    list.appendChild(empty);
    return;
  }
  // Waiting-on-confirmation at the top (the queue an admin acts on), then unpaid, paid, people who
  // only owe back tax, then the rest of the roster so anyone can be tagged from here.
  const order = (r) => (r.claimed ? 0 : r.tax_status != null ? { '': 1, paid: 2 }[r.tax_status] ?? 2 : r.owed ? 3 : 4);
  for (const entry of [...wall.roster].sort((a, b) => order(a) - order(b))) {
    const row = document.createElement('div');
    row.className = 'leaderboard-row tax-row';
    const name = document.createElement('span');
    name.className = 'leaderboard-name';
    name.textContent = entry.display_name || entry.player;
    row.append(name);
    if (entry.claimed || entry.tax_status != null) {
      const badge = document.createElement('span');
      badge.className = 'roster-badge' + (entry.claimed ? ' warn' : entry.tax_status === 'paid' ? ' ok' : '');
      badge.textContent = entry.claimed ? `claimed ${shortMoney(entry.claimed)}` : TAX_STATUS[entry.tax_status];
      row.append(badge);
    }
    if (entry.owed) {
      const owed = document.createElement('span');
      owed.className = 'roster-badge warn';
      owed.textContent = `owes ${shortMoney(entry.owed)}${entry.owed_grace ? '*' : ''}`;
      owed.title = entry.owed_grace ? 'Back tax, still in its 24h grace (the normal amount)' : 'Back tax, at the late amount';
      row.append(owed);
    }

    // Tags, nickname and Discord ID save on change over REST.
    const chip = (key, text) => {
      const b = document.createElement('button');
      b.className = 'roster-badge tax-chip' + (entry[key] ? ' ok' : '');
      b.textContent = text;
      b.setAttribute('aria-pressed', String(!!entry[key]));
      b.title = key === 'tax' ? 'Pays tax' : 'Tax admin: can start and confirm taxes';
      b.onclick = () => patchRosterPlayer(entry.player, { [key]: !entry[key] });
      return b;
    };
    const nick = document.createElement('input');
    nick.className = 'text-input nick-input';
    nick.placeholder = 'nickname';
    nick.value = entry.label || '';
    nick.title = 'Short name the bot uses only in the in-game "pending" list (blank = their IGN)';
    nick.onchange = () => patchRosterPlayer(entry.player, { label: nick.value.trim() });
    const discord = document.createElement('input');
    discord.className = 'text-input discord-id-input';
    discord.placeholder = 'Discord ID';
    discord.inputMode = 'numeric';
    discord.value = entry.discord_id || '';
    discord.title = 'Discord user ID (right-click user → Copy User ID), for tax pings';
    discord.onchange = () => patchRosterPlayer(entry.player, { discord_id: discord.value.trim() });

    const actions = document.createElement('span');
    actions.className = 'tax-actions';
    const action = (text, type, cls = '') => {
      const b = document.createElement('button');
      b.className = `link-btn ${cls}`;
      b.textContent = text;
      b.onclick = () => wsSend({ type, player: entry.player });
      actions.append(b);
    };
    if (entry.claimed || (tax && entry.tax_status === '')) action('Confirm', 'taxConfirm');
    if (entry.claimed) action('Deny', 'taxDeny', 'danger');
    if (entry.owed) action('Sold box', 'taxSold', 'danger');
    // Which bot posts this player also gets as a Discord DM (needs DISCORD_BOT_TOKEN on the server).
    const dms = document.createElement('details');
    dms.className = 'dm-pick';
    const picked = new Set((entry.dm_channels || '').split(',').filter(Boolean));
    const sum = document.createElement('summary');
    sum.className = 'roster-badge tax-chip' + (picked.size ? ' ok' : '');
    sum.textContent = `DMs${picked.size ? ` ${picked.size}` : ''}`;
    sum.title = entry.discord_id ? 'Also DM these bot posts to this player' : 'Set a Discord ID first';
    const menu = document.createElement('div');
    menu.className = 'dm-menu';
    dms.append(sum, menu);
    for (const [key, text] of Object.entries(DM_CHANNELS)) {
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = picked.has(key);
      box.disabled = !entry.discord_id;
      box.onchange = () => {
        if (box.checked) picked.add(key); else picked.delete(key);
        patchRosterPlayer(entry.player, { dm_channels: [...picked] });
      };
      label.append(box, ` ${text}`);
      menu.append(label);
    }
    row.append(chip('tax', 'tax'), chip('tax_admin', 'admin'), nick, discord, dms, actions);
    list.appendChild(row);
  }
}

async function loadTaxLists() {
  [taxPresets, taxUpgrades] = await Promise.all([
    api('/api/tax/presets').catch(() => []),
    api('/api/tax/upgrades').catch(() => []),
  ]);
  renderTaxPresets();
  renderTaxSplit();
}

function renderTaxPresets() {
  const list = $('tax-presets');
  list.innerHTML = '';
  if (!taxPresets.length) {
    const empty = document.createElement('div');
    empty.className = 'leaderboard-empty';
    empty.textContent = 'No presets yet. Fill in the form above, name it and click Save as preset.';
    list.appendChild(empty);
    return;
  }
  for (const p of taxPresets) {
    const row = document.createElement('div');
    row.className = 'leaderboard-row tax-row';
    const name = document.createElement('span');
    name.className = 'leaderboard-name';
    name.textContent = p.name;
    const meta = document.createElement('span');
    meta.className = 'card-meta';
    meta.textContent = `${shortMoney(p.amount)}${p.late_amount !== p.amount ? `, late ${shortMoney(p.late_amount)}` : ''} · due in ${fmtDuration(p.duration_ms)}`;
    const actions = document.createElement('span');
    actions.className = 'tax-actions';
    const start = document.createElement('button');
    start.className = 'link-btn';
    start.textContent = 'Start';
    start.disabled = !!wall.tax;
    start.title = wall.tax ? 'A tax is already running' : `Start ${p.name} now`;
    start.onclick = () => wsSend({ type: 'taxStart', presetId: p.id });
    const del = document.createElement('button');
    del.className = 'link-btn danger';
    del.textContent = '✕';
    del.title = `Delete preset ${p.name}`;
    del.onclick = async () => {
      try { taxPresets = await api(`/api/tax/presets/${p.id}`, { method: 'DELETE' }); renderTaxPresets(); }
      catch (e) { appendConsole({ text: e.message, error: true }); }
    };
    actions.append(start, del);
    row.append(name, meta, actions);
    list.appendChild(row);
  }
}

// Split calculator: ticked upgrade costs ÷ players tagged tax, rounded up to the next 100k.
function taxSplit() {
  const total = taxUpgrades.filter((u) => pickedUpgrades.has(u.id)).reduce((n, u) => n + u.cost, 0);
  const people = wall.roster.filter((r) => r.tax).length;
  return { total, people, each: people ? Math.ceil(total / people / 1e5) * 1e5 : 0 };
}

function renderTaxSplit() {
  const list = $('tax-upgrades');
  list.innerHTML = '';
  for (const u of taxUpgrades) {
    const row = document.createElement('label');
    row.className = 'leaderboard-row tax-row';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = pickedUpgrades.has(u.id);
    box.onchange = () => { if (box.checked) pickedUpgrades.add(u.id); else pickedUpgrades.delete(u.id); renderTaxSplit(); };
    const name = document.createElement('span');
    name.className = 'leaderboard-name';
    name.textContent = u.name;
    const cost = document.createElement('span');
    cost.className = 'card-meta';
    cost.textContent = shortMoney(u.cost);
    const del = document.createElement('button');
    del.className = 'link-btn danger';
    del.textContent = '✕';
    del.title = `Delete ${u.name}`;
    del.onclick = async (e) => {
      e.preventDefault();
      try { taxUpgrades = await api(`/api/tax/upgrades/${u.id}`, { method: 'DELETE' }); pickedUpgrades.delete(u.id); renderTaxSplit(); }
      catch (err) { appendConsole({ text: err.message, error: true }); }
    };
    row.append(box, name, cost, del);
    list.appendChild(row);
  }
  const { total, people, each } = taxSplit();
  $('tax-split').textContent = !total ? (taxUpgrades.length ? 'Tick an upgrade to split its cost.' : 'Add the upgrades you save for, with their cost.')
    : !people ? `${shortMoney(total)} total, but nobody is tagged tax yet.`
    : `${shortMoney(total)} ÷ ${people} player${people === 1 ? '' : 's'} = ${shortMoney(each)} each`;
  $('tax-split-use').disabled = !each || !!wall.tax;
}

$('tax-split-use').onclick = () => {
  const { each } = taxSplit();
  if (!each) return;
  // Put it in millions when it's a round-ish number of them, else thousands.
  const inM = each >= 1e6;
  $('tax-amount').value = inM ? +(each / 1e6).toFixed(2) : each / 1e3;
  $('tax-amount-unit').value = inM ? 'm' : 'k';
  $('tax-amount').dispatchEvent(new Event('input', { bubbles: true }));
};

$('tax-upgrade-add').onclick = async () => {
  const name = $('tax-upgrade-name').value.trim();
  const cost = $('tax-upgrade-cost').value.trim() + $('tax-upgrade-unit').value;
  try {
    taxUpgrades = await api('/api/tax/upgrades', { method: 'POST', body: JSON.stringify({ name, cost }) });
    $('tax-upgrade-name').value = '';
    $('tax-upgrade-cost').value = '';
    renderTaxSplit();
  } catch (e) { appendConsole({ text: e.message, error: true }); }
};

$('tax-preset-save').onclick = async () => {
  try {
    taxPresets = await api('/api/tax/presets', { method: 'POST', body: JSON.stringify({ name: $('tax-preset-name').value.trim(), ...taxForm() }) });
    $('tax-preset-name').value = '';
    renderTaxPresets();
  } catch (e) { appendConsole({ text: e.message, error: true }); }
};

$('tax-start').onclick = () => wsSend({ type: 'taxStart', ...taxForm() });
$('tax-end').onclick = () => wsSend({ type: 'taxEnd' });

$('roster-add').onclick = addRosterPlayer;
$('roster-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') addRosterPlayer(); });

async function addRosterPlayer() {
  const input = $('roster-input');
  const player = input.value.trim();
  if (!player) return;
  try {
    wall.roster = await api('/api/wall/players', { method: 'POST', body: JSON.stringify({ player }) });
    input.value = '';
    renderRoster();
  } catch (e) {
    appendConsole({ text: e.message, error: true });
  }
}

async function removeRosterPlayer(player) {
  try {
    wall.roster = await api(`/api/wall/players/${encodeURIComponent(player)}`, { method: 'DELETE' });
    renderRoster();
  } catch (e) {
    appendConsole({ text: e.message, error: true });
  }
}

// ===== Console =====
function currentTarget() { return selectedAccountId; }

function renderConsoleTargets() {
  const sel = $('console-target');
  sel.innerHTML = '<option value="all">All accounts</option>';
  for (const acc of accounts) {
    const opt = document.createElement('option');
    opt.value = acc.id;
    opt.textContent = acc.label || acc.username;
    sel.appendChild(opt);
  }
  // Keep the dropdown in sync with the shared selection (fall back to 'all').
  if (![...sel.options].some((o) => o.value === selectedAccountId)) selectedAccountId = 'all';
  sel.value = selectedAccountId;
}

$('console-target').addEventListener('change', () => setTarget($('console-target').value));

function lineMatchesTarget(el) {
  const target = currentTarget();
  // Lines with no accountId (errors / system messages) always show.
  const targetOk = target === 'all' || !el.dataset.accountId || el.dataset.accountId === target;
  const kindOk = kindFilter === 'all' || el.dataset.kind === kindFilter;
  return targetOk && kindOk;
}

// Chips filter by line kind: server chat, whispers, the panel's own log, errors.
document.querySelectorAll('[data-kind]').forEach((btn) => {
  btn.onclick = () => {
    kindFilter = btn.dataset.kind;
    document.querySelectorAll('[data-kind]').forEach((o) => o.classList.toggle('on', o === btn));
    applyConsoleFilter();
  };
});

function applyConsoleFilter() {
  for (const el of $('console-output').children) {
    el.classList.toggle('hidden', !lineMatchesTarget(el));
  }
}

const CONSOLE_MAX_LINES = 5000;
const pad2 = (n) => String(n).padStart(2, '0');
const localDay = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const dayLabel = (day) => new Date(`${day}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

// Live lines only land while the console shows today with no search; otherwise they'd mix into
// a saved day. `loading` buffers lines that arrive while today's history is being fetched.
let consoleLive = true;
let consoleLoading = null;
let consoleLastTs = 0;
let consoleLastDay = '';

let consoleFollow = true;
try { consoleFollow = localStorage.getItem('consoleFollow') !== '0'; } catch { /* storage blocked */ }
$('console-follow').setAttribute('aria-pressed', String(consoleFollow));
$('console-follow').onclick = () => {
  consoleFollow = !consoleFollow;
  $('console-follow').setAttribute('aria-pressed', String(consoleFollow));
  try { localStorage.setItem('consoleFollow', consoleFollow ? '1' : '0'); } catch { /* storage blocked */ }
  if (consoleFollow) $('console-output').scrollTop = $('console-output').scrollHeight;
};

// Search term to <mark> in rendered lines: the live search, or the term a jump came from.
let consoleMark = '';
let consoleToday = '';

// Appends `text` to `el`, wrapping every case-insensitive hit of consoleMark in <mark>.
function appendMarked(el, text) {
  if (!consoleMark) { el.appendChild(document.createTextNode(text)); return; }
  const lower = text.toLowerCase();
  const term = consoleMark.toLowerCase();
  let i = 0;
  for (let j = lower.indexOf(term); j !== -1; j = lower.indexOf(term, i)) {
    if (j > i) el.appendChild(document.createTextNode(text.slice(i, j)));
    const m = document.createElement('mark');
    m.textContent = text.slice(j, j + term.length);
    el.appendChild(m);
    i = j + term.length;
  }
  if (i < text.length) el.appendChild(document.createTextNode(text.slice(i)));
}

function makeConsoleLine({ id, day, accountId, username, text, error, kind = 'system', ts = Date.now() }) {
  const lineKind = error ? 'error' : kind;
  const line = document.createElement('div');
  line.className = `console-line kind-${lineKind}` + (error ? ' err' : '');
  line.dataset.kind = lineKind;
  if (accountId) line.dataset.accountId = accountId;
  if (id) line.dataset.id = id;
  if (day) line.dataset.day = day;
  const time = document.createElement('span');
  time.className = 'ts';
  time.textContent = new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  line.appendChild(time);
  if (username) {
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = `[${username}] `;
    line.appendChild(who);
  }
  appendMarked(line, text);
  if (!lineMatchesTarget(line)) line.classList.add('hidden');
  return line;
}

// Adds lines with a divider whenever the day changes, then trims and (maybe) scrolls.
function pushConsoleLines(lines) {
  const out = $('console-output');
  // Following only drags the view down if you're already at the bottom; scrolled up, it stays put.
  const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 60;
  const frag = document.createDocumentFragment();
  for (const l of lines) {
    const ts = l.ts || Date.now();
    const day = localDay(ts);
    if (day !== consoleLastDay) {
      consoleLastDay = day;
      const div = document.createElement('div');
      div.className = 'console-day-divider';
      div.textContent = dayLabel(day);
      frag.appendChild(div);
    }
    consoleLastTs = Math.max(consoleLastTs, ts);
    frag.appendChild(makeConsoleLine({ ...l, ts }));
  }
  out.appendChild(frag);
  while (out.childElementCount > CONSOLE_MAX_LINES) out.removeChild(out.firstChild);
  if (consoleFollow && atBottom) out.scrollTop = out.scrollHeight;
}

function appendConsole(line) {
  if (consoleLoading) { consoleLoading.push(line); return; }
  if (consoleLive) pushConsoleLines([line]);
}

function resetConsoleOutput() {
  $('console-output').innerHTML = '';
  consoleLastDay = '';
  consoleLastTs = 0;
}

let consoleSeq = 0;
// `jump` ({ id, day, term }) opens the day a search hit is on and scrolls to that line.
async function loadConsole(jump = null) {
  const seq = ++consoleSeq;
  const q = jump ? '' : $('console-search').value.trim();
  if (jump) {
    $('console-search').value = '';
    $('console-day').value = jump.day === consoleToday ? 'today' : jump.day;
    if ($('console-day').value !== jump.day && jump.day !== consoleToday) {
      // Day not in the dropdown yet (list is refreshed below); add it so the select can hold it.
      const opt = document.createElement('option');
      opt.value = opt.textContent = jump.day;
      $('console-day').appendChild(opt);
      $('console-day').value = jump.day;
    }
  }
  const day = $('console-day').value;
  consoleMark = jump ? jump.term : q;
  consoleLive = !q && day === 'today';
  consoleLoading = consoleLive ? [] : null;
  $('console-output').classList.toggle('searching', !!q);
  const url = q ? `/api/chat?q=${encodeURIComponent(q)}` : `/api/chat?day=${encodeURIComponent(day)}`;
  let data = null;
  try { data = await api(url); } catch (e) {
    if (seq === consoleSeq) $('console-note').textContent = `Couldn't load chat history: ${e.message}`;
  }
  if (seq !== consoleSeq) return; // a newer request (typing in search) replaced this one
  const buffered = consoleLoading || [];
  consoleLoading = null;
  if (!data) { pushConsoleLines(buffered); return; }

  consoleToday = data.today;
  renderConsoleDays(data.days, data.today);
  resetConsoleOutput();
  pushConsoleLines(data.lines);
  const historyEnd = consoleLastTs;
  pushConsoleLines(buffered.filter((l) => !l.ts || l.ts > historyEnd));
  const out = $('console-output');
  out.scrollTop = out.scrollHeight;
  const n = data.lines.length;
  const note = $('console-note');
  note.textContent = q
    ? `${n.toLocaleString()} line${n === 1 ? '' : 's'} matching "${q}"${n >= 1000 ? ' (newest 1000)' : ''}. Click a line to jump to it.`
    : consoleLive ? '' : `Saved chat for ${dayLabel(day)} (${n.toLocaleString()} lines) — live chat paused.`;

  if (jump) {
    const target = out.querySelector(`.console-line[data-id="${jump.id}"]`);
    if (target) {
      target.classList.remove('hidden'); // the kind/account filter must not hide the line you jumped to
      target.classList.add('jumped');
      target.scrollIntoView({ block: 'center' });
    }
    note.textContent = target
      ? `Jumped to "${jump.term}" on ${dayLabel(jump.day)}. `
      : `That line is older than the ${CONSOLE_MAX_LINES.toLocaleString()} newest of ${dayLabel(jump.day)}, so it can't be shown. `;
    const back = document.createElement('button');
    back.className = 'link-btn';
    back.textContent = 'Back to results';
    back.onclick = () => { $('console-search').value = jump.term; loadConsole(); };
    note.appendChild(back);
  }
}

// In search results, clicking a line opens its day scrolled to it.
$('console-output').addEventListener('click', (e) => {
  if (!$('console-output').classList.contains('searching')) return;
  const line = e.target.closest('.console-line[data-id]');
  if (!line || window.getSelection().toString()) return; // let people select text without jumping
  loadConsole({ id: line.dataset.id, day: line.dataset.day, term: $('console-search').value.trim() });
});

function renderConsoleDays(days, today) {
  const sel = $('console-day');
  const keep = sel.value;
  sel.innerHTML = '<option value="today">Today (live)</option>';
  for (const { day, count } of days) {
    if (day === today) continue;
    const opt = document.createElement('option');
    opt.value = day;
    opt.textContent = `${dayLabel(day)} · ${count.toLocaleString()}`;
    sel.appendChild(opt);
  }
  sel.value = [...sel.options].some((o) => o.value === keep) ? keep : 'today';
}

$('console-day').addEventListener('change', () => { $('console-search').value = ''; loadConsole(); });
let consoleSearchTimer = null;
$('console-search').addEventListener('input', () => {
  clearTimeout(consoleSearchTimer);
  consoleSearchTimer = setTimeout(loadConsole, 300);
});

function sendChat() {
  const input = $('chat-input');
  const message = input.value;
  if (!message.trim()) return;
  wsSend({ type: 'sendChat', accountId: currentTarget(), message });
  input.value = '';
}
$('send-btn').onclick = sendChat;
$('chat-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });
$('clear-console').onclick = resetConsoleOutput;

// ===== MSA modal =====
function showMsaModal(code) {
  $('acc-hint').textContent = '';
  $('msa-code').textContent = code.user_code || '------';
  const link = code.verification_uri || 'https://microsoft.com/link';
  const a = $('msa-link');
  a.href = link; a.textContent = link;
  $('msa-modal').classList.remove('hidden');
}
function hideMsaModal() { $('msa-modal').classList.add('hidden'); }
$('msa-close').onclick = hideMsaModal;
