// Overnight orchestrator: single faults, then every pair, then random 3-way combinations until the deadline.
// usage: node run.mjs [--until 2026-12-21T12:15:00Z] [--par 12] [--out results]
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { rng } from './sim.mjs';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const UNTIL = new Date(arg('until', new Date(Date.now() + 5 * 3600000).toISOString())).getTime();
const PAR = +arg('par', 12), OUT = arg('out', 'results');
const SINGLE_MS = +arg('single', 360000), COMBO_MS = +arg('combo', 180000);
mkdirSync(OUT, { recursive: true });
const FILE = OUT + '/results.jsonl', LOG = OUT + '/progress.log';
const log = s => { const line = new Date().toISOString() + ' ' + s; console.log(line); appendFileSync(LOG, line + '\n'); };

const RL = { rateLimit: true };
export const BRIDGE = {
  'bridge ok': {},
  'bridge down (tunnel lost)': { mode: 'down' },
  'bridge process stopped': { mode: 'refused' },
  'bridge hangs': { mode: 'hang' },
  'tunnel 502 page': { mode: 'html502' },
  'bridge token mismatch': { mode: 'unauth' },
  'Govee app channel disconnected': { mode: 'mqttDown' },
  'bridge garbled reply': { mode: 'badJson' },
  'bridge drops after sending': { mode: 'resetAfterSend' },
  'tunnel slow 800 ms': { rtt: 800 },
  'tunnel slow 1.5 s': { rtt: 1500 },
  'tunnel slow 2.5 s': { rtt: 2500 },
  'lights miss 30% of acks': { ackLoss: 0.3 },
  'lights miss 20% of commands': { deliverLoss: 0.2, ackLoss: 0.05 },
  'app channel flapping 30%': { flap: 0.3 },
  'no bridge binding': { mode: 'none' },
  'bridge missing one light': { knownIdx: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
};
export const GOVEE = {
  'Govee healthy': { ...RL },
  'Govee slow like Dec 18 (1.6-3.7 s)': { ...RL, median: 2600, sigma: 0.25 },
  'Govee very slow (5 s)': { ...RL, median: 5000, sigma: 0.25 },
  'Govee hangs 20%': { ...RL, hang: 0.2 },
  'Govee hangs always': { ...RL, hang: 1 },
  'Govee 502 30%': { ...RL, http502: 0.3 },
  'Govee garbled JSON 10%': { ...RL, badJson: 0.1 },
  'Govee body error 10%': { ...RL, bodyError: 0.1 },
  'Govee stalls mid-reply 10%': { ...RL, stall: 0.1 },
  'Govee unreachable': { ...RL, down: true },
  'Govee device list fails': { ...RL, inventoryFail: 1 },
  'Govee daily limit used up': { ...RL, accountDay: 0 },
  'Govee list missing a light': { ...RL, inventoryDropIdx: [11] },
};
export const D1 = {
  'D1 healthy': {},
  'D1 slow spikes 20%': { slow: 0.2 },
  'D1 errors 10%': { error: 0.1 },
  'D1 down': { down: true },
};
export const EXTRA = {
  'normal': {},
  'cold Worker every request': { cold: true },
  '2 lights unplugged': { offlineLights: [3, 9] },
  'classic page (/control)': { classic: true },
};
const KINDS_SINGLE = ['mix', 'twoPhones', 'sliderSpam', 'stalePairing', 'sunrise', 'sunset', 'raceToggle', 'raceSunriseTap', 'scenesConflict', 'loginLockout', 'fuzz'];

function spec(name, kind, b, g, d, x, ms, seed, extra = {}) {
  return { name, kind, durationMs: ms, seed, bridge: BRIDGE[b], govee: GOVEE[g], d1: D1[d], ...EXTRA[x], ...extra, labels: { bridge: b, govee: g, d1: d, extra: x } };
}

// Build the queue.
let seedN = 1;
const queue = [];
const B0 = 'bridge ok', G0 = 'Govee healthy', D0 = 'D1 healthy', X0 = 'normal';
// Phase 1: one fault at a time, plus each special workload on a healthy system.
for (const b of Object.keys(BRIDGE)) queue.push(spec(b, 'mix', b, G0, D0, X0, SINGLE_MS, seedN++));
for (const g of Object.keys(GOVEE)) if (g !== G0) queue.push(spec(g + ' (bridge ok)', 'mix', B0, g, D0, X0, SINGLE_MS, seedN++), spec(g + ' (bridge down)', 'mix', 'bridge down (tunnel lost)', g, D0, X0, SINGLE_MS, seedN++));
for (const d of Object.keys(D1)) if (d !== D0) queue.push(spec(d, 'mix', B0, G0, d, X0, SINGLE_MS, seedN++));
for (const x of Object.keys(EXTRA)) if (x !== X0) queue.push(spec(x, 'mix', B0, G0, D0, x, SINGLE_MS, seedN++), spec(x + ' (bridge down)', 'mix', 'bridge down (tunnel lost)', G0, D0, x, SINGLE_MS, seedN++));
for (const k of KINDS_SINGLE) if (k !== 'mix') {
  queue.push(spec(k + ' healthy', k, B0, G0, D0, X0, k === 'loginLockout' ? 1 : SINGLE_MS, seedN++));
  queue.push(spec(k + ' bridge down', k, 'bridge down (tunnel lost)', G0, D0, X0, k === 'loginLockout' ? 1 : SINGLE_MS, seedN++));
}
for (const k of ['sunrise', 'sunset']) {
  queue.push(spec(k + ' cron late up to 8 min', k, B0, G0, D0, X0, SINGLE_MS, seedN++, { cronLateMs: 480000 }));
  queue.push(spec(k + ' cron skips 50%', k, B0, G0, D0, X0, SINGLE_MS, seedN++, { cronSkip: 0.5 }));
  queue.push(spec(k + ' duplicate cron', k, B0, G0, D0, X0, SINGLE_MS, seedN++, { dupCron: true }));
  queue.push(spec(k + ' bridge down + Govee hangs 20%', k, 'bridge down (tunnel lost)', 'Govee hangs 20%', D0, X0, SINGLE_MS, seedN++));
  queue.push(spec(k + ' bridge down + Govee unreachable', k, 'bridge down (tunnel lost)', 'Govee unreachable', D0, X0, SINGLE_MS, seedN++));
  queue.push(spec(k + ' D1 errors 10%', k, B0, G0, 'D1 errors 10%', X0, SINGLE_MS, seedN++));
}
for (const k of ['raceToggle', 'raceSunriseTap']) queue.push(spec(k + ' D1 slow spikes', k, B0, G0, 'D1 slow spikes 20%', X0, SINGLE_MS, seedN++));
queue.push(spec('fuzz D1 errors 10%', 'fuzz', B0, G0, 'D1 errors 10%', X0, SINGLE_MS, seedN++));
const phase1 = queue.length;
// Phase 2: every bridge fault x every Govee fault, and D1/extra faults with the main bridge faults.
for (const b of Object.keys(BRIDGE)) if (b !== B0) for (const g of Object.keys(GOVEE)) if (g !== G0) queue.push(spec(b + ' + ' + g, 'mix', b, g, D0, X0, COMBO_MS, seedN++));
for (const b of ['bridge down (tunnel lost)', 'tunnel slow 1.5 s', 'lights miss 30% of acks']) {
  for (const d of Object.keys(D1)) if (d !== D0) queue.push(spec(b + ' + ' + d, 'mix', b, G0, d, X0, COMBO_MS, seedN++));
  for (const x of Object.keys(EXTRA)) if (x !== X0) queue.push(spec(b + ' + ' + x, 'mix', b, 'Govee slow like Dec 18 (1.6-3.7 s)', D0, x, COMBO_MS, seedN++));
}
const phase2 = queue.length;

// Skip anything already finished (resume after a restart).
const done = new Set();
if (existsSync(FILE)) for (const l of readFileSync(FILE, 'utf8').split('\n')) if (l) try { done.add(JSON.parse(l).name); } catch {}

const R = rng(20261221);
function randomCombo(n) {
  const b = R.pick(Object.keys(BRIDGE)), g = R.pick(Object.keys(GOVEE)), d = R.pick(Object.keys(D1)), x = R.pick(Object.keys(EXTRA));
  const k = R() < 0.75 ? 'mix' : R.pick(['twoPhones', 'sliderSpam', 'sunrise', 'sunset', 'raceToggle', 'raceSunriseTap', 'fuzz']);
  return spec(`#${n} ${k}: ${b} + ${g} + ${d} + ${x}`, k, b, g, d, x, COMBO_MS, 100000 + n, R() < 0.2 ? { cronLateMs: 300000 } : {});
}

let running = 0, idx = 0, randomN = 0, finished = 0;
function next() {
  while (idx < queue.length && done.has(queue[idx].name)) idx++;
  if (idx < queue.length) return queue[idx++];
  if (Date.now() + COMBO_MS + 60000 > UNTIL) return null;
  let s; do s = randomCombo(++randomN); while (done.has(s.name));
  return s;
}
function launch() {
  while (running < PAR && Date.now() < UNTIL) {
    const s = next(); if (!s) break;
    running++;
    const child = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', 'one.mjs', JSON.stringify(s)], { cwd: new URL('.', import.meta.url).pathname });
    let buf = '', err = '';
    child.stdout.on('data', d => buf += d); child.stderr.on('data', d => err += d);
    const kill = setTimeout(() => child.kill('SIGKILL'), s.durationMs + 180000);
    child.on('close', code => {
      clearTimeout(kill); running--; finished++;
      const line = buf.trim().split('\n').pop();
      let rec; try { rec = JSON.parse(line); } catch { rec = { name: s.name, spec: s, harnessError: 'exit ' + code + ' ' + err.slice(-500) }; }
      rec.phase = idx <= phase1 ? 1 : idx <= phase2 ? 2 : 3;
      appendFileSync(FILE, JSON.stringify(rec) + '\n');
      log(`done ${finished} [p${rec.phase}] ${s.name}: ${rec.good ?? '?'}/${rec.actions ?? '?'} good`);
      launch();
      if (running === 0) { log('all finished'); }
    });
  }
}
log(`start: ${queue.length} planned (${phase1} single, ${phase2 - phase1} pairs), then random combos until ${new Date(UNTIL).toISOString()}, ${PAR} at a time; ${done.size} already done`);
launch();
