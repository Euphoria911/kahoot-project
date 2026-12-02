#!/usr/bin/env python3
"""Local relay for live tests: the page posts its Claude requests here and the API key is
added on this side, so the key never has to be put into the page under test.

usage: api-proxy.py PORT LOGFILE      key from $ANTHROPIC_API_KEY, or one line on stdin
Prints the URL for window.__kwTest.proxy. LOGFILE gets one JSON line per call (never the key)."""
import http.server, json, os, secrets, sys, time, urllib.request, urllib.error

port, logfile = int(sys.argv[1]), sys.argv[2]
key = os.environ.get('ANTHROPIC_API_KEY') or sys.stdin.readline().strip()
if not key: sys.exit('no key')
token = secrets.token_urlsafe(12)

class H(http.server.BaseHTTPRequestHandler):
    def cors(self):
        self.send_header('Access-Control-Allow-Origin', self.headers.get('Origin') or '*')
        self.send_header('Access-Control-Allow-Headers', self.headers.get('Access-Control-Request-Headers') or '*')
        self.send_header('Access-Control-Allow-Methods', 'POST, OPTIONS')
        self.send_header('Access-Control-Allow-Private-Network', 'true')
    def do_OPTIONS(self):
        self.send_response(204); self.cors(); self.end_headers()
    def do_POST(self):
        if self.path != '/' + token + '/v1/messages':
            self.send_response(403); self.cors(); self.end_headers(); return
        body = self.rfile.read(int(self.headers.get('Content-Length') or 0))
        headers = {'Content-Type': 'application/json', 'x-api-key': key, 'User-Agent': 'kw-test-proxy'}
        for h in ('anthropic-version', 'anthropic-beta'):
            if self.headers.get(h): headers[h] = self.headers[h]
        t = time.time()
        try:
            with urllib.request.urlopen(urllib.request.Request('https://api.anthropic.com/v1/messages', data=body, headers=headers, method='POST'), timeout=60) as r:
                status, out = r.status, r.read()
        except urllib.error.HTTPError as e: status, out = e.code, e.read()
        except Exception as e: status, out = 502, json.dumps({'type': 'error', 'error': {'type': 'proxy_error', 'message': str(e)}}).encode()
        try:
            req, res = json.loads(body), json.loads(out)
            prompt = next(b['text'] for b in req['messages'][0]['content'] if b['type'] == 'text')
            entry = {'t': round(t, 1), 'sec': round(time.time() - t, 2), 'status': status, 'model': req.get('model'),
                     'images': sum(1 for b in req['messages'][0]['content'] if b['type'] == 'image'),
                     'effort': (req.get('output_config') or {}).get('effort'), 'thinking': (req.get('thinking') or {}).get('type'),
                     'prompt': prompt, 'stop': res.get('stop_reason'), 'usage': res.get('usage'),
                     'blocks': [b.get('type') for b in res.get('content', [])],
                     'reply': ' '.join(b.get('text', '') for b in res.get('content', []) if b.get('type') == 'text') or res.get('error')}
            open(logfile, 'a').write(json.dumps(entry, ensure_ascii=False) + '\n')
        except Exception: pass
        self.send_response(status); self.cors(); self.send_header('Content-Type', 'application/json'); self.end_headers(); self.wfile.write(out)
    def log_message(self, *a): pass

print('http://127.0.0.1:%d/%s/v1/messages' % (port, token), flush=True)
http.server.ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()
