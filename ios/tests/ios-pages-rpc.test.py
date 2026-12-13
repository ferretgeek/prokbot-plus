#!/usr/bin/env python3
"""Verify iOS GBConnectorProtocol intercepts all 8 Canvas/Pages RPCs and forwards to /local/mobile-rpc/."""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
CANVAS_METHODS = (
    'ListUserCanvases', 'GetCanvasMetadata', 'GetCanvasPayload', 'SetCanvasVisibility',
    'SetPageAddress', 'GetCanvasShareAccess', 'UpdateCanvasShareAccess', 'RefreshCanvasSources',
)


class PagesRpcInterceptionTest(unittest.TestCase):
    def test_canvas_rpcs_registered_routed_and_present_in_dylib(self):
        source = (ROOT / 'clients/ios/GBConnectors.m').read_text(encoding='utf-8')
        match = re.search(r'static NSSet \*GBConnectorMethods\(void\)\s*\{(?P<body>.*?)\}', source, re.DOTALL)
        self.assertIsNotNone(match)
        for token in ('@"/aiserver.v1.DashboardService/"', '@"/local/mobile-rpc/"',
                      'GBConnection.shared.deviceToken.length'):
            self.assertIn(token, source)
        dylib = (ROOT / 'bin/GrokBotLocal.dylib').read_bytes()
        for method in CANVAS_METHODS:
            self.assertIn(f'@"{method}"', match.group('body'))
            self.assertIn(method.encode('ascii'), dylib)


if __name__ == '__main__':
    unittest.main()
