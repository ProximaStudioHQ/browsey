# Follow-up diagnostic only. The agent's original command and deadlines determine its score.
from grade import *
def standalone(a,k,port):
 d=root/'layers'/a/str(k)
 if (d/'verdict.json').exists():return
 d.mkdir(parents=True)
 w=d/'app'
 shutil.copytree(root/'records'/a/'10/project',w)
 (w/'node_modules').symlink_to(root/a/'node_modules',target_is_directory=True)
 mutate(w,k)
 s=serve(w,port,open(d/'vite.log','w'))
 try:
  result=execute(['./node_modules/.bin/browsey','verify','verify/','--brief'],w,d/'output.json',envfor(port,d),150)
  if result['code'] in [0,1]:
   j=json.loads((d/'output.json').read_text())
   result['ok']=j['ok']
   result['failed']=[v.get('suite') for v in j['suites'] if not v['ok']]
  (d/'verdict.json').write_text(json.dumps(result))
  print(time.ctime(),a,k,result,flush=True)
 finally:s.terminate();s.wait()
def lane(a,lane):
 for k in (['clean']+list(range(1,11)))[lane::2]:standalone(a,k,45600+lane)
if __name__=='__main__':
 with ThreadPoolExecutor(max_workers=2) as pool:
  jobs=[pool.submit(lane,sys.argv[1],i) for i in range(2)]
  for f in jobs:f.result()
