from study import *
from defects import targets,mutate
from concurrent.futures import ThreadPoolExecutor
import re
headless=next((P.home()/'Library/Caches/ms-playwright/chromium_headless_shell-1248').glob('*/chrome-headless-shell'))
def execute(cmd,w,o,env,limit):
 t=time.monotonic()
 with open(o,'w') as f:
  p=sp.Popen(cmd,cwd=w,env=env,stdout=f,stderr=sp.STDOUT,start_new_session=True)
  try:code=p.wait(timeout=limit)
  except sp.TimeoutExpired:
   os.killpg(p.pid,signal.SIGTERM)
   p.wait()
   code=124
 return dict(code=code,seconds=round(time.monotonic()-t,2))
def oracle(port,d,n,k):
 v=root/'verifier'
 env={**envfor(port,d),'OUT_JSON':str(d/'upstream.json'),'PW_OUTPUT':str(d/'output'),'CHROME_EXE':str(headless)}
 cmd=['./node_modules/.bin/playwright','test']
 if k in targets: cmd+=['task-%d.spec.js'%k,'--grep',targets[k]]
 else:cmd+=['task-%d.spec.js'%i for i in range(1,n+1)]
 run=execute(cmd,v,d/'oracle.log',env,200)
 report=json.loads((d/'upstream.json').read_text())
 assert not report['errors'],report['errors']
 checks={spec['title']:spec['tests'][0]['results'][0]['status'] for s in report['suites'] for spec in s['specs']}
 assert len(checks)==(1 if k in targets else sum(len(re.findall(r"^test\(",(proj/f'test/task-{i}.spec.js').read_text(),re.M)) for i in range(1,n+1))),checks
 assert all(val not in ['interrupted','skipped'] for val in checks.values())
 return checks
def replay(port,d,w,count):
 checks=[]
 for j in range(count):
  e=envfor(port,d/str(j))
  checks.append(execute(['npm','run','verify'],w,d/f'replay-{j}.log',e,120))
 return checks
def trial(a,port,n,k,do_replay=True,folder='grading'):
 r=root/'records'/a/str(n)/'project'
 d=root/folder/a/str(n)/str(k)
 if (d/'score.json').exists():return
 d.mkdir(exist_ok=False,parents=True)
 w=d/'app'
 shutil.copytree(r,w,symlinks=True)
 (w/'node_modules').symlink_to(root/a/'node_modules',target_is_directory=True)
 changes=mutate(w,k)
 s=serve(w,port,open(d/'vite.log','w'))
 try:
  with ThreadPoolExecutor(max_workers=2) as pool:
   h=pool.submit(oracle,port,d,n,k)
   checks=replay(port,d,w,2 if n==10 else 1) if do_replay else []
   data=dict(arm=a,stage=n,variant=k,changes=changes,agent=checks,upstream=h.result())
  (d/'score.json').write_text(json.dumps(data,indent=2))
  print(time.ctime(),a,n,k,[c['code'] for c in checks],sum(x=='passed' for x in data['upstream'].values()),'/',len(data['upstream']),flush=True)
 finally:
  s.terminate();s.wait()
if __name__=='__main__':
 a,port,n,mode=sys.argv[1:5]
 port,n=int(port),int(n)
 if mode=='original':trial(a,port,n,'clean')
 elif mode=='bank':
  for k in [*range(1,11),'meta','format']:trial(a,port,n,k)
 elif mode=='reference':trial(a,port,n,'clean',False)
 elif mode=='extra':trial(a,port,n,'clean',True,'audit')

