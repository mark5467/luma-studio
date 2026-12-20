"""Govee app account calls (app2.govee.com), the ones the Govee Home app makes.
Method follows homebridge-govee (lib/connection/http.js), which drives H601A
lights over this channel. Undocumented by Govee: may change without notice.
"""
import base64, hashlib, json, os, subprocess, tempfile, time, urllib.request, urllib.error

APP_VERSION = '7.4.10'
UA = 'GoveeHome/%s (com.ihoment.GoVeeSensor; build:8; iOS 26.5.0) Alamofire/5.11.0' % APP_VERSION
BASE = 'https://app2.govee.com'
CRED_FILE = os.environ.get('GOVEE_CRED_FILE', '/etc/shagbark/govee-login.json')


class NeedCode(Exception):
    """Govee emailed a verification code; log in again with it."""


def client_id(email):
    return 'sb' + hashlib.sha256(email.lower().encode()).hexdigest()[:30]


def _call(method, path, cid, body=None, token=None, timeout=20):
    h = {'appVersion': APP_VERSION, 'clientId': cid, 'clientType': '1', 'iotVersion': '0',
         'timestamp': str(int(time.time() * 1000)), 'User-Agent': UA, 'Content-Type': 'application/json'}
    if token:
        h['Authorization'] = 'Bearer ' + token
    req = urllib.request.Request(BASE + path, method=method, headers=h,
                                 data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b'{}')
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b'{}')
        except ValueError:
            return e.code, {}


def login(email, password, code=None):
    """Returns account dict incl. IoT cert (p12, base64). Raises NeedCode on 2FA."""
    cid = client_id(email)
    body = {'email': email, 'password': password, 'client': cid}
    if code:
        body['code'] = code
    st, res = _call('POST', '/account/rest/account/v2/login', cid, body)
    if res.get('status') == 454:
        if code:
            raise RuntimeError('Govee rejected the verification code')
        _call('POST', '/account/rest/account/v1/verification', cid, {'type': 8, 'email': email})
        raise NeedCode()
    c = res.get('client') or {}
    if not c.get('token'):
        raise RuntimeError('Govee login failed: %s (HTTP %s)' % (res.get('message') or res.get('msg') or 'no token', st))
    st, iot = _call('GET', '/app/v1/account/iot/key', cid, token=c['token'])
    d = (iot or {}).get('data') or {}
    if not d.get('p12') or not d.get('endpoint'):
        raise RuntimeError('Govee gave no IoT key (HTTP %s)' % st)
    return {'client': cid, 'token': c['token'], 'accountId': c.get('accountId'), 'topic': c.get('topic'),
            'endpoint': d['endpoint'], 'p12': d['p12'], 'p12Pass': d.get('p12Pass') or d.get('p12_pass') or ''}


def p12_to_pem(p12_b64, password, state_dir):
    """Write iot-cert.pem / iot-key.pem (0600) from Govee's p12 using the openssl CLI."""
    with tempfile.NamedTemporaryFile(dir=state_dir, delete=False) as f:
        f.write(base64.b64decode(p12_b64))
        src = f.name
    env = dict(os.environ, P12PW=password)
    try:
        for name, flags in (('iot-cert.pem', ['-clcerts', '-nokeys']), ('iot-key.pem', ['-nocerts', '-nodes'])):
            out = os.path.join(state_dir, name)
            for extra in ([], ['-legacy']):
                r = subprocess.run(['openssl', 'pkcs12', '-in', src, '-passin', 'env:P12PW', '-out', out] + flags + extra,
                                   env=env, capture_output=True)
                if r.returncode == 0:
                    break
            else:
                raise RuntimeError('openssl could not read Govee IoT key: ' + r.stderr.decode()[-200:])
            os.chmod(out, 0o600)
    finally:
        os.unlink(src)


def save_state(state_dir, acct):
    keep = {k: acct[k] for k in ('client', 'token', 'accountId', 'topic', 'endpoint')}
    p = os.path.join(state_dir, 'account.json')
    with open(p + '.tmp', 'w') as f:
        json.dump(keep, f)
    os.chmod(p + '.tmp', 0o600)
    os.replace(p + '.tmp', p)


def load_state(state_dir):
    with open(os.path.join(state_dir, 'account.json')) as f:
        return json.load(f)


def save_devices(state_dir, devices):
    p = os.path.join(state_dir, 'devices.json')
    with open(p + '.tmp', 'w') as f:
        json.dump(devices, f)
    os.replace(p + '.tmp', p)


def load_devices(state_dir):
    try:
        with open(os.path.join(state_dir, 'devices.json')) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def device_list(acct, state_dir):
    """Device list with each light's IoT topic. Re-logs in once on 401 using the
    saved login (CRED_FILE, written by govee-login, root:goveebr 0640)."""
    st, res = _call('GET', '/bff-app/v1/device/list', acct['client'], token=acct['token'], timeout=30)
    if st == 401 and os.path.exists(CRED_FILE):
        with open(CRED_FILE) as f:
            cred = json.load(f)
        new = login(cred['email'], cred['password'])
        acct['token'] = new['token']
        save_state(state_dir, {**acct, **{k: new[k] for k in ('client', 'token', 'accountId', 'topic', 'endpoint')}})
        st, res = _call('GET', '/bff-app/v1/device/list', acct['client'], token=acct['token'], timeout=30)
    devs = ((res or {}).get('data') or {}).get('devices')
    if devs is None:
        raise RuntimeError('no device list (HTTP %s: %s)' % (st, (res or {}).get('message')))
    return devs
