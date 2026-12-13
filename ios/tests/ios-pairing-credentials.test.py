#!/usr/bin/env python3
"""Regression checks for credentials and safety guardrails in the iOS injection client."""
from pathlib import Path
import unittest

IOS_SRC = Path(__file__).resolve().parents[1] / 'clients' / 'ios'


class PairingCredentialsTests(unittest.TestCase):
    def test_pairing_sync_disconnect_and_safety_guardrails(self):
        conn = (IOS_SRC / 'GBConnection.m').read_text(encoding='utf-8')
        tail = conn[conn.index('GBConnection.shared.deviceToken = token;'):]
        sync = tail.index('GBSyncAppIntentCredentials();')
        self.assertLess(sync, tail.index('dismissViewControllerAnimated:YES', sync))
        self.assertGreaterEqual(conn.count('GBSyncAppIntentCredentials();'), 4)
        self.assertTrue('standardUserDefaults synchronize' in conn and 'GrokBotPaired' in conn)
        checks = {
            'GBBootstrap.m': (('GBSignOutLabels', '[GBConnection.shared disconnect]', 'GBPrimaryLoginLabels', 'GBGlobalSettingsContextState'),
                              ('@"Account", @"账户", @"帳戶"', 'if (matched || epoch == GBSettingsContextEpoch)')),
            'GBAppIntents.m': (('GBDeleteAppIntentCredential(@"x.money.agent-connection-code:no-auth",\n                                  @"grok-bot", defaultGroup);',
                                'GBDeleteAppIntentCredential(@"app:no-auth",\n                                  @"sand.cursor-tokens", nil);'), ()),
            'GBPush.m': (('GBGlobalSettingsContextState(view)', 'settingsState == GBSettingsContextNo'), ()),
            'GBConnectors.m': (('sessionWithConfiguration:delegate:delegateQueue:',), ('GBInstallSessionConfigurationProvider',)),
            'GBVoice.m': (('[request.URL.path isEqual:@"/local/voice/status"]', '@"Cache-Control":@"no-store"'), ()),
            'GBPerf.m': (('GBDiagnosticsEnabled()', 'GBPerfUninstallProbes()'), ('GBPerfInstallGesture', 'UITapGestureRecognizer')),
            'GBDeepLinks.m': (('if (GBPerfHandleURL(url)) return YES;',), ('GBPerfInstallGesture',)),
        }
        for name, (req, forbid) in checks.items():
            text = (IOS_SRC / name).read_text(encoding='utf-8')
            for tok in req:
                self.assertIn(tok, text, name)
            for tok in forbid:
                self.assertNotIn(tok, text, name)


if __name__ == '__main__':
    unittest.main()
