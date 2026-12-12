from grade import *
w=root/'grading/browsey-directed/5/clean/app'
d=root/'first-diagnostic'
d.mkdir()
s=serve(w,45613,open(d/'server.log','w'))
try:
 r=execute(['./node_modules/.bin/browsey','verify','verify/','--brief'],w,d/'receipt.json',envfor(45613,d),120)
 print(r)
 assert r['code']==0
finally:s.terminate();s.wait()
