'use strict';

// Brainroot Control: a LAN-only page that lifts AdGuard Home's "Blocked
// Services" for a few minutes, a limited number of times per day.
//
// How an unlock works:
//   1. read the global blocked services (ids + schedule) from AdGuard;
//   2. save the ids in the state file (before touching AdGuard, so a crash
//      at any point is undone on the next start);
//   3. set the ids to [] (the schedule is kept as is);
//   4. when the time is up, put the saved ids back (merged with whatever was
//      added meanwhile), retrying until AdGuard accepts it.
//
// No dependencies: Node >= 18 (global fetch, net.BlockList).

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

// ── Config (environment) ────────────────────────────────────────────────────

function intEnv(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive integer, got "${v}"`);
  return n;
}

const stateDir = (process.env.STATE_DIRECTORY || '').split(':')[0] || path.join(__dirname, 'state');

const cfg = {
  port: intEnv('PORT', 3090),
  host: process.env.HOST || '0.0.0.0',
  adguardUrl: (process.env.ADGUARD_URL || 'http://127.0.0.1:3080').replace(/\/+$/, ''),
  adguardUser: process.env.ADGUARD_USER || '',
  adguardPass: process.env.ADGUARD_PASS || '',
  unlockMinutes: intEnv('UNLOCK_MINUTES', 20),
  unlocksPerDay: intEnv('UNLOCKS_PER_DAY', 3),
  timeZone: process.env.TIME_ZONE || 'America/Sao_Paulo',
  allowedNets: (process.env.ALLOWED_NETS || '192.168.15.0/24,fd00::/64,127.0.0.1/32,::1/128')
    .split(',').map((s) => s.trim()).filter(Boolean),
  stateFile: process.env.STATE_FILE || path.join(stateDir, 'state.json'),
  // "name=answer": a DNS rewrite kept in AdGuard, e.g. the page's own name
  // ("brainroot.lan=server.lan"; the answer may be an IP or a name).
  dnsRewrite: process.env.DNS_REWRITE || '',
  // DNS blocklists (AdGuard "Filters > DNS blocklists"), by name or URL,
  // turned off during an unlock too (and back on after), e.g. a VPN/DoH
  // bypass list that would otherwise keep blocking. Comma-separated.
  unlockFilters: (process.env.UNLOCK_FILTERS || '').split(',').map((s) => s.trim()).filter(Boolean),
};

if (!cfg.adguardUser || !cfg.adguardPass) {
  console.error('ADGUARD_USER and ADGUARD_PASS must be set');
  process.exit(1);
}

// ── LAN-only access ─────────────────────────────────────────────────────────

const allowList = new net.BlockList();
for (const cidr of cfg.allowedNets) {
  const [addr, bits] = cidr.split('/');
  const type = net.isIPv6(addr) ? 'ipv6' : 'ipv4';
  if (!net.isIP(addr)) throw new Error(`ALLOWED_NETS: invalid address "${cidr}"`);
  allowList.addSubnet(addr, Number(bits ?? (type === 'ipv6' ? 128 : 32)), type);
}

function normalizeIp(ip) {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip || '');
  return m ? m[1] : ip || '';
}

function isAllowed(ip) {
  if (!net.isIP(ip)) return false;
  return allowList.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
}

// ── Time helpers (in the configured time zone) ──────────────────────────────

function dayKey(d = new Date()) {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: cfg.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}

function localClock(d, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((p) => [p.type, p.value]));
  return {
    weekday: parts.weekday.toLowerCase().slice(0, 3), // sun, mon, ...
    msOfDay: ((Number(parts.hour) * 60 + Number(parts.minute)) * 60 + Number(parts.second)) * 1000,
  };
}

function hhmm(ms) {
  const m = Math.floor(ms / 60000);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// AdGuard's schedule lists, per weekday, when service blocking is PAUSED.
// Returns "HH:MM" (end of the pause) when blocking is paused right now.
function scheduleFreeUntil(schedule, now = new Date()) {
  if (!schedule) return null;
  const tz = schedule.time_zone && schedule.time_zone !== 'Local' ? schedule.time_zone : cfg.timeZone;
  const { weekday, msOfDay } = localClock(now, tz);
  const day = schedule[weekday];
  if (!day || !(day.end > day.start)) return null;
  return msOfDay >= day.start && msOfDay < day.end ? hhmm(day.end) : null;
}

// ── State (persisted) ───────────────────────────────────────────────────────

// { day: 'YYYY-MM-DD', uses: [{ at, ip }], unlock: null | { at, until, ip, savedIds } }
let state = { day: dayKey(), uses: [], unlock: null };

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8'));
    state = { day: s.day || dayKey(), uses: Array.isArray(s.uses) ? s.uses : [], unlock: s.unlock || null };
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`state: could not read ${cfg.stateFile}: ${e.message}`);
  }
}

function saveState() {
  fs.mkdirSync(path.dirname(cfg.stateFile), { recursive: true });
  const tmp = `${cfg.stateFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, cfg.stateFile);
}

// The daily quota restarts at midnight (cfg.timeZone).
function rollDay() {
  const today = dayKey();
  if (state.day !== today) {
    state.day = today;
    state.uses = [];
    saveState();
  }
}

// ── AdGuard Home API ────────────────────────────────────────────────────────

const authHeader = 'Basic ' + Buffer.from(`${cfg.adguardUser}:${cfg.adguardPass}`).toString('base64');

async function adguard(method, p, body) {
  const res = await fetch(`${cfg.adguardUrl}/control${p}`, {
    method,
    headers: {
      Authorization: authHeader,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`AdGuard ${method} ${p}: HTTP ${res.status} ${text.trim()}`);
  return text ? JSON.parse(text) : null;
}

const getBlocked = () => adguard('GET', '/blocked_services/get'); // { ids, schedule }
const putBlocked = (ids, schedule) => adguard('PUT', '/blocked_services/update', { ids, schedule });

// The cfg.unlockFilters blocklists as AdGuard has them: [{ name, url, enabled }]
async function getUnlockFilters() {
  if (cfg.unlockFilters.length === 0) return [];
  const st = await adguard('GET', '/filtering/status');
  return (st.filters || []).filter((f) => cfg.unlockFilters.includes(f.name) || cfg.unlockFilters.includes(f.url));
}

const setFilterEnabled = (f, enabled) => adguard('POST', '/filtering/set_url', {
  url: f.url, whitelist: false, data: { name: f.name, url: f.url, enabled },
});

// id -> display name ("tiktok" -> "TikTok"), fetched once
let serviceNames = null;
async function getServiceNames() {
  if (serviceNames) return serviceNames;
  const all = await adguard('GET', '/blocked_services/all');
  serviceNames = Object.fromEntries((all.blocked_services || []).map((s) => [s.id, s.name]));
  return serviceNames;
}

// Creates or fixes cfg.dnsRewrite in AdGuard's DNS rewrites; retried until
// AdGuard answers (it may come up after this service on boot).
async function ensureDnsRewrite() {
  const [domain, answer] = cfg.dnsRewrite.split('=').map((s) => s.trim());
  if (!domain || !answer) throw new Error(`DNS_REWRITE must be "name=answer", got "${cfg.dnsRewrite}"`);
  const list = (await adguard('GET', '/rewrite/list')) || [];
  const cur = list.find((r) => r.domain === domain);
  if (cur && cur.answer === answer) return;
  if (cur) {
    await adguard('PUT', '/rewrite/update', { target: { domain, answer: cur.answer }, update: { domain, answer } });
    console.log(`dns rewrite: ${domain} ${cur.answer} -> ${answer}`);
  } else {
    await adguard('POST', '/rewrite/add', { domain, answer });
    console.log(`dns rewrite: ${domain} -> ${answer} (added)`);
  }
}

function keepDnsRewrite() {
  if (!cfg.dnsRewrite) return;
  ensureDnsRewrite().catch((e) => {
    console.error(`dns rewrite failed, retrying in 30 s: ${e.message}`);
    setTimeout(keepDnsRewrite, 30000).unref();
  });
}

// ── Serialized operations ───────────────────────────────────────────────────

let queue = Promise.resolve();
function serialized(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function unlock(ip) {
  return serialized(async () => {
    rollDay();
    await relockNowIfDue();
    if (state.unlock) throw new HttpError(409, 'Já está liberado.');
    if (state.uses.length >= cfg.unlocksPerDay) {
      throw new HttpError(429, 'As liberações de hoje acabaram. Renova à meia-noite.');
    }

    const [cur, filters] = await Promise.all([getBlocked(), getUnlockFilters()]);
    const ids = cur.ids || [];
    const savedFilters = filters.filter((f) => f.enabled).map((f) => ({ name: f.name, url: f.url }));
    if (ids.length === 0 && savedFilters.length === 0) throw new HttpError(409, 'Nada está bloqueado agora.');
    const free = scheduleFreeUntil(cur.schedule);
    if (free) throw new HttpError(409, `Já está liberado pelo horário até ${free}.`);

    const now = Date.now();
    state.unlock = { at: now, until: now + cfg.unlockMinutes * 60000, ip, savedIds: ids, savedFilters };
    state.uses.push({ at: now, ip });
    saveState(); // before touching AdGuard: a crash from here on is undone by relock()

    try {
      await putBlocked([], cur.schedule);
      for (const f of savedFilters) await setFilterEnabled(f, false);
    } catch (e) {
      // Undo whatever was applied: expire the unlock now and let the relock
      // loop put everything back (retrying until AdGuard accepts it).
      state.unlock.until = Date.now();
      state.uses.pop();
      saveState();
      throw e;
    }
    const was = [...ids, ...savedFilters.map((f) => f.name)];
    console.log(`unlock by ${ip} until ${new Date(state.unlock.until).toISOString()} (was: ${was.join(', ')})`);
  });
}

// Must run inside serialized().
async function relockNowIfDue() {
  if (!state.unlock || Date.now() < state.unlock.until) return;
  const saved = state.unlock.savedFilters || [];
  if (saved.length > 0) {
    // Only lists that still exist (one removed in the UI meanwhile is skipped).
    const present = new Set(((await adguard('GET', '/filtering/status')).filters || []).map((f) => f.url));
    for (const f of saved) if (present.has(f.url)) await setFilterEnabled(f, true);
  }
  const cur = await getBlocked();
  // Keep anything added in the AdGuard UI during the unlock.
  const ids = [...new Set([...(cur.ids || []), ...state.unlock.savedIds])];
  await putBlocked(ids, cur.schedule);
  state.unlock = null;
  saveState();
  console.log(`relocked: ${[...ids, ...saved.map((f) => f.name)].join(', ')}`);
}

function relockIfDue() {
  if (!state.unlock || Date.now() < state.unlock.until) return Promise.resolve();
  return serialized(relockNowIfDue);
}

let relockFailing = false;
setInterval(() => {
  relockIfDue().then(
    () => { relockFailing = false; },
    (e) => { if (!relockFailing) console.error(`relock failed, retrying: ${e.message}`); relockFailing = true; },
  );
}, 2000).unref();

async function status(ip) {
  rollDay();
  let ag = null;
  let filters = [];
  let adguardError = null;
  try {
    [ag, filters] = await Promise.all([getBlocked(), getUnlockFilters()]);
  } catch (e) {
    adguardError = 'Não consegui falar com o AdGuard.';
    console.error(e.message);
  }
  const ids = state.unlock ? state.unlock.savedIds : (ag?.ids || []);
  let names = {};
  try { names = await getServiceNames(); } catch { /* ids are shown instead */ }

  return {
    now: Date.now(),
    you: ip,
    unlockMinutes: cfg.unlockMinutes,
    unlocksPerDay: cfg.unlocksPerDay,
    remaining: Math.max(0, cfg.unlocksPerDay - state.uses.length),
    uses: state.uses.map((u) => ({ at: u.at, ip: u.ip })),
    unlockedUntil: state.unlock ? state.unlock.until : null,
    scheduleFreeUntil: !state.unlock && ag ? scheduleFreeUntil(ag.schedule) : null,
    services: [
      ...ids.map((id) => names[id] || id),
      ...(state.unlock ? state.unlock.savedFilters || [] : filters.filter((f) => f.enabled)).map((f) => f.name),
    ],
    adguardError,
  };
}

// ── HTTP ────────────────────────────────────────────────────────────────────

const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

function send(res, code, type, body) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}
const sendJson = (res, code, obj) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj));

const server = http.createServer(async (req, res) => {
  const ip = normalizeIp(req.socket.remoteAddress);
  if (!isAllowed(ip)) {
    send(res, 403, 'text/plain; charset=utf-8', 'Disponível só na rede de casa.\n');
    return;
  }
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      send(res, 200, 'text/html; charset=utf-8', indexHtml);
    } else if (req.method === 'GET' && url.pathname === '/api/status') {
      sendJson(res, 200, await status(ip));
    } else if (req.method === 'POST' && url.pathname === '/api/unlock') {
      // A JSON content type can't be sent cross-site without a CORS
      // preflight (which this server never answers), so other pages can't
      // spend the unlocks.
      if (!(req.headers['content-type'] || '').startsWith('application/json')) {
        throw new HttpError(415, 'Content-Type deve ser application/json.');
      }
      req.resume();
      await unlock(ip);
      sendJson(res, 200, await status(ip));
    } else {
      send(res, 404, 'text/plain; charset=utf-8', 'Não encontrado.\n');
    }
  } catch (e) {
    if (e instanceof HttpError) {
      sendJson(res, e.status, { error: e.message });
    } else {
      console.error(e);
      sendJson(res, 502, { error: 'Não consegui falar com o AdGuard. Tente de novo.' });
    }
  }
});

loadState();
rollDay();
relockIfDue().catch((e) => console.error(`relock on start failed, retrying: ${e.message}`));
keepDnsRewrite();

server.listen(cfg.port, cfg.host, () => {
  console.log(`listening on ${cfg.host}:${cfg.port}, AdGuard at ${cfg.adguardUrl}, ` +
    `${cfg.unlocksPerDay}x ${cfg.unlockMinutes} min/day, allowed: ${cfg.allowedNets.join(' ')}`);
});

// Nothing to flush: the state file is written synchronously on every change.
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
