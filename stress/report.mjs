// Summarize results/*.jsonl into results/report.md
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const dir = process.argv[2] || 'results';
const rows = existsSync(dir + '/results.jsonl') ? readFileSync(dir + '/results.jsonl', 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const pct = (a, b) => b ? Math.round(100 * a / b) + '%' : '-';
const L = [];
L.push(`# Lights stress test results`, '', `Scenarios finished: ${rows.length}. Phone actions simulated: ${rows.reduce((a, r) => a + (r.actions || 0), 0)}.`, '');

// Failure types across everything
const types = {};
for (const r of rows) for (const [v, n] of Object.entries(r.verdicts || {})) if (v !== 'good') { (types[v] ??= { n: 0, scen: [] }).n += n; if (types[v].scen.length < 4) types[v].scen.push(r.name); }
L.push('## Failure types (all scenarios)', '', '| What the phone saw | Count | Example scenarios |', '|---|---|---|');
for (const [v, o] of Object.entries(types).sort((a, b) => b[1].n - a[1].n).slice(0, 40)) L.push(`| ${v} | ${o.n} | ${o.scen.join('; ')} |`);

const crashes = rows.filter(r => r.thrown?.length || r.harnessError);
L.push('', '## Worker crashes (Cloudflare error page) and harness errors', '');
for (const r of crashes.slice(0, 30)) L.push(`- ${r.name}: ${(r.thrown || [])[0] || r.harnessError?.slice(0, 200)}`);

const errs = {};
for (const r of rows) for (const [e, n] of Object.entries(r.errors || {})) errs[e] = (errs[e] || 0) + n;
L.push('', '## Error messages shown', '', '| Message | Count |', '|---|---|');
for (const [e, n] of Object.entries(errs).sort((a, b) => b[1] - a[1]).slice(0, 30)) L.push(`| ${e.replace(/\|/g, '/')} | ${n} |`);

const table = (title, list) => {
  L.push('', '## ' + title, '', '| Scenario | Good | Actions | Phone timeouts | p90 s | max s | max subrequests | Main problem |', '|---|---|---|---|---|---|---|---|');
  for (const r of list) {
    const worst = Object.entries(r.verdicts || {}).filter(([v]) => v !== 'good').sort((a, b) => b[1] - a[1])[0];
    L.push(`| ${r.name} | ${pct(r.good, r.actions)} | ${r.actions ?? '-'} | ${r.timeouts ?? 0} | ${r.latency?.p90 != null ? (r.latency.p90 / 1000).toFixed(1) : '-'} | ${r.latency?.max != null ? (r.latency.max / 1000).toFixed(1) : '-'} | ${r.maxSubreq ?? '-'} | ${worst ? worst[0] + ' (' + worst[1] + ')' : ''} |`);
  }
};
const byRate = list => list.slice().sort((a, b) => (a.good / (a.actions || 1)) - (b.good / (b.actions || 1)));
table('Single faults', byRate(rows.filter(r => r.phase === 1)));
table('Worst 60 pairs', byRate(rows.filter(r => r.phase === 2)).slice(0, 60));
table('Worst 60 random combinations', byRate(rows.filter(r => r.phase === 3)).slice(0, 60));
const over50 = rows.filter(r => r.maxSubreq > 50);
L.push('', `Scenarios over the free-plan 50 subrequest cap: ${over50.length}`, '');

for (const f of ['calendar.jsonl', 'calendar-outage.jsonl']) if (existsSync(dir + '/' + f)) {
  const c = readFileSync(dir + '/' + f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).pop();
  if (c) L.push('## ' + c.name, '', `${c.good}/${c.actions} days correct (sunset on once within 10 min, sunrise off once within 10 min).`, '', ...c.bad.slice(0, 15).map(b => '- ' + b), '', 'Sample times: ' + c.sample.join('; '), '');
}
if (existsSync(dir + '/bridge.jsonl')) {
  const b = readFileSync(dir + '/bridge.jsonl', 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const first = b[0], last = b.at(-1);
  L.push('## EliteDesk bridge code soak', '', `Samples: ${b.length}. Ack table grew ${first.acks_dict} -> ${last.acks_dict} entries, memory ${first.rss_mb} -> ${last.rss_mb} MB, threads ${last.threads}, handler crashes ${last.handler_errors}.`, '', '```', JSON.stringify(last.stats, null, 1), JSON.stringify(last.edge), (last.handler_error_samples || []).join('\n'), '```');
}
writeFileSync(dir + '/report.md', L.join('\n') + '\n');
console.log(L.slice(0, 60).join('\n'));
