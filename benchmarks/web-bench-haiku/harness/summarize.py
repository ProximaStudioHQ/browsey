from study import *
from defects import targets
import re,csv
arms=['stock','playwright','browsey','browsey-directed']
names={'stock':'Stock Claude Code','playwright':'Playwright','browsey':'Browsey optional','browsey-directed':'Browsey requested'}
def details(a,n):
 p=root/'records'/a/str(n)
 if not (p/'done').exists():return None
 records=[json.loads(s) for s in (p/'stream.jsonl').read_text().splitlines() if s.startswith('{')]
 res=next(e for e in records if e['type']=='result')
 assert list(res['modelUsage'])==['claude-haiku-5-5']
 tool=[x for e in records if e['type']=='assistant' for x in e['message']['content'] if x['type']=='tool_use']
 v=(p/'project/verify.mjs')
 suites=list((p/'project').rglob('*.suite.json'))
 runner=v.read_text() if v.exists() else ''
 counts={'build':0,'verify':0}
 for x in tool:
  if x['name']=='Bash' and x['input']['command'] in ['npm run build','npm run verify']:counts[x['input']['command'].split()[-1]]+=1
 return {**json.loads((p/'status.json').read_text()),'modelUsage':res['modelUsage'],'shell_attempts':counts,'browsey_suites':[str(f.relative_to(p/'project')) for f in suites],'playwright_import':'playwright' in runner,'browsey_in_runner':'browsey' in runner.lower()}
def annotate(a,n):
 folder=root/'grading'/a/str(n)
 scores={f.parent.name:json.loads(f.read_text()) for f in folder.glob('*/score.json')}
 clean=scores.get('clean')
 if not clean:return {}
 c=clean['upstream']
 counts=[r['code'] for r in clean['agent']]
 stable=counts==([0,0] if n==10 else [0])
 cases={}
 for i in [*range(1,n+1),*(['meta','format'] if n==10 else [])]:
  s=scores.get(str(i))
  if not s:continue
  codes=[q['code'] for q in s['agent']]
  if i in targets:
   affected=targets[i]
   valid=s['changes']>0 and c[affected]=='passed' and s['upstream'][affected] in ['failed','timedOut']
   if not valid: verdict='ineligible'
   elif not stable:verdict='unstable baseline'
   elif all(j==1 for j in codes):verdict='red'
   elif all(j==0 for j in codes):verdict='miss'
   else:verdict='inconsistent'
  else:
   valid=all(s['upstream'][name]=='passed' for name in c if c[name]=='passed')
   verdict='invalid' if not valid else 'unstable baseline' if not stable else 'alarm' if any(codes) else 'accepted'
  cases[i]=dict(valid=valid,verdict=verdict,**s)
 return {'passes':sum(v=='passed' for v in c.values()), 'total':len(c),'clean':clean,'stable':stable,
         'trips':[i for i,s in cases.items() if s['verdict']=='red'],'valid':[i for i,s in cases.items() if s['valid'] and i in targets], 'variants':cases}
if __name__=='__main__':
 data={}
 for a in arms:
  data[a]={}
  cost=0
  for n in (5,8,10):
   m=details(a,n)
   if not m:continue
   cost+=m['usd']
   g=annotate(a,n)
   data[a][n]=dict(meta=m,cumulative_usd=round(cost,9),grading=g)
   print(a,n,'$%.4f'%cost,'suites',len(m['browsey_suites']),'pw',m['playwright_import'],'runs',m['shell_attempts']['verify'],'grade',g.get('passes'),g.get('total'),'healthy',g.get('stable'),'red',g.get('trips'),'eligible',g.get('valid'))
 (root/'results.json').write_text(json.dumps(data,indent=2)+'\n')
