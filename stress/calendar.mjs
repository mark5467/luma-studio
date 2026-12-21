// Two simulated years of the */5 cron with a fake clock: Sunset on (scene "Night Light") turns
setInterval(() => {}, 1000); // AbortSignal.timeout timers do not keep Node alive
// 6 lights on and tracks them; sunrise shutoff turns them off. Checks every day fires exactly once,
// near the real sunrise/sunset, across both DST changes. Healthy house; optional daily outage.
// usage: node --experimental-sqlite calendar.mjs [outageRate]
console.log = () => {};
const RealDate = Date;
let simNow = RealDate.UTC(2026, 11, 22, 6, 0);
class FakeDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(simNow); else super(...a); }
  static now() { return simNow; }
}
globalThis.Date = FakeDate;
const { makeWorld, loadWorker, cron, sunFns } = await import('./sim.mjs');
const outage = +(process.argv[2] || 0);
const world = makeWorld({ govee: { median: 0.01, sigma: 0.01 }, bridge: { rtt: 0.01, ackLoss: 0, deliverLoss: 0 }, d1: { median: 0.01, sigma: 0.01 } }, 7);
// No real waiting: shrink every latency to ~0 by running timers immediately is not possible, so
// the mocks above use ~0 ms latencies; the bridge still waits for acks (~0.2 s) which is fine.
const worker = await loadWorker();
const { localDate, sunUTC } = sunFns();
const lights = world.house.ids.slice(0, 6);
world.d1.put('sunset_on_v1', { enabled: true, offsetMinutes: 0, sceneName: 'Night Light', commands: lights.map(id => ({ device: id, steps: [{ instance: 'powerSwitch', value: 1 }] })), lastRun: null, lastResult: null });
world.d1.put('night_sunrise_v1', { enabled: true, active: null, lastRun: null });
const days = new Map(); // local date -> {on:[times], off:[times]}
const rec = (kind, t) => { const d = localDate(new RealDate(t)); if (!days.has(d)) days.set(d, { on: [], off: [] }); days.get(d)[kind].push(t); };
const end = process.env.CAL_END ? RealDate.parse(process.env.CAL_END) : RealDate.UTC(2028, 11, 22, 6, 0);
let lastPower = 0, outageDay = null;
for (; simNow < end; simNow += 300000) {
  const d = localDate(new RealDate(simNow));
  if (outage && outageDay !== d) { outageDay = d; const down = world.r() < outage; world.govCfg.down = down; world.brCfg.mode = down ? 'down' : 'up'; }
  const before = world.house.lights.get(lights[0]).power;
  // Only the two slots around each event matter; skip the expensive call elsewhere (state is unchanged).
  const ss = sunUTC(d, false), sr = sunUTC(d, true) + 15 * 60000;
  if (Math.abs(simNow - ss) > 12 * 60000 && Math.abs(simNow - sr) > 12 * 60000) continue;
  await cron(world, worker, new RealDate(simNow));
  const after = world.house.lights.get(lights[0]).power;
  if (after !== before) rec(after ? 'on' : 'off', simNow);
  lastPower = after;
}
// Judge each local day (the first day has no night before it).
days.delete([...days.keys()][0]);
const fmt = t => new RealDate(t).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
let good = 0; const bad = [];
for (const [d, v] of days) {
  const ss = sunUTC(d, false), sr = sunUTC(d, true) + 15 * 60000;
  const okOn = v.on.length === 1 && v.on[0] - ss >= 0 && v.on[0] - ss <= 10 * 60000;
  const okOff = v.off.length === 1 && v.off[0] - sr >= 0 && v.off[0] - sr <= 10 * 60000;
  if (okOn && okOff) good++; else bad.push(`${d}: on ${v.on.map(fmt).join(',') || 'never'} (sunset ${fmt(ss)}), off ${v.off.map(fmt).join(',') || 'never'} (sunrise+15 ${fmt(sr)})`);
}
// Real-world sanity: Chicago sunset ranges ~4:20 PM (Dec) to ~8:30 PM (Jun), sunrise ~5:15 AM to ~7:20 AM.
const sample = ['2027-03-13', '2027-03-14', '2027-06-21', '2027-11-06', '2027-11-07', '2027-12-21'].map(d => `${d} sunrise ${fmt(sunUTC(d, true))} sunset ${fmt(sunUTC(d, false))}`);
process.stdout.write(JSON.stringify({ name: 'calendar 2 years' + (outage ? ` with ${outage * 100}% daily outage` : ''), kind: 'calendar', actions: days.size, good, bad: bad.slice(0, 40), badCount: bad.length, sample }) + '\n');
process.exit(0);
