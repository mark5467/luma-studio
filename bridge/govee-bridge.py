#!/usr/bin/env python3
"""Shagbark Govee bridge: controls the H601A lights through Govee's app channel
(AWS IoT MQTT), the path the Govee Home app uses, instead of the public OpenAPI.

The Cloudflare Worker calls this first (through a private tunnel) and falls back
to the OpenAPI when this does not answer. Listens on 127.0.0.1 only.

API (all need "Authorization: Bearer <bridge token>"):
  GET  /health                      -> {ok, mqtt, devices, lastMessageAgoS}
  GET  /devices                     -> {devices:[{device, sku, name}]}
  POST /batch  {commands:[{device, steps:[{instance, value}]}]}  (same as Worker)
  POST /status {devices:[ids]}      -> {states:{id:{online, power, brightness}}}

Login state comes from govee-login (see login.py); this never sees a prompt.
"""
import hmac, http.server, json, logging, math, os, socketserver, ssl, sys, threading, time, uuid
import urllib.request, urllib.error

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import goveeapp  # noqa: E402

import paho.mqtt.client as mqtt  # noqa: E402

STATE_DIR = os.environ.get('GOVEE_STATE_DIR', '/var/lib/shagbark-govee')
PORT = int(os.environ.get('BRIDGE_PORT', '8056'))
TOKEN = open(os.environ.get('BRIDGE_TOKEN_FILE', '/etc/shagbark/govee-bridge.token')).read().strip()
SKU = 'H601A'
ACK_WAIT_S = 1.5      # how long /batch waits for device acks before answering
STATUS_WAIT_S = 1.5   # how long /status waits for fresh status replies
RESEND_AFTER_S = 4.0  # resend a command once if the device did not ack (#1370 in homebridge-govee)

log = logging.getLogger('govee-bridge')
logging.basicConfig(level=logging.INFO, format='%(levelname)s %(message)s')


def k2rgb(k):
    """Approximate RGB for a colour temperature (Tanner Helland)."""
    t = max(1000, min(40000, k)) / 100
    if t <= 66:
        r = 255
        g = 99.4708025861 * math.log(t) - 161.1195681661
        b = 0 if t <= 19 else 138.5177312231 * math.log(t - 10) - 305.0447927307
    else:
        r = 329.698727446 * ((t - 60) ** -0.1332047592)
        g = 288.1221695283 * ((t - 60) ** -0.0755148492)
        b = 255
    c = lambda v: int(max(0, min(255, round(v))))
    return c(r), c(g), c(b)


def aws_msg(step):
    """Worker step -> Govee app command (cmd, data)."""
    inst, v = step['instance'], step['value']
    if inst == 'powerSwitch':
        return 'turn', {'val': 1 if v else 0}
    if inst == 'brightness':
        return 'brightness', {'val': v}  # H601A counts 0-100 over AWS
    if inst == 'colorRgb':
        r, g, b = (v >> 16) & 255, (v >> 8) & 255, v & 255
        return 'colorwc', {'color': {'r': r, 'g': g, 'b': b}, 'colorTemInKelvin': 0}
    if inst == 'colorTemperatureK':
        r, g, b = k2rgb(v)
        return 'colorwc', {'color': {'r': r, 'g': g, 'b': b}, 'colorTemInKelvin': v}
    raise ValueError('unsupported ' + inst)


LIMITS = {'powerSwitch': (0, 1), 'brightness': (1, 100), 'colorRgb': (0, 16777215), 'colorTemperatureK': (2000, 9000)}


def valid_step(s):
    if not isinstance(s, dict) or s.get('instance') not in LIMITS or type(s.get('value')) is not int:
        return False
    lo, hi = LIMITS[s['instance']]
    return lo <= s['value'] <= hi


class Bridge:
    def __init__(self):
        self.acct = goveeapp.load_state(STATE_DIR)
        self.lock = threading.Lock()
        self.devices = {}        # id -> {device, sku, name, topic, online}
        self.state = {}          # id -> {power, brightness, at}
        self.acks = {}           # transaction -> threading.Event
        self.pending = {}        # device -> (transaction, topic, msg, attempt)
        self.connected = False
        self.last_msg = 0.0
        self.seq = 0
        self.refresh_devices()
        self.client = self._mqtt()

    # ---- inventory -------------------------------------------------------
    def refresh_devices(self):
        try:
            devs = goveeapp.device_list(self.acct, STATE_DIR)
        except Exception as e:  # keep the last good list
            log.warning('device list failed: %s', e)
            if not self.devices:
                self.devices = goveeapp.load_devices(STATE_DIR)
            return
        new = {}
        for d in devs:
            if d.get('sku') != SKU:
                continue
            ext = d.get('deviceExt') or {}
            try:
                settings = json.loads(ext.get('deviceSettings') or '{}')
                last = json.loads(ext.get('lastDeviceData') or '{}')
            except ValueError:
                settings, last = {}, {}
            if not settings.get('topic'):
                continue
            new[d['device']] = {'device': d['device'], 'sku': d['sku'], 'name': d.get('deviceName', ''),
                                'topic': settings['topic'], 'online': bool(last.get('online', True))}
        if new:
            self.devices = new
            goveeapp.save_devices(STATE_DIR, new)
        log.info('inventory: %d %s lights', len(self.devices), SKU)

    # ---- MQTT ------------------------------------------------------------
    def _mqtt(self):
        cid = 'AP/%s/%s' % (self.acct['accountId'], self.acct['client'])
        try:
            c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION1, client_id=cid, clean_session=True)
        except AttributeError:  # paho 1.x
            c = mqtt.Client(client_id=cid, clean_session=True)
        c.tls_set(certfile=os.path.join(STATE_DIR, 'iot-cert.pem'), keyfile=os.path.join(STATE_DIR, 'iot-key.pem'),
                  tls_version=ssl.PROTOCOL_TLS_CLIENT)
        c.on_connect = self._on_connect
        c.on_disconnect = lambda *_a: self._set_conn(False)
        c.on_message = self._on_message
        c.reconnect_delay_set(1, 60)
        c.connect_async(self.acct['endpoint'], 8883, keepalive=60)
        c.loop_start()
        return c

    def _set_conn(self, v):
        self.connected = v
        log.info('mqtt %s', 'connected' if v else 'disconnected')

    def _on_connect(self, c, _u, _f, rc):
        if rc == 0:
            c.subscribe(self.acct['topic'])
            self._set_conn(True)
        else:
            log.warning('mqtt connect rc=%s', rc)

    def _on_message(self, _c, _u, m):
        self.last_msg = time.time()
        try:
            p = json.loads(m.payload)
            if isinstance(p.get('msg'), str):
                p = json.loads(p['msg'])
            elif isinstance(p.get('msg'), dict):
                p = p['msg']
        except ValueError:
            return
        dev, tx = p.get('device'), p.get('transaction')
        if tx in self.acks:
            self.acks[tx].set()
        with self.lock:
            pend = self.pending.get(dev)
            if pend and pend[0] == tx:
                del self.pending[dev]
        st = p.get('state')
        if dev and isinstance(st, dict):
            cur = self.state.setdefault(dev, {})
            if 'onOff' in st:
                cur['power'] = st['onOff'] in (1, 17)
            if 'brightness' in st and isinstance(st['brightness'], int):
                cur['brightness'] = max(0, min(100, st['brightness']))
            cur['at'] = time.time()
            if dev in self.devices:
                self.devices[dev]['online'] = True

    def _tx(self):
        with self.lock:
            self.seq = (self.seq + 1) % 1000
            return 'v_%d%03d' % (int(time.time() * 1000), self.seq)

    def publish(self, dev, cmd, data, typ=1, cmd_version=0):
        tx = self._tx()
        msg = {'msg': {'cmd': cmd, 'cmdVersion': cmd_version, 'data': data, 'transaction': tx, 'type': typ,
                       'accountTopic': self.acct['topic']}}
        ev = threading.Event()
        self.acks[tx] = ev
        info = self.client.publish(self.devices[dev]['topic'], json.dumps(msg), qos=0)
        if info.rc != mqtt.MQTT_ERR_SUCCESS:
            del self.acks[tx]
            raise RuntimeError('publish failed rc=%s' % info.rc)
        return tx, ev, msg

    def _resend_later(self, dev, tx, msg):
        def run():
            time.sleep(RESEND_AFTER_S)
            with self.lock:
                still = self.pending.get(dev)
                if not still or still[0] != tx:
                    return
                del self.pending[dev]
            log.info('no ack from %s, resending once', dev[-5:])
            retry = json.loads(json.dumps(msg))
            retry['msg']['transaction'] = self._tx()
            self.client.publish(self.devices[dev]['topic'], json.dumps(retry), qos=0)
        threading.Thread(target=run, daemon=True).start()

    # ---- API actions -----------------------------------------------------
    def batch(self, commands):
        t0 = time.time()
        results, waits = {}, []
        for c in commands:
            dev = c['device']
            sent = 0
            try:
                tx = ev = msg = None
                for s in c['steps']:
                    cmd, data = aws_msg(s)
                    tx, ev, msg = self.publish(dev, cmd, data)
                    sent += 1
                with self.lock:
                    self.pending[dev] = (tx, msg)
                self._resend_later(dev, tx, msg)
                waits.append((dev, ev))
                results[dev] = {'ok': True, 'steps': sent}
            except Exception as e:
                results[dev] = {'ok': False, 'steps': sent, 'error': str(e)}
        deadline = t0 + ACK_WAIT_S
        for dev, ev in waits:
            results[dev]['acked'] = ev.wait(max(0, deadline - time.time()))
        for r in results.values():
            r['ms'] = int((time.time() - t0) * 1000)
        return results

    def status(self, ids):
        t0 = time.time()
        evs = {}
        for dev in ids:
            try:
                _tx, ev, _m = self.publish(dev, 'status', {}, typ=0)
                evs[dev] = ev
            except Exception:
                pass
        for dev, ev in evs.items():
            ev.wait(max(0, t0 + STATUS_WAIT_S - time.time()))
        out = {}
        for dev in ids:
            st, d = self.state.get(dev, {}), self.devices[dev]
            fresh = st.get('at', 0) >= t0 - 300
            online = True if fresh else (d['online'] if st else None)
            out[dev] = {'online': online,
                        'power': st.get('power') if online else None,
                        'brightness': st.get('brightness') if online else None}
        return out


BR = None


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = 'shagbark-govee'

    def log_message(self, fmt, *a):
        log.info('%s %s', self.command, fmt % a)

    def _send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _auth(self):
        got = (self.headers.get('Authorization') or '').replace('Bearer ', '', 1)
        return hmac.compare_digest(got.encode(), TOKEN.encode())

    def _body(self):
        n = int(self.headers.get('Content-Length') or 0)
        if n > 20000:
            return None
        try:
            return json.loads(self.rfile.read(n) or b'null')
        except ValueError:
            return None

    def do_GET(self):
        if not self._auth():
            return self._send(401, {'error': 'Unauthorized'})
        if self.path == '/health':
            return self._send(200 if BR.connected else 503,
                              {'ok': BR.connected, 'mqtt': BR.connected, 'devices': len(BR.devices),
                               'lastMessageAgoS': int(time.time() - BR.last_msg) if BR.last_msg else None})
        if self.path == '/devices':
            return self._send(200, {'devices': [{k: d[k] for k in ('device', 'sku', 'name')} for d in BR.devices.values()]})
        self._send(404, {'error': 'Not found'})

    def do_POST(self):
        if not self._auth():
            return self._send(401, {'error': 'Unauthorized'})
        if not BR.connected:
            return self._send(503, {'error': 'Govee app channel not connected'})
        b = self._body()
        if self.path == '/batch':
            items = (b or {}).get('commands') if isinstance(b, dict) else None
            if (not isinstance(items, list) or not 1 <= len(items) <= 12
                    or any(not isinstance(c, dict) or not isinstance(c.get('device'), str)
                           or not isinstance(c.get('steps'), list) or not 1 <= len(c['steps']) <= 4
                           or not all(valid_step(s) for s in c['steps']) for c in items)
                    or len({c['device'] for c in items}) != len(items)):
                return self._send(400, {'error': 'Invalid batch'})
            # An unknown light (re-added in the Govee app) fails only itself; the Worker sends it over the cloud.
            known = [c for c in items if c['device'] in BR.devices]
            res = BR.batch(known) if known else {}
            for c in items:
                if c['device'] not in BR.devices:
                    res[c['device']] = {'ok': False, 'steps': 0, 'acked': False, 'error': 'Unknown fixture', 'ms': 0}
            return self._send(200, {'ok': all(r['ok'] for r in res.values()), 'results': res, 'via': 'app-channel'})
        if self.path == '/status':
            ids = (b or {}).get('devices') if isinstance(b, dict) else None
            if not isinstance(ids, list) or not 1 <= len(ids) <= 12 or any(not isinstance(i, str) for i in ids):
                return self._send(400, {'error': 'Provide 1-12 device IDs'})
            ids = list(dict.fromkeys(ids))
            known = [i for i in ids if i in BR.devices]
            states = BR.status(known) if known else {}
            for i in ids:
                states.setdefault(i, {'online': None, 'power': None, 'brightness': None})
            return self._send(200, {'states': states, 'via': 'app-channel'})
        self._send(404, {'error': 'Not found'})


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def main():
    global BR
    BR = Bridge()

    def hourly():
        while True:
            time.sleep(3600)
            BR.refresh_devices()
    threading.Thread(target=hourly, daemon=True).start()
    srv = Server(('127.0.0.1', PORT), Handler)
    log.info('listening on 127.0.0.1:%d', PORT)
    srv.serve_forever()


if __name__ == '__main__':
    main()
