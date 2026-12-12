from grade import *
from concurrent.futures import wait
from threading import Lock
import queue
active=queue.Queue()
for i in range(7): active.put(45420+i)
def one(a,n,k):
 port=active.get()
 try: trial(a,port,n,k)
 finally: active.put(port)
def group(a,n):
 begin=time.monotonic()
 while not (root/'grading'/a/str(n)/'clean/score.json').is_file():
  if time.monotonic()-begin>2300:raise Exception('Missing clean checkpoint for '+a+str(n))
  time.sleep(4)
 keys=[*range(1,n+1)]
 if n==10:keys+=['meta','format']
 with ThreadPoolExecutor(max_workers=4 if n==10 else 2) as pool:
  futures=[pool.submit(one,a,n,k) for k in keys]
  for f in futures:f.result()
if __name__=='__main__':
 with ThreadPoolExecutor(max_workers=9) as pool:
  jobs=[pool.submit(group,'browsey-directed',5)]
  for n in [8,10]:
   for a in ['stock','playwright','browsey','browsey-directed']:
    jobs.append(pool.submit(group,a,n))
  for f in jobs:f.result()
