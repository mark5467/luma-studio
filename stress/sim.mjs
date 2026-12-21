// Simulated world for stress-testing the Shagbark Lights Worker without touching anything real.
// Mocks: Cloudflare Workers runtime limits, D1 (real SQLite underneath), the Govee OpenAPI,
// the EliteDesk bridge reached over the tunnel, and 12 simulated H601A lights.
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export const WORKER_PATH = new URL('../worker/luma-govee-bridge.js', import.meta.url);
export const ORIGIN = 'https://mark5467.github.io';
export const TOKEN = 'a'.repeat(64);

// ---------- randomness and timing ----------
export function rng(seed) {
  let a = seed >>> 0;
  const r = () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  r.lognormal = (median, sigma = 0.5) => { const u = Math.max(1e-9, r()), v = r(); return median * Math.exp(sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)); };
  r.range = (a, b) => a + (b - a) * r();
  r.pick = arr => arr[Math.floor(r() * arr.length)];
  r.int = (a, b) => Math.floor(r.range(a, b + 1));
  return r;
}
export const sleep = (ms, signal) => new Promise((res, rej) => {
  if (signal?.aborted) return rej(signal.reason);
  const t = setTimeout(res, Math.max(0, ms));
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(signal.reason); }, { once: true });
});
const forever = signal => new Promise((_, rej) => { if (signal?.aborted) return rej(signal.reason); signal?.addEventListener('abort', () => rej(signal.reason), { once: true }); });

// ---------- Workers runtime: 6 open connections, subrequest cap, cancel on client disconnect ----------
export const als = new AsyncLocalStorage();
class Sem {
  constructor(n) { this.n = n; this.q = []; this.peak = 0; this.inUse = 0; }
  async acquire(signal) {
    if (this.inUse < this.n) { this.inUse++; this.peak = Math.max(this.peak, this.inUse); return; }
    await new Promise((res, rej) => {
      const item = { res };
      this.q.push(item);
      signal?.addEventListener('abort', () => { const i = this.q.indexOf(item); if (i >= 0) { this.q.splice(i, 1); rej(signal.reason); } }, { once: true });
    });
    this.inUse++; this.peak = Math.max(this.peak, this.inUse);
  }
  release() { this.inUse--; const n = this.q.shift(); if (n) n.res(); }
}
export function newInvocation(limits) {
  return { sem: new Sem(limits.connections ?? 6), subreq: 0, subreqLimit: limits.subrequests ?? 50, cancel: new AbortController(), queuedMs: 0 };
}
async function runtimeFetch(target, url, opts = {}) {
  const inv = als.getStore();
  if (!inv) return target(url, opts);
  inv.subreq++;
  if (inv.subreq > inv.subreqLimit) throw new Error('Too many subrequests.');
  const signal = opts.signal ? AbortSignal.any([opts.signal, inv.cancel.signal]) : inv.cancel.signal;
  const q0 = Date.now();
  await inv.sem.acquire(signal);
  inv.queuedMs += Date.now() - q0;
  try { return await target(url, { ...opts, signal }); } finally { inv.sem.release(); }
}

// ---------- the lights ----------
export class House {
  constructor(n = 12) {
    this.ids = Array.from({ length: n }, (_, i) => 'AA:BB:CC:DD:EE:' + String(10 + i) + ':60:1A');
    this.lights = new Map(this.ids.map(id => [id, { power: 0, brightness: 80, color: 0xffbc72, kelvin: 0, online: true }]));
    this.deliveries = { home: 0, cloud: 0 };
    this.history = []; // [t, id, instance, value, via]
  }
  apply(id, step, via) {
    const l = this.lights.get(id);
    if (!l || !l.online) return false;
    if (step.instance === 'powerSwitch') l.power = step.value;
    else if (step.instance === 'brightness') { l.brightness = step.value; }
    else if (step.instance === 'colorRgb') { l.color = step.value; l.kelvin = 0; l.power = 1; }
    else if (step.instance === 'colorTemperatureK') { l.kelvin = step.value; l.power = 1; }
    this.deliveries[via]++;
    this.history.push([Date.now(), id, step.instance, step.value, via]);
    return true;
  }
  matches(id, step) {
    const l = this.lights.get(id);
    if (step.instance === 'powerSwitch') return l.power === step.value;
    if (step.instance === 'brightness') return l.brightness === step.value;
    if (step.instance === 'colorRgb') return l.color === step.value && l.kelvin === 0;
    if (step.instance === 'colorTemperatureK') return l.kelvin === step.value;
    return false;
  }
}

// ---------- Govee OpenAPI mock ----------
// cfg: median (ms), sigma, hang (rate), hangApplied (chance a hung command still reached the light),
// http502, badJson, bodyError (code 400 in body), stall (headers then body never arrives),
// rateLimit (bool), perDeviceMin (10), accountDay (10000), inventoryFail, inventoryDrop [ids],
// offline [ids], offlineReply ('ok' = Govee says success, 'error'), down (all refused)
const CAPS = [
  { type: 'devices.capabilities.on_off', instance: 'powerSwitch' },
  { type: 'devices.capabilities.range', instance: 'brightness' },
  { type: 'devices.capabilities.color_setting', instance: 'colorRgb' },
  { type: 'devices.capabilities.color_setting', instance: 'colorTemperatureK' },
  { type: 'devices.capabilities.online', instance: 'online' },
];
export function makeGovee(house, cfg, r, stats) {
  const perDev = new Map(); let dayCount = 0;
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
  return async function goveeFetch(url, opts = {}) {
    const signal = opts.signal;
    if (String(url).includes('api.pushover.net')) { stats.alerts = (stats.alerts || 0) + 1; stats.alertText = String(opts.body); return new Response('{"status":1}', { status: 200 }); }
    stats.goveeCalls++;
    const path = String(url).split('/router/api/v1')[1] || '';
    const body = opts.body ? JSON.parse(opts.body) : null;
    const dev = body?.payload?.device;
    if (cfg.down) { await sleep(r.lognormal(40, 0.3), signal); throw new TypeError('fetch failed: connect ECONNREFUSED'); }
    if (cfg.rateLimit) {
      dayCount++;
      if (dayCount > (cfg.accountDay ?? 10000)) { await sleep(r.lognormal(cfg.median ?? 300, 0.3), signal); stats.govee429++; return json({ code: 429, message: 'Too many requests, daily limit' }, 429); }
      if (dev) {
        const now = Date.now(), q = perDev.get(dev) || [];
        while (q.length && q[0] < now - 60000) q.shift();
        q.push(now); perDev.set(dev, q);
        if (q.length > (cfg.perDeviceMin ?? 10)) { await sleep(r.lognormal(120, 0.3), signal); stats.govee429++; return json({ code: 429, message: 'Too many requests' }, 429); }
      }
    }
    const latency = r.lognormal(cfg.median ?? 300, cfg.sigma ?? 0.45);
    if (r() < (cfg.hang ?? 0)) {
      if (path === '/device/control' && r() < (cfg.hangApplied ?? 0.5)) setTimeout(() => house.apply(dev, body.payload.capability, 'cloud'), r.lognormal(900, 0.4));
      stats.goveeHangs++;
      return forever(signal);
    }
    if (r() < (cfg.http502 ?? 0)) { await sleep(latency, signal); return new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'content-type': 'text/html' } }); }
    if (path === '/user/devices') {
      await sleep(latency, signal);
      if (r() < (cfg.inventoryFail ?? 0)) return json({ code: 500, message: 'Internal error' }, 500);
      const drop = new Set(cfg.inventoryDrop || []);
      return json({ code: 200, message: 'success', data: house.ids.filter(id => !drop.has(id)).map((id, i) => ({ sku: 'H601A', device: id, deviceName: 'Light ' + (i + 1), type: 'devices.types.light', capabilities: CAPS })) });
    }
    if (!house.lights.has(dev)) { await sleep(latency, signal); return json({ code: 400, message: 'devices not exist' }, 400); }
    const light = house.lights.get(dev), offline = !light.online || (cfg.offline || []).includes(dev);
    if (path === '/device/control') {
      // The command reaches the light part-way through the round trip.
      const reach = latency * r.range(0.4, 0.8);
      let applied = false;
      const t = setTimeout(() => { if (!offline) applied = house.apply(dev, body.payload.capability, 'cloud'); }, reach);
      try { await sleep(latency, signal); } catch (e) { if (r() > 0.5) clearTimeout(t); throw e; } // aborted: maybe it got there, maybe not
      if (r() < (cfg.badJson ?? 0)) return new Response('{"code":200,"msg":', { status: 200 });
      if (r() < (cfg.bodyError ?? 0)) { clearTimeout(t); return json({ code: 400, msg: 'Parameter error' }); }
      if (offline && cfg.offlineReply === 'error') { clearTimeout(t); return json({ code: 400, msg: 'device offline' }); }
      if (r() < (cfg.stall ?? 0)) return new Response(new ReadableStream({ start(c) { signal?.addEventListener('abort', () => c.error(signal.reason), { once: true }); } }), { status: 200 });
      return json({ requestId: body.requestId, msg: 'success', code: 200, capability: { ...body.payload.capability, state: { status: 'success' } } });
    }
    if (path === '/device/state') {
      await sleep(latency, signal);
      if (r() < (cfg.badJson ?? 0)) return new Response('not json', { status: 200 });
      const caps = [{ type: 'devices.capabilities.online', instance: 'online', state: { value: !offline } }];
      if (!offline) caps.push({ type: 'devices.capabilities.on_off', instance: 'powerSwitch', state: { value: light.power } }, { type: 'devices.capabilities.range', instance: 'brightness', state: { value: light.brightness } });
      return json({ requestId: body.requestId, msg: 'success', code: 200, payload: { sku: 'H601A', device: dev, capabilities: caps } });
    }
    await sleep(latency, signal);
    return json({ code: 404, message: 'not found' }, 404);
  };
}

// ---------- EliteDesk bridge mock (as the Worker sees it through the tunnel) ----------
// cfg: mode 'up'|'down'|'refused'|'html502'|'unauth'|'mqttDown'|'badJson'|'resetAfterSend'|'none',
// rtt (median ms round trip over the tunnel), rttSigma, ackLoss, deliverLoss, statusLoss,
// knownIds (bridge inventory; default all), flap (chance per call the MQTT link is down)
export function makeBridge(house, cfg, r, stats) {
  const cache = new Map(); // bridge's last state per light
  const known = new Set(cfg.knownIds || house.ids);
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
  return {
    async fetch(url, opts = {}) {
      const signal = opts.signal; stats.bridgeCalls++;
      const path = new URL(url).pathname, body = opts.body ? JSON.parse(opts.body) : null;
      const half = () => r.lognormal((cfg.rtt ?? 60) / 2, cfg.rttSigma ?? 0.4);
      if (cfg.mode === 'down') { await sleep(r.lognormal(30, 0.3), signal); throw new Error('Network connection lost.'); }
      if (cfg.mode === 'refused') { await sleep(half(), signal); throw new Error('connect ECONNREFUSED 127.0.0.1:8056'); }
      if (cfg.mode === 'hang') return forever(signal);
      await sleep(half(), signal);
      if (cfg.mode === 'html502') return new Response('<!DOCTYPE html><title>Bad gateway | Cloudflare</title>', { status: 502, headers: { 'content-type': 'text/html' } });
      if (cfg.mode === 'unauth') return json({ error: 'Unauthorized' }, 401);
      if (cfg.mode === 'mqttDown' || r() < (cfg.flap ?? 0)) return json({ error: 'Govee app channel not connected' }, 503);
      if (path === '/health') { await sleep(half(), signal); return json({ ok: true, mqtt: true, devices: known.size }); }
      if (path === '/batch') {
        const cmds = body.commands;
        if (cfg.oldBridge && cmds.some(c => !known.has(c.device))) { await sleep(half(), signal); return json({ error: 'Invalid or unknown batch' }, 400); }
        const t0 = Date.now(), acks = [], unknown = cmds.filter(c => !known.has(c.device));
        for (const c of cmds.filter(c => known.has(c.device))) {
          const light = house.lights.get(c.device);
          const delivered = light.online && r() >= (cfg.deliverLoss ?? 0.01);
          const at = r.lognormal(150, 0.5);
          if (delivered) setTimeout(() => { for (const s of c.steps) house.apply(c.device, s, 'home'); }, at);
          const ackAt = at + r.lognormal(60, 0.5);
          const acked = delivered && r() >= (cfg.ackLoss ?? 0.02) && ackAt < 1500;
          acks.push({ c, delivered, acked, ackAt });
          // Bridge resends once after 4 s when there was no ack.
          if (!acked && light.online && r() >= (cfg.deliverLoss ?? 0.01)) setTimeout(() => { for (const s of c.steps) house.apply(c.device, s, 'home'); stats.bridgeResends++; }, 4000 + at);
        }
        const waitUntil = acks.every(a => a.acked) ? Math.max(...acks.map(a => a.ackAt)) : 1500;
        if (cfg.mode === 'resetAfterSend') { await sleep(Math.min(waitUntil, 300), signal); throw new Error('Network connection lost.'); }
        await sleep(waitUntil, signal);
        await sleep(half(), signal);
        if (cfg.mode === 'badJson') return new Response('{"ok":true,"results":{', { status: 200 });
        return json({ ok: !unknown.length, via: 'app-channel', results: Object.fromEntries([...acks.map(a => [a.c.device, { ok: true, steps: a.c.steps.length, acked: a.acked, ms: Date.now() - t0 }]), ...unknown.map(c => [c.device, { ok: false, steps: 0, acked: false, error: 'Unknown fixture', ms: 0 }])]) });
      }
      if (path === '/status') {
        const ids = body.devices;
        if (cfg.oldBridge && ids.some(id => !known.has(id))) { await sleep(half(), signal); return json({ error: 'Provide 1-12 known device IDs' }, 400); }
        const t0 = Date.now(), out = {};
        let slowest = 0;
        for (const id of ids.filter(id => known.has(id))) {
          const light = house.lights.get(id);
          const answers = light.online && r() >= (cfg.statusLoss ?? 0.02);
          const at = r.lognormal(200, 0.5);
          if (answers && at < 1500) { cache.set(id, { power: light.power === 1, brightness: light.brightness, at: t0 }); slowest = Math.max(slowest, at); }
        }
        await sleep(ids.filter(id => known.has(id)).every(id => cache.get(id)?.at === t0) ? slowest : 1500, signal);
        for (const id of ids) {
          if (!known.has(id)) { out[id] = { online: null, power: null, brightness: null }; continue; }
          const st = cache.get(id);
          // Real bridge: anything heard in the last 5 min counts as online; otherwise the inventory flag.
          const fresh = st && st.at >= t0 - 300000;
          const online = fresh ? true : (st ? true : null);
          out[id] = { online, power: online ? st?.power ?? null : null, brightness: online ? st?.brightness ?? null : null };
        }
        await sleep(half(), signal);
        if (cfg.mode === 'badJson') return new Response('{"states":', { status: 200 });
        return json({ states: out, via: 'app-channel' });
      }
      return json({ error: 'Not found' }, 404);
    },
  };
}

// ---------- D1 mock: real SQLite with D1-like latency and failures ----------
// cfg: median (ms), sigma, error (rate), slow (rate of 1-3 s spikes), down
export class FakeD1 {
  constructor(cfg, r, stats) {
    this.cfg = cfg; this.r = r; this.stats = stats;
    this.db = new DatabaseSync(':memory:');
    this.db.exec(`CREATE TABLE household_settings(id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT);
      CREATE TABLE household_sessions(id TEXT PRIMARY KEY, token_hash TEXT UNIQUE, created_at INTEGER, expires_at INTEGER, last_used_at INTEGER);`);
  }
  async _gate() {
    const { cfg, r } = this; this.stats.d1Calls++;
    let ms = r.lognormal(cfg.median ?? 18, cfg.sigma ?? 0.5);
    if (r() < (cfg.slow ?? 0)) ms += r.range(1000, 3000);
    await sleep(ms);
    if (cfg.down || r() < (cfg.error ?? 0)) { this.stats.d1Errors++; throw new Error('D1_ERROR: Network connection lost.'); }
  }
  prepare(sql) {
    const self = this;
    const mk = args => ({
      bind: (...a) => mk(a),
      async first() { await self._gate(); const row = self.db.prepare(sql).get(...args); return row ? { ...row } : null; },
      async all() { await self._gate(); return { results: self.db.prepare(sql).all(...args).map(x => ({ ...x })), success: true }; },
      async run() { await self._gate(); const res = self.db.prepare(sql).run(...args); return { success: true, meta: { changes: Number(res.changes) } }; },
    });
    return mk([]);
  }
  // direct access for test setup (no latency)
  get(id) { const row = this.db.prepare('SELECT data FROM household_settings WHERE id=?').get(id); return row ? JSON.parse(row.data) : null; }
  put(id, obj) { this.db.prepare('INSERT INTO household_settings(id,data,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(id, JSON.stringify(obj)); }
}

// ---------- assembling a world ----------
let isoSeq = 0;
export async function loadWorker() { return (await import(WORKER_PATH.href + '?iso=' + (++isoSeq))).default; }

export function makeWorld(spec, seed) {
  const r = rng(seed);
  const stats = { goveeCalls: 0, govee429: 0, goveeHangs: 0, bridgeCalls: 0, bridgeResends: 0, d1Calls: 0, d1Errors: 0 };
  const house = new House(12);
  for (const id of spec.offlineLights || []) house.lights.get(house.ids[id]).online = false;
  const govCfg = { ...spec.govee }; if (spec.govee?.inventoryDropIdx) govCfg.inventoryDrop = spec.govee.inventoryDropIdx.map(i => house.ids[i]);
  const brCfg = { ...spec.bridge }; if (spec.bridge?.knownIdx) brCfg.knownIds = spec.bridge.knownIdx.map(i => house.ids[i]);
  const govee = makeGovee(house, govCfg, r, stats);
  globalThis.fetch = (url, opts) => runtimeFetch(govee, url, opts);
  const d1 = new FakeD1(spec.d1 || {}, r, stats);
  const env = { GOVEE_API_KEY: 'test-key', LUMA_ACCESS_TOKEN: 'z'.repeat(64), HOUSEHOLD_PASSWORD: 'correct horse', DB: d1, PUSHOVER_TOKEN: 'pt', PUSHOVER_USER: 'pu' };
  if (spec.bridge?.mode !== 'none') {
    const br = makeBridge(house, brCfg, r, stats);
    env.LOCAL_BRIDGE = { fetch: (url, opts) => runtimeFetch(br.fetch, url, opts) };
    env.BRIDGE_TOKEN = 'b'.repeat(64) + (spec.bridge?.tokenNewline ? '\n' : '');
  }
  return { r, stats, house, d1, env, govCfg, brCfg, limits: spec.limits || {} };
}

// Call the Worker the way the phone does; the phone gives up after clientTimeout ms and Cloudflare
// then cancels the request (pending subrequests are dropped).
export async function invoke(world, worker, path, { method = 'POST', body, token = TOKEN, clientTimeout = 26000, origin = ORIGIN } = {}) {
  const inv = newInvocation(world.limits);
  const ctx = { waits: [], waitUntil(p) { this.waits.push(p); } };
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (origin) headers.Origin = origin;
  const req = new Request('https://luma-govee-bridge.test' + path, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
  const t0 = Date.now();
  const p = als.run(inv, async () => {
    try {
      const res = await worker.fetch(req, world.env, ctx);
      const text = await res.text();
      let data = null; try { data = JSON.parse(text); } catch {}
      return { status: res.status, data, text, cors: res.headers.get('Access-Control-Allow-Origin') };
    } catch (e) {
      return { status: 500, thrown: String(e?.stack || e), data: null, text: 'Worker threw exception (Cloudflare error 1101 page, no CORS header)' };
    }
  });
  let timer;
  const timeout = new Promise(res => { timer = setTimeout(() => res({ clientTimeout: true }), clientTimeout); });
  const first = await Promise.race([p, timeout]);
  clearTimeout(timer);
  const ms = Date.now() - t0;
  if (first.clientTimeout) {
    inv.cancel.abort(Object.assign(new Error('The client disconnected'), { name: 'AbortError' }));
    const late = await p.catch(e => ({ status: 0, thrown: String(e) }));
    await Promise.allSettled(ctx.waits);
    return { ...late, ms, clientTimedOut: true, subreq: inv.subreq, peakConn: inv.sem.peak, queuedMs: inv.queuedMs };
  }
  // waitUntil work keeps running (up to 30 s) after the reply; let it finish.
  const w = Promise.allSettled(ctx.waits);
  await Promise.race([w, sleep(30000)]);
  return { ...first, ms, subreq: inv.subreq, peakConn: inv.sem.peak, queuedMs: inv.queuedMs };
}

export async function cron(world, worker, scheduledTime) {
  const inv = newInvocation(world.limits);
  const ctx = { waits: [], waitUntil(p) { this.waits.push(p); } };
  return als.run(inv, async () => {
    const t0 = Date.now();
    try { await worker.scheduled({ scheduledTime: scheduledTime.getTime(), cron: '*/5 * * * *' }, world.env, ctx); }
    catch (e) { return { thrown: String(e) }; }
    const results = await Promise.allSettled(ctx.waits);
    return { ms: Date.now() - t0, subreq: inv.subreq, results: results.map(x => x.status === 'fulfilled' ? (x.value || []).map?.(y => y.status + (y.reason ? ':' + y.reason?.message : '')) : 'rejected') };
  });
}

// Pull the Worker's own sunrise/sunset maths out of its source so the tests check the real thing.
export function sunFns() {
  const src = readFileSync(WORKER_PATH, 'utf8');
  const pick = name => { const i = src.indexOf('function ' + name + '('); let d = 0, j = src.indexOf('{', i); for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; } return src.slice(i, j + 1) + '\n'; };
  const consts = src.match(/const SUN_LAT=[^\n]*\n/)[0];
  return new Function(consts + pick('localDate') + pick('sunUTC') + 'return {localDate,sunUTC,SUN_OFFSET_MIN};')();
}
