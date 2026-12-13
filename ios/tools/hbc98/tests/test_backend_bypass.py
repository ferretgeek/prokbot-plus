from __future__ import annotations

import unittest

from ios.release import bytepatch
from ios.tools import build_ios_127_recipe as v127
from ios.tools import build_ios_128_recipe as v128
from ios.tools.hbc98.tests.test_gateway import RECIPES_DIR


class BackendLocalBypassTests(unittest.TestCase):
    def test_127_and_128_bypass_rpcs_and_committed_pins(self):
        required = {
            'aiserver.v1.DashboardService/GetTeamAdminSettingsOrEmptyIfNotInTeam',
            'aiserver.v1.BackgroundComposerService/GetBackgroundComposerUserSettings',
            *(f'aiserver.v1.DashboardService/{m}' for m in (
                'ListUserCanvases', 'GetCanvasMetadata', 'GetCanvasPayload', 'SetCanvasVisibility',
                'SetPageAddress', 'GetCanvasShareAccess', 'UpdateCanvasShareAccess', 'RefreshCanvasSources')),
        }
        self.assertTrue(required.issubset(v127.BACKEND_LOCAL_BYPASS_RPCS))
        self.assertEqual(v128.BACKEND_LOCAL_BYPASS_RPCS_128, v127.BACKEND_LOCAL_BYPASS_RPCS)
        self.assertEqual(len(v127.BACKEND_LOCAL_BYPASS_RPCS), len(set(v127.BACKEND_LOCAL_BYPASS_RPCS)))
        for mod, directory, pin in (
            (v128, RECIPES_DIR, v128.EXPECTED_GATEWAY_128_SHA256),
            (v127, RECIPES_DIR / '1.27.0', v127.EXPECTED_GATEWAY_127_SHA256),
        ):
            self.assertTrue(callable(mod.assert_backend_local_bypass))
            self.assertEqual(bytepatch.load(directory / 'gateway-template.hbc.gbp.gz')['targetSha256'], pin)


if __name__ == '__main__':
    unittest.main()
