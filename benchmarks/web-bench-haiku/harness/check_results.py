"""Check the published summary files with Python's standard library. No model calls."""
import hashlib
import json
from pathlib import Path

base = Path(__file__).resolve().parent.parent
scores = json.loads((base / 'results.json').read_text())
details = json.loads((base / 'diagnostics.json').read_text())
history = json.loads((base / 'retention.json').read_text())
cases = set(map(str, range(1, 11)))
controls = {'meta', 'format'}
common = set.intersection(*(set(map(str, a['10']['grading']['valid'])) for a in scores.values()))
assert common == cases - {'6', '9'}
for name, stages in scores.items():
    g = stages['10']['grading']
    assert set(g['variants']) == cases | controls
    assert [r['code'] for r in g['clean']['agent']] == [0, 0]
    passed = sum(v == 'passed' for v in g['clean']['upstream'].values())
    assert passed == g['passes'] and g['total'] == 29
    assert abs(sum(s['meta']['usd'] for s in stages.values()) - stages['10']['cumulative_usd']) < 1e-8
    caught = set()
    for k, row in g['variants'].items():
        codes = [r['code'] for r in row['agent']]
        if k in controls:
            assert row['changes'] and row['valid'] and codes == [0, 0]
            continue
        ((test, status),) = row['upstream'].items()
        assert row['changes'] and status in ('failed', 'timedOut')
        assert row['valid'] == (g['clean']['upstream'][test] == 'passed')
        if codes == [1, 1]:
            assert all(r.get('signals') for r in row['agent'])
            caught.add(k)
        else:
            assert codes == [0, 0]
    assert caught == ({'1', '3'} if name == 'stock' else cases)
    diag = details['modified_grader'][name]
    assert list(diag['clean'].values()) == ['passed'] * 29
    assert diag['6'] == {'Check Submit Work Blog': 'failed'}
    assert diag['9'] == {'Check Edit Directly': 'timedOut'}
    print(name, passed, '/ 29 upstream,', len(caught & common), '/ 8 shared regressions, 0 / 4 false alarms')

for name, rows in details['layers'].items():
    assert set(rows) == cases | controls | {'clean'}
    for k, runs in rows.items():
        assert len(runs) == 2
        assert all(bool(r['playwright_failures']) == (k in cases) for r in runs)
    timeouts = sum(r['browsey']['timeout'] for k in cases for r in rows[k])
    print(name, timeouts, 'Browsey subprocess timeouts')
    if name == 'browsey-directed':
        for k, runs in rows.items():
            assert all(r['browsey']['ok'] == (k not in cases or k == '2') for r in runs)
            assert all(not r['browsey']['timeout'] for r in runs)
            if k in cases - {'2'}:
                assert all(r['browsey']['failures'] for r in runs)
assert {k for k, v in details['optional_standalone'].items() if not v['ok']} == set('3456789')
suites = history['browsey-directed']
assert [len(r['files']) for r in suites] == [2, 4, 6]
assert sorted(suites[0]['files'].values()) == suites[0]['separate_clean_replay_sha256']
for prev, current in zip(suites, suites[1:]):
    assert prev['files'].items() <= current['files'].items()
    assert all(sorted(current['files'].values()) == hashes for hashes in current['returned_sha256'])
assert len(suites[-1]['returned_sha256']) == 2
for name, digest in suites[-1]['files'].items():
    assert hashlib.sha256((base / 'suites' / name).read_bytes()).hexdigest() == digest
print('Verified all six suite files and their reuse across checkpoints.')

