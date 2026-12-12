from grade import *
def initial(a,i,n):
 for k in range(1,n+1):
  trial(a,45361+i,n,k)
if __name__=='__main__':
 n=int(sys.argv[1])
 with ThreadPoolExecutor(max_workers=2) as pool:
  fs=[pool.submit(initial,a,i,n) for i,a in enumerate(sys.argv[2:])]
  for f in fs:f.result()
