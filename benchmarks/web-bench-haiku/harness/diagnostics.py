"""Extract only verification evidence, keeping raw agent output in the private archive."""
import json, re
from summarize import root, arms, annotate

def read(path):
    return json.loads(path.read_text())

def failure_details(data):
    failures=[]
    for suite in data['suites']:
        if suite.get('ok') is not False:
            continue
        for n, step in enumerate(suite.get('steps',[]),1):
            if step.get('ok') is False:
                failures.append(dict(file=suite['file'],step=n,operation=step.get('operation'),
                                     reason=step.get('reason') or step.get('label'),checks=step.get('failed_checks',[])))
    return dict(ok=data['ok'],summary=data['summary'],failures=failures)

def by_layer(p):
    text=p.read_text()
    result=dict(playwright_failures=[s.strip()[:200] for s in text.splitlines()
                                     if re.match(r'^\s*(FAIL |✘)',s)])
    start=text.find('\n{\n  "ok"')
    if start>=0:
        data,_=json.JSONDecoder().raw_decode(text[start+1:])
        result['browsey']=failure_details(data)
    elif 'ETIMEDOUT' in text:
        result['browsey']={'timeout':True}
    else:
        result['browsey']={'unavailable':True}
    result['browsey']['timeout']='ETIMEDOUT' in text
    return result

def report():
    out={'reference':annotate('reference',10)['clean']['upstream'],
         'reference_changes':{},'modified_grader':{},'optional_standalone':{},'layers':{}}
    variants=['clean',*map(str,range(1,11)),'meta','format']
    for k in variants[1:]:
        out['reference_changes'][k]=read(root/'grading/reference/10'/k/'score.json')['upstream']
    for a in arms:
        out['modified_grader'][a]={k:read(root/'sensitivity'/a/k/'score.json') for k in ['clean','6','9']}
    for k in variants[:-2]:
        out['optional_standalone'][k]=failure_details(read(root/'layers/browsey'/k/'output.json'))
    for a in ['browsey','browsey-directed']:
        table=out['layers'][a]={}
        for k in variants:
            path=root/'grading'/a/'10'/k
            if not (path/'score.json').exists():
                continue
            table[k]=[by_layer(path/f'replay-{i}.log') for i in range(2)]
            print(a,k,[(len(r['playwright_failures']),r['browsey'].get('ok','no result')) for r in table[k]])
    (root/'diagnostics.json').write_text(json.dumps(out,indent=2,ensure_ascii=False)+'\n')

if __name__=='__main__':
    report()

