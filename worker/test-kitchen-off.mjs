// Simulated: no live calls. node worker/test-kitchen-off.mjs
import assert from 'node:assert';
const w=(await import(new URL('./luma-govee-bridge.js',import.meta.url).href)).default;
const ids=['K1','K2','K3','K4','K5','K6','L1'],K=ids.slice(0,6);
let on,down,offline,sent,hook;
globalThis.fetch=async url=>{if(down)throw new Error('down');return url.endsWith('/user/devices')?new Response(JSON.stringify({code:200,data:ids.map(d=>({sku:'H601A',device:d,capabilities:[{type:'devices.capabilities.on_off',instance:'powerSwitch'}]}))})):new Response('{}',{status:500})};
const LOCAL_BRIDGE={fetch:async(url,opt)=>{if(down)throw new Error('down');const b=JSON.parse(opt.body||'null');
 if(url.endsWith('/status')){const r={states:Object.fromEntries(b.devices.map(d=>[d,offline.has(d)?{online:false}:{online:true,power:on.has(d),brightness:50}]))};return new Response(JSON.stringify(r));}
 const results={};for(const c of b.commands){sent.push(c.device);c.steps[0].value?on.add(c.device):on.delete(c.device);results[c.device]={ok:true,acked:true,steps:1,ms:1};}
 return new Response(JSON.stringify({results}));}};
let rows;
const DB={prepare:q=>({bind:(...a)=>({first:async()=>rows.has(a[0])?{data:rows.get(a[0])}:null,run:async()=>{rows.set(a[0],a[1])}})})};
const T='x'.repeat(64),env={GOVEE_API_KEY:'k',LUMA_ACCESS_TOKEN:T,BRIDGE_TOKEN:'b',LOCAL_BRIDGE,DB};
async function call(method,path,body){const p=[];const r=await w.fetch(new Request('https://w'+path,{method,headers:{Authorization:'Bearer '+T},body:body&&JSON.stringify(body)}),env,{waitUntil:x=>p.push(x)});await Promise.all(p);return [r.status,await r.json()];}
async function tick(iso){const p=[];await w.scheduled({scheduledTime:Date.parse(iso)},env,{waitUntil:x=>p.push(x)});for(const s of (await Promise.all(p)).flat())assert.equal(s.status,'fulfilled',String(s.reason));}
const row=()=>JSON.parse(rows.get('kitchen_sunrise_v1'));
function reset(){rows=new Map();on=new Set(ids);down=false;offline=new Set();sent=[];rows.set('kitchen_sunrise_v1',JSON.stringify({enabled:true,devices:K,lastRun:null,remaining:[]}));}
// Jan 2 2027, Glen Ellyn: this formula puts sunrise + 15 min just after 13:35Z, so the 13:40Z cron acts.
reset();await tick('2027-01-02T13:25:00Z');assert.equal(sent.length,0,'before time');
await tick('2027-01-02T13:40:00Z');assert.deepEqual(sent.sort(),K,'kitchen off, living room untouched');assert(on.has('L1'));
on.add('K1');await tick('2027-01-02T13:45:00Z');assert(on.has('K1'),'turned on later stays on');
await tick('2027-01-03T13:40:00Z');assert(!on.has('K1'),'next morning runs again');
reset();down=true;await tick('2027-01-02T13:40:00Z');assert.equal(row().remaining.length,6);down=false;
await call('POST','/batch',{commands:[{device:'K2',steps:[{instance:'powerSwitch',value:1}]}]});
await tick('2027-01-02T13:45:00Z');assert(on.has('K2')&&!on.has('K1'),'retry skips the light used by hand');
reset();offline.add('K3');await tick('2027-01-02T13:40:00Z');assert.equal(row().lastResult.failed,0);assert.equal(row().lastResult.noPower,1);
reset();await tick('2027-01-02T15:00:00Z');assert.equal(sent.length,0,'too late does nothing');
reset();rows.clear();await tick('2027-01-02T13:40:00Z');assert.equal(sent.length,0,'off by default');
let r=await call('PUT','/automation/kitchen-off',{enabled:true,devices:K});assert.equal(r[0],200);console.log('next run',r[1].nextRun);
assert.equal((await call('PUT','/automation/kitchen-off',{enabled:true,devices:['nope']}))[0],404);
assert.equal((await call('PUT','/automation/kitchen-off',{enabled:true,devices:[]}))[0],400);
r=await call('GET','/automation/kitchen-off');assert.equal(r[1].lightCount,6);
r=await call('PUT','/automation/kitchen-off',{enabled:false,devices:K});assert.equal(r[1].nextRun,null);
console.log('all pass');process.exit(0);
