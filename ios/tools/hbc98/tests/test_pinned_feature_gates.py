from __future__ import annotations

import unittest

from ios.tools import build_ios_127_recipe as v127
from ios.tools import build_ios_128_recipe as v128
from ios.tools.hbc98.tests.test_gateway import RECIPES_DIR, gateway_additions


class PinnedFeatureGatesTests(unittest.TestCase):
    def test_127_and_128_recipes_pin_inline_canvas_feature_gates(self):
        gates = v127.PINNED_ENABLED_FEATURE_GATES
        self.assertTrue({'cloud_canvas_skill', 'grok_bot_canvas_skill'}.issubset(gates))
        self.assertEqual(len(gates), len(set(gates)))
        cases = (
            (v128, RECIPES_DIR, v128.EXPECTED_GATEWAY_128_SHA256, 40391000,
             bytes.fromhex('8902019003d59dd4140000000203900317ded4090000000203ae0695')),
            (v127, RECIPES_DIR / '1.27.0', v127.EXPECTED_GATEWAY_127_SHA256, 38725456,
             bytes.fromhex('890201900326cdd41400000002039003eab9d4090000000203ae0695')),
        )
        for recipe, directory, sha256, target_offset, expected_prefix in cases:
            with self.subTest(recipe=recipe.__name__):
                self.assertTrue(callable(recipe.build_pinned_feature_gates_body))
                self.assertTrue(callable(recipe.assert_pinned_feature_gates))
                matched = False
                for offset, raw in gateway_additions(self, directory, sha256):
                    rel = target_offset - offset
                    if 0 <= rel < len(raw):
                        self.assertEqual(raw[rel:rel + len(expected_prefix)], expected_prefix)
                        matched = True
                        break
                self.assertTrue(matched, f'No ADD covers {target_offset}')


if __name__ == '__main__':
    unittest.main()
