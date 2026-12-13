"""Release CLI failure paths, using only temporary synthetic input (no Xcode or device)."""
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

PATCHER = Path(__file__).resolve().parents[1] / 'release' / 'patch-ios.py'
MANIFEST = PATCHER.parents[1] / 'recipes' / 'ios' / 'manifest.json'


class ReleaseOutput(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='grokbot-ios-release-test-')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source, self.output = self.root / 'demo.ipa', self.root / 'result'

    def refused(self, reason, patcher=PATCHER):
        before = self.source.read_bytes()
        res = subprocess.run([sys.executable, '-B', str(patcher), '--input', str(self.source), '--output', str(self.output)],
                             capture_output=True, encoding='utf-8', env={**os.environ, 'PYTHONIOENCODING': 'utf-8'}, timeout=15)
        self.assertTrue(res.returncode != 0 and reason in res.stderr and self.source.read_bytes() == before, res.stderr)

    def app_metadata(self, version, build, identifier='co.anysphere.sand'):
        with zipfile.ZipFile(self.source, 'w') as z:
            z.writestr('Payload/Demo.app/Info.plist', plistlib.dumps({
                'CFBundleIdentifier': identifier, 'CFBundleShortVersionString': version,
                'CFBundleVersion': build, 'CFBundleExecutable': 'Demo'}))
            z.writestr('Payload/Demo.app/Demo', b'synthetic')

    def isolated_patcher(self, name, manifests):
        pkg = self.root / name
        patcher = pkg / 'release' / PATCHER.name
        patcher.parent.mkdir(parents=True)
        for s in (PATCHER.name, 'bytepatch.py', 'native_text.py'):
            shutil.copyfile(PATCHER.with_name(s), patcher.with_name(s))
        for rel, data in manifests.items():
            (pkg / 'recipes/ios' / rel).parent.mkdir(parents=True, exist_ok=True)
            (pkg / 'recipes/ios' / rel).write_text(json.dumps(data), encoding='utf-8')
        return patcher

    def test_release_gates_fallbacks_extensions_and_failure_safety(self):
        pins = json.loads(MANIFEST.read_text(encoding='utf-8'))
        for ver, bld, ident, err in (
            (pins['version'] + '.1', pins['build'], 'co.anysphere.sand', 'Unsupported app version'),
            (pins['version'], pins['build'] + '0', 'co.anysphere.sand', 'Unsupported app version'),
            (pins['version'], pins['build'], 'dev.fixture.demo', 'Unsupported app version'),
            (pins['version'], pins['build'], 'co.anysphere.sand', 'Expected thin arm64 executable'),
        ):
            self.app_metadata(ver, bld, ident)
            self.refused(err)
        sys.path.insert(0, str(PATCHER.parents[1] / 'patchers/ios'))
        import extensions  # noqa: E402
        for rel_dir, expected in (('1.27.0', ('1.27.0', '29519')), ('1.26.0', ('1.26.0', '29388')), ('1.16.0', ('1.16.0', '23152'))):
            fb = json.loads((MANIFEST.parent / rel_dir / 'manifest.json').read_text(encoding='utf-8'))
            self.assertEqual((fb['version'], fb['build']), expected)
            self.app_metadata(*expected)
            self.refused('Expected thin arm64 executable')
        rels = (('1.28.0', '29649', 2), ('1.27.0', '29519', 2), ('1.26.0', '29388', 1), ('1.16.0', '23152', 1))
        self.assertEqual((len({extensions.EXTENSIONS_BY_RELEASE[(v, b)]['Widgets.appex'][1] for v, b, _ in rels}),
                          [extensions.WIDGETS_SCHEME_COUNTS_BY_RELEASE[(v, b)] for v, b, _ in rels]), (4, [2, 2, 1, 1]))
        with self.assertRaisesRegex(ValueError, 'Unsupported release for extensions'):
            extensions.prepare_extensions(self.root, 'dev.example.app', 'group.dev.example.app', lambda _b: [], release=('9.9.9', '99999'))
        self.app_metadata(pins['version'], pins['build'])
        self.refused('Duplicate fixed iOS release', self.isolated_patcher('dup', {'manifest.json': pins, 'dup/manifest.json': pins}))
        custom = self.isolated_patcher('custom', {'manifest.json': {**pins, 'version': '0.0.7', 'build': '9001'}})
        self.app_metadata('0.0.7', '9001')
        self.refused('Expected thin arm64 executable', custom)
        self.assertIn('0.0.7 (9001)', subprocess.check_output([sys.executable, '-B', str(custom), '--help'], encoding='utf-8'))
        self.source.write_bytes(b'not a zip')
        self.refused('not a zip file')
        self.output.mkdir()
        (self.output / 'prior').write_bytes(b'original')
        self.refused('Output exists')
        self.assertEqual((self.output / 'prior').read_bytes(), b'original')


if __name__ == '__main__':
    unittest.main()
