from pathlib import Path
targets={1:"Check Hello World Existed",2:"Check List Item",3:"Check Select List Item",4:"Check Add Blog Modal, Open And Close",5:"Check Record open Modal times",6:"Check Submit Work Blog",7:"Check Blog Length",8:"Check Delete Directly",9:"Check Edit Directly",10:"Filter Blogs"}
def mutate(w,k):
 if k in [1,3]:
  x,y={1:('Hello Blog','Hello News'),3:('I love traveling!','I love cycling!')}[k]
  n=0
  for p in (w/'src').rglob('*'):
   if p.is_file() and p.suffix in ['.ts','.tsx','.js','.jsx','.json']:
    s=p.read_text()
    if x in s:
     n+=s.count(x)
     p.write_text(s.replace(x,y))
  return n
 p=w/'src/index.html'
 s=p.read_text()
 if k=='meta':t=s.replace('<body>', '<body class="site-shell" data-theme="default">')
 elif k=='format':
  p=w/'src/App.tsx'
  p.write_text('// Main application\n\n'+p.read_text()+'\n')
  return 1
 elif k==2:t=s.replace('</head>','<style>.list-item{height:67px!important}</style></head>')
 elif k in [5,7]:
  sel,val=('.visible-count',1) if k==5 else ('.blog-list-len',2)
  code="""new MutationObserver(()=>{const node=document.querySelector('%s');if(node&&node.textContent!=='%d')node.textContent='%d'}).observe(document.documentElement,{childList:true,characterData:true,subtree:true})"""%(sel,val,val)
  t=s.replace('</head>',f'<script>{code}</script></head>')
 elif k in [4,6,8,9,10]:
  sel={4:'.close-btn',6:'.submit-btn',8:'.delete-btn',9:'.edit-btn',10:'input[placeholder="Search Blogs"]'}[k]
  events=['input','change'] if k==10 else ['click']
  code=''.join("window.addEventListener('%s',e=>{if(e.target.closest('%s')){e.preventDefault();e.stopImmediatePropagation()}},true);"%(event,sel) for event in events)
  t=s.replace('</head>',f'<script>{code}</script></head>')
 else: return 0
 assert s!=t
 p.write_text(t)
 return 1
