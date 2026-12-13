"""Static guardrails for the iOS 1.26 App Intents compatibility path."""
from pathlib import Path
import unittest

IOS_SRC = Path(__file__).resolve().parents[1] / 'clients' / 'ios'


class AppIntentsCompatibility(unittest.TestCase):
    def test_credentials_refresh_marker_and_opt_in_embedded_bundle(self):
        intents = (IOS_SRC / 'GBAppIntents.m').read_text(encoding='utf-8')
        for token in ('@"refreshToken": marker', '@"exp": @4070908800LL', '@"type": @"sand_mobile"',
                      'tokenStoreStatus == errSecSuccess && appIntentStatus == errSecSuccess',
                      'void GBVerifyAppIntentCredentials(void)'):
            self.assertIn(token, intents)
        boot = (IOS_SRC / 'GBBootstrap.m').read_text(encoding='utf-8')
        for token in ('GROKBOT_VALIDATE_EMBEDDED_BUNDLE', 'useEmbeddedBundle ? url : (paired ?: url)',
                      'GBLoadedPairedBundle = paired != nil && !useEmbeddedBundle'):
            self.assertIn(token, boot)


if __name__ == '__main__':
    unittest.main()
