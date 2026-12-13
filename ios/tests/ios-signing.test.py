"""Signing entitlement and Expo token-store configuration tests."""
from contextlib import redirect_stderr
import io
import json
from pathlib import Path
import plistlib
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'patchers' / 'ios'))
import signing  # noqa: E402


def profile(bundle_id='dev.example.app', prefix='TEAM123456', groups=None):
    return {'ApplicationIdentifierPrefix': [prefix], 'TeamIdentifier': [prefix],
            'Entitlements': {'application-identifier': f'{prefix}.{bundle_id}', 'keychain-access-groups': [f'{prefix}.*'],
                             'com.apple.security.application-groups': groups or [], 'get-task-allow': True}}


class SigningTests(unittest.TestCase):
    def sign_fixture(self, *, authorized):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        app, ext, group = root / 'Demo.app', root / 'Demo.app/PlugIns/Widgets.appex', 'group.dev.example.app'
        for bundle, exe, suffix in ((app, 'Demo', ''), (ext, 'Widgets', '.widgets')):
            bundle.mkdir(parents=True)
            (bundle / 'Info.plist').write_bytes(plistlib.dumps({
                'CFBundleIdentifier': 'dev.example.app' + suffix, 'CFBundleExecutable': exe,
                'GrokAppProtection': {'appGroupIdentifiers': ['group.old' if authorized else group],
                                      'keychainAccessGroups': ['OLD.group'] if authorized else []}}))
            (bundle / exe).write_bytes(b'not-macho')
        cfg = app / 'EXConstants.bundle/app.config'
        cfg.parent.mkdir()
        cfg.write_bytes(json.dumps({'ios': {'appleTeamId': 'OLD'}, 'extra': {'appleTeamId': 'OLD'}}).encode().ljust(512, b' '))
        main_mp, ext_mp = root / 'main.mobileprovision', root / 'ext.mobileprovision'
        main_mp.write_bytes(b'm')
        ext_mp.write_bytes(b'e')
        fake = lambda p: {**profile('dev.example.app' + ('' if p == main_mp else '.widgets'),
                                    prefix='PREFIX9999', groups=[group] if authorized else []),
                          'Name': 'Test', 'TeamIdentifier': ['TEAMID1234']}
        stderr = io.StringIO()
        with redirect_stderr(stderr), patch.object(signing, 'profile', side_effect=fake), patch.object(signing.subprocess, 'run') as run:
            signing.sign(app=app, identity='TEST', main_profile=main_mp, extension_profiles={'Widgets.appex': ext_mp},
                         group=group, records=[{'name': 'Widgets.appex'}], commands=lambda _b: [], output=root)
        self.assertTrue(run.called)
        return cfg, (app, ext), stderr.getvalue()

    def test_entitlements_signing_and_expo_config(self):
        cfg, bundles, _ = self.sign_fixture(authorized=True)
        upd = json.loads(cfg.read_text(encoding='utf-8'))
        self.assertEqual((upd['ios']['appleTeamId'], upd['extra']['appleTeamId']), ('TEAMID1234', 'TEAMID1234'))
        for bundle, suf in zip(bundles, ('', '.widgets'), strict=True):
            prot = plistlib.loads((bundle / 'Info.plist').read_bytes())['GrokAppProtection']
            self.assertEqual((prot['appGroupIdentifiers'], prot['keychainAccessGroups']),
                             (['group.dev.example.app'], [f'PREFIX9999.dev.example.app{suf}', 'PREFIX9999.dev.example.app.shared']))
        cfg, bundles, warn = self.sign_fixture(authorized=False)
        self.assertIn('does not authorize App Group group.dev.example.app', warn)
        for bundle in bundles:
            self.assertEqual(plistlib.loads((bundle / 'Info.plist').read_bytes())['GrokAppProtection']['appGroupIdentifiers'], [])
            self.assertNotIn('com.apple.security.application-groups',
                             plistlib.loads((cfg.parents[2] / (bundle.name + '.entitlements.plist')).read_bytes()))
        with tempfile.TemporaryDirectory() as d:
            app, path = Path(d) / 'Demo.app', Path(d) / 'Demo.app/EXConstants.bundle/app.config'
            path.parent.mkdir(parents=True)
            with self.assertRaisesRegex(ValueError, 'Missing Expo app.config'):
                signing.update_expo_config(app, 'NEWTEAM')
            for raw, pat in ((b'{bad', 'Malformed Expo app.config'),
                             (json.dumps({'ios': {}, 'extra': []}).encode().ljust(4096, b' '), 'missing ios or extra')):
                path.write_bytes(raw)
                with self.assertRaisesRegex(ValueError, pat):
                    signing.update_expo_config(app, 'NEWTEAM')
                self.assertEqual(path.read_bytes(), raw)
            path.write_bytes(json.dumps({'ios': {'appleTeamId': 'OLD'},
                                         'extra': {'appleTeamId': 'OLD', 'previousAppleTeamId': 'P', 'k': 1}}).encode().ljust(4096, b' '))
            signing.update_expo_config(app, 'NEWTEAM')
            upd = json.loads(path.read_text(encoding='utf-8'))
            self.assertEqual((upd['ios']['appleTeamId'], upd['extra']['appleTeamId'],
                              'previousAppleTeamId' in upd['extra'], upd['extra']['k'], path.stat().st_size),
                             ('NEWTEAM', 'NEWTEAM', False, 1, 4096))


if __name__ == '__main__':
    unittest.main()
