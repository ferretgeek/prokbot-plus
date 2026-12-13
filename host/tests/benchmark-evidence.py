"""Offline validator regressions using in-memory records."""
from io import BytesIO
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from benchmark_checks import evidence, fixture, sha


class MemoryPath:
    def __init__(self, name='round'):
        self.name, self.children, self.data = name, {}, None
    mkdir = lambda self, **_kw: None
    __truediv__ = lambda self, n: self.children.setdefault(n, MemoryPath(n))
    is_dir = lambda self: self.data is None
    iterdir = lambda self: self.children.values()
    write_bytes = lambda self, d: setattr(self, 'data', d)
    write_text = lambda self, d, encoding='utf-8': setattr(self, 'data', d.encode(encoding))
    open = lambda self, _m: BytesIO(self.read_bytes())
    glob = lambda self, _p: [e for e in self.iterdir() if e.name.endswith('.jsonl')]
    def read_bytes(self):
        if self.data is None:
            raise FileNotFoundError(self.name)
        return self.data


def reviewed(change=None, **opts):
    return evidence.inspect_run(fixture(MemoryPath(), synthetic=False, extra=True, mutate=change, **opts))


class EvidenceTests(unittest.TestCase):
    def test_diagnostic_vm_header_zero_swap_and_paired_controls(self):
        r = reviewed(mode='host-only')
        self.assertTrue(not r['eligibleRound'] and any('Host-only' in s for s in r['issues']))
        for change in ({'virt': 'systemd-nspawn'}, {'virt': 'unknown'}, {'kernel': 'linux-microsoft-standard-WSL2'}):
            with self.assertRaisesRegex(ValueError, 'whole VM'):
                reviewed(lambda m, a, t: t['host'][0]['machine'].update(change))
        for paging in ('swapInPages', 'swapOutPages', None):
            def no_swap(_m, _a, traces):
                for row in traces['host']:
                    if row['type'] == 'sample':
                        row['guest'].update(swapBytes=0, swapUsedBytes=0, swapInPages=17, swapOutPages=23)
                        if paging:
                            row['guest'][paging] += row['seq']
            res = reviewed(no_swap)
            g = res['machines']['host']['observation']['guest']
            self.assertEqual((res['eligibleRound'], g['swapInBytes'] > 0, g['swapOutBytes'] > 0),
                             (paging is None, paging == 'swapInPages', paging == 'swapOutPages'))

        def put(side, after, n=1, skewed=False, timeout=False, changed=None):
            def edit(m, actions, _t):
                soak = [a for a in actions if a['phase'] == 'soak']
                for i, a in enumerate(soak):
                    a['client'] = ('after' if after else 'before') + ('1' if ((i == 0) if skewed else (i % 2 == 0)) else '2')
                actions.append(dict(soak[0], id='retry', startMs=soak[0]['endMs'], endMs=soak[0]['endMs'] + 100,
                                    evidenceSha256=sha(m['runId'] + ':retry')))
                soak[0]['ok'] = not timeout
                if changed:
                    m[changed] = sha('diff')
            fixture(side / str(n), synthetic=False, extra=True, after=after, number=n, mutate=edit)

        before, after = MemoryPath('before'), MemoryPath('after')
        for n in range(1, 4):
            put(before, False, n)
            put(after, True, n)
        self.assertTrue(evidence.compare(before, after)['eligibleForReview'])
        for opts, field in (({'skewed': True}, 'plan'), ({'changed': 'modelConfigSha256'}, 'controls'),
                            ({'changed': 'workloadSha256'}, 'controls')):
            put(after, True, **opts)
            with self.assertRaisesRegex(ValueError, 'Mismatched before/after control: ' + field):
                evidence.compare(before, after)
        put(after, True, timeout=True)
        failed = evidence.compare(before, after)
        self.assertEqual((failed['eligibleForReview'], failed['deltas'], failed['rounds'][0]['after']['actions']['soak']['errors']), (False, {}, 1))


if __name__ == '__main__':
    unittest.main()
