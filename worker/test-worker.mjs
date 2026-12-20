const keep=setInterval(()=>{},1000);
const w=(await import(new URL('./luma-govee-bridge.js',import.meta.url).href)).default;
const ids=['A','B','C'];
let goveeCalls=[];let goveeMode='ok';
globalThis.fetch=async(url,opt)=>{goveeCalls.push(url.split('/v1')[1]);
 if(goveeMode==='hang'){await new Promise((r,j)=>opt.signal.addEventListener('abort',()=>j(Object.assign(new Error('t'),{name:'TimeoutError'}))));}
 if(url.endsWith('/user/devices'))return new Response(JSON.stringify({code:200,data:ids.map(d=>({sku:'H601A',device:d,capabilities:[{type:'devices.capabilities.on_off',instance:'powerSwitch'},{type:'devices.capabilities.range',instance:'brightness'}]}))}));
 if(url.endsWith('/device/state'))return new Response(JSON.stringify({code:200,payload:{capabilities:[{type:'devices.capabilities.online',instance:'online',state:{value:true}},{type:'devices.capabilities.on_off',instance:'powerSwitch',state:{value:1}}]}}));
 return new Response(JSON.stringify({code:200}));};
function bridge(mode){return {fetch:async(url,opt)=>{const b=JSON.parse(opt.body||'null');
 if(mode==='down')throw new Error('no tunnel');
 if(url.endsWith('/batch'))return new Response(JSON.stringify({results:Object.fromEntries(b.commands.map(c=>[c.device,{ok:true,steps:c.steps.length,acked:mode==='ok'||c.device!=='C',ms:200}]))}));
 if(url.endsWith('/status'))return new Response(JSON.stringify({states:Object.fromEntries(b.devices.map(d=>[d,mode==='ok'||d!=='C'?{online:true,power:true,brightness:50}:{online:null}]))}));}}}
const env=(m)=>({GOVEE_API_KEY:'k',LUMA_ACCESS_TOKEN:'x'.repeat(64),BRIDGE_TOKEN:'b',...(m?{LOCAL_BRIDGE:bridge(m)}:{})});
async function call(e,path,body){const r=await w.fetch(new Request('https://w'+path,{method:'POST',headers:{Authorization:'Bearer '+'x'.repeat(64),Origin:'https://mark5467.github.io'},body:JSON.stringify(body)}),e,{waitUntil(){}});return [r.status,await r.json()];}
const batch={commands:ids.map(d=>({device:d,steps:[{instance:'powerSwitch',value:1}]})),keepTracking:true};
for(const [label,m,gm] of [['home all ok','ok','ok'],['bridge down','down','ok'],['C unacked, cloud ok','partial','ok'],['C unacked, cloud hangs','partial','hang'],['no binding',null,'ok']]){
 goveeCalls=[];goveeMode=gm;const t=Date.now();
 const [st,r]=await call(env(m),'/batch',batch);
 console.log(label,st,r.ok,JSON.stringify(Object.fromEntries(Object.entries(r.results).map(([k,v])=>[k,v.via+(v.confirmed===false?'?':'')+(v.ok?'':'!')]))),'govee:',goveeCalls.length,Date.now()-t,'ms');
}
goveeCalls=[];goveeMode='ok';
let [st,r]=await call(env('partial'),'/status',{devices:ids});console.log('status',st,JSON.stringify(r.states),'govee:',goveeCalls);
[st,r]=await call(env('ok'),'/batch',{commands:[{device:'Z',steps:[{instance:'powerSwitch',value:1}]}]});console.log('unknown',st,r);
clearInterval(keep);
