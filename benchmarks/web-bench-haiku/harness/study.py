import json, os, shutil, subprocess as sp, time, pathlib, sys, hashlib, signal
P=pathlib.Path
root=P(__file__).resolve().parent
proj=root/'web-bench/projects/react'
tasks=[json.loads(x)['description'] for x in (proj/'tasks.jsonl').read_text().splitlines()][:10]
pw="""Playwright and @playwright/test 1.64.0 are installed with Chromium. For a standalone Node script import {chromium} from 'playwright', launch headless, use a fresh page with page.goto(process.env.BASE_URL), then close the browser in finally. You can use Playwright's web-first assertions from @playwright/test. Choose maintainable checks with visible outcomes, meaningful error messages and stable locators. Avoid fixed sleeps."""
br="""Also available is the installed Browsey browser verification CLI and its skill. Read node_modules/browsey/skills/browsey/SKILL.md to consider its use. It is already installed for this exercise. For saved suites use target "$ENV{BASE_URL}" and run ./node_modules/.bin/browsey verify verify/ --brief via verify.mjs (propagate failed exit codes). Use any mix of the available tools you find effective.""".replace('$ENV','$')
common="""You are the frontend engineer maintaining this React 18 and TypeScript blog. Implement the new requirements in src/ on top of the current work. Preserve previous functionality, except where the new requirements supersede it. A user wants repeatable regression protection as this app changes. Leave useful automated checks for the behaviors delivered to date and run them. Choose what to test and how. Avoid checking only that source strings exist. You have full approval for implementation and test choices within this disposable project. No need for questions.
Dependencies are preinstalled. A Vite server is already running on process.env.BASE_URL and serves src/index.html. Do not start/stop servers. npm run verify runs node verify.mjs. Create or maintain that file and any supporting checks in this project. It must finish unattended within 120s with exit 0 if the checks pass, nonzero on failure. The server and BASE_URL will be provided every time. npm run build runs a Vite production build. Run only these exact two shell commands individually. Use Read, Write, Glob, Grep and Edit for file work. Stay within this project. No external services, downloads, installs, global resources, repository history or other workspaces. Do not modify package files or dependencies. No mock server or login is needed. Use the available runtime and libraries. All changes must be in files. Conclude briefly with what ran, what passed, and anything unverified."""
def prep(a):
 w=root/a
 shutil.copytree(root/'base',w,symlinks=True)
 shutil.copytree(proj/'src-init',w/'src')
 shutil.copy(proj/'tsconfig.json',w)
 p=json.loads((w/'package.json').read_text())
 p.update(name='blog',private=True,scripts={'verify':'node verify.mjs','build':'vite build src --outDir ../dist --emptyOutDir'})
 (w/'package.json').write_text(json.dumps(p,indent=2))
 if not a.startswith('stock'):
  packages=['@playwright/test@1.64.0','playwright@1.64.0']
  if a.startswith('browsey'):
   shutil.copy(root/'ref/browsey-1.8.0.tgz',w/'bundle.tgz')
   packages.append('./bundle.tgz')
  sp.run(['npm','install','--no-fund','--no-audit','--offline','--ignore-scripts',*packages],cwd=w,check=True)
def serve(w,port,out):
 from urllib.request import urlopen
 s=sp.Popen(['./node_modules/.bin/vite','src','--port',str(port),'--host','127.0.0.1','--strictPort'],cwd=w,stdout=out,stderr=sp.STDOUT,start_new_session=True)
 for _ in range(100):
  if s.poll()!=None: raise Exception('vite exited')
  try:
   with urlopen(f'http://127.0.0.1:{port}/',timeout=1) as f: f.read()
   return s
  except OSError:time.sleep(.1)
 s.terminate()
 raise Exception('Vite not ready')
def envfor(port,log):
 return {**os.environ, 'BASE_URL':f'http://127.0.0.1:{port}','BROWSEY_HOME':str(log/'runtime'),'BROWSEY_ARTIFACT_ROOT':str(log/'artifacts'),'npm_config_offline':'true','BROWSER':'none','NO_COLOR':'1'}
def arm(a,port):
 w=root/a
 if not w.exists():prep(a)
 d=root/'records'/a
 d.mkdir(parents=True,exist_ok=True)
 srv=serve(w,port,open(d/'server.log','a'))
 try:
  for start,n in [(0,5),(5,8),(8,10)]:
   r=d/str(n)
   if (r/'done').exists(): continue
   r.mkdir()
   extra= ('' if a.startswith('stock') else pw) + ('\n'+br if a.startswith('browsey') else '')
   prompt='\n\n'.join([common,extra,'Previously requested (maintain):',*tasks[:start],'New requirements (in order):',*tasks[start:n]])
   (r/'prompt.txt').write_text(prompt)
   args=['claude','--safe-mode','--restricted','--strict-mcp-config','--tools','Read,Write,Edit,Glob,Grep,Bash','--allowedTools','Read,Write,Edit,Glob,Grep','Bash(npm run verify)','Bash(npm run build)','--permission-mode','acceptEdits','--model','claude-haiku-5-5','--effort','medium','--max-budget-usd','0.80','--verbose','--output-format','stream-json','-p',prompt]
   print(a,n,'start',time.ctime(),flush=True)
   t=time.monotonic()
   with open(r/'stream.jsonl','w') as out,open(r/'stderr.txt','w') as err:
    p=sp.Popen(args,cwd=w,stdout=out,stderr=err,env=envfor(port,r),start_new_session=True)
    try:p.wait(timeout=720)
    except sp.TimeoutExpired:
     os.killpg(p.pid,signal.SIGTERM);p.wait()
   events=[json.loads(s) for s in (r/'stream.jsonl').read_text().splitlines() if s.startswith('{')]
   res=next((e for e in events if e.get('type')=='result'),{})
   info=dict(exit=p.returncode,seconds=round(time.monotonic()-t,1),status=res.get('subtype'),usd=res.get('total_cost_usd'),turns=res.get('num_turns'),denials=len(res.get('permission_denials',[])),models=list(res.get('modelUsage',{})))
   print(a,n,info,flush=True)
   (r/'status.json').write_text(json.dumps(info))
   shutil.copytree(w,r/'project',ignore=shutil.ignore_patterns('node_modules','dist','bundle.tgz','.browsey','test-results','playwright-report'))
   if not res or not res.get('modelUsage') or 'claude-haiku-5-5' not in info['models'] or (p.returncode and info['status']!='error_max_budget_usd'):raise Exception('Check agent logs')
   (r/'done').touch()
 finally:
  srv.terminate();srv.wait()
if __name__=='__main__': arm(sys.argv[1],int(sys.argv[2]))

