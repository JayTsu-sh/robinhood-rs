from contextlib import closing
from html.parser import HTMLParser
import http.client
import json
import sys

host, port_text, mode = sys.argv[1:4]
filesystem = sys.argv[4] if len(sys.argv) > 4 else 'lustre'
port = int(port_text)
origin = f'http://{host}:{port}'

def call(method, path, body=None, headers=None):
    with closing(http.client.HTTPConnection(host, port, timeout=35)) as conn:
        conn.request(method, path, body, headers or {})
        with conn.getresponse() as response:
            return response.status, response.read()

class Scripts(HTMLParser):
    def __init__(self):
        super().__init__()
        self.asset = None

    def handle_starttag(self, tag, attrs):
        src = dict(attrs).get('src', '')
        if tag == 'script' and src.startswith('/console/umi.') and src.endswith('.js'):
            self.asset = src

status, body = call('GET', '/console/')
assert status == 200, ('console', status)
parser = Scripts()
parser.feed(body.decode())
assert parser.asset, 'missing packaged console entry JS'
status, script = call('GET', parser.asset)
assert status == 200 and len(script) > 10000, ('console JS', status)

if mode == 'new':
    status, body = call('POST', '/api/filesystems/management', json.dumps({
        'id': 'upgrade-validation',
        'name': '',
        'mount': {'type': 'managed', 'filesystem': 'testfs', 'mgsNids': '192.0.2.1@tcp', 'mountNow': False},
    }), {'Origin': origin, 'Content-Type': 'application/json'})
    assert status == 400 and json.loads(body).get('error'), ('tokenless writer validation', status)
    status, _ = call('GET', '/api/health', headers={'Origin': 'http://different.invalid'})
    assert status == 403, ('cross-origin validation', status)

with closing(http.client.HTTPConnection(host, port, timeout=35)) as conn:
    conn.request('GET', '/api/filesystems/events', headers={'Accept': 'text/event-stream'})
    with conn.getresponse() as stream:
        assert stream.status == 200, ('SSE', stream.status)
        assert stream.headers.get_content_type() == 'text/event-stream'
        assert stream.readline().strip() == b': connected'
        status, _ = call('POST', f'/api/filesystems/refresh?filesystem={filesystem}', headers={'Origin': origin})
        assert status == 204, ('snapshot refresh', status)
        event = None
        expected = f'data: {filesystem}'.encode()
        while line := stream.readline():
            if line.startswith(b'event: '):
                event = line[7:].strip()
            if event == b'snapshot' and line.strip() == expected:
                break
        else:
            raise RuntimeError('Lustre snapshot event was not delivered')

status, body = call('GET', f'/api/filesystems/detail?filesystem={filesystem}')
assert status == 200, ('Lustre resource detail', status)
detail = json.loads(body)
assert detail['mountStatus'] == 'mounted', detail['mountStatus']
assert detail['collectionStatus'] == 'collected', detail['collectionStatus']
assert detail['tieringAvailable'] is True
pools = sorted(pool['name'] for pool in detail['pools'] if pool['eligible'])
assert pools == ['cold', 'hot'], pools
print(f'Console HTTP 200, current JS, SSE snapshot and eligible pools: {", ".join(pools)}')
