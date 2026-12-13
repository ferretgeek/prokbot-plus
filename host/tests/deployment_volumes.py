"""An isolated Docker command boundary; archive bytes come from the system tar."""
import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HOST = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HOST))
import deploy
import backup
import data_init

PROJECT, HOST_TAG, BOX_TAG = 'demo', 'grokbot-host:local', deploy.BOX['localTag']
OLD, NEW, BOX = 'sha256:' + '1' * 64, 'sha256:' + '2' * 64, deploy.BOX['configDigest']
MOUNTS = {'host': {'host-data': '/data'}, 'box': {'box-home': '/home/box', 'box-workspace': '/workspace'},
          'gateway': {'gateway-data': '/data'}}
DATA_TARGETS = backup.BOX_DATA_TARGETS


def _box_memory_mounts(project, *, bind=False):
    if bind:
        return ([{'Type': 'bind', 'Source': f'/srv/prokbot/runtime/host-data/{tree}', 'Destination': t, 'RW': False}
                 for t, tree in DATA_TARGETS.items()], [])
    name = f'{project}_host-data'
    return ([{'Type': 'volume', 'Name': name, 'Destination': t, 'RW': False} for t in DATA_TARGETS],
            [{'Type': 'volume', 'Source': name, 'Target': t,
              'VolumeOptions': {'Subpath': str(backup.DATA_SOURCE_ROOT / tree)}} for t, tree in DATA_TARGETS.items()])


class Engine:
    def __init__(self, root):
        self.root = root
        self.root.mkdir()
        self.labels, self.containers, self.calls = {}, {}, []
        self.images, self.image_ids = {HOST_TAG: OLD, BOX_TAG: BOX}, {OLD, BOX}
        self.fail, self.before_create = (lambda cmd: False), (lambda name: None)
        self.after_build = self.before_up = lambda: None
        self.unhealthy, self.server = False, {'Version': '29.1.2', 'ApiVersion': '1.52'}
        self.tar = shutil.which('tar')
        if not self.tar:
            raise unittest.SkipTest('system tar is required')

    def volume(self, name, labels=None):
        if name not in self.labels:
            self.labels[name] = labels or {}
            (self.root / name).mkdir()
        return self.root / name

    def stack(self, services=('host', 'box'), project=PROJECT):
        for svc in services:
            mounts = []
            for suf, target in MOUNTS[svc].items():
                name = f'{project}_{suf}'
                (self.volume(name, {'com.docker.compose.project': project, 'com.docker.compose.volume': suf,
                                    'com.docker.compose.version': '2.40.3'}) / 'payload').write_bytes(f'{suf}: original'.encode())
                mounts.append({'Type': 'volume', 'Name': name, 'Destination': target, 'RW': True})
            self.container(svc, project, mounts, self.images[HOST_TAG if svc == 'host' else BOX_TAG])

    def container(self, service, project, mounts, image):
        cid = f'{project}-{service}'
        self.containers[cid] = {'Id': cid, 'Image': image, 'State': {'Status': 'running', 'Paused': False}, 'Mounts': mounts,
                                'Config': {'Labels': {'com.docker.compose.project': project, 'com.docker.compose.service': service}}}
        return cid

    def ids(self, project):
        return [i for i, c in self.containers.items() if c['Config']['Labels']['com.docker.compose.project'] == project]

    @staticmethod
    def error(cmd):
        raise subprocess.CalledProcessError(1, cmd)

    def lose_ack(self, matches):
        cmd0 = self.docker
        def wrap(cmd, **kw):
            res = cmd0(cmd, **kw)
            if matches(list(cmd)):
                self.error(cmd)
            return res
        return patch.object(self, 'docker', wrap)

    def docker(self, cmd, **kw):
        cmd = list(cmd)
        self.calls.append(cmd)
        if self.fail(cmd):
            self.error(cmd)
        filters = [cmd[i + 1] for i, v in enumerate(cmd) if v == '--filter']
        project = next((f.split('=', 2)[2] for f in filters if f.startswith('label=com.docker.compose.project=')), None)
        if cmd[:2] == ['volume', 'ls']:
            wanted = [f[6:].split('=', 1) for f in filters if f.startswith('label=')]
            return '\n'.join(n for n, l in self.labels.items() if all(k in l and (not v or l[k] == v[0]) for k, *v in wanted))
        if cmd[:2] == ['volume', 'inspect']:
            name = next((v for v in cmd[2:] if v in self.labels), None) or self.error(cmd)
            return json.dumps(self.labels[name] if '--format' in cmd else [{'Name': name, 'Labels': self.labels[name]}])
        if cmd[:2] == ['volume', 'create']:
            self.before_create(cmd[-1])
            self.volume(cmd[-1], dict(cmd[i + 1].split('=', 1) for i, v in enumerate(cmd) if v == '--label'))
            return cmd[-1]
        if cmd[:2] == ['volume', 'rm']:
            name = cmd[-1]
            if any(m.get('Name') == name for c in self.containers.values() for m in c['Mounts']):
                self.error(cmd)
            self.labels.pop(name)
            shutil.rmtree(self.root / name)
            return name
        if cmd[0] == 'ps':
            ids = self.ids(project) if project else list(self.containers)
            for f in filters:
                if f.startswith('status='):
                    ids = [i for i in ids if self.containers[i]['State']['Status'] == f[7:]]
                if f.startswith('volume='):
                    ids = [i for i in ids if any(m.get('Name') == f[7:] for m in self.containers[i]['Mounts'])]
            return '\n'.join(ids if ('-a' in cmd or '--all' in cmd) else
                             [i for i in ids if self.containers[i]['State']['Status'] in ('running', 'paused', 'restarting')])
        if cmd[0] == 'inspect':
            items = [self.containers[i] for i in cmd[1:] if i in self.containers] or self.error(cmd)
            fmt = cmd[cmd.index('--format') + 1]
            if fmt == '{{.State.Status}}':
                return '\n'.join(c['State']['Status'] for c in items)
            return '\n'.join(json.dumps({
                'Id': c['Id'], 'State': c['State'], 'Image': c['Image'], 'Labels': c['Config']['Labels'], 'Mounts': c['Mounts'],
                'SubpathMounts': [{'Target': m['Target'], 'Source': m.get('Source'), 'Subpath': m['VolumeOptions']['Subpath']}
                                  for m in c.get('HostConfig', {}).get('Mounts') or []
                                  if (m.get('VolumeOptions') or {}).get('Subpath')] if 'index .HostConfig "Mounts"' in fmt else [],
            }) for c in items)
        if cmd[0] in ('pause', 'unpause', 'stop', 'start'):
            st = {'pause': 'paused', 'unpause': 'running', 'stop': 'exited', 'start': 'running'}[cmd[0]]
            self.containers[cmd[-1]]['State'].update(Status=st, Paused=st == 'paused')
            return cmd[-1]
        if cmd[0] == 'run':
            ep = cmd[cmd.index('--entrypoint') + 1] if '--entrypoint' in cmd else None
            mount = dict(i.split('=', 1) for i in cmd[cmd.index('--mount') + 1].split(',') if '=' in i)
            directory = self.volume(mount.get('src') or mount['source'])
            assert '--pull=never' in cmd and cmd[cmd.index('--network') + 1] == 'none' and '--read-only' in cmd
            if ep == 'python3':
                data_init.initialise(directory / 'runtime/host-data', trusted_root=directory,
                                     uid=os.getuid() if os.name == 'posix' else data_init.UID,
                                     gid=os.getgid() if os.name == 'posix' else data_init.GID)
                return ''
            tar_args = cmd[cmd.index('-czf' if '-czf' in cmd else '-xzf'):]
            tar_args[tar_args.index('-C') + 1] = str(directory)
            subprocess.run([self.tar, *tar_args], check=True, stdin=kw.get('stdin'), stdout=kw.get('stdout'))
            return ''
        if cmd[:2] == ['image', 'ls']:
            return self.images.get(cmd[-1], '')
        if cmd[:2] == ['image', 'inspect']:
            ref = next((v for v in cmd[2:] if v in self.images or v in self.images.values() or v in self.image_ids), None) or self.error(cmd)
            return 'linux/amd64' if '{{.Os}}/{{.Architecture}}' in cmd else self.images.get(ref, ref)
        if cmd[:2] == ['image', 'tag'] or cmd[0] == 'tag':
            self.images[cmd[-1]] = self.images.get(cmd[-2], cmd[-2])
            return ''
        if cmd[:2] == ['image', 'rm']:
            del self.images[cmd[-1]]
            return ''
        if cmd[:2] == ['version', '--format']:
            return json.dumps(self.server)
        if cmd[0] == 'compose':
            if 'version' in cmd:
                return '2.40.3'
            project = cmd[cmd.index('-p') + 1]
            modes = ('host',) if any(str(p).endswith('compose.host.yaml') for p in cmd) else ('host', 'box')
            memory, env = any(str(p).endswith('compose.memory.yaml') for p in cmd), (kw.get('env') or {})
            external = env.get('PROKBOT_EXISTING_VOLUMES') == 'true'
            refs = {'host': env.get('GROKBOT_HOST_IMAGE', HOST_TAG), 'box': env.get('GROKBOT_BOX_IMAGE', BOX_TAG)}
            if 'config' in cmd:
                return json.dumps({
                    'services': {s: {'image': refs[s], 'volumes': [{'type': 'volume', 'source': n, 'target': t} for n, t in MOUNTS[s].items()] + (
                        [{'type': 'volume', 'source': 'host-data', 'target': t, 'read_only': True,
                          'volume': {'subpath': str(backup.DATA_SOURCE_ROOT / tree)}} for t, tree in DATA_TARGETS.items()]
                        if s == 'box' and memory else [])} for s in modes},
                    'volumes': {n: {'name': f'{project}_{n}', 'external': external} for s in modes for n in MOUNTS[s]},
                })
            if 'ps' in cmd:
                return '\n'.join(i for i in self.ids(project) if cmd[-1] not in MOUNTS or i == f'{project}-{cmd[-1]}')
            if 'stop' in cmd:
                for i in self.ids(project):
                    self.containers[i]['State'].update(Status='exited', Paused=False)
                return ''
            if 'up' in cmd:
                self.before_up()
                if external and any(f'{project}_{s}' not in self.labels for m in modes for s in MOUNTS[m]):
                    self.error(cmd)
                for s in modes:
                    mounts = [{'Type': 'volume', 'Name': f'{project}_{suf}', 'Destination': tgt, 'RW': True}
                              for suf, tgt in MOUNTS[s].items()]
                    for suf in MOUNTS[s]:
                        self.volume(f'{project}_{suf}', {'com.docker.compose.project': project,
                                                         'com.docker.compose.volume': suf,
                                                         'com.docker.compose.version': '2.40.3'})
                    mem_m, cfg = _box_memory_mounts(project) if (s == 'box' and memory) else ([], [])
                    cid = self.container(s, project, mounts + mem_m, self.images.get(refs[s], refs[s]))
                    self.containers[cid]['HostConfig'] = {'Mounts': cfg}
                if self.unhealthy:
                    (self.root / f'{project}_host-data' / 'partial-migration').touch()
                    self.error(cmd)
                return ''
        raise AssertionError(cmd)

    def deploy_run(self, cmd, **kw):
        assert cmd[0] == 'docker', cmd
        return SimpleNamespace(stdout=self.docker(cmd[1:], **kw))

    def build(self, args, image):
        self.calls.append(['build', image])
        self.images[image] = NEW
        self.image_ids.add(NEW)
        self.after_build()


class VolumeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home, self.e, self.source = Path(tmp.name) / 'instance', Engine(Path(tmp.name) / 'volumes'), Path(tmp.name) / 'snapshot'
        for obj, name, fn in ((deploy, 'run', self.e.deploy_run), (deploy, 'build', self.e.build),
                              (deploy, 'docker_platform', lambda: 'linux/amd64'),
                              (backup, 'run', lambda *c, **kw: self.e.docker(c, **kw)),
                              (backup, 'output', lambda *c: self.e.docker(c))):
            m = patch.object(obj, name, fn)
            m.start()
            self.addCleanup(m.stop)

    def invoke(self, *args): return deploy.main(['--home', str(self.home), '--project', PROJECT, *args])
    def restored(self, project, suffix): return self.e.root / f'{project}_{suffix}'
    def backups(self): return list((self.home / 'backups').glob('*/manifest.json'))

    def existing_stack(self, *, host_only=False):
        self.invoke(*(['--host-only', 'init'] if host_only else ['init']))
        self.e.stack(('host',) if host_only else ('host', 'box'))

    def snapshot(self, services=('host', 'box')):
        self.e.stack(services)
        backup.backup(PROJECT, self.source, HOST_TAG)

    def test_round_trip_wal_posix_restore_and_pause_safety(self):
        self.e.stack()
        if os.name != 'nt':
            db = sqlite3.connect(self.restored(PROJECT, 'host-data') / 'state.db')
            self.addCleanup(db.close)
            for s in ('pragma journal_mode=wal', 'pragma wal_autocheckpoint=0', 'create table m (b text)', "insert into m values ('ok')"):
                db.execute(s)
            db.commit()
            ws = self.restored(PROJECT, 'box-workspace')
            p = ws / 'priv'
            p.write_bytes(bytes(range(256)) * 4)
            p.chmod(0o600)
            os.link(p, ws / 'hl')
            (ws / 'sl').symlink_to('priv')
            (ws / 'empty').mkdir(mode=0o750)
        backup.backup(PROJECT, self.source, HOST_TAG)
        backup.restore(self.source, 'recovered', HOST_TAG)
        self.assertFalse(self.e.ids('recovered'))
        if os.name != 'nt':
            with contextlib.closing(sqlite3.connect(self.restored('recovered', 'host-data') / 'state.db')) as rdb:
                self.assertEqual((rdb.execute('select * from m').fetchall(), rdb.execute('pragma integrity_check').fetchone()), ([('ok',)], ('ok',)))
            c = self.restored('recovered', 'box-workspace')
            self.assertEqual(((c / 'sl').readlink(), (c / 'priv').stat().st_mode & 0o777, (c / 'hl').samefile(c / 'priv'),
                              list((c / 'empty').iterdir())), (Path('priv'), 0o600, True, []))

        mpath = self.source / 'manifest.json'
        orig = json.loads(mpath.read_text())
        for bad in ([], [*orig['volumes'][:-1], {**orig['volumes'][-1], 'sha256': '0' * 64}]):
            mpath.write_text(json.dumps({**orig, 'volumes': bad}))
            with self.assertRaises(ValueError):
                backup.restore(self.source, 'tamper', HOST_TAG)
        mpath.write_text(json.dumps(orig))

        self.e.before_create = lambda n: (self.e.volume(n) / 'payload').write_bytes(b'keep') if n == 'r2_host-data' else None
        with self.assertRaises((ValueError, RuntimeError)):
            backup.restore(self.source, 'r2', HOST_TAG)
        self.assertEqual((self.e.root / 'r2_host-data/payload').read_bytes(), b'keep')
        self.e.before_create = lambda n: None

        self.e.fail = lambda c: (c[0] == 'run' and any('r3_box-home' in v for v in c)) or c[:2] == ['volume', 'rm']
        with self.assertRaisesRegex(RuntimeError, 'partial restore'):
            backup.restore(self.source, 'r3', HOST_TAG)
        self.e.fail = lambda c: False
        with self.assertRaisesRegex(ValueError, 'already exists'):
            backup.restore(self.source, 'r3', HOST_TAG)
        with self.e.lose_ack(lambda c: c[:2] == ['volume', 'create'] and c[-1] == 'r4_host-data'), self.assertRaises(subprocess.CalledProcessError):
            backup.restore(self.source, 'r4', HOST_TAG)
        self.assertFalse(any(n.startswith('r4_') for n in self.e.labels))

        self.e.fail = lambda c: (_ for _ in ()).throw(SystemExit('stop')) if c[0] == 'run' and '-xzf' in c else False
        with self.assertRaises(SystemExit):
            backup.restore(self.source, 'r5', HOST_TAG)
        self.e.fail = lambda c: False
        deploy.main(['--home', str(self.home), '--project', 'r5', 'init'])
        with self.assertRaisesRegex(ValueError, 'volume|Volume|restore'):
            deploy.main(['--home', str(self.home), '--project', 'r5', 'update'])

        self.e.container('sidecar', 'other', self.e.containers['demo-host']['Mounts'], OLD)
        with self.assertRaisesRegex(ValueError, 'container|writer|project'):
            backup.backup(PROJECT, self.source.with_name('s1'), HOST_TAG)
        self.e.containers.pop('other-sidecar')
        mark, self.e.fail = len(self.e.calls), (lambda c: c == ['unpause', 'demo-box'])
        with self.assertRaisesRegex(RuntimeError, 'demo-box'):
            backup.backup(PROJECT, self.source.with_name('s2'), HOST_TAG)
        self.assertEqual([c[-1] for c in self.e.calls[mark:] if c[0] == 'unpause'], ['demo-box', 'demo-host'])
        self.e.fail = lambda c: False
        self.e.docker(['unpause', 'demo-box'])
        s3 = self.source.with_name('s3')
        with self.e.lose_ack(lambda c: c == ['pause', 'demo-box']), self.assertRaises(subprocess.CalledProcessError):
            backup.backup(PROJECT, s3, HOST_TAG)
        self.assertEqual(
            (self.e.containers['demo-host']['State']['Status'], self.e.containers['demo-box']['State']['Status']),
            ('running', 'running'),
        )
        self.assertFalse((s3 / 'manifest.json').exists())
        box = self.e.containers[f'{PROJECT}-box']
        box['Mounts'].extend(_box_memory_mounts(PROJECT, bind=True)[0])
        self.assertEqual(set(backup.project_services(PROJECT, ('host', 'box'), host_data=True)), {'host', 'box'})

    def test_box_data_mount_validation_rejects_partial_extra_wrong_and_writable(self):
        self.e.stack()
        box = self.e.containers[f'{PROJECT}-box']
        vol_mounts, host_mounts = _box_memory_mounts(PROJECT)
        box['Mounts'].extend(vol_mounts)
        box['HostConfig'] = {'Mounts': host_mounts}
        orig_m = [dict(m) for m in box['Mounts']]
        orig_hc = [dict(m, VolumeOptions=dict(m['VolumeOptions'])) for m in host_mounts]
        cases = [
            ('partial', lambda: box.__setitem__('Mounts', orig_m[:-1]), 'incomplete'),
            ('extra-secrets', lambda: box['Mounts'].append({
                'Type': 'bind', 'Source': '/srv/prokbot/runtime/host-data/connector-secrets',
                'Destination': '/data/runtime/host-data/connector-secrets', 'RW': True,
            }), 'unapproved'),
            ('extra-transcripts', lambda: box['Mounts'].append({
                'Type': 'bind', 'Source': '/srv/prokbot/runtime/host-data/agent-transcripts',
                'Destination': '/data/runtime/host-data/agent-transcripts', 'RW': True,
            }), 'unapproved'),
            ('wrong-source', lambda: box['Mounts'][2].__setitem__('Name', 'another_host-data'), 'expected Host-data tree'),
            ('writable', lambda: next(m for m in box['Mounts'] if m['Destination'] == '/data/runtime/host-data/agents').__setitem__('RW', True),
             'writable; it must be read-only'),
            ('wrong-subpath', lambda: box['HostConfig']['Mounts'][0]['VolumeOptions'].__setitem__('Subpath', 'runtime/host-data/connector-secrets'),
             'expected Host-data tree'),
        ]
        for label, mutate, pattern in cases:
            with self.subTest(label):
                box['Mounts'] = [dict(m) for m in orig_m]
                box['HostConfig'] = {'Mounts': [dict(m, VolumeOptions=dict(m['VolumeOptions'])) for m in orig_hc]}
                mutate()
                with self.assertRaisesRegex(ValueError, pattern):
                    backup.project_services(PROJECT, ('host', 'box'), host_data=True)

    def test_upgrade_failure_and_recovery(self):
        self.existing_stack()
        self.e.docker(['stop', 'demo-box'])
        self.e.fail = lambda c: c[0] == 'run' and '-czf' in c
        with self.assertRaises(subprocess.CalledProcessError):
            self.invoke('update')
        self.assertEqual((self.e.containers['demo-host']['State']['Status'], self.e.containers['demo-box']['State']['Status']), ('running', 'exited'))
        self.e.fail = lambda c: False
        self.e.docker(['start', 'demo-box'])

        self.e.after_build = lambda: (self.restored(PROJECT, 'host-data') / 'payload').write_bytes(b'last write')
        self.e.unhealthy = True
        with self.assertRaises((ValueError, RuntimeError, subprocess.CalledProcessError)):
            self.invoke('update')
        self.assertTrue(all(c['State']['Status'] == 'exited' for c in self.e.containers.values()))
        snap = self.backups()[0].parent
        self.e.unhealthy, self.e.images[BOX_TAG], self.e.images[HOST_TAG] = False, 'sha256:' + '4' * 64, NEW
        rec = ['--home', str(self.home.parent / 'rec'), '--project', 'recovered']
        deploy.main([*rec, 'init'])
        deploy.main([*rec, 'recover', '--directory', str(snap)])
        self.assertEqual((self.e.containers['recovered-host']['Image'], self.e.containers['recovered-box']['Image'],
                          (self.restored('recovered', 'host-data') / 'payload').read_bytes()), (OLD, BOX, b'last write'))
        with self.assertRaises(ValueError):
            deploy.main([*rec, 'recover', '--directory', str(snap)])

    def test_upgrade_rejects_empty_replacement_and_concurrent_lock(self):
        self.existing_stack()
        self.e.before_up = lambda: self.e.labels.pop('demo_host-data')
        with self.assertRaisesRegex(RuntimeError, 'No automatic data rollback'):
            self.invoke('update')

    def test_upgrade_serializes_concurrent_lock(self):
        other = ['--home', str(self.home.parent / 'h2'), '--project', PROJECT, '--host-only']
        deploy.main([*other, 'init'])
        self.existing_stack(host_only=True)
        self.e.before_up = lambda: (setattr(self.e, 'before_up', lambda: None),
                                    self.assertRaisesRegex(ValueError, 'operation', deploy.main, [*other, 'update']))
        self.invoke('update')
        self.assertEqual(self.e.containers['demo-host']['Image'], NEW)

    def test_memory_mount_upgrade_replaces_writable_and_rejects_started_writable_box(self):
        dm = lambda: [m for m in self.e.containers[f'{PROJECT}-box']['Mounts'] if m['Destination'].startswith('/data')]
        self.e.server = {'Version': '24.0.2', 'ApiVersion': '1.43'}
        self.invoke('init')
        self.invoke('up')
        self.assertEqual(dm(), [])
        self.e.server = {'Version': '29.1.2', 'ApiVersion': '1.52'}
        self.invoke('update')
        self.assertEqual({m['Destination']: m['RW'] for m in dm()}, dict.fromkeys(DATA_TARGETS, False))
        for m in dm():
            m['RW'] = True
        with contextlib.redirect_stderr(io.StringIO()) as notice:
            self.invoke('update')
        self.assertIn('replaces those mounts with read-only ones', notice.getvalue())
        self.assertEqual({m['Destination']: m['RW'] for m in dm()}, dict.fromkeys(DATA_TARGETS, False))

        base_docker = self.e.docker
        def inject_writable(cmd, **kw):
            res = base_docker(cmd, **kw)
            if cmd[0] == 'compose' and 'up' in cmd:
                for m in self.e.containers[f'{PROJECT}-box']['Mounts']:
                    if m['Destination'] in DATA_TARGETS:
                        m['RW'] = True
            return res
        with patch.object(self.e, 'docker', inject_writable), \
             self.assertRaisesRegex(RuntimeError, 'Project services are stopped.*must be read-only'):
            self.invoke('update')
        self.assertTrue(all(c['State']['Status'] == 'exited' for c in self.e.containers.values()))


if __name__ == '__main__':
    with contextlib.redirect_stdout(io.StringIO()):
        unittest.main()
