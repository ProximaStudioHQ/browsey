from grade import *
def after(a,i):
 for n in (5,8,10):
  t=time.monotonic()
  while not (root/'records'/a/str(n)/'done').is_file():
   if time.monotonic()-t>950: raise Exception('missing snapshot '+a+str(n))
   time.sleep(4)
  trial(a,45231+i,n,'clean')
with ThreadPoolExecutor(max_workers=4) as pool:
 fs=[pool.submit(after,a,i) for i,a in enumerate(['stock','playwright','browsey','browsey-directed'])]
 for f in fs:f.result()
