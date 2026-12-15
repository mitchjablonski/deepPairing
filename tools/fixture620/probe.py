"""Synthetic native Codex control. Runs in an empty, offline Linux container only."""
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json, os, subprocess, threading, time

ROOT = Path('/tmp/editor')
HOME = Path('/tmp/home/.codex')
assert os.environ['CODEX_HOME'] == str(HOME) and not ROOT.exists()
ROOT.mkdir()
Path('/tmp/scratch').mkdir()
os.environ['TMPDIR'] = '/tmp/scratch'
HOME.mkdir(parents=True)
os.chdir(ROOT)
def call(*args):
    return subprocess.check_output(args, timeout=5, text=True).strip()

call('git', 'init', '-q')
version = call('/probe/codex', '--version')
print('runtime', version)
assert '0.177.4' in version
patch = "*** Begin Patch\n*** Add File: sample.txt\n+synthetic row\n*** End Patch"
requests = 0
class Mock(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass
    def do_POST(self):
        global requests
        if not self.path.endswith('/responses') or not 0 < int(self.headers.get('Content-Length','0')) < 1_500_000:
            self.send_error(400)
            return
        payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        tools=payload.get('tools',[])
        print('edit spec',[(t.get('type'),t.get('name')) for t in tools if t.get('name')=='apply_patch'])
        use_edit = any(t.get('name')=='apply_patch' for t in tools)
        if use_edit: requests += 1
        print('patch capable',use_edit,'turn request',requests,'prior output types',[x.get('type') for x in payload.get('input',[]) if isinstance(x,dict) and x.get('call_id')=='patch1'])
        if requests > 2:
            self.send_error(400)
            return
        item = dict(id='edit_1', type='custom_tool_call', name='apply_patch', call_id='patch1', input=patch, status='completed')
        if not use_edit or requests == 2:
            item = dict(id='msg_2', type='message', role='assistant', status='completed', content=[dict(type='output_text',text='CONTROL_DONE' if use_edit else 'Fixture',annotations=[])])
        response = dict(id=f'rsp_{time.monotonic_ns()}', object='response', status='in_progress', output=[])
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream')
        self.end_headers()
        def send(n,t,**rest):
            data = json.dumps(dict(type='response.'+t,sequence_number=n,**rest))
            self.wfile.write(f'event: response.{t}\ndata: {data}\n\n'.encode())
            self.wfile.flush()
        send(0,'created',response=response)
        send(1,'output_item.added',output_index=0,item={**item,'input':'','status':'in_progress'} if item['type']=='custom_tool_call' else {**item,'content':[],'status':'in_progress'})
        send(2,'output_item.done',output_index=0,item=item)
        send(3,'completed',response={**response,'status':'completed','output':[item]})

mock=ThreadingHTTPServer(('127.0.0.1',0),Mock)
threading.Thread(target=mock.serve_forever,daemon=True).start()
HOME.joinpath('config.toml').write_text(f"""
model = "gpt-6.2-sol"
model_provider = "fixture"
model_catalog_json = "/probe/models.json"
approval_policy = "on-request"
sandbox_mode = "read-only"
check_for_update_on_startup = false
[model_providers.fixture]
name = "Offline fixture"
base_url = "http://127.0.0.1:{mock.server_port}/v1"
wire_api = "responses"
requires_openai_auth = false
[projects."/tmp/editor"]
trust_level = "trusted"
""")

def tm(*args):
    return call('tmux',*args)
tm('new-session','-d','-x','140','-y','46','-s','test','/probe/codex --no-daemon --no-alt-screen; sleep 32')
def screen():
    return tm('capture-pane','-p','-t','test')
def wait_for(predicate):
    until = time.monotonic()+24
    while time.monotonic()<until:
        view=screen()
        if predicate(view): return view
        time.sleep(.25)
    print('fixture file exists',Path('sample.txt').exists())
    print('control incomplete', [line.strip()[:140] for line in view.splitlines() if line.strip()][-12:])
    raise SystemExit(1)

try:
    initial=wait_for(lambda v: ('❯' in v or '›' in v) and ('gpt-6.2-sol' in v or 'shortcuts' in v))
    assert not any(s in initial.lower() for s in ['sign in','sign-in','api key','log in'])
    tm('send-keys','-l','Run the single synthetic fixture.')
    time.sleep(.4)
    tm('send-keys','Enter')
    question=wait_for(lambda v: 'sample.txt' in v and ('esc' in v.lower() or 'No,' in v) and 'yes' in v.lower())
    assert requests == 1 and not Path('sample.txt').exists()
    print('Native edit approval was requested before the file was written.')
    tm('send-keys','Escape')
    wait_for(lambda v: 'CONTROL_DONE' in v or 'interrupted' in v.lower() or 'rejected' in v.lower())
    assert not Path('sample.txt').exists()
    print('PASS: native refusal left the control file absent.')
finally:
    mock.shutdown()
    subprocess.run(['tmux','kill-session','-t','test'],check=False)
