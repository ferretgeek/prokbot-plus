from __future__ import annotations

import unittest

from ios.tools import build_ios_126_recipe as v126
from ios.tools import build_ios_127_recipe as v127
from ios.tools import build_ios_128_recipe as v128
from ios.tools.hbc98.tests.test_gateway import RECIPES_DIR, gateway_additions


class NativePluginEntriesPatchTests(unittest.TestCase):
    def test_committed_recipes_hide_native_plugin_entries(self):
        self.assertEqual(v126.EMPTY_ARRAY_STUB, bytes.fromhex('080000007600'))
        for recipe, directory, sha256, expected_offset in (
            (v128, RECIPES_DIR, v128.EXPECTED_GATEWAY_128_SHA256, v128.NATIVE_PLUGIN_ENTRIES_OFFSET),
            (v127, RECIPES_DIR / '1.27.0', v127.EXPECTED_GATEWAY_127_SHA256, v127.NATIVE_PLUGIN_ENTRIES_OFFSET),
            (v126, RECIPES_DIR / '1.26.0', v126.EXPECTED_GATEWAY_SHA256_WITH_AVATAR_MOTION, 31163313),
        ):
            with self.subTest(recipe=recipe.__name__):
                self.assertTrue(callable(recipe.assert_native_plugin_entries_hidden))
                adds = dict(gateway_additions(self, directory, sha256))
                self.assertEqual(adds.get(expected_offset), v126.EMPTY_ARRAY_STUB)


if __name__ == '__main__':
    unittest.main()
