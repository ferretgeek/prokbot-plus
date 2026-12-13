"""Offline fixtures only. The `measured` branch is exercised with temporary records; never publish these."""
import contextlib
from datetime import datetime, timezone
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
from threading import Event
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'bench'))
import bench
import evidence
import guest
import telemetry


def sha(s):
    return hashlib.sha256(s.encode()).hexdigest()


def dump(path, rows):
    data = ''.join(json.dumps(r, separators=(',', ':')) + '\n' for r in rows)
    path.write_bytes(data.encode())
    return sha(data)


def fixture(directory, mode='x86-local', number=1, after=False, synthetic=True, extra=False, mutate=None):
    directory.mkdir(parents=True, exist_ok=True)
    start, duration = 1_700_000_000_000 + (number + 10 * after) * 10_000_000, 4140000 if extra else 4020000
    run_id = f"{'after' if after else 'before'}-{number}"
    phases = {n: {'startMs': start + a, 'endMs': start + b} for n, a, b in (
        ('build', 10000, 60000), ('cold', 60000, 90000), ('idle', 90000, 150000), ('chat', 150000, 210000),
        ('desktop', 210000, 270000), ('restart', 270000, 330000), ('soak', 330000, 3930000), ('concurrent', 3930000, 4110000),
    ) if (extra or n not in ('build', 'concurrent')) and (mode != 'host-only' or n != 'desktop')}
    m = {'schema': 1, 'runId': run_id, 'mode': mode, 'revision': ('b' if after else 'a') * 40,
         'origin': 'synthetic' if synthetic else 'measured', 'modelKind': 'external-api', 'phases': phases,
         **{f: sha(f) for f in evidence.PREREQ}, 'provisioned': {}, 'traceSha256': {}}
    actions = []
    def receipt(phase, check, a, b, client='user1'):
        item = {'runId': run_id, 'source': 'synthetic' if synthetic else 'build-log' if phase == 'build' else 'real-client',
                'phase': phase, 'check': check, 'id': f'a{len(actions)}', 'client': client, 'startMs': start + a,
                'endMs': start + b, 'ok': True, 'evidenceSha256': sha(run_id + str(len(actions)))}
        if check in evidence.CHAT:
            item['upstreamMs'] = (b - a) // 2
        actions.append(item)
    for role in (guest.MODES[mode] if extra else ()):
        receipt('build', 'pinned-inputs', 10000, 11000, role)
        receipt('build', 'image-ready', 40000, 50000, role)
    for phase, check, a, b in (
        ('cold', 'client-ready', 60500, 80000), ('idle', 'idle-healthy', 141000, 148000),
        ('chat', 'chat-reply', 153000, 156000), ('chat', 'context-reply', 159000, 163000),
        *([] if mode == 'host-only' else [('desktop', 'desktop-frame', 214000, 218000), ('desktop', 'desktop-input', 220000, 225000)]),
        ('restart', 'identity-restored', 305000, 310000), ('restart', 'history-restored', 315000, 320000),
        *(('soak', 'chat-reply', sec * 1000 - 100, sec * 1000) for sec in range(360, 3930, 60)),
    ):
        receipt(phase, check, a, b)
    if extra:
        receipt('concurrent', 'chat-reply', 3931000, 4109000, 'user1')
        receipt('concurrent', 'chat-reply', 3932000, 4108000, 'user2')
    traces = {}
    for role, (arch, names) in guest.MODES[mode].items():
        arch, cap = arch or 'linux/amd64', 2 << 30
        m['provisioned'][role] = {'vcpus': 2, 'ramBytes': cap}
        rows = [{'type': 'header', 'schema': 1, 'origin': 'synthetic' if synthetic else 'linux-whole-guest',
                 'runId': run_id, 'mode': mode, 'role': role, 'project': f'demo-{role}', 'boot': sha('boot' + role),
                 'intervalMs': 30000, 'durationMs': duration,
                 'machine': {'key': sha(role), 'arch': arch, 'virt': 'kvm', 'os': 'fixture', 'osVersion': '1',
                             'kernel': 'fixture', 'dockerVersion': 'fixture', 'pageBytes': 4096, 'tickHz': 100,
                             'disks': {'root': 'root', 'docker': 'root'}}}]
        ids = {n: sha(n + run_id) for n in names}
        for i, ms in enumerate(range(0, duration + 1, 30000)):
            svcs = {n: {'id': ids[n], 'image': sha(n + str(after)), 'arch': arch if n == 'host' else 'linux/amd64',
                        'state': 'running', 'health': 'none',
                        'started': datetime.fromtimestamp((start + (281000 if (n == 'host' and ms >= 300000) else 61000)) / 1000,
                                                          timezone.utc).isoformat(timespec='milliseconds'),
                        'autoRestarts': 0, 'oomKilled': False,
                        'usage': {'cpuUs': i * 3000000, 'ramBytes': 200000, 'oom': 0, 'oomKills': 0, 'processCount': 3,
                                  'rssMissed': 0, 'processRssBytes': 160000, 'initStartTicks': 250 if (n == 'host' and ms >= 300000) else 15,
                                  'initTicks': i * 150, 'initRssBytes': 45000,
                                  'limits': {'cpuCores': None, 'memoryBytes': None, 'swapBytes': None, 'cpuSet': '0-1'}}}
                    for n in names} if ms >= 90000 else {}
            used = 200000 + (80000 if i == 10 else 5 * i)
            g = {'vcpus': 2, 'cpuTicks': [60 * i, 190 * i, 25 * i, 25 * i], 'ramBytes': cap - 50000000,
                 'availableBytes': 800000000 if after else 750000000, 'swapBytes': 900000, 'swapUsedBytes': 2 * i,
                 'swapInPages': 4 + i, 'swapOutPages': 10 + i, 'oomKills': 0, 'disks': {'root': [2000000, used, 2000000 - used - 5]}}
            rows.append({'type': 'sample', 'seq': i, 'monoMs': 10000 + ms, 'atMs': start + ms, 'guest': g, 'services': svcs})
        for n in names:
            ev = [('start', 61000)] + ([('die', 276000), ('start', 281000), ('restart', 281001)] if n == 'host' else [])
            rows.extend({'type': 'event', 'service': n, 'atMs': start + ms, 'action': act, 'id': ids[n]} for act, ms in ev)
        rows.append({'type': 'end', 'samples': duration // 30000 + 1, 'eventsComplete': True})
        traces[role] = rows
    if mutate:
        mutate(m, actions, traces)
    for role, rows in traces.items():
        m['traceSha256'][role] = dump(directory / f'{role}.jsonl', rows)
    m['actionLogSha256'] = dump(directory / 'actions.jsonl', actions)
    (directory / 'run.json').write_text(json.dumps(m), encoding='ascii')
    return directory


class BenchmarkTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()

    def check(self, mutate=None, **kw):
        return evidence.inspect_run(fixture(self.root / 'run', mutate=mutate, **kw))

    def test_evidence_validation_artifacts_cgroups_and_observer(self):
        for mode, roles in guest.MODES.items():
            r = evidence.inspect_run(fixture(self.root / mode, mode=mode))
            self.assertEqual((r['eligibleRound'], set(r['machines'])), (False, set(roles)))
        for syn in (False, True):
            base = self.root / ('syn' if syn else 'meas')
            for after, side in ((False, 'before'), (True, 'after')):
                for n in range(1, 4):
                    fixture(base / side / str(n), number=n, after=after, synthetic=syn, extra=not syn)
            r = evidence.compare(base / 'before', base / 'after')
            self.assertEqual((r['eligibleForReview'], r['buildObserved'], r['concurrencyAndHeadroomObserved']),
                             (not syn, not syn, not syn), r['issues'])
            if not syn:
                self.assertEqual(r['deltas']['host.soak.ramPeakBytes']['pairedDeltas'], [-50000000] * 3)

        def oom_missing(_m, _a, t):
            t['host'][7]['services']['box']['usage'] = None
            for r in t['host'][8:]:
                if r['type'] == 'sample':
                    r['guest']['oomKills'] = 1
        for fn, extra, needle in ((oom_missing, False, 'whole-guest OOM'),
                                  (lambda m, a, t: a[0].update(source='probe'), True, 'real client'),
                                  (lambda m, a, t: t['host'][-2].update(id=sha('other')), False, 'lifecycle not bound')):
            r = self.check(fn, synthetic=False, extra=extra)
            self.assertTrue(not r['eligibleRound'] and any(needle in s for s in r['issues']))
        for fn in (lambda m, a, t: t['host'].pop(), lambda m, a, t: t['host'][10].update(seq=3),
                   lambda m, a, t: t['host'][10]['guest'].update(swapBytes=-1), lambda m, a, t: a[2].update(upstreamMs=1000000)):
            with self.assertRaises(ValueError):
                self.check(fn)
        for raw, pat in (('{"x":1,"x":2}', 'Duplicate'), ('{"x":NaN}', 'Non-finite')):
            with self.assertRaisesRegex(ValueError, pat):
                telemetry.decode(raw)
        for mode, fn in (('arm-emulated', lambda m, a, t: t['host'][0]['machine'].update(arch='linux/amd64')),
                         ('arm-split', lambda m, a, t: t.pop('desktop')),
                         ('host-only', lambda m, a, t: m['provisioned']['host'].update(ramBytes=512 * 1024**2))):
            with self.assertRaises(ValueError):
                evidence.inspect_run(fixture(self.root / mode, mode=mode, mutate=fn))

        path, raw_dir = fixture(self.root / 'review', synthetic=False), self.root / 'redacted'
        raw_dir.mkdir()
        actions = [json.loads(l) for l in (path / 'actions.jsonl').read_bytes().splitlines()]
        for i, act in enumerate(actions):
            (raw_dir / act['evidenceSha256']).write_bytes(f'before-1{i}'.encode())
        self.assertTrue(evidence.inspect_run(path, raw_dir)['eligibleRound'])
        (raw_dir / actions[0]['evidenceSha256']).write_bytes(b'altered')
        self.assertFalse(evidence.inspect_run(path, raw_dir)['eligibleRound'])

        with patch.object(guest, 'output') as docker, self.assertRaisesRegex(ValueError, 'isolated-guest'):
            bench.main(['sample', '--mode', 'x86-local', '--role', 'host', '--project', 'b', '--run-id', '1',
                        '--out', str(self.root / 'f.jsonl'), '--duration', '10'])
        docker.assert_not_called()

        cid, proc, cg = sha('scoped'), self.root / 'proc', self.root / 'cgroups'
        parent, leaf = cg / 'system.slice', cg / 'system.slice' / f'docker-{cid}.scope'
        for d in (leaf / 'child', proc / '10', proc / '11'):
            d.mkdir(parents=True)
        for d, m in (
            (parent, {'cpu.max': '100000 100000', 'memory.max': '10000', 'memory.swap.max': '2000'}),
            (leaf, {'cpu.max': 'max 100000', 'memory.max': '20000', 'memory.swap.max': 'max', 'cpuset.cpus.effective': '0-1',
                    'memory.events': 'oom 1\noom_kill 0', 'cgroup.procs': '10', 'cgroup.stat': 'nr_descendants 1',
                    'memory.current': '4000', 'cpu.stat': 'usage_usec 66666'}),
            (leaf / 'child', {'cgroup.procs': '11\n12'}),
            (proc / '10', {'stat': '10 (name ) with spaces) S ' + ' '.join(['0'] * 10 + ['14', '15'] + ['0'] * 6 + ['123', '0', '2']),
                           'cgroup': f'0::/system.slice/docker-{cid}.scope'}),
            (proc / '11', {'stat': '11 (child) S ' + ' '.join(['0'] * 10 + ['14', '15'] + ['0'] * 6 + ['123', '0', '3'])}),
        ):
            for k, v in m.items():
                (d / k).write_text(v, encoding='ascii')
        u = guest.usage(proc, cg, 10, cid, 4096)
        self.assertEqual((u['limits']['memoryBytes'], u['processCount'], u['rssMissed'], u['processRssBytes']), (10000, 3, 1, 5 * 4096))
        with self.assertRaisesRegex(ValueError, 'attribute'):
            guest.usage(proc, cg, 10, sha('other'), 4096)

        header, stop, clock = {'type': 'header', 'machine': {'pageBytes': 4096}}, Event(), [100.0]
        class FakeProc:
            __enter__ = lambda s: s
            __exit__ = lambda s, *a: None
            poll = lambda s: -15 if stop.is_set() else None
            wait = lambda s, timeout=None: -15
            terminate = lambda s: stop.set()
            stdout = property(lambda s: iter(('101000000000\tstart\t' + sha('obs') + '\thost\n',)))
        args = SimpleNamespace(project='fix', mode='host-only', role='host', out=self.root / 'out.jsonl', interval=1, duration=2)
        with patch.object(guest, 'environment', return_value=(header, {})), patch.object(guest, 'whole', return_value={}), \
             patch.object(guest, 'services', return_value={}), patch.object(guest.subprocess, 'Popen', return_value=FakeProc()), \
             patch.object(guest.time, 'monotonic', side_effect=lambda: clock[0]), \
             patch.object(guest.time, 'sleep', side_effect=lambda s: clock.__setitem__(0, clock[0] + s)), \
             patch.object(guest.time, 'monotonic_ns', side_effect=lambda: int(clock[0] * 1e9)), \
             patch.object(guest.time, 'time_ns', side_effect=lambda: int(clock[0] * 1e9)), contextlib.redirect_stderr(io.StringIO()):
            guest.record(args)
        self.assertEqual(json.loads(args.out.read_bytes().splitlines()[-1]), {'type': 'end', 'samples': 3, 'eventsComplete': True})
        self.assertEqual(evidence.overlap_windows([{'client': c, 'startMs': s, 'endMs': e} for c, s, e in
                                                   [('a', 1, 14), ('b', 4, 7), ('c', 9, 12)]]), [[4, 7], [9, 12]])


if __name__ == '__main__':
    unittest.main()
