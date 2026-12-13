import contextlib
import importlib.util
import io
import json
from pathlib import Path
import re
import socket
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

HOST = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HOST))
import deploy
import backup
import platforms

spec = importlib.util.spec_from_file_location('builder', HOST / 'release/build-docker.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.args = ['--home', str(self.home)]

    def invoke(self, *args):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            deploy.main(self.args + list(args))
        return out.getvalue()

    def test_platforms_init_ports_doctor_and_runtime_versions(self):
        self.assertEqual((platforms.host_platform('Linux', 'x86_64'), platforms.host_platform('Linux', 'aarch64')),
                         ('linux/amd64', 'linux/arm64'))
        for pair in (('windows', 'amd64'), ('linux', 'armv7l')):
            with self.assertRaises(ValueError):
                platforms.host_platform(*pair)
        self.assertEqual((builder.choose_runtime('linux/amd64', False)[1],
                          builder.choose_runtime('linux/arm64', True)[1]), (True, False))
        with patch.object(sys, 'argv', ['build']), patch.object(builder, 'docker_platform', return_value='linux/arm64'), \
             patch.object(builder, 'check_box_execution', side_effect=ValueError('no emulator')), \
             patch.object(builder, 'prepare_box') as box:
            with self.assertRaisesRegex(ValueError, 'no emulator'):
                builder.main()
            box.assert_not_called()

        for flags in (['--web-port', '18080'], ['--public-url', 'http://bot/path'],
                      ['--public-url', 'https://bot.example.org', '--web-public-url', 'https://BOT.example.org:443']):
            with self.assertRaises(ValueError):
                self.invoke('init', *flags)
        self.assertFalse((self.home / '.env').exists())
        self.assertEqual(json.loads(self.invoke('init', '--port', '18082'))['webClientUrl'], 'http://127.0.0.1:18083/web/')
        (self.home / '.env').unlink()
        self.invoke('--host-only', '--project', 'mybot', 'init', '--listen', '::1', '--public-url', 'http://[::1]:18080')
        with self.assertRaisesRegex(ValueError, 'never overwrites'):
            self.invoke('init')
        with self.assertRaisesRegex(ValueError, 'Project name conflicts'):
            self.invoke('--project', 'other', 'status')

        (self.home / '.env').write_text("GROKBOT_PUBLIC_URL=https://bot.example.org\n"
                                        "GROKBOT_WEB_PUBLIC_URL='https://BOT.example.org:443/'\n")
        with self.assertRaisesRegex(ValueError, 'must differ from GROKBOT_PUBLIC_URL'):
            deploy.check_web_address(self.home)

        cfg = {'services': {'host': {'ports': [{'published': '18081', 'target': 8001}]}}}
        ps_out = lambda _c: 'other\n'
        docker = lambda c, **kw: SimpleNamespace(stdout=json.dumps(cfg) if c[-3:] == ['config', '--format', 'json'] else ps_out(c))
        with patch.object(deploy, 'run', side_effect=docker), \
             patch.object(deploy.volume_backup, 'project_ids', return_value=['own']):
            with self.assertRaisesRegex(ValueError, 'Port 18081 of host is already published'):
                deploy.check_free_ports(['docker', 'compose'], 'demo', True)
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', 0))
                sock.listen()
                port = str(sock.getsockname()[1])
                cfg = {'services': {'host': {'ports': [{'published': port, 'target': 8001, 'host_ip': '127.0.0.1'}]}}}
                ps_out = lambda _c: ''
                with self.assertRaisesRegex(ValueError, f'Port {port} of host is already in use'):
                    deploy.check_free_ports(['docker', 'compose'], 'demo', True)
                ps_out = lambda _c: 'own\n'
                deploy.check_free_ports(['docker', 'compose'], 'demo', True)

        with patch.object(deploy, 'docker_platform', side_effect=ValueError('unsupported')), \
             contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit) as fail:
            deploy.main(self.args + ['doctor'])
        self.assertEqual((fail.exception.code, json.loads(out.getvalue())['ok']), (1, False))

        versions = lambda s, comp='2.26.0': (lambda cmd, **kw: SimpleNamespace(stdout=json.dumps(s) if cmd[1] == 'version' else comp))
        ok = {'Version': '26.1.5+dfsg1', 'ApiVersion': '1.45'}
        with patch.object(deploy, 'run', side_effect=versions(ok, '2.40.3+ds1-0ubuntu1~24.04.1')):
            self.assertEqual(deploy.check_runtime_versions()['composeVersion'], '2.40.3')
        for s, comp, msg in (({'Version': '25.0.9', 'ApiVersion': '1.44'}, '2.26.0', 'Docker Engine'),
                             (ok, '2.25.0', 'Docker Compose'), (ok, 'dev', 'usable Compose')):
            with patch.object(deploy, 'run', side_effect=versions(s, comp)), self.assertRaisesRegex(ValueError, msg):
                deploy.check_runtime_versions()

    def test_compose_files_mount_security_and_preflight_order(self):
        for name in ('compose.yaml', 'compose.host.yaml', 'compose.execution.yaml'):
            text = (HOST / 'release' / name).read_text(encoding='utf-8')
            for bad in ('subpath', '/data/runtime', 'GROKBOT_HOST_MEMORY_MOUNTS'):
                self.assertNotIn(bad, text)
        mem = deploy.MEMORY_COMPOSE.read_text(encoding='utf-8')
        self.assertEqual((re.findall(r'target: (/data/runtime/host-data/\S+)', mem), mem.count('read_only: true')),
                         (list(backup.BOX_DATA_TARGETS), len(backup.BOX_DATA_TARGETS)))

        dc, mem_dc, img_id = ['docker', 'compose', '-p', 'demo'], ['docker', 'compose', '-p', 'demo', '-f', str(deploy.MEMORY_COMPOSE)], 'sha256:' + '1' * 64
        def mk_cfg(existing=False, box=False, memory=False):
            specs = {'host': ('host:local', [('host-data', '/data')])}
            if box:
                specs['box'] = (deploy.BOX['localTag'], [('box-home', '/home/box'), ('box-workspace', '/workspace')])
            svcs = {s: {'image': img, 'volumes': [{'type': 'volume', 'source': n, 'target': d} for n, d in pairs] + (
                [{'type': 'volume', 'source': 'host-data', 'target': t, 'read_only': True,
                  'volume': {'subpath': str(backup.DATA_SOURCE_ROOT / tree)}} for t, tree in backup.BOX_DATA_TARGETS.items()]
                if s == 'box' and memory else [])} for s, (img, pairs) in specs.items()}
            vols = {n: {'name': 'demo_' + n, **({'external': True} if existing else {})} for _, pairs in specs.values() for n, _ in pairs}
            return {'services': svcs, 'volumes': vols}

        def check_imgs(cfg, existing=False, memory=False):
            with patch.object(deploy, 'run', return_value=SimpleNamespace(stdout=json.dumps(cfg))):
                return deploy.instance_images(mem_dc if memory else dc, 'demo', tuple(cfg['services']), existing)

        cfg = mk_cfg(existing=True, box=True, memory=True)
        self.assertEqual(check_imgs(cfg, existing=True, memory=True), {s: v['image'] for s, v in cfg['services'].items()})
        with self.assertRaisesRegex(ValueError, 'do not match the selected Compose files'):
            check_imgs(mk_cfg(box=True, memory=True), memory=False)
        for change in ({'read_only': False}, {'volume': {'subpath': 'runtime/host-data'}}):
            c = mk_cfg(box=True, memory=True)
            next(m for m in c['services']['box']['volumes'] if m['target'] == '/data/runtime/host-data/agents').update(change)
            with self.assertRaisesRegex(ValueError, 'read-only mount of the approved Host-data tree'):
                check_imgs(c, memory=True)
        for svc, m in (('host', {'type': 'bind', 'source': '/fixture', 'target': '/data'}),
                       ('box', {'type': 'volume', 'source': 'host-data', 'target': '/data/runtime/host-data/agent-transcripts'}),
                       ('host', {'type': 'tmpfs', 'target': '/scratch/../data/cache'})):
            c = mk_cfg(box=True, memory=True)
            c['services'][svc]['volumes'].append(m)
            with self.assertRaisesRegex(ValueError, svc):
                check_imgs(c, memory=True)
        for key, val in (('tmpfs', ['/data/cache:size=64k']), ('volumes_from', ['container:peer']), ('use_api_socket', True)):
            c = mk_cfg()
            c['services']['host'][key] = val
            with self.assertRaisesRegex(ValueError, 'host'):
                check_imgs(c)
        for m, vol in ((None, {}), ({'read_only': True}, {}), ({'volume': {'subpath': 'other'}}, {})):
            c = mk_cfg()
            c['services']['host']['volumes'].clear() if m is None else c['services']['host']['volumes'][0].update(m)
            c['volumes']['host-data'].update(vol)
            with self.assertRaisesRegex(ValueError, '/data'):
                check_imgs(c)

        c = mk_cfg(existing=True)
        c['services']['host'].update(image=img_id, tmpfs=['/data/cache'])
        m = {'project': 'o', 'serviceImages': {'host': img_id}, 'volumes': [{'suffix': 'host-data'}]}
        with patch.object(deploy, 'run', return_value=SimpleNamespace(stdout=json.dumps(c))), \
             patch.object(deploy, 'inventory') as inv, patch.object(deploy.volume_backup, 'restore') as restore, \
             patch.object(deploy.volume_backup, 'read_manifest', return_value=m), \
             patch.object(deploy, 'image_id', return_value=img_id), patch.object(deploy, 'check_platform'):
            for fn in (lambda: deploy.operate(SimpleNamespace(action='update', host_only=True, project='demo'), None, dc),
                       lambda: deploy.recover(SimpleNamespace(project='demo', directory=Mock(spec=Path)), None, dc, ('host',))):
                with self.assertRaisesRegex(ValueError, '/data/cache'):
                    fn()
            inv.assert_not_called()
            restore.assert_not_called()


if __name__ == '__main__':
    unittest.main()
