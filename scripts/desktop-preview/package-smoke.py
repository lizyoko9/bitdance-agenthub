from pathlib import Path
import json, os, re, sqlite3, subprocess, sys, time, tempfile, urllib.request, threading
app = Path(sys.argv[1]).resolve(strict=True)
exe = app / 'Contents/MacOS/AgentHub'
profile = Path(tempfile.mkdtemp(dir=Path.cwd(),prefix='smoke-'))
data = profile/'data'
env = {'PATH':'/usr/bin:/bin:/usr/sbin:/sbin', 'HOME':str(profile), 'CFFIXED_USER_HOME':str(profile), 'TMPDIR':str(profile), 'LANG':'en_US.UTF-8','AGENTHUB_DATA_DIR':str(data),'NEXT_TELEMETRY_DISABLED':'1'}
out=profile/'app.log'
opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
def call(url, request=None, as_json=True):
    payload=json.dumps(request).encode() if request is not None else None
    req=urllib.request.Request(base+url,data=payload,headers={'Content-Type':'application/json','Origin':base})
    with opener.open(req, timeout=8) as resp:
        reply=resp.read()
        return json.loads(reply) if as_json else reply.decode()
handle=out.open('wb')
proc=subprocess.Popen([str(exe),'--user-data-dir='+str(profile/'chrome'),'--disable-background-networking','--no-first-run'],cwd=profile,env=env,stdout=handle,stderr=subprocess.STDOUT)
print('Started',proc.pid,flush=True)
try:
    for i in range(115):
        if proc.poll() is not None: raise RuntimeError(f'Electron exited {proc.returncode}')
        log=out.read_text(errors='replace')
        match=re.search('http://127.0.0.1:([0-9]+)', log)
        if not match and i>7:
            ports=subprocess.run(['/usr/sbin/lsof','-nP','-a','-p',str(proc.pid),'-iTCP','-sTCP:LISTEN'],capture_output=True,text=True)
            match=re.search('127.0.0.1:([0-9]+)',ports.stdout)
        if match:
            base='http://127.0.0.1:'+match[1]
            try:
                if 'AgentHub' in call('/',as_json=False):break
            except Exception:pass
        time.sleep(.2)
    else: raise RuntimeError('Embedded server did not become ready')
    agents=call('/api/agents')['agents']
    assert agents and not call('/api/conversations')['conversations']
    assert data.is_relative_to(profile) and (data/'agenthub.db').is_file()
    print('HTML+API ready locally. Isolated SQLite seeded',len(agents),'agents.',flush=True)
    with sqlite3.connect(data/'agenthub.db') as db:
        db.execute("INSERT INTO agents (id,name,avatar,description,capabilities,system_prompt,adapter_name,tool_names,created_at) VALUES ('mock_smoke','Offline fixture','T','Offline only','[]','Offline only','mock','[]',?)", (int(time.time()*1000),))
    assert any(a['id']=='mock_smoke' and a['adapterName']=='mock' for a in call('/api/agents')['agents'])
    conv=call('/api/conversations', {'title':'Release validation','mode':'single','agentIds':['mock_smoke']})['conversation']
    uri='/api/conversations/'+conv['id']+'/messages'
    seen=[]
    def events():
        with opener.open(base+'/api/stream',timeout=15) as stream:
            for line in stream:
                if line.startswith(b'data: '):
                    event=json.loads(line[6:])
                    if event.get('conversationId')==conv['id']:
                        seen.append(event['type'])
                        if event['type']=='run.end': return
    subscriber=threading.Thread(target=events,daemon=True);subscriber.start()
    time.sleep(.45)
    call(uri,{'content':'你好'})
    subscriber.join(timeout=14)
    messages=call(uri)['messages']
    print('SSE',len(seen),'events. Types',sorted(set(seen)),'stored',[(m['role'],m['status']) for m in messages],flush=True)
    assert 'run.end' in seen and 'part.delta' in seen
    assert len(messages)==2 and messages[1]['role']=='agent' and messages[1]['status']=='complete'
    assert proc.poll() is None
    print('PASS: packaged Electron shell, SQLite, mock Agent and SSE')
except:
    print(out.read_text(errors='replace')[-1800:])
    raise
finally:
    if proc.poll() is None:
        proc.terminate()
        try: proc.wait(timeout=12)
        except subprocess.TimeoutExpired: proc.kill();proc.wait(timeout=4)
    handle.close()
