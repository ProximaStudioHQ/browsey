# Resolve suite identity against both the source bytes and clean replay receipts.
from summarize import *
def receipt(p):
 txt=p.read_text()
 hashes=set(re.findall(r'"suite_sha256"\s*:\s*"([a-f0-9]{64})"',txt))
 return hashes
out={}
for a in ['browsey','browsey-directed']:
 previous={}
 rows=[]
 for n in [5,8,10]:
  files={f.name:hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted((root/'records'/a/str(n)/'project/verify').glob('*.suite.json'))}
  status=annotate(a,n)
  if not status:continue
  logs=[root/'grading'/a/str(n)/'clean'/f'replay-{i}.log' for i in range(len(status['clean']['agent']))]
  logs_seen=[receipt(p) for p in logs]
  rows.append(dict(through=n,files=files,unchanged=sorted(k for k in previous if previous[k]==files.get(k)),clean=status['stable'],
    returned_sha256=[sorted(s) for s in logs_seen],hashes_match_all_runs=all(s==set(files.values()) for s in logs_seen)))
  if a=='browsey-directed' and n==5:
   direct=root/'first-diagnostic/receipt.json'
   assert json.loads(direct.read_text())['ok'] and receipt(direct)==set(files.values())
   rows[-1]['separate_clean_replay_sha256']=sorted(receipt(direct))
  previous=files
 out[a]=rows
 for r in rows:print(a,r['through'],len(r['files']),len(r['unchanged']),r['clean'],r['hashes_match_all_runs'])
(root/'retention.json').write_text(json.dumps(out,indent=2)+'\n')
