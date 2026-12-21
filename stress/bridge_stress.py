#!/usr/bin/env python3
"""Stress test for the real EliteDesk bridge code (bridge/govee-bridge.py) with Govee faked out.

The bridge's own HTTP server, threads, ack bookkeeping and validation run unchanged. Only the
outside world is replaced: paho MQTT -> a fake broker with 12 simulated lights (latency, lost
commands, lost acks, disconnects); goveeapp -> a fake account/device list (can fail or change).

usage: python3 bridge_stress.py --minutes 300 --out results/bridge.jsonl
"""
import argparse, gc, importlib.util, json, os, random, resource, sys, tempfile, threading, time, types, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE = os.path.join(HERE, '..', 'bridge', 'govee-bridge.py')
ap = argparse.ArgumentParser()
ap.add_argument('--minutes', type=float, default=10)
ap.add_argument('--out', default='results/bridge.jsonl')
args = ap.parse_args()
R = random.Random(20261221)

IDS = ['AA:BB:CC:DD:EE:%02d:60:1A' % (10 + i) for i in range(12)]
WORLD = {'deliver_loss': 0.01, 'ack_loss': 0.02, 'lat': 0.15, 'connected': True, 'offline': set(),
         'list_fail': False, 'list_ids': list(IDS), 'flap': 0.0}
LIGHTS = {i: {'power': 0, 'brightness': 80, 'online': True} for i in IDS}
COUNT = {'published': 0, 'delivered': 0, 'acks': 0}


# ---- fake paho ------------------------------------------------------------
class Info:
    def __init__(self, rc): self.rc = rc


class FakeClient:
    def __init__(self, *a, **k):
        self.on_connect = self.on_disconnect = self.on_message = None
        self.lock = threading.Lock()

    def tls_set(self, **k): pass
    def reconnect_delay_set(self, *a): pass
    def subscribe(self, t): pass
    def loop_start(self): threading.Thread(target=self._connect_later, daemon=True).start()

    def connect_async(self, *a, **k): pass

    def _connect_later(self):
        time.sleep(0.2)
        if self.on_connect: self.on_connect(self, None, {}, 0)

    def drop(self):
        WORLD['connected'] = False
        if self.on_disconnect: self.on_disconnect(self, None, 1)

    def reconnect(self):
        WORLD['connected'] = True
        if self.on_connect: self.on_connect(self, None, {}, 0)

    def publish(self, topic, payload, qos=0):
        COUNT['published'] += 1
        if not WORLD['connected']:
            return Info(4)  # MQTT_ERR_NO_CONN
        m = json.loads(payload)['msg']
        dev = topic.split('/')[-1]
        threading.Thread(target=self._device, args=(dev, m), daemon=True).start()
        return Info(0)

    def _device(self, dev, m):
        light = LIGHTS.get(dev)
        if not light or dev in WORLD['offline'] or R.random() < WORLD['deliver_loss']:
            return
        time.sleep(R.lognormvariate(0, 0.5) * WORLD['lat'])
        COUNT['delivered'] += 1
        if m['cmd'] == 'turn': light['power'] = m['data']['val']
        elif m['cmd'] == 'brightness': light['brightness'] = m['data']['val']
        if R.random() < WORLD['ack_loss'] or not WORLD['connected']:
            return
        time.sleep(R.lognormvariate(0, 0.5) * 0.06)
        reply = {'msg': json.dumps({'device': dev, 'transaction': m['transaction'], 'cmd': m['cmd'],
                                    'state': {'onOff': light['power'], 'brightness': light['brightness']}})}
        COUNT['acks'] += 1
        if self.on_message:
            self.on_message(self, None, types.SimpleNamespace(payload=json.dumps(reply).encode()))


paho = types.ModuleType('paho'); paho_mqtt = types.ModuleType('paho.mqtt'); client_mod = types.ModuleType('paho.mqtt.client')
client_mod.Client = FakeClient; client_mod.MQTT_ERR_SUCCESS = 0
client_mod.CallbackAPIVersion = types.SimpleNamespace(VERSION1=1)
paho.mqtt = paho_mqtt; paho_mqtt.client = client_mod
sys.modules.update({'paho': paho, 'paho.mqtt': paho_mqtt, 'paho.mqtt.client': client_mod})

# ---- fake goveeapp --------------------------------------------------------
ga = types.ModuleType('goveeapp')
ga.load_state = lambda d: {'accountId': 1, 'client': 'c', 'topic': 'GA/acct', 'endpoint': 'x', 'token': 't'}


def device_list(acct, d):
    if WORLD['list_fail']:
        raise RuntimeError('no device list (HTTP 401: token expired; login needs email code)')
    return [{'device': i, 'sku': 'H601A', 'deviceName': 'Light %d' % n,
             'deviceExt': {'deviceSettings': json.dumps({'topic': 'GD/' + i}), 'lastDeviceData': json.dumps({'online': True})}}
            for n, i in enumerate(WORLD['list_ids'])]


ga.device_list = device_list
ga.save_devices = lambda d, x: None
ga.load_devices = lambda d: {}
sys.modules['goveeapp'] = ga

tmp = tempfile.mkdtemp()
TOKEN = 'b' * 64
with open(os.path.join(tmp, 'token'), 'w') as f: f.write(TOKEN + '\n')
os.environ.update({'BRIDGE_TOKEN_FILE': os.path.join(tmp, 'token'), 'GOVEE_STATE_DIR': tmp, 'BRIDGE_PORT': '0'})
spec = importlib.util.spec_from_file_location('govee_bridge', BRIDGE)
gb = importlib.util.module_from_spec(spec)
sys.modules['govee_bridge'] = gb
spec.loader.exec_module(gb)
gb.log.setLevel('WARNING')

gb.BR = gb.Bridge()
srv = gb.Server(('127.0.0.1', 0), gb.Handler)
srv.handle_error = lambda req, addr: HANDLER_ERRORS.append(str(sys.exc_info()[1])[:200])
HANDLER_ERRORS = []
PORT = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
time.sleep(0.5)


def call(path, body=None, token=TOKEN, timeout=2.5):
    req = urllib.request.Request('http://127.0.0.1:%d%s' % (PORT, path), method='POST' if body is not None else 'GET',
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read()), time.time() - t
    except urllib.error.HTTPError as e:
        return e.code, None, time.time() - t
    except Exception as e:  # timeout, reset: the Worker would fall back to the cloud
        return 'error:' + type(e).__name__, None, time.time() - t


STATS = {}
LAST = {}
def bump(k, n=1): STATS[k] = STATS.get(k, 0) + n


def batch_job(ids):
    cmds = []
    for i in ids:
        if R.random() < 0.5: cmds.append({'device': i, 'steps': [{'instance': 'powerSwitch', 'value': 1 - LIGHTS[i]['power']}]})
        else: cmds.append({'device': i, 'steps': [{'instance': 'powerSwitch', 'value': 1}, {'instance': 'brightness', 'value': R.randint(1, 100)}, {'instance': 'colorRgb', 'value': R.randint(0, 0xffffff)}]})
    me = object()
    for c in cmds: LAST[c['device']] = me
    st, j, dt = call('/batch', {'commands': cmds})
    bump('batch %s' % st); bump('batch slow >2.5s' if dt >= 2.5 else 'batch <2.5s')
    if st == 200:
        time.sleep(5)  # bridge resend window
        for c in cmds:
            if LAST.get(c['device']) is not me:
                bump('light skipped (another phone changed it)'); continue
            want = c['steps'][0]['value'] if c['steps'][0]['instance'] == 'powerSwitch' else None
            truth = LIGHTS[c['device']]['power'] == want and (len(c['steps']) == 1 or LIGHTS[c['device']]['brightness'] == c['steps'][1]['value'])
            r = j['results'].get(c['device'], {})
            acked = r.get('acked')
            if acked and not truth and os.environ.get('DEBUG'): print('WRONG', c, LIGHTS[c['device']], r, file=sys.stderr)
            bump('light acked+correct' if acked and truth else 'light acked but WRONG' if acked else 'light unacked, changed anyway' if truth else 'light unacked, not changed')
    return dt


def status_job(_ids=None):
    ids = R.sample(IDS, R.choice([6, 12]))
    st, j, dt = call('/status', {'devices': ids})
    bump('status %s' % st)
    if st == 200:
        for i in ids:
            s = j['states'][i]
            real = LIGHTS[i]
            if i in WORLD['offline'] and s['online']: bump('status: unplugged light shown online')
            elif s['online'] and s['power'] is not None and s['power'] != bool(real['power']) and i not in WORLD['offline']: bump('status: wrong power')
    return dt


# Chaos thread: disconnects, offline lights, device-list failures, inventory changes.
CHAOS = {'phase': 'calm'}
def chaos():
    while True:
        time.sleep(R.uniform(20, 60))
        ev = R.choice(['drop', 'offline', 'listfail', 'relist', 'lossy', 'calm', 'flapstorm'])
        CHAOS['phase'] = ev
        if ev == 'drop':
            gb.BR.client.drop(); time.sleep(R.uniform(2, 15)); gb.BR.client.reconnect()
        elif ev == 'offline':
            WORLD['offline'] = set(R.sample(IDS, 2))
        elif ev == 'listfail':
            WORLD['list_fail'] = True; gb.BR.refresh_devices(); WORLD['list_fail'] = False
        elif ev == 'relist':
            # Light removed from the account while requests are in flight, then back.
            WORLD['list_ids'] = IDS[:-1]; gb.BR.refresh_devices(); time.sleep(10); WORLD['list_ids'] = list(IDS); gb.BR.refresh_devices()
        elif ev == 'lossy':
            WORLD.update(deliver_loss=0.2, ack_loss=0.2); time.sleep(30); WORLD.update(deliver_loss=0.01, ack_loss=0.02)
        elif ev == 'flapstorm':
            for _ in range(10):
                gb.BR.client.drop(); time.sleep(0.5); gb.BR.client.reconnect(); time.sleep(1)
        else:
            WORLD['offline'] = set()


threading.Thread(target=chaos, daemon=True).start()

os.makedirs(os.path.dirname(args.out) or '.', exist_ok=True)
end = time.time() + args.minutes * 60
pool = ThreadPoolExecutor(max_workers=8)
lat = []
nxt = time.time() + float(os.environ.get('FIRST_REPORT', 60))
# Edge cases once at the start.
edge = {
    'wrong token': call('/health', token='x' * 64)[0],
    'unknown light in batch': call('/batch', {'commands': [{'device': 'nope', 'steps': [{'instance': 'powerSwitch', 'value': 1}]}]})[0],
    'one unknown in 12': call('/batch', {'commands': [{'device': i, 'steps': [{'instance': 'powerSwitch', 'value': 1}]} for i in IDS[:11]] + [{'device': 'nope', 'steps': [{'instance': 'powerSwitch', 'value': 1}]}]})[0],
    'huge body': call('/batch', {'commands': [{'device': 'x' * 30000, 'steps': []}]})[0],
    'not json': call('/status', 'x')[0],
}
while time.time() < end:
    # Concurrent jobs get separate lights, so each light's last command is known.
    n = R.choice([1, 1, 2, 4, 8]); pool_ids = R.sample(IDS, 12); size = max(1, 12 // n) if n > 1 else R.choice([1, 6, 12])
    futs = [pool.submit(R.choice([batch_job, batch_job, status_job]), pool_ids[k * size:(k + 1) * size] or pool_ids[:1]) for k in range(n)]
    for f in futs:
        try: lat.append(f.result())
        except Exception as e: bump('harness error ' + type(e).__name__)
    time.sleep(R.uniform(0.2, 2))
    if time.time() >= nxt or time.time() >= end:
        nxt = time.time() + 300
        gc.collect()
        lat.sort()
        rec = {'t': time.strftime('%H:%M:%S'), 'phase': CHAOS['phase'], 'acks_dict': len(gb.BR.acks), 'pending': len(gb.BR.pending),
               'threads': threading.active_count(), 'rss_mb': round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1),
               'p50': round(lat[len(lat) // 2], 3) if lat else None, 'p99': round(lat[int(len(lat) * .99)], 3) if lat else None,
               'handler_errors': len(HANDLER_ERRORS), 'handler_error_samples': HANDLER_ERRORS[-3:], 'stats': dict(STATS), 'edge': edge, 'count': dict(COUNT)}
        with open(args.out, 'a') as f: f.write(json.dumps(rec) + '\n')
        print(json.dumps(rec), flush=True)
