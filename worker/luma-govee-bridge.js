// Shagbark Lights Worker v5.8.0 — home bridge first (Govee app channel on the EliteDesk), Govee cloud second.
// v5.7: sunrise off / sunset on retry missed lights for an hour, then send a Pushover alert;
// a light id the Worker does not know fails only that light, not the whole action.
// v5.8: kitchen off at sunrise: turns chosen lights off every morning, however they were turned on.
// Compatible with app v5.3.0 (per-light /control) and v5.4.0 (/batch).

// Keep GOVEE_API_KEY and LUMA_ACCESS_TOKEN in Cloudflare Worker secrets.*

const API='https://openapi.api.govee.com/router/api/v1';

const ORIGIN='https://mark5467.github.io';

const DEVICE_SKU='H601A';

function reply(data,status=200){return new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Access-Control-Allow-Origin':ORIGIN,'Vary':'Origin','Access-Control-Allow-Headers':'Authorization, Content-Type','Access-Control-Allow-Methods':'GET, POST, PUT, OPTIONS'}})}

function sameToken(a,b){if(typeof a!=='string'||typeof b!=='string'||a.length!==b.length)return false;let x=0;for(let i=0;i<a.length;i++)x|=a.charCodeAt(i)^b.charCodeAt(i);return x===0}

// Govee calls give up after 6 s, so one hung request cannot hold the phone for 15 s.
const GOVEE_TIMEOUT_MS=6000;
async function govee(env,path,method='GET',payload){

 let response;
 try{response=await fetch(API+path,{method,headers:{'Govee-API-Key':env.GOVEE_API_KEY,'Content-Type':'application/json'},body:payload?JSON.stringify(payload):undefined,signal:AbortSignal.timeout(GOVEE_TIMEOUT_MS)});}
 catch(e){throw new Error(e?.name==='TimeoutError'||e?.name==='AbortError'?'Govee did not answer in '+GOVEE_TIMEOUT_MS/1000+' s':'Govee unreachable: '+(e?.message||e));}

 const json=await response.json().catch(()=>({message:'Invalid response from Govee'}));

 if(!response.ok)throw new Error('Govee HTTP '+response.status+': '+(json.message||'request failed'));

 if(json.code!==undefined&&json.code!==200&&json.code!==0)throw new Error('Govee error '+json.code+': '+(json.message||json.msg||'request failed'));

 return json;

}



// The fixture list rarely changes. Fetching it before every command doubled Govee calls
// and spent rate limit, so keep it in memory for an hour; /devices always refreshes it.
const INVENTORY_TTL_MS=60*60*1000;
let inventoryCache=null;
async function inventory(env,{fresh=false}={}){
 if(!fresh&&inventoryCache&&Date.now()-inventoryCache.at<INVENTORY_TTL_MS)return {map:inventoryCache.map,source:'memory'};
 const r=await govee(env,'/user/devices');
 const map=new Map((r.data||[]).filter(d=>d.sku===DEVICE_SKU).map(d=>[d.device,d]));
 inventoryCache={at:Date.now(),map};
 return {map,source:'fresh'};
}
// Look up fixtures; if one is missing from a cached list, refresh once (a light was just added).
async function fixtures(env,ids){
 let inv=await inventory(env);
 if(inv.source==='memory'&&ids.some(id=>!inv.map.has(id)))inv=await inventory(env,{fresh:true});
 return inv;
}

const CONTROL_TYPES={powerSwitch:'devices.capabilities.on_off',brightness:'devices.capabilities.range',colorRgb:'devices.capabilities.color_setting',colorTemperatureK:'devices.capabilities.color_setting'};
const CONTROL_LIMITS={powerSwitch:[0,1],brightness:[1,100],colorRgb:[0,16777215],colorTemperatureK:[2000,9000]};
function validStep(step){
 if(!step||!Object.hasOwn(CONTROL_TYPES,step.instance)||!Number.isInteger(step.value))return false;
 const [min,max]=CONTROL_LIMITS[step.instance];return step.value>=min&&step.value<=max;
}
async function sendStep(env,light,step){
 const type=CONTROL_TYPES[step.instance];
 if(!(light.capabilities||[]).some(c=>c.type===type&&c.instance===step.instance))throw new Error('Fixture does not advertise '+step.instance);
 return govee(env,'/device/control','POST',{requestId:crypto.randomUUID(),payload:{sku:light.sku,device:light.device,capability:{type,instance:step.instance,value:step.value}}});
}
// A manual change to a tracked fixture exempts it from sunrise shutoff. Runs after the reply.
async function untrack(env,devices){
 if(!env.DB||!devices.length)return;
 // Someone changed these lights by hand: a pending sunset retry must not switch them back on.
 const sun=await getSunset(env);
 if(sun.remaining?.length&&sun.remaining.some(id=>devices.includes(id))){sun.remaining=sun.remaining.filter(id=>!devices.includes(id));await putSunset(env,sun);}
 // Same for a pending kitchen-off retry: a light someone just used is left alone.
 const kit=await getKitchen(env);
 if(kit.remaining?.some(id=>devices.includes(id))){kit.remaining=kit.remaining.filter(id=>!devices.includes(id));await putKitchen(env,kit);}
 const state=await getAuto(env);
 if(!state.active?.devices?.length)return;
 const remaining=state.active.devices.filter(id=>!devices.includes(id));
 if(remaining.length===state.active.devices.length)return;
 state.active=remaining.length?{...state.active,devices:remaining}:null;
 await putAuto(env,state);
}

// v5.6: the EliteDesk bridge talks to the lights over Govee's app channel (the path the Govee Home
// app uses), which stayed fast on Dec 18 when the public API stalled for most of the day.
// It is reached through the LOCAL_BRIDGE binding (Workers VPC over a Cloudflare Tunnel, no public
// address). Without the binding or BRIDGE_TOKEN, or when it does not answer in time, everything
// goes over the Govee cloud exactly as in v5.5.
const LOCAL_TIMEOUT_MS=2500;
async function local(env,path,body){
 if(!env.LOCAL_BRIDGE||!env.BRIDGE_TOKEN)return null;
 const t0=Date.now();
 try{
  const r=await env.LOCAL_BRIDGE.fetch('http://localhost:8056'+path,{method:body?'POST':'GET',headers:{'Authorization':'Bearer '+String(env.BRIDGE_TOKEN).trim(),'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(LOCAL_TIMEOUT_MS)});
  if(!r.ok){lastBridge={at:new Date().toISOString(),path,ok:false,ms:Date.now()-t0,error:'HTTP '+r.status+' '+(await r.text().catch(()=>'')).slice(0,200)};console.log('bridge',JSON.stringify(lastBridge));return null;}
  const j=await r.json();
  lastBridge={at:new Date().toISOString(),path,ok:true,ms:Date.now()-t0};
  return j;
 }catch(e){lastBridge={at:new Date().toISOString(),path,ok:false,ms:Date.now()-t0,error:String(e?.message||e)};console.log('bridge',JSON.stringify(lastBridge));return null}
}
let lastBridge=null;

// Send commands: the bridge first; any light it could not confirm is sent over the Govee cloud.
// A light the bridge sent to but did not confirm counts as done if the cloud then fails too.
async function controlMany(env,items){
 const results={},sentHome=new Set();
 const lr=await local(env,'/batch',{commands:items});
 let rest=items;
 if(lr?.results){
  rest=items.filter(c=>{
   const r=lr.results[c.device];
   if(r?.ok&&r.acked){results[c.device]={ok:true,steps:r.steps,ms:r.ms,via:'home'};return false;}
   if(r?.ok)sentHome.add(c.device);
   return true;
  });
 }
 if(!rest.length)return results;
 const homeOnly=c=>({ok:true,steps:c.steps.length,via:'home',confirmed:false});
 let inv;
 try{inv=await fixtures(env,rest.map(c=>c.device));}
 catch(e){for(const c of rest)results[c.device]=sentHome.has(c.device)?homeOnly(c):{ok:false,steps:0,error:String(e.message||e)};return results;}
 await Promise.all(rest.map(async c=>{
  const light=inv.map.get(c.device),t0=Date.now();
  if(!light){results[c.device]={ok:false,steps:0,error:'Unknown fixture'};return;}
  let done=0;
  try{for(const step of c.steps){await sendStep(env,light,step);done++;}results[c.device]={ok:true,steps:done,ms:Date.now()-t0,via:'cloud'};}
  catch(e){results[c.device]=sentHome.has(c.device)?homeOnly(c):{ok:false,steps:done,ms:Date.now()-t0,error:String(e.message||e)};}
 }));
 return results;
}

// Read states: the bridge first; lights it has no fresh answer for are read from the Govee cloud.
async function statusMany(env,ids){
 const states={};
 const lr=await local(env,'/status',{devices:ids});
 if(lr?.states)for(const id of ids){const st=lr.states[id];if(st&&st.online!==null&&st.online!==undefined)states[id]={online:st.online,power:st.power,brightness:st.brightness,via:'home'};}
 const rest=ids.filter(id=>!states[id]);
 if(!rest.length)return states;
 let allowed;
 try{allowed=(await fixtures(env,rest)).map;}
 catch(e){for(const id of rest)states[id]={online:null,power:null,brightness:null,error:String(e.message||e)};return states;}
 await Promise.all(rest.map(async id=>{
  const d=allowed.get(id);
  if(!d){states[id]={online:null,power:null,brightness:null,error:'Unknown fixture'};return;}
  try{
   const result=await govee(env,'/device/state','POST',{requestId:crypto.randomUUID(),payload:{sku:d.sku,device:d.device}});
   const caps=result.payload?.capabilities||[];
   const online=caps.find(c=>c.instance==='online'&&c.type==='devices.capabilities.online')?.state?.value;
   const power=caps.find(c=>c.instance==='powerSwitch'&&c.type==='devices.capabilities.on_off')?.state?.value;
   // Read the actual device-reported brightness; never substitute a commanded value.
   const rawBrightness=caps.find(c=>c.instance==='brightness'&&c.type==='devices.capabilities.range')?.state?.value;
   const brightness=Number.isInteger(rawBrightness)&&rawBrightness>=1&&rawBrightness<=100?rawBrightness:null;
   states[id]={online:online===true,power:online===true&&(power===0||power===1)?Boolean(power):null,brightness:online===true?brightness:null,via:'cloud'};
  }catch(e){states[id]={online:null,power:null,brightness:null,error:String(e.message||e)}}
 }));
 return states;
}

const SESSION_SECONDS=90*24*60*60;

function hex(bytes){return [...bytes].map(x=>x.toString(16).padStart(2,'0')).join('')}

async function sha256(value){return hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))))}

function bearer(request){return request.headers.get('Authorization')?.replace(/^Bearer /i,'')||''}

async function session(request,env){

 const token=bearer(request);

 if(!/^[a-f0-9]{64}$/.test(token))return null;

 const hash=await sha256(token),now=Math.floor(Date.now()/1000);

 const record=await env.DB.prepare('SELECT id,expires_at,last_used_at FROM household_sessions WHERE token_hash=? AND expires_at>?').bind(hash,now).first();

 if(!record)return null;

 // Extend expiry at most once a day, capped at 90 days after latest use.*

 if(now-record.last_used_at>86400)await env.DB.prepare('UPDATE household_sessions SET last_used_at=?, expires_at=? WHERE id=?').bind(now,now+SESSION_SECONDS,record.id).run();

 return record;

}

async function authorized(request,env){

 if(sameToken(bearer(request),env.LUMA_ACCESS_TOKEN))return true;

 if(!env.DB)return false;

 return Boolean(await session(request,env));

}


// Sunrise automation. D1 household_settings stores the active Night Light fixtures.
const SUN_LAT=41.8775, SUN_LON=-88.0670, SUN_OFFSET_MIN=15;
const AUTO_KEY='night_sunrise_v1';
async function getAuto(env){
 const row=await env.DB.prepare('SELECT data FROM household_settings WHERE id=?').bind(AUTO_KEY).first();
 return row?JSON.parse(row.data):{enabled:false,active:null,lastRun:null};
}
async function putAuto(env,state){
 await env.DB.prepare('INSERT INTO household_settings(id,data,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=CURRENT_TIMESTAMP').bind(AUTO_KEY,JSON.stringify(state)).run();
}
function localDate(now){const p=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).map(x=>[x.type,x.value]));return `${p.year}-${p.month}-${p.day}`}
// NOAA-style solar calculation: UTC time of sunrise or sunset for the local (Chicago) calendar day.
function sunUTC(dateString,rising){
 const [year,month,day]=dateString.split('-').map(Number);
 const n=Math.floor((Date.UTC(year,month-1,day)-Date.UTC(year,0,0))/86400000);
 const lngHour=SUN_LON/15, t=n+((rising?6:18)-lngHour)/24;
 const M=0.9856*t-3.289, rad=Math.PI/180;
 const L=((M+1.916*Math.sin(M*rad)+0.020*Math.sin(2*M*rad)+282.634)%360+360)%360;
 let RA=((Math.atan(0.91764*Math.tan(L*rad))/rad)%360+360)%360;
 RA=(RA+(Math.floor(L/90)*90-Math.floor(RA/90)*90))/15;
 const sinDec=0.39782*Math.sin(L*rad),cosDec=Math.cos(Math.asin(sinDec));
 const cosH=(Math.cos(90.833*rad)-sinDec*Math.sin(SUN_LAT*rad))/(cosDec*Math.cos(SUN_LAT*rad));
 if(cosH < -1 || cosH > 1)return null;
 const H=(rising?360-Math.acos(cosH)/rad:Math.acos(cosH)/rad)/15;
 const UT=(((H+RA-(0.06571*t)-6.622-lngHour)%24)+24)%24;
 // A summer sunset falls after midnight UTC: keep the event inside the local day (local midnight is 05:00-06:00 UTC).
 let at=Date.UTC(year,month-1,day)+UT*3600000;
 if(at<Date.UTC(year,month-1,day)+5*3600000)at+=86400000;
 return at;
}
function sunriseUTC(dateString){return sunUTC(dateString,true)}
function sunsetUTC(dateString){return sunUTC(dateString,false)}
// v5.7: automations retry. A run that cannot reach the lights (home bridge and Govee both down)
// used to give up for the day. Missed lights are now retried on every 5-minute cron for an hour;
// lights still wrong after that raise one Pushover alert (when PUSHOVER_TOKEN/PUSHOVER_USER are set).
const AUTO_RETRY_MIN=60;
async function alert(env,title,message){
 if(!env.PUSHOVER_TOKEN||!env.PUSHOVER_USER)return false;
 try{
  const r=await fetch('https://api.pushover.net/1/messages.json',{method:'POST',body:new URLSearchParams({token:env.PUSHOVER_TOKEN,user:env.PUSHOVER_USER,title,message}),signal:AbortSignal.timeout(8000)});
  return r.ok;
 }catch{return false}
}
async function lightNames(env,ids){
 try{const map=(await inventory(env)).map;return ids.map(id=>map.get(id)?.deviceName||id.slice(-5));}
 catch{return ids.map(id=>id.slice(-5))}
}
async function autoTick(env,now=new Date()){
 if(!env.DB||!env.GOVEE_API_KEY)return;
 const state=await getAuto(env);
 if(!state.enabled||!state.active?.devices?.length)return;
 const day=localDate(now),sunrise=sunriseUTC(day);
 if(sunrise===null)return;
 const target=sunrise+SUN_OFFSET_MIN*60000,last=target+AUTO_RETRY_MIN*60000;
 // Cron every 5 minutes: first try at sunrise + offset, retries for an hour. Never for a previous night's activation.
 if(now.getTime()<target||now.getTime()>last)return;
 if(new Date(state.active.at).getTime()>=target||new Date(state.active.at).getTime()<target-24*3600000)return;
 const first=state.lastRun!==day;
 if(first){state.lastRun=day;state.attempts=0;state.alerted=null;}
 state.attempts=(state.attempts||0)+1;
 // Claim the attempt before commands so overlapping cron runs do not stack up.
 await putAuto(env,state);
 const devices=[...new Set(state.active.devices)];
 const failed=[];
 // Lights confirmed off are done; anything else is sent "off" (home bridge first, then cloud).
 const states=await statusMany(env,devices);
 const toOff=[];
 for(const id of devices){
  const st=states[id];
  if(st?.online===true&&st.power===false)continue;
  if(st?.online===false){failed.push(id);continue;}
  toOff.push(id);
 }
 if(toOff.length){
  const res=await controlMany(env,toOff.map(id=>({device:id,steps:[{instance:'powerSwitch',value:0}]})));
  for(const id of toOff)if(!res[id]?.ok)failed.push(id);
 }
 // Re-read: a light changed by hand meanwhile was untracked and is no longer ours to retry.
 const fresh=await getAuto(env);
 const stillTracked=new Set(fresh.active?.devices||[]);
 const remaining=failed.filter(id=>stillTracked.has(id));
 const finalTry=now.getTime()+5*60000>last;
 fresh.lastRun=day;fresh.attempts=state.attempts;
 fresh.lastResult={date:day,attempted:devices.length,failed:remaining.length,failedDevices:remaining,attempts:state.attempts,at:new Date().toISOString(),gaveUp:Boolean(remaining.length&&finalTry)};
 if(!remaining.length||finalTry)fresh.active=null;
 else fresh.active={...fresh.active,devices:remaining};
 if(remaining.length&&finalTry&&fresh.alerted!==day){
  fresh.alerted=day;
  const names=await lightNames(env,remaining);
  await alert(env,'Lights: sunrise off failed',`${remaining.length} light(s) could not be confirmed off an hour after sunrise: ${names.join(', ')}. Tried ${state.attempts} times. Turn them off in the app.`);
 }
 await putAuto(env,fresh);
}
// v5.8: Kitchen off at sunrise. Unlike the Night Light shutoff above, this does not care how a light was
// turned on (tap, scene, wall switch, Govee app). Once each morning at sunrise + offset, lights that are on go off;
// misses are retried for an hour. A light turned on in the app after that first try stays on.
const KITCHEN_KEY='kitchen_sunrise_v1';
async function getKitchen(env){
 const row=await env.DB.prepare('SELECT data FROM household_settings WHERE id=?').bind(KITCHEN_KEY).first();
 return row?JSON.parse(row.data):{enabled:false,devices:[],lastRun:null,remaining:[],lastResult:null};
}
async function putKitchen(env,state){
 await env.DB.prepare('INSERT INTO household_settings(id,data,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=CURRENT_TIMESTAMP').bind(KITCHEN_KEY,JSON.stringify(state)).run();
}
function nextKitchen(state,now=new Date()){
 for(let k=0;k<3;k++){
  const day=localDate(new Date(now.getTime()+k*86400000)),at=sunriseUTC(day);
  if(at===null||state.lastRun===day)continue;
  const target=at+SUN_OFFSET_MIN*60000;
  if(target+AUTO_RETRY_MIN*60000>=now.getTime())return new Date(target).toISOString();
 }
 return null;
}
async function kitchenTick(env,now=new Date()){
 if(!env.DB||!env.GOVEE_API_KEY)return;
 const state=await getKitchen(env);
 if(!state.enabled||!state.devices?.length)return;
 const day=localDate(now),sunrise=sunriseUTC(day);
 if(sunrise===null)return;
 const target=sunrise+SUN_OFFSET_MIN*60000,last=target+AUTO_RETRY_MIN*60000;
 if(now.getTime()<target||now.getTime()>last)return;
 if(state.lastRun===day&&!state.remaining?.length)return;
 if(state.lastRun!==day){state.lastRun=day;state.remaining=[...state.devices];state.attempts=0;}
 state.attempts=(state.attempts||0)+1;
 // Claim the attempt before commands so overlapping cron runs do not stack up.
 await putKitchen(env,state);
 const wanted=[...state.remaining],states=await statusMany(env,wanted);
 const isOff=id=>states[id]?.online===true&&states[id].power===false;
 // No power at the wall switch: not lit, so keep checking but do not raise an alert about it.
 const noPower=id=>states[id]?.online===false;
 const toOff=wanted.filter(id=>!isOff(id)&&!noPower(id));
 const res=toOff.length?await controlMany(env,toOff.map(id=>({device:id,steps:[{instance:'powerSwitch',value:0}]}))):{};
 const failed=wanted.filter(id=>!isOff(id)&&(noPower(id)||!res[id]?.ok));
 // Re-read: settings may have changed, and lights used by hand meanwhile were dropped.
 const fresh=await getKitchen(env),still=new Set(fresh.remaining||[]);
 const remaining=failed.filter(id=>still.has(id)),lit=remaining.filter(id=>!noPower(id));
 const finalTry=now.getTime()+5*60000>last;
 fresh.lastRun=day;fresh.attempts=state.attempts;fresh.remaining=finalTry||!fresh.enabled?[]:remaining;
 fresh.lastResult={date:day,checked:wanted.length,turnedOff:toOff.filter(id=>res[id]?.ok).length,failed:lit.length,noPower:remaining.length-lit.length,attempts:state.attempts,at:new Date().toISOString(),gaveUp:Boolean(lit.length&&finalTry)};
 await putKitchen(env,fresh);
 if(lit.length&&finalTry){
  const names=await lightNames(env,lit);
  await alert(env,'Lights: kitchen off failed',`${lit.length} kitchen light(s) could not be confirmed off an hour after sunrise: ${names.join(', ')}. Tried ${state.attempts} times.`);
 }
}
// v5.5: Sunset on. The page stores a saved scene's "on" lights as ready-made commands;
// the */5 cron sends them once per evening, within ~5 minutes of sunset + offset. It never turns lights off.
const SUNSET_KEY='sunset_on_v1';
async function getSunset(env){
 const row=await env.DB.prepare('SELECT data FROM household_settings WHERE id=?').bind(SUNSET_KEY).first();
 return row?JSON.parse(row.data):{enabled:false,offsetMinutes:0,sceneName:'',commands:[],lastRun:null,lastResult:null};
}
async function putSunset(env,state){
 await env.DB.prepare('INSERT INTO household_settings(id,data,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=CURRENT_TIMESTAMP').bind(SUNSET_KEY,JSON.stringify(state)).run();
}
function validCommands(items){
 return Array.isArray(items)&&items.length<=12&&!items.some(c=>!c||typeof c.device!=='string'||c.device.length>200||!Array.isArray(c.steps)||c.steps.length<1||c.steps.length>4||!c.steps.every(validStep)||c.steps[0].instance!=='powerSwitch'||c.steps[0].value!==1)&&new Set(items.map(c=>c.device)).size===items.length;
}
function nextSunset(state,now=new Date()){
 for(let k=0;k<3;k++){
  const day=localDate(new Date(now.getTime()+k*86400000)),at=sunsetUTC(day);
  if(at===null)continue;
  const target=at+state.offsetMinutes*60000;
  if(state.lastRun!==day&&target+10*60000>now.getTime())return new Date(target).toISOString();
 }
 return null;
}
async function sunsetTick(env,now=new Date()){
 if(!env.DB||!env.GOVEE_API_KEY)return;
 const state=await getSunset(env);
 if(!state.enabled||!state.commands?.length)return;
 const day=localDate(now),sunset=sunsetUTC(day);
 if(sunset===null)return;
 const target=sunset+state.offsetMinutes*60000,last=target+AUTO_RETRY_MIN*60000;
 if(now.getTime()<target||now.getTime()>last)return;
 if(state.lastRun===day&&!state.remaining?.length)return;
 if(state.lastRun!==day){state.lastRun=day;state.remaining=[...new Set(state.commands.map(c=>c.device))];state.attempts=0;}
 state.attempts=(state.attempts||0)+1;
 // Claim tonight's attempt before sending, so overlapping cron runs cannot repeat it.
 await putSunset(env,state);
 const wanted=new Set(state.remaining);
 const ok=[],failed=[];
 // On a retry, a light that is already on (an earlier try reached it but no answer came back) is done.
 if(state.attempts>1){
  const states=await statusMany(env,[...wanted]);
  for(const id of [...wanted])if(states[id]?.online===true&&states[id].power===true){wanted.delete(id);ok.push(id);}
 }
 const commands=state.commands.filter(c=>wanted.has(c.device));
 const res=commands.length?await controlMany(env,commands):{};
 for(const c of commands)(res[c.device]?.ok?ok:failed).push(c.device);
 // Re-read: lights changed by hand since the first try are dropped from the retries.
 const fresh=await getSunset(env);
 const still=new Set(fresh.remaining||[]);
 const remaining=failed.filter(id=>still.has(id));
 const finalTry=now.getTime()+5*60000>last;
 fresh.lastRun=day;fresh.attempts=state.attempts;
 fresh.remaining=finalTry?[]:remaining;
 const prior=fresh.lastResult?.date===day?fresh.lastResult:null;
 fresh.lastResult={date:day,attempted:state.commands.length,failed:remaining.length,failedDevices:remaining,attempts:state.attempts,at:new Date().toISOString(),gaveUp:Boolean(remaining.length&&finalTry)};
 await putSunset(env,fresh);
 if(remaining.length&&finalTry&&!prior?.gaveUp){
  const names=await lightNames(env,remaining);
  await alert(env,'Lights: sunset on failed',`${remaining.length} light(s) could not be confirmed on for "${state.sceneName}" within an hour of sunset: ${names.join(', ')}. Tried ${state.attempts} times.`);
 }
 // A sunset Night Light is tracked for sunrise shutoff, exactly like tapping Night Light; later retries add to it.
 // Lights never confirmed on the last try are tracked too: an "off" at sunrise is harmless if they are already off.
 const track=finalTry?[...ok,...remaining]:ok;
 if(state.sceneName.trim().toLowerCase()==='night light'&&track.length){
  const auto=await getAuto(env);
  const keep=auto.active&&new Date(auto.active.at).getTime()>=target?auto.active.devices:[];
  auto.active={at:now.toISOString(),devices:[...new Set([...keep,...track])]};
  await putAuto(env,auto);
 }
}
export default {
 async scheduled(event,env,ctx){const when=event.scheduledTime?new Date(event.scheduledTime):new Date();ctx.waitUntil(Promise.allSettled([autoTick(env,when),kitchenTick(env,when),sunsetTick(env,when)]));},
 async fetch(request,env,ctx){
 const started=Date.now();

 const origin=request.headers.get('Origin');

 if(request.method==='OPTIONS')return new Response(null,{status:204,headers:{'Access-Control-Allow-Origin':ORIGIN,'Access-Control-Allow-Methods':'GET, POST, PUT, OPTIONS','Access-Control-Allow-Headers':'Authorization, Content-Type','Access-Control-Max-Age':'86400','Vary':'Origin'}});

 if(origin&&origin!==ORIGIN)return reply({error:'Origin not allowed'},403);

 if(!env.GOVEE_API_KEY||!env.LUMA_ACCESS_TOKEN)return reply({error:'Worker secrets not configured'},503);

 const path=new URL(request.url).pathname;

 if(!await authorized(request,env) && path!=='/auth/login')return reply({error:'Unauthorized'},401);

 try{

  if(path==='/auth/login'&&request.method==='POST'){

   if(!env.DB||!env.HOUSEHOLD_PASSWORD)return reply({error:'Authentication not configured'},503);

   const body=await request.json().catch(()=>null);

   if(!body||typeof body.password!=='string'||body.password.length>256)return reply({error:'Invalid login'},400);

   // Global rate limiting stored in D1. For household scale, 10 failures per 5-minute window.*

   const now=Math.floor(Date.now()/1000);

   const limiter=await env.DB.prepare('SELECT data FROM household_settings WHERE id=?').bind('_login_limiter').first();

   let state={window:now,failures:0};

   if(limiter){try{state=JSON.parse(limiter.data)}catch{}}

   if(now-state.window>=300)state={window:now,failures:0};

   if(state.failures>=10)return reply({error:'Too many login attempts; try again in a few minutes'},429);

   // Compare hashes rather than raw strings (the secret stays in encrypted Worker settings).*

   if(!sameToken(await sha256(body.password),await sha256(env.HOUSEHOLD_PASSWORD))){

    state.failures++;

    await env.DB.prepare('INSERT INTO household_settings(id,data,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=CURRENT_TIMESTAMP').bind('_login_limiter',JSON.stringify(state)).run();

    return reply({error:'Incorrect password'},401);

   }

   state={window:now,failures:0};

   await env.DB.prepare('INSERT INTO household_settings(id,data,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=CURRENT_TIMESTAMP').bind('_login_limiter',JSON.stringify(state)).run();

   const token=hex(crypto.getRandomValues(new Uint8Array(32)));

   const id=crypto.randomUUID(),expiresAt=now+SESSION_SECONDS;

   await env.DB.prepare('INSERT INTO household_sessions(id,token_hash,created_at,expires_at,last_used_at) VALUES(?,?,?,?,?)').bind(id,await sha256(token),now,expiresAt,now).run();

   return reply({token,expiresAt:new Date(expiresAt*1000).toISOString()});

  }

  // Sunrise automation endpoints (household authorization required).
  if(path==='/automation/sunrise'&&request.method==='GET'){
   if(!env.DB)return reply({error:'Database not configured'},503);
   const state=await getAuto(env);
   return reply({enabled:Boolean(state.enabled),offsetMinutes:SUN_OFFSET_MIN,activeCount:state.active?.devices?.length||0,lastRun:state.lastRun||null,lastResult:state.lastResult||null});
  }
  if(path==='/automation/sunrise'&&request.method==='PUT'){
   if(!env.DB)return reply({error:'Database not configured'},503);
   const body=await request.json().catch(()=>null);
   if(!body||typeof body.enabled!=='boolean')return reply({error:'Expected enabled boolean'},400);
   const state=await getAuto(env);
   state.enabled=body.enabled;
   await putAuto(env,state);
   return reply({ok:true,enabled:state.enabled});
  }
  if(path==='/automation/kitchen-off'&&request.method==='GET'){
   if(!env.DB)return reply({error:'Database not configured'},503);
   const state=await getKitchen(env);
   return reply({enabled:Boolean(state.enabled),offsetMinutes:SUN_OFFSET_MIN,lightCount:state.devices.length,nextRun:state.enabled?nextKitchen(state):null,lastRun:state.lastRun,lastResult:state.lastResult});
  }
  if(path==='/automation/kitchen-off'&&request.method==='PUT'){
   if(!env.DB)return reply({error:'Database not configured'},503);
   const body=await request.json().catch(()=>null);
   if(!body||typeof body.enabled!=='boolean'||!Array.isArray(body.devices)||body.devices.length>12||body.devices.some(id=>typeof id!=='string'||id.length>200)||new Set(body.devices).size!==body.devices.length)return reply({error:'Invalid kitchen settings'},400);
   if(body.enabled&&!body.devices.length)return reply({error:'No kitchen lights given'},400);
   if(body.devices.length){const inv=await fixtures(env,body.devices);if(body.devices.some(id=>!inv.map.has(id)))return reply({error:'Unknown fixture'},404);}
   const state=await getKitchen(env);
   // Turned on after this morning's time: start tomorrow, never switch the room off mid-morning.
   const now=new Date(),day=localDate(now),at=sunriseUTC(day);
   if(body.enabled&&!state.enabled&&at!==null&&now.getTime()>=at+SUN_OFFSET_MIN*60000){state.lastRun=day;state.remaining=[];}
   if(!body.enabled)state.remaining=[];
   Object.assign(state,{enabled:body.enabled,devices:body.devices});
   await putKitchen(env,state);
   return reply({ok:true,enabled:state.enabled,nextRun:state.enabled?nextKitchen(state):null});
  }
  if(path==='/automation/sunset'&&request.method==='GET'){
   if(!env.DB)return reply({error:'Database not configured'},503);
   const state=await getSunset(env);
   return reply({enabled:Boolean(state.enabled),offsetMinutes:state.offsetMinutes,sceneName:state.sceneName,lightCount:state.commands.length,nextRun:state.enabled?nextSunset(state):null,lastRun:state.lastRun,lastResult:state.lastResult});
  }
  if(path==='/automation/sunset'&&request.method==='PUT'){
   if(!env.DB)return reply({error:'Database not configured'},503);
   const body=await request.json().catch(()=>null);
   if(!body||typeof body.enabled!=='boolean'||!Number.isInteger(body.offsetMinutes)||body.offsetMinutes<-90||body.offsetMinutes>90||typeof body.sceneName!=='string'||body.sceneName.length>45||!validCommands(body.commands))return reply({error:'Invalid sunset settings'},400);
   if(body.enabled&&!body.commands.length)return reply({error:'That scene turns no lights on'},400);
   if(body.commands.length){const inv=await fixtures(env,body.commands.map(c=>c.device));if(body.commands.some(c=>!inv.map.has(c.device)))return reply({error:'Unknown fixture'},404);}
   const state=await getSunset(env);
   Object.assign(state,{enabled:body.enabled,offsetMinutes:body.offsetMinutes,sceneName:body.sceneName,commands:body.commands});
   await putSunset(env,state);
   return reply({ok:true,enabled:state.enabled,nextRun:state.enabled?nextSunset(state):null});
  }
  if(path==='/automation/night-activated'&&request.method==='POST'){
   if(!env.DB)return reply({error:'Database not configured'},503);
   const body=await request.json().catch(()=>null);
   if(!body||!Array.isArray(body.devices)||body.devices.length>12||body.devices.some(id=>typeof id!=='string'||id.length>200))return reply({error:'Invalid fixture list'},400);
   const ids=[...new Set(body.devices)];
   const valid=(await fixtures(env,ids)).map;
   if(ids.some(id=>!valid.has(id)))return reply({error:'Unknown fixture'},404);
   const state=await getAuto(env);
   state.active=ids.length?{at:new Date().toISOString(),devices:ids}:null;
   await putAuto(env,state);
   return reply({ok:true,activeCount:ids.length});
  }
  if(path==='/auth/session'&&request.method==='GET')return reply({ok:true});

  // Is the home bridge reachable? Shows the last bridge error seen by this Worker instance.
  if(path==='/bridge/health'&&request.method==='GET'){const h=await local(env,'/health');return reply({configured:Boolean(env.LOCAL_BRIDGE&&env.BRIDGE_TOKEN),tokenChars:String(env.BRIDGE_TOKEN||'').trim().length,tokenHex:/^[0-9a-f]+$/.test(String(env.BRIDGE_TOKEN||'').trim()),bridge:h,last:lastBridge});}

  if(path==='/auth/logout'&&request.method==='POST'){

   const token=bearer(request);

   if(/^[a-f0-9]{64}$/.test(token))await env.DB.prepare('DELETE FROM household_sessions WHERE token_hash=?').bind(await sha256(token)).run();

   return reply({ok:true});

  }



  // Dedicated scenes endpoint: independent of light settings, with atomic version checks.*

  if(path==='/scenes'&&request.method==='GET'){

   if(!env.DB)return reply({error:'Database not configured'},503);

   const item=await env.DB.prepare('SELECT data FROM household_settings WHERE id=?').bind('scenes_v47').first();

   if(item){const stored=JSON.parse(item.data);return reply({version:stored.version,scenes:stored.scenes});}

   // Seed from the previously uploaded household configuration without changing it.*

   const old=await env.DB.prepare('SELECT data FROM household_settings WHERE id=?').bind('shared_config').first();

   const config=old?JSON.parse(old.data):null;

   return reply({version:0,scenes:Array.isArray(config?.scenes)?config.scenes:[]});

  }

  if(path==='/scenes'&&request.method==='PUT'){

   if(!env.DB)return reply({error:'Database not configured'},503);

   const raw=await request.text();

   if(raw.length>100000)return reply({error:'Scenes too large'},413);

   let body;try{body=JSON.parse(raw)}catch{return reply({error:'Invalid JSON'},400)}

   if(!Number.isSafeInteger(body?.version)||body.version<0||!Array.isArray(body.scenes)||body.scenes.length>30||!body.scenes.every(s=>s&&typeof s.name==='string'&&s.name.length>0&&s.name.length<=45&&Array.isArray(s.lights)&&s.lights.length===12&&s.lights.every(l=>l&&/^#[0-9a-fA-F]{6}$/.test(l.color)&&Number.isInteger(l.brightness)&&l.brightness>=1&&l.brightness<=100&&(l.power===0||l.power===1)&&Number.isInteger(l.kelvin)&&l.kelvin>=2000&&l.kelvin<=9000&&['color','kelvin'].includes(l.mode))))return reply({error:'Invalid scenes payload'},400);

   const data=JSON.stringify({version:body.version+1,scenes:body.scenes});

   if(body.version===0){

    const result=await env.DB.prepare('INSERT INTO household_settings(id,data,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(id) DO NOTHING').bind('scenes_v47',data).run();

    if(!result.meta.changes)return reply({error:'Scene version conflict'},409);

   }else{

    const result=await env.DB.prepare("UPDATE household_settings SET data=?,updated_at=CURRENT_TIMESTAMP WHERE id='scenes_v47' AND json_extract(data,'$.version')=?").bind(data,body.version).run();

    if(!result.meta.changes)return reply({error:'Scene version conflict'},409);

   }

   return reply({ok:true,version:body.version+1});

  }

  if(path==='/settings'&&request.method==='GET'){

   if(!env.DB)return reply({error:'Database not configured'},503);

   const item=await env.DB.prepare('SELECT data,updated_at FROM household_settings WHERE id=?').bind('shared_config').first();

   return reply({exists:Boolean(item),data:item?JSON.parse(item.data):null,updatedAt:item?.updated_at||null});

  }

  if(path==='/settings'&&request.method==='PUT'){

   if(!env.DB)return reply({error:'Database not configured'},503);

   const raw=await request.text();

   if(raw.length>200000)return reply({error:'Settings too large'},413);

   let data;try{data=JSON.parse(raw)}catch{return reply({error:'Invalid JSON'},400)}

   if(!data||typeof data!=='object'||Array.isArray(data))return reply({error:'Settings must be an object'},400);

   await env.DB.prepare('INSERT INTO household_settings(id,data,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=CURRENT_TIMESTAMP').bind('shared_config',JSON.stringify(data)).run();

   return reply({ok:true});

  }

  if(path==='/devices'&&request.method==='GET'){

   const inv=await inventory(env,{fresh:true});

   const devices=[...inv.map.values()].map(d=>({device:d.device,sku:d.sku,deviceName:d.deviceName,capabilities:d.capabilities||[]}));

   return reply({devices,fastControl:true,batch:true,timings:{inventoryMs:Date.now()-started,inventorySource:inv.source,totalMs:Date.now()-started}});

  }

  if(path==='/status'&&request.method==='POST'){

   const body=await request.json().catch(()=>null);

   if(!body||!Array.isArray(body.devices)||body.devices.length<1||body.devices.length>12||body.devices.some(id=>typeof id!=='string'||id.length>200))return reply({error:'Provide 1–12 device IDs'},400);

   const ids=[...new Set(body.devices)];
   const states=await statusMany(env,ids);
   return reply({states,checkedAt:new Date().toISOString(),fastControl:true,batch:true,timings:{totalMs:Date.now()-started}});
  }

  if(path==='/control'&&request.method==='POST'){

   const body=await request.json().catch(()=>null);

   if(!body||typeof body.device!=='string'||!Object.hasOwn(CONTROL_TYPES,body?.instance)||!Number.isInteger(body.value))return reply({error:'Invalid command'},400);

   if(!validStep(body))return reply({error:'Value out of range'},400);

   const result=(await controlMany(env,[{device:body.device,steps:[{instance:body.instance,value:body.value}]}]))[body.device];
   if(result?.error==='Unknown fixture')return reply({error:'Fixture not found'},404);
   if(!result?.ok){if(/advertise/.test(result?.error||''))return reply({error:result.error},400);throw new Error(result?.error||'Control failed');}

   // Before replying (as in v5.2.1): the app may call /automation/night-activated next.
   await untrack(env,[body.device]).catch(()=>{});

   return reply({ok:true,result,fastControl:true,timings:{totalMs:Date.now()-started}});

  }

  // One request for a whole action: every fixture in parallel, each fixture's steps in order
  // (power, then brightness, then colour). Writes are never retried: a light may already have acted.
  if(path==='/batch'&&request.method==='POST'){

   const body=await request.json().catch(()=>null);

   const items=body?.commands;

   if(!Array.isArray(items)||items.length<1||items.length>12||items.some(c=>!c||typeof c.device!=='string'||c.device.length>200||!Array.isArray(c.steps)||c.steps.length<1||c.steps.length>4||!c.steps.every(validStep))||new Set(items.map(c=>c.device)).size!==items.length)return reply({error:'Invalid batch'},400);

   // v5.7: an unknown light (e.g. re-added in the Govee app) fails only itself; the others still report.
   const results=await controlMany(env,items);

   // Any fixture that received at least one command counts as manually changed.
   const touched=items.filter(c=>results[c.device].steps>0).map(c=>c.device);
   if(!body.keepTracking)ctx?.waitUntil(untrack(env,touched).catch(()=>{}));

   const failed=Object.values(results).filter(r=>!r.ok).length;

   return reply({ok:failed===0,results,fastControl:true,batch:true,timings:{totalMs:Date.now()-started}});

  }

  return reply({error:'Not found'},404);

 }catch(e){return reply({error:String(e.message||e)},502)}

}};