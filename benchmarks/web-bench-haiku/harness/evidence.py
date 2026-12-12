import re, json, sys
from summarize import root,arms
from defects import targets
def read_case(p):
 text=p.read_text()
 problems=[]
 for l in text.splitlines():
  l=l.strip()
  if re.match('^(FAIL|✖ |Error|✘|not ok|verify: FAILED|✗)',l) or 'timed out' in l or 'ETIMEDOUT' in l:
   if 'failing tests:' in l or l in problems:continue
   l=l.strip()[:160].replace(str(root),'[workspace]')
   if l not in problems:problems.append(l)
 return problems
def evidence():
 scores=json.loads((root/'results.json').read_text())
 for a in arms:
  for n in (5,8,10):
   g=scores[a].get(str(n),{}).get('grading',{})
   if not g:continue
   for k in ['clean',*g['variants'].keys()]:
    data=g['clean'] if k=='clean' else g['variants'][k]
    for j,replay in enumerate(data['agent']):
     p=root/'grading'/a/str(n)/str(k)/f'replay-{j}.log'
     errors=read_case(p)
     if errors:replay['signals']=errors
    if not g['stable'] or any(r['code'] for r in data['agent']):
     print(a,n,k,'/'.join(str(r['code']) for r in data['agent']),'; '.join(data['agent'][0].get('signals',[]))[:160])
 (root/'evidence.json').write_text(json.dumps(scores,indent=2)+'\n')
if __name__=='__main__':evidence()
