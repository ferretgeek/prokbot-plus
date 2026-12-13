"""Same-daemon identity and shared-tag transactions, without a Docker socket."""
import contextlib
import io
import json
import subprocess
import unittest
from unittest.mock import patch

import deployment_volumes as fixtures
from deployment_volumes import HOST_TAG, NEW, OLD, PROJECT, backup, deploy


class IdentityTests(unittest.TestCase):
    def setUp(self):
        self.f = fixtures.VolumeTests()
        self.f.setUp()
        self.addCleanup(self.f.doCleanups)
        self.engine, self.source = self.f.e, self.f.source

    def recover(self, args, source=None): deploy.main([*args, 'recover', '--directory', str(source or self.source)])
    def home(self, project, port):
        args = ['--home', str(self.f.home.parent / f'home-{project}'), '--project', project]
        deploy.main([*args, '--host-only', 'init', '--port', str(port)])
        return args
    def original(self):
        home = self.home(PROJECT, 18080)
        self.f.snapshot(('host',))
        self.engine.docker(['stop', 'demo-host'])
        return home
    def assert_no_activation(self, call):
        start = len(self.engine.calls)
        with self.assertRaises((ValueError, RuntimeError)):
            call()
        self.assertFalse(any(c[0] in ('build', 'stop', 'start', 'pause', 'run') or 'up' in c for c in self.engine.calls[start:]))

    def test_lineage_concurrency_legacy_and_tag_rollback_gates(self):
        origin = self.original()
        first = self.home('first', 18081)
        self.recover(first)
        self.assert_no_activation(lambda: self.recover(self.home('second', 18082)))

        nested = self.f.home.parent / 'nested'
        backup.backup('first', nested, OLD)
        self.engine.docker(['stop', 'first-host'])
        other, target = self.home('other', 18083), self.home('target', 18084)
        def competing():
            self.engine.before_up = lambda: None
            self.assert_no_activation(lambda: self.recover(other, nested))
        self.engine.before_up = competing
        self.recover(target)
        self.assert_no_activation(lambda: deploy.main([*origin, 'update']))
        self.assert_no_activation(lambda: deploy.main([*first, 'update']))
        self.engine.docker(['stop', 'target-host'])
        deploy.main([*self.home('fresh', 18085), 'up'])
        self.recover(self.home('third', 18086))
        self.assertTrue(all(self.engine.containers[f'{n}-host']['State']['Status'] == 'running' for n in ('fresh', 'third')))

        self.setUp()
        self.engine.stack(('host',))
        self.engine.labels['demo_host-data'].pop('com.docker.compose.version')
        self.engine.docker(['stop', 'demo-host'])
        backup.backup(PROJECT, self.source, OLD)
        self.assertIsNone(json.loads((self.source / 'manifest.json').read_bytes()).get('lineageRoot'))
        self.assert_no_activation(lambda: self.recover(self.home('target', 18082)))
        backup.restore(self.source, 'offline', OLD)
        self.assertFalse(self.engine.ids('offline'))

        self.setUp()
        self.f.existing_stack(host_only=True)
        other, cmd0 = 'sha256:' + '9' * 64, self.engine.docker
        def concurrent(cmd, **kw):
            res = cmd0(cmd, **kw)
            if list(cmd) == ['image', 'tag', NEW, HOST_TAG]:
                self.engine.images[HOST_TAG] = other
                self.engine.error(cmd)
            return res
        with patch.object(self.engine, 'docker', concurrent), self.assertRaisesRegex(RuntimeError, 'rollback NOT confirmed'):
            self.f.invoke('update')
        self.assertEqual(self.engine.images[HOST_TAG], other)

        del self.engine.images[HOST_TAG]
        publish, rollback = ['image', 'tag', NEW, HOST_TAG], ['image', 'rm', '--no-prune', HOST_TAG]
        with self.engine.lose_ack(lambda c: c in (publish, rollback)), self.assertRaises(subprocess.CalledProcessError):
            self.f.invoke('update')
        self.assertNotIn(HOST_TAG, self.engine.images)
        self.assertEqual(self.engine.containers['demo-host']['State']['Status'], 'running')
        self.engine.unhealthy = True
        with self.assertRaisesRegex(RuntimeError, 'Project services are stopped'):
            self.f.invoke('update')
        self.assertNotIn(HOST_TAG, self.engine.images)

    def test_offline_copy_isolation_warning_and_collision_gates(self):
        origin = self.original()
        known = json.loads((self.source / 'manifest.json').read_bytes())
        legacy = self.f.home.parent / 'legacy-offline'
        legacy.mkdir()
        for rec in known['volumes']:
            (legacy / rec['file']).write_bytes((self.source / rec['file']).read_bytes())
        (legacy / 'manifest.json').write_text(json.dumps({k: v for k, v in known.items() if k != 'lineageRoot'}))
        backup.restore(legacy, 'offline', OLD)
        offline = self.f.restored('offline', 'host-data') / 'payload'
        self.assert_no_activation(lambda: deploy.main([*origin, 'update']))
        fresh, blank = self.home('fresh', 18082), self.home('blank', 18083)
        deploy.main([*fresh, 'up'])
        deploy.main([*fresh, 'update'])
        self.assertEqual((self.engine.ids('offline'), offline.read_bytes()), ([], b'host-data: original'))

        cid = self.engine.container('host', 'third-party', [{'Type': 'volume', 'Name': 'offline_host-data',
                                                             'Destination': '/data', 'RW': True}], OLD)
        for status in ('running', 'paused'):
            if status == 'paused':
                self.engine.docker(['pause', cid])
            self.assert_no_activation(lambda: deploy.main([*blank, 'up']))
            self.assert_no_activation(lambda: deploy.main([*fresh, 'update']))
        self.engine.containers.pop(cid)

        cache = self.engine.volume('cache_host-data', {}) / 'sentinel'
        cache.write_bytes(b'external')
        for project, port in (('cache', 18084), ('offline', 18085)):
            t = self.home(project, port)
            self.assert_no_activation(lambda: deploy.main([*t, 'up']))
            self.assert_no_activation(lambda: self.recover(t))

        self.engine.unhealthy = True
        phases, cmd0 = [], self.engine.docker
        with patch.object(self.engine, 'docker', lambda c, **kw: (phases.append('stop') if c[0] == 'stop' else None, cmd0(c, **kw))[1]), \
             patch('builtins.print', side_effect=lambda t, **kw: phases.append('warning') if 'automatic recovery is blocked' in str(t) else None):
            with self.assertRaises(RuntimeError) as fail:
                deploy.main([*fresh, 'update'])
        self.assertEqual(phases[:2], ['warning', 'stop'])
        self.assertIn('data-only restore', str(fail.exception))


if __name__ == '__main__':
    with contextlib.redirect_stdout(io.StringIO()):
        unittest.main()
