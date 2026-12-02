// ==UserScript==
// @name         CosmicReborn ban feed -> panel
// @description  While a cosmicreborn.com tab is open, reads the bans page every few minutes and sends it to the panel.
// @match        https://cosmicreborn.com/*
// @grant        GM_xmlhttpRequest
// @connect      localhost
// @connect      127.0.0.1
// @connect      *
// ==/UserScript==

// Fill these in. PANEL is the panel's base URL as this browser reaches it; TOKEN is BAN_INGEST_TOKEN from .env.
const PANEL = 'http://localhost:3000';
const TOKEN = '';
const EVERY_MS = 5 * 60 * 1000; // be polite: these are real visits from your account

(() => {
  // One tab polls, not every open tab: whoever holds the lock does the work.
  if (!TOKEN || !navigator.locks) return;
  navigator.locks.request('cosmic-bans-feed', () => new Promise(() => { poll(); setInterval(poll, EVERY_MS); }));

  const get = async (path) => {
    const res = await fetch(path, { credentials: 'same-origin' });
    const html = await res.text();
    // Challenged or logged out: send nothing rather than a page the panel would read as "no bans".
    if (!res.ok || /<title>\s*Just a moment/i.test(html)) throw new Error(`${path}: HTTP ${res.status}`);
    return html;
  };

  const send = (body) => new Promise((resolve, reject) => GM_xmlhttpRequest({
    method: 'POST', url: `${PANEL}/ingest/bans`, data: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    onload: (r) => (r.status === 200 ? resolve(JSON.parse(r.responseText)) : reject(new Error(`panel HTTP ${r.status}`))),
    onerror: () => reject(new Error('panel unreachable')),
  }));

  async function poll() {
    try {
      const bans = await get('/punishments/bans');
      const { lookup } = await send({ bans });
      if (!lookup?.length) return;
      // Bans that left the page: the panel needs each player's lookup page to tell unbanned from expired.
      const lookups = {};
      for (const p of lookup) lookups[p.toLowerCase()] = await get(`/punishments/lookup?search=${encodeURIComponent(p)}`);
      await send({ bans, lookups });
    } catch (e) {
      console.warn('[ban feed]', e.message);
    }
  }
})();
