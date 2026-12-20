import sys, os, json, threading, time, urllib.request, importlib.util
import tempfile; _d=tempfile.mkdtemp(); os.makedirs(_d+'/state'); open(_d+'/token','w').write('tok'); open(_d+'/state/account.json','w').write(json.dumps({'client':'sbx','token':'t','accountId':'1','topic':'GA/acct','endpoint':'x'}))
os.environ.update(GOVEE_STATE_DIR=_d+'/state', BRIDGE_TOKEN_FILE=_d+'/token', BRIDGE_PORT='18056')
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import goveeapp
def ext(t): return {'deviceSettings':json.dumps({'topic':t}),'lastDeviceData':json.dumps({'online':True})}
goveeapp.device_list=lambda a,s:[{'sku':'H601A','device':'AA:%02d'%i,'deviceName':'L%d'%i,'deviceExt':ext('GD/%d'%i)} for i in range(12)]+[{'sku':'H6000','device':'X'}]
spec=importlib.util.spec_from_file_location('gb',os.path.join(os.path.dirname(os.path.abspath(__file__)),'govee-bridge.py')); gb=importlib.util.module_from_spec(spec); spec.loader.exec_module(gb)
sent=[]
class FakeInfo: rc=0
class Fake:
    def publish(self,topic,payload,qos=0):
        m=json.loads(payload)['msg']; sent.append((topic,m))
        dev='AA:%02d'%int(topic.split('/')[1])
        if dev!='AA:11':  # light 11 never answers
            def reply():
                time.sleep(0.05)
                st={'onOff':1,'brightness':40} if m['cmd']=='status' else None
                br._on_message(None,None,type('M',(),{'payload':json.dumps({'msg':json.dumps({'device':dev,'transaction':m['transaction'],'cmd':m['cmd'],**({'state':st} if st else {})})})})())
            threading.Thread(target=reply).start()
        return FakeInfo()
gb.Bridge._mqtt=lambda self: Fake()
br=gb.Bridge(); br.connected=True; gb.BR=br
gb.RESEND_AFTER_S=0.5
srv=gb.Server(('127.0.0.1',18056),gb.Handler); threading.Thread(target=srv.serve_forever,daemon=True).start()
def call(method,path,body=None,tok='tok'):
    r=urllib.request.Request('http://127.0.0.1:18056'+path,method=method,data=json.dumps(body).encode() if body else None,headers={'Authorization':'Bearer '+tok})
    try:
        with urllib.request.urlopen(r) as x: return x.status,json.loads(x.read())
    except urllib.error.HTTPError as e: return e.code,json.loads(e.read())
print(call('GET','/health',tok='bad'))
print(call('GET','/health'))
print(len(call('GET','/devices')[1]['devices']))
ids=['AA:%02d'%i for i in range(12)]
t=time.time();c,r=call('POST','/batch',{'commands':[{'device':d,'steps':[{'instance':'powerSwitch','value':1},{'instance':'colorTemperatureK','value':2700}]} for d in ids]});print(c,round(time.time()-t,2),r['ok'],r['results']['AA:00'],r['results']['AA:11'])
print(sent[0], sent[1][1]['data'])
time.sleep(1); print('resends to 11:',sum(1 for tp,m in sent if tp=='GD/11'))
t=time.time();c,r=call('POST','/status',{'devices':ids});print(c,round(time.time()-t,2),r['states']['AA:00'],r['states']['AA:11'])
print(call('POST','/batch',{'commands':[{'device':'ZZ','steps':[{'instance':'powerSwitch','value':1}]}]}))
print(call('POST','/batch',{'commands':[{'device':'AA:00','steps':[{'instance':'brightness','value':0}]}]}))
