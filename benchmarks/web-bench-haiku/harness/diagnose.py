# Post-hoc sensitivity check. Never change an upstream spec or a scored app.
import grade
from grade import *
base=root/'sensitivity'
v=base/'verifier'
if not v.exists():
 (v/'test').mkdir(parents=True)
 shutil.copy(root/'verifier/playwright.config.js',v)
 (v/'node_modules').symlink_to(root/'verifier/node_modules',target_is_directory=True)
 for f in (root/'verifier/test').glob('*.js'):
  text=f.read_text()
  for content in ['Work in ByteDance is pleasant!','I love my family!','DuplicationCheck Content 1','Delete Test Content','Good Night bro!','TestAdd Content']:
   text=text.replace(f"page.getByText('{content}')",f"page.getByText('{content}').filter({{visible:true}})")
  text=text.replace("page.getByText('Edit Blog')","page.getByText(/^(Edit Form|Edit Blog)$/)")
  (v/'test'/f.name).write_text(text)
grade.root=base
for a in sys.argv[1:]:
 for k in ['clean',6,9]:
  d=base/a/str(k)
  if (d/'score.json').exists():continue
  d.mkdir(parents=True)
  w=d/'app'
  shutil.copytree(root/'records'/a/'10/project',w)
  (w/'node_modules').symlink_to(root/a/'node_modules',target_is_directory=True)
  mutate(w,k)
  s=serve(w,45576,open(d/'vite.log','w'))
  try:
   scores=oracle(45576,d,10,k)
   (d/'score.json').write_text(json.dumps(scores))
   print(a,k,len(scores),[t for t,y in scores.items() if y!='passed'],flush=True)
  finally:s.terminate();s.wait()
