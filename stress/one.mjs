// Runs one stress scenario in its own process and prints one JSON line with the results.
setInterval(() => {}, 1000); // AbortSignal.timeout timers do not keep Node alive
// usage: node --experimental-sqlite one.mjs '<json spec>'
import { makeWorld, loadWorker, invoke, cron, sleep, sunFns, TOKEN } from './sim.mjs';
import { createHash } from 'node:crypto';

console.log = () => {};
const spec = JSON.parse(process.argv[2]);
const seed = spec.seed ?? 1;
const sha = s => createHash('sha256').update(s).digest('hex');
const PALETTE = [0xffffff, 0xffbc72, 0xff0000, 0xff1a6e, 0x8a1aff, 0x1a2cff, 0x00a8ff, 0x00ff00, 0x14ff3c, 0xffc800];

const out = { name: spec.name, kind: spec.kind || 'mix', seed, spec, actions: 0, good: 0, verdicts: {}, lights: { good: 0, falseOk: 0, falseFail: 0, trueFail: 0 }, lat: [], timeouts: 0, http: {}, thrown: [], errors: {}, maxSubreq: 0, peakConn: 0, notes: [] };
const bump = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };

function setupSession(world) {
  const now = Math.floor(Date.now() / 1000);
  world.d1.db.prepare('INSERT INTO household_sessions VALUES(?,?,?,?,?)').run('s1', sha(TOKEN), now, now + 86400 * 90, now);
}

// ---------- the phone's actions ----------
function cmdFor(world, idxs, kind) {
  const { house, r } = world;
  return idxs.map(i => {
    const id = house.ids[i], l = house.lights.get(id);
    if (kind === 'power') return { device: id, steps: [{ instance: 'powerSwitch', value: l.power ? 0 : 1 }] };
    if (kind === 'brightness') { let b; do b = r.int(1, 100); while (b === l.brightness); return { device: id, steps: [{ instance: 'brightness', value: b }] }; }
    if (kind === 'color') { let c; do c = r.pick(PALETTE); while (c === l.color && l.kelvin === 0); return { device: id, steps: [{ instance: 'colorRgb', value: c }] }; }
    // scene
    if (r() < 0.3 && l.power) return { device: id, steps: [{ instance: 'powerSwitch', value: 0 }] };
    let b; do b = r.int(5, 100); while (b === l.brightness);
    const last = r() < 0.3 ? { instance: 'colorTemperatureK', value: r.pick([2700, 3000, 4000, 5000].filter(k => k !== l.kelvin)) } : { instance: 'colorRgb', value: r.pick(PALETTE.filter(c => c !== l.color)) };
    return { device: id, steps: [{ instance: 'powerSwitch', value: 1 }, { instance: 'brightness', value: b }, last] };
  });
}
const ROOMS = { one: () => [Math.floor(Math.random() * 12)], kitchen: () => [0, 1, 2, 3, 4, 5], living: () => [6, 7, 8, 9, 10, 11], all: () => [...Array(12).keys()] };
const MIX = spec.mix || [['one', 'power', 25], ['kitchen', 'power', 12], ['living', 'power', 8], ['all', 'power', 12], ['all', 'scene', 20], ['kitchen', 'brightness', 8], ['one', 'color', 5], ['status', '', 10]];

function judge(world, commands, res) {
  const reqOk = !res.clientTimedOut && res.status === 200 && res.data && typeof res.data === 'object';
  let allGood = reqOk;
  const per = {};
  for (const c of commands) {
    const truth = c.steps.every(s => world.house.matches(c.device, s));
    const said = reqOk && res.data.results?.[c.device]?.ok === true;
    const cls = said && truth ? 'good' : said ? 'falseOk' : truth ? 'falseFail' : 'trueFail';
    out.lights[cls]++; per[c.device] = cls;
    if (cls !== 'good') allGood = false;
  }
  return { reqOk, allGood, per };
}

function recordReq(res, label) {
  out.lat.push(res.ms); out.maxSubreq = Math.max(out.maxSubreq, res.subreq || 0); out.peakConn = Math.max(out.peakConn, res.peakConn || 0);
  if (res.clientTimedOut) out.timeouts++;
  bump(out.http, String(res.clientTimedOut ? 'phone-timeout' : res.status));
  if (res.thrown && out.thrown.length < 5) out.thrown.push(label + ': ' + res.thrown.split('\n').slice(0, 3).join(' | '));
  const err = res.data?.error; if (err) bump(out.errors, label + ': ' + String(err).replace(/[0-9a-f-]{36}/g, '<id>').slice(0, 90));
  if (res.data?.results) for (const v of Object.values(res.data.results)) if (v.error) bump(out.errors, label + ' light: ' + String(v.error).slice(0, 90)); else if (v.confirmed === false) bump(out.errors, label + ' light: sent home, unconfirmed, reported OK');
}

async function doAction(world, worker, room, kind) {
  const getWorker = spec.cold ? await loadWorker() : worker;
  if (room === 'status') {
    const ids = world.house.ids;
    const res = await invoke(world, getWorker, '/status', { body: { devices: ids } });
    recordReq(res, 'status'); out.actions++;
    let wrong = 0, unknown = 0;
    if (res.status === 200 && !res.clientTimedOut) for (const id of ids) {
      const st = res.data.states[id], l = world.house.lights.get(id);
      if (st?.online !== true || st.power === null) unknown++; else if (st.power !== (l.power === 1)) wrong++;
    }
    const v = res.status !== 200 || res.clientTimedOut ? 'status-failed' : wrong ? 'status-wrong' : unknown ? 'status-partial' : 'good';
    bump(out.verdicts, v); if (v === 'good') out.good++;
    return;
  }
  const idxs = ROOMS[room]();
  const commands = cmdFor(world, idxs, kind);
  const useControl = spec.classic && commands.length === 1 && commands[0].steps.length === 1;
  const res = useControl
    ? await invoke(world, getWorker, '/control', { body: { device: commands[0].device, ...commands[0].steps[0] }, clientTimeout: 15000 })
    : await invoke(world, getWorker, '/batch', { body: { commands, keepTracking: false } });
  if (useControl && res.status === 200) res.data = { results: { [commands[0].device]: { ok: res.data?.ok === true } } };
  recordReq(res, useControl ? 'control' : 'batch');
  out.actions++;
  await sleep(spec.settleMs ?? 5000); // resends and late cloud deliveries land
  const j = judge(world, commands, res);
  const v = j.allGood ? 'good' : !j.reqOk ? (res.clientTimedOut ? 'phone-timeout' : 'request-failed') : Object.values(j.per).includes('falseOk') ? 'said-ok-but-light-wrong' : Object.values(j.per).includes('falseFail') ? 'said-failed-but-light-changed' : 'some-lights-failed';
  bump(out.verdicts, v); if (j.allGood) out.good++;
}

async function mix(world, worker) {
  const total = MIX.reduce((a, m) => a + m[2], 0), end = Date.now() + spec.durationMs;
  while (Date.now() < end) {
    let x = world.r() * total, m;
    for (m of MIX) { x -= m[2]; if (x <= 0) break; }
    await doAction(world, worker, m[0], m[1]);
    await sleep(world.r.range(200, 1500));
  }
}

// Two phones acting at once on overlapping lights.
async function twoPhones(world, worker) {
  const end = Date.now() + spec.durationMs;
  while (Date.now() < end) {
    const a = cmdFor(world, ROOMS.all(), 'scene'), b = cmdFor(world, ROOMS.kitchen(), 'power');
    const [ra, rb] = await Promise.all([invoke(world, worker, '/batch', { body: { commands: a } }), sleep(world.r.range(0, 800)).then(() => invoke(world, worker, '/batch', { body: { commands: b } }))]);
    recordReq(ra, 'batch'); recordReq(rb, 'batch'); out.actions += 2;
    await sleep(5000);
    // Phone B's command was sent last for the kitchen, so the kitchen should match it.
    const kitchenOk = b.every(c => c.steps.every(s => world.house.matches(c.device, s)));
    const v = ra.status === 200 && rb.status === 200 && !ra.clientTimedOut && !rb.clientTimedOut ? (kitchenOk ? 'good' : 'kitchen-not-last-command') : 'request-failed';
    bump(out.verdicts, v); if (v === 'good') out.good++;
  }
}

// Brightness slider dragged repeatedly: the app sends one batch after another.
async function sliderSpam(world, worker) {
  const end = Date.now() + spec.durationMs;
  while (Date.now() < end) {
    for (let k = 0; k < 8; k++) {
      const c = cmdFor(world, ROOMS.kitchen(), 'brightness');
      const res = await invoke(world, worker, '/batch', { body: { commands: c } });
      recordReq(res, 'batch'); out.actions++;
      await sleep(1500);
      const j = judge(world, c, res);
      const v = j.allGood ? 'good' : !j.reqOk ? 'request-failed' : 'some-lights-failed';
      bump(out.verdicts, v); if (j.allGood) out.good++;
    }
    await sleep(20000);
  }
}

// A phone still paired to a light id that no longer exists (light re-added in the Govee app).
async function stalePairing(world, worker) {
  const end = Date.now() + spec.durationMs;
  while (Date.now() < end) {
    const c = cmdFor(world, ROOMS.all(), 'power');
    c[11] = { device: 'AA:BB:CC:DD:EE:99:60:1A', steps: [{ instance: 'powerSwitch', value: 1 }] };
    const real = c.slice(0, 11);
    const res = await invoke(world, worker, '/batch', { body: { commands: c } });
    recordReq(res, 'batch'); out.actions++;
    await sleep(5000);
    const changed = real.filter(x => x.steps.every(s => world.house.matches(x.device, s))).length;
    const v = res.status === 200 ? 'good' : `HTTP ${res.status} "${res.data?.error}" but ${changed}/11 real lights changed`;
    bump(out.verdicts, v); if (v === 'good') out.good++;
    await sleep(2000);
  }
}

// ---------- automations ----------
const SUN = sunFns();
function dayTarget(day, rising, offsetMin) { return SUN.sunUTC(day, rising) + offsetMin * 60000; }
// Simulated cron slots around the target: Cloudflare runs */5 on the 5-minute marks, sometimes late or skipped.
function cronSlots(target, world) {
  const first = Math.ceil(target / 300000) * 300000, slots = [];
  for (let t = first - 300000; t <= target + (spec.windowMin ?? 70) * 60000; t += 300000) {
    if (world.r() < (spec.cronSkip ?? 0)) continue;
    slots.push(new Date(t + (spec.cronLateMs ? world.r() * spec.cronLateMs : 0)));
  }
  return slots;
}
// spec.outageMin: home bridge and Govee are both unreachable for the first N minutes after the event.
let saved = null;
function outage(slot, target) {
  if (!spec.outageMin) return;
  const w = globalThis.__world;
  saved ??= { down: w.govCfg.down, mode: w.brCfg.mode };
  const inOutage = slot.getTime?.() < target + spec.outageMin * 60000;
  w.govCfg.down = inOutage ? true : saved.down; w.brCfg.mode = inOutage ? 'down' : saved.mode;
}
async function sunrise(world, worker) {
  const end = Date.now() + spec.durationMs;
  let day = new Date('2027-01-10T12:00:00Z');
  while (Date.now() < end) {
    const d = SUN.localDate(day), target = dayTarget(d, true, SUN.SUN_OFFSET_MIN);
    const tracked = world.house.ids.slice(0, 6);
    for (const id of tracked) world.house.lights.get(id).power = 1;
    world.d1.put('night_sunrise_v1', { enabled: true, active: { at: new Date(target - 8 * 3600000).toISOString(), devices: tracked }, lastRun: null });
    const slots = cronSlots(target, world);
    // Overlapping cron runs (Cloudflare can deliver the same tick twice) are run together.
    for (const s of slots) { outage(s, target); await Promise.all([cron(world, worker, s), ...(spec.dupCron ? [cron(world, worker, s)] : [])]); }
    outage(Infinity, 0);
    await sleep(5000);
    const st = world.d1.get('night_sunrise_v1');
    const off = tracked.filter(id => world.house.lights.get(id).power === 0).length;
    const alerted = (world.stats.alerts || 0) > (world.__alerts || 0); world.__alerts = world.stats.alerts || 0;
    const v = off === 6 ? 'good' : `${6 - off}/6 lights left ON at sunrise, ${alerted ? 'alert sent' : 'NO ALERT'} (attempts=${st?.lastResult?.attempts ?? 'none'})`;
    out.actions++; bump(out.verdicts, v); if (off === 6) out.good++;
    day = new Date(day.getTime() + 86400000);
  }
}
async function sunset(world, worker) {
  const end = Date.now() + spec.durationMs;
  let day = new Date('2027-01-10T18:00:00Z');
  const lights = world.house.ids.slice(6, 12);
  world.d1.put('sunset_on_v1', { enabled: true, offsetMinutes: 0, sceneName: 'Night Light', commands: lights.map(id => ({ device: id, steps: [{ instance: 'powerSwitch', value: 1 }, { instance: 'brightness', value: 20 }, { instance: 'colorRgb', value: 0xffbc72 }] })), lastRun: null, lastResult: null });
  while (Date.now() < end) {
    const d = SUN.localDate(day), target = dayTarget(d, false, 0);
    for (const id of lights) world.house.lights.get(id).power = 0;
    for (const s of cronSlots(target, world)) { outage(s, target); await Promise.all([cron(world, worker, s), ...(spec.dupCron ? [cron(world, worker, s)] : [])]); }
    outage(Infinity, 0);
    await sleep(5000);
    const on = lights.filter(id => world.house.lights.get(id).power === 1).length;
    const auto = world.d1.get('night_sunrise_v1');
    const tracked = auto?.active?.devices?.length || 0;
    const alerted = (world.stats.alerts || 0) > (world.__alerts || 0); world.__alerts = world.stats.alerts || 0;
    const v = on === 6 && tracked === 6 ? 'good' : `${on}/6 came ON at sunset, ${tracked} tracked for sunrise, ${alerted ? 'alert sent' : 'NO ALERT'}`;
    out.actions++; bump(out.verdicts, v); if (v === 'good') out.good++;
    day = new Date(day.getTime() + 86400000);
  }
}
// Read-modify-write races on the sunrise record.
async function raceToggle(world, worker) {
  const end = Date.now() + spec.durationMs;
  while (Date.now() < end) {
    const tracked = world.house.ids.slice(0, 6);
    world.d1.put('night_sunrise_v1', { enabled: true, active: { at: new Date().toISOString(), devices: tracked }, lastRun: null });
    // Jacquie taps a tracked light while Mark turns sunrise shutoff OFF a moment later.
    const tap = invoke(world, worker, '/batch', { body: { commands: [{ device: tracked[0], steps: [{ instance: 'brightness', value: world.r.int(1, 100) }] }] } });
    await sleep(world.r.range(0, 3000));
    const toggle = await invoke(world, worker, '/automation/sunrise', { method: 'PUT', body: { enabled: false } });
    await tap;
    const st = world.d1.get('night_sunrise_v1');
    const v = toggle.status !== 200 ? 'toggle-failed' : st.enabled === false ? 'good' : 'sunrise shutoff turned itself back ON (lost update)';
    out.actions++; bump(out.verdicts, v); if (v === 'good') out.good++;
  }
}
async function raceSunriseTap(world, worker) {
  const end = Date.now() + spec.durationMs;
  let day = new Date('2027-02-01T12:00:00Z');
  while (Date.now() < end) {
    const d = SUN.localDate(day), target = dayTarget(d, true, SUN.SUN_OFFSET_MIN);
    const tracked = world.house.ids.slice(0, 6);
    for (const id of tracked) world.house.lights.get(id).power = 1;
    world.d1.put('night_sunrise_v1', { enabled: true, active: { at: new Date(target - 8 * 3600000).toISOString(), devices: tracked }, lastRun: null });
    // Someone taps light 2 (tracked) right as the sunrise run starts.
    const tapCmd = [{ device: tracked[1], steps: [{ instance: 'brightness', value: world.r.int(1, 100) }] }];
    await Promise.all([cron(world, worker, new Date(Math.ceil(target / 300000) * 300000)), sleep(world.r.range(0, 300)).then(() => invoke(world, worker, '/batch', { body: { commands: tapCmd } }))]);
    await sleep(3000);
    const st = world.d1.get('night_sunrise_v1');
    const v = st.lastRun === d && st.active === null && st.lastResult ? 'good' : `sunrise record clobbered: lastRun=${st.lastRun === d ? 'today' : st.lastRun} active=${st.active ? st.active.devices.length : 'null'} lastResult=${st.lastResult ? 'kept' : 'LOST'}`;
    out.actions++; bump(out.verdicts, v); if (v === 'good') out.good++;
    day = new Date(day.getTime() + 86400000);
  }
}
async function scenesConflict(world, worker) {
  const end = Date.now() + spec.durationMs;
  const scene = name => ({ name, lights: Array.from({ length: 12 }, () => ({ color: '#ffbc72', brightness: 50, power: 1, kelvin: 3000, mode: 'color' })) });
  while (Date.now() < end) {
    const cur = (await invoke(world, worker, '/scenes', { method: 'GET' })).data.version;
    const [a, b] = await Promise.all([invoke(world, worker, '/scenes', { method: 'PUT', body: { version: cur, scenes: [scene('A' + cur)] } }), invoke(world, worker, '/scenes', { method: 'PUT', body: { version: cur, scenes: [scene('B' + cur)] } })]);
    const codes = [a.status, b.status].sort().join('+');
    const v = codes === '200+409' ? 'good' : 'scene save codes ' + codes;
    out.actions++; bump(out.verdicts, v); if (v === 'good') out.good++;
  }
}
async function loginLockout(world, worker) {
  // A stranger who found the Worker URL sends 10 wrong passwords; then Jacquie signs in on a new phone.
  for (let k = 0; k < 10; k++) await invoke(world, worker, '/auth/login', { body: { password: 'guess' + k }, token: '', origin: null });
  const j = await invoke(world, worker, '/auth/login', { body: { password: 'correct horse' }, token: '' });
  const v1 = j.status === 200 ? 'good' : `Household password refused (${j.status} "${j.data?.error}") after a stranger's 10 bad tries`;
  out.actions++; bump(out.verdicts, v1); if (v1 === 'good') out.good++;
  // 30 wrong passwords at once: how many does the limiter count?
  const st0 = world.d1.get('_login_limiter');
  world.d1.put('_login_limiter', { window: Math.floor(Date.now() / 1000), failures: 0 });
  const rs = await Promise.all(Array.from({ length: 30 }, (_, k) => invoke(world, worker, '/auth/login', { body: { password: 'x' + k }, token: '', origin: null })));
  const counted = world.d1.get('_login_limiter').failures, refused401 = rs.filter(x => x.status === 401).length;
  const v2 = refused401 <= 10 ? 'good' : `30 parallel guesses: ${refused401} checked against the password (limit 10), limiter counted ${counted}`;
  out.actions++; bump(out.verdicts, v2); if (v2 === 'good') out.good++;
  void st0;
}
// Garbage in: every endpoint must answer with JSON and a sensible code, never crash the Worker.
async function fuzz(world, worker) {
  const end = Date.now() + spec.durationMs, r = world.r;
  const junk = () => r.pick([null, 0, -1, 1.5, 1e309, 'x', '', [], {}, true, 'A'.repeat(300), [1, 2], { a: 1 }, NaN, '\u0000', '🙂', 16777216, 101, 2000, 9001]);
  const anyStep = () => r() < 0.5 ? { instance: r.pick(['powerSwitch', 'brightness', 'colorRgb', 'colorTemperatureK']), value: r.pick([0, 1, 50, 100, 101, 2000, 9000, 16777215, 16777216, -1, 1.5, '1']) } : junk();
  const bodies = {
    '/batch': () => r.pick([{ commands: Array.from({ length: r.int(0, 14) }, () => ({ device: r() < 0.8 ? r.pick(world.house.ids) : junk(), steps: r() < 0.8 ? Array.from({ length: r.int(0, 5) }, anyStep) : junk() })) }, junk(), { commands: junk() }]),
    '/status': () => r.pick([{ devices: Array.from({ length: r.int(0, 14) }, () => r() < 0.8 ? r.pick(world.house.ids) : junk()) }, junk()]),
    '/control': () => ({ device: r() < 0.8 ? r.pick(world.house.ids) : junk(), ...anyStep() }),
    '/scenes': () => r.pick([{ version: junk(), scenes: junk() }, { version: 0, scenes: [{ name: junk(), lights: junk() }] }, junk()]),
    '/settings': () => r.pick([junk(), { a: 'x'.repeat(r.int(1, 250000)) }]),
    '/automation/sunset': () => ({ enabled: r() < 0.5, offsetMinutes: r.pick([0, 91, -91, 1.5, '0']), sceneName: junk(), commands: junk() }),
    '/automation/sunrise': () => ({ enabled: junk() }),
    '/automation/night-activated': () => ({ devices: r() < 0.5 ? world.house.ids.slice(0, r.int(0, 13)) : junk() }),
    '/auth/login': () => ({ password: junk() }),
  };
  while (Date.now() < end) {
    const path = r.pick(Object.keys(bodies));
    const method = ['/scenes', '/settings', '/automation/sunset', '/automation/sunrise'].includes(path) ? r.pick(['PUT', 'GET']) : 'POST';
    let body = bodies[path](); if (r() < 0.1) body = '{"broken":';
    const res = await invoke(world, worker, path, { method, body: method === 'GET' ? undefined : (body === undefined ? 'null' : body), token: r() < 0.95 ? TOKEN : r.pick(['', 'Bearer', 'x'.repeat(64), TOKEN.toUpperCase()]) });
    out.actions++;
    const okCodes = [200, 400, 401, 404, 409, 413, 429];
    const v = res.thrown ? 'WORKER CRASHED (1101): ' + res.thrown.split('\n')[0].slice(0, 120) : res.data === null ? 'non-JSON reply ' + res.status : okCodes.includes(res.status) ? 'good' : `HTTP ${res.status} on ${path}: ${String(res.data?.error).slice(0, 80)}`;
    bump(out.verdicts, v); if (v === 'good') out.good++;
  }
}

const KINDS = { mix, twoPhones, sliderSpam, stalePairing, sunrise, sunset, raceToggle, raceSunriseTap, scenesConflict, loginLockout, fuzz };

const world = makeWorld(spec, seed);
globalThis.__world = world;
setupSession(world);
const worker = await loadWorker();
const t0 = Date.now();
try { await KINDS[out.kind](world, worker); }
catch (e) { out.harnessError = String(e?.stack || e); }
out.wallMs = Date.now() - t0;
out.stats = world.stats;
out.deliveries = world.house.deliveries;
const lat = out.lat.sort((a, b) => a - b), q = p => lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] : null;
out.latency = { p50: q(0.5), p90: q(0.9), p99: q(0.99), max: lat.at(-1) ?? null };
delete out.lat;
process.stdout.write(JSON.stringify(out) + '\n');
process.exit(0);
